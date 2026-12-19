'use strict';

// Real CRM lookup and editor, synthetic session and local directory only.
const path = require('node:path');
const assert = require('node:assert/strict');
const { build } = require(path.join(process.env.BOOKING_MODAL_TEST_TOOLS, 'node_modules/esbuild'));
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || path.join(process.env.BOOKING_MODAL_TEST_TOOLS, 'node_modules/playwright'));
const app = path.resolve(__dirname, '..');
const origin = 'https://crm.invalid';
const customers = [
  { id:'a', name:'A Client', legalName:'Example A Ltd', phone:'555-0101', active:true, balance:0 },
  { id:'b', name:'B Client', legalName:'Example B Ltd', phone:'+297 555-0102', active:true },
];
const mocks = {
  'auth-provider': "export const useAuth=()=>({status:'ready',principal:{userId:'office',active:true,role:window.role}})",
  'customer-alert-manager': 'export const CustomerAlertManager=()=>null',
  'office-booking-authority': "export const createOfficeLifecycleRequestId=()=>crypto.randomUUID(),listOfficeContactDirectory=async()=>({contacts:[],assignments:[]}),createOfficeCustomer=()=>window.created++,createOfficeProperty=()=>{},saveOfficeContactAssignment=()=>{},updateOfficeCustomer=()=>{},updateOfficeContact=()=>{},updateOfficeProperty=()=>{}",
  'live-scheduling-fast': 'export const invalidateLiveSchedulingReferenceCache=()=>{}',
  'property-editor': 'export const PropertyEditor=()=>null',
  'firestore-rest': "export const listFirestoreCollection=async name=>name==='clients'?window.clients:[]",
  'client-config': "export const firebaseClientConfig={projectId:'local'}",
  'isolated-preview': "export const firebaseTransportUrl=()=>'/summary'",
  'session': "export const loadFirebaseWebSession=()=>({uid:'office',idToken:'demo'}),requireFirebaseWebSession=loadFirebaseWebSession",
};
async function run() {
  const { outputFiles } = await build({
    absWorkingDir: app, bundle:true, write:false, outfile:'main.js', format:'iife', jsx:'automatic',
    stdin:{ loader:'tsx', resolveDir:app, contents:`
      import './app/globals.css';
      import { createRoot } from 'react-dom/client';
      import { Customer360 } from './components/crm/customer-360';
      createRoot(document.getElementById('root')).render(<Customer360/>);` },
    define:{ 'process.env':JSON.stringify({ NODE_ENV:'production', NEXT_PUBLIC_DEMAC_COMMERCIAL_ENABLED:'true' }) },
    plugins:[{ name:'mocks', setup(b) {
      b.onResolve({filter:/.*/}, a=>Object.hasOwn(mocks,path.basename(a.path)) ? {path:path.basename(a.path), namespace:'mock'} : undefined);
      b.onLoad({filter:/.*/, namespace:'mock'}, a=>({ contents:mocks[a.path] }));
    }}],
  });
  const browser = await chromium.launch({ executablePath:process.env.BOOKING_MODAL_CHROMIUM });
  try {
    for (const [role,width] of [['office_operator',1440], ['office_operator',390], ['sales',1440]]) {
      const page = await browser.newPage({ viewport:{ width, height:900 }, serviceWorkers:'block' });
      page.setDefaultTimeout(6500);
      await page.addInitScript(data => Object.assign(window, data), {role, clients:customers, created:0});
      const errors = [];
      page.on('pageerror', e=>errors.push(e.message));
      let calls = 0;
      await page.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) return route.abort();
        if (url.pathname === '/') return route.fulfill({contentType:'text/html',body:'<!doctype html><link rel="stylesheet" href="/main.css"><div id="root"></div><script src="/main.js"></script>'});
        if (url.pathname === '/summary') {
          calls++;
          const request = route.request().postDataJSON();
          assert.equal(request.action,'get_customer_balance');
          const {customerId} = request.data;
          return route.fulfill({json:{ok:true,data:{customerId,invoiceCount:1,amountDueCents:customerId==='a'?10000:0,refundDueCents:0}}});
        }
        const file = outputFiles.find(f=>f.path.endsWith(url.pathname));
        return file ? route.fulfill({contentType:url.pathname.endsWith('.css')?'text/css':'application/javascript',body:file.text}) : route.abort();
      });
      await page.goto(origin);
      const button = name=>page.getByRole('button',{name,exact:true});
      const search = page.getByLabel('Search customers');
      await search.fill('2975550101');
      await page.locator('aside button').filter({hasText:'Example A Ltd'}).click();
      await page.getByRole('heading',{name:'Example A Ltd'}).waitFor();
      assert.equal(calls,0);
      if (role==='sales') {
        assert.equal(await button('Check balance').count(),0);
      } else {
        await button('Check balance').click();
        await page.getByText(/Outstanding Afl 100.00/).waitFor();
        await search.fill('5550102');
        await page.locator('aside button').filter({hasText:'Example B Ltd'}).click();
        await button('Check balance').click();
        await page.getByText(/Outstanding Afl 0.00/).waitFor();
        assert.equal(await page.getByText(/Outstanding Afl 100.00/).count(),0);
        assert.equal(calls,2);
        await button('+ New Customer').click();
        const drawer = page.getByRole('dialog');
        await drawer.getByLabel(/Customer \/ display name/).fill('Shared phone');
        await drawer.getByLabel('Phone',{exact:true}).fill('+297 555-0101');
        await drawer.getByText('Possible duplicate detected').waitFor();
        assert.ok(await button('Create customer').isDisabled());
        await drawer.getByRole('checkbox').check();
        assert.ok(await button('Create customer').isEnabled());
        await drawer.getByLabel('Company / legal name').fill('Example B Ltd');
        assert.ok(await button('Create customer').isDisabled());
        await drawer.getByRole('button',{name:/Example A Ltd/}).click();
        await page.getByRole('heading',{name:'Example A Ltd'}).waitFor();
        assert.equal(await page.evaluate(()=>window.created),0);
      }
      assert.deepEqual(errors,[]);
      await page.close();
    }
    console.log('PASS CRM balance lookup, customer switch, role restrictions, phone normalization, duplicate review and existing profile selection.');
  } finally {
    await browser.close();
  }
}
run().catch(e => { console.error(e); process.exitCode=1; });
