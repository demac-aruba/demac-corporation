'use strict';

// Run against a commercial-enabled static export. Chromium serves every request
// from out/ or an in-memory read API. Unknown traffic is a test failure.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
// This in-memory adapter supplies the read timestamps needed by financial reports.
const { PracticeStore } = require('../../../functions/commercialPracticeStore');
const { createCommercialWorkspace } = require('../../../functions/commercialWorkspace');

const app = path.resolve(__dirname, '../out');
const origin = 'https://demac-aruba.com';
// Match the isolated auth-tabs build or the local default. All requests stay intercepted.
const functions = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID === 'demo-erp-tabs'
  ? 'https://us-central1-demo-erp-tabs.cloudfunctions.net'
  : 'https://us-central1-demac-corporation.cloudfunctions.net';
const reads = new Set(['list_documents', 'get_item_accounts', 'list_accounts', 'list_expenses', 'get_report', 'get_stock_replenishment']);
const headers = {
  'Access-Control-Allow-Origin': origin,
  'Access-Control-Allow-Headers': 'authorization,content-type',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
};

async function verifyRole(browser, role) {
  const uid = 'synthetic-' + role;
  const db = new PracticeStore({ ['users/' + uid]: { role, active: true } });
  const api = createCommercialWorkspace({ db, getConfig: () => ({ enabled: true, startDate: '2026-01-01' }) });
  const context = await browser.newContext({
    serviceWorkers: 'block', timezoneId: 'America/Aruba', viewport: { width: 1440, height: 900 },
  });
  const failures = [];
  const actions = [];
  let interruptReport = false;
  let dailyQueryCount = 0;
  let catalogReads = 0;
  let holdEditor;
  let releaseEditor;
  let propertyReads = 0;
  let registerReads = 0;
  const directoryReads = [];
  await context.addInitScript(userId => {
    if (!sessionStorage.getItem('demac.erp-next.firebase.session.v1')) sessionStorage.setItem('demac.erp-next.firebase.session.v1', JSON.stringify({
      uid: userId, email: userId + '@example.invalid', idToken: 'synthetic-token',
      refreshToken: 'synthetic-refresh', expiresAt: Date.now() + 3600000,
    }));
  }, uid);
  await context.routeWebSocket('**/*', socket => {
    failures.push('Unexpected WebSocket');
    return socket.close();
  });
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    try {
      const pathname = decodeURIComponent(url.pathname);
      assert.doesNotMatch(pathname, /pruebas|practice-frame|commercialPractice/i);
      if (url.origin === origin && ['GET', 'HEAD'].includes(request.method())) {
        const file = path.resolve(app, '.' + pathname + (pathname.endsWith('/') ? 'index.html' : ''));
        assert.ok(file.startsWith(app + path.sep) && fs.statSync(file).isFile(), 'Missing export file');
        return await route.fulfill(request.method() === 'HEAD' ? { status: 200 } : { path: file });
      }
      if (request.method() === 'OPTIONS' && [functions, 'https://firestore.googleapis.com'].includes(url.origin)) {
        return await route.fulfill({ headers, status: 204 });
      }
      assert.equal(request.headers().authorization, 'Bearer synthetic-token');
      if (url.origin === 'https://firestore.googleapis.com' && request.method() === 'GET' &&
          pathname.endsWith('/documents/users/' + uid)) {
        return await route.fulfill({ headers, json: {
          name: pathname, fields: { role: { stringValue: role }, active: { booleanValue: true } },
        } });
      }
      if (url.origin === 'https://firestore.googleapis.com' && request.method() === 'GET' &&
          /\/documents\/(clients|properties|services)$/.test(pathname)) {
        const collection = pathname.split('/').pop();
        if (holdEditor) {
          assert.notEqual(collection, 'properties', 'Do not fetch all properties');
          assert.ok(url.searchParams.getAll('mask.fieldPaths').includes('name'));
          directoryReads.push(collection);
          await holdEditor;
          if (collection === 'clients') return await route.fulfill({ headers, json: {
            documents: [{ name: pathname + '/c1', fields: { name: { stringValue: 'Synthetic Client' } } }],
          } });
        }
        return await route.fulfill({ headers, json: { documents: [] } });
      }
      if (url.origin === 'https://firestore.googleapis.com' && request.method() === 'GET' &&
          pathname.endsWith('/documents/vans')) {
        assert.equal(role, 'owner');
        return await route.fulfill({ headers, json: { documents: [] } });
      }
      if (url.origin === 'https://firestore.googleapis.com' && request.method() === 'POST' &&
          pathname.endsWith('/documents:runQuery')) {
        assert.equal(role, 'owner');
        const query = request.postDataJSON().structuredQuery;
        if (query.from[0].collectionId === 'properties') {
          assert.deepEqual(query.where.fieldFilter, {
            field: { fieldPath: 'clientId' }, op: 'EQUAL', value: { stringValue: 'c1' },
          });
          propertyReads++;
          return await route.fulfill({ headers, json: [{ document: {
            name: 'documents/properties/site', fields: { name: { stringValue: 'Synthetic Site' }, clientId: { stringValue: 'c1' } },
          } }] });
        }
        assert.equal(query.from[0].collectionId, 'workOrders');
        assert.equal(query.limit, 1001);
        const [start, end] = query.where.compositeFilter.filters.map(f => f.fieldFilter.value.stringValue);
        assert.equal(start, end);
        assert.match(start, /^\d{4}-\d{2}-\d{2}$/);
        dailyQueryCount++;
        // One visit with two vans is still one confirmed appointment.
        const rows = [['a', 'VAN-1', 'confirmed'], ['a', 'VAN-2', 'confirmed'],
          ['b', 'VAN-3', 'Reserva temporal'], ['c', 'VAN-3', 'cancelled']].map(([appointmentId, vanId, status], i) =>
          ({ document: { name: 'documents/workOrders/order-' + i, fields: {
            appointmentId: { stringValue: appointmentId }, vanId: { stringValue: vanId },
            date: { stringValue: start }, status: { stringValue: status },
          } } }));
        return await route.fulfill({ headers, json: rows });
      }
      assert.equal(url.origin, functions);
      assert.equal(request.method(), 'POST');
      const body = request.postDataJSON();
      assert.ok(!Object.hasOwn(body, 'requestId'), 'Unexpected command');
      if (pathname === '/whatsappMessagingMonitor' && body.action === 'dashboard')
        return await route.fulfill({ headers, json: { success: true, version: 1, enabled: false } });
      if (pathname === '/performanceTelemetry' && body.action === 'policy')
        return await route.fulfill({ headers, json: { success: true, enabled: false } });
      if (pathname === '/officeBookingAuthority' && body.action === 'list_managed_catalog') {
        catalogReads++;
        return await route.fulfill({ headers, json: { items: [], nextCursor: null } });
      }
      assert.equal(pathname, '/commercialWorkspace');
      assert.ok(reads.has(body.action), 'Unexpected commercial action ' + body.action);
      if (body.action === 'list_documents') registerReads++;
      if (holdEditor && body.action === 'list_accounts') await holdEditor;
      const data = await api.execute(uid, body);
      if (interruptReport && body.action === 'get_report' && body.data.cursor) data.asOf = 'invalid';
      actions.push(body.action === 'list_documents' ? body.action + ':' + body.data.type : body.action);
      return await route.fulfill({ headers, json: { ok: true, data } });
    } catch (error) {
      failures.push(request.method() + ' ' + url.origin + url.pathname + ' ' + error.message);
      await route.abort().catch(() => {});
    }
  });

  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => failures.push(error.message));
  const nav = page.getByRole('navigation', { name: 'Main navigation' });
  const tabs = page.getByRole('navigation', { name: 'Finance', exact: true });
  const button = name => page.getByRole('button', { name, exact: true });
  const heading = name => page.getByRole('heading', { name, level: 1, exact: true });
  const menuItem = name => nav.getByRole('link').filter({ has: page.getByText(name, { exact: true }) });
  async function checkPage(route, title) {
    await page.waitForURL(origin + route);
    await heading(title).waitFor();
    assert.equal(await page.locator('iframe, a[href*="/pruebas"]').count(), 0);
    assert.doesNotMatch(await page.locator('body').innerText(), /Pruebas comerciales|SIN VALOR COMERCIAL/i);
    if (route !== '/purchasing/') {
      const notice = page.getByRole('note').filter({ hasText: 'Saved transactions update DEMAC records.' });
      await notice.getByText('Live', { exact: true }).waitFor();
    }
    assert.deepEqual(failures, []);
  }
  async function sidebarAppearance() {
    return page.locator('.erp-sidebar').evaluate(node => ({
      width: node.clientWidth,
      background: getComputedStyle(node).backgroundImage,
      icons: [...node.querySelectorAll('a.nav-item')].map(link => [
        link.getAttribute('href'), link.querySelector('.nav-glyph svg')?.getAttribute('class'),
      ]),
    }));
  }

  async function checkDashboardStyle() {
    const dashboard = page.locator('.erp-frame[data-erp-ui="dashboard"]');
    await dashboard.locator('.kpi-card').first().waitFor();
    const snapshot = () => dashboard.evaluate(node => {
      const style = selector => getComputedStyle(node.querySelector(selector));
      return {
        accent: style('.kpi-card').backgroundImage,
        heading: style('.dashboard-grid .panel-head').backgroundImage,
        labels: [...node.querySelectorAll('.page-actions button')].map(item => item.textContent.trim()),
        ink: style('.page-head h1').color,
      };
    });
    const light = await snapshot();
    assert.match(light.accent, /linear-gradient/);
    assert.match(light.heading, /linear-gradient/);
    assert.deepEqual(light.labels, ['View Alerts', '+ New Action']);
    await dashboard.locator('.theme-control').getByRole('button', { name: 'Dark' }).click();
    const dark = await snapshot();
    assert.notEqual(dark.ink, light.ink);
    assert.deepEqual(dark.labels, light.labels);
    await dashboard.locator('.theme-control').getByRole('button', { name: 'Light' }).click();
  }

  async function openMenu(route, label, title = label) {
    await menuItem(label).click();
    await checkPage(route, title);
  }

  try {
    await page.goto(origin + '/invoices/');
    await checkPage('/invoices/', 'Invoices');
    await page.getByText('No documents have been issued yet.').waitFor();
    assert.ok(actions.includes('list_accounts') && actions.includes('list_documents:invoice'));
    assert.equal(await page.locator('.erp-frame[data-erp-ui]').count(), 0, 'Keep the document theme independent');
    const sidebar = await sidebarAppearance();
    assert.ok(sidebar.icons.length && sidebar.icons.every(([, icon]) => icon), 'Use an icon for every ERP destination');
    if (role === 'auditor') {
      assert.equal(await button('New Invoice').count(), 0);
      assert.equal(await nav.getByRole('link', { name: /^Create / }).count(), 0);
      assert.equal(await menuItem('Payments').count(), 0);
      const prior = actions.length;
      await page.goto(origin + '/payments/');
      await page.waitForURL(origin + '/dashboard/');
      await heading('Command Center').waitFor();
      assert.deepEqual(await sidebarAppearance(), sidebar, 'Navigation must match Invoices outside commercial pages');
      assert.equal(await page.locator('[data-workspace-style], [data-schedule-ui]').count(), 0);
      await checkDashboardStyle();
      assert.equal(await heading('Payments').count(), 0);
      await page.getByRole('heading', { name: 'ERP Next Workflow Command Center' }).waitFor();
      assert.equal(await button('Load financial summary').count(), 0);
      assert.equal(dailyQueryCount, 0);
      assert.equal(actions.length, prior, 'Restricted route requested commercial data');
    } else {
      await button('New Invoice').waitFor();
      // Never wait for the entire register, permissions, or CRM to begin typing on direct creation.
      // No amount review or issuance can occur while server authorization is pending.
      const before = registerReads;
      const accessBefore = actions.filter(action => action === 'list_accounts').length;
      holdEditor = new Promise(resolve => { releaseEditor = resolve; });
      await page.goto(origin + '/invoices/?create=invoice');
      await heading('New Invoice').waitFor();
      const customer = page.getByRole('combobox', { name: 'Customer', exact: true });
      await customer.fill('Synthetic');
      assert.equal(registerReads, before);
      assert.equal(propertyReads, 0);
      assert.equal(await button('Issue Invoice').count(), 0);
      assert.equal(await button('Review invoice').isDisabled(), true);
      releaseEditor();
      await page.getByRole('option', { name: /Synthetic Client/ }).click();
      await page.getByLabel('Property', { exact: true }).selectOption('site');
      assert.equal(await customer.inputValue(), 'Synthetic Client');
      assert.equal(propertyReads, 1);
      assert.deepEqual(directoryReads.sort(), ['clients', 'services']);
      assert.equal(registerReads, before);
      holdEditor = null;
      await button('Close').click();
      await heading('Invoices').waitFor();
      await page.getByText('No documents have been issued yet.').waitFor();
      assert.equal(registerReads, before + 1);
      assert.equal(actions.filter(action => action === 'list_accounts').length, accessBefore + 1);
      const daily = nav.locator('.nav-group').first();
      assert.deepEqual(await daily.locator("a.nav-item > span:last-child").allTextContents(), [
        'Invoices', 'Estimates', 'Scheduling & Dispatch', 'CRM',
        'Create Product', 'Create Service', 'Services & Products',
      ]);
      if (process.env.DAILY_MENU_SCREENSHOT) await page.screenshot({ path: process.env.DAILY_MENU_SCREENSHOT });
      const create = name => nav.getByRole('link', { name: 'Create ' + name, exact: true }).click();
      for (const name of ['Invoice', 'Invoice', 'Estimate']) {
        await create(name);
        await heading('New ' + name).waitFor();
        await page.getByRole('combobox', { name: 'Item 1', exact: true }).waitFor();
        assert.equal(await page.getByRole('heading', { name: name + ' Register' }).count(), 0);
        assert.equal(await page.getByRole('combobox', { name: 'Customer', exact: true }).count(), 1);
        await page.waitForURL(origin + '/' + name.toLowerCase() + 's/');
        await button('Close').click();
        await heading(name + 's').waitFor();
        await page.getByRole('heading', { name: name + ' Register', exact: true }).waitFor();
      }
      await create('Product');
      const dialog = page.getByRole('dialog', { name: 'Catalog editor' });
      await dialog.waitFor();
      assert.equal(await dialog.getByRole('combobox', { name: /^Type\b/ }).inputValue(), 'Producto');
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await page.setViewportSize({ width: 390, height: 844 });
      await button('Open navigation').click();
      await create('Service');
      await dialog.waitFor();
      assert.equal(await dialog.getByRole('combobox', { name: /^Type\b/ }).inputValue(), 'Servicio');
      assert.equal(await button('Close navigation').count(), 0);
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await page.setViewportSize({ width: 1440, height: 900 });
      await openMenu('/estimates/', 'Estimates');
      await button('New Estimate').waitFor();
      await page.getByText('No documents have been issued yet.').waitFor();
      await openMenu('/payments/', 'Payments');
      await page.getByLabel('Invoice number').waitFor();
      await button('Estimates').click();
      await page.getByLabel('Estimate number').waitFor();
      await page.getByText('No documents have been issued yet.').waitFor();
      await openMenu('/finance/', 'Accounting Report');
      await button('Generate Report').click();
      await button('Income Statement CSV').waitFor();
      // Financial amounts and incomplete snapshots belong to the actual report.
      const emptyReport = page.getByText('No transactions for the selected period.', { exact: true });
      await emptyReport.waitFor();
      assert.equal(await page.getByRole('table', { name: 'Income Statement', exact: true }).count(), 0);
      assert.doesNotMatch(await page.locator('body').innerText(), /76,500|Browser Test Data|58,240|Test Operations|ABC Hotel/i);
      interruptReport = true;
      await button('Generate Report').click();
      await page.getByRole('alert').filter({ hasText: 'The cutoff changed.' }).waitFor();
      assert.equal(await emptyReport.count(), 0);
      assert.equal(await button('Income Statement CSV').count(), 0);
      interruptReport = false;
      await button('Generate Report').click();
      await button('Income Statement CSV').waitFor();
      await emptyReport.waitFor();
      await openMenu('/banking/', 'Bank Reconciliation');
      await page.getByLabel('Opening bank balance').waitFor();
      await openMenu('/expenses/', 'Expenses');
      await page.getByText('No expenses or purchases recorded yet.').waitFor();
      for (const [route, title] of [
        ['accounts', 'Chart of Accounts'], ['cash-distribution', 'Cash Allocation'],
        ['stock-replenishment', 'Stock Replenishment'], ['opening-review', 'Opening Balances'],
      ]) {
        await tabs.getByRole('link', { name: title, exact: true }).click();
        await checkPage('/expenses/' + route + '/', title);
        if (route === 'stock-replenishment') await page.getByText(/^Closing report for /).waitFor();
      }
      await openMenu('/purchasing/', 'Purchasing', 'Inventory Purchases');
      await page.getByRole('link', { name: 'Supplier Bills', exact: true }).click();
      await checkPage('/expenses/?view=supplier-bills', 'Expenses');
      await page.getByText('No supplier bills recorded yet.').waitFor();
      await openMenu('/invoices/', 'Invoices');
      await button('New Invoice').waitFor();
      await page.getByRole('heading', { name: 'Invoice Register', exact: true }).waitFor();
      await page.getByText('No documents have been issued yet.').waitFor();
      assert.equal(await heading('New Invoice').count(), 0);
      // Both original designs remain illustrative even in commercial builds.
      const priorReads = actions.length;
      const priorCatalogReads = catalogReads;
      await menuItem('Command Center').click();
      await heading('Command Center').waitFor();
      assert.deepEqual(await sidebarAppearance(), sidebar, 'Navigation must match Invoices outside commercial pages');
      assert.equal(await page.locator('[data-workspace-style], [data-schedule-ui]').count(), 0);
      await checkDashboardStyle();
      await page.getByRole('heading', { name: 'ERP Next Workflow Command Center' }).waitFor();
      await page.getByText('BROWSER TEST DATA', { exact: true }).waitFor();
      assert.deepEqual(await page.locator('.kpi-grid .kpi-label').allTextContents(),
        ['Monthly Revenue Goal', 'Expense Budget', 'Cash Collected', 'Jobs Completed']);
      assert.deepEqual(await page.locator('.kpi-grid .kpi-value').allTextContents(),
        ['Afl. 76,500', 'Afl. 42,000', 'Afl. 58,240', '128']);
      assert.equal(await page.locator('.van-card').count(), 4);
      assert.equal(await page.locator('.timeline-row').count(), 5);
      assert.equal(await page.locator('.alert-list .alert-card').count(), 4);
      await page.getByRole('button', { name: /Refresh Live Data/ }).click();
      await menuItem('KPIs').click();
      await heading('KPI Command Center').waitFor();
      await page.getByRole('heading', { name: 'Forward View' }).waitFor();
      await page.getByRole('heading', { name: 'Attention Queue' }).waitFor();
      const cards = page.locator('.mi-kpi-category');
      assert.equal(await cards.count(), 12);
      for (const [category, count] of [['Company', 1], ['Finance', 4], ['Operations', 2],
        ['Sales & CRM', 2], ['Inventory', 1], ['Communications', 2]]) {
        await button(category).click();
        assert.deepEqual(await cards.allTextContents(), Array(count).fill(category));
      }
      await button('All KPIs').click();
      assert.equal(await cards.count(), 12);
      assert.equal(dailyQueryCount, 0, 'Demo pages must not read the live schedule');
      assert.equal(catalogReads, priorCatalogReads, 'Demo pages must not request the catalog');
      assert.equal(actions.length, priorReads, 'Demo pages must not request commercial data');
      await page.setViewportSize({ width: 390, height: 844 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.evaluate(id => sessionStorage.setItem('demac.erp.catalog-policy.pending.v1.' + id, JSON.stringify({
        id: 'pending', patch: { id: 'pending', name: 'Unconfirmed' }, allocationPolicy: {},
      })), uid);
      await create('Product');
      await button('Confirm pending save').waitFor();
      await page.waitForURL(origin + '/catalog/');
      assert.equal(await dialog.count(), 0, 'Never open an unrelated item while a previous save is pending');
      for (const read of ['list_documents:estimate', 'list_expenses', 'get_report', 'get_stock_replenishment'])
        assert.ok(actions.includes(read), 'Missing read ' + read);
    }
    assert.deepEqual([...db.store.keys()], ['users/' + uid]);
    assert.deepEqual(failures, []);
  } catch (error) {
    console.error(role, page.url(), actions, failures.slice(0, 5));
    console.error((await page.locator('body').innerText().catch(() => '')).slice(-700));
    throw error;
  } finally {
    releaseEditor?.();
    await context.close();
  }
}

async function run() {
  assert.ok(fs.existsSync(path.join(app, 'invoices/index.html')), 'Build the commercial-enabled static export first');
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    args: ['--disable-dev-shm-usage', '--disable-gpu', '--disable-background-networking'],
  });
  try {
    for (const role of ['owner', 'auditor']) await verifyRole(browser, role);
    console.log('PASS commercial static export, live menus, financial reports, supplier bills and role restrictions. Synthetic reads only.');
  } finally {
    await browser.close();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
