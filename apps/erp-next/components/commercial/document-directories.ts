'use client';

import { useEffect, useState } from 'react';
import { commercialRequest } from '@/lib/commercial-workspace';
import { getFirestoreDocument, listFirestoreCollection } from '@/lib/firebase/firestore-rest';
import { loadFirebaseWebSession, requireFirebaseWebSession } from '@/lib/firebase/session';
import type { LiveCrmClient, LiveCrmProperty } from '@/lib/live-crm';
import type { CatalogItem } from '@/lib/service-catalog';
import type { AppointmentSource } from './documents-types';

const propertyFields = ['active', 'clientId', 'name', 'address', 'zone', 'type'];
const indexLifetime = 60_000;

type RecordRef = { id: string; name?: string; active?: boolean };
function sorted<T extends RecordRef>(records: T[]) {
  return records.filter(record => record.active !== false)
    .sort((a, b) => (a.name || '').localeCompare(b.name || ''));
}

function assertOwner(uid: string) {
  if (!uid || loadFirebaseWebSession()?.uid !== uid) throw Error('Session changed. Reopen the document.');
}

// Keep only one short-lived index per directory in this tab. Sharing the in-flight
// request also covers reopening the editor while the remaining pages are arriving.
// The commercial writer still verifies the customer, current prices and stock.
function indexReader<T extends RecordRef>(collection: string, fieldPaths: string[]) {
  let cache: { uid: string; sessionExpiry: number; until: number; promise: Promise<T[]> } | undefined;
  return async (uid: string, force: boolean, first: (records: T[]) => void) => {
    const session = await requireFirebaseWebSession();
    assertOwner(uid);
    if (session.uid !== uid) throw Error('Session changed.');
    if (force || cache?.uid !== uid || cache.sessionExpiry !== session.expiresAt || cache.until <= Date.now()) {
      const promise = listFirestoreCollection<T>(collection, 1000, {
        expectedUid: uid, fieldPaths,
        onFirstPage(records) { assertOwner(uid); first(sorted(records)); },
      }).then(sorted);
      cache = { uid, sessionExpiry: session.expiresAt, until: Date.now() + indexLifetime, promise };
      const clear = () => { if (cache?.promise === promise) cache = undefined; };
      const timer = window.setTimeout(clear, indexLifetime);
      void promise.catch(() => { window.clearTimeout(timer); clear(); });
    }
    const records = await cache.promise;
    assertOwner(uid);
    return records;
  };
}

const customersIndex = indexReader<LiveCrmClient>('clients', [
  'active', 'name', 'company', 'legalName', 'companyName', 'displayName', 'billingName',
  'phone', 'phoneCountry', 'whatsapp', 'whatsappCountry', 'email',
]);
const catalogIndex = indexReader<CatalogItem>('services', [
  'active', 'name', 'sku', 'category', 'description', 'itemType', 'inventoryUse', 'inventoryUnit',
  'basePrice', 'pricingDefinition', 'serviceDefinition', 'durationMinutes', 'pricingRuleKind', 'bookingCode',
]);

async function readAppointment(uid: string, appointmentId: string) {
  const { source } = await commercialRequest<{ source: AppointmentSource }>(
    'get_appointment_source', { appointmentId }, undefined, uid,
  );
  if (source.appointmentId !== appointmentId) throw Error('Reopen the original appointment.');
  const [customer, property] = await Promise.all([
    getFirestoreDocument<LiveCrmClient>('clients', source.customerId),
    source.propertyId ? getFirestoreDocument<LiveCrmProperty>('properties', source.propertyId) : null,
  ]);
  assertOwner(uid);
  if (!customer || customer.id !== source.customerId) throw Error('Check the appointment customer in CRM.');
  if (source.propertyId && (!property || property.id !== source.propertyId || property.clientId !== source.customerId))
    throw Error('Check the appointment property in CRM.');
  return { source, customers: [customer], properties: property ? [property] : [] };
}

type DirectoryState = {
  uid: string;
  appointmentId: string;
  customers: LiveCrmClient[];
  properties: LiveCrmProperty[];
  catalog: CatalogItem[];
  source: AppointmentSource | null;
  error: string;
  loading: { customers: boolean; catalog: boolean; source: boolean };
};

function initial(uid: string, appointmentId: string): DirectoryState {
  return {
    uid, appointmentId, customers: [], catalog: [], properties: [], source: null, error: '',
    loading: { customers: !appointmentId, catalog: !appointmentId, source: !!appointmentId },
  };
}

type Sites = { uid: string; owner: string; rows: LiveCrmProperty[]; loading: boolean; error: string };

export function useDocumentDirectories(uid: string, appointmentId: string, customerId: string) {
  const [revision, reload] = useState(0);
  const [state, setState] = useState(() => initial(uid, appointmentId));
  const [sites, setSites] = useState<Sites | null>(null);
  const owner = appointmentId ? '' : customerId;

  useEffect(() => {
    let current = true;
    setState(initial(uid, appointmentId));
    const finish = (key: keyof DirectoryState['loading'], values: Partial<DirectoryState>, done = true) => {
      if (current) setState(old => ({ ...old, ...values, loading: { ...old.loading, [key]: !done } }));
    };
    if (appointmentId) {
      readAppointment(uid, appointmentId).then(
        result => finish('source', result),
        error => finish('source', { error: error instanceof Error ? error.message : 'Could not load the appointment.' }),
      );
    } else {
      customersIndex(uid, revision > 0, customers => finish('customers', { customers }, false)).then(
        customers => finish('customers', { customers }),
        () => finish('customers', { customers: [], error: 'Could not load customers. Refresh the directory.' }),
      );
      catalogIndex(uid, revision > 0, catalog => finish('catalog', { catalog }, false)).then(
        catalog => finish('catalog', { catalog }),
        () => finish('catalog', { catalog: [], error: 'Could not load the catalog. Refresh the directory.' }),
      );
    }
    return () => { current = false; };
  }, [uid, appointmentId, revision]);

  useEffect(() => {
    if (!owner) { setSites(null); return; }
    let current = true;
    setSites({ uid, owner, rows: [], loading: true, error: '' });
    listFirestoreCollection<LiveCrmProperty>('properties', 250, {
      expectedUid: uid, fieldPaths: propertyFields, whereEqual: { fieldPath: 'clientId', value: owner },
    }).then(records => {
      assertOwner(uid);
      const rows = sorted(records.filter(p => p.clientId === owner));
      if (current) setSites(previous => {
        const additions = previous?.uid === uid && previous.owner === owner ? previous.rows : [];
        return { uid, owner, rows: [...rows, ...additions.filter(p => !rows.some(row => row.id === p.id))], loading: false, error: '' };
      });
    }).catch(() => {
      if (current) setSites({ uid, owner, rows: [], loading: false, error: 'Could not load properties. Refresh the directory.' });
    });
    return () => { current = false; };
  }, [uid, owner, revision]);

  const active = state.uid === uid && state.appointmentId === appointmentId ? state : initial(uid, appointmentId);
  const selected = sites?.uid === uid && sites.owner === owner ? sites : null;
  return {
    customers: active.customers, catalog: active.catalog, source: active.source,
    properties: appointmentId ? active.properties : selected?.rows ?? [],
    loading: { ...active.loading, properties: !!owner && (selected?.loading ?? true) },
    error: active.error || selected?.error || '',
    refresh: () => reload(value => value + 1),
    addProperty(property: LiveCrmProperty) {
      assertOwner(uid);
      if (!owner || property.clientId !== owner || !property.id || property.active === false)
        throw Error('Check the new property and customer in CRM.');
      setSites(previous => previous?.uid === uid && previous.owner === owner
        ? { ...previous, rows: sorted([...previous.rows.filter(p => p.id !== property.id), property]) }
        : previous);
    },
  };
}
