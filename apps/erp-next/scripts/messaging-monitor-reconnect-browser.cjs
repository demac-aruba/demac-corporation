'use strict';

const assert = require('node:assert/strict');

// Called by messaging-monitor-browser.cjs with its loopback-only ERP and synthetic office session.
async function verifyOperatorReconnect(page, context, { enterFromInbox = false } = {}) {
  const endpoint = '**/whatsappReconnectOperator';
  const testSecret = 'synthetic-pairing-qr-never-store-or-forward';
  const cutoffAtMs = Date.parse('2026-12-07T13:00:00Z'); // 09:00 Aruba
  const attemptId = 'db091e57-0186-4471-9aa7-d6c0401769c5';
  const calls = [];
  const errors = [];
  let status = 'disconnected';
  let canReconnect = true;
  let ownAttempt = false;
  let expiresAtMs = null;

  function snapshot() {
    return {
      ok: true, status, canReconnect, ownAttempt,
      paused: status !== 'connected',
      attemptId: ownAttempt ? attemptId : null,
      expiresAtMs,
      cutoffAtMs: status === 'connected' ? cutoffAtMs : null,
      serverAtMs: Date.now(),
    };
  }

  await context.route(endpoint, async route => {
    const request = route.request();
    const headers = {
      'Access-Control-Allow-Origin': 'http://127.0.0.1:4178',
      'Access-Control-Allow-Headers': 'authorization,content-type',
      'Cache-Control': 'no-store',
    };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    try {
      assert.equal(request.method(), 'POST');
      assert.equal(request.headers().authorization, 'Bearer synthetic-token');
      assert(!request.url().includes(testSecret));
      const input = request.postDataJSON();
      calls.push(input.action);
      let response;
      if (input.action === 'status') {
        response = snapshot();
      } else if (input.action === 'start') {
        assert(canReconnect && !ownAttempt, 'QR generation must require a deliberate, single request');
        assert.match(input.requestId, /^[a-f\d-]{36}$/i);
        assert.equal(Object.hasOwn(input, 'cutoffAtMs'), false, 'the operator cannot select the cutoff');
        ownAttempt = true;
        expiresAtMs = Date.now() + 120_000;
        status = 'qr_ready';
        response = snapshot();
      } else {
        assert.equal(input.action, 'qr');
        assert.equal(input.attemptId, attemptId);
        assert(ownAttempt);
        response = { ...snapshot(), qr: status === 'qr_ready' ? testSecret : null, qrExpiresAtMs: Date.now() + 25_000 };
      }
      await route.fulfill({ headers, json: response });
    } catch (error) {
      errors.push(error.message);
      await route.fulfill({ status: 400, headers, json: { ok: false } });
    }
  });

  const webErrors = [];
  const inspectRequest = req => {
    if (req.url().includes(testSecret) || (req.postData() || '').includes(testSecret)) webErrors.push('QR sent in a browser request');
  };
  const inspectConsole = msg => {
    if (msg.text().includes(testSecret)) webErrors.push('QR printed to browser console');
  };
  page.on('request', inspectRequest);
  page.on('console', inspectConsole);
  const panel = page.getByRole('region', { name: 'Conexión de WhatsApp' });
  const qr = panel.getByRole('img', { name: 'Código QR de WhatsApp Business' });
  const action = page.getByRole('button', { name: 'Reconectar WhatsApp', exact: true });
  try {
    if (enterFromInbox) {
      await page.goto('http://127.0.0.1:4178/communication-center/');
      await action.click();
      await page.getByRole('dialog').getByRole('button', { name: 'Generar código QR' }).waitFor();
      assert.equal(calls.includes('start'), false);
      await page.getByRole('button', { name: 'Cerrar reconexión' }).click();
      await page.getByRole('link', { name: 'Conexión de WhatsApp' }).click();
      await page.waitForURL(/\/settings\/system\/messaging\/?$/);
    } else {
      await page.reload();
    }
    await action.click();
    const dialog = page.getByRole('dialog');
    const generate = dialog.getByRole('button', { name: 'Generar código QR', exact: true });
    await generate.waitFor();
    assert.equal(calls.includes('start'), false);
    assert.equal(await dialog.locator('input[type=date], input[type=time], input[type=datetime-local]').count(), 0);
    await generate.click();
    await qr.waitFor();
    assert.equal(calls.filter(a => a === 'start').length, 1);
    assert.equal(await qr.evaluate(el => el.tagName.toLowerCase()), 'svg');
    assert.equal(await page.getByText(testSecret, { exact: true }).count(), 0);
    assert.equal(await page.evaluate(key => [sessionStorage, localStorage].some(store =>
      Object.keys(store).some(k => (store.getItem(k) || '').includes(key))), testSecret), false);

    status = 'connected';
    await qr.waitFor({ state: 'hidden', timeout: 18_000 });
    await panel.getByText(/9:00.*Aruba/).waitFor();
    // Cold reload must show current status and must not regenerate or recover the consumed QR.
    await page.reload();
    await panel.getByText(/9:00.*Aruba/).waitFor();
    assert.equal(await qr.count(), 0);
    assert.equal(calls.filter(a => a === 'start').length, 1);

    ownAttempt = false;
    status = 'qr_ready';
    const readsByOwner = calls.filter(a => a === 'qr').length;
    await page.reload();
    await panel.getByText('Otro operador está atendiendo la reconexión.').waitFor();
    assert.equal(calls.filter(a => a === 'qr').length, readsByOwner);
    assert.equal(await qr.count(), 0);
    assert.equal(await action.count(), 0);

    canReconnect = false;
    expiresAtMs = null;
    status = 'disconnected';
    await page.reload();
    await panel.getByText('Un operador autorizado puede volver a vincular la cuenta.').waitFor();
    const unauthorizedAction = await action.count() > 0 && await action.isEnabled();
    assert.equal(unauthorizedAction, false, 'operator without grant must not be able to start pairing');
    assert.deepEqual(errors, []);
    assert.deepEqual(webErrors, []);
  } finally {
    page.off('console', inspectConsole);
    page.off('request', inspectRequest);
    await context.unroute(endpoint);
  }
}

module.exports = { verifyOperatorReconnect };
