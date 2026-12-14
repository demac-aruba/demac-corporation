import test from 'node:test';
import assert from 'node:assert/strict';
import { compareOpening, header, openingCsv, openingValue, parseOpening } from '../components/commercial/opening-review-model.ts';
import { csvFields } from '../components/commercial/bank-reconciliation-model.ts';

const parse = (lines, scope='invoices') => parseOpening(header + '\n' + lines, scope, csvFields);
test('opening compares the customer as well as the invoice, separates liabilities and prevents CSV execution',()=>{
  const rows = parse('factura,INV-1,ID-1,AWG,100.14\nfactura,INV-2,ID-2,AWG,-20.07');
  const file = parse('factura,INV-1,ID-1,AWG,100.13\nfactura,INV-2,=TEST,AWG,-20.07');
  const report = compareOpening('invoices',rows,file);
  assert.equal(report.differences,2);
  assert.equal(report.rows[0].diff,1);
  assert.equal(report.rows[1].status,'Cliente distinto');
  assert.equal(report.rows[1].diff,null);
  assert.deepEqual(report.actual,{due:10014,credit:2007});
  const csv = openingCsv(report,'2026-12-14T12:00:00Z',['@warning']);
  assert.ok(csv.includes(`"'=TEST"`));
  assert.ok(csv.includes(`"'@warning"`));
  assert.ok(csv.includes('100.14,100.13,0.01'));
  assert.equal(openingValue('factura',-1),'-0.01');
});
test('stock is unique by product and location and never netted across different units',()=>{
  const rows = parseOpening('\ufeff' + header.replaceAll(',',';') + '\nproducto;wire;VAN-1;m;40,501\nproducto;wire;WH-MAIN;m;10', 'stock',csvFields);
  const file = parse('producto,wire,VAN-1,unit,1\ninsumo,tape,VAN-1,unit,1','stock');
  const report = compareOpening('stock',rows,file);
  assert.equal(openingValue('producto',rows[0].amount),'40.501');
  assert.equal(report.rows[0].diff,null);
  assert.deepEqual(report.rows.map(r=>r.status),['Unidad distinta','Solo en ERP','Solo en archivo']);
  assert.equal(compareOpening('stock',rows,rows).differences,0);
});
test('duplicates, multiple identities, invalid precision, wrong currencies, corrupt CSV and overflow cannot pass',()=>{
  for (const value of ['factura,I,C,AWG,1\nfactura,I,D,AWG,2', 'factura,I,C,AWG,1.222',
    'factura,I,D,USD,5','factura,I,D,AWG,90071992547409.92','factura,I,"D,AWG,1','factura,I,D,AWG,1,25']) {
    assert.throws(()=>parse(value));
  }
  for (const value of ['producto,P,W,m,1\nproducto,P,W,m,2','producto,P,W,m,-1','insumo,P,W,m,0.0001']) {
    assert.throws(()=>parse(value,'stock'));
  }
  assert.throws(()=>compareOpening('stock',parse('producto,P,W,m,1','stock').concat(parse('producto,P,W,m,1','stock')),[]));
});
