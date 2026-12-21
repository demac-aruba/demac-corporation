'use strict';

const { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } = require('node:crypto');
const { role } = require('./performanceTelemetryService');
const { reconnectDispatchRef } = require('./whatsappReconnectDispatch');

const SESSION_MS = 120_000;
const QR_MS = 20_000;
const FRESH_MS = 60_000;
const HEARTBEAT_MS = 12_000;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const READ_ROLES = new Set(['super_admin', 'operations', 'office_operator']);

class ReconnectError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function fail(status, message) { throw new ReconnectError(status, message); }

function isUuid(value) {
  return typeof value === 'string' && UUID.test(value);
}

function usesOnly(input, keys) {
  if (Object.keys(input).some(key => !keys.includes(key))) fail(400, 'Parámetros no admitidos.');
}

function asMs(value) {
  return value?.toMillis?.() ?? (value instanceof Date ? value.getTime() : null);
}

function activeAttempt(gate, now) {
  return ['connecting', 'qr_ready'].includes(gate.status) && gate.expiresAtMs > now;
}

function fresh(ms, now) {
  return Number.isFinite(ms) && ms <= now && now - ms < FRESH_MS;
}

function accountDigits(value) {
  return typeof value === 'string' ? /^(\d{8,15})(?:@s\.whatsapp\.net)?$/.exec(value)?.[1] : undefined;
}

function encryptionKey(secret) {
  const key = Buffer.from(secret || '', 'base64');
  if (key.length !== 32 || key.toString('base64') !== secret) fail(503, 'El acceso temporal al QR no está configurado.');
  return key;
}

function associatedData({ attemptId, seq, expiresAtMs }) {
  return Buffer.from(JSON.stringify([attemptId, seq, expiresAtMs]));
}

function protectQr(qr, identity, secret) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(secret), iv);
  cipher.setAAD(associatedData(identity));
  const ciphertext = Buffer.concat([cipher.update(qr, 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') };
}

function revealQr(record, secret) {
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(secret), Buffer.from(record.iv, 'base64'));
  decipher.setAAD(associatedData(record));
  decipher.setAuthTag(Buffer.from(record.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(record.ciphertext, 'base64')), decipher.final()]).toString('utf8');
}

function createReconnectControl({ db, now = Date.now, serverTimestamp, expectedAccount, qrKey }) {
  const gateRef = reconnectDispatchRef(db);
  const heartbeatRef = db.collection('whatsappReconnectControl').doc('bridge');
  const qrRef = db.collection('whatsappReconnectEphemeral').doc('current');
  const audit = db.collection('whatsappReconnectAudit');

  function view(gate, heartbeat, uid, allowed, at) {
    const isOwner = gate.ownerUid === uid && !!gate.attemptId;
    const expired = ['connecting','qr_ready'].includes(gate.status) && !activeAttempt(gate, at);
    let status = expired ? 'expired' : gate.status || 'unknown';
    if (status === 'qr_ready' && !(gate.qrExpiresAtMs > at)) status = 'connecting';
    if (!fresh(heartbeat.lastSeenAtMs, at) || (status === 'connected' && !fresh(heartbeat.lastLiveAtMs, at))) status = 'unknown';
    return {
      ok: true, status, paused: gate.paused === true, canReconnect: allowed,
      ownAttempt: isOwner && activeAttempt(gate, at), attemptId: isOwner ? gate.attemptId : null,
      expiresAtMs: isOwner ? gate.expiresAtMs : null,
      cutoffAtMs: asMs(gate.effectiveFrom), serverAtMs: at,
    };
  }

  async function operator({ uid, ...input }) {
    if (typeof uid !== 'string' || !uid || uid.length > 128 || uid.includes('/')) fail(401, 'Inicia sesión en el ERP.');
    const { action } = input;
    if (!['status','start','qr'].includes(action)) fail(400, 'Acción desconocida.');
    usesOnly(input, action === 'start' ? ['action','requestId'] : action === 'qr' ? ['action','attemptId'] : ['action']);
    if (action === 'start' && !isUuid(input.requestId)) fail(400, 'Solicitud inválida.');
    if (action === 'qr' && !isUuid(input.attemptId)) fail(400, 'Intento inválido.');
    const userRef = db.collection('users').doc(uid);
    const attemptId = randomUUID();
    const replayRef = action === 'start'
      ? audit.doc('request-' + createHash('sha256').update(uid + '\0' + input.requestId).digest('hex')) : null;

    return db.runTransaction(async tx => {
      const at = now();
      const [userSnap, gateSnap, heartbeatSnap] = await Promise.all([tx.get(userRef), tx.get(gateRef), tx.get(heartbeatRef)]);
      const user = userSnap.data(), gate = gateSnap.data() || {}, heartbeat = heartbeatSnap.data() || {};
      const userRole = role(user?.role);
      if (user?.active !== true || !READ_ROLES.has(userRole)) fail(403, 'Sin acceso al monitor de mensajería.');
      const allowed = userRole === 'super_admin' || user.canReconnectWhatsapp === true;
      if (action === 'status') return view(gate, heartbeat, uid, allowed, at);
      if (!allowed) fail(403, 'Tu usuario requiere permiso para reconectar WhatsApp.');
      if (action === 'qr') {
        if (gate.ownerUid !== uid || gate.attemptId !== input.attemptId) fail(403, 'Este intento pertenece a otro operador.');
        const result = { ...view(gate, heartbeat, uid, allowed, at), qr: null, qrExpiresAtMs: null };
        if (result.status !== 'qr_ready') return result;
        const record = (await tx.get(qrRef)).data();
        if (record?.attemptId === gate.attemptId && record.seq === gate.seq && record.expiresAtMs > at) {
          result.qr = revealQr(record, qrKey());
          result.qrExpiresAtMs = record.expiresAtMs;
        }
        return result;
      }

      if ((await tx.get(replayRef)).exists) return view(gate, heartbeat, uid, allowed, at);
      if (!fresh(heartbeat.lastSeenAtMs, at) || !gate.status) fail(409, 'Espera a que el conector confirme su estado.');
      if (activeAttempt(gate, at)) {
        if (gate.ownerUid !== uid) fail(409, 'Otro operador está reconectando WhatsApp.');
        tx.set(replayRef, { event: 'joined', attemptId: gate.attemptId, uid, at: serverTimestamp() });
        return view(gate, heartbeat, uid, allowed, at);
      }
      if (gate.paused !== true) fail(409, 'WhatsApp ya está conectado.');
      if (!['disconnected','failed','expired','connecting','qr_ready'].includes(gate.status)) fail(409, 'Espera la verificación del conector.');
      const changes = { status: 'connecting', paused: true, reason: null, attemptId, ownerUid: uid, revision: attemptId,
        expiresAtMs: at + SESSION_MS, qrExpiresAtMs: null, seq: 0 };
      tx.set(gateRef, changes, { merge: true });
      tx.delete(qrRef);
      tx.set(replayRef, { event: 'requested', attemptId, uid, at: serverTimestamp() });
      return view({ ...gate, ...changes }, heartbeat, uid, true, at);
    });
  }

  async function bridge(input) {
    const { action, attemptId, connectionId, revision } = input;
    const fields = {
      preflight: ['action','account'],
      poll: ['action','live','account','connectionId','revision'],
      disconnected: ['action','revision','connectionId'],
      qr: ['action','attemptId','seq','qr','revision'],
      connected: ['action','attemptId','account','connectionId','revision'],
      failed: ['action','attemptId','revision'],
    };
    if (typeof action !== 'string' || !Object.hasOwn(fields, action)) fail(400, 'Acción desconocida.');
    usesOnly(input, fields[action]);
    if ('revision' in input && revision !== null && !isUuid(revision)) fail(400, 'Revisión inválida.');
    if (action === 'poll' && 'live' in input && typeof input.live !== 'boolean') fail(400, 'Comprobación inválida.');
    if (['connected','failed','qr'].includes(action) && !isUuid(attemptId)) fail(400, 'Intento inválido.');
    const liveProof = action === 'connected' || (action === 'poll' && input.live === true);
    if (liveProof && !isUuid(connectionId)) fail(400, 'Conexión inválida.');
    if (action === 'qr' && (!Number.isSafeInteger(input.seq) || input.seq <= 0 ||
        typeof input.qr !== 'string' || !/^[!-~]{8,2048}$/.test(input.qr))) fail(400, 'Código inválido.');
    if (!/^\d{8,15}$/.test(expectedAccount)) fail(503, 'Falta configurar la cuenta corporativa.');
    if (action === 'preflight') {
      if (accountDigits(input.account) !== expectedAccount) fail(409, 'La cuenta corporativa no coincide.');
      encryptionKey(qrKey());
      return { ok: true, protocol: 1 };
    }
    const verified = liveProof && accountDigits(input.account) === expectedAccount;
    const eventId = randomUUID();
    return db.runTransaction(async tx => {
      const at = now();
      // A single BatchGet starts the transaction and returns both snapshots.
      // Separate get() calls serialize while the SDK waits for the transaction ID.
      const [snap, pulse] = await tx.getAll(gateRef, heartbeatRef);
      const gate = snap.data() || {}, heartbeat = pulse.data() || {};
      const response = state => ({
        ok: true, attemptId: activeAttempt(state, at) ? state.attemptId : null,
        command: activeAttempt(state, at) ? 'reconnect' : 'idle',
        expiresAtMs: activeAttempt(state, at) ? state.expiresAtMs : null,
        paused: state.paused !== false || state.status !== 'connected',
        revision: state.revision || null, connectionId: state.connectionId || null,
      });
      const heartbeatPatch = {};
      if (!heartbeat.lastSeenAtMs || at - heartbeat.lastSeenAtMs >= HEARTBEAT_MS) heartbeatPatch.lastSeenAtMs = at;
      const sameRevision = (revision ?? null) === (gate.revision ?? null);
      if (verified && sameRevision && (!heartbeat.lastLiveAtMs || at - heartbeat.lastLiveAtMs >= HEARTBEAT_MS)) heartbeatPatch.lastLiveAtMs = at;
      if (Object.keys(heartbeatPatch).length) tx.set(heartbeatRef, heartbeatPatch, { merge: true });
      const setState = (changes, event, associatedAttempt = false) => {
        tx.set(gateRef, changes, { merge: true });
        if (event) {
          tx.set(audit.doc(event + '-' + eventId), {
            event, at: serverTimestamp(),
            attemptId: associatedAttempt ? gate.attemptId : null,
            actorUid: associatedAttempt ? gate.ownerUid : null,
          });
        }
        return response({ ...gate, ...changes });
      };
      const offline = action === 'disconnected' || (action === 'poll' && input.live === false) || (liveProof && !verified);
      if (!sameRevision && !['qr','failed'].includes(action)) return { ...response(gate), paused: true };
      // Enroll on the bridge's first handshake. Until the next observation identifies
      // the corporate account, outbound pollers see a closed gate and a stable revision.
      if (!snap.exists && action === 'poll' && !('live' in input)) {
        return setState({ status: 'unknown', paused: true, revision: eventId }, 'enrolled');
      }
      if (['connecting', 'qr_ready'].includes(gate.status) && !activeAttempt(gate, at)) {
        tx.delete(qrRef);
        return setState({ status: 'expired', paused: true, revision: eventId, qrExpiresAtMs: null }, 'expired', true);
      }
      if (action === 'connected' && (attemptId !== gate.attemptId || !activeAttempt(gate, at))) return response(gate);
      if (offline) {
        if (liveProof && gate.status === 'failed' && gate.reason === 'account_mismatch') return response(gate);
        if (activeAttempt(gate, at) && !liveProof) return response(gate);
        if (gate.paused === true && gate.status !== 'unknown' && !liveProof) return response(gate);
        tx.delete(qrRef);
        return setState({ status: liveProof ? 'failed' : 'disconnected', paused: true, revision: eventId,
          qrExpiresAtMs: null, reason: liveProof ? 'account_mismatch' : null,
          ...(!activeAttempt(gate, at) ? { attemptId: null, ownerUid: null, expiresAtMs: null } : {}) },
        liveProof ? 'account_rejected' : 'disconnected', activeAttempt(gate, at));
      }
      if (action === 'poll' && gate.status === 'qr_ready' && gate.qrExpiresAtMs <= at) {
        tx.delete(qrRef);
        return setState({ status: 'connecting', qrExpiresAtMs: null });
      }
      if (action === 'poll' && !liveProof) return response(gate);
      if (action === 'qr' || action === 'failed' || action === 'connected') {
        if (attemptId !== gate.attemptId || !activeAttempt(gate, at)) return response(gate);
        if (action === 'qr') {
          if (input.seq <= gate.seq) return response(gate);
          const expiresAtMs = Math.min(at + QR_MS, gate.expiresAtMs);
          const identity = { attemptId, seq: input.seq, expiresAtMs };
          tx.set(qrRef, { ...identity, ...protectQr(input.qr, identity, qrKey()), expiresAt: new Date(expiresAtMs) });
          return setState({ status: 'qr_ready', seq: input.seq, qrExpiresAtMs: expiresAtMs });
        }
        if (action === 'failed') {
          tx.delete(qrRef);
          return setState({ status: 'failed', paused: true, revision: eventId, qrExpiresAtMs: null }, 'failed', true);
        }
      }
      if (liveProof) {
        // A generic live poll cannot complete a pairing that's awaiting its explicit proof.
        if (action === 'poll' && gate.ownerUid && ['connecting','qr_ready','failed','expired'].includes(gate.status)) return response(gate);
        const sameConnection = connectionId === gate.connectionId;
        if (action === 'poll' && sameConnection && gate.paused) return response(gate);
        if (sameConnection && gate.status === 'connected' && fresh(heartbeat.lastLiveAtMs, at)) return response(gate);
        tx.delete(qrRef);
        const manual = action === 'connected';
        return setState({ status: 'connected', paused: false, effectiveFrom: serverTimestamp(),
          generation: manual ? attemptId : eventId, connectionId, revision: eventId, qrExpiresAtMs: null,
          ...(!manual ? { attemptId: null, ownerUid: null, expiresAtMs: null } : {}) },
        manual ? 'reconnected' : 'connection_verified', manual);
      }
      return response(gate);
    });
  }

  return { operator, bridge };
}

module.exports = { QR_MS, SESSION_MS, FRESH_MS, ReconnectError, createReconnectControl };
