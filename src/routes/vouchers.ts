/**
 * Discount voucher printing for the mystampa service.
 *
 * Handles the `print-discount-codes` SSE event: the backend sends a discount
 * campaign with its codes and the printer to use, and one voucher is printed
 * per code, each followed by a cut.
 */

import { Printer } from "../models";
import { buildDiscountVouchers, DiscountCampaignToPrint } from "../utils/printer";
import { createLogger } from "../utils/logger";
import { safePrint } from "./print";

const log = createLogger("vouchers");

// Vouchers sent to the printer in one job: if the printer fails midway only
// the remaining batches end up in the print queue, not the whole campaign
// (up to 1000 codes).
const VOUCHERS_PER_JOB = 10;

function trimStr(v: any): string {
  return v === null || v === undefined ? "" : String(v).trim();
}

export async function handlePrintDiscountCodes(
  payload: { printerId?: string; campaign?: DiscountCampaignToPrint },
  printers: Printer[]
): Promise<{ ok: boolean; printed?: number; skippedRedeemed?: number; error?: string }> {
  const printerId = trimStr(payload?.printerId);
  const campaign = payload?.campaign;
  if (!printerId) return { ok: false, error: "Missing printerId in payload" };
  if (!campaign || !Array.isArray(campaign.codes)) return { ok: false, error: "Missing campaign codes in payload" };

  const printer = printers.find((p) => trimStr(p.id) === printerId);
  if (!printer) return { ok: false, error: `Printer not found: ${printerId}` };

  // A redeemed code can't be used again: printing it would only hand out a
  // voucher the cash desk rejects.
  const codes = campaign.codes.filter((c) => trimStr(c?.code) && !c.orderId).map((c) => trimStr(c.code));
  const skippedRedeemed = campaign.codes.length - codes.length;

  log.info("Printing discount vouchers", {
    campaignId: campaign.id,
    campaignName: campaign.name,
    printerId,
    codes: codes.length,
    skippedRedeemed,
  });

  for (let i = 0; i < codes.length; i += VOUCHERS_PER_JOB) {
    const batch = codes.slice(i, i + VOUCHERS_PER_JOB);
    const job = buildDiscountVouchers(campaign, batch);
    await safePrint(trimStr(printer.id), trimStr(printer.ip), Number(printer.port), job, printer.mac ?? null, printers);
  }

  return { ok: true, printed: codes.length, skippedRedeemed };
}
