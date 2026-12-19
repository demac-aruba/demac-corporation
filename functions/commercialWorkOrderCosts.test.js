'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PracticeStore } = require('./commercialPracticeStore');
const { createPracticeDomain } = require('./commercialPracticeDomain');
const { arubaDate } = require('./commercialSalesTax');

const root = 'commercialWorkspaces/DEMAC/';
const day = arubaDate();

async function example() {
  const db = new PracticeStore({
    'users/demo-office': { role:'admin', active:true, name:'Example operator' },
    'clients/customer': { name:'Example customer', active:true },
    'properties/site': { clientId:'customer', active:true },
    'services/ac': { itemType:'Producto', inventoryUse:'equipment', name:'Split', inventoryUnit:'unit', basePrice:500 },
    [root+'itemAccounts/ac']: { catalogItemId:'ac', accountId:'residential-split', version:1 },
    [root+'stockReplacementCosts/product-ac']: { bucket:'equipment', unitCostCents:31000 },
    'commercialProductStock/ac': { productId:'ac', verifiedAt:new Date(), balances:{ 'WH-MAIN':{onHand:8,reserved:0} } },
    'appointments/apt': { customerId:'customer', propertyId:'site', workOrderIds:['WO-1','WO-2'], status:'confirmed',
      jobCharges:{ schemaVersion:1, version:3, paymentCount:0, receivedCents:0,
        final:{currency:'AWG',totalCents:100000,lines:[{id:'line',serviceId:'ac',quantityMillis:2000,
          unitCents:50000,totalCents:100000,label:'Split'}]} } },
    'workOrders/WO-1': { id:'WO-1', appointmentId:'apt', clientId:'customer', propertyId:'site' },
    'workOrders/WO-2': { id:'WO-2', appointmentId:'apt', clientId:'customer', propertyId:'site' },
  });
  const run = createPracticeDomain({db,day});
  const call = (action,data) => run('commercial',{action,data,requestId:randomUUID()});
  const issue = (workOrderId, quantity) => run('inventory',{action:'issue_to_work_order', data:{
    workOrderId, itemId:'ac', itemKind:'product', locationId:'WH-MAIN', quantity, requestId:randomUUID(),
  }});
  const {movement} = await issue('WO-1', 2);
  const {document} = await call('create_appointment_invoice', {appointmentId:'apt',expectedChargeVersion:3,date:day});
  const movementPath = 'inventoryMovements/'+movement.id;
  const eventPath = root+'stockReplenishmentEvents/'+movement.id;
  const invoicePath = root+'documents/'+document.id;
  const report = async (from=day, to=day) => {
    const rows = [];
    let cursor=null, stamp;
    do {
      const page = await call('get_report',{from,to,limit:1,cursor});
      stamp ??= page.asOf;
      assert.equal(page.asOf,stamp);
      cursor = page.nextCursor;
      rows.push(...page.rows);
    } while(cursor);
    return rows;
  };
  const edit = (path, change) => db.write(path,{...db.read(path),...change});
  return {db,report,edit,call,document,movement,invoicePath,issue,movementPath,eventPath};
}

test('the report links a real stock issue and appointment invoice without writing stock, expenses or payments', async () => {
  const {db,report,document,call,movement}=await example();
  const revision=db.revision;
  const [sale,cost]=await report();
  assert.equal(cost.kind,'work_order');
  assert.equal(cost.amountCents,62000);
  assert.equal(sale.documentId,document.id);
  assert.deepEqual(sale.workOrderIssues, [{movementId:movement.id,workOrderId:'WO-1',quantity:2,
    date:day,priorPeriod:false,costCents:62000}]);
  assert.deepEqual(await report(),[sale,cost]);
  assert.equal(db.revision,revision);
  assert.equal(db.read('commercialProductStock/ac').balances['WH-MAIN'].onHand,6);
  await assert.rejects(call('update_invoice_stock',{operation:'reserve',invoiceId:document.id,lineId:'line',
    locationId:'WH-MAIN',expectedStockVersion:0}),{code:'work_order_stock'});
  assert.equal(db.revision,revision);
});

test('split issues include a funded van at consumption cost and never count its transfer as another issue', async () => {
  const {db,edit,movement,movementPath,eventPath,issue,report}=await example();
  edit(movementPath,{quantity:1,sourceLocationId:'VAN-1'});
  db.write(root+'stockTransferValues/'+movement.id,{ ...db.read(eventPath),quantity:1,sourceLocationId:'VAN-1',
    amountCents:0,costCents:28000 });
  db.store.delete(eventPath);
  await issue('WO-2',1);
  db.write('inventoryMovements/transfer',{...movement,id:'transfer',type:'transfer_out',workOrderId:''});
  const rows=await report();
  assert.equal(rows.length,3);
  assert.deepEqual(rows[0].workOrderIssues.map(row=>[row.workOrderId,row.quantity,row.costCents]),
    [['WO-1',1,28000],['WO-2',1,31000]]);
  assert.equal(rows.slice(1).reduce((n,r)=>n+r.amountCents,0),59000);
});

test('Aruba cutoff includes historical consumption for evidence only and ignores future issues', async () => {
  const {db,edit,movement,movementPath,eventPath,report}=await example();
  const prior=new Date(day+'T03:59:59Z').toISOString();
  const priorDay=arubaDate(new Date(prior));
  edit(movementPath,{occurredAt:prior});
  edit(eventPath,{occurredAt:prior,date:priorDay});
  const rows=await report();
  assert.equal(rows.length,1);
  assert.equal(rows[0].workOrderIssues[0].priorPeriod,true);
  assert.equal(rows[0].workOrderIssues[0].date,priorDay);
  assert.equal((await report(priorDay,day))[0].workOrderIssues[0].priorPeriod,false);
  const next=new Date(Date.parse(day+'T04:00:00Z')+86400000).toISOString();
  db.write('inventoryMovements/later',{...movement,id:'later',occurredAt:next});
  assert.deepEqual(await report(),rows);
  edit(movementPath,{occurredAt:next});
  assert.match((await report())[0].reviewReason,/No matching/);
});

test('ambiguous, unlinked, missing, over-issued or otherwise unsupported evidence never certifies gross profit', async () => {
  const {db,edit,movementPath,invoicePath,eventPath,document,report,issue}=await example();
  for(const [path,change] of [
    ['appointments/apt',{customerId:'other'}], ['appointments/apt',{workOrderIds:['WO-1','WO-1']}],
    ['workOrders/WO-1',{appointmentId:'other'}],['workOrders/WO-2',{clientId:'other'}],
    ['workOrders/WO-1',{propertyId:'other'}], ['workOrders/WO-1',{status:'Cancelada'}],
    [root+'appointmentInvoices/apt',{invoiceId:'other'}], [root+'appointmentInvoices/apt',{sourceChargeVersion:4}],
    [movementPath,{appointmentId:'other'}],[eventPath,{costCents:null}],
    [invoicePath,{lines:[{...document.lines[0],quantity:1}]}],
    [invoicePath,{lines:['a','b'].map(id=>({...document.lines[0],id,quantity:1,totalCents:50000}))}],
  ]) {
    const before=db.read(path);
    edit(path,change);
    const sales=(await report()).filter(r=>r.kind==='invoice');
    assert.ok(sales.length&&sales.every(r=>r.reviewReason&&!r.workOrderIssues),path+JSON.stringify(change));
    db.write(path,before);
  }
  await issue('WO-2',1);
  assert.match((await report())[0].reviewReason,/quantity/);
  db.write(invoicePath+'/fulfillments/line',{status:'delivered'});
  assert.match((await report())[0].reviewReason,/duplicate/);
});

test('a changing cost identity is a reconciliation failure even for an earlier stock period', async () => {
  const {edit,movementPath,eventPath,report}=await example();
  const prior=new Date(day+'T03:59:59Z').toISOString();
  edit(movementPath,{occurredAt:prior});
  edit(eventPath,{occurredAt:prior,date:arubaDate(new Date(prior)),workOrderId:'WO-2'});
  await assert.rejects(report(),{code:'report_reconciliation'});
});

test('measured materials reconcile across rolls without rounding quantities or rewriting the recorded cost', async () => {
  const {db,edit,movementPath,eventPath,invoicePath,document,report}=await example();
  const charges = db.read('appointments/apt').jobCharges;
  const line = document.lines[0];
  charges.version++;
  charges.final.lines[0].quantityMillis = 2500;
  charges.final.lines[0].unitCents = 40000;
  edit('appointments/apt',{jobCharges:charges});
  edit(invoicePath,{lines:[{...line,inventoryUnit:'m',quantity:2.5,inventoryUse:'material',unitCents:40000}]});
  edit(movementPath,{quantity:0.625,rollId:'R-1'});
  edit(eventPath,{quantity:0.625,rollId:'R-1',bucket:'materials',costCents:15500,amountCents:15500});
  db.write('inventoryMovements/IM-2',{...db.read(movementPath),id:'IM-2',quantity:1.875,rollId:'R-2'});
  db.write(root+'stockReplenishmentEvents/IM-2',{...db.read(eventPath),movementId:'IM-2',quantity:1.875,
    rollId:'R-2',costCents:46500,amountCents:46500});
  const [sale] = await report();
  assert.equal(sale.workOrderIssues.length,2);
  assert.equal(sale.workOrderIssues.reduce((sum,i)=>sum+i.costCents,0),62000);
  edit(invoicePath,{lines:[{...line,inventoryUnit:'unit',quantity:2.5,unitCents:40000}]});
  assert.match((await report())[0].reviewReason,/quantity/);
  charges.final.lines[0].serviceId = 'other';
  edit('appointments/apt',{jobCharges:charges});
  assert.match((await report())[0].reviewReason,/confirmed/);
});
