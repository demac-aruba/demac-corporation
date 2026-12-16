'use strict';

const { PracticeStore } = require('./commercialPracticeStore');
const { createCommercialWorkspace } = require('./commercialWorkspace');
const { createInventoryApi } = require('./inventoryAuthority');
const { createServiceCatalogEditing } = require('./serviceCatalogEditing');
const { arubaDate } = require('./commercialSalesTax');

const uid = 'demo-office';
const catalogActions = new Set(['list_managed_catalog', 'save_catalog_item', 'save_catalog_item_with_policy']);
const directory = new Set([
  'clients', 'properties', 'services', 'staffProfiles', 'vans', 'dailyVanAssignments',
  'vanMaintenanceLogs', 'staffAbsences', 'vanHalfDaySchedules', 'calendarClosures', 'businessSettings',
]);

function reject() {
  throw Object.assign(new Error('Esta operación no está disponible en las pruebas.'), {
    status: 400, code: 'invalid-argument',
  });
}

// The outer service authenticates the real administrator. Only a synthetic
// identity and records from the isolated in-memory store can reach the writers.
function createPracticeDomain({ db, day = arubaDate() }) {
  if (!(db instanceof PracticeStore)) throw new TypeError('PracticeStore required');
  const clock = () => day === arubaDate() ? new Date() : new Date(day + 'T12:00:00-04:00');
  const commercial = createCommercialWorkspace({
    db, clock, getConfig: () => ({ enabled: true, startDate: '2026-01-01' }),
  });
  const inventory = createInventoryApi({ db, commercialEnabled: true, verifyIdToken: reject });
  const catalog = createServiceCatalogEditing({ db, clock, commercialEnabled: () => true });

  return async function run(channel, payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) reject();
    const profile = db.read('users/' + uid);
    if (profile?.role !== 'admin' || profile.active !== true) {
      throw Object.assign(new Error('Revisa el perfil de pruebas.'), { code: 'permission-denied', status: 403 });
    }
    if (channel === 'directory') {
      const { collection, id } = payload;
      if (!directory.has(collection)) reject();
      const records = db.collection(collection);
      const project = doc => doc.exists ? { ...doc.data(), id: doc.id } : null;
      if (id !== undefined) return project(await records.doc(id).get());
      return (await records.get()).docs.map(project);
    }
    const { action, data = {}, requestId } = payload;
    if (typeof action !== 'string' || !data || typeof data !== 'object' || Array.isArray(data)) reject();
    if (channel === 'commercial') return commercial.execute(uid, { action, data, requestId });
    if (channel === 'inventory') {
      return inventory.execute({ action, data, actor: { uid, role: profile.role, name: profile.name || uid } });
    }
    if (channel === 'office' && catalogActions.has(action)) return catalog.execute({ action, data, uid });
    reject();
  };
}

module.exports = { createPracticeDomain };
