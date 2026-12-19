'use strict';

// Bundle the actual catalog UI and exercise both authorities against the same
// in-memory database. All browser requests remain inside this fixture.
const assert = require('node:assert/strict');
const path = require('node:path');
const { build } = require(path.join(process.env.BOOKING_MODAL_TEST_TOOLS, 'node_modules/esbuild'));
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || path.join(process.env.BOOKING_MODAL_TEST_TOOLS, 'node_modules/playwright'));
const { TransactionalFirestore } = require('../../../functions/test-support/transactionalFirestore');
const { createCommercialWorkspace } = require('../../../functions/commercialWorkspace');
const { createOfficeBookingAuthorityFacade } = require('../../../functions/officeBookingAuthorityFacade');
const app = path.resolve(__dirname, '..');

async function run() {
  const roles = { finance:'finance', admin:'super_admin', office:'office_operator' };
  const root = 'commercialWorkspaces/DEMAC/';
  const db = new TransactionalFirestore({
    ...Object.fromEntries(Object.keys(roles).map(role => ['users/' + role, { role, active:true }])),
    'services/service': { name:'Split service', active:true, itemType:'Servicio', category:'Service', durationMinutes:90, basePrice:125 },
    'services/product': { name:'Split equipment', active:true, itemType:'Producto', category:'Equipment', durationMinutes:0, basePrice:699 },
    'services/inactive': { name:'Inactive service', active:false, itemType:'Servicio', durationMinutes:60 },
    [root + 'itemAccounts/product']: { catalogItemId:'product', version:1, accountId:'residential-split' },
  });
  for (let i = 1; i <= 101; i++) {
    const id = 'part-' + i;
    db.write('services/' + id, { name:'Test part ' + i, active:true, itemType:'Producto', category:'Parts', durationMinutes:0, basePrice:10 });
    db.write(root + 'itemAccounts/' + id, { catalogItemId:id, version:1, accountId:i === 101 ? 'fuel' : 'parts-sales' });
  }
  const workspace = createCommercialWorkspace({ db, getConfig: () => ({ enabled:true, startDate:'2026-01-01' }) });
  const office = createOfficeBookingAuthorityFacade({ db, verifyIdToken:async uid => ({ uid }) });
  const mocks = {
    'client-config': "export const firebaseClientConfig={projectId:'demo-synthetic'}",
    'isolated-preview': "export const firebaseTransportUrl=url=>new URL(url).pathname",
    session: 'export const loadFirebaseWebSession=()=>({uid:window.uid,idToken:window.uid}),requireFirebaseWebSession=loadFirebaseWebSession',
    principal: 'export const loadFirebasePrincipal=async()=>({userId:window.uid,displayName:"Test",role:window.role})',
  };
  const { outputFiles } = await build({
    absWorkingDir:app, write:false, bundle:true, format:'iife', jsx:'automatic', outfile:'app.js',
    stdin: { resolveDir:app, loader:'tsx', contents:`
      import './app/globals.css';
      import { createRoot } from 'react-dom/client';
      import { ServiceCatalogWorkspace } from './components/service-catalog-workspace';
      createRoot(document.getElementById("root")).render(<ServiceCatalogWorkspace/>);` },
    define: { 'process.env': JSON.stringify({ NODE_ENV:'production', NEXT_PUBLIC_DEMAC_COMMERCIAL_ENABLED:'true' }) },
    plugins: [{ name:'isolated-identity', setup(plugin) {
      plugin.onResolve({ filter:/firebase\/(session|client-config|isolated-preview|principal)$/ }, args => ({ path:path.basename(args.path), namespace:'mock' }));
      plugin.onLoad({ filter:/.*/, namespace:'mock' }, args => ({ contents:mocks[args.path] }));
    } }],
  });
  const browser = await chromium.launch({ executablePath:process.env.BOOKING_MODAL_CHROMIUM });
  const origin = 'https://catalog.invalid';
  const errors = [], requests = [];
  let drop = true, failBatch = false;
  async function open(uid, width) {
    const context = await browser.newContext({ serviceWorkers:'block', viewport:{ width, height:900 } });
    await context.addInitScript(state => Object.assign(window, state), { uid, role:roles[uid] });
    await context.route('**/*', async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== origin) {
        errors.push('Unexpected origin ' + url.origin);
        return route.abort();
      }
      if (url.pathname === '/') return route.fulfill({ contentType:'text/html', body:
        '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"><div id="root"></div><script src="/app.js"></script>' });
      const file = outputFiles.find(f => f.path.endsWith(url.pathname));
      if (file) return route.fulfill({ contentType:url.pathname.endsWith('css') ? 'text/css' : 'text/javascript', body:file.text });
      if (req.method() !== 'POST') return route.fulfill({ status:404 });
      assert.equal(req.headers().authorization, 'Bearer ' + uid);
      const body = req.postDataJSON();
      if (url.pathname === '/officeBookingAuthority') {
        const result = await office.handle({ method:'POST', headers:req.headers(), body });
        return route.fulfill({ status:result.status, json:result.body });
      }
      assert.equal(url.pathname,'/commercialWorkspace');
      requests.push(body);
      if (failBatch && body.data?.catalogItemIds?.length === 3) return route.abort();
      try {
        const data = await workspace.execute(uid,body);
        if (drop && body.action === 'save_item_account') { drop = false; return route.abort(); }
        return route.fulfill({ json:{ok:true,data} });
      } catch (error) {
        return route.fulfill({ status:error.status || 409, json:{ok:false,error:{code:error.code,message:error.message}} });
      }
    });
    const page = await context.newPage();
    page.setDefaultTimeout(20000);
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin, { waitUntil:"domcontentloaded" });
    await page.getByText('104 visible').waitFor();
    return page;
  }
  const button = (page, name) => page.getByRole('button', { name, exact:true });
  const item = page => page.getByLabel('Income account', {exact:true});
  const filter = (page, value) => page.getByPlaceholder('Search name, category, SKU or description…').fill(value);
  try {
    const operator = await open('office',1440);
    assert.equal(await item(operator).count(),0);
    assert.equal(await button(operator,'Check income accounts').count(),0);
    await button(operator,'Edit').click();
    assert.equal(await operator.getByLabel('Price (AWG)',{exact:false}).isDisabled(),true);
    await button(operator,'Cancel').click();
    assert.equal(requests.length,0);
    const finance = await open('finance',405);
    await finance.getByText(/Assigned to 4211/).waitFor();
    assert.equal(await button(finance,'Edit').count(),0);
    assert.equal(requests.some(r => r.data?.catalogItemIds?.length > 1),false);
    const revision = db.revision;
    await button(finance,'Check income accounts').click();
    await finance.getByText('5 need review').waitFor();
    await finance.getByText(/103 active items and 3 appointment services/).waitFor();
    assert.equal(await finance.getByText(/Test part 101 · part-101 · Invalid account/).count(),1);
    assert.deepEqual(requests.map(r => r.data?.catalogItemIds?.length).filter(n => n > 1),[100,3]);
    assert.equal(db.revision,revision);
    failBatch = true;
    await button(finance,'Check income accounts').click();
    await finance.getByText(/Incomplete check/).waitFor();
    assert.equal(await finance.getByText('5 need review').count(),0);
    failBatch = false;
    await filter(finance,'Split service');
    await finance.getByText('Setup required.').waitFor();
    assert.equal(await item(finance).inputValue(),'');
    await item(finance).selectOption('labor-split');
    await button(finance,'Save income account').click();
    await button(finance,'Retry account save').click();
    await finance.getByText(/Assigned to 4110/).waitFor();
    const attempts = requests.filter(r => r.action === 'save_item_account');
    assert.equal(attempts.length,2);
    assert.deepEqual(attempts[0],attempts[1]);
    assert.equal(db.read(root + 'itemAccounts/service').version,1);
    await button(finance,'Check income accounts').click();
    await finance.getByText('4 need review').waitFor();
    await finance.getByText('Appointment service accounts').click();
    const preset = finance.getByLabel('Appointment income account',{exact:true});
    await preset.selectOption('labor-split');
    await finance.getByRole('region',{name:'Appointment income account settings'}).getByText('Save income account').click();
    await finance.getByRole('region',{name:'Appointment income account settings'}).getByText(/Assigned to 4110/).waitFor();
    assert.equal(db.read(root + 'presetAccounts/standard_service').version,1);
    assert.equal(await finance.getByText('4 need review').count(),0);
    assert.equal(await finance.evaluate(() => document.documentElement.scrollWidth <= innerWidth),true);
    await finance.getByText('Appointment service accounts').click();
    await filter(finance,'Split equipment');
    await finance.getByText(/Assigned to 4211/).waitFor();
    db.write(root+'itemAccounts/product',{catalogItemId:'product',version:2,accountId:'residential-other'});
    await item(finance).selectOption('parts-sales');
    await button(finance,'Save income account').click();
    await finance.getByText(/Another user updated/).waitFor();
    await button(finance,'Reload account').click();
    await finance.getByText(/Assigned to 4219/).waitFor();
    assert.equal(db.read(root + 'itemAccounts/product').version,2);
    const admin = await open('admin',1440);
    await filter(admin,'Split equipment');
    await button(admin,'+ Product').click();
    await admin.getByLabel('Name',{exact:true}).fill('New equipment');
    await admin.getByLabel('Price (AWG)',{exact:false}).fill('950');
    await admin.getByLabel('Set up this item’s rule').uncheck();
    await button(admin,'Save canonical item').click();
    await admin.getByRole('heading',{name:'New equipment'}).waitFor();
    await admin.getByText('Setup required.').waitFor();
    await item(admin).selectOption('residential-split');
    await button(admin,'Save income account').click();
    await admin.getByText(/Assigned to 4211/).waitFor();
    const latest = requests.filter(r => r.action === 'save_item_account').at(-1);
    const newProduct = db.read('services/' + latest.data.catalogItemId);
    assert.equal(newProduct.name,'New equipment');
    assert.equal(newProduct.basePrice,950);
    assert.equal(db.read(root+'itemAccounts/'+latest.data.catalogItemId).accountId,'residential-split');
    assert.deepEqual(errors,[]);
    console.log('PASS catalog pricing protections, new product, preset and item assignments, roles, version conflict, exact retry and paged read-only checks.');
  } finally { await browser.close(); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
