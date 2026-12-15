'use strict';
const { allowedOrigin } = require('./messageCopySettingsHttp');
const { createCommercialWorkspace } = require('./commercialWorkspace');
const STATUS = Object.freeze({
  'invalid-argument': 400,
  unauthenticated: 401,
  'permission-denied': 403,
  'not-found': 404,
  'already-exists': 409,
  'failed-precondition': 409,
  aborted: 409,
  'resource-exhausted': 429,
  'module-disabled': 503,
});
const bodyLimitBytes = 96 * 1024;

function createCommercialWorkspaceHandler({ db, verifyIdToken, getConfig }) {
  const service = createCommercialWorkspace({ db, getConfig });
  return async (req, res) => {
    function reject(status, code, message) {
      return res.status(status).json({ ok: false, error: { code, message } });
    }
    res.set('Cache-Control', 'private, no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Vary', 'Origin');
    const origin = req.get('origin');
    if (origin && !allowedOrigin(origin)) return reject(403, 'origin-denied', 'Origen no autorizado.');
    if (origin) res.set('Access-Control-Allow-Origin', origin);
    res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.status(204).send('');
    if (req.method !== 'POST') return reject(405, 'method-not-allowed', 'Usa POST.');
    const token = /^Bearer (\S+)$/i.exec(req.get('authorization') || '')?.[1];
    if (!token) return reject(401, 'unauthenticated', 'Inicia sesión en DEMAC.');
    let uid;
    try {
      uid = (await verifyIdToken(token, true)).uid;
    } catch {
      return reject(401, 'unauthenticated', 'La sesión de DEMAC expiró.');
    }
    if (!uid) return reject(401, 'unauthenticated', 'Sesión de DEMAC inválida.');
    if (
      !/^application\/json(?:;|$)/i.test(req.get('content-type') || '') ||
      !req.body ||
      req.rawBody?.length > bodyLimitBytes ||
      Buffer.byteLength(JSON.stringify(req.body)) > bodyLimitBytes
    )
      return reject(400, 'invalid-argument', 'Solicitud JSON inválida o demasiado grande.');
    try {
      return res.json({ ok: true, data: await service.execute(uid, req.body) });
    } catch (error) {
      if (Object.hasOwn(STATUS, error.code)) return reject(STATUS[error.code], error.code, error.message);
      // These domain validators own their messages. Infrastructure and provider
      // exceptions have no matching status/code and never expose their details.
      if ([400, 403, 404, 409, 422].includes(error.status) && /^[a-z][a-z0-9_-]{1,80}$/.test(error.code || '')) {
        return reject(error.status, error.code, error.message);
      }
      if (/^service_pricing_[a-z_]+$/.test(error.code || ''))
        return reject(409, error.code, 'Revisa la tarifa vigente, la capacidad y la moneda del artículo.');
      if (
        [
          'CommercialSalesAuthorityError',
          'InventoryAuthorityError',
          'InventoryProductStockAuthorityError',
        ].includes(error.name)
      )
        return reject(
          409,
          'stock-conflict',
          'El inventario o la reserva cambió. Revisa la ubicación y la disponibilidad.',
        );
      return reject(
        500,
        'unavailable',
        'No se pudo confirmar la operación. Vuelve a consultar con la misma referencia.',
      );
    }
  };
}
module.exports = { createCommercialWorkspaceHandler };
