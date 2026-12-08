/**
 * Printer utilities for the `mystampa` service.
 *
 * This module provides helper functions and classes used to
 * communicate with network printers and to build formatted
 * receipts. Receipts are generated as plain text with extra
 * whitespace above and below so that thermal printers advance
 * the paper sufficiently. Two receipt formats are supported:
 *
 *  - A "kitchen" receipt that lists items grouped by food
 *    printer without prices. It includes basic order metadata.
 *  - A "cash" receipt that lists all items with quantities,
 *    notes, per-line totals and the final total minus any
 *    discount. If provided, discounts are shown separately.
 *
 * The sendToPrinter function uses a TCP socket to deliver
 * text directly to a printer's IP and port. All IP/port values
 * are trimmed of surrounding whitespace to avoid errors.
 */

import net from 'net';
import fs from 'fs';
import path from 'path';
import iconv from 'iconv-lite';
import { IncomingOrder } from '../models';
import { loadImageAsEscPos } from './image';
import { getReceiptLogo, getSettings } from './settingsCache';
import { createLogger } from './logger';

const log = createLogger('printer');

/** settings.tickets.showNumbers from the backend: true prints the ticket number, false the order code. */
function showNumbers(): boolean {
  return getSettings()?.settings?.tickets?.showNumbers === true;
}

/**
 * Types representing individual lines that will appear on receipts.
 *
 * A {@link KitchenReceiptLine} describes a line on a kitchen
 * receipt. It includes the name of the food, the quantity and an
 * optional note. Kitchen receipts do not display prices.
 */
export interface KitchenReceiptLine {
  foodName: string;
  quantity: number;
  notes?: string | null;
}

/**
 * A {@link CashReceiptLine} describes a line on a fiscal receipt.
 * In addition to the name and quantity it includes the unit
 * price of the item and an optional surcharge. If a surcharge
 * is present it will be printed as an extra price beneath the
 * main line on the fiscal receipt.
 */
export interface CashReceiptLine extends KitchenReceiptLine {
  unitPrice: number;
  surcharge?: number | null;
}

/**
 * Trim any value to a string, removing leading and trailing whitespace.
 * Returns an empty string if the value is null or undefined.
 */
function trimStr(v: any): string {
  return v === null || v === undefined ? '' : String(v).trim();
}

/**
 * Format the order code for printing: zeros become a slashed "Ø"
 * (0x9D in CP858) so they can't be mistaken for the letter O.
 */
function codeStr(v: any): string {
  return trimStr(v).replace(/0/g, 'Ø');
}

/**
 * Order code in double width on top of the given base size (GS ! n),
 * restoring that size afterwards. Already double-width text is left as is.
 */
function wideCode(v: any, baseSize = 0x00): string {
  const code = codeStr(v);
  if (!code || baseSize & 0x70) return code;
  const size = (n: number) => "\x1D!" + String.fromCharCode(n);
  return size(baseSize | 0x10) + code + size(baseSize);
}

// Convert UTC date string to Italy local time (DD/MM/YYYY HH:MM).
// Explicit timeZone required: Node.js in Docker runs with TZ=UTC so
// methods like getHours() and Intl without timeZone both return UTC.
function formatLocalDate(dateStr: string): string {
  const d = new Date(dateStr);
  if (isNaN(d.getTime())) return dateStr;
  const fmt = new Intl.DateTimeFormat('it-IT', {
    timeZone: 'Europe/Rome',
    day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
  const p = Object.fromEntries(fmt.formatToParts(d).map(({ type, value }) => [type, value]));
  return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}`;
}

/**
 * Convert a value into a number. Handles strings using both comma
 * and dot as decimal separators. Returns 0 for invalid values.
 */
function toNumber(v: any): number {
  if (v === null || v === undefined) return 0;
  if (typeof v === 'number') return v;
  const s = String(v).trim().replace(',', '.');
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Currency from the backend settings (settings.general.currency, ISO 4217).
 * Defaults to EUR until the settings are loaded.
 */
function currencyCode(): string {
  const c = String(getSettings()?.settings?.general?.currency ?? '').trim().toUpperCase();
  return /^[A-Z]{3}$/.test(c) ? c : 'EUR';
}

/**
 * Currencies selectable in the admin panel, with the same symbols it shows
 * (all printable in CP858). Currencies without a symbol are printed by code.
 */
const CURRENCIES: Record<string, { symbol: string; decimals: number }> = {
  EUR: { symbol: '€', decimals: 2 },
  CHF: { symbol: 'CHF', decimals: 2 },
  GBP: { symbol: '£', decimals: 2 },
  USD: { symbol: 'USD', decimals: 2 },
  CAD: { symbol: 'CA$', decimals: 2 },
  AUD: { symbol: 'A$', decimals: 2 },
  SEK: { symbol: 'SEK', decimals: 2 },
  NOK: { symbol: 'NOK', decimals: 2 },
  DKK: { symbol: 'DKK', decimals: 2 },
  PLN: { symbol: 'PLN', decimals: 2 },
  CZK: { symbol: 'CZK', decimals: 2 },
  HUF: { symbol: 'HUF', decimals: 0 },
  RON: { symbol: 'RON', decimals: 2 },
  BGN: { symbol: 'BGN', decimals: 2 },
};

function currencyInfo(code: string): { symbol: string; decimals: number } {
  return CURRENCIES[code] ?? { symbol: code, decimals: 2 };
}

/**
 * Format an amount in the configured currency with a decimal comma.
 * `suffix`: 12,34€ / 12,34 CA$ / 12,34 CHF (receipt columns); `prefix`: €12,34 / CHF 12,34.
 */
function formatMoney(n: number, position: 'prefix' | 'suffix'): string {
  const { symbol, decimals } = currencyInfo(currencyCode());
  const v = Number.isFinite(n) ? n : 0;
  const amount = v.toFixed(decimals).replace('.', ',');
  const sep = symbol.length > 1 ? ' ' : '';
  return position === 'suffix' ? `${amount}${sep}${symbol}` : `${symbol}${sep}${amount}`;
}

const MYSAGRA_LOGO_PATH = path.join(process.cwd(), 'resources', 'mysagralogo.png');

/**
 * Logo printed at the top of receipts and vouchers: the one configured on the
 * backend (sagra.receiptLogo) or, when the sagra has none or it can't be
 * downloaded, the bundled MySagra logo. Null when neither is available.
 */
async function getHeaderLogo(): Promise<Buffer | null> {
  const logoBuf = await getReceiptLogo();
  if (logoBuf && logoBuf.length > 0) return logoBuf;
  if (!fs.existsSync(MYSAGRA_LOGO_PATH)) return null;
  const fallback = await loadImageAsEscPos(MYSAGRA_LOGO_PATH, {
    paperWidth: 576, // 80mm paper requires 576 dots width for centering
    exactWidth: 210,
  });
  return fallback.length > 0 ? fallback : null;
}

/** Footer with the MySagra logo + "mysagra.com", bundled with the service. */
async function getFooterLogo(): Promise<Buffer | null> {
  if (!fs.existsSync(MYSAGRA_LOGO_PATH)) return null;
  const buf = await loadImageAsEscPos(MYSAGRA_LOGO_PATH, {
    paperWidth: 576, // 80mm paper requires 576 dots width for centering
    exactHeight: 48, // raddoppiata l'altezza per renderlo più grande
    inlineText: "mysagra.com"
  });
  if (buf.length === 0) {
    log.warn('Footer image returned empty buffer, skipping', { path: MYSAGRA_LOGO_PATH });
    return null;
  }
  return buf;
}

/**
 * Word wraps a string to a specific maximum width.
 * Returns an array of strings, each at most `maxWidth` characters.
 * It attempts to break the string at word boundaries.
 */
function wrapText(text: string, maxWidth: number, indent: string = ''): string[] {
  const words = text.split(' ');
  const lines: string[] = [];
  let currentLine = '';

  for (const word of words) {
    if ((currentLine + word).length > maxWidth) {
      if (currentLine.length > 0) {
        lines.push(currentLine.trimEnd());
      }

      const prefix = lines.length > 0 ? indent : '';
      currentLine = prefix;

      if ((currentLine + word).length > maxWidth) {
        // A single word is longer than the max width, we have to hard split it
        let tempWord = word;
        while ((currentLine + tempWord).length > maxWidth) {
          const cutLen = Math.max(1, maxWidth - currentLine.length);
          lines.push(currentLine + tempWord.substring(0, cutLen));
          tempWord = tempWord.substring(cutLen);
          currentLine = indent;
        }
        currentLine += tempWord + ' ';
      } else {
        currentLine += word + ' ';
      }
    } else {
      currentLine += word + ' ';
    }
  }

  // Se l'ultima riga ha solo l'indentazione (niente testo vero), non la pushiamo
  if (currentLine.trim().length > 0) {
    lines.push(currentLine.trimEnd());
  }

  return lines;
}

/**
 * Build the content of a kitchen receipt. This receipt lists items
 * destined for a kitchen printer grouped by printer and does not
 * include prices. It includes order metadata such as table,
 * customer and confirmation time. Each line contains quantity,
 * food name and optional notes.
 */
export function buildKitchenReceipt(
  order: IncomingOrder,
  lines: KitchenReceiptLine[],
  progress: number
): string {
  const RECEIPT_W = 48; // Font A su 80mm usa 48 caratteri

  const out: string[] = [];

  const repeat = (ch: string, n: number) => ch.repeat(Math.max(0, n));
  const line = (ch = "-") => repeat(ch, RECEIPT_W);
  const cut = (s: string, w: number) => (s.length <= w ? s : s.slice(0, w));

  // ESC/POS size
  const GS = "\x1D";
  const ESC = "\x1B";
  const TXT_NORMAL = GS + "!" + "\x00";
  const TXT_BIG = GS + "!" + "\x11"; // 2x width + 2x height
  const TXT_MEDIUM = GS + "!" + "\x01"; // double height only (slightly bigger)
  const BOLD_ON = ESC + "E" + "\x01";
  const BOLD_OFF = ESC + "E" + "\x00";

  // =========================
  // HEADER (esattamente come richiesto)
  // =========================
  out.push("");

  let topInfo = `PROGR: ${progress}`;
  if (showNumbers()) {
    if (order.ticketNumber != null) topInfo = `N°: ${order.ticketNumber} - ${topInfo}`;
  } else {
    if (codeStr(order.displayCode)) topInfo = `COD: ${codeStr(order.displayCode)} - ${topInfo}`;
  }

  // Aggiunta ORA sulla stessa riga (se c'è spazio, o andrà accapo automaticamente se troppo lungo)
  let timeStr = "";
  if (trimStr(order.confirmedAt)) {
    timeStr = formatLocalDate(order.confirmedAt as string);
  }

  if (timeStr) {
    // Aggiungi la data/ora sulla stessa riga allineata a destra o semplicemente dopo uno spazio
    const timeText = `  ORA: ${timeStr}`;
    if ((topInfo + timeText).length <= RECEIPT_W) {
      // Pad per spingere l'ora verso destra
      const padding = RECEIPT_W - topInfo.length - timeText.length;
      topInfo += " ".repeat(Math.max(1, padding)) + timeText;
    } else {
      // Se non c'è spazio, appendi normalmente
      topInfo += timeText;
    }
  }

  out.push(cut(topInfo, RECEIPT_W));
  out.push(line("="));

  const table = trimStr(order.table) || "-";
  const customer = trimStr(order.customer) || "-";
  const hasTable = order.table !== "NO_TABLE_PRESET";

  // Metti TAVOLO e PROGR sulla stessa riga, se possibile
  const tavProgLine = hasTable ? `PROGR: ${progress} - TAVOLO: ${table}` : `N°: ${progress}`;
  out.push(TXT_BIG + cut(tavProgLine, Math.floor(RECEIPT_W / 2)) + TXT_NORMAL); // TXT_BIG dimezza i caratteri stampabili sulla riga (circa 24 totali)

  if (customer !== "-") {
    const custLine = `CLIENTE: ${customer}`;
    if (custLine.length <= Math.floor(RECEIPT_W / 2)) {
      // Entra con il font grande (doppia larghezza)
      out.push(TXT_BIG + custLine + TXT_NORMAL);
    } else if (custLine.length <= RECEIPT_W) {
      // Entra con il font normale o solo doppia altezza (TXT_MEDIUM)
      out.push(TXT_MEDIUM + custLine + TXT_NORMAL);
    } else {
      // Troppo lungo, taglia al limite massimo del foglio
      out.push(TXT_MEDIUM + cut(custLine, RECEIPT_W) + TXT_NORMAL);
    }
  }

  if (showNumbers()) {
    if (order.ticketNumber != null)
      out.push(TXT_BIG + BOLD_ON + `N° ORDINE: ${order.ticketNumber}` + BOLD_OFF + TXT_NORMAL);
    if (codeStr(order.displayCode))
      out.push(cut(`CODICE: ${wideCode(order.displayCode)}`, RECEIPT_W));
  } else {
    if (codeStr(order.displayCode))
      out.push(TXT_MEDIUM + `CODICE: ${wideCode(order.displayCode, 0x01)}` + TXT_NORMAL);
  }

  out.push(line("-"));

  // =========================
  // ITEMS
  // =========================
  for (const l of lines) {
    const qty = l.quantity ?? 1;
    const name = trimStr(l.foodName) || "FOOD";

    const namePrefix = `${qty}x `;
    const indent = " ".repeat(namePrefix.length);
    const wrappedName = wrapText(namePrefix + name, RECEIPT_W, indent);

    for (const wrapLine of wrappedName) {
      out.push(TXT_MEDIUM + wrapLine + TXT_NORMAL);
    }

    if (l.notes && trimStr(l.notes)) {
      const noteIndent = indent + "  * ";
      // Dividiamo le note per virgola, rimuoviamo gli spazi vuoti e stampiamo ogni nota a capo
      const noteItems = trimStr(l.notes).split(',').map(n => n.trim()).filter(n => n.length > 0);

      for (const note of noteItems) {
        const wrappedNotes = wrapText(`${noteIndent}${note}`, RECEIPT_W, indent + "    ");
        for (const wrapNote of wrappedNotes) {
          out.push(wrapNote);
        }
      }
    }

    out.push("");
  }

  out.push(line("-"));
  return out.join("\n");
}


/**
 * Build the content of a cash receipt. This receipt lists all
 * items along with quantities, notes and per-line totals. It
 * includes the final total minus any discount and prints a
 * discount line if provided. Order metadata is included as
 * header information. Prices are assumed to be numbers and may
 * originate from strings in the API.
 */
export async function buildCashReceipt(
  order: IncomingOrder,
  lines: CashReceiptLine[],
  singleTickets?: KitchenReceiptLine[],
  stationTickets?: { stationName: string; lines: KitchenReceiptLine[] }[]
): Promise<(string | Buffer)[]> {
  const RECEIPT_W = 48; // Font A su 80mm usa 48 caratteri

  const parts: (string | Buffer)[] = [];
  const out: string[] = [];

  const repeat = (ch: string, n: number) => ch.repeat(Math.max(0, n));
  const line = (ch = "-") => repeat(ch, RECEIPT_W);

  const padRight = (s: string, w: number) =>
    s.length >= w ? s : s + repeat(" ", w - s.length);
  const padLeft = (s: string, w: number) =>
    s.length >= w ? s : repeat(" ", w - s.length) + s;

  // Taglia a lunghezza (semplice; se hai caratteri strani/emoji si complica)
  const cut = (s: string, w: number) => (s.length <= w ? s : s.slice(0, w));

  // Riga con testo a sinistra e prezzo a destra, sempre allineato
  const lr = (left: string, right: string) => {
    left = left === null || left === undefined ? '' : String(left).trimEnd();
    right = trimStr(right);
    const space = 1;
    const leftW = RECEIPT_W - right.length - space;
    const leftCut = cut(left, Math.max(0, leftW));
    return padRight(leftCut, Math.max(0, leftW)) + repeat(" ", space) + right;
  };

  // Formato valuta: 12,34€ (compatta, buona per colonna), valuta dalle settings
  const moneyCol = (n: number) => formatMoney(n, 'suffix');

  // =========================
  // HEADER
  // =========================
  const GS = "\x1D";
  const ESC = "\x1B";
  const TXT_NORMAL = GS + "!" + "\x00";
  const TXT_BIG = GS + "!" + "\x11";
  const BOLD_ON = ESC + "E" + "\x01";
  const BOLD_OFF = ESC + "E" + "\x00";
  
  if (showNumbers()) {
    if (order.ticketNumber != null)
      out.push(TXT_BIG + BOLD_ON + `N° ORDINE: ${order.ticketNumber}` + BOLD_OFF + TXT_NORMAL);
    if (codeStr(order.displayCode))
      out.push(cut(`CODICE: ${wideCode(order.displayCode)}`, RECEIPT_W));
  } else {
    if (codeStr(order.displayCode))
      out.push(TXT_BIG + BOLD_ON + `Codice Ordine: ${codeStr(order.displayCode)}` + BOLD_OFF + TXT_NORMAL);
    if (trimStr(order.ticketNumber))
      out.push(cut(`NUMERO: ${trimStr(order.ticketNumber)}`, RECEIPT_W));
  }
  if (trimStr(order.table) !== "NO_TABLE_PRESET")
    out.push(cut(`TAVOLO: ${trimStr(order.table) || "-"}`, RECEIPT_W));
  out.push(cut(`CLIENTE: ${trimStr(order.customer) || "-"}`, RECEIPT_W));

  if (trimStr(order.paymentMethod)) {
    let pmStr = trimStr(order.paymentMethod).toUpperCase();
    if (pmStr === 'CASH') pmStr = 'CONTANTI';
    else if (pmStr === 'CARD') pmStr = 'PAGAMENTO ELETTRONICO';

    out.push(cut(`PAGAMENTO: ${pmStr}`, RECEIPT_W));
  }

  if (trimStr(order.confirmedAt)) {
    out.push(cut(`ORA: ${formatLocalDate(order.confirmedAt as string)}`, RECEIPT_W));
  }

  out.push(line("-"));

  // =========================
  // BODY
  // =========================
  let subtotalCalc = 0;
  let surchargeSum = 0;

  for (const l of lines) {
    const qty = l.quantity ?? 1;
    const name = trimStr(l.foodName) || "FOOD NAME NOT FOUND";

    const unitBase = toNumber(l.unitPrice ?? 0);
    const unitExtra = toNumber(l.surcharge ?? 0);

    const rowBase = unitBase * qty;
    const rowExtra = unitExtra * qty;
    const rowTotal = rowBase + rowExtra;

    subtotalCalc += rowBase;
    surchargeSum += rowExtra;

    // Riga principale con totale riga
    // Wrappiamo il testo di sinistra in modo da evitare che sovrascriva spazi 
    // Risolviamo il prezzo a destra sempre sulla prima riga
    const priceStr = moneyCol(rowTotal);
    const availableWidthForName = RECEIPT_W - priceStr.length - 1; // 1 per lo spazio minimo

    const namePrefix = `${qty}x `;
    const indent = " ".repeat(namePrefix.length);
    const wrappedNameLines = wrapText(namePrefix + name, availableWidthForName, indent);

    // Prima riga con il prezzo
    out.push(lr(wrappedNameLines[0] || "", priceStr));

    // Righe successive del nome senza prezzo
    for (let i = 1; i < wrappedNameLines.length; i++) {
      out.push(cut(wrappedNameLines[i], RECEIPT_W));
    }

    const notePresent = !!(l.notes && trimStr(l.notes));
    if (notePresent) {
      const noteIndent = indent + "      "; // 6 chars for 'NOTE: '
      const wrappedNotes = wrapText(`${indent}NOTE: ${trimStr(l.notes!)}`, RECEIPT_W, noteIndent);
      for (const wrapNote of wrappedNotes) {
        out.push(wrapNote);
      }
    }

    if (rowExtra > 0) {
      out.push(lr(`${indent}EXTRA`, moneyCol(rowExtra)));
    }

    out.push("");
  }

  out.push(line("-"));

  // =========================
  // TOTALI
  // =========================
  const discount = toNumber(order.discount);
  const totalBase = subtotalCalc + surchargeSum;
  const totalAfterDiscount = Math.max(0, totalBase - discount);

  out.push(lr("SUBTOTALE", moneyCol(subtotalCalc)));
  if (surchargeSum > 0) out.push(lr("EXTRA TOTALI", moneyCol(surchargeSum)));
  if (discount > 0) out.push(lr("SCONTO", `-${moneyCol(discount)}`));

  out.push(line("="));
  out.push(lr("TOTALE", moneyCol(totalAfterDiscount)));
  out.push(line("="));

  const logoBuf = await getHeaderLogo();
  if (logoBuf) parts.push(logoBuf);

  // Push the main text with padding above to separate from the logo
  // And an extra \n at the end to add a blank line before the footer
  parts.push("\n\n\n" + out.join("\n") + "\n\n");

  // FOOTER (mysagra logo + mysagra.com), bundled with the service
  const mysagraFooterBuf = await getFooterLogo();
  if (mysagraFooterBuf) parts.push(mysagraFooterBuf);

  // spazio sotto (restored to original behavior which was basically 0 because of trimEnd)
  parts.push(repeat("\n", 12).trimEnd());

  // =========================
  // SINGLE TICKETS
  // =========================
  if (singleTickets && singleTickets.length > 0) {
    const ESC = "\x1B";
    const FEED_AND_CUT = Buffer.from(ESC + "d" + "\x06" + ESC + "i", "ascii");
    const GS = "\x1D";
    const TXT_BIG = GS + "!" + "\x11"; // 2x width + 2x height
    const TXT_MEDIUM = GS + "!" + "\x01"; // double height only
    const TXT_NORMAL = GS + "!" + "\x00";

    for (const ticket of singleTickets) {
      parts.push(FEED_AND_CUT);

      const qty = ticket.quantity ?? 1;
      const name = trimStr(ticket.foodName).toUpperCase();

      let ticketStr = `\n\n${TXT_BIG}${qty}x ${name}${TXT_NORMAL}\n`;

      // Note della riga, stampate sempre
      if (trimStr(ticket.notes)) {
        for (const wrapNote of wrapText(`NOTE: ${trimStr(ticket.notes)}`, RECEIPT_W, "      ")) {
          ticketStr += `${TXT_MEDIUM}${wrapNote}${TXT_NORMAL}\n`;
        }
      }

      let subTitle = "";
      if (showNumbers()) {
        if (order.ticketNumber != null) subTitle += `N°: ${order.ticketNumber}`;
        if (codeStr(order.displayCode)) {
          if (subTitle) subTitle += ` - `;
          subTitle += `COD: ${wideCode(order.displayCode)}`;
        }
      } else {
        if (codeStr(order.displayCode)) subTitle += `CODICE: ${wideCode(order.displayCode)}`;
      }
      if (trimStr(order.customer)) {
        if (subTitle) subTitle += ` - `;
        subTitle += `CLIENTE: ${trimStr(order.customer)}`;
      }

      if (subTitle) {
        ticketStr += `${cut(subTitle, RECEIPT_W)}\n`;
      }

      ticketStr += `\n`;
      parts.push(ticketStr);

      if (mysagraFooterBuf && mysagraFooterBuf.length > 0) {
        parts.push(mysagraFooterBuf);
      }
    }
  }

  // =========================
  // STATION TICKETS
  // =========================
  if (stationTickets && stationTickets.length > 0) {
    const ESC2 = "\x1B";
    const FEED_AND_CUT2 = Buffer.from(ESC2 + "d" + "\x06" + ESC2 + "i", "ascii");
    const GS2 = "\x1D";
    const TXT_BIG2 = GS2 + "!" + "\x11";
    const TXT_MEDIUM2 = GS2 + "!" + "\x01";
    const TXT_NORMAL2 = GS2 + "!" + "\x00";
    const BOLD_ON2 = ESC2 + "E" + "\x01";
    const BOLD_OFF2 = ESC2 + "E" + "\x00";

    for (const station of stationTickets) {
      parts.push(FEED_AND_CUT2);

      // Identificatore ordine grande (numero o codice in base a tickets.showNumbers)
      const orderIdLabel = showNumbers()
        ? (order.ticketNumber != null ? `N° ${order.ticketNumber}` : codeStr(order.displayCode))
        : (codeStr(order.displayCode) || (order.ticketNumber != null ? `N° ${order.ticketNumber}` : ''));

      let ticketStr = `\n\n`;
      if (orderIdLabel) {
        ticketStr += `${TXT_BIG2}${BOLD_ON2}${orderIdLabel}${BOLD_OFF2}${TXT_NORMAL2}\n`;
      }
      ticketStr += `${TXT_BIG2}${BOLD_ON2}RITIRA A: ${trimStr(station.stationName).toUpperCase()}${BOLD_OFF2}${TXT_NORMAL2}\n`;

      // Riga secondaria: info complementare + cliente
      let subTitle = "";
      if (showNumbers()) {
        if (codeStr(order.displayCode)) subTitle += `COD: ${wideCode(order.displayCode)}`;
      } else {
        if (order.ticketNumber != null) subTitle += `N°: ${order.ticketNumber}`;
      }
      if (trimStr(order.customer)) {
        if (subTitle) subTitle += ` - `;
        subTitle += `CLIENTE: ${trimStr(order.customer)}`;
      }
      if (subTitle) ticketStr += `${cut(subTitle, RECEIPT_W)}\n`;

      ticketStr += "\n";
      for (const item of station.lines) {
        const qty = item.quantity ?? 1;
        const name = trimStr(item.foodName).toUpperCase();
        ticketStr += `${TXT_MEDIUM2}${qty}x ${name}${TXT_NORMAL2}\n`;
        if (trimStr(item.notes)) {
          ticketStr += `  -> ${trimStr(item.notes)}\n`;
        }
      }
      ticketStr += "\n";
      parts.push(ticketStr);

      if (mysagraFooterBuf && mysagraFooterBuf.length > 0) {
        parts.push(mysagraFooterBuf);
      }
    }
  }

  return parts;
}


/**
 * Bytes sent to the printer for one job: CP858 code page selection, the
 * parts (strings encoded in CP858, buffers as they are) and a final feed + cut.
 */
export function encodePrintJob(data: (string | Buffer)[] | string | Buffer): Buffer {
  const ESC = "\x1B";

  // Selezione codepage EURO (CP858)
  const SELECT_CP858 = Buffer.from(ESC + "t" + "\x13", "ascii");

  // Feed fisico + taglio
  const FEED_AND_CUT = Buffer.from(ESC + "d" + "\x06" + ESC + "i", "ascii"); // Restored feed to 6 exactly as original

  const normalized = Array.isArray(data) ? data : [data];
  const buffers: Buffer[] = [SELECT_CP858];

  for (const item of normalized) {
    if (Buffer.isBuffer(item)) {
      buffers.push(item);
    } else {
      buffers.push(iconv.encode(item, "cp858"));
    }
  }

  buffers.push(FEED_AND_CUT);
  return Buffer.concat(buffers);
}

/** Campaign of the `print-discount-codes` event, as sent by the backend. */
export interface DiscountCampaignToPrint {
  id: string;
  name: string;
  description?: string | null;
  type: 'FIXED' | 'PERCENT' | string;
  value: string | number;
  validFrom?: string | null;
  validTo?: string | null;
  active?: boolean;
  codes?: { code: string; orderId?: string | null }[];
}

/** Discount as printed on the voucher: "-20%" or "-5,00€". */
function formatDiscountValue(type: string, value: string | number): string {
  const n = toNumber(value);
  if (String(type).toUpperCase() === 'PERCENT') {
    // 20 → "20", 12.5 → "12,5"
    return `-${String(Math.round(n * 100) / 100).replace('.', ',')}%`;
  }
  return `-${formatMoney(n, 'suffix')}`;
}

/** Validity period of the campaign, or null when it has no bounds. */
function formatValidity(validFrom?: string | null, validTo?: string | null): string | null {
  const from = trimStr(validFrom) ? formatLocalDate(validFrom as string) : '';
  const to = trimStr(validTo) ? formatLocalDate(validTo as string) : '';
  if (from && to) return `Valido dal ${from} al ${to}`;
  if (to) return `Valido fino al ${to}`;
  if (from) return `Valido dal ${from}`;
  return null;
}

/**
 * Build the print job for a batch of discount vouchers, one ticket per code.
 *
 * Vouchers are printed by the hundreds, so the layout is kept as short as
 * possible: text only (no logo rasters), tighter line spacing, discount and
 * code on one line each. Between vouchers GS V 66 0 feeds the paper just
 * enough to bring the last line to the cutter and cuts there, instead of a
 * fixed feed; sendToPrinter adds the cut after the last voucher of the job.
 */
export function buildDiscountVouchers(
  campaign: DiscountCampaignToPrint,
  codes: string[]
): (string | Buffer)[] {
  const RECEIPT_W = 48; // Font A su 80mm usa 48 caratteri

  const GS = "\x1D";
  const ESC = "\x1B";
  const size = (n: number) => GS + "!" + String.fromCharCode(n);
  const TXT_NORMAL = size(0x00);
  const BOLD_ON = ESC + "E" + "\x01";
  const BOLD_OFF = ESC + "E" + "\x00";
  const ALIGN_LEFT = ESC + "a" + "\x00";
  const ALIGN_CENTER = ESC + "a" + "\x01";
  // Line spacing in dots: 28 instead of the default 30, Font A is 24 dots high
  const TIGHT_SPACING = ESC + "3" + String.fromCharCode(28);
  const DEFAULT_SPACING = ESC + "2";
  // Feed to the cutting position (+0) and partial cut
  const CUT_HERE = Buffer.from([0x1d, 0x56, 0x42, 0x00]);

  // Text in double size when it fits on one line, normal size otherwise
  const big = (text: string) =>
    (text.length * 2 <= RECEIPT_W ? size(0x11) : TXT_NORMAL) + BOLD_ON + text + BOLD_OFF + TXT_NORMAL;
  const lr = (left: string, right: string) =>
    left + " ".repeat(Math.max(1, RECEIPT_W - left.length - right.length)) + right;

  const sagraName = trimStr(getSettings()?.sagra?.name);
  const campaignName = trimStr(campaign.name);
  const description = trimStr(campaign.description);
  const value = formatDiscountValue(campaign.type, campaign.value);
  const validity = formatValidity(campaign.validFrom, campaign.validTo);

  // Everything but the code is the same on every voucher of the campaign
  let header = TIGHT_SPACING + ALIGN_CENTER;
  if (sagraName) {
    for (const l of wrapText(sagraName.toUpperCase(), RECEIPT_W)) header += `${BOLD_ON}${l}${BOLD_OFF}\n`;
  }
  header += big(`BUONO SCONTO ${value}`) + "\n";
  if (campaignName) {
    for (const l of wrapText(campaignName, RECEIPT_W)) header += `${BOLD_ON}${l}${BOLD_OFF}\n`;
  }
  if (description) {
    for (const l of wrapText(description, RECEIPT_W)) header += `${l}\n`;
  }

  let footer = "";
  if (validity) {
    for (const l of wrapText(validity, RECEIPT_W)) footer += `${l}\n`;
  }
  footer += lr("Valido per un solo ordine", "mysagra.com") + "\n";
  footer += ALIGN_LEFT + DEFAULT_SPACING;

  const parts: (string | Buffer)[] = [];
  codes.forEach((rawCode, i) => {
    const code = trimStr(rawCode).toUpperCase();
    if (i > 0) parts.push(CUT_HERE);
    parts.push(header + big(`CODICE: ${code}`) + "\n" + footer);
  });

  return parts;
}

/**
 * Send a string of data to a network printer over TCP. The IP and
 * port are sanitized to remove whitespace and invalid values. The
 * returned promise resolves when the data has been written and
 * the socket closed, and rejects on any connection error.
 */
export async function sendToPrinter(
  ip: string,
  port: number,
  data: (string | Buffer)[] | string | Buffer
): Promise<void> {

  const ipClean = trimStr(ip);
  const portClean = Number(port);

  if (!ipClean || !Number.isFinite(portClean) || portClean <= 0) {
    throw new Error(`Invalid printer address ip="${ip}" port="${port}"`);
  }

  const payload = encodePrintJob(data);

  return new Promise((resolve, reject) => {
    const client = new net.Socket();
    let settled = false;

    const overallTimeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        client.destroy();
        reject(new Error(`Timeout: printer ${ipClean}:${portClean} did not respond`));
      }
    }, 5000);

    client.connect(portClean, ipClean, () => {
      client.write(payload, () => {
        clearTimeout(overallTimeout);
        settled = true;
        client.end();
        resolve();
      });
    });

    client.on("error", (err) => {
      clearTimeout(overallTimeout);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

/**
 * Open cash drawer connected to printer via ESC/POS pin-2 pulse.
 * Fire-and-forget: rejects on connection failure (caller logs).
 */
export async function openCashDrawer(ip: string, port: number): Promise<void> {
  const ipClean = ip.trim();
  const portClean = Number(port);

  if (!ipClean || !Number.isFinite(portClean) || portClean <= 0) {
    throw new Error(`Invalid printer address ip="${ip}" port="${port}"`);
  }

  // ESC p 0 t1 t2 — pin 2, 50ms on, 500ms off
  const OPEN_DRAWER = Buffer.from([0x1b, 0x70, 0x00, 0x19, 0xfa]);

  return new Promise((resolve, reject) => {
    const client = new net.Socket();
    let settled = false;

    const overallTimeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        client.destroy();
        reject(new Error(`Timeout: printer ${ipClean}:${portClean} did not respond`));
      }
    }, 5000);

    client.connect(portClean, ipClean, () => {
      client.write(OPEN_DRAWER, () => {
        clearTimeout(overallTimeout);
        settled = true;
        client.end();
        resolve();
      });
    });

    client.on('error', (err) => {
      clearTimeout(overallTimeout);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

/**
 * Check the printer status (specifically paper status) before printing.
 * Returns "OK", "CARTA_QUASI_FINITA", or "CARTA_FINITA".
 * Throws error if connection fails or timeout.
 */
export async function getPrinterStatus(ip: string, port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const client = new net.Socket();

    // Timeout dopo 3 secondi se la stampante non risponde
    const timeout = setTimeout(() => {
      client.destroy();
      reject(new Error("Timeout: la stampante non risponde"));
    }, 3000);

    const onError = (err: Error) => {
      clearTimeout(timeout);
      client.destroy();
      reject(err);
    };

    client.on("error", onError);

    client.connect(port, ip, () => {
      // Chiediamo lo stato del rotolo di carta (DLE EOT 4)
      const queryStatus = Buffer.from([0x10, 0x04, 0x04]);
      client.write(queryStatus);
    });

    client.on("data", (data) => {
      clearTimeout(timeout);
      const statusByte = data[0];

      // Analisi del byte di risposta (Standard ESC/POS)
      // Bit 5 e 6 indicano se la carta sta finendo o è finita
      const paperEnded = (statusByte & 0x60) === 0x60;
      const paperLow = (statusByte & 0x0C) === 0x0C;

      // Rimuovi il listener prima di destroy per evitare eventi 'error' non gestiti
      client.removeListener("error", onError);
      client.destroy();

      log.debug('Paper status', { ip, port, paperEnded, paperLow });

      if (paperEnded) resolve("CARTA_FINITA");
      else if (paperLow) resolve("CARTA_QUASI_FINITA");
      else resolve("OK");
    });
  });
}

/**
 * Build a cancellation receipt. Prints a large "ORDINE ANNULLATO" header
 * followed by display code, customer name and table (when present).
 * Sent to every kitchen printer involved in the original order.
 */
export function buildCancellationReceipt(
  displayCode: string | null | undefined,
  ticketNumber: number | null | undefined,
  customer: string | null | undefined,
  table: string | null | undefined,
): string {
  const RECEIPT_W = 48;
  const out: string[] = [];

  const GS = "\x1D";
  const ESC = "\x1B";
  const TXT_NORMAL = GS + "!" + "\x00";
  const TXT_BIG = GS + "!" + "\x11";
  const TXT_MEDIUM = GS + "!" + "\x01";
  const BOLD_ON = ESC + "E" + "\x01";
  const BOLD_OFF = ESC + "E" + "\x00";

  const repeat = (ch: string, n: number) => ch.repeat(Math.max(0, n));
  const line = (ch = "-") => repeat(ch, RECEIPT_W);
  const cut = (s: string, w: number) => (s.length <= w ? s : s.slice(0, w));

  const identifier = showNumbers()
    ? (ticketNumber != null ? `N° ${ticketNumber}` : codeStr(displayCode))
    : codeStr(displayCode);

  out.push("");
  out.push(line("="));
  out.push(TXT_BIG + BOLD_ON + "ORDINE ANNULLATO: " + identifier + BOLD_OFF + TXT_NORMAL);
  if (showNumbers() && codeStr(displayCode)) {
    out.push(TXT_MEDIUM + cut(`CODICE: ${wideCode(displayCode, 0x01)}`, RECEIPT_W) + TXT_NORMAL);
  } else if (!showNumbers() && ticketNumber != null) {
    out.push(TXT_MEDIUM + `N°: ${ticketNumber}` + TXT_NORMAL);
  }
  out.push(line("="));
  out.push("");

  const customerStr = trimStr(customer);
  if (customerStr) {
    out.push(TXT_MEDIUM + cut(`CLIENTE: ${customerStr}`, RECEIPT_W) + TXT_NORMAL);
  }

  const tableStr = trimStr(table);
  if (tableStr && tableStr !== "NO_TABLE_PRESET") {
    out.push(TXT_MEDIUM + `TAVOLO: ${tableStr}` + TXT_NORMAL);
  }

  out.push("");
  out.push(line("-"));

  return out.join("\n");
}

/**
 * Build a closure report receipt with general statistics and category breakdowns.
 * Returns an array of parts where the first element is the main report and subsequent
 * elements are individual category tickets.
 */
export function buildGeneralClosureReport(reportData: any): (string | Buffer)[][] {
  const RECEIPT_W = 48;
  const receipts: (string | Buffer)[][] = [];

  const repeat = (ch: string, n: number) => ch.repeat(Math.max(0, n));
  const line = (ch = "-") => repeat(ch, RECEIPT_W);
  const cut = (s: string, w: number) => (s.length <= w ? s : s.slice(0, w));
  const padRight = (s: string, w: number) =>
    s.length >= w ? s : s + repeat(" ", w - s.length);

  const lr = (left: string, right: string) => {
    left = String(left).trimEnd();
    right = String(right).trim();
    const space = 1;
    const leftW = RECEIPT_W - right.length - space;
    const leftCut = cut(left, Math.max(0, leftW));
    return padRight(leftCut, Math.max(0, leftW)) + repeat(" ", space) + right;
  };

  // Report amounts arrive as strings: the backend serializes them from Decimal.
  const money = (value: unknown) => {
    return formatMoney(toNumber(value), 'prefix');
  };

  const GS = "\x1D";
  const ESC = "\x1B";
  const TXT_NORMAL = GS + "!" + "\x00";
  const TXT_BIG = GS + "!" + "\x11";
  const TXT_MEDIUM = GS + "!" + "\x01";
  const BOLD_ON = ESC + "E" + "\x01";
  const BOLD_OFF = ESC + "E" + "\x00";

  // =========================
  // MAIN REPORT
  // =========================
  const mainOut: string[] = [];
  const report = reportData.report;

  mainOut.push("");
  mainOut.push(TXT_BIG + BOLD_ON + "CHIUSURA GENERALE" + BOLD_OFF + TXT_NORMAL);
  mainOut.push(line("="));

  // Format timestamp
  if (report.timestamp) {
    mainOut.push(cut(`DATA: ${formatLocalDate(report.timestamp)}`, RECEIPT_W));
  }

  mainOut.push(line("-"));
  mainOut.push(TXT_MEDIUM + BOLD_ON + "RIEPILOGO GENERALE" + BOLD_OFF + TXT_NORMAL);
  mainOut.push(line("-"));

  mainOut.push(lr("Totale Ordini:", String(report.totalOrders || 0)));
  mainOut.push(lr("Incasso Totale:", money(report.totalRevenue || 0)));
  mainOut.push(lr("Incasso Contanti:", money(report.totalCashRevenue || 0)));
  mainOut.push(lr("Incasso Elettronico:", money(report.totalCardRevenue || 0)));

  // Cash Register Stats
  if (report.cashRegisterStats && report.cashRegisterStats.length > 0) {
    mainOut.push("");
    mainOut.push(line("="));
    mainOut.push(TXT_MEDIUM + BOLD_ON + "STATISTICHE PER CASSA" + BOLD_OFF + TXT_NORMAL);
    mainOut.push(line("="));

    for (const crStat of report.cashRegisterStats) {
      mainOut.push("");
      mainOut.push(BOLD_ON + cut(crStat.cashRegisterName || "Cassa", RECEIPT_W) + BOLD_OFF);
      mainOut.push(line("-"));
      mainOut.push(lr("Totale:", money(crStat.totalRevenue || 0)));
      mainOut.push(lr("Contanti:", money(crStat.totalCashRevenue || 0)));
      mainOut.push(lr("Elettronico:", money(crStat.totalCardRevenue || 0)));
    }
  }

  // Category Stats
  if (report.categoryStats && report.categoryStats.length > 0) {
    mainOut.push("");
    mainOut.push(line("="));
    mainOut.push(TXT_MEDIUM + BOLD_ON + "STATISTICHE PER CATEGORIA" + BOLD_OFF + TXT_NORMAL);
    mainOut.push(line("="));

    for (const catStat of report.categoryStats) {
      mainOut.push(lr(cut((catStat.categoryName || "Categoria").toUpperCase(), RECEIPT_W - 10), money(catStat.revenue || 0)));
    }
  }

  mainOut.push("");
  mainOut.push(line("="));
  mainOut.push("");

  receipts.push(["\n\n" + mainOut.join("\n") + "\n\n"]);

  // =========================
  // CATEGORY TICKETS
  // =========================
  if (report.categoryStats && report.categoryStats.length > 0) {
    for (const catStat of report.categoryStats) {
      const catOut: string[] = [];

      const catQty = catStat.quantity || 0;
      const catName = (catStat.categoryName || "Categoria").toUpperCase();

      catOut.push("");
      catOut.push(TXT_BIG + BOLD_ON + `${catQty}x ${catName}` + BOLD_OFF + TXT_NORMAL);
      catOut.push(line("="));

      if (catStat.foodStats && catStat.foodStats.length > 0) {
        catOut.push("");
        catOut.push(line("-"));
        catOut.push(BOLD_ON + "DETTAGLIO PRODOTTI" + BOLD_OFF);
        catOut.push(line("-"));

        for (const foodStat of catStat.foodStats) {
          catOut.push("");
          catOut.push(cut(`${foodStat.quantity || 0}x ${foodStat.foodName || "Prodotto"}`, RECEIPT_W));
        }
      }

      catOut.push("");
      catOut.push(line("="));
      catOut.push("");

      receipts.push(["\n\n" + catOut.join("\n") + "\n\n"]);
    }
  }

  return receipts;
}
