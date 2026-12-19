import assert from 'node:assert/strict';
import test from 'node:test';
import {
  combineCustomerPayments, signedCents, importStatement, reconciliation, suggestions, exportReconciliation, verifyBankPage,
} from '../components/commercial/bank-reconciliation-model.ts';

const period = {from:'2026-12-01',to:'2026-12-07'};
const bank = importStatement('Fecha,Referencia,Importe,Moneda\n2026-12-03,ABC,100.10,AWG\n2026-12-04,REP,-25,AWG',period);
const erp = bank.map((row,i) => ({...row,id:'doc'+i,number:'INV'+i,kind:i?'transfer':'receipt',method:'transfer'}));
const report = {...period, bank, erp, bankOpening:1000, booksOpening:1000, bankClosing:8510,
  source:'Saldo inicial',operator:'finance-fixture',asOf:'2026-12-08T04:00:00Z'};
const blank = () => ({links:new Map(),excluded:new Map()});
const pair = (ids, reason='') => ({ids,reason});

test('parses signed AWG or split debit/credit and quoted fields, keeping duplicates', () => {
  assert.equal(signedCents('0'),0);
  assert.equal(signedCents('-90071992547409.91'),-9007199254740991);
  assert.throws(() => signedCents('90071992547409.92'));
  assert.throws(() => signedCents('1,000'));
  const sample = '\ufeffFecha;Referencia;Débito;Crédito;Moneda\r\n2026-12-02;"Banco; ""A""";0;25,1;AWG\r\n2026-12-04;E;25,20;;awg';
  const rows = importStatement(sample, period);
  assert.deepEqual(rows.map(r => [r.id,r.reference,r.amountCents]),[['2','Banco; "A"',2510],['3','E',-2520]]);
  assert.equal(importStatement('Date,Reference,Amount\n2026-12-02,AA,10\n2026-12-02,AA,10',period).length,2);
});

test('never silently omits invalid CSV lines, wrong currency, ambiguous decimals or dates outside the period', () => {
  for (const bad of ['2026-12-01,A,2.00,USD','2026-12-01,A,0,AWG','2026-12-01,A,2.001,AWG',
    '2026-12-01,"broken,11,AWG','2026-12-08,A,2,AWG','2026-12-01,A,1,000,AWG',
    '2026-11-31,A,1,AWG', '2026-12-01,A,1,AWG\n\n2026-12-02,B,2,AWG']) {
    assert.throws(() => importStatement('Date,Reference,Amount,Currency\n'+bad,period));
  }
  for (const bad of ['Fecha,Referencia,Referencia,Importe','Date,Reference,Credit,Debit,Amount',
    'Fecha,Referencia,Débito,Crédito\n2026-12-02,ABC,12,3']) assert.throws(() => importStatement(bad,period));
});

test('suggestion needs unique signed amount, nonempty reference and day on both sides, and never clears by itself', () => {
  assert.deepEqual([...suggestions(report).keys()],['2','3']);
  assert.equal(reconciliation(report,blank()).complete,false);
  for (const override of [{kind:'expense'}, {method:'cash'}, {date:'2026-12-04'}, {amountCents:-10010}, {reference:''}]) {
    assert.equal(suggestions({...report, erp:[{...erp[0],...override}]}).size,0);
  }
  assert.equal(suggestions({...report,erp:erp.concat({...erp[0],id:'other'})}).size,1);
  assert.equal(suggestions({...report,bank:bank.concat({...bank[1],id:'4'})}).size,1);
  assert.equal(suggestions({...report,erp:[{...erp[0],reference:' abc '}]}).size,1);
  const decisions = blank();
  decisions.links.set('2',pair(['doc0']));
  decisions.links.set('3',pair(['doc1']));
  const result = reconciliation(report,decisions);
  assert.equal(result.complete,true);
  assert.equal(result.accounted,8510);
  assert.equal(result.statementGap,0);
  assert.equal(reconciliation({...report,booksOpening:999},decisions).openingGap,1);
  assert.equal(reconciliation({...report,bankClosing:8500},decisions).statementGap,-10);
  assert.equal(reconciliation({...report,bankClosing:8500},decisions).complete,false);
});

test('one bank deposit can cover several ERP receipts, with exact cents and explicit evidence, without reuse', () => {
  const split = {...report,erp:[{...erp[0],amountCents:6000},{...erp[0],id:'doc2',amountCents:4010},erp[1]]};
  const decisions = blank();
  for (const invalid of [pair(['doc0','doc2']),pair(['doc0'],'A'),pair(['doc1'],'B'),pair(['doc2','doc2'],'C')]) {
    decisions.links.set('2',invalid);
    assert.throws(() => reconciliation(split,decisions));
  }
  decisions.links.set('2',pair(['doc0','doc2'],'Lote POS #1'));
  decisions.links.set('3',pair(['doc1']));
  assert.equal(reconciliation(split,decisions).complete,true);
  decisions.excluded.set('doc2','Caja');
  assert.throws(() => reconciliation(split,decisions));
  decisions.excluded.clear();
  decisions.links.set('3',pair(['doc2'],'Rep'));
  assert.throws(() => reconciliation(split,decisions));
  decisions.links.clear();
  decisions.excluded.set('doc0','');
  assert.throws(() => reconciliation(split,decisions));
  assert.throws(() => reconciliation({...report,erp:erp.concat(erp[0])},blank()));
});

test('a zero net on unmatched transactions never implies a completed review, export escapes formulas and preserves evidence', () => {
  const decisions = blank();
  const working = {...report, source:'=BAD',bank:[{...bank[0],reference:'=TEST'},
    {...bank[1],amountCents:-10010}],bankClosing:1000,erp:[{...erp[0],reference:'=TEST'},erp[1]]};
  const initial = reconciliation(working,decisions);
  assert.equal(initial.closingGap,0);
  assert.equal(initial.pendingBankCents,0);
  assert.equal(initial.complete,false);
  decisions.links.set('2',pair(['doc0'],'@reason'));
  decisions.excluded.set('doc1','-excluded');
  const csv = exportReconciliation(working,decisions);
  assert.ok(csv.startsWith('\ufeff'));
  for (const text of ['Pendiente de revisión',"'=TEST","'=BAD","'@reason","'-excluded",'100.10','-100.10',
    '"doc0"','"2026-12-08T04:00:00Z"','"finance-fixture"','Cruce manual','Fuera de cuenta']) assert.ok(csv.includes(text));
});

test('refuse to publish a partial worksheet when paging or the snapshot is inconsistent', () => {
  const seen = new Set(['used']);
  const page = {asOf:report.asOf, entries:[], nextCursor:null};
  verifyBankPage(page, '', seen);
  verifyBankPage({...page,nextCursor:'new'},report.asOf,seen);
  for (const nextCursor of [undefined, false, '', ' ', 1, 'used']) {
    assert.throws(() => verifyBankPage({...page,nextCursor},report.asOf,seen));
  }
  assert.throws(() => verifyBankPage({...page,entries:null},report.asOf,seen));
  assert.throws(() => verifyBankPage({...page,asOf:'bad'},'',seen));
  assert.throws(() => verifyBankPage(page,'2026-12-08T04:10:00Z',seen));
});

test('a multi-invoice transfer matches once after receiving all pages, never by reference alone', () => {
  const group = {id: 'a'.repeat(64), size:2, totalCents:10010};
  const parts = [6000,4010].map((amountCents,index) => ({...erp[0], id:'pay-'+index, number:'PAY-'+index,
    amountCents, group:{...group,index}}));
  const rows = combineCustomerPayments([parts[1],erp[1],parts[0]]);
  assert.equal(rows.length,2);
  assert.deepEqual(rows[1],{...erp[0],id:'payment-group/'+group.id,number:'PAY-0 · PAY-1'});
  assert.equal(suggestions({...report,erp:rows}).size,2);
  assert.equal(combineCustomerPayments([...parts,erp[0]]).length,2);
  assert.throws(() => combineCustomerPayments(parts.slice(1)));
  assert.throws(() => combineCustomerPayments([parts[0],parts[0]]));
  for (const change of [{amountCents:4011},{method:'pos'},{date:period.from},{reference:'B'}]) {
    assert.throws(() => combineCustomerPayments([parts[0],{...parts[1],...change}]));
  }
});
