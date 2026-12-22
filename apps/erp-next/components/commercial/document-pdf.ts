import logo from './demac-letterhead.json' with { type: 'json' };

// Customer-facing projection only. The caller supplies a reconciled document or an explicit draft.
export const canDownloadPdf = true;
export type CustomerCopy = {
  type: 'invoice' | 'estimate';
  draft: boolean;
  number?: string;
  date: string;
  dueDate?: string;
  terms?: string;
  customerName: string;
  propertyName?: string;
  lines: {
    name: string; description: string; quantity: string; rate?: string;
    unitCents: number; discountCents: number; totalCents: number;
  }[];
  totalCents: number;
  notes: string[];
  balanceCents?: number;
};

// Customer-facing details supplied on DEMAC's reference invoice. These are not
// an account selector, a payment instruction for the ledger, or a catalog rule.
export const invoiceBrand = {
  logoSrc: 'data:image/png;base64,' + logo.png,
  logoAlt: 'D.E.M.A.C Professional Cooling Solutions',
  legal: 'DEMAC Professional Cooling Solutions V.B.A.',
  address: 'Morgenster 88, Aruba',
  email: 'sales@demac-aruba.com',
  phone: '+297 564-2625',
  bank: 'Aruba Bank',
  beneficiary: 'DEMAC',
  account: '6033680190',
  registration: 'KVK # H55076.0',
  tax: 'Tax ID 10038158',
  warranty: 'All AC units purchased from us come with a standard 1-year warranty that covers the entire unit. ' +
    'If installation is performed by our team, the warranty is extended to 2 years. Furthermore, if the unit is serviced ' +
    'by our professional technicians at least every six months, as recommended for regular use ' +
    '(with a more rigorous service schedule for heavy-duty use), the warranty can be extended for up to 5 years.',
  thanks: 'Thank you for choosing DEMAC for your air conditioning needs.',
} as const;

// Fold styled alphabets before wrapping. Global NFKC would corrupt quantities
// and units (½, m², µ). Recompose accented letters after folding their base.
export function customerText(value: string) {
  return value.replace(/[\u{1D400}-\u{1D7FF}\u2102-\u2149\uFB00-\uFB06\uFF01-\uFF5E]/gu,
    c => c.normalize('NFKC')).normalize('NFC')
    .replace(/(\d)(?=[⅛⅜⅝⅞])/g, '$1 ')
    .replace(/[\u200B\u2060\uFEFF\uFE0E\uFE0F]/g, '');
}

type DocumentDates = Pick<CustomerCopy, 'type' | 'draft' | 'date' | 'dueDate' | 'terms'>;

function shortTerms(copy: DocumentDates) {
  const terms = customerText(copy.terms?.trim() || '');
  return !/[\r\n]/.test(terms) && terms.length <= 28 ? terms : '';
}

export function remainingTerms(copy: DocumentDates) {
  return shortTerms(copy) ? '' : customerText(copy.terms?.trim() || '');
}

// A simple receipts summary belongs beside the invoice total. Preserve the
// original order of any detailed adjustments and ledger entries below it.
export function customerPayments(copy: CustomerCopy) {
  const match = /^(Received|Deposits) (Afl [0-9,.]+)$/.exec(copy.notes[0] || '');
  return {
    received: match ? { label: match[1], value: match[2] } : undefined,
    history: match ? copy.notes.slice(1) : copy.notes,
  };
}

function calendarDate(date: string) {
  // Format the stored calendar date without applying the viewer's time zone.
  return date.replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$2/$3/$1');
}

export function customerDates(copy: DocumentDates) {
  const fields = [{ label: copy.draft ? 'Date' : 'Issue date', value: calendarDate(copy.date) }];
  if (copy.dueDate) fields.push({
    label: copy.type === 'estimate' ? 'Valid until' : 'Due date', value: calendarDate(copy.dueDate),
  });
  const terms = shortTerms(copy);
  if (terms) fields.push({ label: 'Terms', value: terms });
  return fields;
}

const navy = '0.055 0.135 0.22', blue = '0.025 0.31 0.74', muted = '0.25 0.33 0.42';
const border = '0.8 0.86 0.91', light = '0.919 0.967 0.997', sky = '0.856 0.945 0.995';
const amount = (cents: number) => Math.floor(cents / 100).toLocaleString('en-US') + '.' + String(cents % 100).padStart(2, '0');
const cents = (n: number) => Number.isSafeInteger(n) && n >= 0;

// The PDF standard fonts use WinAnsi. Keep their literals and xref offsets
// ASCII-only. Preserve punctuation with a WinAnsi code and common HVAC units.
const winAnsi = '€\0‚ƒ„…†‡ˆ‰Š‹Œ\0Ž\0\0‘’“”•–—˜™š›œ\0žŸ';
const substitutions: Record<string, string> = {
  '−': '-', '‐': '-', '‑': '-', '″': '"', '′': "'", '⁄': '/', '☀': '(sun)', '❄': '*',
  '✓': '(yes)', '✔': '(yes)', '℉': '°F', '℃': '°C', 'Ω': 'ohm', 'Δ': 'Delta', '⌀': 'Ø',
  '≥': '>=', '≤': '<=', '≈': '~', '→': '->', '←': '<-', 'μ': 'µ', '₂': '2',
  '⅛': '1/8', '⅜': '3/8', '⅝': '5/8', '⅞': '7/8',
};
function canEncode(char: string) {
  const n = char.codePointAt(0)!;
  return (n >= 32 && n <= 126) || (n >= 160 && n <= 255) || (n > 255 && winAnsi.includes(char));
}
function printable(value: string) {
  return Array.from(customerText(value), char => {
    if (canEncode(char)) return char;
    if (/\s/u.test(char)) return ' ';
    return substitutions[char] ?? char;
  }).join('');
}
function literal(text: string) {
  return text.replace(/[()\\\x80-\uffff]/g, c => {
    const code = c.charCodeAt(0);
    const byte = code <= 255 ? code : winAnsi.indexOf(c) + 128;
    return '\\' + byte.toString(8).padStart(3, '0');
  });
}

// For a line that needs another alphabet, use the browser's local fonts. A
// one-bit inline mask keeps the PDF self-contained. ActualText carries the
// original UTF-16 string, never executable PDF syntax or a list of code points.
function localFontLine(value: string, x: number, baseline: number, size: number, bold: boolean,
  color: string, right: boolean, max: number) {
  const fallback = 'Use Print and select Save as PDF to keep the original text.';
  if (typeof document === 'undefined') throw Error(fallback);
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  if (!context) throw Error(fallback);
  const resolution = 5;
  const font = (bold ? 'bold ' : '') + size * resolution + 'px Arial, sans-serif';
  context.font = font;
  const w = Math.ceil(Math.min(max * resolution, context.measureText(value).width + 4));
  const h = Math.ceil(size * 1.5 * resolution);
  canvas.width = w;
  canvas.height = h;
  context.font = font;
  const base = Math.round(size * resolution);
  context.fillText(value, 2, base, Math.max(1, w - 4));
  const pixels = context.getImageData(0, 0, w, h).data;
  const stride = Math.ceil(w / 8);
  const mask = new Uint8Array(stride * h);
  for (let row = 0; row < h; row++) {
    for (let col = 0; col < w; col++) {
      if (pixels[(row * w + col) * 4 + 3] >= 100) mask[row * stride + (col >> 3)] |= 128 >> (col % 8);
    }
  }
  const bits = Array.from(mask, byte => byte.toString(16).padStart(2, '0')).join('');
  const actual = value.split('').map(unit => unit.charCodeAt(0).toString(16).padStart(4, '0')).join('');
  const left = right ? x - w / resolution : x;
  return `/Span << /ActualText <FEFF${actual}> >> BDC
q BT /F1 ${size} Tf 3 Tr 1 0 0 1 ${left} ${792 - baseline} Tm ( ) Tj ET
${color} rg ${w / resolution} 0 0 ${h / resolution} ${left} ${792 - baseline - (h - base) / resolution} cm
BI /W ${w} /H ${h} /IM true /BPC 1 /D [1 0] /F /AHx ID
${bits}>
EI Q
EMC`;
}

// Standard Helvetica and Helvetica-Bold glyph advances, ASCII 32–126, in thousandths of an em.
const regularWidths = [
  278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,
  556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,
  1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,
  667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,
  333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,
  556,556,333,500,278,556,500,722,500,500,500,334,260,334,584,
];
const boldWidths = [
  278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,
  556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,
  975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,
  667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,
  333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,
  611,611,389,556,333,611,556,778,556,556,500,389,280,389,584,
];
function width(value: string, size: number, bold: boolean) {
  const widths = bold ? boldWidths : regularWidths;
  let units = 0;
  for (const c of value) units += widths[c.normalize('NFD').charCodeAt(0) - 32] ?? 1020;
  return units * size / 1000;
}
function wrap(value: string, max: number, size: number, bold = false): string[] {
  const lines: string[] = [];
  for (const part of value.split(/\r\n?|\n/)) {
    let line = '';
    for (let word of printable(part).split(/\s+/).filter(Boolean)) {
      if (line && width(line + ' ' + word, size, bold) > max) { lines.push(line); line = ''; }
      while (width(word, size, bold) > max) {
        let split = 0, used = 0;
        for (const char of word) {
          used += width(char, size, bold);
          if (used > max && split) break;
          split += char.length;
        }
        lines.push(word.slice(0, split)); word = word.slice(split);
      }
      line = line ? line + ' ' + word : word;
    }
    if (line) lines.push(line);
  }
  return lines;
}

// A short service suffix separated by a dash reads best on one line.
function itemName(name: string, max: number, size: number) {
  const lines = wrap(name, max, size, true);
  const split = name.lastIndexOf(' - ');
  if (lines.length === 2 && split > 0 && !/[\r\n]/.test(name)) {
    const parts = [name.slice(0, split + 2), name.slice(split + 3)].map(printable);
    if (parts.every(part => part && width(part, size, true) <= max)) return parts;
  }
  return lines;
}

export function buildDocumentPdf(copy: CustomerCopy): Uint8Array<ArrayBuffer> {
  const discount = copy.lines.reduce((sum, line) => sum + line.discountCents, 0);
  if ((!copy.draft && !copy.number?.trim()) || !copy.lines.length || !cents(copy.totalCents + discount) ||
      !cents(copy.totalCents) || (copy.balanceCents != null && !Number.isSafeInteger(copy.balanceCents)) ||
      copy.lines.some(line => !cents(line.unitCents) || !cents(line.totalCents) || !cents(line.discountCents)) ||
      copy.lines.reduce((sum, line) => sum + line.totalCents, 0) !== copy.totalCents) {
    throw Error('Review the document and amounts before downloading.');
  }
  const invoice = copy.type === 'invoice';
  const title = invoice ? 'Invoice' : 'Estimate';
  const heading = (copy.draft ? 'DRAFT  /  ' : '') + title.toUpperCase();
  const number = copy.draft ? 'Not issued' : copy.number!;
  const brand = invoiceBrand;
  const pages: string[][] = [];
  const limit = 715;
  let page: string[], y = 0;
  const box = (x: number, top: number, w: number, h: number, color: string) =>
    page.push(`${color} rg ${x} ${792 - top - h} ${w} ${h} re f`);
  const text = (value: string, x: number, top: number, size: number, bold = false, color = navy, right = false, max = 540) => {
    const str = printable(value);
    if (!Array.from(str).every(canEncode)) {
      page.push(localFontLine(str, x, top, size, bold, color, right, max));
      return;
    }
    const length = width(str, size, bold);
    const scale = length > max ? max / length : 1;
    const left = right ? x - length * scale : x;
    page.push(`BT /${bold ? 'F2' : 'F1'} ${size} Tf ${(100 * scale).toFixed(2)} Tz ${color} rg 1 0 0 1 ${left.toFixed(2)} ${792 - top} Tm (${literal(str)}) Tj ET`);
  };
  function letterhead(x: number, top: number, w: number) {
    const h = w * logo.height / logo.width;
    page.push(`q ${w} 0 0 ${h.toFixed(3)} ${x} ${(792 - top - h).toFixed(3)} cm /Letterhead Do Q`);
  }
  function newPage() {
    page = []; pages.push(page);
    if (pages.length === 1) {
      letterhead(36, 30, 166);
      const contact = [brand.address, brand.phone, brand.email].filter(Boolean);
      contact.forEach((line, i) => text(line, 576, 71 - 14 * (contact.length - 1 - i), 9.5, false, muted, true));
      box(36, 89, 540, 1.4, blue);
      text(heading, 36, 124, 21, true, blue);
      const metadata = [{ label: title + ' no.', value: number }, ...customerDates(copy)];
      metadata.forEach(({ label, value }, i) => {
        text(label, 350, 120 + i * 18, 9.5, false, muted);
        text(value, 576, 120 + i * 18, 10, i === 0, navy, true, 160);
      });
      y = 151;
      text(invoice ? 'BILL TO' : 'PREPARED FOR', 36, y, 8, true, muted);
      y += 17;
      for (const part of wrap(copy.customerName, 290, 12, true)) {
        ensure(16); text(part, 36, y, 12, true); y += 16;
      }
      for (const part of wrap(copy.propertyName || '', 290, 10)) {
        ensure(14); text(part, 36, y, 10, false, muted); y += 14;
      }
      y += 6;
    } else {
      letterhead(36, 33, 112);
      text(heading, 168, 52, 10, true, blue);
      text(number, 576, 49, 10, true, navy, true, 240);
      text(copy.customerName, 576, 64, 9, false, muted, true, 240);
      box(36, 78, 540, 1, blue);
      y = 96;
    }
  }
  function ensure(height: number) { if (y + height > limit) newPage(); }
  newPage();

  const qty = discount ? 376 : 430, rate = discount ? 436 : 494;
  const quantityWidth = Math.min(58, Math.max(24, ...copy.lines.map(line => width(printable(line.quantity), 9.5, false))));
  const itemWidth = qty - 58 - quantityWidth;
  const compact = copy.lines.length >= 3;
  const leading = compact ? 11.5 : 14;
  const inset = compact ? 14 : 21;
  const nameSize = compact ? 10 : 10.5;
  const descriptionSize = compact ? 9 : 9.5;
  function tableHeader() {
    box(36, y, 540, 26, sky);
    text('Product / Service', 46, y + 17, 9, true, blue);
    const labels: [string, number][] = [['Qty', qty], ['Rate', rate], ['Amount (Afl)', 566]];
    if (discount) labels.splice(2, 0, ['Discount', 494]);
    for (const [label, end] of labels) text(label, end, y + 17, 9, true, blue, true);
    y += 26;
  }
  const warranty = invoice ? wrap(brand.warranty, 268, 8.6) : [];
  const showBank = invoice && !copy.draft;
  const requestPayment = copy.balanceCents == null || copy.balanceCents > 0;
  const bankHeight = showBank ? (requestPayment ? 96 : 65) : 0;
  const { received, history } = customerPayments(copy);
  const rowHeight = compact ? 16 : 20;
  const summaryRows = (received ? 1 : 0) + (discount ? 2 : 0) + (copy.balanceCents != null ? 1 : 0);
  const summaryHeight = Math.max(41 + warranty.length * 11, 59 + summaryRows * rowHeight);
  for (const [index, line] of copy.lines.entries()) {
    const parts = [
      ...itemName(line.name, itemWidth, nameSize).map(value => ({ value, bold: true })),
      ...wrap(line.description, itemWidth, descriptionSize).map(value => ({ value, bold: false })),
    ];
    const quantities = wrap(line.quantity, quantityWidth, 9.5);
    const unit = line.rate?.match(/ \/ (.+)$/)?.[1];
    const rates = [amount(line.unitCents)];
    if (unit) {
      const withUnit = rates[0] + ' / ' + unit;
      if (width(printable(withUnit), 9.5, false) <= 53) rates[0] = withUnit;
      else rates.push(...wrap('/ ' + unit, 53, 9.5));
    }
    const count = Math.max(rates.length, parts.length, quantities.length);
    // Only move a row intact if it can fit on a fresh page. Otherwise start
    // it here, repeating column labels on overflow but never repeating charges.
    const height = inset + 3 + count * leading;
    const space = index > 0 && height + 26 <= limit - 96 ? height : Math.min(height, 66);
    if (index === 0 || y + space > limit) { ensure(26 + space); tableHeader(); }
    y += inset;
    for (let row = 0; row < count; row++) {
      if (y + leading + 3 > limit) { newPage(); tableHeader(); y += inset; }
      const part = parts[row];
      if (part) text(part.value, 46, y, part.bold ? nameSize : descriptionSize, part.bold, part.bold ? navy : muted, false, itemWidth);
      if (quantities[row]) text(quantities[row], qty, y, 9.5, false, navy, true, quantityWidth);
      if (rates[row]) text(rates[row], rate, y, 9.5, false, navy, true, 53);
      if (row === 0) {
        if (discount) text(amount(line.discountCents), 494, y, 9.5, false, navy, true, 53);
        text(amount(line.totalCents), 566, y, 10, true, navy, true, 65);
      }
      y += leading;
    }
    box(36, y + 2, 540, .7, border); y += 3;
  }

  const terms = remainingTerms(copy);
  const notes = history.flatMap(note => wrap(note, 540, 9));
  const detailSpace = notes.length ? 35 + 13 * notes.length : 0;
  // Keep compact totals, warranty and payment instructions together.
  ensure(summaryHeight + bankHeight + (detailSpace <= 90 ? detailSpace : 0));
  const summaryStart = y;
  if (warranty.length) {
    text('Warranty information', 36, y + 26, 9.5, true);
    warranty.forEach((line, i) => text(line, 36, y + 43 + i * 11, 8.6, false, muted));
  }
  y += 14;
  function amountRow(label: string, value: string) {
    text(label, 336, y + 12, 10, false, muted);
    text(value, 566, y + 12, 10, false, navy, true, 146);
    y += rowHeight;
  }
  if (discount) {
    amountRow('Subtotal', 'Afl ' + amount(copy.totalCents + discount));
    amountRow('Discounts', '-Afl ' + amount(discount));
  }
  const balance = copy.balanceCents;
  if (balance != null) amountRow(title + ' total', 'Afl ' + amount(copy.totalCents));
  if (received) amountRow(received.label, received.value);
  const label = balance == null ? title + ' total' : balance < 0 ? 'Credit' : invoice ? 'Balance due' : 'Balance';
  box(326, y + 5, 250, 37, light);
  text(label, 336, y + 28, 11, true);
  text('Afl ' + amount(Math.abs(balance ?? copy.totalCents)), 566, y + 29, 14, true, blue, true, 146);
  y = summaryStart + summaryHeight;

  function section(label: string, lines: string[]) {
    if (!lines.length) return;
    ensure(48);
    text(label, 36, y + 16, 8, true, muted);
    y += 33;
    for (const part of lines) { ensure(13); text(part, 36, y, 9); y += 13; }
    y += 2;
  }
  section('PAYMENTS & ADJUSTMENTS', notes);
  section('TERMS', wrap(terms, 540, 9));

  if (showBank) {
    ensure(bankHeight);
    const top = Math.max(y, limit - 1 - bankHeight) + 14;
    box(36, top, 540, bankHeight - 14, light);
    box(36, top, 2.5, bankHeight - 14, blue);
    for (const [label, value, x] of [
      ['BANK', brand.bank, 51], ['ACCOUNT NAME', brand.beneficiary, 230], ['ACCOUNT NUMBER', brand.account, 405],
    ] as const) {
      text(label, x, top + 18, 8, true, blue);
      text(value, x, top + 35, 11.5, true);
    }
    if (requestPayment) {
      box(51, top + 47, 510, .55, border);
      text('Please include ' + number + ' as your payment reference.', 51, top + 66, 9.5, false, navy, false, 510);
    }
  }
  pages.forEach((p, i) => {
    page = p;
    box(36, 731, 540, .7, border);
    text(brand.legal, 36, 748, 8.5, true);
    text(brand.registration + '   |   ' + brand.tax, 576, 748, 8.5, false, muted, true);
    text(brand.thanks, 36, 763, 8.5, false, muted);
    text(`Page ${i + 1} of ${pages.length}`, 576, 763, 8.5, false, muted, true);
  });
  return encodePdf(pages);
}

// The supplied wordmark is a lossless RGB PNG on the white page, retaining
// every visible pixel. Reuse the PNG scanlines as one image in the entire PDF.
// ASCIIHex keeps the PDF's byte offsets independent of UTF-8 encoding.
function letterheadImage() {
  const png = atob(logo.png);
  const bytes = Uint8Array.from(png, char => char.charCodeAt(0));
  const view = new DataView(bytes.buffer);
  let hex = '';
  for (let i = 8; i + 12 <= png.length;) {
    const length = view.getUint32(i);
    if (png.slice(i + 4, i + 8) === 'IDAT') {
      hex += Array.from(bytes.subarray(i + 8, i + 8 + length), byte => byte.toString(16).padStart(2, '0')).join('');
    }
    i += length + 12;
  }
  if (!hex || bytes[24] !== 8 || bytes[25] !== 2 || bytes[28] !== 0 ||
      view.getUint32(16) !== logo.width || view.getUint32(20) !== logo.height) {
    throw Error('Use a non-interlaced RGB PNG for the letterhead.');
  }
  return `<< /Type /XObject /Subtype /Image /Width ${logo.width} /Height ${logo.height}
    /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter [/ASCIIHexDecode /FlateDecode]
    /DecodeParms [null << /Predictor 15 /Columns ${logo.width} /Colors 3 /BitsPerComponent 8 >>]
    /Length ${hex.length + 1} >>
stream
${hex}>
endstream`;
}

function encodePdf(pages: string[][]): Uint8Array<ArrayBuffer> {
  const objects = ['', '<< /Type /Catalog /Pages 2 0 R >>', '',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>',
    letterheadImage()];
  const kids: string[] = [];
  for (const page of pages) {
    const id = objects.length, stream = page.join('\n');
    kids.push(id + ' 0 R');
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Letterhead 5 0 R >> /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${id + 1} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  objects[2] = `<< /Type /Pages /Count ${pages.length} /Kids [${kids.join(' ')}] >>`;
  let output = '%PDF-1.4\n%DEMAC\n';
  const offsets: string[] = [];
  for (let i = 1; i < objects.length; i++) {
    offsets.push(String(output.length).padStart(10, '0') + ' 00000 n \n');
    output += `${i} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const start = output.length;
  output += `xref\n0 ${objects.length}\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF`;
  return new TextEncoder().encode(output);
}
