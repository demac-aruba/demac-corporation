'use strict';

// Only the synthetic transaction engine is accepted here. No Firebase app,
// Firestore client or production reference is used to resolve any path.
const { TransactionalFirestore } = require('./test-support/transactionalFirestore');
const { Timestamp } = require('firebase-admin/firestore');

const versionPath = '__practice/version';

// Keep the result of a cold reload identical to an in-process read. Canonical
// stock operations can supply Date instances, and some optional fields are absent.
function persistent(value) {
  if (value === null || ['string', 'boolean'].includes(typeof value) || Number.isFinite(value)) return value;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Timestamp) return value.toDate().toISOString();
  if (Array.isArray(value)) return value.map(persistent);
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).map(([k, v]) => [k, persistent(v)]));
  }
  throw new TypeError('Non-serializable practice record');
}

function segment(id) {
  if (typeof id !== 'string' || !id || id === '.' || id === '..' || /[/\\\x00-\x1f]/.test(id)) {
    throw Object.assign(new Error('Referencia de prueba inválida.'), { code: 'invalid-argument', status: 400 });
  }
  return id;
}

class PracticeRef {
  constructor(db, path) {
    this.db = db;
    this.path = path;
    this.id = path.split('/').at(-1);
  }
  collection(name) { return this.db.collection(this.path + '/' + segment(name)); }
  snapshot(store) {
    const value = store.get(this.path);
    return { id: this.id, ref: this, exists: value !== undefined, data: () => structuredClone(value) };
  }
  async get() { return this.snapshot(this.db.store); }
}

function matches(value, operator, target) {
  if (operator === '==') return value === target;
  if (operator === '>=') return value >= target;
  if (operator === '<=') return value <= target;
  if (operator === '<') return value < target;
  if (operator === 'array-contains-any') return Array.isArray(value) && target.some(item => value.includes(item));
  throw new Error('Unsupported practice query');
}

class PracticeQuery {
  constructor(db, path, filters = [], sort = [], count = Infinity, cursor = null) {
    Object.assign(this, { db, path, filters, sort, count, cursor });
  }
  doc(id) { return this.db.doc(this.path + '/' + segment(id)); }
  where(field, op, value) {
    return new PracticeQuery(this.db, this.path, [...this.filters, [field, op, value]], this.sort, this.count, this.cursor);
  }
  orderBy(field, direction = 'asc') {
    return new PracticeQuery(this.db, this.path, this.filters, [...this.sort, [String(field), direction]], this.count, this.cursor);
  }
  limit(n) { return new PracticeQuery(this.db, this.path, this.filters, this.sort, n, this.cursor); }
  startAfter(...values) { return new PracticeQuery(this.db, this.path, this.filters, this.sort, this.count, values); }
  snapshot(store) {
    const prefix = this.path + '/';
    const sort = [...this.sort];
    if (!sort.some(([key]) => key === '__name__')) sort.push(['__name__', sort.at(-1)?.[1] || 'asc']);
    const compare = (a, b) => {
      for (let i = 0; i < b.length; i++) {
        const difference = a[i] < b[i] ? -1 : a[i] > b[i] ? 1 : 0;
        if (difference) return sort[i][1] === 'desc' ? -difference : difference;
      }
      return 0;
    };
    const rows = [];
    for (const [path, value] of store) {
      if (!path.startsWith(prefix) || path.includes('/', prefix.length)) continue;
      if (!this.filters.every(([key, op, target]) => matches(value[key], op, target))) continue;
      const keys = sort.map(([key]) => key === '__name__' ? path.slice(prefix.length) : value[key]);
      if (keys.includes(undefined) || (this.cursor && compare(keys, this.cursor) <= 0)) continue;
      rows.push({ keys, path });
    }
    rows.sort((a, b) => compare(a.keys, b.keys));
    const docs = rows.slice(0, this.count).map(row => this.db.doc(row.path).snapshot(store));
    return { docs, size: docs.length, empty: !docs.length };
  }
  async get() { return this.snapshot(this.db.store); }
}

class PracticeStore extends TransactionalFirestore {
  constructor(seed = {}) { super(persistent(seed)); }
  collection(path) {
    const parts = path.split('/').map(segment);
    if (parts.length % 2 !== 1 || parts[0] === '__practice') throw new Error('Invalid practice collection');
    return new PracticeQuery(this, path);
  }
  doc(path) {
    const parts = path.split('/').map(segment);
    if (parts.length % 2 !== 0 || parts[0] === '__practice') throw new Error('Invalid practice document');
    return new PracticeRef(this, path);
  }
  write(path, value) {
    super.write(path, persistent(value));
    this.store.set(versionPath, Math.max(Date.now(), this.store.get(versionPath) || 0) + 1);
  }
  async runTransaction(fn, options = {}) {
    return super.runTransaction(async tx => {
      // Practice snapshots only retain the current version. Any intervening
      // write invalidates a report cursor instead of mixing two periods.
      const changedAt = this.store.get(versionPath) || 0;
      const asOf = Math.max(Date.now(), changedAt);
      if (options.readTime && (options.readTime.toMillis() < changedAt || options.readTime.toMillis() > asOf)) {
        throw Object.assign(new Error('Practice snapshot expired'), { code: 9 });
      }
      const readTime = options.readTime || Timestamp.fromMillis(asOf);
      const get = async ref => ({ ...await tx.get(ref), readTime });
      const getAll = (...refs) => {
        const mask = Array.isArray(refs.at(-1)?.fieldMask) ? refs.pop().fieldMask : null;
        return Promise.all(refs.map(async ref => {
          const doc = await get(ref);
          if (!mask || !doc.exists) return doc;
          // Account reconciliation requests a projection of top-level fields.
          const fields = Object.entries(doc.data()).filter(([key]) => mask.includes(key));
          return { ...doc, data: () => structuredClone(Object.fromEntries(fields)) };
        }));
      };
      let dirty = false;
      const stage = op => (ref, value, opts) => {
        if (options.readOnly || !(ref instanceof PracticeRef) || ref.db !== this) throw new Error('Invalid practice write');
        dirty = true;
        if (op === 'delete') tx.delete(ref);
        else tx[op](ref, persistent(value), opts);
      };
      const result = await fn({ get, getAll, create: stage('create'), update: stage('update'), set: stage('set'), delete: stage('delete') });
      if (dirty) tx.set({ path: versionPath }, Math.max(asOf, Date.now()) + 1);
      return result;
    });
  }
}

module.exports = { PracticeStore };
