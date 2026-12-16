'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { gzipSync, gunzipSync } = require('node:zlib');
const { arubaDate } = require('./commercialSalesTax');
const { practiceSeed } = require('./commercialPracticeSeed');
const { PracticeStore } = require('./commercialPracticeStore');
const { createPracticeDomain } = require('./commercialPracticeDomain');

const origins = new Set(['https://demac-aruba.com', 'https://www.demac-aruba.com']);
const administrators = new Set(['admin', 'owner', 'superadmin', 'super_admin']);
const channels = new Set(['open', 'reset', 'commercial', 'office', 'inventory', 'directory']);
const requestLimit = 128 * 1024;
const snapshotLimit = 4 * 1024 * 1024;
const encodedLimit = 850 * 1024; // Leave room for Firestore metadata within one document.
const generationPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const digest = text => createHash('sha256').update(text).digest('hex');
const record = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;

class PracticeError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function validJson(value, depth = 0) {
  if (depth > 24) return false;
  if (value === null || typeof value === 'boolean' || typeof value === 'string' || Number.isFinite(value)) return true;
  if (Array.isArray(value)) return value.every(item => validJson(item, depth + 1));
  return record(value) && Object.keys(value).every(key =>
    !['__proto__', 'prototype', 'constructor'].includes(key) && validJson(value[key], depth + 1));
}

function validateRequest(req) {
  const body = req.body;
  if (!/^application\/json(?:;|$)/i.test(req.get('content-type') || '') || !record(body) ||
      !channels.has(body.channel) || Object.keys(body).some(k => !['channel', 'generation', 'payload'].includes(k)) ||
      (body.payload !== undefined && !record(body.payload)) ||
      (body.channel === 'open' ? body.generation !== undefined :
        typeof body.generation !== 'string' || !generationPattern.test(body.generation)) ||
      (body.channel === 'reset' && body.payload?.confirm !== 'REINICIAR')) {
    throw new PracticeError(400, 'invalid-argument', 'Revisa la solicitud de prueba.');
  }
  if (req.rawBody?.length > requestLimit || !validJson(body) || Buffer.byteLength(JSON.stringify(body)) > requestLimit) {
    throw new PracticeError(413, 'invalid-payload', 'Los datos de prueba no son válidos o exceden el límite.');
  }
}

function encode(owner, generation, rows) {
  const json = JSON.stringify(rows);
  const full = new PracticeError(429, 'practice-full', 'Se llenó el espacio de pruebas. Guarda los reportes y reinicia las pruebas.');
  if (Buffer.byteLength(json) > snapshotLimit) throw full;
  const content = gzipSync(json).toString('base64');
  if (content.length > encodedLimit) throw full;
  return { format: 1, generation, content, checksum: digest(owner + generation + content), updatedAt: new Date().toISOString() };
}

function decode(owner, state) {
  try {
    if (state.format !== 1 || typeof state.content !== 'string' || state.content.length > encodedLimit ||
        !generationPattern.test(state.generation) || state.checksum !== digest(owner + state.generation + state.content)) {
      throw new Error();
    }
    const rows = JSON.parse(gunzipSync(Buffer.from(state.content, 'base64'), { maxOutputLength: snapshotLimit }).toString('utf8'));
    if (!record(rows) || !record(rows['users/demo-office'])) throw new Error();
    return rows;
  } catch {
    throw new PracticeError(409, 'practice-invalid', 'No se pudo verificar la práctica anterior. No se reemplazaron sus datos.');
  }
}

// Only errors produced inside the synthetic domain are eligible for the domain's
// client-facing validation messages. Never pass raw Auth, Firestore or codec errors.
function validationError(error) {
  const statuses = { 'invalid-argument': 400, 'permission-denied': 403, 'not-found': 404,
    'already-exists': 409, 'failed-precondition': 409, aborted: 409, 'resource-exhausted': 429 };
  const status = Object.hasOwn(statuses, error.code) ? statuses[error.code] :
    [400, 403, 404, 409, 422].includes(error.status) ? error.status :
    ['InventoryAuthorityError', 'InventoryProductStockAuthorityError', 'CommercialSalesAuthorityError'].includes(error.name) ? 409 : 0;
  if (status && typeof error.code === 'string' && /^[a-z][a-z0-9_-]{1,80}$/.test(error.code) &&
      typeof error.message === 'string' && error.message.length <= 600) {
    return new PracticeError(status, error.code, error.message);
  }
  if (error.code === 9) return new PracticeError(409, 'aborted', 'Los datos cambiaron. Genera el reporte de nuevo.');
  return new PracticeError(500, 'unavailable', 'No se pudo completar la operación de prueba.');
}

async function execute(db, uid, { channel, generation, payload = {} }) {
  const owner = digest(uid);
  const profile = db.collection('users').doc(uid);
  const session = db.collection('commercialPracticeSessionsV1').doc(owner);
  const day = arubaDate();

  // The outer database only sees these two fixed references. A retry rereads
  // both the profile and the complete snapshot, including its replay records.
  return db.runTransaction(async tx => {
    const user = (await tx.get(profile)).data();
    const role = typeof user?.role === 'string' ? user.role.trim().toLowerCase().replace(/[\s-]+/g, '_') : '';
    if (user?.active !== true || !administrators.has(role)) {
      throw new PracticeError(403, 'permission-denied', 'Se necesita una cuenta activa de administración.');
    }
    const current = (await tx.get(session)).data();
    if (channel !== 'open' && current?.generation !== generation) {
      throw new PracticeError(409, 'stale-generation', 'La práctica cambió. Vuelve a abrirla para continuar.');
    }
    if (!current || channel === 'reset') {
      const next = randomUUID();
      tx.set(session, encode(owner, next, practiceSeed(day)));
      return { generation: next, data: {} };
    }
    const rows = decode(owner, current);
    if (channel === 'open') return { generation: current.generation, data: {} };

    const practice = new PracticeStore(rows);
    const before = practice.revision;
    let data;
    try {
      data = await createPracticeDomain({ db: practice, day })(channel, payload);
    } catch (error) {
      throw validationError(error);
    }
    if (practice.revision !== before) tx.set(session, encode(owner, generation, Object.fromEntries(practice.store)));
    return { generation, data };
  });
}

function createPracticeHandler({ db, verifyIdToken }) {
  return async (req, res) => {
    const reject = (status, code, message) => res.status(status).json({ ok: false, error: { code, message } });
    res.set('Cache-Control', 'private, no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Vary', 'Origin');
    const origin = req.get('origin');
    if (!origins.has(origin)) return reject(403, 'origin-denied', 'Origen no autorizado.');
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.status(204).send('');
    if (req.method !== 'POST') return reject(405, 'method-not-allowed', 'Usa POST.');
    const token = /^Bearer (\S+)$/i.exec(req.get('authorization') || '')?.[1];
    let uid;
    try {
      if (token) uid = (await verifyIdToken(token, true)).uid;
    } catch {
      return reject(401, 'unauthenticated', 'La sesión de DEMAC expiró.');
    }
    if (typeof uid !== 'string' || !uid || uid.length > 128 || /[/\\\x00-\x1f]/.test(uid) ||
        uid === '.' || uid === '..' || /^__.*__$/.test(uid) || Buffer.from(uid).toString() !== uid) {
      return reject(401, 'unauthenticated', 'Inicia sesión en DEMAC.');
    }
    try {
      validateRequest(req);
      const result = await execute(db, uid, req.body);
      return res.json({ ok: true, ...result });
    } catch (error) {
      if (error instanceof PracticeError) return reject(error.status, error.code, error.message);
      return reject(500, 'unavailable', 'No se pudo confirmar el resultado. Vuelve a consultar la práctica.');
    }
  };
}

module.exports = { createPracticeHandler };
