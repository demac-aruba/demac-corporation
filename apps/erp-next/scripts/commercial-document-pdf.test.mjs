import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDocumentPdf } from '../components/commercial/document-pdf.ts';

const invoice = {
  type: 'invoice', draft: false, number: 'DEMAC-INV-2026-000143', date: '2026-12-22', dueDate: '2026-12-22',
  customerName: 'Example Café', propertyName: 'Workshop (West)', terms: 'Due on delivery',
  lines: [
    { name: 'Standard service', description: 'Clean and inspect', quantity: '5',
      unitCents: 12500, discountCents: 3125, totalCents: 59375 },
    { name: 'Deep cleaning', description: 'Two units', quantity: '2 units', rate: 'Afl 250.00 / unit',
      unitCents: 25000, discountCents: 5000, totalCents: 45000 },
  ],
  totalCents: 104375, balanceCents: 94375, notes: ['Received Afl 100.00', 'PAY-0049'],
};

function render(copy) {
  const bytes = buildDocumentPdf(copy);
  assert.ok(bytes instanceof Uint8Array);
  const raw = new TextDecoder().decode(bytes);
  assert.ok(raw.startsWith('%PDF-1.4'));
  assert.equal(bytes.length, raw.length, 'all non-ASCII text must be escaped for byte offsets');
  const xref = Number(/startxref\n(\d+)\n%%EOF$/.exec(raw)[1]);
  assert.equal(raw.slice(xref, xref + 4), 'xref');
  const offsets = [...raw.matchAll(/(\d{10}) 00000 n \n/g)];
  assert.ok(offsets.length >= 6);
  offsets.forEach((match, index) => assert.ok(raw.startsWith((index + 1) + ' 0 obj\n', Number(match[1]))));
  assert.doesNotMatch(raw, /\[U\+[0-9A-F]+\]/i, 'never show character codes to the customer');
  return raw;
}

// Image streams and page streams coexist. Follow the page references so a
// missing page or header fails even if every other page is correct.
function contentPages(pdf) {
  const refs = [...pdf.matchAll(/\/Type \/Page .*?\/Contents (\d+) 0 R/g)];
  assert.equal(refs.length, Number(/\/Type \/Pages \/Count (\d+)/.exec(pdf)[1]));
  assert.equal(pdf.match(/\/Subtype \/Image/g)?.length, 1);
  return refs.map(([, ref]) => {
    const start = pdf.indexOf('\n' + ref + ' 0 obj\n');
    assert.ok(start > 0);
    const stream = pdf.slice(start, pdf.indexOf('\nendobj', start));
    assert.match(stream, /\/Letterhead Do/);
    return stream;
  });
}

test('both short series use the same official wordmark and only the invoice requests a transfer', () => {
  for (const type of ['invoice', 'estimate']) {
    const number = type === 'invoice' ? 'INV-2027' : 'EST-485446';
    const pdf = render({ ...invoice, type, number });
    const [page] = contentPages(pdf);
    assert.ok(page.includes('(' + number + ')'));
    assert.match(pdf, /\/Subtype \/Image \/Width 1006 \/Height 267/);
    assert.match(pdf, /\/XObject << \/Letterhead 5 0 R/);
    assert.doesNotMatch(page, /\(Professional Cooling Solutions\) Tj|DEMAC-(INV|EST)-/);
    // The one textual DEMAC on an unpaid invoice is the bank account name.
    assert.equal(page.match(/\(DEMAC\) Tj/g)?.length ?? 0, type === 'invoice' ? 1 : 0);
    assert.equal(page.includes('Please include INV-2027 as your payment reference.'), type === 'invoice');
  }
});

// Read the generator's escaped literal text across wrapped lines, independent of PDF coordinates.
function visibleText(pdf) {
  const bytes = [...pdf.matchAll(/\(((?:\\[0-7]{3}|[^()\\])*)\) Tj/g)]
    .map(([, run]) => run.replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8))))
    .join(' ');
  return new TextDecoder('windows-1252').decode(Buffer.from(bytes, 'latin1'));
}

test('stylized catalog names become readable while accents, quantities and HVAC units survive', () => {
  const line = {
    name: '12K \\ 24K BTU Air Conditioning Split Unit - 𝗣𝗿𝗲𝗺𝗶𝘂𝗺 𝗗𝗲𝗲𝗽 𝗖𝗹𝗲𝗮𝗻𝗶𝗻𝗴 𝗦𝗲𝗿𝘃𝗶𝗰𝗲𝘀.',
    description: 'Inspeccio\u0301n de tubería ½ × ¾ a 18 °C en 25 m²\nTubería 1⅜″\nD’oro – €5',
    quantity: '5', unitCents: 19500, discountCents: 0, totalCents: 97500,
  };
  const sale = { ...invoice, lines: [line], dueDate: undefined, totalCents: 97500, balanceCents: 97500,
    customerName: '𝑪𝒂𝒇𝒆\u0301 𝟰𝟮', notes: ['Received Afl 0.00'] };
  const before = structuredClone(sale);
  const pdf = render(sale);
  const text = visibleText(pdf);
  // The other columns can occur between wrapped fragments of the product name.
  const description = visibleText(pdf.replace(/\([\d.,]+\) Tj/g, ''));
  assert.ok(description.includes('12K \\ 24K BTU Air Conditioning Split Unit - Premium Deep Cleaning Services.'));
  assert.ok(text.includes('Inspección de tubería ½ × ¾ a 18 °C en 25 m²'));
  assert.ok(text.includes('Tubería 1 3/8"'));
  assert.ok(text.includes('D’oro – €5'));
  assert.ok(text.includes('Café 42'));
  assert.ok(text.includes('Afl 975.00'));
  assert.ok(text.includes('Due on delivery'));
  assert.doesNotMatch(text, /Due date|DRAFT|Discount/i);
  assert.deepEqual(sale, before, 'formatting for the customer must not change the issued document');
});

test('issued invoice includes the payment reference, company identifiers and explicit billing terms', () => {
  const text = visibleText(render({ ...invoice, dueDate: '2027-01-21', terms: 'Net 30' }));
  for (const value of ['DEMAC', 'Professional Cooling Solutions', 'sales@demac-aruba.com', 'Aruba Bank',
    '6033680190', 'H55076.0', '10038158', 'Due date', 'Net 30', invoice.number]) assert.ok(text.includes(value), value);
  assert.ok(text.replace(/[\s+-]/g, '').includes('2975642625'));
  assert.ok(text.includes('12/22/2026') && text.includes('01/21/2027'));
  assert.doesNotMatch(text, /Due on delivery|DRAFT/);
});

test('invoice PDF includes itemized discounts, captured units, payments, terms and exact totals', () => {
  const pdf = render({ ...invoice, internal: 'sensitive-account' });
  for (const value of ['INVOICE', invoice.number, 'Due date', 'Clean and inspect', '250.00 / unit', '593.75',
    '450.00', 'Afl 1,125.00', '-Afl 81.25', 'Afl 1,043.75', 'Afl 943.75', 'Due on delivery', 'PAY-0049',
    'Example Caf\\351', 'Workshop \\050West\\051']) assert.ok(pdf.includes(value), value);
  assert.doesNotMatch(pdf, /DRAFT|sensitive-account/);
});

test('multi-page invoices retain every item once and show one set of payment instructions', () => {
  const lines = Array.from({ length: 60 }, (_, index) => ({
    name: '𝗦𝗲𝗿𝘃𝗶𝗰𝗲 #' + String(index + 1).padStart(2, '0'), description: 'Verify operation and check filters.',
    quantity: '1', unitCents: 1500, discountCents: 0, totalCents: 1500,
  }));
  const pdf = render({ ...invoice, lines, totalCents: 90000, balanceCents: 80000 });
  const pages = contentPages(pdf);
  assert.ok(pages.length > 1);
  pages.forEach((page, index) => {
    assert.ok(page.includes(invoice.number));
    assert.ok(page.includes('Page ' + (index + 1) + ' of ' + pages.length));
  });
  const text = visibleText(pdf);
  assert.deepEqual(text.match(/Service #\d{2}/g), lines.map(line => line.name.normalize('NFKC')));
  assert.equal(text.match(/6033680190/g)?.length, 1);
  for (const value of ['Afl 900.00', 'Received Afl 100.00', 'Afl 800.00']) assert.ok(text.includes(value), value);
});

test('draft estimates remain unmistakably unissued during page breaks and never use an official number', () => {
  const description = 'Line of details\n'.repeat(75) + 'LAST-DESCRIPTION';
  const lines = [{ ...invoice.lines[0], description }, ...invoice.lines.slice(1)];
  const pdf = render({ ...invoice, type: 'estimate', draft: true, lines,
    terms: 'Conditions\n'.repeat(90) + 'FINAL-TERM', notes: [...Array(95).fill('Received'), 'FINAL-PAYMENT'] });
  const pages = contentPages(pdf);
  assert.ok(pages.length >= 4);
  pages.forEach((page, index) => {
    assert.ok(page.includes('DRAFT  /  ESTIMATE'));
    assert.ok(page.includes('Not issued'));
    assert.ok(page.includes('Page ' + (index + 1) + ' of ' + pages.length));
    assert.ok(!page.includes(invoice.number));
  });
  assert.ok(pdf.includes('Valid until'));
  assert.ok(pdf.includes('LAST-DESCRIPTION') && pdf.includes('FINAL-TERM') && pdf.includes('FINAL-PAYMENT'));
  assert.equal(pdf.match(/\(593\.75\)/g).length, 1, 'an amount should not repeat across page breaks');
});

test('issued estimates handle long tokens and escaped text while omitting unused discount and balance fields', () => {
  const line = { ...invoice.lines[0], name: 'Text ) Tj ET\nendstream\\( ☀', description: 'W'.repeat(1000) + ' END',
    discountCents: 0, totalCents: 62500 };
  const pdf = render({ ...invoice, type: 'estimate', number: 'DEMAC-EST-2026-000001', lines: [line],
    totalCents: 62500, balanceCents: undefined, notes: [] });
  assert.ok(pdf.includes('DEMAC-EST-2026-000001'));
  assert.ok(pdf.includes('Text \\051 Tj ET') && pdf.includes('endstream\\134\\050'));
  assert.ok(visibleText(pdf).includes('endstream\\( (sun)'));
  assert.ok(pdf.includes(' END') || pdf.includes('(END)'));
  assert.ok(pdf.includes('Afl 625.00'));
  assert.doesNotMatch(pdf, /Discount|Subtotal|Balance|DRAFT|PAYMENTS|Aruba Bank|6033680190/);
});

test('settled invoices retain bank and registration details with no request to pay again', () => {
  const text = visibleText(render({ ...invoice, notes: ['Received Afl 1,043.75'], balanceCents: 0 }));
  assert.match(text, /6033680190/);
  assert.match(text, /H55076.0/);
  assert.match(text, /Balance due Afl 0.00/);
  assert.doesNotMatch(text, /payment reference/);
});

test('when local fonts are unavailable an unsupported script prompts for a browser PDF instead of corrupting the customer name', () => {
  assert.throws(() => buildDocumentPdf({ ...invoice, customerName: 'Example 客户' }), /Print.*Save as PDF/);
});

test('no customer PDF for incomplete or unreconciled amounts', () => {
  for (const change of [{ number: '' }, { lines: [] }, { totalCents: 104376 }, { balanceCents: NaN },
    { lines: [{ ...invoice.lines[0], discountCents: -1 }, invoice.lines[1]] },
    { lines: [{ ...invoice.lines[0], unitCents: 0.1 }, invoice.lines[1]] }]) {
    assert.throws(() => buildDocumentPdf({ ...invoice, ...change }), /Review the document/);
  }
});
