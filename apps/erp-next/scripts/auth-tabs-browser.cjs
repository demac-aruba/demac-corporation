'use strict';
// Run after NEXT_PUBLIC_DEMAC_COMMERCIAL_ENABLED=true npm run build.
// Local static export (including the SharedWorker), synthetic Firebase responses only.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const root = path.resolve(__dirname, '../out');
const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.txt': 'text/plain', '.svg': 'image/svg+xml' };
let workerRequests = 0;
const server = http.createServer((req, res) => {
  const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  if (pathname === '/erp-tabs-v1.js') workerRequests++;
  const file = path.resolve(root, '.' + pathname + (pathname.endsWith('/') ? 'index.html' : ''));
  if (req.method !== 'GET' || !file.startsWith(root + path.sep) || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
    return res.writeHead(404).end();
  }
  res.setHeader('Content-Type', types[path.extname(file)] || 'application/octet-stream');
  fs.createReadStream(file).pipe(res);
});

async function run(browser, origin) {
  const failures = [], verified = new Set();
  let signIns = 0;
  const email = 'tabs@example.invalid';
  const headers = { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
  async function newContext() {
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1440, height: 900 } });
    context.setDefaultTimeout(10000);
    context.on('weberror', error => failures.push(error.error().name));
    await context.routeWebSocket('**/*', socket => { failures.push('Unexpected socket'); return socket.close(); });
    await context.route('**/*', route => {
      const req = route.request(), { origin: host, pathname } = new URL(req.url());
      if (host === origin) return route.continue();
      const reply = json => route.fulfill({ headers, json });
      if (req.method() === 'OPTIONS') return route.fulfill({ headers, status: 204 });
      if (host === 'https://identitytoolkit.googleapis.com' && pathname.endsWith('/accounts:signInWithPassword') && req.method() === 'POST') {
        signIns++;
        return reply({ localId: 'staff', email, idToken: 'synthetic-id', refreshToken: 'synthetic-refresh', expiresIn: '3600' });
      }
      if (req.headers().authorization === 'Bearer synthetic-id') {
        if (host === 'https://firestore.googleapis.com' && req.method() === 'GET') {
          if (pathname.endsWith('/documents/users/staff')) {
            verified.add(req.frame().page());
            return reply({ name: pathname, fields: { role: { stringValue: 'owner' }, active: { booleanValue: true } } });
          }
          if (pathname.endsWith('/documents/staffProfiles')) return reply({ documents: [
            { name: pathname + '/example', fields: { name: { stringValue: 'Test employee' }, active: { booleanValue: true } } },
          ] });
          return reply({ documents: [] });
        }
        if (host.endsWith('.cloudfunctions.net') && req.method() === 'POST') {
          const { action } = req.postDataJSON();
          if (pathname === '/whatsappMessagingMonitor' && action === 'dashboard') return reply({ success: true, version: 1, enabled: false });
          if (pathname === '/performanceTelemetry' && action === 'policy') return reply({ success: true, enabled: false });
          if (pathname === '/commercialWorkspace' && action === 'list_accounts') return reply({ ok: true, data: { permissions: { canSell: true } } });
          if (pathname === '/commercialWorkspace' && action === 'list_documents') return reply({ ok: true, data: { documents: [], nextCursor: null } });
        }
      }
      failures.push(req.method() + ' ' + host + pathname);
      return route.abort();
    });
    return context;
  }

  const context = await newContext();
  const employees = await context.newPage();
  const login = page => page.getByRole('heading', { name: 'Sign in to DEMAC ERP' }).waitFor();
  async function signIn(page, destination) {
    await login(page);
    assert.equal(new URL(page.url()).searchParams.get('next'), destination);
    await page.locator('input[type=email]').fill(email);
    await page.locator('input[type=password]').fill('synthetic-only');
    await page.getByRole('button', { name: 'Sign in securely' }).click();
  }
  await employees.goto(origin + '/employees/');
  await signIn(employees, '/employees/');
  await employees.getByRole('button', { name: 'Employee Calendar' }).click();
  const notes = employees.getByPlaceholder('Add notes for this exception…');
  await notes.fill('Unsubmitted draft');
  const sidebar = employees.getByRole('navigation', { name: 'Main navigation' });
  async function openLink(name, title) {
    const href = await sidebar.getByRole('link', { name, exact: true }).evaluate(link => link.href);
    // Like "Open link in new tab", with no opener or copy of the original tab's sessionStorage.
    const page = await context.newPage();
    const paths = [];
    page.on('framenavigated', frame => { if (frame === page.mainFrame()) paths.push(new URL(frame.url()).pathname); });
    await page.goto(href);
    await page.getByRole('heading', { name: title, exact: true, level: 1 }).waitFor();
    assert.ok(verified.has(page), 'Each new tab must load its own profile');
    assert.ok(paths.every(p => p === '/invoices/'), 'Unexpected detour through login or dashboard');
    assert.equal(await page.evaluate(() => window.opener === null), true);
    assert.equal(await page.evaluate(() => /synthetic-(id|refresh)/.test(JSON.stringify(localStorage))), false);
    return page;
  }
  assert.equal(workerRequests, 0, 'Normal sign-in and navigation should not start a shared worker');
  const invoices = await openLink('Invoices', 'Invoices');
  assert.ok(workerRequests > 0, 'The new tab must use the private port handoff');
  const editor = await openLink('Create Invoice', 'New Invoice');
  assert.equal(employees.url(), origin + '/employees/');
  assert.equal(await notes.inputValue(), 'Unsubmitted draft');
  assert.equal(signIns, 1);

  const separate = await newContext();
  const privatePage = await separate.newPage();
  await privatePage.goto(origin + '/invoices/?create=invoice');
  await signIn(privatePage, '/invoices/?create=invoice');
  await privatePage.getByRole('heading', { name: 'New Invoice' }).waitFor();
  await invoices.getByRole('button', { name: 'Account and session' }).click();
  await invoices.getByRole('button', { name: 'Sign out securely' }).click();
  for (const page of [employees, invoices, editor]) {
    await login(page);
    assert.equal(await page.evaluate(() => sessionStorage.getItem('demac.erp-next.firebase.session.v1') === null), true);
  }
  assert.equal(await privatePage.getByRole('heading', { name: 'New Invoice' }).isVisible(), true);
  await employees.reload();
  await login(employees);
  assert.equal(signIns, 2);
  assert.deepEqual(failures, []);
}

(async () => {
  assert.ok(fs.existsSync(path.join(root, 'employees/index.html')), 'Build the ERP export first');
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    await run(browser, 'http://127.0.0.1:' + server.address().port);
    console.log('PASS employee draft, invoices, shortcut, revalidation, browser isolation and synchronized sign-out.');
  } finally {
    await browser.close();
    server.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
