'use strict';

// Real React, HTTP client and workspace service. Only the CRM directory, session
// and storage adapter are synthetic. This script accepts no external database.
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
const customers = [{ id: 'demo-client', name: 'Cliente de prueba' }];
const properties = [{ id: 'site', clientId: 'demo-client', name: 'Sitio de prueba' }];
const catalog = [
  { id: 'service', name: 'Instalación de prueba', active: true, itemType: 'Servicio', basePrice: 250 },
  { id: 'split', name: 'Split de prueba', active: true, itemType: 'Producto', basePrice: 1000 },
  { id: 'wire', name: 'Cable de señal', active: true, itemType: 'Producto', inventoryUse: 'material', inventoryUnit: 'm', basePrice: 10 },
  { id: 'mount', name: 'Bracket', active: true, itemType: 'Producto', inventoryUse: 'material', inventoryUnit: 'unidad', basePrice: 20 },
];
const directory = { clients: customers, properties, services: catalog };
const db = new TransactionalFirestore({
  ...Object.fromEntries(
    Object.entries(directory).flatMap(([kind, rows]) => rows.map((row) => [kind + '/' + row.id, row])),
  ),
  'users/demo-office': { role: 'admin', active: true },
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
const api = createCommercialWorkspace({ db, getConfig: () => ({ enabled: true, startDate: day }) });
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
let dropPaymentResponse = true;
let dropAdvanceResponse = true;
let dropRefundResponse = true;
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
              "export const useAuth=()=>({principal:{userId:'demo-office',role:new URLSearchParams(location.search).get('role')||'super_admin'}});",
            session:
              "export const loadFirebaseWebSession=()=>({uid:'demo-office',idToken:'fake-office'});export const requireFirebaseWebSession=async()=>loadFirebaseWebSession();",
            'isolated-preview': "export const firebaseTransportUrl=()=>'/api';",
            'client-config': "export const firebaseClientConfig={projectId:'synthetic'};",
            'firestore-rest':
              'const records=' +
              JSON.stringify(directory) +
              ';export const listFirestoreCollection=async c=>records[c];export const getFirestoreDocument=async(c,id)=>records[c].find(v=>v.id===id);',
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
        const result = await api.execute('demo-office', envelope);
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
    if (['/app.js', '/app.css', '/legacy.js', '/legacy.css'].includes(req.url)) {
      res.setHeader('Content-Type', req.url.endsWith('js') ? 'application/javascript' : 'text/css');
      res.end(fs.readFileSync(path.join(dir, req.url.slice(1))));
      return;
    }
    const bundleName = req.url.includes('?legacy') ? 'legacy' : 'app';
    res.setHeader('Content-Type', 'text/html');
    res.end(
      `<html><head><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/${bundleName}.css"></head><body><div id="app"></div><script src="/${bundleName}.js"></script></body></html>`,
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
    testPage = page;
    page.setDefaultTimeout(9000);
    const errors = [];
    page.on('pageerror', (err) => { console.error(err); errors.push(err.message); });
    const button = (name) => page.getByRole('button', { name, exact: true });
    for (const [route, heading] of [['finance', 'Finance Center'], ['banking', 'Banking Monitor'], ['payments', 'Payments & Allocation']]) {
      await page.goto(origin + '/' + route + '/?legacy');
      await page.getByRole('heading', { name: heading, exact: true }).waitFor();
    }
    await page.getByText('Payment Matching & Allocation', { exact: true }).waitFor();
    await page.goto(origin + '/finance/?role=finance');
    await button('Generar reporte').waitFor();
    assert.equal(await page.getByRole('link', { name: 'Cobros y anticipos' }).getAttribute('href'), '/payments/');
    await page.goto(origin + '/banking/?role=finance');
    await page.getByLabel('Apertura del banco').fill('1234');
    await page.getByRole('link', { name: 'Conciliación bancaria' }).click();
    assert.equal(await page.getByLabel('Apertura del banco').inputValue(), '1234');
    for (const route of ['finance', 'banking']) {
      await page.goto(origin + '/' + route + '/?role=office_operator');
      await page.getByText('Necesitas acceso a reportes financieros.').waitFor();
    }
    await page.goto(origin + '/payments/?role=auditor');
    await page.getByText('Necesitas acceso a cobros y anticipos.').waitFor();
    await page.goto(origin + '/estimates/');
    await button('Nueva cotización').click();
    await page.getByLabel('Cliente', { exact: true }).selectOption('demo-client');
    await page.getByLabel('Propiedad', { exact: true }).selectOption('site');
    await page.getByLabel('Artículo 1', { exact: true }).selectOption('split');
    await page.getByLabel('Cuenta de ingresos', { exact: true }).first().selectOption('residential-split');
    await button('Usar esta cuenta en futuras ventas de este artículo').click();
    await page.getByText('Cuenta predeterminada guardada.', { exact: true }).waitFor();
    await button('Añadir línea').click();
    await page.getByLabel('Artículo 2', { exact: true }).selectOption('service');
    await page.getByLabel('Cuenta de ingresos', { exact: true }).nth(1).selectOption('labor-installation');
    await button('Revisar importes').click();
    await button('Emitir cotización').click();
    await button('Editar cotización').click();
    await page.getByLabel('Condiciones', { exact: true }).fill('Instalación en planta baja');
    await button('Revisar importes').click();
    await button('Guardar revisión').click();
    await button('Registrar aprobación').click();
    await page.getByLabel('Referencia de la aprobación del cliente').fill('FIRMA-001');
    await button('Confirmar aprobación').click();
    await button('Convertir en factura').click();
    await button('Emitir factura').click();
    await page.waitForURL('**/invoices/?id=*');
    const invoiceNo = new URL(page.url()).searchParams.get('id');
    db.write('users/demo-office', { role: 'office', active: true });
    await page.goto(origin + '/payments/?role=office_operator&appointmentId=visit');
    await button(invoiceNo).waitFor();
    assert.equal(await page.getByText('Payment Matching & Allocation').count(), 0);
    assert.equal(await button('Nueva factura').count(), 0);
    assert.equal(await button('Emitir factura').count(), 0);
    await page.getByLabel('Número de factura').fill(invoiceNo.toLowerCase());
    await button('Buscar por número').click();
    await button('Registrar pago').click();
    await page.getByLabel('Importe en Afl').fill('500');
    await page.getByLabel('Método', { exact: true }).selectOption('transfer');
    await page.getByLabel('Referencia', { exact: true }).fill('BANCO-001');
    await button('Confirmar pago').click();
    await button('Recuperar resultado').waitFor();
    assert.ok(await button('Cotizaciones').isDisabled());
    await page.reload();
    await button('Recuperar resultado').click();
    await page.getByText('Saldo Afl 750,00', { exact: true }).waitFor();
    assert.equal([...db.store.keys()].filter((k) => k.startsWith('payments/')).length, 1);
    assert.equal(await button('Nueva nota de crédito').count(), 0);
    assert.equal(await button('Registrar reembolso').count(), 0);
    db.write('users/demo-office', { role: 'admin', active: true });
    await page.goto(origin + '/invoices/?id=' + encodeURIComponent(invoiceNo));
    await button('Reservar stock').click();
    await page.getByLabel('Ubicación con 1 uds. disponibles').selectOption('WH-MAIN');
    await button('Confirmar reserva').click();
    await button('Entregar mercancía').click();
    await page.getByLabel('Recibido por').fill('Test Receptor');
    await button('Confirmar entrega').click();
    await page.getByText(/Entregado · WH-MAIN · Test Receptor/).waitFor();
    assert.equal(db.read('commercialProductStock/split').balances['WH-MAIN'].onHand, 1);
    const popupWait = page.waitForEvent('popup');
    await button('Imprimir / guardar PDF').click();
    const popup = await popupWait;
    await popup.getByText('DEMAC Professional Cooling Solutions V.B.A.', { exact: true }).waitFor();
    const printed = await popup.locator('body').innerText();
    assert.match(printed, /Split de prueba/);
    assert.match(printed, /750,00/);
    assert.doesNotMatch(printed, /4211|4160|labor-installation|residential-split/);
    assert.ok((await popup.pdf()).length > 5000);
    await popup.close();
    // A note can reduce the receivable to zero and create a debt to the customer.
    // Recovery after a lost response records the actual refund just once.
    await button('Nueva nota de crédito').click();
    await page.getByLabel('Acreditar Split de prueba en Afl').fill('800');
    await page.getByLabel('ID de devolución física (opcional)').fill('IM-invalid');
    await page.getByLabel('Referencia del comprobante').fill('CN-INTERNA-1');
    await page.getByLabel('Motivo del ajuste').fill('MOTIVO-INTERNO');
    await page.getByText(/Por devolver Afl 50,00/).waitFor();
    await button('Emitir nota de crédito').click();
    await page.getByText(/Revisa la devolución física/).first().waitFor();
    await page.getByLabel('ID de devolución física (opcional)').fill('');
    await button('Emitir nota de crédito').click();
    await button('Registrar reembolso').click();
    await page.getByLabel('Reembolso en Afl').fill('30');
    await page.getByLabel('Referencia del comprobante').fill('PAGO-INTERNO-1');
    await page.getByLabel('Motivo del ajuste').fill('MOTIVO-INTERNO');
    assert.equal(await button('Confirmar reembolso').isDisabled(), true);
    await page.getByLabel(/Confirmo que ya se devolvió/).check();
    await button('Confirmar reembolso').click();
    await button('Recuperar resultado').waitFor();
    await page.reload();
    await button('Recuperar resultado').click();
    await page.locator('strong').filter({ hasText: 'Por devolver Afl 20,00' }).waitFor();
    assert.equal(await button('Registrar pago').count(), 0);
    assert.equal([...db.store.keys()].filter(k => k.includes('/adjustments/')).length, 2);
    assert.equal(db.read('commercialProductStock/split').balances['WH-MAIN'].onHand, 1);
    for (const [index, expected] of [[0, 'Total acreditado Afl 800,00'], [1, 'Total reembolsado Afl 30,00'], [2, 'Por devolver Afl 20,00']]) {
      const noteWait = page.waitForEvent('popup');
      await (index === 2 ? button('Imprimir / guardar PDF') : button('Imprimir comprobante').nth(index)).click();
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
    await page.getByLabel('Cuenta de ingresos', { exact: true }).selectOption('labor-installation');
    await button('Emitir factura').click();
    await page.getByText('Saldo Afl 75,00', { exact: true }).waitFor();
    assert.equal(await button('Nueva nota de crédito').count(), 0);
    assert.equal(await button('Registrar pago').count(), 0);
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
    const appointmentInvoice = await page.locator('section h2').first().innerText();
    await page.goto(origin + '/payments/');
    await button(appointmentInvoice).click();
    await page.getByText('Saldo Afl 75,00', { exact: true }).waitFor();
    await page.getByText(/Registra los pagos adicionales desde la cita/).waitFor();
    assert.equal(await button('Registrar pago').count(), 0);
    assert.equal(await page.getByLabel('Número de factura').inputValue(), appointmentInvoice);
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
    const discount = page.getByLabel('Descuento de la línea (Afl)', { exact: true });
    const fillDiscount = async (value) => {
      await page.getByLabel('Cliente', { exact: true }).selectOption('demo-client');
      await page.getByLabel('Artículo 1', { exact: true }).selectOption('split');
      await page.getByLabel('Cuenta de ingresos', { exact: true }).first().selectOption('residential-split');
      await discount.fill(value);
    };
    await page.goto(origin + '/estimates/');
    await button('Nueva cotización').click();
    await fillDiscount('99.99');
    await page.getByLabel('Cantidad', { exact: true }).fill('2');
    await button('Revisar importes').click();
    await button('Emitir cotización').click();
    await button('Editar cotización').click();
    assert.equal(await discount.inputValue(), '99.99');
    await discount.fill('100.25');
    await button('Revisar importes').click();
    await button('Guardar revisión').click();
    await button('Registrar aprobación').waitFor();
    assert.equal(await button('Registrar anticipo').count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    const estimateId = await page.locator('section h2').first().innerText();
    db.write('users/demo-office', { role: 'office', active: true });
    await page.goto(origin + '/estimates/?id=' + encodeURIComponent(estimateId));
    await button('Registrar aprobación').waitFor();
    assert.equal(await button('Editar cotización').isDisabled(), true);
    await button('Registrar aprobación').click();
    await page.getByLabel('Referencia de la aprobación del cliente').fill('FIRMA-002');
    await button('Confirmar aprobación').click();
    await button('Registrar anticipo').waitFor();
    await page.goto(origin + '/payments/?role=office_operator');
    await page.getByLabel('Número de factura').fill(estimateId);
    await button('Buscar por número').click();
    await page.getByText('Verifica el número y el tipo de documento seleccionado.').waitFor();
    assert.equal(await button('Registrar anticipo').count(), 0);
    await button('Cotizaciones').click();
    await button(estimateId).click();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await button('Registrar anticipo').click();
    const payAmount = page.getByLabel('Importe en Afl');
    assert.equal(await payAmount.getAttribute('max'), '1899.75');
    await payAmount.fill('1900');
    assert.equal(await payAmount.evaluate((el) => el.validity.rangeOverflow), true);
    await payAmount.fill('1250.75');
    await page.getByText('Saldo después del cobro Afl 649,00').waitFor();
    await page.getByLabel('Método', { exact: true }).selectOption('pos');
    await page.getByLabel('Referencia', { exact: true }).fill('SWIPE-TEST');
    await button('Confirmar anticipo').click();
    await button('Recuperar resultado').waitFor();
    await page.reload();
    await button('Recuperar resultado').click();
    await page.getByText('Saldo Afl 649,00', { exact: true }).waitFor();
    const payments = () => [...db.store.keys()].filter((k) => k.startsWith('payments/'));
    assert.equal(payments().length, 3);
    const payNo = 'DEMAC-PAY-' + day.slice(0, 4) + '-000002';
    const verifyPrinted = async (advance) => {
      const wait = page.waitForEvent('popup');
      await button('Imprimir / guardar PDF').click();
      const view = await wait;
      await view.getByText(/SWIPE-TEST/).waitFor();
      const text = await view.locator('body').innerText();
      assert.match(text, /Descuento/);
      assert.match(text, /100,25/);
      assert.match(text, /649,00/);
      assert.match(text, /Anticipo/);
      assert.equal(text.split(payNo).length - 1, 1);
      assert.doesNotMatch(text, /COSTE-PRIVADO|600,00|marketing|ganancia|reposici[oó]n|residential-split/i);
      if (advance) assert.doesNotMatch(text, /Factura DEMAC/);
      assert.ok((await view.pdf()).length > 5000);
      await view.close();
    };
    await verifyPrinted(true);
    await button('Convertir en factura').click();
    await page.getByText(/sin registrar un nuevo cobro/).waitFor();
    await button('Emitir factura').click();
    await page.waitForURL('**/invoices/?id=*');
    await page.getByText('Saldo Afl 649,00', { exact: true }).waitFor();
    assert.equal(payments().length, 3);
    await verifyPrinted(false);
    assert.equal(await button('Nueva nota de crédito').count(), 0);
    await button('Registrar pago').click();
    await payAmount.fill('649');
    await button('Confirmar pago').click();
    await page.getByText('Saldo Afl 0,00', { exact: true }).waitFor();
    assert.equal(await button('Registrar pago').count(), 0);
    assert.equal(payments().length, 4);
    await page.goto(origin + '/estimates/?id=' + encodeURIComponent(estimateId));
    await page.getByText('Consulta el saldo actual en la factura vinculada.').waitFor();
    assert.equal(await button('Registrar anticipo').count(), 0);
    await page.goto(origin + '/invoices/');
    await button('Nueva factura').click();
    await page.getByLabel('Artículo 1', { exact: true }).waitFor();
    assert.equal(await discount.count(), 0);
    db.write('users/demo-office', { role: 'admin', active: true });
    await page.reload();
    await button('Nueva factura').click();
    await fillDiscount('10.50');
    await button('Revisar importes').click();
    await button('Emitir factura').click();
    await page.getByText('Saldo Afl 989,50', { exact: true }).waitFor();

    await button('Nueva nota de crédito').click();
    await button('Acreditar todo el importe restante').click();
    await page.getByLabel('Referencia del comprobante').fill('CN-INTERNA-2');
    await page.getByLabel('Motivo del ajuste').fill('Cancelación de prueba');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await button('Emitir nota de crédito').click();
    await page.getByText('Línea acreditada por completo', { exact: true }).waitFor();
    assert.equal(await button('Reservar stock').count(), 0);
    assert.equal(await button('Registrar reembolso').count(), 0);
    // A technician reports 10 metres and one bracket at this customer's property.
    // Price per metre and chargeable quantity stay separate from the size of the roll.
    await page.goto(origin + '/invoices/');
    await button('Nueva factura').click();
    await page.getByLabel('Cliente', { exact: true }).selectOption('demo-client');
    await page.getByLabel('Propiedad', { exact: true }).selectOption('site');
    await page.getByLabel('Artículo 1', { exact: true }).selectOption('wire');
    await page.getByLabel('Cuenta de ingresos', { exact: true }).first().selectOption('parts-sales');
    const metres = page.getByLabel('Metros utilizados');
    await metres.fill('10.125');
    assert.equal(await metres.evaluate((el) => el.validity.valid), true);
    await metres.fill('10');
    await button('Añadir línea').click();
    await page.getByLabel('Artículo 2', { exact: true }).selectOption('mount');
    await page.getByLabel('Cuenta de ingresos', { exact: true }).nth(1).selectOption('parts-sales');
    const pieces = page.getByLabel('Cantidad (unidad)');
    await pieces.fill('0.5');
    assert.equal(await pieces.evaluate((el) => el.validity.stepMismatch), true);
    await pieces.fill('1');
    await button('Revisar importes').click();
    await page.getByText('Cable de señal · 10 m × Afl 10,00 / m = Afl 100,00', { exact: true }).waitFor();
    await button('Emitir factura').click();
    await page.getByText('Saldo Afl 120,00', { exact: true }).waitFor();
    await button('Reservar stock').first().click();
    const location = page.getByLabel('Ubicación con 10 m disponibles');
    await location.selectOption('VAN-1');
    const picker = page.getByLabel('Rollo utilizado');
    assert.equal(await button('Confirmar reserva').isDisabled(), true);
    assert.equal(await picker.locator('option[value="roll/R-bb47de255b45b33d7d9e-3"]').evaluate((el) => el.disabled), true);
    await picker.selectOption('roll/R-100');
    await page.getByText('Al entregar 10 m quedarán 90 m en el rollo de 100 m.').waitFor();
    await location.selectOption('WH-MAIN');
    assert.equal(await picker.count(), 0);
    assert.equal(await button('Confirmar reserva').isEnabled(), true);
    await location.selectOption('VAN-1');
    assert.equal(await picker.inputValue(), '');
    assert.equal(await button('Confirmar reserva').isDisabled(), true);
    await picker.selectOption('roll/R-050');
    await page.getByText('Al entregar 10 m quedarán 40 m en el rollo de 50 m.').waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await button('Confirmar reserva').click();
    await page.getByText('Reservado · VAN-1 · Rollo R-050', { exact: true }).waitFor();
    assert.equal(db.read('commercialProductStock/wire').balances['VAN-1'].onHand, 159);
    await button('Entregar mercancía').click();
    await page.getByLabel('Recibido por').fill('Receptor de prueba');
    await button('Confirmar entrega').click();
    await page.getByText('Saldo del rollo después de esta entrega · 40 m').waitFor();
    const wire = db.read('commercialProductStock/wire');
    assert.equal(wire.balances['VAN-1'].onHand, 149);
    assert.equal(wire.balances['VAN-1'].reserved, 0);
    assert.deepEqual(wire.rolls.map(r => r.remaining), [40, 100, 9]);
    await button('Reservar stock').click();
    await page.getByLabel('Ubicación con 1 ud. disponibles').selectOption('VAN-1');
    assert.equal(await picker.count(), 0);
    await button('Confirmar reserva').click();
    await button('Entregar mercancía').click();
    await page.getByLabel('Recibido por').fill('Receptor de prueba');
    await button('Confirmar entrega').click();
    await page.getByText('Entregado · VAN-1 · Receptor de prueba', { exact: true }).waitFor();
    assert.equal(db.read('commercialProductStock/mount').balances['VAN-1'].onHand, 1);
    const invoicePrint = page.waitForEvent('popup');
    await button('Imprimir / guardar PDF').click();
    const copy = await invoicePrint;
    await copy.getByText('Cable de señal', { exact: true }).waitFor();
    const lines = await copy.locator('tbody').innerText();
    assert.match(lines, /Cable de señal\s+10 m\s+Afl 10,00 \/ m\s+Afl 100,00/);
    assert.match(lines, /Bracket\s+1 ud\.\s+Afl 20,00 \/ ud\.\s+Afl 20,00/);
    assert.doesNotMatch(await copy.locator('body').innerText(), /R-050|R-100|VAN-1|40 m/);
    assert.ok((await copy.pdf()).length > 5000);
    await copy.close();
    // A quote can predict fractional lengths without reserving any roll.
    await page.goto(origin + '/estimates/');
    await button('Nueva cotización').click();
    await page.getByLabel('Cliente', { exact: true }).selectOption('demo-client');
    await page.getByLabel('Artículo 1', { exact: true }).selectOption('wire');
    await page.getByLabel('Cuenta de ingresos', { exact: true }).selectOption('parts-sales');
    await page.getByLabel('Metros previstos').fill('1.25');
    await button('Revisar importes').click();
    await page.getByText('Cable de señal · 1,25 m × Afl 10,00 / m = Afl 12,50', { exact: true }).waitFor();
    await button('Emitir cotización').click();
    await button('Registrar aprobación').waitFor();
    assert.deepEqual(db.read('commercialProductStock/wire'), wire);
    assert.deepEqual(errors, []);
    console.log(
      'PASS: Chromium desktop/mobile, finance/banking/payments on and off, role checks, number lookup, estimate edit+approve, discounts and permissions, advance and payment replay, PAY numbers and printed balances, full and partial credit, refund recovery, customer adjustment copies, stock reserve+deliver, appointment invoice, direct invoice, metered roll and whole bracket.',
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
