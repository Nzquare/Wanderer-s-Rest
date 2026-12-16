import type { KitchenTicketEntry, KitchenTicketOrder } from "@/components/pos/kitchen-ticket";

/**
 * Raw ESC/POS formatting for network thermal printers that don't speak
 * AirPrint — e.g. a WiFi printer that only listens for raw bytes on a TCP
 * port (§Network thermal printer / print bridge). Browsers (iOS Safari
 * included) can only ever print through the OS print dialog, which
 * requires AirPrint; this is the alternate path for printers that don't
 * have it, routed through a small local bridge program (see
 * print-bridge/) that relays these bytes over a raw TCP socket.
 *
 * Plain-text analog of the HTML receipt/ticket, built from the exact same
 * structured data (KitchenTicketEntry/ReceiptSnapshot) — not a visual
 * clone of the print-area markup. Codepage support varies a lot between
 * cheap thermal printers, so this sticks to UTF-8 text; non-Latin
 * characters (e.g. Thai) may not render correctly on every model.
 */

const ESC = 0x1b;
const GS = 0x1d;

class EscposBuilder {
  private chunks: Uint8Array[] = [];

  private push(...bytes: number[]) {
    this.chunks.push(new Uint8Array(bytes));
  }

  init(): this {
    this.push(ESC, 0x40); // ESC @ — initialize
    return this;
  }

  align(mode: "left" | "center" | "right"): this {
    const n = mode === "center" ? 1 : mode === "right" ? 2 : 0;
    this.push(ESC, 0x61, n); // ESC a n
    return this;
  }

  bold(on: boolean): this {
    this.push(ESC, 0x45, on ? 1 : 0); // ESC E n
    return this;
  }

  big(on: boolean): this {
    this.push(GS, 0x21, on ? 0x11 : 0x00); // GS ! n — double width+height
    return this;
  }

  text(str: string): this {
    this.chunks.push(new TextEncoder().encode(str));
    return this;
  }

  line(str = ""): this {
    this.text(str);
    this.push(0x0a);
    return this;
  }

  hr(width: number, char = "-"): this {
    return this.line(char.repeat(width));
  }

  feed(lines = 1): this {
    this.push(ESC, 0x64, lines); // ESC d n — print and feed n lines
    return this;
  }

  cut(): this {
    this.push(GS, 0x56, 0x42, 0x00); // GS V 66 0 — feed and full cut
    return this;
  }

  /** ESC p m t1 t2 — kicks the cash drawer connected to the printer's
   * own drawer port (nearly every thermal/receipt printer has one; the
   * drawer itself has no network connection of its own, it just rides
   * on the printer's kick-out cable). m=0 is drawer pin 2, the standard
   * wiring; t1/t2 are the on/off pulse widths in 2ms units — 25/250
   * (~50ms/~500ms) is the widely-used default every POS system ships. */
  openDrawer(): this {
    this.push(ESC, 0x70, 0x00, 25, 250);
    return this;
  }

  /** The standard Epson "2D barcode" QR command block (GS ( k ...),
   * cloned by virtually every ESC/POS thermal printer — the printer
   * itself renders the QR code from the raw URL text, so there's no
   * image to rasterize or embed. moduleSize is the dot size in printer
   * units (1-16; 4-8 is a typical readable range on receipt paper). */
  qrCode(data: string, moduleSize = 6, errorCorrection: "L" | "M" | "Q" | "H" = "M"): this {
    const ecLevel = { L: 48, M: 49, Q: 50, H: 51 }[errorCorrection];
    const dataBytes = new TextEncoder().encode(data);

    this.push(GS, 0x28, 0x6b, 0x04, 0x00, 0x31, 0x41, 0x32, 0x00); // select model 2
    this.push(GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x43, moduleSize); // module size
    this.push(GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x45, ecLevel); // error correction level

    // Store the data to print — a variable-length command, so its pL/pH
    // length prefix (low byte, high byte) covers everything after pH:
    // cn + fn + m + the data itself.
    const storeLen = dataBytes.length + 3;
    this.push(GS, 0x28, 0x6b, storeLen & 0xff, (storeLen >> 8) & 0xff, 0x31, 0x50, 0x30);
    this.chunks.push(dataBytes);

    this.push(GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x51, 0x30); // print the stored QR code
    return this;
  }

  /** GS v 0 — prints a 1-bit monochrome raster image (the café logo).
   * `widthBytes` is the row width in BYTES (8 px/byte, MSB first), not
   * pixels — see rasterizeLogo below, which already produces data in
   * this packed form. */
  rasterImage(widthBytes: number, heightPx: number, bits: Uint8Array): this {
    this.push(
      GS,
      0x76,
      0x30,
      0x00,
      widthBytes & 0xff,
      (widthBytes >> 8) & 0xff,
      heightPx & 0xff,
      (heightPx >> 8) & 0xff,
    );
    this.chunks.push(bits);
    return this;
  }

  /** Same as line(str), except text containing Thai characters is
   * rendered as a small raster image instead of plain ESC/POS text bytes
   * (§Thai note garbling on the kitchen ticket) — this command set's
   * "UTF-8 text" (see this file's own top-of-file doc comment) is really
   * however the specific printer model's selected codepage decodes those
   * bytes, which on cheap thermal printers is essentially never actually
   * UTF-8. A customer- or staff-typed Thai note sent as plain text came
   * out as garbled Latin-ish characters — each Thai character's
   * multi-byte UTF-8 sequence decoded as several wrong single-byte
   * glyphs. Rasterizing sidesteps codepages entirely, the same fix this
   * file already uses for the café logo. ASCII-only text (the common
   * case) is completely unaffected — still plain text, byte for byte. */
  lineAuto(str: string, maxWidthPx: number): this {
    if (!str) return this.line("");
    if (!THAI_RE.test(str)) return this.line(str);
    const raster = rasterizeTextLine(str, maxWidthPx);
    if (!raster) return this.line(str); // Canvas unavailable — degrade to garbled text rather than drop the line.
    return this.rasterImage(raster.widthBytes, raster.heightPx, raster.bits);
  }

  build(): Uint8Array {
    const total = this.chunks.reduce((n, c) => n + c.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }
}

/** 58mm/80mm thermal paper fits roughly 32/48 monospace columns at normal font size. */
function columnsFor(printerWidthMm: number): number {
  return printerWidthMm === 58 ? 32 : 48;
}

/** 576/384 dots is the standard 203dpi print width for 80mm/58mm paper —
 * leaves a small margin either side rather than filling the printer's
 * absolute maximum. Shared by the logo raster and lineAuto's Thai-text
 * raster (§Thai note garbling on the kitchen ticket) — both need the
 * same "how wide is the paper, in pixels" answer. */
function pxWidthFor(printerWidthMm: number): number {
  return printerWidthMm === 58 ? 320 : 480;
}

/** Thai script's Unicode block — anything in here can't safely go
 * through this file's plain-text ESC/POS path (see lineAuto). */
const THAI_RE = /[฀-๿]/;

/** Whole baht, no decimals — matches every on-screen bill/receipt figure
 * in the app (all use .toFixed(0)), unlike this printer's own raw
 * numbers (e.g. a rank discount computed as a straight percentage —
 * ฿175 * 5% — comes out to 8.75, not a whole number) which would
 * otherwise print with decimals the app itself never shows. */
function money(amount: number): string {
  return Math.round(amount).toLocaleString();
}

/** Same as money(), but with cents shown (§show decimal numbers on the
 * receipt) — only the final receipt (buildReceiptEscpos) uses this;
 * every other document here (kitchen ticket, invoice, shift summary)
 * stays whole baht. */
function moneyDecimal(amount: number): string {
  return amount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** Right-pads/truncates a label and right-aligns an amount within `width` columns. */
function row(label: string, amount: string, width: number): string {
  const gap = Math.max(1, width - label.length - amount.length);
  return label.slice(0, width - amount.length - 1) + " ".repeat(gap) + amount;
}

/** Same rounding/formatting as receipt-view.tsx's formatMinutesShort —
 * duplicated here (rather than imported) since that one lives in a React
 * component module and this file has no React dependency otherwise.
 * billableMinutes/elapsed-time values carry fractional minutes (computed
 * from a live duration in ms), so printing them raw showed up as e.g.
 * "21.54195 min" instead of a clean whole number. */
interface LogoRaster {
  widthBytes: number;
  heightPx: number;
  bits: Uint8Array;
}

/**
 * Loads the café logo and converts it to a 1-bit monochrome ESC/POS
 * raster image (see EscposBuilder.rasterImage), resized to fit
 * `maxWidthPx` wide. There's no "print an image" ESC/POS command — this
 * is the actual command set's own way of putting a picture on the
 * paper, so the logo isn't just left off the thermal receipt the way an
 * unsupported Thai character would be.
 *
 * Runs entirely in the browser (Canvas API) since the print bridge only
 * relays bytes — it has no way to decode or resize an image itself,
 * so all of that has to happen client-side before the bytes are sent.
 * Returns null (never throws) if the image can't be loaded — a missing
 * file or a remote URL blocked by CORS shouldn't stop the rest of the
 * receipt from printing, just the logo.
 */
async function rasterizeLogo(url: string, maxWidthPx: number): Promise<LogoRaster | null> {
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.crossOrigin = "anonymous";
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("logo image failed to load"));
      el.src = url;
    });
    if (!img.naturalWidth || !img.naturalHeight) return null;

    const scale = Math.min(1, maxWidthPx / img.naturalWidth);
    const drawWidthPx = Math.max(1, Math.round(img.naturalWidth * scale));
    const heightPx = Math.max(1, Math.round(img.naturalHeight * scale));
    // Raster rows are byte-packed, 8 pixels per byte — round the canvas
    // width up to a multiple of 8 (padded with white) rather than
    // distort the image to fit exactly.
    const widthBytes = Math.ceil(drawWidthPx / 8);
    const widthPx = widthBytes * 8;

    const canvas = document.createElement("canvas");
    canvas.width = widthPx;
    canvas.height = heightPx;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, widthPx, heightPx);
    ctx.drawImage(img, 0, 0, drawWidthPx, heightPx);
    const { data } = ctx.getImageData(0, 0, widthPx, heightPx);

    const bits = new Uint8Array(widthBytes * heightPx);
    for (let y = 0; y < heightPx; y++) {
      for (let xByte = 0; xByte < widthBytes; xByte++) {
        let byte = 0;
        for (let bit = 0; bit < 8; bit++) {
          const x = xByte * 8 + bit;
          const idx = (y * widthPx + x) * 4;
          const alpha = data[idx + 3];
          // Transparent pixels (common around a logo's edges) count as
          // blank/white, not black — a plain luminance threshold
          // otherwise. No dithering: a logo's bold shapes read fine on
          // a 1-bit thermal printer without it, and dithering would
          // just add noise at this resolution.
          const luminance = alpha === 0 ? 255 : 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
          if (luminance < 128) byte |= 0x80 >> bit;
        }
        bits[y * widthBytes + xByte] = byte;
      }
    }
    return { widthBytes, heightPx, bits };
  } catch {
    return null;
  }
}

/**
 * Renders one line of text as a 1-bit monochrome raster (see
 * EscposBuilder.lineAuto) — same packing as rasterizeLogo, but with no
 * image to load there's nothing async about it. Shrinks the font just
 * enough to fit `maxWidthPx` for a long line, down to a floor, rather
 * than silently clipping it.
 */
function rasterizeTextLine(text: string, maxWidthPx: number, fontPx = 28): LogoRaster | null {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const margin = 4;
  const minFontPx = 14;
  let size = fontPx;
  ctx.font = `${size}px sans-serif`;
  while (ctx.measureText(text).width > maxWidthPx - margin * 2 && size > minFontPx) {
    size -= 2;
    ctx.font = `${size}px sans-serif`;
  }
  const textWidthPx = Math.min(maxWidthPx - margin * 2, Math.ceil(ctx.measureText(text).width));
  const drawWidthPx = Math.max(1, textWidthPx + margin * 2);
  // Raster rows are byte-packed, 8 pixels per byte — same rounding as
  // rasterizeLogo.
  const widthBytes = Math.ceil(drawWidthPx / 8);
  const widthPx = widthBytes * 8;
  const heightPx = Math.ceil(size * 1.4);

  // Resizing the canvas clears both its pixel data and the context's
  // drawing state (font included) — re-set what's needed after.
  canvas.width = widthPx;
  canvas.height = heightPx;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, widthPx, heightPx);
  ctx.fillStyle = "#000";
  ctx.font = `${size}px sans-serif`;
  ctx.textBaseline = "top";
  ctx.fillText(text, margin, margin);
  const { data } = ctx.getImageData(0, 0, widthPx, heightPx);

  const bits = new Uint8Array(widthBytes * heightPx);
  for (let y = 0; y < heightPx; y++) {
    for (let xByte = 0; xByte < widthBytes; xByte++) {
      let byte = 0;
      for (let bit = 0; bit < 8; bit++) {
        const x = xByte * 8 + bit;
        const idx = (y * widthPx + x) * 4;
        const luminance = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
        if (luminance < 128) byte |= 0x80 >> bit;
      }
      bits[y * widthBytes + xByte] = byte;
    }
  }
  return { widthBytes, heightPx, bits };
}

function formatMinutesShort(totalMinutes: number): string {
  const whole = Math.max(0, Math.round(totalMinutes));
  const h = Math.floor(whole / 60);
  const m = whole % 60;
  if (h === 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}

/** "Regular 1 - Student 1" — headcount per pricing type (§indicate how
 * many players per pricing type on the bill), not just the total player
 * count. Counts in first-seen order rather than alphabetically, so it
 * reads in the same order players were added to the table. */
function pricingTypeCounts(lines: { pricingTypeName?: string | null }[]): string {
  const order: string[] = [];
  const counts = new Map<string, number>();
  for (const l of lines) {
    const name = l.pricingTypeName ?? "Other";
    if (!counts.has(name)) order.push(name);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return order.map((name) => `${name} ${counts.get(name)}`).join(" - ");
}

/** Whole hours only, for the receipt's playtime display — more than 15
 * minutes past the hour mark rounds up to the next hour, matching how
 * staff think about it ("just over 2 hours, call it 3") rather than
 * showing the exact minutes. */
function formatPlaytimeHours(totalMinutes: number): string {
  const whole = Math.max(0, Math.round(totalMinutes));
  const h = Math.floor(whole / 60) + (whole % 60 > 15 ? 1 : 0);
  return `${h}h`;
}

/** Just the cash-drawer kick command (§automatic cash drawer open) — no
 * paper is printed or fed, so init() is skipped too; the printer just
 * relays the pulse out to the drawer the instant it gets this byte
 * sequence. */
export function buildOpenDrawerEscpos(): Uint8Array {
  return new EscposBuilder().openDrawer().build();
}

export function buildKitchenTicketEscpos(
  entries: KitchenTicketEntry[],
  printerWidthMm: number,
): Uint8Array {
  const cols = columnsFor(printerWidthMm);
  const maxWidthPx = pxWidthFor(printerWidthMm);
  const b = new EscposBuilder().init();
  entries.forEach((entry, i) => {
    writeTicket(b, entry.ticket, entry.station, cols, maxWidthPx);
    b.feed(3).cut();
    if (i < entries.length - 1) b.feed(1);
  });
  return b.build();
}

function writeTicket(
  b: EscposBuilder,
  order: KitchenTicketOrder,
  station: string,
  cols: number,
  maxWidthPx: number,
) {
  const sourceLabel: Record<string, string> = {
    STAFF: "Staff order",
    CUSTOMER_QR: "Customer order",
    CASHIER: "Cashier order",
  };
  b.align("center").bold(true);
  if (order.cancelled) {
    b.line(`*** CANCELLED - ${station.toUpperCase()} ***`);
  } else {
    b.line(`${station.toUpperCase()} ORDER`);
  }
  b.bold(false)
    .big(true)
    .line(`TABLE ${order.tableCode}`)
    .big(false)
    .line(sourceLabel[order.source] ?? order.source)
    .line(new Date(order.createdAt).toLocaleString())
    .align("left")
    .hr(cols, "=");

  for (const item of order.items) {
    // Big bold item lines (§Kitchen order printing) — kitchen staff read
    // this fast, from a distance, same reasoning as the on-screen
    // ticket's own text-lg item lines. Modifiers/combo picks/notes stay
    // normal size, indented, so they're legible but don't compete with
    // the item name for attention.
    b.bold(true).big(true).line(`${item.quantity}x ${item.nameEn}`).big(false).bold(false);
    for (const name of item.modifierNames) b.line(`  + ${name}`);
    for (const cs of item.comboSelections) b.line(`  ${cs.slotNameEn}: ${cs.nameEn}`);
    // Thai-aware (§Thai note garbling on the kitchen ticket) — a
    // customer or staff member types this note in whatever language
    // they order in, often Thai, unlike every other field on this
    // ticket (always nameEn).
    if (item.notes) b.lineAuto(`  Note: ${item.notes}`, maxWidthPx);
  }

  if (order.cancelled) {
    b.hr(cols, "-").align("center").bold(true).line("DO NOT PREPARE - DISCARD").bold(false).align("left");
  }

  if (order.notes) {
    b.hr(cols, "-").lineAuto(`Order note: ${order.notes}`, maxWidthPx);
  }
}

/** A table's customer-facing "scan to order" slip (§6) — same content as
 * the browser print area in table-detail.tsx, printed via the bridge
 * instead when configured. The printer renders the QR code itself from
 * the URL text (see EscposBuilder.qrCode above), not an embedded image. */
export function buildQrSlipEscpos(opts: {
  cafeName: string;
  tableCode: string;
  url: string;
}): Uint8Array {
  const b = new EscposBuilder().init();
  b.align("center")
    .bold(true)
    .line(opts.cafeName)
    .bold(false)
    .line(`Table ${opts.tableCode} - Scan to order`)
    .feed(1)
    .qrCode(opts.url)
    .feed(3)
    .cut();
  return b.build();
}

export interface EscposInvoiceSnapshot {
  table: { code: string };
  /** Caller computes these the same way the on-screen bill does
   * (checkout-client.tsx's own isHourly/showAllDay) rather than this
   * file re-deriving them from pricingModel, so both stay in sync with
   * exactly one source of truth. */
  isHourly: boolean;
  showAllDay: boolean;
  tableFeeLines: {
    playerId: string;
    billableMinutes: number;
    fee: number;
    cappedAtDailyCap?: boolean;
    pricingTypeName?: string | null;
  }[];
  itemsByCategory: {
    categoryName: string;
    items: { nameEn: string; quantity: number; lineTotal: number }[];
  }[];
  appliedDiscounts: { label: string; amount: number; isFreeItem?: boolean; isExpBonus?: boolean }[];
  bill: { subtotalTableFee: number; serviceChargeAmount: number; taxAmount: number; total: number };
  /** Appends a scan-to-pay PromptPay QR to this same slip (§Combine
   * invoice + PromptPay QR into one bill) instead of a separate printout
   * — one physical slip a guest can both review and pay from. Omitted
   * when no PromptPay ID is configured (see checkout-client.tsx). */
  promptPay?: { qrValue: string; qrAmount: number } | null;
}

/** The pre-payment "Print Invoice" slip at checkout (not a receipt — the
 * guest reviews/pays at the counter, same wording as the on-screen
 * card). Mirrors checkout-client.tsx's #invoice-print-area markup,
 * built from the same checkout preview data. */
export function buildInvoiceEscpos(
  snapshot: EscposInvoiceSnapshot,
  opts: { cafeName: string; printerWidthMm: number },
): Uint8Array {
  const cols = columnsFor(opts.printerWidthMm);
  const b = new EscposBuilder().init();

  b.align("center")
    .bold(true)
    .line(opts.cafeName)
    .bold(false)
    .line(`Invoice - Table ${snapshot.table.code}`)
    .line(new Date().toLocaleString())
    .align("left")
    .hr(cols, "=");

  b.line(row(snapshot.showAllDay ? "All day" : "Playtime", money(snapshot.bill.subtotalTableFee), cols));
  if (snapshot.tableFeeLines.length > 1) {
    b.line(`  ${pricingTypeCounts(snapshot.tableFeeLines)}`);
  }
  if (snapshot.isHourly && snapshot.tableFeeLines.length > 1) {
    snapshot.tableFeeLines.forEach((line, i) => {
      const label = `  P${i + 1}${line.pricingTypeName ? ` (${line.pricingTypeName})` : ""}`;
      const detail = line.cappedAtDailyCap ? "All day" : formatMinutesShort(line.billableMinutes);
      b.line(row(`${label} ${detail}`, money(line.fee), cols));
    });
  }

  for (const cat of snapshot.itemsByCategory) {
    if (cat.items.length === 0) continue;
    for (const item of cat.items) {
      b.line(row(`${item.quantity}x ${item.nameEn}`, money(item.lineTotal), cols));
    }
  }

  for (const d of snapshot.appliedDiscounts) {
    if (d.isFreeItem) b.line(`+ ${d.label}`);
    else if (d.isExpBonus) b.line(`* ${d.label}`);
    else b.line(row(d.label, `-${money(d.amount)}`, cols));
  }

  if (snapshot.bill.serviceChargeAmount > 0) {
    b.line(row("Service charge", money(snapshot.bill.serviceChargeAmount), cols));
  }
  if (snapshot.bill.taxAmount > 0) {
    b.line(row("Tax", money(snapshot.bill.taxAmount), cols));
  }

  b.hr(cols, "=")
    .bold(true)
    .line(row("TOTAL", money(snapshot.bill.total), cols))
    .bold(false)
    .align("center");

  if (snapshot.promptPay) {
    b.feed(1)
      .qrCode(snapshot.promptPay.qrValue)
      .feed(1)
      .bold(true)
      .line(`Scan to pay THB ${snapshot.promptPay.qrAmount.toFixed(2)}`)
      .bold(false)
      .line("PromptPay - show staff once paid");
  }

  b.line("This is not a receipt - pay at the counter.").feed(3).cut();

  return b.build();
}

export interface EscposShiftSummarySnapshot {
  openedAt: string | Date;
  closedAt: string | Date;
  openedByName: string;
  closedByName: string | null;
  startingCash: number;
  byMethod: { name: string; total: number }[];
  totalSales: number;
  playtimeRevenue: number;
  foodDrinkRevenue: number;
  discountsTotal: number;
  sessionsServed: number;
  ordersCount: number;
  byCategory: { categoryName: string; revenue: number }[];
  expectedCash: number;
  /** Null for a force-closed shift (§Automatic shift close) — nothing was
   * physically counted, so there's nothing to show here or compare
   * against (see the forceClosed line below instead). */
  actualCashCounted: number | null;
  cashDifference: number | null;
}

/** The "Z report" printed (auto, on close) when a shift ends (§Daily
 * summary on shift close) — everything that moved through this one shift,
 * handed straight to whoever's reconciling the drawer instead of making
 * them go dig it out of Back Office → Reports afterward. */
export function buildShiftSummaryEscpos(
  snapshot: EscposShiftSummarySnapshot,
  opts: { cafeName: string; printerWidthMm: number },
): Uint8Array {
  const cols = columnsFor(opts.printerWidthMm);
  const b = new EscposBuilder().init();

  b.align("center")
    .bold(true)
    .line(opts.cafeName)
    .line("Shift Summary")
    .bold(false)
    .line(`Opened ${new Date(snapshot.openedAt).toLocaleString()} - ${snapshot.openedByName}`)
    .line(
      `Closed ${new Date(snapshot.closedAt).toLocaleString()}${snapshot.closedByName ? ` - ${snapshot.closedByName}` : ""}`,
    )
    .align("left")
    .hr(cols, "=");

  b.line(row("Starting cash", money(snapshot.startingCash), cols));
  for (const m of snapshot.byMethod) {
    b.line(row(m.name, money(m.total), cols));
  }
  b.bold(true).line(row("Total sales", money(snapshot.totalSales), cols)).bold(false);

  b.hr(cols, "-");
  b.line(row("Playtime revenue", money(snapshot.playtimeRevenue), cols));
  b.line(row("Menu sales", money(snapshot.foodDrinkRevenue), cols));
  // Every menu category that actually sold something this shift, not
  // just food/drink (§not only food & drinks should be categorized) — a
  // café's menu can have its own non-food categories too (e.g. Goods).
  for (const c of snapshot.byCategory) {
    b.line(row(`  ${c.categoryName}`, money(c.revenue), cols));
  }
  if (snapshot.discountsTotal > 0) {
    b.line(row("Discounts given", `-${money(snapshot.discountsTotal)}`, cols));
  }

  b.hr(cols, "-");
  b.line(row("Tables served", String(snapshot.sessionsServed), cols));
  b.line(row("Orders", String(snapshot.ordersCount), cols));

  b.hr(cols, "=");
  b.line(row("Expected cash", money(snapshot.expectedCash), cols));
  if (snapshot.actualCashCounted != null && snapshot.cashDifference != null) {
    b.line(row("Actual cash counted", money(snapshot.actualCashCounted), cols));
    b.bold(true).line(
      row(
        "Difference",
        `${snapshot.cashDifference >= 0 ? "+" : ""}${money(snapshot.cashDifference)}`,
        cols,
      ),
    ).bold(false);
  } else {
    b.align("center").line("Force-closed - no cash count taken").align("left");
  }

  b.feed(3).cut();
  return b.build();
}

export interface EscposReceiptSnapshot {
  receiptNumber: string;
  table: { code: string; name: string };
  players: number;
  tableFeeLines?: {
    playerId: string;
    billableMinutes: number;
    fee: number;
    cappedAtDailyCap?: boolean;
    pricingTypeName?: string | null;
  }[];
  pricingModel?: string;
  /** Computed by the caller the same way the on-screen receipt computes
   * them (receipt-view.tsx's own isHourly/showAllDay), rather than
   * re-derived here, so both stay in sync with one source of truth. */
  isHourly: boolean;
  showAllDay: boolean;
  itemsByCategory?: {
    categoryName: string;
    subtotal: number;
    items: { nameEn: string; quantity: number; lineTotal: number }[];
  }[];
  foodDrinkItems?: { nameEn: string; quantity: number; lineTotal: number }[];
  discounts: { label: string; amount: number; isFreeItem?: boolean; isExpBonus?: boolean }[];
  bill: {
    subtotalTableFee: number;
    subtotalFoodDrink: number;
    serviceChargeAmount: number;
    taxAmount: number;
    total: number;
  };
  payments: { method: string; amount: number; cashReceived?: number; change?: number }[];
  member: {
    adventurerName: string;
    memberCode?: string;
    classNameEn?: string | null;
  } | null;
  expAwarded: number;
  lifetimeExpAfter?: number | null;
  levelAfter?: number | null;
  rankNameAfter?: string | null;
  unlockedAchievements?: { nameEn: string }[];
  staff: string;
  closedAt: string;
}

export async function buildReceiptEscpos(
  snapshot: EscposReceiptSnapshot,
  opts: {
    cafeName: string;
    receiptFooter: string;
    printerWidthMm: number;
    logoUrl?: string | null;
    /** "CUSTOMER COPY" / "CAFE COPY" banner (§auto-print two receipt
     * copies) — omitted entirely for a single, unlabeled print. */
    copyLabel?: string;
  },
): Promise<Uint8Array> {
  const cols = columnsFor(opts.printerWidthMm);
  const b = new EscposBuilder().init();

  b.align("center");
  if (opts.logoUrl) {
    const logo = await rasterizeLogo(opts.logoUrl, pxWidthFor(opts.printerWidthMm));
    if (logo) b.rasterImage(logo.widthBytes, logo.heightPx, logo.bits).feed(1);
  }
  b.bold(true)
    .line(opts.cafeName)
    .bold(false)
    .line(`Receipt #${snapshot.receiptNumber}`)
    .line(new Date(snapshot.closedAt).toLocaleString());
  if (opts.copyLabel) {
    b.bold(true).line(`*** ${opts.copyLabel} ***`).bold(false);
  }
  b.align("left").hr(cols, "=");

  b.line(`Table ${snapshot.table.code} - ${snapshot.players} player${snapshot.players === 1 ? "" : "s"}`);
  b.line(`Staff: ${snapshot.staff}`);
  if (snapshot.member) {
    b.line(`Member: ${snapshot.member.adventurerName}`);
    if (snapshot.member.classNameEn) b.line(`Class: ${snapshot.member.classNameEn}`);
    b.bold(true).line(`+${snapshot.expAwarded} EXP`).bold(false);
    if (snapshot.lifetimeExpAfter != null && snapshot.levelAfter != null) {
      const rank = snapshot.rankNameAfter ? ` - ${snapshot.rankNameAfter}` : "";
      b.line(`Total ${snapshot.lifetimeExpAfter} EXP - Level ${snapshot.levelAfter}${rank}`);
    }
  }
  b.hr(cols, "-");

  if (snapshot.bill.subtotalTableFee > 0) {
    const playtimeMinutes =
      snapshot.tableFeeLines && snapshot.tableFeeLines.length > 0
        ? Math.max(...snapshot.tableFeeLines.map((l) => l.billableMinutes))
        : null;
    // Which pricing type actually billed this (Regular, Student, D&D
    // Trial, ...) — only shown when every player agrees on one; mixed
    // pricing per table already gets disambiguated in the per-player
    // breakdown below instead.
    const pricingNames = new Set(
      (snapshot.tableFeeLines ?? []).map((l) => l.pricingTypeName).filter((n): n is string => !!n),
    );
    const pricingName = pricingNames.size === 1 ? [...pricingNames][0] : null;
    const playtimeBase = snapshot.showAllDay ? "All day" : "Playtime";
    const playtimeWithName = pricingName ? `${playtimeBase} (${pricingName})` : playtimeBase;
    const playtimeLabel =
      !snapshot.showAllDay && playtimeMinutes != null
        ? `${playtimeWithName} ${formatPlaytimeHours(playtimeMinutes)}`
        : playtimeWithName;
    b.line(row(playtimeLabel, moneyDecimal(snapshot.bill.subtotalTableFee), cols));
    if (snapshot.tableFeeLines && snapshot.tableFeeLines.length > 1) {
      b.line(`  ${pricingTypeCounts(snapshot.tableFeeLines)}`);
    }
    if (snapshot.isHourly && snapshot.tableFeeLines && snapshot.tableFeeLines.length > 1) {
      snapshot.tableFeeLines.forEach((l, i) => {
        const label = `  P${i + 1}${l.pricingTypeName ? ` (${l.pricingTypeName})` : ""}`;
        const detail = l.cappedAtDailyCap ? "All day" : formatPlaytimeHours(l.billableMinutes);
        b.line(row(`${label} ${detail}`, moneyDecimal(l.fee), cols));
      });
    }
  }

  const categories =
    snapshot.itemsByCategory ??
    (snapshot.foodDrinkItems && snapshot.foodDrinkItems.length > 0
      ? [{ categoryName: "Food/drink", subtotal: snapshot.bill.subtotalFoodDrink, items: snapshot.foodDrinkItems }]
      : []);
  for (const cat of categories) {
    if (cat.items.length === 0) continue;
    b.line(row(cat.categoryName, moneyDecimal(cat.subtotal), cols));
    for (const item of cat.items) {
      b.line(row(`  ${item.quantity}x ${item.nameEn}`, moneyDecimal(item.lineTotal), cols));
    }
  }

  b.bold(true)
    .line(row("Subtotal", moneyDecimal(snapshot.bill.subtotalTableFee + snapshot.bill.subtotalFoodDrink), cols))
    .bold(false);

  for (const d of snapshot.discounts.filter((d) => d.isFreeItem)) b.line(`+ ${d.label}`);
  for (const d of snapshot.discounts.filter((d) => d.isExpBonus)) b.line(`* ${d.label}`);
  for (const d of snapshot.discounts.filter((d) => !d.isFreeItem && !d.isExpBonus)) {
    b.line(row(d.label, `-${moneyDecimal(d.amount)}`, cols));
  }
  if (snapshot.bill.serviceChargeAmount > 0) {
    b.line(row("Service charge", moneyDecimal(snapshot.bill.serviceChargeAmount), cols));
  }
  if (snapshot.bill.taxAmount > 0) {
    b.line(row("Tax", moneyDecimal(snapshot.bill.taxAmount), cols));
  }

  b.hr(cols, "=")
    .bold(true)
    .line(row("TOTAL", moneyDecimal(snapshot.bill.total), cols))
    .bold(false)
    .hr(cols, "-");

  for (const p of snapshot.payments) {
    b.line(row(p.method, moneyDecimal(p.amount), cols));
    if (p.cashReceived != null) b.line(row("  Received", moneyDecimal(p.cashReceived), cols));
    if (p.change != null && p.change > 0) b.line(row("  Change", moneyDecimal(p.change), cols));
  }

  if (snapshot.member) {
    b.hr(cols, "-").align("center").line(`EXP earned: +${snapshot.expAwarded}`).align("left");
  }

  if (snapshot.unlockedAchievements && snapshot.unlockedAchievements.length > 0) {
    b.hr(cols, "-").align("center").bold(true).line("Achievement Unlocked").bold(false);
    for (const a of snapshot.unlockedAchievements) b.line(a.nameEn);
    b.align("left");
  }

  b.align("center");
  if (opts.receiptFooter) b.line(opts.receiptFooter);
  b.feed(3).cut();

  return b.build();
}

export interface PrintBridgeTarget {
  bridgeUrl: string;
  ip: string;
  port: number;
}

function base64FromBytes(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

/**
 * POSTs raw ESC/POS bytes to the local print-bridge program (see
 * print-bridge/server.js), which relays them to the printer over a plain
 * TCP socket. The bridge runs on the user's own LAN (a PC/Mac left
 * running), reachable from the iPad over plain HTTP — browsers can make
 * fetch() calls to a local IP even though they can't open a raw TCP
 * socket themselves.
 */
export async function printViaBridge(bytes: Uint8Array, target: PrintBridgeTarget): Promise<void> {
  const url = `${target.bridgeUrl.replace(/\/+$/, "")}/print`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ip: target.ip, port: target.port, data: base64FromBytes(bytes) }),
    });
  } catch {
    throw new Error(`Couldn't reach the print bridge at ${target.bridgeUrl}. Is it running?`);
  }
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error || `Print bridge returned ${res.status}`);
  }
}
