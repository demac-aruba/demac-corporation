'use strict';

// Render the existing KPI command center and real report. Everything outside the
// page (session, commercial read service and network) is isolated and synthetic.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fromTools = name => path.join(process.env.BOOKING_MODAL_TEST_TOOLS, 'node_modules', name);
const { build } = require(fromTools('esbuild'));
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || fromTools('playwright'));
const app = path.resolve(__dirname, '..');
const origin = 'https://erp.invalid/kpis/';
const asOf = '2026-12-28T18:30:00.000Z';

function documentRow(id, createdBy, day, coating, upgrade, quantity = 1) {
  return {
    id, number: id, type: id.startsWith('EST') ? 'estimate' : 'invoice',
    date: day, createdBy, operatorName: createdBy === 'ana' ? 'Ana Example' : 'Sol Demo',
    lines: [{ quantity, guided: { role: 'main', coating, upgrade } }],
  };
}

// The second page contains non-guided documents only. The final page has dates
// out of chronological order, as the report must follow opaque cursors to the end.
const pages = {
  start: {
    asOf, scanned: 42, nextCursor: 'skip-empty',
    documents: Array.from({ length: 14 }, (_, i) => [
      documentRow('EST-' + (2100 + 3 * i), 'ana', '2025-01-01', 'accepted', 'budget'),
      documentRow('EST-' + (2101 + 3 * i), 'ana', '2025-06-05', 'not_applicable', 'pending'),
      documentRow('EST-' + (2102 + 3 * i), 'sol', '2025-11-30', 'unwanted', 'accepted'),
    ]).flat(),
  },
  'skip-empty': { asOf, scanned: 42, documents: [], nextCursor: 'last' },
  last: {
    asOf, scanned: 4, nextCursor: null,
    documents: [
      documentRow('EST-2142', 'ana', '2026-01-04', 'accepted', 'already_covered', 3),
      documentRow('INV-2143', 'sol', '2026-01-05', 'accepted', 'budget', 2),
      documentRow('INV-2144', 'ana', '2026-01-05', 'pending', 'accepted'),
      documentRow('INV-2145', 'sol', '2025-12-31', undefined, 'unwanted'),
    ],
  },
};

async function bundle() {
  const fixtures = {
    'auth-provider': `
      const role = new URLSearchParams(location.search).get('role') || 'super_admin';
      const principal = { active: true, role, userId: 'demo-viewer', displayName: 'Demo',
        capabilities: new Set(['kpi.view','reports.view']) };
      export const useAuth = () => ({ status: 'ready', mode: 'firebase', principal });`,
    session: "export const loadFirebaseWebSession = () => ({ uid: 'demo-viewer' });",
    'commercial-workspace': `
      export const commercialWorkspaceEnabled = true;
      export const commercialRequest = (action, data, requestId, uid) =>
        window.requestHistory({action, data, requestId, uid});`,
  };
  const result = await build({
    absWorkingDir: app, bundle: true, write: false, outfile: 'app.js', jsx: 'automatic',
    platform: 'browser', format: 'iife', define: {
      'process.env.NODE_ENV': '"production"',
      'process.env.NEXT_PUBLIC_DEMAC_COMMERCIAL_ENABLED': '"true"',
    },
    stdin: { loader: 'tsx', resolveDir: app, contents: `
      import { createRoot } from 'react-dom/client';
      import './app/globals.css';
      import './app/theme-hardening.css';
      import './app/management-intelligence.css';
      import './app/mobile-shell-fixes.css';
      import { KpiCommandCenter } from './components/kpi-command-center';
      createRoot(document.getElementById('app')).render(<KpiCommandCenter />);
    ` },
    plugins: [{ name: 'synthetic-kpi-reads', setup(b) {
      b.onResolve({ filter: /\/(auth-provider|firebase\/session|commercial-workspace)$/ },
        a => ({ path: path.basename(a.path), namespace: 'fixture' }));
      b.onLoad({ filter: /.*/, namespace: 'fixture' }, a => ({ contents: fixtures[a.path] }));
    } }],
  });
  return Object.fromEntries(result.outputFiles.map(f => [path.basename(f.path), f.text]));
}

async function run() {
  const files = await bundle();
  const browser = await chromium.launch({ executablePath: process.env.BOOKING_MODAL_CHROMIUM });
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, timezoneId: 'America/Aruba' });
  const errors = [], calls = [];
  let rejectLast = false;
  try {
    page.setDefaultTimeout(6500);
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin === new URL(origin).origin && url.pathname === '/kpis/') {
        return route.fulfill({ contentType: 'text/html', body: '<!doctype html><link rel="stylesheet" href="app.css"><main id="app" class="erp-content"></main><script src="app.js"></script>' });
      }
      if (url.href === origin + 'app.css') return route.fulfill({ contentType: 'text/css', body: files['app.css'] });
      if (url.href === origin + 'app.js') return route.fulfill({ contentType: 'application/javascript', body: files['app.js'] });
      errors.push('Unexpected request: ' + url.pathname);
      return route.abort();
    });
    await page.exposeFunction('requestHistory', ({ action, data, requestId, uid }) => {
      if (action !== 'get_addon_history' || requestId !== undefined || uid !== 'demo-viewer') {
        errors.push('Unexpected commercial request');
        throw Error('Unexpected request');
      }
      const cursor = data?.cursor ?? 'start';
      calls.push(cursor);
      assert.ok(Object.hasOwn(pages, cursor));
      if (cursor === 'last' && rejectLast) throw Error('Synthetic last-page failure');
      return pages[cursor];
    });
    const button = name => page.getByRole('button', { name, exact: true });
    const field = name => ['Operator', 'Add-on type'].includes(name)
      ? page.getByRole('combobox', { name, exact: true }) : page.getByLabel(name, { exact: true });
    const summary = page.locator('dl[aria-label="Performance totals"]');
    const cycles = count => assert.deepEqual(calls, Array(count).fill(['start', 'skip-empty', 'last']).flat());
    async function totals(accepted, declined, pending, na, conversion) {
      await summary.waitFor();
      for (const [label, value] of Object.entries({ Accepted: accepted, Declined: declined, Pending: pending, 'N/A': na, Conversion: conversion })) {
        const term = summary.locator('dt').filter({ hasText: label });
        const amount = await term.locator('..').locator('dd').innerText();
        assert.equal(Number.parseFloat(amount), value, label + ' was ' + amount);
      }
    }
    async function checkLayout(width, dark) {
      await page.setViewportSize({ width, height: 920 });
      await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, dark ? 'dark' : 'light');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Page overflow at ' + width);
      for (const label of ['Operator', 'From', 'To', 'Add-on type']) {
        const box = await field(label).boundingBox();
        assert.ok(box && box.x >= 0 && box.x + box.width <= width, label + ' off screen at ' + width);
      }
      const output = process.env.ADDON_PERFORMANCE_SCREENSHOTS;
      if (output) {
        fs.mkdirSync(output, { recursive: true });
        await page.screenshot({ path: path.join(output, 'addons-' + width + (dark ? '-dark' : '') + '.png'), fullPage: true });
      }
    }

    await page.goto(origin);
    await button('Add-on Performance').waitFor();
    assert.equal(await page.locator('.mi-kpi-card').count(), 12);
    await button('Sales & CRM').click();
    await button('All KPIs').click();
    assert.equal(await page.locator('.mi-kpi-card').count(), 12);
    cycles(0);
    await button('Add-on Performance').click();
    await page.getByRole('heading', { name: 'Add-on Performance', level: 2 }).waitFor();
    assert.equal(new URL(page.url()).hash, '#add-on-performance');
    assert.equal(await page.locator('.mi-kpi-card').count(), 0);
    await totals(34, 34, 15, 14, 50);
    cycles(1);
    await page.getByText(/88 documents checked/).waitFor();
    for (const [reason, count] of [['Over budget', 16], ['Not interested', 15], ['Already has it', 3]]) {
      const row = page.getByText(reason, { exact: true }).first().locator('..');
      assert.equal(await row.locator('strong').innerText(), String(count));
    }
    const history = page.getByRole('region', { name: 'Decision history', exact: true });
    const rows = history.locator('tbody tr');
    assert.equal(await rows.count(), 20);
    assert.equal(await history.getByRole('link', { name: 'EST-2142' }).first().getAttribute('href'), '/estimates/?id=EST-2142');
    assert.equal(await history.getByRole('link', { name: 'INV-2144' }).first().getAttribute('href'), '/invoices/?id=INV-2144');
    for (let i = 0; i < 4; i++) await button('Next').click();
    assert.equal(await rows.count(), 11);
    assert.ok(await button('Next').isDisabled());
    for (let i = 0; i < 4; i++) await button('Previous').click();
    assert.ok(await button('Previous').isDisabled());
    await page.evaluate(() => window.scrollTo(0, 0));
    await checkLayout(1440, false);
    await checkLayout(1024, true);
    await checkLayout(390, false);
    await checkLayout(360, true);
    await field('From').fill('2026-01-04');
    await field('To').fill('2026-01-05');
    await totals(6, 5, 1, 0, 54.5);
    await page.getByText(/Previous period .*2026-01-02.*2026-01-03/).waitFor();
    await field('Operator').selectOption('ana');
    await totals(4, 3, 1, 0, 57.1);
    assert.equal(await rows.count(), 4);
    assert.equal(await history.getByText('Sol Demo').count(), 0);
    await field('Add-on type').selectOption('upgrade');
    await totals(1, 3, 0, 0, 25);
    await field('Add-on type').selectOption('coating');
    await totals(3, 0, 1, 0, 100);
    await field('To').fill('2026-01-04');
    await totals(3, 0, 0, 0, 100);
    await field('From').fill('2026-01-05');
    await page.getByRole('alert').waitFor();
    assert.equal(await summary.isVisible(), false);
    await field('To').fill('2026-01-06');
    await field('From').fill('2026-01-06');
    await page.getByText('No decisions match these filters.').waitFor();
    assert.equal(await history.isVisible(), false);
    await button('Reset filters').click();
    await totals(34, 34, 15, 14, 50);
    cycles(1);

    rejectLast = true;
    await button('Refresh').click();
    await button('Retry').waitFor();
    assert.equal(await summary.isVisible(), false, 'Never display a partial or stale total on a failed page');
    cycles(2);
    rejectLast = false;
    await button('Retry').click();
    await totals(34, 34, 15, 14, 50);
    cycles(3);
    await button('All KPIs').click();
    await page.locator('.mi-kpi-card').first().waitFor();
    assert.equal(await page.locator('.mi-kpi-card').count(), 12);
    assert.equal(new URL(page.url()).hash, '');
    await page.goto(origin + '?role=office_operator#add-on-performance');
    await totals(34, 34, 15, 14, 50);
    cycles(4);
    await page.goto(origin + '?role=auditor#add-on-performance');
    await button('All KPIs').waitFor();
    assert.equal(await button('Add-on Performance').count(), 0);
    assert.equal(await page.locator('.mi-kpi-card').count(), 12);
    cycles(4);
    assert.deepEqual(errors, []);
    console.log('PASS Add-on Performance: lazy history, 3 pages, date range, operator, type, full refresh, retry, role access, mobile and dark mode.');
  } catch (error) {
    console.error(errors, calls, (await page.locator('body').innerText()).slice(0, 520));
    throw error;
  } finally {
    await browser.close();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
