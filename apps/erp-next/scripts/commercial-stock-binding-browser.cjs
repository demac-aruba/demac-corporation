'use strict';
// Exercise the real expense editor and commercial transaction service with
// synthetic inventory only. All network traffic is intercepted locally.
const assert = require('node:assert/strict');
const path = require('node:path');
const { build } = require(path.join(process.env.BOOKING_MODAL_TEST_TOOLS, 'node_modules/esbuild'));
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || path.join(process.env.BOOKING_MODAL_TEST_TOOLS, 'node_modules/playwright'));
const { TransactionalFirestore } = require('../../../functions/test-support/transactionalFirestore');
const { createCommercialWorkspace } = require('../../../functions/commercialWorkspace');

async function run() {
  const app = path.resolve(__dirname, '..');
  const inventory = {
    locations: [{id:'WH-MAIN', name:'Warehouse', active:true, type:'warehouse'}],
    items: [{id:'wire', name:'Cable', itemKind:'material', unit:'m', sku:'WIRE', active:true}],
  };
  const catalog = ['a','b'].map(id => ({ id, sku:'AC-' + id, name:'Unit ' + id, itemType:'Producto',
    inventoryUse:'equipment', inventoryUnit:'unit', active:true, basePrice:125 }));
  const db = new TransactionalFirestore({
    'users/admin': { active:true, role:'admin' },
    'users/finance': { active:true, role:'finance' },
    'warehouseInventory/wire': {name:'Cable', sku:'WIRE', unit:'m', quantity:0},
    ...Object.fromEntries(catalog.map(row => ['services/' + row.id,row])),
  });
  const service = createCommercialWorkspace({db, getConfig:() => ({enabled:true})});
  const mocks = {
    'next/navigation': 'export const useSearchParams=()=>new URLSearchParams(location.search)',
    'next/link': 'export default function Link({children}) {return children}',
    '@/components/auth/auth-provider': 'export const useAuth=()=>({principal:{userId:window.uid,role:window.uid==="admin"?"super_admin":"finance"}})',
    '@/lib/role-routing': 'export const isAuthenticatedRouteAllowed=()=>true',
    '@/lib/commercial-workspace': 'export class CommercialRequestError extends Error {}; export const commercialRequest=(action,data,requestId)=>window.request({action,data,requestId})',
    '@/lib/service-catalog':'export const listCanonicalCatalog=async()=>window.catalog,catalogItemType=i=>i.itemType',
    '@/lib/inventory-authority':'export const getInventorySnapshot=async()=>window.inventory',
  };
  const { outputFiles } = await build({
    absWorkingDir:app, write:false, bundle:true, format:'iife', jsx:'automatic', outfile:'app.js',
    stdin:{resolveDir:app,loader:'tsx',contents:`
      import {createRoot} from 'react-dom/client';
      import {CommercialExpenses} from './components/commercial/accounting-expenses';
      createRoot(document.getElementById("root")).render(<CommercialExpenses/>);`},
    define:{'process.env.NODE_ENV':JSON.stringify('production')},
    plugins:[{name:'synthetic',setup(plugin) {
      plugin.onResolve({filter:/^(?:@\/|next\/)/},args => mocks[args.path] === undefined ? undefined : ({path:args.path,namespace:'mock'}));
      plugin.onLoad({filter:/.*/, namespace:'mock'},args => ({contents:mocks[args.path]}));
    }}],
  });
  const browser = await chromium.launch({ executablePath:process.env.BOOKING_MODAL_CHROMIUM });
  try {
    const errors = [];
    const open = async (uid, width, url = '') => {
      const page = await browser.newPage({ viewport:{width,height:900}, serviceWorkers:'block' });
      page.setDefaultTimeout(5000);
      page.on('pageerror', error => errors.push(error.message));
      await page.addInitScript(state => Object.assign(window,state), {uid, inventory, catalog});
      await page.exposeFunction('request', payload => service.execute(uid,payload));
      await page.route('**/*', route => new URL(route.request().url()).hostname === 'local.invalid'
        ? route.fulfill({contentType:'text/html',body:'<main id="root"></main>'}) : route.abort());
      await page.goto('https://local.invalid/expenses/' + url);
      for(const file of outputFiles) {
        if (file.path.endsWith('.css')) await page.addStyleTag({content:file.text});
        if (file.path.endsWith('.js')) await page.addScriptTag({content:file.text});
      }
      return page;
    };
    const button = (page,name) => page.getByRole('button',{name,exact:true});
    const page = await open('admin',1440);
    await button(page,'Record Expense or Purchase').click();
    await page.getByLabel('Supplier',{exact:true}).fill('Test Vendor');
    await page.getByLabel('Bill Number or Reference').fill('SYNTH-01');
    await page.getByLabel('Account · Line 1').selectOption('inventory-materials');
    await page.getByLabel('Purchase Memo').fill('Cable for work orders');
    await page.getByLabel('Amount (Afl)').fill('10');
    await page.getByLabel('Billed Item').selectOption('material/wire');
    await page.getByLabel('Billed Quantity').fill('3.375');
    await button(page,'Record Entry').click();
    await button(page,'View Lines').click();
    await button(page,'Receive into Stock').click();
    assert.equal(await page.locator('form select, form input').count(),0);
    await page.locator('form').getByText(/3.375 m/).waitFor();
    await button(page,'Confirm Stock Receipt').click();
    await page.locator('td').getByText('3.375 · WH-MAIN').waitFor();
    assert.equal(db.read('warehouseInventory/wire').quantity,3.375);
    const expensePath = [...db.store.keys()].find(key=>/^commercialWorkspaces\/DEMAC\/expenses\/[^/]+$/.test(key));
    const prior = db.read(expensePath);
    delete prior.lines[0].stockOrder;
    delete prior.stockReceipts;
    prior.id='historic';
    prior.reference='HIST';
    db.write('commercialWorkspaces/DEMAC/expenses/historic',prior);
    const finance = await open('finance',390);
    await finance.getByRole('row').filter({hasText:'HIST'}).getByText('View Lines').click();
    assert.equal(await button(finance,'Receive into Stock').count(),0);
    await button(finance,'Match Item').click();
    await finance.getByLabel('Billed Item').selectOption('material/wire');
    await finance.getByLabel('Billed Quantity').fill('1');
    await finance.getByLabel('Reason for Match').fill('Checked on supplier document');
    await button(finance,'Save Item Match').click();
    await button(finance,'Review Item').waitFor();
    assert.equal(db.read('warehouseInventory/wire').quantity,3.375);
    const bills = await open('admin',1440,'?view=supplier-bills');
    await button(bills,'New Supplier Bill').click();
    await bills.getByLabel('Catalog Item').selectOption('a');
    await bills.getByLabel('Inventory Account').selectOption('inventory-parts');
    await bills.getByLabel('Supplier Unit Cost').fill('12');
    await bills.getByLabel('Catalog Item').selectOption('b');
    assert.equal(await bills.getByLabel('Inventory Account').inputValue(),'');
    assert.equal(await bills.getByLabel('Supplier Unit Cost').inputValue(),'');
    await button(bills,'Cancel').click();
    const {expense} = await service.execute('admin',{action:'save_supplier_bill', requestId:'stock-ui-void-100', data:{
      supplier:'Vendor', reference:'VOID-SYNTH', date:'2026-12-18', currency:'AWG',
      lines:[{itemId:'new-unit',isNew:true,name:'New unit',sku:'AC-NEW',unit:'unit',use:'equipment',
        quantity:'1',unitCost:'500',accountId:'inventory-equipment',importOverride:null,
        marketing:'10',profit:'10',operations:'10',finalPrice:'',expectedToken:null,expectedPolicyVersion:0}],
    }});
    const pending = await open('admin',390,'?view=supplier-bills');
    await button(pending,'View Lines').click();
    await button(pending,'Void').click();
    await pending.getByLabel('Reason for Voiding').fill('Cancelled by vendor');
    assert.equal(await button(pending,'Confirm Void').isDisabled(),true);
    await pending.getByRole('checkbox').check();
    await button(pending,'Confirm Void').click();
    await pending.getByText('Voided',{exact:true}).waitFor();
    assert.equal(db.read('commercialWorkspaces/DEMAC/expenses/'+expense.id).catalogReviewed,true);
    assert.deepEqual(errors,[]);
    console.log('PASS expense item binding, exact receipt, mobile legacy review, supplier SKU changes and catalog review on void');
  } finally { await browser.close(); }
}
run().catch(error => {console.error(error); process.exitCode=1;});
