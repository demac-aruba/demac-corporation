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
  return raw;
}

test('invoice PDF includes itemized discounts, captured units, payments, terms and exact totals', () => {
  const pdf = render({ ...invoice, internal: 'sensitive-account' });
  for (const value of ['INVOICE', invoice.number, 'Due date', 'Clean and inspect', '250.00 / unit', '593.75',
    '450.00', 'Afl 1,125.00', '-Afl 81.25', 'Afl 1,043.75', 'Afl 943.75', 'Due on delivery', 'PAY-0049',
    'Example Caf\\351', 'Workshop \\050West\\051']) assert.ok(pdf.includes(value), value);
  assert.doesNotMatch(pdf, /DRAFT|sensitive-account/);
});

test('draft estimates remain unmistakably unissued during page breaks and never use an official number', () => {
  const description = 'Line of details\n'.repeat(75) + 'LAST-DESCRIPTION';
  const lines = [{ ...invoice.lines[0], description }, ...invoice.lines.slice(1)];
  const pdf = render({ ...invoice, type: 'estimate', draft: true, lines,
    terms: 'Conditions\n'.repeat(90) + 'FINAL-TERM', notes: [...Array(95).fill('Received'), 'FINAL-PAYMENT'] });
  const pages = [...pdf.matchAll(/stream\n(BT |[\d.]+ )([\s\S]+?)\nendstream/g)];
  assert.ok(pages.length >= 4);
  pages.forEach(([page], index) => {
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
  assert.ok(pdf.includes('Text \\051 Tj ET') && pdf.includes('endstream\\134\\050 [U+2600]'));
  assert.ok(pdf.includes(' END') || pdf.includes('(END)'));
  assert.ok(pdf.includes('Afl 625.00'));
  assert.doesNotMatch(pdf, /Discount|Subtotal|Balance|DRAFT|PAYMENTS/);
});

test('no customer PDF for incomplete or unreconciled amounts', () => {
  for (const change of [{ number: '' }, { lines: [] }, { totalCents: 104376 }, { balanceCents: NaN },
    { lines: [{ ...invoice.lines[0], discountCents: -1 }, invoice.lines[1]] },
    { lines: [{ ...invoice.lines[0], unitCents: 0.1 }, invoice.lines[1]] }]) {
    assert.throws(() => buildDocumentPdf({ ...invoice, ...change }), /Review the document/);
  }
});
