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
  // Only this process uses the local transaction store and mock identity.
  process.env.DEMAC_COMMERCIAL_ENABLED = 'true';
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
  let drop = true, failBatch = false, failPolicy = false, holdPolicy, releasePolicy;
  const pricePanel = page => page.getByRole('region', { name:'Price breakdown' });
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
      if (body.action === 'get_allocation_policy') {
        if (failPolicy) return route.abort();
        if (holdPolicy && body.data.catalogItemId === 'product') await holdPolicy;
      }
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
    assert.equal(await pricePanel(operator).count(),0);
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
    const summary = pricePanel(admin);
    await summary.getByText('No allocation rule saved for this item.').waitFor();
    await button(admin,'+ Service').click();
    const dialog = admin.getByRole('dialog', { name:'Catalog editor' });
    await dialog.getByLabel('Name',{exact:true}).fill('Premium Deep Cleaning Service');
    await dialog.getByLabel('SKU',{exact:true}).fill('12-24kPDC');
    await dialog.getByLabel('Description',{exact:true}).fill('Indoor and outdoor units cleaned and tested.');
    await dialog.getByLabel('Price (AWG)',{exact:false}).fill('195');
    const rate = name => dialog.getByLabel(name,{exact:true});
    await rate('Profit reserve (%)').fill('25');
    await rate('Marketing (%)').fill('10');
    await dialog.getByText('Available for operations · 58%').waitFor();
    await dialog.getByText('Afl 113.10',{exact:true}).waitFor();
    assert.doesNotMatch(await dialog.innerText(), /landed|replacement|cost source|equipment and products/i);
    await button(dialog,'Save canonical item').click();
    const check = async (panel, fund, percent, amount) => {
      const row = panel.locator('dl [data-fund="' + fund + '"]');
      await row.getByText(percent,{exact:true}).waitFor();
      await row.getByText('Afl ' + amount,{exact:true}).waitFor();
    };
    await check(summary,'operations','58%','113.10');
    await check(summary,'profit','25%','48.75');
    await check(summary,'tax','7%','13.65');
    await check(summary,'marketing','10%','19.50');
    assert.equal(await summary.getByText('Replacement cost').count(),0);
    await admin.getByText('Indoor and outdoor units cleaned and tested.',{exact:true}).waitFor();
    const serviceId = requests.filter(r=>r.action==='get_allocation_policy').at(-1).data.catalogItemId;
    const policyPath = root+'allocationPolicies/item-'+serviceId;
    const saved = db.read(policyPath);
    assert.equal(saved.unitEquipmentCostCents + saved.unitMaterialsCostCents + saved.unitConsumablesCostCents,0);
    assert.equal(saved.version,1);
    assert.match(saved.reason,/25.00%/);
    assert.equal(db.read('services/'+serviceId).profitBps,undefined);
    assert.equal(db.read('services/'+serviceId).allocationPolicy,undefined);

    await button(admin,'Edit').click();
    await rate('Marketing (%)').fill('12');
    await button(dialog,'Save canonical item').click();
    await check(summary,'operations','56%','109.20');
    assert.equal(db.read(policyPath).version,2);
    await button(admin,'Edit').click();
    await rate('Marketing (%)').fill('10');
    await button(dialog,'Save canonical item').click();
    await check(summary,'operations','58%','113.10');
    assert.equal(db.read(policyPath).version,3);

    await filter(admin,'Split equipment');
    await button(admin,'Edit').click();
    await dialog.getByLabel('Set up this item’s rule').check();
    await rate('Profit reserve (%)').fill('10');
    await rate('Marketing (%)').fill('5');
    await rate('Equipment and products (Afl)').fill('349.50');
    await rate('Cost source or reason for change').fill('Synthetic supplier record');
    await button(dialog,'Save canonical item').click();
    await check(summary,'replacement','50%','349.50');
    await check(summary,'operations','28%','195.72');
    await button(admin,'+ Product').click();
    await rate('Equipment and products (Afl)').fill('99');
    await rate('Cost source or reason for change').fill('Private note for a product');
    const type = dialog.getByRole('combobox',{name:/^Type/});
    await type.selectOption('Servicio');
    assert.doesNotMatch(await dialog.innerText(), /landed|cost source|service costs/i);
    await type.selectOption('Producto');
    assert.equal(await rate('Equipment and products (Afl)').inputValue(),'0');
    assert.equal(await rate('Cost source or reason for change').inputValue(),'');
    await button(dialog,'Cancel').click();

    // No cross-item flash or stale late response after changing selection.
    await filter(admin,'Premium Deep');
    await check(summary,'operations','58%','113.10');
    holdPolicy = new Promise(resolve=>{ releasePolicy=resolve; });
    const heldRead = admin.waitForRequest(request=>request.url().endsWith('/commercialWorkspace') &&
      request.postDataJSON()?.action==='get_allocation_policy' && request.postDataJSON()?.data?.catalogItemId==='product');
    await filter(admin,'Split equipment');
    await heldRead;
    await summary.getByText('Loading allocation…').waitFor();
    assert.equal(await summary.getByText('Afl 113.10').count(),0);
    await filter(admin,'Premium Deep');
    await check(summary,'operations','58%','113.10');
    releasePolicy();
    holdPolicy=null;
    failPolicy=true;
    await filter(admin,'Split equipment');
    await summary.getByRole('alert').waitFor();
    failPolicy=false;
    await button(summary,'Retry').click();
    await check(summary,'replacement','50%','349.50');
    await button(finance,'Refresh').click();
    await filter(finance,'Premium Deep');
    await check(pricePanel(finance),'operations','58%','113.10');
    assert.equal(await finance.evaluate(() => document.documentElement.scrollWidth <= innerWidth),true);

    // A pre-treated unit carries a billable service without scheduling another visit.
    await button(admin,'+ Service').click();
    const workshop = dialog.getByLabel('Workshop only',{exact:true});
    const included = dialog.getByLabel('Time included in installation',{exact:true});
    const hours = dialog.getByLabel(/^Duration \(hours\)/);
    await hours.fill('2');
    await workshop.check();
    assert.equal(await included.isDisabled(),true);
    assert.equal(await hours.count(),0);
    await workshop.uncheck();
    assert.equal(await hours.inputValue(),'2');
    await workshop.check();
    const coatingName = '12K BTU Split Unit Anti-Corrosive Coating - Workshop';
    await rate('Name').fill(coatingName);
    await rate('SKU').fill('AC-W-12K');
    await dialog.getByLabel('Price (AWG)',{exact:false}).fill('220');
    await dialog.getByLabel('Set up this item’s rule').uncheck();
    await button(dialog,'Save canonical item').click();
    await admin.getByText('Workshop only · No visit time').waitFor();
    await item(admin).selectOption('labor-coating');
    await button(admin,'Save income account').click();
    await admin.getByText(/Assigned to 4150/).waitFor();
    const coatingId = requests.filter(r => r.action === 'save_item_account').at(-1).data.catalogItemId;
    const readCoating = () => db.read('services/' + coatingId);
    assert.equal(readCoating().name,coatingName);
    assert.equal(readCoating().basePrice,220);
    assert.equal(readCoating().durationMinutes,0);
    assert.equal(readCoating().featured,false);
    assert.equal(readCoating().serviceDefinition.workshopOnly,true);
    await button(admin,'Edit').click();
    assert.equal(await workshop.isDisabled(),true);
    assert.equal(await workshop.isChecked(),true);
    assert.equal(await hours.count(),0);
    await dialog.getByLabel('Price (AWG)',{exact:false}).fill('235');
    await dialog.getByLabel('Set up this item’s rule').uncheck();
    await button(dialog,'Save canonical item').click();
    await dialog.waitFor({state:'hidden'});
    assert.equal(readCoating().basePrice,235);
    assert.equal(readCoating().serviceDefinition.duration.minutes,0);
    assert.equal(readCoating().durationMinutes,0);
    assert.equal(readCoating().serviceDefinition.workshopOnly,true);
    assert.equal(db.read(root+'itemAccounts/'+coatingId).accountId,'labor-coating');
    assert.equal(db.read(root+'allocationPolicies/item-'+coatingId),undefined);

    // On-site removal is billed separately, with time already in the installation.
    await button(admin,'+ Service').click();
    await included.check();
    assert.equal(await workshop.isDisabled(),true);
    assert.equal(await hours.count(),0);
    await included.uncheck();
    assert.equal(await hours.inputValue(),'1');
    await included.check();
    await rate('Name').fill('Old AC Removal - Ground Floor');
    await rate('SKU').fill('TEST-REMOVE-GF');
    await dialog.getByLabel('Price (AWG)',{exact:false}).fill('75');
    await dialog.getByLabel('Set up this item’s rule').uncheck();
    await button(dialog,'Save canonical item').click();
    await dialog.waitFor({state:'hidden'});
    await admin.getByText('Time included in installation',{exact:true}).waitFor();
    await item(admin).selectOption('labor-installation');
    await button(admin,'Save income account').click();
    await admin.getByText(/Assigned to 4160/).waitFor();
    const removalId = requests.filter(r => r.action === 'save_item_account').at(-1).data.catalogItemId;
    const readRemoval = () => db.read('services/' + removalId);
    assert.equal(readRemoval().basePrice,75);
    assert.equal(readRemoval().serviceDefinition.includedInInstallation,true);
    assert.equal(readRemoval().serviceDefinition.workshopOnly,undefined);
    assert.equal(readRemoval().featured,false);
    await button(admin,'Edit').click();
    assert.equal(await included.isDisabled(),true);
    assert.equal(await included.isChecked(),true);
    assert.equal(await workshop.count(),0);
    assert.equal(await hours.count(),0);
    await dialog.getByLabel('Price (AWG)',{exact:false}).fill('80');
    await dialog.getByLabel('Set up this item’s rule').uncheck();
    await button(dialog,'Save canonical item').click();
    await dialog.waitFor({state:'hidden'});
    assert.equal(readRemoval().basePrice,80);
    assert.equal(readRemoval().serviceDefinition.includedInInstallation,true);
    assert.equal(readRemoval().serviceDefinition.duration.minutes,0);
    assert.equal(readRemoval().durationMinutes,0);
    assert.equal(db.read(root+'itemAccounts/'+removalId).accountId,'labor-installation');
    assert.deepEqual(errors,[]);
    console.log('PASS service creation and revision, saved breakdown, product replacement, private allocations, retry, catalog pricing protections, new product, preset and item assignments, roles, version conflict, exact retry and paged read-only checks.');
  } finally { await browser.close(); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
