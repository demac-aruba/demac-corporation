'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { CreateShortcut } from './create-shortcut';
import { canCreateCatalogItem } from '@/lib/sidebar-navigation';
import { commercialRequest, commercialWorkspaceEnabled } from '@/lib/commercial-workspace';
import { buildPolicyWrite, draftFromPolicy, type CatalogPolicy, type RuleDraft } from '@/lib/catalog-allocation';
import { isMeterUnit, isPieceUnit } from '../../../functions/inventoryUnits.js';
import { officeBookingOutcomeUnknown } from '@/lib/office-booking-authority';
import { CatalogIncomeAccount, CatalogIncomeCheck, PresetIncomeAccounts, useIncomeChart } from './catalog-income-account';
import { requiresCompanyPrice } from '@/lib/catalog-price-mode';
import { CatalogPriceBreakdown } from './catalog-price-breakdown';
import { CatalogAllocationFields } from './catalog-allocation-fields';
import { loadFirebasePrincipal } from '@/lib/firebase/principal';
import {
  catalogItemType,
  catalogMigrationState,
  createCatalogItem,
  draftFromCatalogItem,
  hasNoSeparateVisit,
  listCanonicalCatalog,
  materializeCatalogDraft,
  newCatalogItemId,
  setCatalogItemActive,
  saveCatalogItemWithPolicy,
  type CatalogPolicyCommand,
  updateCatalogItem,
  type CatalogDraft,
  type CatalogItem,
  type CatalogItemType,
} from '@/lib/service-catalog';
import type { AuthPrincipal } from '@/lib/security';
import styles from './service-catalog-workspace.module.css';

const filters = ['Todos', 'Servicio', 'Producto'] as const;
type CatalogFilter = typeof filters[number];
const catalogLabels: Record<CatalogFilter, string> = { Todos: 'All', Servicio: 'Service', Producto: 'Product' };
function categoryLabel(category: string) {
  return category === 'Servicio' || category === 'Producto' ? catalogLabels[category] : category;
}
type PolicyEditor = { id: string; owner: string; status: 'loading' | 'ready' | 'error'; enabled: boolean;
  original: CatalogPolicy | null; draft: RuleDraft; error: string };
const recoveryKey = (uid: string) => 'demac.erp.catalog-policy.pending.v1.' + uid;

function money(value: number) {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'AWG', minimumFractionDigits: 2 }).format(value);
}

function formatHours(minutes: number) {
  const hours = Math.max(0, Number(minutes || 0)) / 60;
  const rounded = Math.round(hours * 100) / 100;
  return `${rounded} ${rounded === 1 ? 'hour' : 'hours'}`;
}

function durationLabel(item: CatalogItem) {
  if (item.serviceDefinition?.workshopOnly) return 'Workshop only · No visit time';
  if (item.serviceDefinition?.includedInInstallation) return 'Time included in installation';
  const minutes = item.serviceDefinition?.duration.minutes ?? item.durationMinutes;
  if (!minutes) return 'Not configured';
  return `${formatHours(minutes)}${item.serviceDefinition ? ' per execution' : ' · legacy'}`;
}

function pricingLabel(item: CatalogItem) {
  if (requiresCompanyPrice(item)) return 'By BTU';
  if (item.pricingDefinition?.mode === 'quote') return 'Estimate required';
  if (item.pricingDefinition?.mode === 'tiered_btu') return 'By BTU';
  return typeof item.basePrice === 'number' ? money(item.basePrice) : 'Estimate required';
}

function migrationPill(item: CatalogItem) {
  const state = catalogMigrationState(item);
  if (state === 'canonical') return <span className={`${styles.pill} ${styles.canonical}`}>Canonical</span>;
  if (state === 'legacy_service') return <span className={`${styles.pill} ${styles.legacy}`}>Needs migration</span>;
  return <span className={`${styles.pill} ${styles.product}`}>Product</span>;
}

function fieldNumber(value: string) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function incomeAccountPlaceholder(type: CatalogItemType) {
  return type === 'Servicio' ? 'SERVICES' : 'SALES';
}

export function ServiceCatalogWorkspace() {
  const [principal, setPrincipal] = useState<AuthPrincipal | null>(null);
  const [items, setItems] = useState<CatalogItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<CatalogFilter>('Todos');
  const [selectedId, setSelectedId] = useState('');
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingBase, setEditingBase] = useState<CatalogItem | undefined>();
  const [draftId, setDraftId] = useState('');
  const [draft, setDraft] = useState<CatalogDraft>(() => draftFromCatalogItem());
  const [saving, setSaving] = useState(false);
  const [editorError, setEditorError] = useState('');
  const readVersion = useRef(0);
  const policyVersion = useRef(0);
  const [policyEditor, setPolicyEditor] = useState<PolicyEditor | null>(null);
  const [pending, setPending] = useState<{ owner: string; command: CatalogPolicyCommand } | null>(null);
  const [recoveryCheckedFor, setRecoveryCheckedFor] = useState('');
  const submitting = useRef(false);
  const canApprove = commercialWorkspaceEnabled && principal?.role === 'super_admin';
  const pendingCommand = canApprove && pending?.owner === principal?.userId ? pending?.command : null;

  useEffect(() => {
    if (!canApprove || !principal) { setPending(null); setRecoveryCheckedFor(''); return; }
    try {
      const raw = sessionStorage.getItem(recoveryKey(principal.userId));
      const command = raw ? JSON.parse(raw) as CatalogPolicyCommand : null;
      if (command && (!command.id || command.id !== command.patch?.id || !command.allocationPolicy)) throw Error();
      setPending(command ? { owner: principal.userId, command } : null);
      setRecoveryCheckedFor(principal.userId);
    } catch {
      setError('Could not recover this operator’s last save. Check the catalog before adding items.');
    }
  }, [canApprove, principal?.userId]);

  const refresh = async () => {
    const version = ++readVersion.current;
    setLoading(true);
    setError('');
    try {
      const [actor, catalog] = await Promise.all([loadFirebasePrincipal(), listCanonicalCatalog()]);
      if (readVersion.current !== version) return;
      setPrincipal(actor);
      setItems(catalog);
      setSelectedId((current) => current && catalog.some((item) => item.id === current) ? current : catalog[0]?.id ?? '');
    } catch (cause) {
      if (readVersion.current === version) setError(cause instanceof Error ? cause.message : 'The service catalog could not be loaded.');
    } finally {
      if (readVersion.current === version) setLoading(false);
    }
  };

  useEffect(() => { void refresh(); return () => { ++readVersion.current; ++policyVersion.current; }; }, []);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return items.filter((item) => {
      const type = catalogItemType(item);
      if (filter !== 'Todos' && type !== filter) return false;
      if (!needle) return true;
      return `${item.name} ${catalogLabels[type]} ${item.category} ${item.sku ?? ''} ${item.description ?? ''}`
        .toLowerCase()
        .includes(needle);
    });
  }, [filter, items, query]);

  const selected = filtered.find((item) => item.id === selectedId) ?? filtered[0];
  const { chart, error: chartError } = useIncomeChart(
    commercialWorkspaceEnabled && !loading && !error && principal && ['finance', 'super_admin'].includes(principal.role)
      ? principal.userId : undefined,
  );
  const allocationReader = commercialWorkspaceEnabled && !loading && !error && !pendingCommand && principal &&
    ['super_admin', 'finance', 'auditor'].includes(principal.role) ? principal.userId : undefined;
  const canPrice = principal?.role === 'super_admin';
  const editable = principal && canCreateCatalogItem(principal.role);
  const canonicalServices = items.filter((item) => catalogMigrationState(item) === 'canonical').length;
  const legacyServices = items.filter((item) => catalogMigrationState(item) === 'legacy_service').length;
  const products = items.filter((item) => catalogItemType(item) === 'Producto').length;

  const preparePolicy = (id: string, existing: boolean) => {
    const version = ++policyVersion.current;
    setPolicyEditor(null);
    if (!canApprove || !principal) return;
    const initial: PolicyEditor = { id, owner: principal.userId, status: existing ? 'loading' : 'ready',
      enabled: !existing, original: null, draft: draftFromPolicy(), error: '' };
    setPolicyEditor(initial);
    if (!existing) return;
    commercialRequest<{ policy: CatalogPolicy | null }>('get_allocation_policy', { catalogItemId: id }, undefined, principal.userId)
      .then(({ policy }) => {
        if (version === policyVersion.current)
          setPolicyEditor({ ...initial, status: 'ready', enabled: Boolean(policy), original: policy, draft: draftFromPolicy(policy) });
      })
      .catch(cause => {
        if (version === policyVersion.current)
          setPolicyEditor({ ...initial, status: 'error', error: cause instanceof Error ? cause.message : 'Rule unavailable.' });
      });
  };

  const closeEditor = () => {
    ++policyVersion.current;
    setPolicyEditor(null);
    setEditorOpen(false);
  };

  const openNew = (type: CatalogItemType) => {
    const next = draftFromCatalogItem();
    next.itemType = type;
    next.category = type;
    next.featured = false;
    next.serviceDefinition = type === 'Servicio' ? next.serviceDefinition : undefined;
    setDraft(next);
    setEditingId(null);
    setEditingBase(undefined);
    const id = newCatalogItemId(type);
    setDraftId(id);
    preparePolicy(id, false);
    setEditorError('');
    setEditorOpen(true);
  };

  const openEdit = (item: CatalogItem) => {
    try { setDraft(draftFromCatalogItem(item)); } catch (cause) { setError(cause instanceof Error ? cause.message : 'Check the pricing settings.'); return; }
    setEditingBase(item);
    setEditingId(item.id);
    preparePolicy(item.id, true);
    setEditorError('');
    setEditorOpen(true);
  };

  const updateItemType = (itemType: CatalogItemType) => {
    if (editingId || itemType === draft.itemType) return;
    // Keep the proposed rates but never transfer costs, approvals or source notes between types.
    setPolicyEditor(current => current ? { ...current, draft: {
      ...draftFromPolicy(), profit: current.draft.profit, marketing: current.draft.marketing,
      operations: current.draft.operations, operationsMode: current.draft.operationsMode,
    } } : null);
    setDraft((current) => ({
      ...current,
      itemType,
      featured: false,
      category: current.category === 'Servicio' || current.category === 'Producto' ? itemType : current.category,
      serviceDefinition: itemType === 'Servicio'
        ? current.serviceDefinition ?? draftFromCatalogItem().serviceDefinition
        : undefined,
    }));
  };

  const updateDurationHours = (hours: number) => {
    setDraft((current) => {
      if (!current.serviceDefinition) return current;
      const minutes = Math.round((Math.max(0, hours) * 60) / 15) * 15;
      return {
        ...current,
        serviceDefinition: {
          ...current.serviceDefinition,
          duration: { minutes },
        },
      };
    });
  };

  const acceptSaved = (saved: CatalogItem) => {
    ++readVersion.current;
    setLoading(false);
    setItems((current) => [...current.filter((candidate) => candidate.id !== saved.id), saved]
      .sort((a, b) => (catalogItemType(a) + a.name).localeCompare(catalogItemType(b) + b.name)));
    setSelectedId(saved.id);
    if (!editingBase || editingBase.name !== saved.name || query) {
      setQuery('');
      setFilter('Todos');
    }
    closeEditor();
  };

  const persistRule = async (command: CatalogPolicyCommand, uid: string, recovering: boolean) => {
    const key = recoveryKey(uid);
    // Memoize the exact sale price, catalog token and private inputs across a lost response.
    sessionStorage.setItem(key, JSON.stringify(command));
    setPending({ owner: uid, command });
    try {
      const item = await saveCatalogItemWithPolicy(command, uid);
      sessionStorage.removeItem(key);
      setPending(null);
      return item;
    } catch (cause) {
      if (!officeBookingOutcomeUnknown(cause) && !(recovering && /session|sesión|permission|auth/i.test(String(cause)))) {
        sessionStorage.removeItem(key);
        setPending(null);
      }
      throw cause;
    }
  };

  const recoverSave = async () => {
    if (!principal || !pendingCommand || submitting.current) return;
    submitting.current = true;
    setSaving(true); setError(''); setEditorError('');
    try {
      const item = await persistRule(pendingCommand, principal.userId, true);
      acceptSaved(item);
      setMessage(item.name + ' · Item and rule confirmed.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not confirm the save.');
    } finally { submitting.current = false; setSaving(false); }
  };

  const save = async () => {
    if (!principal || !editable || saving || submitting.current || pendingCommand) return;
    const name = draft.name.trim();
    if (!name) return setEditorError('Name is required.');
    if (draft.itemType === 'Servicio' && !hasNoSeparateVisit(draft.serviceDefinition)) {
      const minutes = Number(draft.serviceDefinition?.duration.minutes || 0);
      if (minutes < 30) return setEditorError('Service duration must be at least 0.5 hours.');
      if (minutes > 720) return setEditorError('Service duration cannot exceed 12 hours.');
    }

    submitting.current = true;
    setSaving(true);
    setEditorError('');
    try {
      const existing = editingBase;
      const id = editingId ?? draftId;
      const item = materializeCatalogDraft({
        id,
        draft,
        existing,
        actorId: principal.userId,
        actorName: principal.displayName,
      });
      const editor = canApprove && policyEditor?.owner === principal.userId && policyEditor.id === id ? policyEditor : null;
      const policy = editor?.enabled && editor.status === 'ready' ? buildPolicyWrite(editor.draft, editor.original, draft.itemType === 'Producto') : undefined;
      if (policy && !draft.active) throw Error('Activate the item before approving its rule.');
      const saved = policy
        ? await persistRule({ id, expectedToken: existing?.catalogToken ?? null, patch: item, allocationPolicy: policy }, principal.userId, false)
        : existing ? await updateCatalogItem(item) : await createCatalogItem(item);
      acceptSaved(saved);
      setMessage(policy ? saved.name + ' · Item and rule saved.' : existing ? `${saved.name} updated in the canonical Firestore catalog.` : `${saved.name} created in the canonical Firestore catalog.`);

    } catch (cause) {
      setEditorError(cause instanceof Error ? cause.message : 'The catalog item could not be saved.');
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  };

  const toggleActive = async (item: CatalogItem) => {
    if (!principal || !editable || saving) return;
    setSaving(true);
    setMessage('');
    try {
      const saved = await setCatalogItemActive(item, item.active === false);
      ++readVersion.current;
      setLoading(false);
      setItems((current) => current.map((candidate) => candidate.id === saved.id ? saved : candidate));
      setMessage(`${saved.name} is now ${saved.active === false ? 'inactive' : 'active'}.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The catalog item could not be updated.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className={styles.page}>
      {editable && !loading && (!canApprove || recoveryCheckedFor === principal?.userId) && <CreateShortcut onCreate={kind => {
        if (editorOpen || saving || pendingCommand || error) return;
        if (kind === 'product') openNew('Producto');
        if (kind === 'service') openNew('Servicio');
      }} />}
      <section className={styles.head}>
        <div>
          <div className={styles.eyebrow}>Canonical Firestore Master Data</div>
          <h1>Services & Products</h1>
          <p>DEMAC's detailed commercial catalog for prices, BTU-specific services, estimates and reporting. Appointment Scheduling has a separate operational Work Types configuration so the office can book quickly even when the exact BTU or equipment detail is not known yet.</p>
        </div>
        <div className={styles.actions}>
          <button className={styles.button} type="button" onClick={() => void refresh()} disabled={loading || saving}>Refresh</button>
          {commercialWorkspaceEnabled && principal && ['super_admin', 'finance'].includes(principal.role) &&
            <Link className={styles.button} href="/expenses/new-internal-stock-item/">Create internal supply item</Link>}
          {editable ? <button className={`${styles.button} ${styles.primary}`} type="button" onClick={() => openNew('Servicio')}>+ Service</button> : null}
          {editable ? <button className={styles.button} type="button" onClick={() => openNew('Producto')}>+ Product</button> : null}
        </div>
      </section>

      <section className={styles.summary}>
        <article><span>Total catalog</span><strong>{items.length}</strong></article>
        <article><span>Canonical services</span><strong>{canonicalServices}</strong></article>
        <article><span>Legacy services to review</span><strong>{legacyServices}</strong></article>
        <article><span>Products</span><strong>{products}</strong></article>
      </section>

      {pendingCommand && <div className={styles.notice} role="status">
        Save awaiting confirmation · {pendingCommand.patch.name}. <button className={styles.button} disabled={saving} onClick={() => void recoverSave()}>Confirm pending save</button>
      </div>}
      {error ? <div className={`${styles.notice} ${styles.error}`}>{error}</div> : null}
      {message ? <div className={styles.notice}>{message}</div> : null}
      {chartError && <div className={styles.notice} role="alert">{chartError}</div>}
      {chart && <>
        <CatalogIncomeCheck chart={chart} items={items} />
        <PresetIncomeAccounts chart={chart} />
      </>}
      {chart && !editable ? <div className={styles.notice}>Finance can assign income accounts here. Administrators manage selling prices.</div> : !editable && principal ? <div className={styles.notice}>You have read-only catalog access with role <strong>{principal.role}</strong>. Operations / Office or Super Admin can change canonical definitions.</div> : null}
      {legacyServices > 0 ? <div className={styles.notice}><strong>{legacyServices} legacy service{legacyServices === 1 ? '' : 's'}</strong> still have price/duration data but no canonical <code>serviceDefinition</code>. Editing and saving one in this workspace migrates it in place — no duplicate service record is created.</div> : null}

      <section className={styles.toolbar}>
        <div className={styles.search}><input className={styles.input} placeholder="Search name, category, SKU or description…" value={query} onChange={(event) => setQuery(event.target.value)} /></div>
        <div className={styles.filters}>{filters.map((value) => <button key={value} className={`${styles.filter} ${filter === value ? styles.filterActive : ''}`} type="button" onClick={() => setFilter(value)}>{catalogLabels[value]}</button>)}</div>
      </section>

      <section className={styles.layout}>
        <article className={styles.panel}>
          <header className={styles.panelHeader}><strong>Catalog</strong><span>{loading ? 'Loading…' : `${filtered.length} visible`}</span></header>
          <div className={styles.list}>
            {!loading && filtered.length === 0 ? <div className={styles.empty}>No catalog items match this view.</div> : null}
            {filtered.map((item) => (
              <button key={item.id} className={`${styles.row} ${selected?.id === item.id ? styles.rowActive : ''}`} type="button" aria-pressed={selected?.id === item.id} onClick={() => setSelectedId(item.id)}>
                <div>
                  <div className={styles.rowTitle}><strong>{item.name}</strong>{item.active === false ? <span className={`${styles.pill} ${styles.inactive}`}>Inactive</span> : null}</div>
                  <div className={styles.rowMeta}>{catalogLabels[catalogItemType(item)]} · {categoryLabel(item.category)}{item.sku ? ` · ${item.sku}` : ''}</div>
                </div>
                <div className={styles.rowRight}><strong>{pricingLabel(item)}</strong>{migrationPill(item)}</div>
              </button>
            ))}
          </div>
        </article>

        <article className={styles.panel}>
          {selected ? (
            <div className={styles.detail}>
              <div className={styles.detailTop}>
                <div className={styles.identity}>
                  <div className={styles.eyebrow}>{catalogLabels[catalogItemType(selected)]}{selected.sku && ' · SKU ' + selected.sku}</div>
                  <h2>{selected.name}</h2>
                </div>
                <div className={styles.detailActions}>
                  {editable ? <button className={styles.button} type="button" onClick={() => openEdit(selected)}>Edit</button> : null}
                  {editable ? <button className={`${styles.button} ${selected.active === false ? '' : styles.danger}`} type="button" disabled={saving} onClick={() => void toggleActive(selected)}>{selected.active === false ? 'Activate' : 'Deactivate'}</button> : null}
                </div>
              </div>

              <div className={styles.priceLine}>
                <strong>{pricingLabel(selected)}</strong>
                {catalogItemType(selected) === 'Servicio' && <span>{durationLabel(selected)}</span>}
                {catalogItemType(selected) === 'Producto' && selected.inventoryUnit && <span>{selected.inventoryUnit}</span>}
                {categoryLabel(selected.category) !== catalogLabels[catalogItemType(selected)] && <span>{categoryLabel(selected.category)}</span>}
                <span>{catalogMigrationState(selected) === 'canonical' ? 'Canonical v1' : catalogMigrationState(selected) === 'legacy_service' ? 'Legacy / review required' : 'Commercial product'}</span>
              </div>
              {selected.description && <p className={styles.summaryDescription}>{selected.description}</p>}
              {allocationReader && <CatalogPriceBreakdown key={JSON.stringify([allocationReader, selected.id, selected.catalogToken])}
                uid={allocationReader} item={selected} />}

              {chart && (selected.active === false
                ? <p className={styles.notice}>Activate this item to assign an income account.</p>
                : <CatalogIncomeAccount chart={chart} kind="catalogItemId" id={selected.id} />)}

              {selected.serviceDefinition?.workshopOnly ? (
                <section className={styles.section}>
                  <h3>Workshop preparation</h3>
                  <p>Bill per unit. This charge adds no time to the installation or the van schedule.</p>
                </section>
              ) : selected.serviceDefinition?.includedInInstallation ? (
                <section className={styles.section}>
                  <h3>Installation add-on</h3>
                  <p>Bill separately without adding visit time. The installation already covers this work.</p>
                </section>
              ) : catalogItemType(selected) === 'Servicio' && selected.serviceDefinition ? (
                <section className={styles.section}>
                  <h3>Commercial service timing</h3>
                  <p>This duration describes one execution of this detailed catalog service. New Appointment uses the separate Scheduling Work Type duration unless an exact catalog service is explicitly referenced later in the workflow.</p>
                  <div className={styles.ruleGrid}>
                    <div><span>Duration per execution</span><strong>{formatHours(selected.serviceDefinition.duration.minutes)}</strong></div>
                    <div><span>Appointment quick types</span><strong>System Settings → Appointment Work Types</strong></div>
                  </div>
                </section>
              ) : null}

              {catalogItemType(selected) === 'Producto' ? <section className={styles.section}>
                <h3>Stock by location</h3>
                <p>The catalog stores the item and its price. Inventory shows on-hand, reserved and available quantities in the warehouse and each van.</p>
                <div className={styles.actions}>
                  {principal && ['super_admin', 'operations', 'warehouse'].includes(principal.role) &&
                    <Link className={styles.button} href={'/inventory/?inventoryView=warehouse&itemKind=product&itemId=' + encodeURIComponent(selected.id)}>View stock</Link>}
                  {commercialWorkspaceEnabled && principal && ['super_admin', 'operations', 'office_operator', 'finance'].includes(principal.role) &&
                    <Link className={styles.button} href="/expenses/?view=supplier-bills">Supplier Bills</Link>}
                </div>
              </section> : null}
            </div>
          ) : <div className={styles.empty}>Select or create a catalog item.</div>}
        </article>
      </section>

      {editorOpen ? (
        <div className={styles.overlay} role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !saving) closeEditor(); }}>
          <aside className={styles.drawer} role="dialog" aria-modal="true" aria-label="Catalog editor">
            <header className={styles.drawerHeader}>
              <div><div className={styles.eyebrow}>{editingId ? 'Edit canonical record' : 'New canonical record'}</div><h2>{editingId ? 'Edit catalog item' : 'Create catalog item'}</h2><p>Changes are versioned. If another operator edits this item, your draft is preserved.</p></div>
              <button className={styles.close} type="button" disabled={saving} onClick={closeEditor}>×</button>
            </header>
            <fieldset className={styles.drawerBody} disabled={saving || Boolean(pendingCommand)} style={{ border: 0, margin: 0, minWidth: 0 }}>
              {editorError ? <div className={`${styles.notice} ${styles.error}`}>{editorError}</div> : null}

              <section className={styles.formSection}>
                <header><strong>Basic info</strong><span>Commercial identity shared by sales, estimates, work orders and reporting.</span></header>
                <div className={styles.grid2}>
                  <label className={styles.field}><span>Name</span><input className={styles.input} value={draft.name} onChange={(event) => setDraft((current) => ({ ...current, name: event.target.value }))} /></label>
                  <label className={styles.field}><span>Type</span><select className={styles.select} value={draft.itemType} onChange={(event) => updateItemType(event.target.value as CatalogItemType)} disabled={Boolean(editingId)}><option value="Servicio">Service</option><option value="Producto">Product</option></select><small>{editingId ? 'Type is fixed after creation to protect catalog references.' : 'Choose whether this record is a service or sellable product.'}</small></label>
                  <label className={styles.field}><span>SKU</span><input className={styles.input} value={draft.sku} onChange={(event) => setDraft((current) => ({ ...current, sku: event.target.value }))} /></label>
                  {draft.itemType === 'Producto' && <>
                    <label className={styles.field}><span>Inventory type</span>
                      <select className={styles.select} disabled={Boolean(editingBase?.inventoryUse)} value={draft.inventoryUse || 'equipment'}
                        onChange={event => setDraft(current => ({ ...current, inventoryUse: event.target.value as CatalogItem['inventoryUse'] }))}>
                        <option value="equipment">Equipment or individual product</option>
                        <option value="material">Material for sale</option>
                        <option value="consumable">Supply for sale</option>
                      </select>
                    </label>
                    <label className={styles.field}><span>Stock and sales unit</span>
                      <input className={styles.input} disabled={Boolean(editingBase?.inventoryUnit)} maxLength={80} list="stock-units"
                        placeholder="unit" value={draft.inventoryUnit === 'unidad' ? 'unit' : draft.inventoryUnit ?? ''} onChange={event => setDraft(current => ({ ...current, inventoryUnit: event.target.value }))} />
                      <datalist id="stock-units"><option value="m">Meter</option><option value="unidad">Whole unit</option></datalist>
                      <small>{draft.inventoryUse === 'material' && isMeterUnit(draft.inventoryUnit)
                        ? 'Price per meter. Receive rolls of different lengths and sell only the meters used.'
                        : isPieceUnit(draft.inventoryUnit) || !draft.inventoryUse || draft.inventoryUse === 'equipment'
                          ? 'Pieces are sold in whole units. For cable, select Material for sale and use m.'
                          : 'Use m for meters and unit for individual items such as brackets.'}</small>
                    </label>
                  </>}
                  <label className={styles.field}><span>Category</span><input className={styles.input} value={categoryLabel(draft.category)} onChange={(event) => setDraft((current) => ({ ...current, category: event.target.value }))} /></label>
                </div>
                <div style={{ display: 'flex', gap: 18, marginTop: 9 }}><label className={styles.checkbox}><input type="checkbox" checked={draft.active} onChange={(event) => setDraft((current) => ({ ...current, active: event.target.checked }))} />Active</label></div>
                {draft.itemType === 'Servicio' ? <div className={styles.notice} style={{ marginTop: 10 }}>Need this service as a fast appointment category? Configure it separately in <strong>System Settings → Appointment Work Types</strong>. Detailed BTU services remain here without cluttering Scheduling.</div> : null}
              </section>

              <section className={styles.formSection}>
                <header><strong>Sales</strong><span>Customer-facing description and selling price.</span></header>
                <label className={styles.field}><span>Description</span><textarea className={styles.textarea} value={draft.description} onChange={(event) => setDraft((current) => ({ ...current, description: event.target.value }))} /></label>
                <div className={styles.grid2} style={{ marginTop: 9 }}>
                  <label className={styles.field}><span>Price (AWG)</span><input disabled={!canPrice} className={styles.input} type="number" min="0" step="0.01" value={draft.basePrice} onChange={(event) => setDraft((current) => ({ ...current, basePrice: event.target.value }))} />
                    <small>{canPrice ? 'Set a price before issuing estimates or invoices. Enter 0 for a free item.' : 'Only administrators can assign or change a selling price.'}</small>
                  </label>
                  {commercialWorkspaceEnabled ? (
                    <div className={styles.field}><span>Income account</span>
                      <small>Finance or an administrator assigns the account in the saved item’s details. Sales use that account automatically.</small>
                    </div>
                  ) : (
                    <label className={styles.field}><span>Income account</span><input className={styles.input} value={incomeAccountPlaceholder(draft.itemType)} disabled /><small>For reference only.</small></label>
                  )}
                </div>
              </section>

              {canApprove && policyEditor && policyEditor.owner === principal?.userId && policyEditor.id === (editingId ?? draftId) && <section className={styles.formSection}>
                <header><strong>Item allocation and pricing</strong><span>{draft.itemType === 'Servicio' ? 'Set your reserves. The remaining balance goes to operations.' : 'Set the replacement cost and reserves for this product.'}</span></header>
                {policyEditor.status === 'loading' ? <p role="status">Loading the item rule…</p>
                  : policyEditor.status === 'error' ? <div className={styles.notice} role="alert">{policyEditor.error} Saving the item alone preserves the current allocation.
                    <button className={styles.button} onClick={() => preparePolicy(policyEditor.id, true)}>Try again</button></div>
                  : <>
                    <label className={styles.checkbox}><input type="checkbox" checked={policyEditor.enabled}
                      onChange={e => setPolicyEditor({ ...policyEditor, enabled: e.target.checked })} />
                      {policyEditor.original ? 'Edit this item’s rule' : 'Set up this item’s rule'}</label>
                    {policyEditor.enabled && <CatalogAllocationFields draft={policyEditor.draft}
                      change={next => setPolicyEditor({ ...policyEditor, draft: next })} price={draft.basePrice}
                      physicalProduct={draft.itemType === 'Producto'}
                      priceMode={editingBase && requiresCompanyPrice(editingBase) ? 'tiered_btu' : draft.pricingDefinition.mode} setPrice={basePrice => setDraft(current => ({ ...current, basePrice }))} />}
                  </>}
              </section>}

              {draft.itemType === 'Servicio' && draft.serviceDefinition ? (
                <section className={styles.formSection}>
                  <header><strong>Commercial service duration</strong><span>Scheduling quick categories are configured separately in System Settings.</span></header>
                  {(['workshopOnly', 'includedInInstallation'] as const).map(mode => {
                    const checked = draft.serviceDefinition?.[mode] === true;
                    if (editingId && !checked) return null;
                    return <label key={mode} className={styles.checkbox}>
                      <input type="checkbox" checked={checked}
                        disabled={Boolean(editingId) || (!checked && hasNoSeparateVisit(draft.serviceDefinition))}
                        onChange={event => {
                          const enabled = event.target.checked;
                          setDraft(current => current.serviceDefinition ? {
                            ...current, serviceDefinition: { ...current.serviceDefinition, [mode]: enabled },
                          } : current);
                        }} />
                      {mode === 'workshopOnly' ? 'Workshop only' : 'Time included in installation'}
                    </label>;
                  })}
                  {draft.serviceDefinition.workshopOnly ? (
                    <p>Bill per unit without adding visit time. This setting is fixed once saved.</p>
                  ) : draft.serviceDefinition.includedInInstallation ? (
                    <p>Bill separately without adding visit time. This setting is fixed once saved.</p>
                  ) : <div className={styles.grid2}>
                    <label className={styles.field}><span>Duration (hours)</span><input className={styles.input} type="number" min="0.5" max="12" step="0.25" value={Math.round((draft.serviceDefinition.duration.minutes / 60) * 100) / 100} onChange={(event) => updateDurationHours(fieldNumber(event.target.value))} /><small>Examples: 0.5 = 30 min · 1 = 60 min · 1.5 = 90 min · 2 = 120 min.</small></label>
                  </div>}
                </section>
              ) : null}
            </fieldset>
            {pendingCommand && <div className={styles.notice}>This save requires confirmation. <button type="button" className={styles.button} disabled={saving} onClick={() => void recoverSave()}>Retry original save</button></div>}
            <footer className={styles.drawerFooter}><button className={styles.button} type="button" disabled={saving} onClick={closeEditor}>Cancel</button><button className={`${styles.button} ${styles.primary}`} type="button" disabled={saving || Boolean(pendingCommand) || (canApprove && policyEditor?.status === 'loading')} onClick={() => void save()}>{saving ? 'Saving…' : 'Save canonical item'}</button></footer>
          </aside>
        </div>
      ) : null}
    </div>
  );
}
