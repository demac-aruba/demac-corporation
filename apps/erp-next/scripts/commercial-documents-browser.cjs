'use strict';

// Real React, HTTP client and workspace service. The CRM directory, session,
// storage and WhatsApp transport are synthetic. No external delivery or database.
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const { build } = require(path.join(process.env.BOOKING_MODAL_TEST_TOOLS, 'node_modules/esbuild'));
const { chromium } = require(
  process.env.PLAYWRIGHT_MODULE || path.join(process.env.BOOKING_MODAL_TEST_TOOLS, 'node_modules/playwright'),
);
const { TransactionalFirestore } = require('../../../functions/test-support/transactionalFirestore');
const { createCommercialWorkspace } = require('../../../functions/commercialWorkspace');
const { RESERVATION_POLICY_ID } = require('../../../functions/commercialSalesAuthority');
const { createInventoryApi } = require('../../../functions/inventoryAuthority');
const app = path.resolve(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'demac-document-ui-'));
const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Aruba' }).format(new Date());
const customers = [
  { id: 'demo-client', name: 'Cliente de prueba', active: true, whatsapp: '+297 500 0000' },
  { id: 'company', company: 'Example Services', name: 'Test Contact', phone: '+297 000-0001' },
];
const properties = [{ id: 'site', clientId: 'demo-client', name: 'Sitio de prueba' }];
const floorServices = [
  { id: 'ground12', name: 'Split Standard Service 12K · Ground Floor', basePrice: 125 },
  { id: 'second18', name: 'Split Standard Service 18K · Second Floor', basePrice: 135 },
  { id: 'roof24', name: 'Split Standard Service 24K · Rooftop', basePrice: 145 },
  { id: 'third36', name: 'Split Standard Service 36K · Third Floor', basePrice: 175 },
  { id: 'deepGround12', name: 'Split Deep Cleaning 12K · Ground Floor', basePrice: 195 },
  { id: 'deepSecond12', name: 'Split Deep Cleaning 12K · Second Floor', basePrice: 195 },
];
const catalog = [
  { id: 'kit3m', name: 'Standard Kabelgoot Kit - 3 m', active: true, itemType: 'Producto', inventoryUse: 'material',
    inventoryUnit:'unit', sku:'KAB-KIT-3M', basePrice:75 },
  { id: 'fiveTon', name: 'AC Unit 60K', active: true, itemType: 'Producto', inventoryUse: 'equipment', basePrice: 1000 },
  { id: 'pvc', name: 'PVC risers 3 inch', active: true, itemType: 'Producto', inventoryUse: 'material', basePrice: 18 },
  { id: 'optima', name: 'Adina Optima | 12.000 BTU | Double Condenser Coil | 220V | WiFi | 𝗛𝗶𝗴𝗵 𝗲𝗳𝗳𝗶𝗰𝗶𝗲𝗻𝗰𝘆 Inverter | SEER 21',
    active: true, itemType: 'Producto', inventoryUse: 'equipment', category: 'Split Units', basePrice: 699 },
  { id: 'coat', name: 'Workshop anti-corrosive coating 12K', active: true, itemType: 'Servicio', basePrice: 190 },
  { id: 'standardMount', name: 'Standard brackets', active: true, itemType: 'Producto', inventoryUse: 'material', basePrice: 35 },
  { id: 'heavyMount', name: 'Heavy Duty brackets', active: true, itemType: 'Producto', inventoryUse: 'material', basePrice: 175 },
  { id: 'rubber', name: 'Anti-vibration rubber supports', active: true, itemType: 'Producto', inventoryUse: 'material', basePrice: 90 },
  { id: 'roofRemoval', name: 'Old AC Removal - Rooftop', active: true, itemType: 'Servicio', basePrice: 100 },
  { id: 'thirdRemoval', name: 'Old AC Removal - Third Floor', active: true, itemType: 'Servicio', basePrice: 125 },
  { id: 'rooftop', name: '12K Standard Installation Rooftop', active: true, itemType: 'Servicio', basePrice: 325 },
  { id: 'maintenance', name: '12K BTU Split Unit Standard Service', active: true, itemType: 'Servicio',
    serviceDefinition: { version: 1, bookingCode: '12k_standard_service_first_floor', duration: { minutes: 60 } },
    description: 'Standard cleaning and inspection', basePrice: 125 },
  { id: 'standard24', name: '24K BTU Split Unit Standard Service', active: true, itemType: 'Servicio', basePrice: 145 },
  { id: 'deep', name: '36K BTU Premium Deep Cleaning', active: true, itemType: 'Servicio', basePrice: 250 },
  { id: 'matrix', name: '12K Matrix Service', active: true, itemType: 'Servicio', basePrice: 999,
    serviceDefinition: { version: 1, bookingCode: '12k_standard', duration: { minutes: 60 } } },
  { id: 'tiered', name: 'Variable capacity service', active: true, itemType: 'Servicio',
    pricingDefinition: { version: 1, mode: 'tiered_btu', currency: 'AWG', tiers: [{ minBtu: 9000, maxBtu: 18000, amount: 135 }] } },
  { id: 'service', name: 'Instalación de prueba', active: true, itemType: 'Servicio', basePrice: 250 },
  { id: 'split', name: 'Split de prueba', active: true, itemType: 'Producto', basePrice: 1000 },
  { id: 'wire', name: 'Cable de señal', active: true, itemType: 'Producto', inventoryUse: 'material', inventoryUnit: 'm', basePrice: 10 },
  { id: 'mount', name: 'Bracket', sku: 'DEMO-BRACKET-67', active: true, itemType: 'Producto', inventoryUse: 'material', inventoryUnit: 'unidad', basePrice: 20 },
  ...floorServices.map(service => ({ ...service, active: true, itemType: 'Servicio' })),
];
const directory = { clients: customers, properties, services: catalog };
const db = new TransactionalFirestore({
  ...Object.fromEntries(
    Object.entries(directory).flatMap(([kind, rows]) => rows.map((row) => [kind + '/' + row.id, row])),
  ),
  ...Object.fromEntries(Object.entries({
    optima:'residential-split', coat:'labor-split', standardMount:'parts-sales', heavyMount:'parts-sales',
    kit3m:'parts-sales', fiveTon:'residential-split', pvc:'parts-sales', rubber:'parts-sales', rooftop:'labor-installation',
    split:'residential-split', service:'labor-installation', wire:'parts-sales', mount:'parts-sales',
    matrix:'labor-split', tiered:'labor-split', standard24:'labor-split',
    ...Object.fromEntries(floorServices.map(service => [service.id, 'labor-split'])),
  }).map(([catalogItemId,accountId]) => ['commercialWorkspaces/DEMAC/itemAccounts/' + catalogItemId, {catalogItemId,accountId,version:1}])),
  'users/demo-office': { role: 'admin', active: true },
  'businessSettings/company-service-pricing-rules': { version: 1, standardServiceSplit: [{ btu: 12000, price: 125 }] },
  'vans/VAN-1': { name: 'Van de prueba', active: true },
  'commercialProductStock/wire': {
    productId: 'wire', inventoryUse: 'material', active: true, verifiedAt: day + 'T12:00:00Z',
    balances: { 'VAN-1': { onHand: 159, reserved: 0 }, 'WH-MAIN': { onHand: 18, reserved: 0 } },
    rolls: [
      { id: 'R-050', locationId: 'VAN-1', capacity: 50, remaining: 50 },
      { id: 'R-100', locationId: 'VAN-1', capacity: 100, remaining: 100 },
      { id: 'R-bb47de255b45b33d7d9e-3', locationId: 'VAN-1', capacity: 50, remaining: 9 },
    ],
  },
  'commercialProductStock/mount': {
    productId: 'mount', inventoryUse: 'material', active: true, verifiedAt: day + 'T12:00:00Z',
    balances: { 'VAN-1': { onHand: 2, reserved: 0 } },
  },
  'commercialProductStock/split': {
    productId: 'split',
    active: true,
    verifiedAt: day + 'T12:00:00Z',
    balances: { 'WH-MAIN': { onHand: 2, reserved: 0 } },
  },
  ['businessSettings/' + RESERVATION_POLICY_ID]: { active: true, mode: 'manual_release' },
});
let documentStarts;
const api = createCommercialWorkspace({ db, getConfig: () => ({ enabled: true, startDate: day, documentStarts }) });
const inventory = createInventoryApi({ db, verifyIdToken: async () => ({ uid: 'demo-office' }) });
const entry = `
  import './app/globals.css';
  import { createRoot } from 'react-dom/client';
  import { CommercialDocuments } from './components/commercial/documents';
  import PaymentsLayout from './app/(erp)/payments/layout';
  import Payments from './app/(erp)/payments/page';
  import Finance from './app/(erp)/finance/page';
  import Banking from './app/(erp)/banking/page';
  const routes = {
    '/payments/': <PaymentsLayout><Payments /></PaymentsLayout>,
    '/finance/': <Finance />,
    '/banking/': <Banking />,
    '/invoices/': <CommercialDocuments type="invoice" />,
    '/estimates/': <CommercialDocuments type="estimate" />,
  };
  createRoot(document.getElementById('app')).render(routes[location.pathname]);
`;
let dropCustomerPayment = true;
let dropPaymentResponse = true;
let dropAdvanceResponse = true;
let dropRefundResponse = true;
let dropDocumentAction;
async function run() {
  const bundle = (enabled) => build({
    absWorkingDir: app,
    stdin: { contents: entry, resolveDir: app, loader: 'tsx' },
    outfile: path.join(dir, enabled ? 'app.js' : 'legacy.js'),
    bundle: true,
    format: 'iife',
    platform: 'browser',
    jsx: 'automatic',
    define: {
      'process.env': '{}',
      'process.env.__NEXT_TRAILING_SLASH': 'true',
      'process.env.NODE_ENV': '"production"',
      'process.env.NEXT_PUBLIC_DEMAC_COMMERCIAL_ENABLED': JSON.stringify(String(enabled)),
    },
    plugins: [
      {
        name: 'synthetic-boundaries',
        setup(b) {
          const source = {
            'auth-provider':
              "export const useAuth=()=>({status:'ready',mode:'firebase',principal:{active:true,userId:'demo-office',displayName:'Demo',role:new URLSearchParams(location.search).get('role')||'super_admin',capabilities:new Set(['crm.manage','communications.reply'])}});",
            session:
              "export const loadFirebaseWebSession=()=>({uid:'demo-office',idToken:'fake-office'});export const requireFirebaseWebSession=async()=>loadFirebaseWebSession();",
            'isolated-preview': "export const firebaseTransportUrl=()=>'/api';",
            'client-config': "export const firebaseClientConfig={projectId:'synthetic'};",
            'firestore-rest':
              `const records = ${JSON.stringify(directory)};
              records.businessSettings = [
                { id:'communications', whatsappProvider:'wacli' },
                { id:'whatsapp', transactionalProvider:'wacli' },
              ];
              records.whatsappOutboundQueue = window.queuedMessages = [];
              records.communicationConversations = [];
              window.directoryReads = [];
              export const listFirestoreCollection = async (name, size, options) => {
                window.directoryReads.push({name, options});
                await window.directoryGate;
                const filter = options?.whereEqual;
                return filter ? records[name].filter(row => row[filter.fieldPath] === filter.value) : records[name];
              };
              export const getFirestoreDocument = async (c,id) => records[c].find(v => v.id === id) ?? null;
              export const getFirestoreDocumentReadTime = async () => Date.now();
              export const saveFirestoreDocument = async (collection, row, options) => {
                if (!['whatsappOutboundQueue', 'communicationConversations'].includes(collection))
                  throw Error('Unexpected write to ' + collection);
                if (collection === 'whatsappOutboundQueue' && (!options?.createOnly ||
                    options.expectedUid !== 'demo-office' || records[collection].some(item => item.id === row.id)))
                  throw Error('Expected a new, user-scoped WhatsApp request');
                records[collection].push(structuredClone(row));
                return row;
              };
              export const updateFirestoreDocument = async () => { throw Error('Unexpected update'); };`,
            'inventory-authority':
              "export const getInventorySnapshot=async()=>fetch('/inventory-snapshot').then(r=>r.json());",
          };
          b.onResolve(
            {
              filter:
                /(auth-provider|firebase\/(session|isolated-preview|client-config|firestore-rest)|inventory-authority)$/,
            },
            (a) => ({ path: path.basename(a.path), namespace: 'fixture' }),
          );
          b.onLoad({ filter: /.*/, namespace: 'fixture' }, (a) => ({
            contents: source[a.path],
            loader: 'js',
          }));
        },
      },
    ],
  });
  await Promise.all([bundle(true), bundle(false)]);
  const server = http.createServer(async (req, res) => {
    if (req.url === '/inventory-snapshot') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(await inventory.getSnapshot()));
      return;
    }
    if (req.url === '/api') {
      try {
        let body = '';
        for await (const part of req) body += part;
        assert.equal(req.headers.authorization, 'Bearer fake-office');
        const envelope = JSON.parse(body);
        if (['quote_document','create_estimate','update_estimate','create_invoice','update_invoice','create_appointment_invoice'].includes(envelope.action)) {
          assert.equal(envelope.data.lineAccounts, undefined);
          assert.ok(!envelope.data.lines?.some(row => Object.hasOwn(row, 'accountId')));
        }
        const result = await api.execute('demo-office', envelope);
        if (dropDocumentAction && envelope.action === dropDocumentAction) {
          dropDocumentAction = undefined;
          res.writeHead(503);
          res.end();
          return;
        }
        if (envelope.action === 'record_customer_payment' && dropCustomerPayment) {
          dropCustomerPayment = false;
          res.writeHead(503);
          res.end();
          return;
        }
        if (envelope.action === 'record_invoice_payment' && dropPaymentResponse) {
          dropPaymentResponse = false;
          res.writeHead(503);
          res.end();
          return;
        }
        if (envelope.action === 'record_invoice_refund' && dropRefundResponse) {
          dropRefundResponse = false;
          res.writeHead(503);
          res.end();
          return;
        }
        if (envelope.action === 'record_estimate_payment' && dropAdvanceResponse) {
          dropAdvanceResponse = false;
          res.writeHead(503);
          res.end();
          return;
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true, data: result }));
        return;
      } catch (e) {
        res.writeHead(409);
        res.end(JSON.stringify({ error: { code: e.code || 'failed-precondition', message: e.message } }));
        return;
      }
    }
    if (/^\/commercial\/[a-z]+\.svg$/.test(req.url)) {
      res.setHeader('Content-Type', 'image/svg+xml');
      res.end(fs.readFileSync(path.join(app, 'public', req.url.slice(1))));
      return;
    }
    if (['/app.js', '/app.css', '/legacy.js', '/legacy.css'].includes(req.url)) {
      res.setHeader('Content-Type', req.url.endsWith('js') ? 'application/javascript' : 'text/css');
      res.end(fs.readFileSync(path.join(dir, req.url.slice(1))));
      return;
    }
    const bundleName = req.url.includes('?legacy') ? 'legacy' : 'app';
    res.setHeader('Content-Type', 'text/html');
    res.end(
      `<html><head><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/${bundleName}.css"></head><body><div id="app" class="erp-content"></div><script src="/${bundleName}.js"></script></body></html>`,
    );
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser, testPage;
  try {
    browser = await chromium.launch({
      headless: true,
      ...(process.env.BOOKING_MODAL_CHROMIUM ? { executablePath: process.env.BOOKING_MODAL_CHROMIUM } : {}),
    });
    const context = await browser.newContext({
      serviceWorkers: 'block',
      timezoneId: 'America/Aruba',
      viewport: { width: 1280, height: 900 },
    });
    await context.route('**/*', (r) =>
      new URL(r.request().url()).origin === origin ? r.continue() : r.abort(),
    );
    const page = await context.newPage();
    const uploads = [];
    await page.route('**/wacliOutboundMediaUpload?*', async route => {
      const request = route.request();
      const headers = { 'access-control-allow-origin': origin, 'access-control-allow-methods': 'POST',
        'access-control-allow-headers': 'authorization, content-type' };
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      uploads.push({ method: request.method(), contentType: request.headers()['content-type'],
        fileName: new URL(request.url()).searchParams.get('fileName'), bytes: request.postDataBuffer() });
      await route.fulfill({ headers, json: { url: 'https://example.invalid/fixture.pdf' } });
    });
    testPage = page;
    page.setDefaultTimeout(Number(process.env.COMMERCIAL_BROWSER_TIMEOUT_MS) || 9000);
    const errors = [];
    page.on('pageerror', (err) => { console.error(err); errors.push(err.message); });
    const button = (name) => page.getByRole('button', { name, exact: true });
    const documentCount = () => [...db.store.keys()]
      .filter(key => /^commercialWorkspaces\/DEMAC\/documents\/[^/]+$/.test(key)).length;
    // An open print or share dialog can place another heading before the invoice number.
    const documentHeading = page.locator('section h2').filter({ hasText: /^(?:DEMAC-(?:INV|EST)-\d{4}-\d{6}|(?:INV|EST)-\d+)$/ });
    const readCurrentDocument = async () => {
      const number = await documentHeading.innerText();
      return db.read('commercialWorkspaces/DEMAC/documents/' + number);
    };
    const checkDocumentDetail = async (type, number, status) => {
      const actions = page.getByRole('group', { name: type + ' actions', exact: true });
      const detail = page.locator('section').filter({ has: actions })
        .getByRole('article', { name: type + ' details', exact: true });
      await detail.getByRole('heading', { name: number, exact: true }).waitFor();
      await detail.getByText(status, { exact: true }).waitFor();
      await detail.getByText(type, { exact: true }).waitFor();
      await detail.getByText(type + ' no.', { exact: true }).waitFor();
      await detail.getByText('DEMAC Professional Cooling Solutions V.B.A.', { exact: true }).waitFor();
      assert.ok((await actions.boundingBox()).y < (await detail.boundingBox()).y);
      const logo = detail.getByRole('img', { name: 'D.E.M.A.C Professional Cooling Solutions', exact: true });
      await logo.waitFor();
      assert.deepEqual(await logo.evaluate(async img => {
        await img.decode();
        return [img.naturalWidth, img.naturalHeight];
      }), [1006, 267]);
      const invoice = type === 'Invoice';
      if (!invoice || status === 'Paid') assert.equal(await detail.getByText(/Payment reference|Bank transfer/).count(), 0);
      else await detail.getByText('Payment reference ' + number, { exact: true }).waitFor();
      const controls = ['Print or Download', 'Share on WhatsApp'];
      if (!invoice) {
        await detail.getByText('Prepared for', { exact: true }).waitFor();
        assert.equal(await detail.getByText(/Invoice no\.|Due date|Bill to/).count(), 0);
        controls.push('Refresh estimate');
        if (status === 'Issued') controls.push('Edit Estimate', 'Record Approval');
        if (status !== 'Invoiced') controls.push('Convert to Invoice');
      }
      for (const name of [...controls, 'Record Payment']) {
        const expected = name !== 'Record Payment' || (invoice && status !== 'Paid');
        assert.equal(await button(name).count(), Number(expected), name + ' eligibility and uniqueness');
        if (!expected) continue;
        const control = actions.getByRole('button', { name, exact: true });
        await control.waitFor();
        const box = await control.boundingBox();
        assert.ok(box && box.x >= 0 && box.x + box.width <= page.viewportSize().width, name + ' fits in viewport');
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
      return detail;
    };
    // Simulate an open tab from the preceding release. Save must now issue it
    // exactly once, and leave no stale draft available to issue a second time.
    const oldDraft = (type, items) => page.evaluate(({ type, items, day }) => {
      sessionStorage.setItem('demac.erp.document-draft.v2.' + type + '.demo-office', JSON.stringify({
        customerId: 'demo-client', propertyId: 'site', date: day, manualDueDate: '',
        term: 'Due on delivery', notes: '',
        rows: items.map(item => ({
          key: crypto.randomUUID(), quantity: '1', btu: '', discount: '', description: '', ...item,
        })),
      }));
    }, { type, items, day });
    const printDocument = async () => {
      await button('Print or Download').click();
      await button('Print').click();
    };
    const downloadPdf = async (type, total, number) => {
      await button('Print or Download').click();
      const [file] = await Promise.all([page.waitForEvent('download'), button('Download PDF').click()]);
      assert.match(file.suggestedFilename(), /\.pdf$/i);
      const bytes = fs.readFileSync(await file.path());
      const pdf = bytes.toString('latin1');
      assert.match(pdf, /^%PDF-/);
      assert.match(pdf, /%%EOF\s*$/);
      assert.ok(pdf.includes('/Subtype /Image /Width 1006 /Height 267') && pdf.includes('/Letterhead Do'));
      assert.ok(pdf.includes(type.toUpperCase()));
      assert.ok(pdf.includes('Cliente de prueba') && pdf.includes(total));
      assert.doesNotMatch(pdf, /COSTE-PRIVADO|labor-split|residential-split|demo-office|Income account/i);
      const issued = await readCurrentDocument();
      assert.equal(issued.number, number ?? issued.id);
      assert.ok(pdf.includes(issued.number));
      assert.ok(file.suggestedFilename().includes(issued.number));
      assert.doesNotMatch(pdf, /DRAFT|Not issued/);
      return bytes;
    };
    const combo = name => page.getByRole('combobox', { name, exact: true });
    const option = name => page.getByRole('option').filter({ hasText: name });
    const pick = async (field, text, expected = text) => {
      await combo(field).fill(text);
      await option(expected).click();
      assert.ok((await combo(field).inputValue()).includes(expected), 'Expected selected ' + expected);
    };
    const chooseClient = () => pick('Customer', 'Cliente', 'Cliente de prueba');
    const chooseItem = (index, id, query) => {
      const name = catalog.find(item => item.id === id).name;
      return pick('Item ' + index, query || name, name);
    };
    const checkPreview = async (type, total) => {
      await button('Preview').click();
      const preview = page.getByRole('dialog', { name: 'Draft preview' });
      await preview.getByRole('heading', { name: type, exact: true }).waitFor();
      await preview.getByText('Cliente de prueba', { exact: true }).waitFor();
      await preview.getByText('Sitio de prueba', { exact: true }).waitFor();
      const label = preview.getByText(type + ' total', { exact: true });
      assert.equal(await label.locator('..').locator('dd').innerText(), total);
      await preview.getByRole('button', { name: 'Back to editor' }).click();
    };
    for (const [route, heading] of [['finance', 'Finance Center'], ['banking', 'Banking Monitor'], ['payments', 'Payments & Allocation']]) {
      await page.goto(origin + '/' + route + '/?legacy');
      await page.getByRole('heading', { name: heading, exact: true }).waitFor();
    }
    await page.getByText('Payment Matching & Allocation', { exact: true }).waitFor();
    await page.goto(origin + '/finance/?role=finance');
    await button('Generate Report').waitFor();
    assert.equal(await page.getByRole('link', { name: 'Payments' }).getAttribute('href'), '/payments/');
    await page.goto(origin + '/banking/?role=finance');
    await page.getByLabel('Opening bank balance').fill('1234');
    await page.getByRole('link', { name: 'Bank Reconciliation' }).click();
    assert.equal(await page.getByLabel('Opening bank balance').inputValue(), '1234');
    for (const route of ['finance', 'banking']) {
      await page.goto(origin + '/' + route + '/?role=office_operator');
      await page.getByText('You need access to financial reports.').waitFor();
    }
    await page.goto(origin + '/payments/?role=auditor');
    await page.getByText('You need access to payments and deposits.').waitFor();
    await page.goto(origin + '/estimates/');
    // Even with pending CRM and catalog reads, the editor accepts typing and keeps it.
    await page.evaluate(() => { window.directoryGate = new Promise(resolve => { window.releaseDirectories = resolve; }); });
    await button('New Estimate').click();
    await combo('Customer').fill('Cliente');
    assert.equal(await page.getByRole('heading', {name: 'Estimate Register'}).count(), 0);
    assert.equal(await page.getByLabel('Find customer').count(), 0);
    assert.equal(await page.getByLabel('Search catalog').count(), 0);
    assert.equal(await page.getByLabel('Issue date', {exact: true}).inputValue(), day);
    assert.equal(await page.getByLabel('Valid until', {exact: true}).count(), 1);
    assert.equal(await page.getByLabel('Due date', {exact: true}).count(), 0);
    assert.equal(await page.evaluate(() => window.directoryReads.some(r => r.name === 'properties')), false);
    await page.evaluate(() => window.releaseDirectories());
    await option('Cliente de prueba').waitFor();
    assert.equal(await combo('Customer').inputValue(), 'Cliente');
    await combo('Customer').press('ArrowDown');
    await combo('Customer').press('Enter');
    await page.getByLabel('Property', { exact: true }).selectOption('site');
    assert.equal(await page.evaluate(() => window.directoryReads.find(r => r.name === 'properties')?.options?.whereEqual?.value), 'demo-client');
    await button('+ New property').click();
    const propertyDialog = page.getByRole('dialog', { name: 'New property' });
    await propertyDialog.getByLabel(/Calle \/ barrio/).waitFor();
    await propertyDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    assert.equal(await combo('Property').inputValue(), 'site');
    await chooseItem(1, 'split');
    assert.equal(await page.getByLabel('Income account', { exact: true }).count(), 0);
    assert.equal(await button('Use this account for future sales of this item').count(), 0);
    await button('Add Line').click();
    await chooseItem(2, 'service');
    assert.ok((await combo('Item 1').inputValue()).includes('Split de prueba'));
    assert.equal(await page.getByLabel('Income account', { exact: true }).count(), 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await checkPreview('Estimate', 'Afl 1,250.00');
    await button('Review estimate').click();
    await button('Issue Estimate').waitFor();
    await button('Issue Estimate').dispatchEvent('click', { detail: 2 });
    assert.equal(await button('Issue Estimate').count(), 1, 'Repeated review click must not issue');
    await page.getByLabel('Quantity', { exact: true }).first().press('Enter');
    assert.equal(await button('Issue Estimate').count(), 1, 'Enter must not issue a reviewed estimate');
    assert.equal(await button('Save draft').count(), 0);
    assert.equal([...db.store.keys()].filter(key => key.includes('/documents/')).length, 0);
    await button('Close').click();
    await oldDraft('estimate', [{ catalogItemId: 'split' }, { catalogItemId: 'service' }]);
    await button('New Estimate').click();
    await button('Resume draft').click();
    assert.equal(await page.getByLabel('Property', { exact: true }).inputValue(), 'site');
    assert.ok((await combo('Item 1').inputValue()).includes('Split de prueba'));
    assert.ok((await combo('Item 2').inputValue()).includes('Instalación de prueba'));
    assert.equal(await button('Issue Estimate').count(), 0);
    await button('Save').click();
    await button('Edit Estimate').waitFor();
    const firstEstimate = await readCurrentDocument();
    await page.getByText(firstEstimate.number + ' · Estimate saved.', { exact: true }).waitFor();
    assert.equal(documentCount(), 1);
    assert.equal(firstEstimate.status, 'issued');
    assert.equal(firstEstimate.totalCents, 125000);
    const estimateDetail = await checkDocumentDetail('Estimate', firstEstimate.number, 'Issued');
    await estimateDetail.getByText('Total Afl 1,250.00', { exact: true }).waitFor();
    await estimateDetail.getByText(/Income account · 4211/).waitFor();
    assert.equal(await estimateDetail.getByText('Valid until', { exact: true }).count(), 0);
    await downloadPdf('Estimate', 'Afl 1,250.00', firstEstimate.number);
    await button('Edit Estimate').click();
    await page.getByLabel('Valid until', { exact: true }).fill(day);
    await page.getByText('Terms & notes', { exact: true }).click();
    await page.getByLabel('Terms', { exact: true }).fill('Instalación en planta baja');
    await button('Save').click();
    await button('Record Approval').waitFor();
    const savedEstimate = await readCurrentDocument();
    assert.equal(savedEstimate.number, firstEstimate.number);
    assert.equal(savedEstimate.version, firstEstimate.version + 1);
    assert.equal(savedEstimate.terms, 'Instalación en planta baja');
    await estimateDetail.getByText('Valid until', { exact: true }).waitFor();
    assert.equal(await estimateDetail.getByText(savedEstimate.terms, { exact: true }).count(), 1);
    assert.equal(documentCount(), 1);
    await button('Record Approval').click();
    await page.getByLabel('Customer approval reference').fill('FIRMA-001');
    await button('Confirm Approval').click();
    await button('Convert to Invoice').click();
    await button('Issue Invoice').click();
    await page.waitForURL('**/invoices/?id=*');
    const invoiceNo = new URL(page.url()).searchParams.get('id');
    assert.deepEqual(db.read('commercialWorkspaces/DEMAC/documents/' + invoiceNo).lines.map(l=>l.account.code), ['4211','4160']);
    db.write('users/demo-office', { role: 'office', active: true });
    await page.goto(origin + '/payments/?role=office_operator&appointmentId=visit');
    await button(invoiceNo).waitFor();
    assert.equal(await page.getByText('Payment Matching & Allocation').count(), 0);
    assert.equal(await button('New Invoice').count(), 0);
    assert.equal(await button('Issue Invoice').count(), 0);
    await page.getByLabel('Invoice number').fill(invoiceNo.toLowerCase());
    await button('Find by Number').click();
    await button('Record Payment').click();
    await page.getByLabel('Amount in Afl').fill('500');
    await page.getByLabel('Payment method', { exact: true }).selectOption('transfer');
    await page.getByLabel('Reference', { exact: true }).fill('BANCO-001');
    await button('Confirm Payment').click();
    await button('Recover Result').waitFor();
    assert.ok(await button('Estimates').isDisabled());
    await page.reload();
    await button('Recover Result').click();
    await page.getByText('Balance Afl 750.00', { exact: true }).waitFor();
    await page.getByText('Partially paid', { exact: true }).first().waitFor();
    assert.equal(await page.getByRole('columnheader',{ name:'Income account' }).count(),0);
    assert.equal(await page.getByText(/Income account · /).count(), 0);
    assert.equal([...db.store.keys()].filter((k) => k.startsWith('payments/')).length, 1);
    assert.equal(await button('New Credit Note').count(), 0);
    assert.equal(await button('Record Refund').count(), 0);
    db.write('users/demo-office', { role: 'admin', active: true });
    await page.goto(origin + '/invoices/?id=' + encodeURIComponent(invoiceNo));
    await checkDocumentDetail('Invoice', invoiceNo, 'Partially paid');
    await page.getByText(/Income account · 4211/).waitFor();
    await button('Payment History').click();
    await page.getByText(/Recorded by Name unavailable/).waitFor();
    assert.doesNotMatch(await page.locator('body').innerText(), /demo-office/);
    await button('Hide History').click();
    await page.getByText('Reserved · WH-MAIN', { exact: true }).waitFor();
    assert.equal(await button('Reserve Stock').count(), 0);
    assert.equal(db.read('commercialProductStock/split').balances['WH-MAIN'].reserved, 1);
    assert.equal(db.read('commercialProductStock/split').balances['WH-MAIN'].onHand, 2);
    await button('Deliver Items').click();
    await page.getByLabel('Received by').fill('Test Receptor');
    await button('Confirm Delivery').click();
    await page.getByText(/Delivered · WH-MAIN · Test Receptor/).waitFor();
    assert.equal(db.read('commercialProductStock/split').balances['WH-MAIN'].onHand, 1);
    const popupWait = page.waitForEvent('popup');
    await printDocument();
    const popup = await popupWait;
    await popup.getByText('DEMAC Professional Cooling Solutions V.B.A.', { exact: true }).waitFor();
    const printed = await popup.locator('body').innerText();
    assert.match(printed, /Split de prueba/);
    assert.match(printed, /750\.00/);
    assert.doesNotMatch(printed, /4211|4160|labor-installation|residential-split/);
    assert.ok((await popup.pdf()).length > 5000);
    await popup.close();
    // A note can reduce the receivable to zero and create a debt to the customer.
    // Recovery after a lost response records the actual refund just once.
    await button('New Credit Note').click();
    await page.getByLabel('Credit Split de prueba in Afl').fill('800');
    await page.getByLabel('Inventory return ID (optional)').fill('IM-invalid');
    await page.getByLabel('Receipt reference').fill('CN-INTERNA-1');
    await page.getByLabel('Reason for adjustment').fill('MOTIVO-INTERNO');
    await page.getByText(/Refund due Afl 50\.00/).waitFor();
    await button('Issue Credit Note').click();
    await page.getByText(/Revisa la devolución física/).first().waitFor();
    await page.getByLabel('Inventory return ID (optional)').fill('');
    await button('Issue Credit Note').click();
    await button('Record Refund').click();
    await page.getByLabel('Refund in Afl').fill('30');
    await page.getByLabel('Receipt reference').fill('PAGO-INTERNO-1');
    await page.getByLabel('Reason for adjustment').fill('MOTIVO-INTERNO');
    assert.equal(await button('Confirm Refund').isDisabled(), true);
    await page.getByLabel(/I confirm that the customer has received/).check();
    await button('Confirm Refund').click();
    await button('Recover Result').waitFor();
    await page.reload();
    await button('Recover Result').click();
    await page.locator('strong').filter({ hasText: 'Refund due Afl 20.00' }).waitFor();
    assert.equal(await button('Record Payment').count(), 0);
    assert.equal([...db.store.keys()].filter(k => k.includes('/adjustments/')).length, 2);
    assert.equal(db.read('commercialProductStock/split').balances['WH-MAIN'].onHand, 1);
    for (const [index, expected] of [[0, 'Total credited Afl 800.00'], [1, 'Total refunded Afl 30.00'], [2, 'Refund due Afl 20.00']]) {
      const noteWait = page.waitForEvent('popup');
      if (index === 2) await printDocument();
      else await button('Print Receipt').nth(index).click();
      const note = await noteWait;
      await note.getByText(expected, { exact: true }).waitFor();
      assert.doesNotMatch(await note.locator('body').innerText(), /MOTIVO-INTERNO|PAGO-INTERNO|CN-INTERNA|residential-split|demo-office/);
      assert.ok((await note.pdf()).length > 5000);
      await note.close();
    }
    // Booking captures a price and a receipt independently from the current catalog.
    db.write('appointments/visit', {
      customerId: 'demo-client',
      propertyId: 'site',
      status: 'confirmed',
      workOrderIds: [],
      jobCharges: {
        version: 3,
        schemaVersion: 1,
        paymentCount: 1,
        receivedCents: 5000,
        final: {
          currency: 'AWG',
          totalCents: 12500,
          lines: [
            {
              id: 'visit-line',
              serviceId: 'service',
              quantityMillis: 1000,
              unitCents: 12500,
              totalCents: 12500,
              label: 'Instalación acordada',
            },
          ],
        },
      },
    });
    db.write('payments/deposit', {
      appointmentId: 'visit',
      customerId: 'demo-client',
      propertyId: 'site',
      method: 'cash',
      status: 'recorded',
      source: 'appointment-operational',
      verificationStatus: 'office_recorded',
      currency: 'AWG',
      amount: { amount: 50, currency: 'AWG' },
      amountCents: 5000,
      receivedAt: day + 'T12:00:00Z',
      receivedDate: day,
    });
    await page.goto(origin + '/invoices/?appointmentId=visit');
    await page.getByRole('heading', { name: 'Invoice Appointment', exact: true, level: 1 }).waitFor();
    assert.equal(await page.getByLabel('Income account', { exact: true }).count(), 0);
    assert.equal(await button('Save').count(), 0);
    await checkPreview('Invoice', 'Afl 125.00');
    await button('Refresh appointment').click();
    await button('Issue Invoice').click();
    await page.getByText('Balance Afl 75.00', { exact: true }).waitFor();
    assert.equal(await button('Edit Invoice').count(), 0, 'Appointment invoices use the appointment workflow');
    assert.deepEqual(await page.evaluate(() => window.directoryReads), []);
    assert.equal(await button('New Credit Note').count(), 0);
    assert.equal(await button('Record Payment').count(), 0);
    assert.equal([...db.store.keys()].filter((k) => k.startsWith('payments/')).length, 2);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await page.evaluate(() => (document.documentElement.dataset.theme = 'dark'));
    assert.equal(
      await page
        .locator('section')
        .first()
        .evaluate((el) => getComputedStyle(el).backgroundColor),
      'rgb(16, 28, 45)',
    );
    const appointmentInvoice = await documentHeading.innerText();
    await page.goto(origin + '/payments/');
    await button(appointmentInvoice).click();
    await page.getByText('Balance Afl 75.00', { exact: true }).waitFor();
    await page.getByText(/Record additional payments from the appointment/).waitFor();
    assert.equal(await button('Record Payment').count(), 0);
    assert.equal(await page.getByLabel('Invoice number').inputValue(), appointmentInvoice);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    // A single discount applies to the whole line. An advance survives both a
    // failed HTTP response and conversion, without creating a new payment.
    const policy = {
      catalogItemId: 'split', presetId: '', version: 1, approvedAt: day + 'T04:00:00Z',
      approvedBy: 'demo-office', reason: 'COSTE-PRIVADO', marketingBps: 500,
      profitBps: 2000, operationsBps: 800, unitEquipmentCostCents: 60000,
      unitMaterialsCostCents: 0, unitConsumablesCostCents: 0,
    };
    db.write('commercialWorkspaces/DEMAC/allocationPolicies/item-split', policy);
    const discount = page.getByLabel('Line discount (Afl)', { exact: true });
    const percent = page.getByLabel('Line discount (%)', { exact: true });
    const fillDiscount = async (value) => {
      await chooseClient();
      await chooseItem(1, 'split');
      assert.equal(await page.getByLabel('Income account', { exact: true }).count(), 0);
      await discount.fill(value);
    };
    await page.goto(origin + '/estimates/');
    await button('New Estimate').click();
    await fillDiscount('99.99');
    assert.equal(await button('Resume draft').count(), 0, 'Issuing the estimate clears the draft');
    await page.getByLabel('Quantity', { exact: true }).fill('2');
    await button('Review estimate').click();
    await button('Issue Estimate').click();
    await button('Edit Estimate').click();
    assert.equal(await discount.inputValue(), '99.99');
    await discount.fill('100.25');
    await button('Review estimate').click();
    await button('Save Revision').click();
    await button('Record Approval').waitFor();
    assert.equal(await button('Record Deposit').count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    const estimateId = await documentHeading.innerText();
    db.write('users/demo-office', { role: 'office', active: true });
    await page.goto(origin + '/estimates/?id=' + encodeURIComponent(estimateId));
    await button('Record Approval').waitFor();
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
    const reopened = await checkDocumentDetail('Estimate', estimateId, 'Issued');
    assert.equal(await reopened.getByText(/Income account/).count(), 0);
    assert.equal(await button('Edit Estimate').isDisabled(), true);
    await button('Record Approval').click();
    await page.getByLabel('Customer approval reference').fill('FIRMA-002');
    await button('Confirm Approval').click();
    await button('Record Deposit').waitFor();
    await checkDocumentDetail('Estimate', estimateId, 'Approved');
    await page.getByRole('group', { name: 'Estimate actions' }).getByRole('button', { name: 'Record Deposit' }).waitFor();
    await page.goto(origin + '/payments/?role=office_operator');
    await page.getByLabel('Invoice number').fill(estimateId);
    await button('Find by Number').click();
    await page.getByText('Check the document number and type.').waitFor();
    assert.equal(await button('Record Deposit').count(), 0);
    await button('Estimates').click();
    await button(estimateId).click();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await button('Record Deposit').click();
    const payAmount = page.getByLabel('Amount in Afl');
    assert.equal(await payAmount.getAttribute('max'), '1899.75');
    await payAmount.fill('1900');
    assert.equal(await payAmount.evaluate((el) => el.validity.rangeOverflow), true);
    await payAmount.fill('1250.75');
    await page.getByText('Balance after payment Afl 649.00').waitFor();
    await page.getByLabel('Payment method', { exact: true }).selectOption('pos');
    await page.getByLabel('Reference', { exact: true }).fill('SWIPE-TEST');
    await button('Confirm Deposit').click();
    await button('Recover Result').waitFor();
    await page.reload();
    await button('Recover Result').click();
    await page.getByText('Balance Afl 649.00', { exact: true }).waitFor();
    const payments = () => [...db.store.keys()].filter((k) => k.startsWith('payments/'));
    assert.equal(payments().length, 3);
    const payNo = 'DEMAC-PAY-' + day.slice(0, 4) + '-000002';
    const verifyPrinted = async (advance) => {
      const wait = page.waitForEvent('popup');
      await printDocument();
      const view = await wait;
      await view.getByText(/SWIPE-TEST/).waitFor();
      const text = await view.locator('body').innerText();
      assert.match(text, /Discount/);
      assert.match(text, /100\.25/);
      assert.match(text, /649\.00/);
      assert.match(text, /Deposit/);
      assert.equal(text.split(payNo).length - 1, 1);
      assert.doesNotMatch(text, /COSTE-PRIVADO|600,00|600\.00|profit|replacement|replenishment|marketing|ganancia|reposici[oó]n|residential-split/i);
      if (advance) assert.doesNotMatch(text, /Invoice DEMAC/);
      assert.ok((await view.pdf()).length > 5000);
      await view.close();
    };
    await verifyPrinted(true);
    await button('Convert to Invoice').click();
    await page.getByText(/without recording a new payment/).waitFor();
    await button('Issue Invoice').click();
    await page.waitForURL('**/invoices/?id=*');
    await page.getByText('Balance Afl 649.00', { exact: true }).waitFor();
    assert.equal(payments().length, 3);
    await verifyPrinted(false);
    assert.equal(await button('New Credit Note').count(), 0);
    await button('Record Payment').click();
    await payAmount.fill('649');
    await button('Confirm Payment').click();
    await page.getByText('Balance Afl 0.00', { exact: true }).waitFor();
    assert.equal(await button('Record Payment').count(), 0);
    await checkDocumentDetail('Invoice', new URL(page.url()).searchParams.get('id'), 'Paid');
    assert.equal(payments().length, 4);
    await page.goto(origin + '/estimates/?id=' + encodeURIComponent(estimateId));
    await page.getByText('See the linked invoice for the current balance.').waitFor();
    await checkDocumentDetail('Estimate', estimateId, 'Invoiced');
    assert.equal(await button('Convert to Invoice').count(), 0);
    assert.equal(await button('Record Deposit').count(), 0);
    await page.goto(origin + '/invoices/');
    await button('New Invoice').click();
    await page.getByLabel('Item 1', { exact: true }).waitFor();
    assert.equal(await discount.count(), 0);
    assert.equal(await percent.count(), 0);
    assert.equal(await button('%').count(), 0);
    db.write('users/demo-office', { role: 'admin', active: true });
    await page.reload();
    await button('New Invoice').click();
    await fillDiscount('10.50');
    await button('Review invoice').click();
    await button('Issue Invoice').click();
    await page.getByText('Balance Afl 989.50', { exact: true }).waitFor();
    await page.getByText('Reserved · WH-MAIN', {exact:true}).waitFor();
    await button('Release Reservation').click();
    await page.getByLabel('Reason for release').fill('Customer cancelled before delivery');
    await button('Confirm Release').click();
    await page.getByText(/Reservation released/).waitFor();
    assert.equal(await button('Reserve available items · WH-MAIN').count(),0);

    await button('New Credit Note').click();
    await button('Credit the full remaining amount').click();
    await page.getByLabel('Receipt reference').fill('CN-INTERNA-2');
    await page.getByLabel('Reason for adjustment').fill('Cancelación de prueba');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await button('Issue Credit Note').click();
    await page.getByText('Line fully credited', { exact: true }).waitFor();
    await page.getByText('Fully credited',{exact:true}).first().waitFor();
    assert.equal(await button('Reserve Stock').count(), 0);
    assert.equal(await button('Record Refund').count(), 0);
    // A technician reports 10 metres and one bracket at this customer's property.
    // Price per metre and chargeable quantity stay separate from the size of the roll.
    await page.goto(origin + '/invoices/');
    await button('New Invoice').click();
    await chooseClient();
    await page.getByLabel('Property', { exact: true }).selectOption('site');
    await chooseItem(1, 'wire');
    assert.equal(await page.getByLabel('Income account', { exact: true }).count(), 0);
    const metres = page.getByLabel('Meters used');
    await metres.fill('10.125');
    assert.equal(await metres.evaluate((el) => el.validity.valid), true);
    await metres.fill('10');
    await button('Add Line').click();
    await chooseItem(2, 'mount', 'DEMO-BRACKET-67');
    assert.equal(await page.getByLabel('Income account', { exact: true }).count(), 0);
    const pieces = page.getByLabel('Quantity (unit)');
    await pieces.fill('0.5');
    assert.equal(await pieces.evaluate((el) => el.validity.stepMismatch), true);
    await pieces.fill('1');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await checkPreview('Invoice', 'Afl 120.00');
    await button('Review invoice').click();
    await page.getByText('Cable de señal · 10 m × Afl 10.00 / m = Afl 100.00', { exact: true }).waitFor();
    await button('Issue Invoice').click();
    await page.getByText('Balance Afl 120.00', { exact: true }).waitFor();
    const issuedId = await documentHeading.innerText();
    const issuedDocument = db.read('commercialWorkspaces/DEMAC/documents/' + issuedId);
    assert.equal(issuedDocument.terms, 'Due on delivery');
    assert.equal(issuedDocument.dueDate, '');
    await button('Reserve Stock').first().click();
    const location = page.getByLabel('Location with 10 m available');
    await location.selectOption('VAN-1');
    const picker = page.getByLabel('Roll used');
    assert.equal(await button('Confirm Reservation').isDisabled(), true);
    assert.equal(await picker.locator('option[value="roll/R-bb47de255b45b33d7d9e-3"]').evaluate((el) => el.disabled), true);
    await picker.selectOption('roll/R-100');
    await page.getByText('Delivering 10 m will leave 90 m on the 100 m roll.').waitFor();
    await location.selectOption('WH-MAIN');
    assert.equal(await picker.count(), 0);
    assert.equal(await button('Confirm Reservation').isEnabled(), true);
    await location.selectOption('VAN-1');
    assert.equal(await picker.inputValue(), '');
    assert.equal(await button('Confirm Reservation').isDisabled(), true);
    await picker.selectOption('roll/R-050');
    await page.getByText('Delivering 10 m will leave 40 m on the 50 m roll.').waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await button('Confirm Reservation').click();
    await page.getByText('Reserved · VAN-1 · Roll R-050', { exact: true }).waitFor();
    assert.equal(db.read('commercialProductStock/wire').balances['VAN-1'].onHand, 159);
    await button('Deliver Items').click();
    await page.getByLabel('Received by').fill('Receptor de prueba');
    await button('Confirm Delivery').click();
    await page.getByText('Remaining on roll after delivery · 40 m').waitFor();
    const wire = db.read('commercialProductStock/wire');
    assert.equal(wire.balances['VAN-1'].onHand, 149);
    assert.equal(wire.balances['VAN-1'].reserved, 0);
    assert.deepEqual(wire.rolls.map(r => r.remaining), [40, 100, 9]);
    await button('Reserve Stock').click();
    await page.getByLabel('Location with 1 unit available').selectOption('VAN-1');
    assert.equal(await picker.count(), 0);
    await button('Confirm Reservation').click();
    await button('Deliver Items').click();
    await page.getByLabel('Received by').fill('Receptor de prueba');
    await button('Confirm Delivery').click();
    await page.getByText('Delivered · VAN-1 · Receptor de prueba', { exact: true }).waitFor();
    assert.equal(db.read('commercialProductStock/mount').balances['VAN-1'].onHand, 1);
    const invoicePrint = page.waitForEvent('popup');
    await printDocument();
    const copy = await invoicePrint;
    await copy.getByText('Cable de señal', { exact: true }).waitFor();
    const lines = await copy.locator('tbody').innerText();
    assert.match(lines, /Cable de señal\s+10 m\s+Afl 10\.00 \/ m\s+Afl 100\.00/);
    assert.match(lines, /Bracket\s+1 unit\s+Afl 20\.00 \/ unit\s+Afl 20\.00/);
    assert.doesNotMatch(await copy.locator('body').innerText(), /R-050|R-100|VAN-1|40 m/);
    assert.ok((await copy.pdf()).length > 5000);
    await copy.close();
    // A quote can predict fractional lengths without reserving any roll.
    await page.goto(origin + '/estimates/');
    await button('New Estimate').click();
    await chooseClient();
    await chooseItem(1, 'wire');
    assert.equal(await page.getByLabel('Income account', { exact: true }).count(), 0);
    await page.getByLabel('Estimated meters').fill('1.25');
    await button('Review estimate').click();
    await page.getByText('Cable de señal · 1.25 m × Afl 10.00 / m = Afl 12.50', { exact: true }).waitFor();
    await button('Issue Estimate').click();
    await button('Record Approval').waitFor();
    assert.deepEqual(db.read('commercialProductStock/wire'), wire);

    // An office operator can sell the 12K service after Finance configures it.
    db.write('users/demo-office', { role: 'office', active: true });
    await page.goto(origin + '/invoices/?role=office_operator');
    await page.getByText('Paid', { exact: true }).first().waitFor();
    await button('New Invoice').click();
    await combo('Customer').fill('0000001');
    const matches = page.getByRole('option', {name:/Example Services.*Test Contact/});
    await matches.first().waitFor();
    assert.equal(await matches.count(), 1);
    await matches.click();
    const desc = page.getByLabel('Customer-facing description');
    await chooseItem(1, 'maintenance');
    const capacity = page.getByLabel('Capacity (BTU)', { exact: true });
    assert.equal(await capacity.count(), 0, 'A fixed-price service can have a service definition without requiring BTU');
    assert.equal(await desc.inputValue(),'Standard cleaning and inspection');
    await desc.fill('Previous item description');
    await chooseItem(1, 'split');
    assert.equal(await desc.inputValue(),'');
    await chooseItem(1, 'maintenance');
    assert.equal(await page.getByLabel('Income account', {exact:true}).count(),0);
    const terms = combo('Terms');
    assert.equal(await terms.locator('option:checked').innerText(), 'Due on delivery');
    assert.equal(await page.getByLabel('Due date',{exact:true}).count(),0);
    await terms.selectOption({label:'Net 30'});
    const due = page.getByLabel('Due date',{exact:true});
    const plusDays = (n) => new Date(Date.parse(day+'T00:00:00Z')+n*86400000).toISOString().slice(0,10);
    assert.equal(await due.inputValue(), plusDays(30));
    const issued = page.getByLabel('Issue date', {exact:true});
    await issued.fill(plusDays(-1));
    assert.equal(await due.inputValue(), plusDays(29));
    await issued.fill(day);
    await due.fill(plusDays(14));
    await terms.selectOption({label:'Net 15'});
    assert.equal(await due.inputValue(), plusDays(14));
    await due.fill('');
    assert.equal(await due.inputValue(), plusDays(15));
    await button('Review invoice').click();
    await page.getByText(/Ask Finance to set an active income account for “12K/).waitFor();
    assert.equal(await button('Issue Invoice').count(),0);
    db.write('commercialWorkspaces/DEMAC/itemAccounts/maintenance',
      {catalogItemId:'maintenance',accountId:'labor-split',version:1});
    await button('Review invoice').click();
    await button('Issue Invoice').click();
    await page.getByText('Balance Afl 125.00',{exact:true}).waitFor();
    const id = await documentHeading.innerText();
    const saved = db.read('commercialWorkspaces/DEMAC/documents/'+id);
    assert.equal(saved.lines[0].account.code,'4110');
    assert.equal(saved.customerName, 'Example Services');
    assert.equal(saved.dueDate,plusDays(15));
    assert.equal(await page.getByRole('columnheader',{name:'Income account'}).count(),0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    const pdf = page.waitForEvent('popup');
    await printDocument();
    const serviceCopy = await pdf;
    await serviceCopy.getByText('12K BTU Split Unit Standard Service · Standard cleaning and inspection', {exact:true}).waitFor();
    assert.doesNotMatch(await serviceCopy.locator('body').innerText(), /4110|labor-split|Income account|Test Contact/);
    await serviceCopy.close();

    // Separate historical fixture for Aruba-day aging. No stored status change.
    const older = createCommercialWorkspace({ db, getConfig: () => ({ enabled: true, startDate: plusDays(-60) }) });
    const olderData = { customerId:'company', date:plusDays(-35), terms:'Net 30',
      lines:[{catalogItemId:'maintenance',quantity:1}] };
    const { quote: oldQuote } = await older.execute('demo-office',{action:'quote_document', data:olderData});
    const { document: oldInvoice } = await older.execute('demo-office',{action:'create_invoice',
      requestId:'historical-invoice-qa',data:{...olderData,quoteToken:oldQuote.quoteToken}});
    await page.reload();
    await page.getByText('Overdue',{ exact:true }).first().waitFor();
    db.write('users/demo-cashier', { role: 'office', active: true, displayName: 'Alex Cashier' });
    await older.execute('demo-cashier',{action:'record_invoice_payment',requestId:'historical-payment-qa',
      data:{ invoiceId:oldInvoice.id, expectedVersion:1, amount:'5', method:'cash', receivedDate:day }});
    await page.reload();
    await page.getByText('Overdue · Partially paid',{ exact:true }).first().waitFor();
    assert.equal(db.read('commercialWorkspaces/DEMAC/documents/'+oldInvoice.id).status,'issued');
    db.write('users/demo-office', { role:'admin',active:true, name:'Sam Accountant' });
    // A single, explicit split payment survives response loss and a reload.
    // Finance can reverse an erroneous group only by reviewing both receipts.
    await page.setViewportSize({width:390,height:840});
    await page.goto(origin + '/payments/');
    await button('Pay Multiple Invoices').click();
    await page.getByLabel('Search by name or phone').fill('0000001');
    await page.getByLabel('Paying customer').selectOption('company');
    await page.getByLabel('Payment total (Afl)').fill('150.01');
    await page.getByLabel('Payment reference').fill('GROUP-QA-1');
    await page.getByLabel('Apply to ' + id).fill('125.01');
    await page.getByLabel('Apply to ' + oldInvoice.id).fill('25');
    assert.equal(await button('Record Customer Payment').isDisabled(), true);
    await page.getByLabel('Apply to ' + id).fill('125');
    await page.getByText('Unapplied Afl 0.01', {exact:true}).waitFor();
    assert.equal(await button('Record Customer Payment').isDisabled(), true);
    await page.getByLabel('Apply to ' + oldInvoice.id).fill('25.01');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await button('Record Customer Payment').click();
    await button('Recover Result').waitFor();
    await page.reload();
    await button('Recover Result').click();
    await page.getByText(/Payment recorded · Afl 150.01/).waitFor();
    const paidParts = () => Array.from(db.store.values()).filter(r => r.paymentGroupId && r.reference === 'GROUP-QA-1');
    assert.equal(paidParts().length, 2);
    assert.equal(db.read('commercialWorkspaces/DEMAC/documents/' + id).balanceCents,0);
    assert.equal(db.read('commercialWorkspaces/DEMAC/documents/' + oldInvoice.id).balanceCents,9499);
    await button(id).click();
    await button('Review Grouped Payment').click();
    await page.getByLabel('Reason for voiding').fill('Duplicate transfer');
    await button('Confirm Full Void').click();
    await page.getByText(/Payment voided · Afl 150.01/).waitFor();
    assert.ok(paidParts().every(r => r.status === 'voided'));
    assert.equal(db.read('commercialWorkspaces/DEMAC/documents/' + id).balanceCents,12500);
    assert.equal(db.read('commercialWorkspaces/DEMAC/documents/' + oldInvoice.id).balanceCents,12000);
    // Correct a single recorded receipt and review its original values.
    await page.goto(origin + '/invoices/?id=' + encodeURIComponent(oldInvoice.id));
    await button('Edit Payment').click();
    const review = page.getByRole('form', {name:'Review payment'});
    await review.getByLabel('Amount (Afl)').fill('10.50');
    await review.getByLabel('Reason for change').fill('Cash counted again');
    await button('Save Correction').click();
    await page.getByText(/Corrected/).first().waitFor();
    assert.equal(db.read('commercialWorkspaces/DEMAC/documents/' + oldInvoice.id).balanceCents,11450);
    const correctedPayment = page.getByText(/· Corrected/);
    assert.ok(await correctedPayment.evaluate(el => el.clientWidth >= el.parentElement.clientWidth / 2),
      'The action buttons must leave enough room to read the receipt on a phone');
    await correctedPayment.locator('..').getByRole('button',{name:'Payment History'}).click();
    await page.getByText(/Cash counted again/).first().waitFor();
    const visibleHistory = await page.locator('body').innerText();
    assert.match(visibleHistory, /Recorded by Alex Cashier/);
    assert.match(visibleHistory, /Sam Accountant/);
    assert.doesNotMatch(visibleHistory, /demo-cashier|demo-office|Recorded by Sam Accountant/);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await button('Void Payment').click();
    assert.equal(await button('Confirm Void').isDisabled(),true);
    await review.getByLabel('Reason for change').fill('Incorrect duplicate payment');
    await review.getByRole('checkbox').check();
    await button('Confirm Void').click();
    await page.getByText('Balance Afl 125.00', {exact:true}).first().waitFor();
    assert.equal(db.read('commercialWorkspaces/DEMAC/documents/' + oldInvoice.id).balanceCents,12500);
    const depositInput = {...olderData, date:day};
    const execute = (action,data) => api.execute('demo-office',{action,data,requestId:'deposit-review-' + action});
    const priced = await execute('quote_document',depositInput);
    const newEstimate = (await execute('create_estimate',{...depositInput,quoteToken:priced.quote.quoteToken})).document;
    await execute('approve_estimate',{estimateId:newEstimate.id,expectedVersion:1,approvalReference:'Receipt test'});
    await execute('record_estimate_payment',{estimateId:newEstimate.id,expectedVersion:2,receivedDate:day,amount:'50',method:'cash'});
    await page.goto(origin+'/estimates/?id='+newEstimate.id);
    await button('Record Deposit Refund').click();
    await review.getByLabel('Amount (Afl)').fill('25');
    await review.getByLabel('Reference').fill('RF-CASH-123');
    await review.getByLabel('Reason for change').fill('Customer requested partial refund');
    await review.getByRole('checkbox').check();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await button('Confirm Deposit Refund').click();
    await page.getByText(/Deposit refund · /).first().waitFor();
    assert.equal(db.read('commercialWorkspaces/DEMAC/documents/' + newEstimate.id).balanceCents,10000);
    assert.equal(await button('Edit Payment').count(),0);

    // Switching units keeps the typed number. Only the percentage scales with quantity.
    for (const catalogItemId of ['maintenance', 'standard24', 'matrix']) {
      db.write('commercialWorkspaces/DEMAC/allocationPolicies/item-' + catalogItemId,
        { ...policy, catalogItemId, unitEquipmentCostCents: 0 });
    }
    await page.goto(origin + '/invoices/');
    await button('New Invoice').click();
    await chooseClient();
    await combo('Property').selectOption('site');
    await chooseItem(1, 'maintenance');
    assert.equal(await button('Afl').getAttribute('aria-pressed'), 'true');
    await discount.fill('10');
    await checkPreview('Invoice', 'Afl 115.00');
    await button('Review invoice').click();
    await page.getByText('Total Afl 115.00', { exact: true }).waitFor();
    await button('%').click();
    assert.equal(await button('Issue Invoice').count(), 0, 'Changing discount units invalidates the previous quote');
    assert.equal(await button('%').getAttribute('aria-pressed'), 'true');
    assert.equal(await percent.inputValue(), '10');
    await checkPreview('Invoice', 'Afl 112.50');
    await percent.fill('100.01');
    assert.equal(await percent.evaluate(el => el.validity.rangeOverflow), true);
    await percent.fill('10');
    const quantity = page.getByLabel('Quantity', { exact: true });
    await quantity.fill('2');
    await checkPreview('Invoice', 'Afl 225.00');
    await button('Afl').click();
    assert.equal(await discount.inputValue(), '10');
    await checkPreview('Invoice', 'Afl 240.00');
    await button('%').click();
    await button('Close').click();
    await oldDraft('invoice', [{ catalogItemId: 'maintenance', quantity: '2', discount: '10', discountMode: 'percent' }]);
    await button('New Invoice').click();
    await button('Resume draft').click();
    assert.equal(await percent.inputValue(), '10');
    assert.equal(await quantity.inputValue(), '2');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await quantity.fill('1');
    await button('Review invoice').click();
    await page.getByText('Total Afl 112.50', { exact: true }).waitFor();
    await button('Issue Invoice').click();
    await page.getByText('Balance Afl 112.50', { exact: true }).waitFor();
    const discounted = await readCurrentDocument();
    assert.equal(discounted.lines[0].discountCents, 1250);
    assert.equal(discounted.totalCents, 11250);

    // A tier needs a capacity. A capacity-specific company code supplies it, and
    // the percentage must use the server's Afl 125 rate, never the stale Afl 999.
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(origin + '/estimates/');
    await button('New Estimate').click();
    await chooseClient();
    await chooseItem(1, 'tiered');
    await capacity.fill('18000');
    await button('Review estimate').click();
    await page.getByText('Total Afl 135.00', { exact: true }).waitFor();
    await chooseItem(1, 'matrix');
    assert.equal(await capacity.count(), 0);
    await button('%').click();
    await percent.fill('10');
    const beforeMatrix = documentCount();
    await button('Save').click();
    await page.getByText('Total Afl 112.50', { exact: true }).waitFor();
    await page.getByRole('alert').filter({ hasText: /confirmed prices/ }).waitFor();
    assert.equal(await button('Save').count(), 0);
    await button('Print or Download').click();
    assert.equal(await page.getByRole('dialog').count(), 0, 'Cannot bypass price confirmation by printing');
    await button('Clear action').click();
    assert.equal(documentCount(), beforeMatrix, 'A server-only rate needs explicit acceptance before issuance');
    await button('Issue Estimate').click();
    await button('Edit Estimate').waitFor();
    const matrixEstimate = await readCurrentDocument();
    assert.equal(matrixEstimate.lines[0].btu, 12000);
    assert.equal(matrixEstimate.lines[0].unitCents, 12500);
    assert.equal(matrixEstimate.lines[0].discountCents, 1250);
    assert.equal(matrixEstimate.lines[0].discountBps, 1000);
    assert.equal(matrixEstimate.totalCents, 11250);
    await button('Edit Estimate').click();
    assert.equal(await button('%').getAttribute('aria-pressed'), 'true');
    assert.equal(await percent.inputValue(), '10');
    await percent.fill('5');
    await button('Review estimate').click();
    await page.getByText('Total Afl 118.75', { exact: true }).waitFor();
    await button('Save Revision').click();
    await button('Record Approval').waitFor();
    const revised = await readCurrentDocument();
    assert.equal(revised.id, matrixEstimate.id);
    assert.equal(revised.lines[0].discountCents, 625);
    assert.equal(revised.lines[0].discountBps, 500);
    assert.equal(revised.totalCents, 11875);

    // Historical lines with cents alone stay monetary even if the amount could
    // also represent a round percentage. Preserve the underlying capacity too.
    const legacyData = { customerId: 'demo-client', date: day,
      lines: [{ catalogItemId: 'maintenance', quantity: 1, btu: 12000, discountCents: 1250 }] };
    const { quote: legacyQuote } = await api.execute('demo-office', { action: 'quote_document', data: legacyData });
    const { document: legacyEstimate } = await api.execute('demo-office', {
      action: 'create_estimate', requestId: 'legacy-capacity-qa', data: { ...legacyData, quoteToken: legacyQuote.quoteToken },
    });
    assert.equal(legacyEstimate.lines[0].btu, 12000);
    await page.goto(origin + '/estimates/?id=' + legacyEstimate.id);
    await button('Edit Estimate').click();
    assert.equal(await button('Afl').getAttribute('aria-pressed'), 'true');
    assert.equal(await discount.inputValue(), '12.50', 'A historical revision starts from the issued monetary discount');
    await discount.fill('10');
    assert.equal(await capacity.count(), 0);
    await button('Review estimate').click();
    await button('Save Revision').click();
    await button('Record Approval').waitFor();
    const updatedLegacy = await readCurrentDocument();
    assert.equal(updatedLegacy.id, legacyEstimate.id);
    assert.equal(updatedLegacy.lines[0].btu, 12000);
    assert.equal(updatedLegacy.lines[0].discountCents, 1000);
    assert.equal(updatedLegacy.totalCents, 11500);

    // Every editor shortcut must fail visibly when an account is missing.
    // No draft output may bypass the server's refusal to issue a document.
    const originalCount = documentCount();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(origin + '/invoices/');
    await button('New Invoice').click();
    await chooseClient();
    await combo('Property').selectOption('site');
    await chooseItem(1, 'maintenance');
    await quantity.fill('5');
    await button('%').click();
    await percent.fill('5');
    await button('Add Line').click();
    await chooseItem(2, 'deep');
    await quantity.nth(1).fill('2');
    await button('%').nth(1).click();
    await percent.nth(1).fill('10');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    assert.equal(await button('Convert to Invoice').count(), 0);
    for (const shortcut of ['Save', 'Print or Download', 'Share on WhatsApp']) {
      const [response] = await Promise.all([
        page.waitForResponse(r => r.url() === origin + '/api' && r.request().postDataJSON().action === 'quote_document'),
        button(shortcut).click(),
      ]);
      assert.equal(response.status(), 409);
      const alert = page.getByRole('alert').filter({ hasText: /Ask Finance to set an active income account for “36K/ });
      await alert.last().waitFor();
      await page.waitForFunction(() => [...document.querySelectorAll('[role=alert]')].some(el => {
        const box = el.getBoundingClientRect();
        return el.textContent.includes('36K') && el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      }));
      assert.equal(await page.getByRole('dialog').count(), 0);
      assert.equal(await button('Issue Invoice').count(), 0);
      assert.equal(await button('Send PDF').count(), 0);
      assert.equal(documentCount(), originalCount);
      assert.equal(uploads.length, 0);
    }
    db.write('commercialWorkspaces/DEMAC/itemAccounts/deep',
      { catalogItemId: 'deep', accountId: 'labor-split', version: 1 });
    db.write('commercialWorkspaces/DEMAC/allocationPolicies/item-deep',
      { ...policy, catalogItemId: 'deep', unitEquipmentCostCents: 0 });
    await page.getByLabel('Customer-facing description').first().fill('𝗣𝗿𝗲𝗺𝗶𝘂𝗺 𝗦𝗲𝗿𝘃𝗶𝗰𝗲\nČeský servis');
    // Hold the quote in flight to verify the operator gets immediate feedback
    // instead of seeing a brief pause and an unchanged editor.
    let finishQuote;
    const quoteGate = new Promise(resolve => { finishQuote = resolve; });
    const holdQuote = async route => {
      if (route.request().postDataJSON().action === 'quote_document') await quoteGate;
      await route.continue();
    };
    await page.route(origin + '/api', holdQuote);
    try {
      await button('Share on WhatsApp').evaluate(element => { element.click(); element.click(); });
      await page.getByRole('status').filter({ hasText: /preparing WhatsApp/i }).waitFor();
      assert.ok(await button('Share on WhatsApp').isDisabled());
      assert.equal(documentCount(), originalCount);
      assert.equal(uploads.length, 0);
    } finally {
      finishQuote();
      await page.unroute(origin + '/api', holdQuote);
    }
    await button('Send PDF').click({ trial: true });
    await page.getByRole('dialog', { name: 'Share on WhatsApp' }).getByText('+2975000000', { exact: true }).waitFor();
    assert.equal(documentCount(), originalCount + 1);
    assert.equal(uploads.length, 0, 'Issuing the invoice alone must not upload the file');
    assert.deepEqual(await page.evaluate(() => window.queuedMessages), []);
    const shared = await readCurrentDocument();
    assert.equal(shared.totalCents, 104375);
    await button('Send PDF').evaluate(element => { element.click(); element.click(); });
    await page.getByText(/Queued for WhatsApp/).waitFor();
    assert.equal(await page.getByText('Sent on WhatsApp', { exact: true }).count(), 0);
    assert.equal(uploads.length, 1);
    const [upload] = uploads;
    assert.equal(upload.method, 'POST');
    assert.equal(upload.contentType, 'application/pdf');
    assert.ok(upload.fileName.includes(shared.number));
    const messages = await page.evaluate(() => window.queuedMessages);
    assert.equal(messages.length, 1);
    const [outgoing] = messages;
    assert.equal(outgoing.type, 'document');
    assert.equal(outgoing.status, 'queued');
    assert.equal(outgoing.provider, 'wacli');
    assert.equal(outgoing.clientId, 'demo-client');
    assert.equal(outgoing.to, '2975000000');
    assert.equal(outgoing.media.url, 'https://example.invalid/fixture.pdf');
    assert.equal(outgoing.media.fileName, upload.fileName);
    await page.evaluate(() => Object.assign(window.queuedMessages[0], {
      status: 'sent', lastAcknowledgedSent: true, messageId: 'fixture-sent',
    }));
    await page.getByText('Sent on WhatsApp', { exact: true }).waitFor();
    assert.equal(await button('Send PDF').count(), 0);
    await button('Done').click();
    const issuedPdf = await downloadPdf('Invoice', 'Afl 1,043.75', shared.number);
    const outputText = issuedPdf.toString('ascii');
    assert.match(outputText, /Premium Service/);
    assert.match(outputText, /Aruba Bank/);
    assert.match(outputText, /Morgenster 88, Aruba/);
    assert.match(outputText, /ActualText <FEFF010c0065/i, 'Preserve the original text for fonts outside WinAnsi');
    assert.doesNotMatch(outputText, /\[U\+[0-9A-F]+\]/i);
    assert.deepEqual(upload.bytes, issuedPdf, 'Send the same customer copy available for download');
    assert.equal(documentCount(), originalCount + 1, 'Sharing does not reissue the invoice');

    // Guided conversion first issues the estimate, requires customer approval,
    // then asks the operator to confirm the new invoice with the agreed amount.
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(origin + '/estimates/');
    await button('New Estimate').click();
    await chooseClient();
    await chooseItem(1, 'maintenance');
    await button('%').click();
    await percent.fill('10');
    await button('Convert to Invoice').click();
    await button('Issue Estimate').waitFor();
    assert.equal(documentCount(), originalCount + 1);
    await button('Issue Estimate').click();
    await button('Confirm Approval').waitFor();
    const proposal = await readCurrentDocument();
    assert.equal(proposal.status, 'issued');
    assert.equal(documentCount(), originalCount + 2);
    assert.equal(await button('Issue Invoice').count(), 0);
    await button('Cancel').click();
    await button('Edit Estimate').click();
    await button('Cancel').click();
    await button('Convert to Invoice').waitFor();
    assert.equal(await button('Confirm Approval').count(), 0, 'Editing and cancelling must not restart conversion');
    await button('Convert to Invoice').click();
    await page.getByLabel('Customer approval reference').fill('FIRMA-GUIADA');
    await button('Confirm Approval').click();
    await button('Issue Invoice').waitFor();
    assert.equal((await readCurrentDocument()).status, 'approved');
    assert.equal(documentCount(), originalCount + 2);
    await button('Issue Invoice').click();
    await page.waitForURL('**/invoices/?id=*');
    await page.getByText('Balance Afl 112.50', { exact: true }).waitFor();
    const converted = await readCurrentDocument();
    assert.equal(await button('Edit Invoice').count(), 0, 'Converted invoices preserve the approved agreement');
    assert.equal(converted.sourceEstimateId, proposal.id);
    assert.equal(converted.approvalReference, 'FIRMA-GUIADA');
    assert.equal(converted.lines[0].discountCents, 1250);
    assert.equal(documentCount(), originalCount + 3);
    await page.goto(origin + '/estimates/?id=' + proposal.id);
    await page.getByRole('link', { name: 'View Linked Invoice' }).waitFor();
    assert.equal(await button('Convert to Invoice').count(), 0);
    assert.equal(uploads.length, 1, 'Conversion must not send a second message');

    // An existing estimate can also be shared without changing its approval.
    await page.goto(origin + '/estimates/?id=' + updatedLegacy.id);
    const estimatePdf = await downloadPdf('Estimate', 'Afl 115.00', updatedLegacy.number);
    await button('Share on WhatsApp').click();
    await button('Send PDF').click();
    await page.getByText('Queued for WhatsApp', { exact: true }).waitFor();
    await page.evaluate(() => { window.queuedMessages[0].status = 'failed'; });
    await page.getByText('WhatsApp send failed', { exact: true }).waitFor();
    assert.equal(await button('Send PDF').count(), 0);
    await button('Done').click();
    assert.equal(uploads.length, 2);
    assert.deepEqual(uploads[1].bytes, estimatePdf);
    assert.equal((await readCurrentDocument()).status, 'issued');
    await button('Convert to Invoice').click();
    await button('Confirm Approval').waitFor();
    assert.equal(await button('Issue Invoice').count(), 0);
    assert.equal(documentCount(), originalCount + 3);
    db.write('users/demo-office', { role: 'auditor', active: true });
    await page.goto(origin + '/estimates/?role=auditor&id=' + updatedLegacy.id);
    await button('Print or Download').waitFor();
    assert.equal(await button('Share on WhatsApp').count(), 0);
    assert.equal(await button('Convert to Invoice').count(), 0);
    assert.equal(uploads.length, 2);
    db.write('users/demo-office', { role: 'admin', active: true });
    // Save is a financial action. A double click, a lost response and a tab
    // reload must yield the original document and not reserve a second number.
    const beforeSave = documentCount();
    await page.goto(origin + '/invoices/');
    await button('New Invoice').click();
    await chooseClient();
    await combo('Property').selectOption('site');
    await chooseItem(1, 'maintenance');
    await terms.selectOption({ label: 'Net 15' });
    dropDocumentAction = 'create_invoice';
    await button('Save').evaluate(element => { element.click(); element.click(); });
    await button('Recover Result').waitFor();
    assert.equal(documentCount(), beforeSave + 1);
    assert.ok(await button('Save').isDisabled());
    await page.reload();
    await button('Recover Result').click();
    await button('Edit Invoice').waitFor();
    const recoverable = await readCurrentDocument();
    await page.getByText(recoverable.number + ' · Invoice saved.', { exact: true }).waitFor();
    assert.equal(recoverable.status, 'issued');
    assert.equal(recoverable.totalCents, 12500);
    assert.equal(documentCount(), beforeSave + 1);
    await button('Edit Invoice').click();
    assert.equal(await terms.inputValue(), 'Net 15');
    assert.equal(await due.inputValue(), plusDays(15));
    await terms.selectOption({ label: 'Net 30' });
    assert.equal(await due.inputValue(), plusDays(30), 'Changing terms recomputes automatic due dates on revisions');
    await terms.selectOption({ label: 'Net 15' });
    await quantity.fill('2');
    dropDocumentAction = 'update_invoice';
    await button('Save').click();
    await button('Recover Result').waitFor();
    await page.reload();
    await button('Recover Result').click();
    await page.getByText('Balance Afl 250.00', { exact: true }).waitFor();
    const savedRevision = await readCurrentDocument();
    assert.equal(savedRevision.number, recoverable.number);
    assert.equal(savedRevision.version, recoverable.version + 1);
    assert.equal(savedRevision.dueDate, plusDays(15));
    assert.equal(savedRevision.totalCents, 25000);
    assert.equal(documentCount(), beforeSave + 1);
    await downloadPdf('Invoice', 'Afl 250.00', savedRevision.number);

    // Print directly from the editor with the three discounts reported by
    // the operator. Check both the print window and the independent PDF.
    await button('New Invoice').click();
    await chooseClient();
    await combo('Property').selectOption('site');
    const items = [['maintenance', '5', '5'], ['standard24', '2', '5'], ['deep', '1', '10']];
    for (const [i, [item, count, rate]] of items.entries()) {
      if (i) await button('Add Line').click();
      await chooseItem(i + 1, item);
      await quantity.nth(i).fill(count);
      await button('%').nth(i).click();
      await percent.nth(i).fill(rate);
    }
    await checkPreview('Invoice', 'Afl 1,094.25');
    assert.equal(documentCount(), beforeSave + 1, 'Preview alone must not issue');
    const [printWindow] = await Promise.all([page.waitForEvent('popup'), printDocument()]);
    const printedInvoice = await readCurrentDocument();
    assert.equal(printedInvoice.status, 'issued');
    assert.equal(printedInvoice.totalCents, 109425);
    assert.deepEqual(printedInvoice.lines.map(line => line.discountCents), [3125, 1450, 2500]);
    assert.deepEqual(printedInvoice.lines.map(line => line.discountBps), [500, 500, 1000]);
    assert.ok((await printWindow.title()).includes(printedInvoice.number));
    const printBody = await printWindow.locator('body').innerText();
    assert.ok(printBody.includes(printedInvoice.number));
    assert.ok(printBody.includes('Afl 1,094.25'));
    assert.doesNotMatch(printBody, /DRAFT|Not issued/i);
    await printWindow.close();
    await downloadPdf('Invoice', 'Afl 1,094.25', printedInvoice.number);
    assert.equal(documentCount(), beforeSave + 2);
    await button('Edit Invoice').click();
    assert.equal(await button('%').nth(2).getAttribute('aria-pressed'), 'true');
    assert.equal(await percent.nth(2).inputValue(), '10');
    await quantity.nth(2).fill('2');
    await button('Save').click();
    await page.getByText('Balance Afl 1,319.25', { exact: true }).waitFor();
    const editedInvoice = await readCurrentDocument();
    assert.equal(editedInvoice.number, printedInvoice.number);
    assert.equal(editedInvoice.version, printedInvoice.version + 1);
    assert.equal(editedInvoice.lines[2].discountCents, 5000);
    assert.equal(editedInvoice.totalCents, 131925);
    assert.equal(documentCount(), beforeSave + 2);

    await page.goto(origin + '/estimates/');
    await button('New Estimate').click();
    await chooseClient();
    await chooseItem(1, 'maintenance');
    const directEstimate = await downloadPdf('Estimate', 'Afl 125.00');
    assert.equal(documentCount(), beforeSave + 3);
    assert.equal(uploads.length, 2, 'Save, print and download must not send a message');
    await button('Share on WhatsApp').click();
    await button('Send PDF').click();
    await page.getByText('Queued for WhatsApp', { exact: true }).waitFor();
    await page.evaluate(() => Object.assign(window.queuedMessages[0], {
      status: 'cancelled', cancellationReason: 'whatsapp-delivery-unconfirmed',
    }));
    await page.getByText('WhatsApp send unconfirmed', { exact: true }).waitFor();
    assert.equal(await button('Send PDF').count(), 0);
    assert.equal(await page.getByText('Sent on WhatsApp', { exact: true }).count(), 0);
    await page.evaluate(() => { window.queuedMessages[0].lateTransportAck = { sent: true }; });
    await button('Check status').click();
    await page.getByText('Sent on WhatsApp', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.queuedMessages.length), 1, 'Status checks never enqueue again');
    await button('Done').click();
    assert.equal(uploads.length, 3);
    assert.deepEqual(uploads[2].bytes, directEstimate);
    assert.equal(documentCount(), beforeSave + 3);

    // Activate both short series after issuing the legacy documents above.
    documentStarts = { INV: '693594', EST: '431207' };
    const beforeShort = documentCount();
    const lookupNumber = async (type, id) => {
      const field = page.getByLabel(type + ' number', { exact: true });
      await field.fill(' ' + id.toLowerCase() + ' ');
      await button('Find by Number').click();
      await page.getByRole('heading', { name: id, exact: true }).waitFor();
      assert.equal(await field.inputValue(), id);
    };
    await page.setViewportSize({ width: 390, height: 844 });
    for (const [type, legacy, number] of [['Invoice', invoiceNo, 'INV-2027'], ['Estimate', firstEstimate.number, 'EST-431207']]) {
      const url = origin + '/' + type.toLowerCase() + 's/';
      assert.match(legacy, /^DEMAC-/);
      await page.goto(url);
      await lookupNumber(type, legacy);
      await button('New ' + type).click();
      await chooseClient();
      await chooseItem(1, 'maintenance');
      await button('Save').click();
      await page.getByRole('heading', { name: number, exact: true }).waitFor();
      await checkDocumentDetail(type, number, type === 'Invoice' ? 'Unpaid' : 'Issued');
      await downloadPdf(type, 'Afl 125.00', number);
      const [paper] = await Promise.all([page.waitForEvent('popup'), printDocument()]);
      const mark = paper.locator('header img');
      assert.deepEqual(await mark.evaluate(async img => {
        await img.decode();
        return [img.naturalWidth, img.naturalHeight, img.src.startsWith('data:image/png;base64,')];
      }), [1006, 267, true]);
      const paperText = await paper.locator('body').innerText();
      assert.ok(paperText.includes(number));
      assert.equal(paperText.includes('Please include ' + number + ' as your payment reference.'), type === 'Invoice');
      await paper.close();
      await page.goto(url);
      await lookupNumber(type, number);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    }
    await button('Convert to Invoice').click();
    await page.getByLabel('Customer approval reference').fill('SHORT-QA');
    await button('Confirm Approval').click();
    await button('Issue Invoice').click();
    await page.waitForURL('**/invoices/?id=INV-2028');
    await page.getByRole('link', { name: 'View Original Estimate' }).click();
    await page.waitForURL('**/estimates/?id=EST-431207');
    await page.getByRole('link', { name: 'View Linked Invoice' }).click();
    await page.waitForURL('**/invoices/?id=INV-2028');
    await page.goto(origin + '/payments/');
    await lookupNumber('Invoice', 'INV-2027');
    await button('Record Payment').click();
    await page.getByLabel('Amount in Afl').fill('25');
    await page.getByLabel('Payment method', { exact: true }).selectOption('transfer');
    await page.getByLabel('Reference', { exact: true }).fill('INV-2027');
    await button('Confirm Payment').click();
    await page.getByText('Balance Afl 100.00', { exact: true }).waitFor();
    assert.equal(db.read('commercialWorkspaces/DEMAC/documents/INV-2027').balanceCents, 10000);
    await button('Estimates').click();
    await lookupNumber('Estimate', 'EST-431207');
    assert.equal(documentCount(), beforeShort + 3);
    // Decisions stay internal and are bound to the priced items from the existing editor.
    await page.goto(origin + '/estimates/');
    await button('New Estimate').click();
    await chooseClient();
    await button('Sell AC').click();
    await button('12K').click();
    await button('Accepted').click();
    await button('No installation').click();
    await button('Standard brackets').click();
    await combo('Heavy Duty upgrade decline reason').selectOption('budget');
    assert.ok(await button('Save').isDisabled());
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await button('Add selection').click();
    assert.equal((await page.getByLabel('Customer-facing description').count()), 3);
    await button('Edit group').click();
    assert.equal(await combo('Heavy Duty upgrade decline reason').inputValue(), 'budget');
    await button('Standard · back-to-back').click();
    await button('Flat roof').click();
    await button('Anti-vibration rubber supports').click();
    const roofPieces = page.getByRole('spinbutton', { name:'Support pieces per unit' });
    await roofPieces.fill('3');
    await button('Add Removal quantity').click();
    assert.equal(await combo('Removal catalog item').inputValue(), 'roofRemoval');
    await button('Apply changes').click();
    await button('Edit group').click();
    await button('Third Floor').click();
    assert.equal(await combo('Removal catalog item').inputValue(), 'thirdRemoval');
    await button('Flat roof').click();
    await button('Subtract Removal quantity').click();
    await button('Anti-vibration rubber supports').click();
    assert.equal(await roofPieces.inputValue(), '3');
    await roofPieces.fill('1');
    await button('Apply changes').click();
    assert.equal(await page.getByLabel('Customer-facing description').count(), 4);
    await button('Save').click();
    await button('Record Approval').waitFor();
    const guided = await readCurrentDocument();
    assert.equal(guided.totalCents, 130400);
    assert.equal(guided.lines[0].guided.upgrade, 'not_applicable');
    assert.equal(guided.lines[0].guided.coating, 'accepted');
    const guidedPdf = await downloadPdf('Estimate', 'Afl 1,304.00', guided.number);
    assert.doesNotMatch(guidedPdf.toString('latin1'), /not_applicable|Internal . Add-on|accepted|Over budget/i);
    await page.setViewportSize({ width: 1420, height: 940 });
    await page.goto(origin + '/invoices/');
    await button('New Invoice').click();
    await chooseClient();
    await chooseItem(1, 'optima');
    await button('Review coating, supports & installation').click();
    await combo('Anti Corrosive Coating decline reason').selectOption('already_covered');
    await button('No installation').click();
    await button('Standard brackets').click();
    await combo('Heavy Duty upgrade decline reason').selectOption('unwanted');
    await button('Apply changes').click();
    await button('Save').click();
    await button('Edit Invoice').waitFor();
    const direct = await readCurrentDocument();
    assert.equal(direct.totalCents, 73400);
    assert.equal(direct.lines[0].guided.coating, 'already_covered');
    assert.equal(direct.lines[0].guided.upgrade, 'unwanted');
    await button('Edit Invoice').click();
    await button('Edit group').click();
    await page.getByRole('button', { name: /Heavy Duty brackets/ }).click();
    await button('Apply changes').click();
    await button('Save').click();
    await button('Edit Invoice').waitFor();
    const guidedRevision = await readCurrentDocument();
    assert.equal(guidedRevision.id, direct.id);
    assert.equal(guidedRevision.totalCents, 87400);
    assert.equal(guidedRevision.lines[0].guided.upgrade, 'accepted');
    assert.equal(guidedRevision.lines[0].guided.coating, 'already_covered');
    assert.equal(await page.locator('summary[aria-label="Internal · Add-on history"]').count(), 0);
    await page.getByText('Internal · Add-on history', {exact:true}).waitFor();
    await button('Reserve available items · WH-MAIN').click();
    await page.getByText(/Warehouse availability checked/).waitFor();
    await page.getByText(/Last check · /).first().waitFor();
    await page.goto(origin + '/invoices/');
    await page.locator('summary[aria-label="Internal · Add-on history"]').click();
    const historyCount = async (name, label, value) => {
      const region = page.getByRole('region', { name, exact: true });
      const metric = region.getByText(label, { exact: true });
      await metric.waitFor();
      assert.equal(await metric.locator('..').locator('dd').innerText(), String(value));
    };
    await historyCount('Heavy Duty upgrade', 'Accepted', 1);
    await historyCount('Heavy Duty upgrade', 'Declined', 0);
    await historyCount('Anti-corrosive coating', 'Already has it', 1);

    // Exercise the illustrated services without issuing another document.
    const issuedBefore = documentCount();
    await button('New Invoice').click();
    await chooseClient();
    await page.getByLabel('Property', { exact: true }).selectOption('site');
    const quick = page.getByRole('group', { name: 'Quick items' });
    assert.equal(await quick.getByRole('button').count(), 7);
    await quick.locator('img').evaluateAll(async imgs => Promise.all(imgs.map(img => img.decode())));
    await button('Standard Service').click();
    const panel = page.getByRole('group', { name: 'Configure items' });
    const step = panel.locator('li[aria-current="step"]');
    assert.match(await step.innerText(), /Capacity/);
    assert.ok(await button('Add selection').isDisabled());
    await button('12K').click();
    assert.match(await step.innerText(), /Location/);
    assert.equal(await button('First Floor').count(), 0);
    for (const location of ['Ground Floor', 'Second Floor', 'Third Floor', 'Rooftop']) {
      assert.ok(await button(location).locator('svg').count());
    }
    await button('Ground Floor').click();
    assert.equal(await step.count(), 0);
    assert.equal(await combo('12K catalog item').inputValue(), '', 'Both IDs match the same ground level');
    assert.ok(await button('Add selection').isDisabled());
    await combo('12K catalog item').selectOption('maintenance');
    assert.equal(await combo('12K catalog item').inputValue(), 'maintenance');
    await panel.getByText('Selection total', { exact: true }).waitFor();
    await panel.locator('[aria-live="polite"]').getByText('Afl 125.00', { exact:true }).waitFor();
    for (const width of [1680, 1280, 768, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(dark => document.documentElement.dataset.theme = dark ? 'dark' : 'light', width < 1200);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      const summary = await panel.getByRole('heading', { name: 'Selection summary' }).boundingBox();
      const floor = await button('Ground Floor').boundingBox();
      if (width === 1680) assert.ok(summary.x > floor.x + floor.width);
      if (width === 390) assert.ok(summary.y > floor.y + floor.height);
    }
    await button('Add selection').click();
    await checkPreview('Invoice', 'Afl 125.00');
    assert.equal(documentCount(), issuedBefore);

    // Keep the first invoice line while a second selection spans services, locations and a sale.
    const count = name => panel.getByRole('spinbutton', { name, exact: true });
    const selected = name => count(name + ' quantity');
    const units = name => count(name + ' units');
    await button('Standard Service').click();
    await button('Multiple sizes').click();
    assert.equal(await units('12K First Floor').count(), 0);
    await units('12K Ground Floor').fill('2');
    await combo('12K catalog item').selectOption('ground12');
    for (const cell of ['18K Second Floor', '24K Rooftop', '36K Third Floor', '9K Ground Floor']) {
      await units(cell).fill('1');
    }
    assert.ok(await button('Add selection').isDisabled(), 'No catalog rate for 9K ground');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await button('Deep Cleaning').click();
    assert.equal(await button('First Floor').count(), 0);
    assert.equal(await selected('Standard Service 12K Ground Floor').inputValue(), '2');
    assert.ok(await button('Add selection').isDisabled(), 'Switching tabs must not bypass a missing rate');
    await button('Remove Standard Service 9K Ground Floor').click();
    await selected('Standard Service 12K Ground Floor').fill('3');
    await button('12K').click();
    await button('Ground Floor').click();
    await button('Second Floor').click();
    await button('Multiple sizes').click();
    assert.equal(await units('12K First Floor').count(), 0);
    assert.equal(await units('12K Ground Floor').inputValue(), '1');
    assert.equal(await units('12K Second Floor').inputValue(), '1');
    await units('36K Ground Floor').fill('1');
    const generic = panel.getByRole('group', { name: 'Deep Cleaning 36K Ground Floor', exact: true })
      .getByRole('combobox', { name: '36K catalog item', exact: true });
    assert.ok(await button('Add selection').isDisabled(), 'A generic tariff needs manual confirmation');
    await generic.selectOption('deep');
    await button('Hide selector').click();
    assert.ok(await button('Save').isDisabled());
    await button('Resume selection').click();
    assert.equal(await generic.inputValue(), 'deep');
    await button('Sell AC').click();
    assert.ok(await button('Add selection').isEnabled(), 'An empty tab must not create a charge');
    await button('12K').click();
    assert.ok(await button('Add selection').isDisabled(), 'An incomplete sale cannot be applied');
    await button('N/A').click();
    await button('No installation').click();
    await button('No new support').click();
    await button('Add another AC').click();
    await button('12K').click();
    await button('Standard · back-to-back').click();
    assert.equal(await button('First Floor').count(), 0);
    assert.equal(await button('Ground Floor').count(), 1);
    assert.equal(await button('Flat roof').count(), 1);
    await button('Rooftop').click();
    await button('No new support').click();
    assert.equal(await selected('Sell AC 12K #1').inputValue(), '1');
    await selected('Sell AC 12K Rooftop #2').fill('2');
    assert.equal(await units('Sell AC').inputValue(), '2');
    await button('Remove Sell AC 12K Rooftop #2').click();
    assert.equal(await selected('Sell AC 12K').inputValue(), '1');
    await page.setViewportSize({ width: 1420, height: 940 });
    await button('Standard Service').click();
    await button('Standard Service').click();
    assert.equal(await generic.inputValue(), 'deep');
    assert.equal(await units('12K Ground Floor').inputValue(), '3');
    await button('Subtract 12K Ground Floor units').click();
    assert.equal(await selected('Standard Service 12K Ground Floor').inputValue(), '2');
    assert.equal(await selected('Deep Cleaning 12K Ground Floor').inputValue(), '1');
    assert.equal(await selected('Deep Cleaning 12K Second Floor').inputValue(), '1');
    await panel.locator('[aria-live="polite"]').getByText('Afl 2,044.00', { exact: true }).waitFor();
    await button('Add selection').click();
    await checkPreview('Invoice', 'Afl 2,169.00');
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + '/api' && r.request().postDataJSON().action === 'quote_document'),
      button('Review invoice').click(),
    ]);
    assert.equal(response.status(), 200);
    const { data: { quote: reviewed } } = await response.json();
    await button('Issue Invoice').waitFor();
    assert.equal(reviewed.totalCents, 216900);
    assert.deepEqual(reviewed.lines.map(l => [l.catalogItemId, l.quantity]).sort(), [
      ['maintenance', 1], ['ground12', 2], ['second18', 1], ['roof24', 1], ['third36', 1],
      ['deepGround12', 1], ['deepSecond12', 1], ['deep', 1], ['optima', 1],
    ].sort());
    assert.match(reviewed.lines.find(l => l.catalogItemId === 'deep').description, /Ground Floor/);
    assert.equal(documentCount(), issuedBefore, 'A combined review must not issue an invoice');
    // Reconfigure a five-ton sale in the same editor without multiplying the equipment.
    await page.goto(origin + '/estimates/');
    await button('New Estimate').click();
    await chooseClient();
    await page.setViewportSize({ width:390, height:844 });
    await button('Installation').click();
    assert.equal(await button('9K').count(), 1);
    await button('Sell AC').click();
    assert.equal(await button('9K').count(), 0);
    await button('60K').click();
    await button('Extended').click();
    const kits = count('Kabelgoot quantity');
    const useBoxes = button('Use 2 boxes per AC');
    assert.equal(await kits.inputValue(), '');
    await units('Sell AC').fill('2');
    await useBoxes.click();
    assert.equal(await kits.inputValue(), '4');
    await panel.getByText('Afl 300.00', { exact:true }).waitFor();
    await kits.fill('1');
    await units('Sell AC').fill('1');
    assert.equal(await kits.inputValue(), '1');
    assert.equal(await useBoxes.count(), 0);
    await button('Subtract Kabelgoot quantity').click();
    await button('N/A').click();
    await button('No installation').click();
    assert.equal(await useBoxes.count(), 0);
    await button('Anti-vibration rubber supports').click();
    const pieceCount = count('Support pieces per unit');
    assert.equal(await pieceCount.inputValue(), '4');
    await panel.getByText('Afl 360.00', { exact:true }).waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await units('Sell AC').fill('2');
    await panel.getByText('Afl 720.00', { exact:true }).waitFor();
    await button('PVC risers').click();
    assert.equal(await pieceCount.inputValue(), '1');
    await pieceCount.fill('3');
    await panel.getByText('Afl 108.00', { exact:true }).waitFor();
    await button('Add selection').click();
    await button('Edit group').click();
    assert.equal(await pieceCount.inputValue(), '3');
    await button('Standard brackets').click();
    assert.equal(await pieceCount.count(), 0);
    await button('Anti-vibration rubber supports').click();
    assert.equal(await pieceCount.inputValue(), '4');
    await button('Apply changes').click();
    await button('Save').click();
    await button('Record Approval').waitFor();
    assert.deepEqual((await readCurrentDocument()).lines.map(l => [l.catalogItemId,l.quantity,l.totalCents]), [
      ['fiveTon', 2, 200000], ['rubber', 8, 72000],
    ]);
    console.log('PASS: Sale capacities, editable supports per unit, quantity scaling, changes and saved quantities.');
    console.log('PASS: Mixed floors, multiple sizes, shared selection, quantity edits, removal, catalog confirmation and combined quote.');
    console.log('PASS: Guided estimate, direct invoice, mobile, reconfiguration, upgrade and objection history, no decision data in the customer PDF.');
    assert.deepEqual(errors, []);
    console.log(
      'PASS: Official invoice and estimate letterhead, grouped actions, estimate validity and permissions, paid and partial balances, payment author and correction attribution.',
      'PASS: Legacy and short number lookup, short PDF names, conversion links and transfer by invoice number.',
      'PASS: Save + Edit, retry-safe issuance and revisions, numbered print and PDF, WhatsApp confirmation, queued/sent/failed/unconfirmed, duplicate and role guards, guided conversion.',
      'PASS: Chromium desktop/mobile, finance/banking/payments on and off, role checks, number lookup, CRM and SKU autocomplete, scoped properties, draft recovery, estimate edit+approve, Afl and percentage discounts and permissions, capacity and matrix pricing, advance and payment replay, PAY numbers and printed balances, full and partial credit, refund recovery, customer adjustment copies, stock reserve+deliver, appointment invoice, direct invoice, metered roll, whole bracket, catalog accounts, delivery and Net terms, current and past-due payments.',
    );
  } catch (error) {
    if (testPage) console.error((await testPage.locator('body').innerText()).slice(0, 3000));
    throw error;
  } finally {
    await browser?.close();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
run().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
