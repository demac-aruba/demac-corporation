'use strict';

const { timingSafeEqual } = require('node:crypto');
const { getAuth } = require('firebase-admin/auth');
const { FieldValue, getFirestore } = require('firebase-admin/firestore');
const { defineSecret } = require('firebase-functions/params');
const { onRequest } = require('firebase-functions/v2/https');
const { createReconnectControl, ReconnectError } = require('./whatsappReconnectControlService');

const bridgeToken = defineSecret('WACLI_BRIDGE_TOKEN');
const qrEncryptionKey = defineSecret('WHATSAPP_RECONNECT_QR_KEY');
const erpOrigins = new Set(['https://demac-aruba.com', 'https://www.demac-aruba.com']);
const options = { region: 'us-central1', memory: '256MiB', maxInstances: 3, timeoutSeconds: 20 };

function control() {
  return createReconnectControl({
    db: getFirestore(), serverTimestamp: () => FieldValue.serverTimestamp(),
    expectedAccount: process.env.WACLI_EXPECTED_ACCOUNT, qrKey: () => qrEncryptionKey.value(),
  });
}

function bearer(req) {
  const header = String(req.headers?.authorization || '');
  const token = /^Bearer (\S{1,5500})$/i.exec(header)?.[1];
  if (!token) throw new ReconnectError(401, 'Autenticación requerida.');
  return token;
}

function bridgeAuthenticated(token) {
  const actual = Buffer.from(token), expected = Buffer.from(bridgeToken.value() || '');
  return expected.length > 0 && actual.length === expected.length && timingSafeEqual(actual, expected);
}

function handler(forOperator) {
  return async (req, res) => {
    res.set('Cache-Control', 'private, no-store, max-age=0');
    res.set('X-Content-Type-Options', 'nosniff');
    const origin = req.headers?.origin;
    if (origin && (!forOperator || !erpOrigins.has(origin))) return res.status(403).json({ error: 'Origen no autorizado.' });
    if (forOperator) {
      if (origin) res.set('Access-Control-Allow-Origin', origin);
      res.set('Vary', 'Origin');
      res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
      if (req.method === 'OPTIONS') return res.status(204).send('');
    }
    try {
      if (req.method !== 'POST') throw new ReconnectError(405, 'Usa POST.');
      if (process.env.WHATSAPP_RECONNECT_ENABLED !== 'true') throw new ReconnectError(503, 'La reconexión de WhatsApp aún no está habilitada.');
      if (!req.is('application/json') || !req.body || typeof req.body !== 'object' || Array.isArray(req.body) ||
          (req.rawBody?.length || 0) > 8192 || Object.hasOwn(req.body, 'uid')) {
        throw new ReconnectError(400, 'Solicitud inválida.');
      }
      const token = bearer(req);
      if (!forOperator) {
        if (!bridgeAuthenticated(token)) throw new ReconnectError(401, 'Conector no autorizado.');
        return res.status(200).json(await control().bridge(req.body));
      }
      let decoded;
      try { decoded = await getAuth().verifyIdToken(token, true); }
      catch { throw new ReconnectError(401, 'Inicia sesión en el ERP.'); }
      return res.status(200).json(await control().operator({ ...req.body, uid: decoded.uid }));
    } catch (error) {
      // QR bytes and bearer tokens must never reach error responses or application logs.
      const known = error instanceof ReconnectError;
      return res.status(known ? error.status : 503).json({ error: known ? error.message : 'La reconexión no pudo verificarse.' });
    }
  };
}

exports.whatsappReconnectOperator = onRequest({ ...options, secrets: [qrEncryptionKey] }, handler(true));
exports.wacliReconnectBridge = onRequest({ ...options, secrets: [bridgeToken, qrEncryptionKey] }, handler(false));
