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

const navy = '0.055 0.14 0.24', blue = '0.035 0.35 0.81', muted = '0.25 0.33 0.42';
const border = '0.83 0.87 0.92', light = '0.925 0.955 1';
const amount = (cents: number) => Math.floor(cents / 100).toLocaleString('en-US') + '.' + String(cents % 100).padStart(2, '0');
const cents = (n: number) => Number.isSafeInteger(n) && n >= 0;

// PDF standard fonts use WinAnsi. Escape literal strings and keep byte offsets ASCII-only.
const substitutions: Record<string, string> = {
  '–': '-', '—': '-', '−': '-', '’': "'", '‘': "'", '“': '"', '”': '"', '…': '...', '•': '·', '\t': ' ',
};
function printable(value: string) {
  return Array.from(value.normalize('NFC'), char => {
    const n = char.codePointAt(0)!;
    if ((n >= 32 && n <= 126) || (n >= 160 && n <= 255)) return char;
    return substitutions[char] ?? '[U+' + n.toString(16).toUpperCase() + ']';
  }).join('');
}
function literal(text: string) {
  return text.replace(/[()\\\x80-\xff]/g, c => '\\' + c.charCodeAt(0).toString(8).padStart(3, '0'));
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
        let i = 1;
        while (i < word.length && width(word.slice(0, i + 1), size, bold) <= max) i++;
        lines.push(word.slice(0, i)); word = word.slice(i);
      }
      line = line ? line + ' ' + word : word;
    }
    if (line) lines.push(line);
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
  const title = copy.type === 'invoice' ? 'Invoice' : 'Estimate';
  const pages: string[][] = [];
  let page: string[], y = 0;
  const box = (x: number, top: number, w: number, h: number, color: string) =>
    page.push(`${color} rg ${x} ${792 - top - h} ${w} ${h} re f`);
  const text = (value: string, x: number, top: number, size: number, bold = false, color = navy, right = false, max = 540) => {
    const str = printable(value);
    const length = width(str, size, bold);
    const scale = length > max ? max / length : 1;
    const left = right ? x - length * scale : x;
    page.push(`BT /${bold ? 'F2' : 'F1'} ${size} Tf ${(100 * scale).toFixed(2)} Tz ${color} rg 1 0 0 1 ${left.toFixed(2)} ${792 - top} Tm (${literal(str)}) Tj ET`);
  };
  function newPage() {
    page = []; pages.push(page);
    box(36, 31, 540, 3, blue);
    text('DEMAC', 36, 64, 23, true, blue);
    text('Professional Cooling Solutions V.B.A.', 36, 80, 10, false, muted);
    text((copy.draft ? 'DRAFT  /  ' : '') + title.toUpperCase(), 576, 62, 18, true, navy, true);
    text(copy.draft ? 'Not issued' : copy.number!, 576, 80, 10, true, copy.draft ? '0.65 0.29 0' : muted, true, 292);
    box(36, 95, 540, 1, border);
    y = 111;
  }
  function ensure(height: number) { if (y + height > 733) newPage(); }
  newPage();
  const fields = [
    { x: 36, w: 170, label: 'CUSTOMER', value: copy.customerName },
    { x: 220, w: 183, label: 'PROPERTY', value: copy.propertyName },
    { x: 412, w: 164, label: copy.draft ? 'DATE' : 'ISSUE DATE', value: copy.date },
  ];
  const details = fields.map(f => wrap(f.value || '', f.w, 10, true));
  fields.forEach((f, i) => { if (details[i].length) text(f.label, f.x, y, 8, true, muted); });
  y += 16;
  for (let i = 0; i < Math.max(...details.map(d => d.length)); i++) {
    ensure(14);
    fields.forEach((f, j) => { if (details[j][i]) text(details[j][i], f.x, y, 10, true, navy, false, f.w); });
    y += 14;
  }
  if (copy.dueDate) {
    ensure(16);
    text((copy.type === 'estimate' ? 'Valid until' : 'Due date') + '   ' + copy.dueDate, 412, y + 2, 9, false, muted, false, 164);
    y += 16;
  }
  y += 7;
  const qty = discount ? 347 : 411, rate = discount ? 417 : 486;
  function tableHeader() {
    box(36, y, 540, 24, navy);
    text('Product / Service', 46, y + 16, 9, true, '1 1 1');
    const labels: [string, number][] = [['Qty', qty], ['Rate', rate], ['Amount (Afl)', 566]];
    if (discount) labels.splice(2, 0, ['Discount', 486]);
    for (const [name, end] of labels) text(name, end, y + 16, 9, true, '1 1 1', true);
    y += 24;
  }
  for (const [index, line] of copy.lines.entries()) {
    const parts = [
      ...wrap(line.name, qty - 115, 10, true).map(value => ({ value, bold: true })),
      ...wrap(line.description, qty - 115, 9).map(value => ({ value, bold: false })),
    ];
    const quantities = wrap(line.quantity, 58, 9);
    const unit = line.rate?.match(/ \/ (.+)$/)?.[1];
    const rates = [amount(line.unitCents)];
    if (unit) {
      const withUnit = rates[0] + ' / ' + unit;
      if (width(printable(withUnit), 9, false) <= 61) rates[0] = withUnit;
      else rates.push(...wrap('/ ' + unit, 61, 9));
    }
    const count = Math.max(rates.length, parts.length, quantities.length);
    // Keep ordinary items together. Long descriptions continue under repeated column headings.
    const height = Math.min(20 + count * 13, 598);
    if (index === 0 || y + height > 733) { ensure(24 + height); tableHeader(); }
    y += 17;
    for (let row = 0; row < count; row++) {
      if (y + 6 > 733) { newPage(); tableHeader(); y += 17; }
      const part = parts[row];
      if (part) text(part.value, 46, y, part.bold ? 10 : 9, part.bold, part.bold ? navy : muted, false, qty - 115);
      if (quantities[row]) text(quantities[row], qty, y, 9, false, navy, true, 58);
      if (rates[row]) text(rates[row], rate, y, 9, false, navy, true, 61);
      if (row === 0) {
        if (discount) text(amount(line.discountCents), 486, y, 9, false, navy, true, 61);
        text(amount(line.totalCents), 566, y, 9, true, navy, true, 72);
      }
      y += 13;
    }
    box(36, y + 2, 540, .7, border); y += 3;
  }
  const terms = wrap(copy.terms || '', 255, 9);
  const inline = terms.length > 0 && terms.length <= 4;
  ensure(Math.max(inline ? 92 : 0, 52 + (discount ? 38 : 0) + (copy.balanceCents != null ? 24 : 0)));
  const summaryStart = y;
  if (inline) {
    text('TERMS', 36, y + 23, 8, true, muted);
    terms.forEach((part, i) => text(part, 36, y + 39 + 13 * i, 9));
  }
  y += 12;
  if (discount) {
    text('Subtotal', 326, y + 12, 10);
    text('Afl ' + amount(copy.totalCents + discount), 566, y + 12, 10, false, navy, true, 154);
    text('Discounts', 326, y + 29, 10);
    text('-Afl ' + amount(discount), 566, y + 29, 10, false, navy, true, 154);
    y += 38;
  }
  box(316, y, 260, 31, light);
  text(title + ' total', 326, y + 20, 11, true);
  text('Afl ' + amount(copy.totalCents), 566, y + 20, 12, true, blue, true, 154);
  y += 34;
  if (copy.balanceCents != null) {
    text(copy.balanceCents < 0 ? 'Credit' : 'Balance', 326, y + 15, 10, true);
    text('Afl ' + amount(Math.abs(copy.balanceCents)), 566, y + 15, 10, true, navy, true, 154);
    y += 24;
  }
  if (inline) y = Math.max(y, summaryStart + 39 + terms.length * 13);
  function section(label: string, paragraphs: string[]) {
    ensure(47);
    text(label, 36, y + 19, 8, true, muted);
    y += 36;
    for (const paragraph of paragraphs) {
      for (const part of wrap(paragraph, 540, 9)) { ensure(13); text(part, 36, y, 9); y += 13; }
      y += 4;
    }
  }
  if (copy.notes.length) section('PAYMENTS & ADJUSTMENTS', copy.notes);
  if (terms.length && !inline) section('TERMS', [copy.terms!]);
  pages.forEach((p, i) => {
    page = p; box(36, 749, 540, 1, border);
    text('DEMAC   /   Aruban florins (AWG)', 36, 765, 8, false, muted);
    text(`Page ${i + 1} of ${pages.length}`, 576, 765, 8, false, muted, true);
  });
  return encodePdf(pages);
}

function encodePdf(pages: string[][]): Uint8Array<ArrayBuffer> {
  const objects = ['', '<< /Type /Catalog /Pages 2 0 R >>', '',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'];
  const kids: string[] = [];
  for (const page of pages) {
    const id = objects.length, stream = page.join('\n');
    kids.push(id + ' 0 R');
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${id + 1} 0 R >>`,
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
