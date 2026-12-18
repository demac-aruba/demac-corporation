'use client';

import Link from 'next/link';
import { useEffect, useState, type FormEvent } from 'react';
import { commercialRequest } from '@/lib/commercial-workspace';
import { useAuth } from '@/components/auth/auth-provider';
import { useAccountingMutation } from '@/components/commercial/accounting-shell';
import { parseAmount } from '@/components/commercial/accounting-model';
import { stockUnitLabel } from '@/lib/inventory-rolls';
import styles from '@/components/commercial/accounting.module.css';

type Supply = { id: string; name: string; sku: string; unit: string; hasCost: boolean };

function RegistrationForm({ userId, canCount }: { userId: string; canCount: boolean }) {
  const [createdId, setCreatedId] = useState('');
  const [error, setError] = useState('');
  const [mode, setMode] = useState<'new' | 'existing'>('new');
  const [selectedId, setSelectedId] = useState('');
  const [items, setItems] = useState<Supply[]>([]);
  const [cursor, setCursor] = useState('');
  const [nextCursor, setNextCursor] = useState('');
  const [loading, setLoading] = useState(false);
  const [openingSaved, setOpeningSaved] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (mode !== 'existing' || createdId) return;
    let active = true;
    setLoading(true);
    setError('');
    commercialRequest<{ items: Supply[]; nextCursor: string | null }>('list_internal_stock_items', { limit: 50, cursor: cursor || null }, undefined, userId)
      .then(result => {
        if (!active) return;
        setItems(rows => cursor ? [...rows, ...result.items] : result.items);
        setNextCursor(result.nextCursor || '');
      }).catch((cause: unknown) => { if (active) setError(cause instanceof Error ? cause.message : 'Could not load inventory.'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [mode, cursor, userId, createdId, revision]);
  const selected = items.find(item => item.id === selectedId);
  const mutation = useAccountingMutation<{ itemId: string; openingCost?: boolean }>('internal-stock-item', userId, (result) => {
    setCreatedId(result.itemId);
    setOpeningSaved(result.openingCost === true);
    setError('');
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const cost = String(form.get('cost')).trim();
    const unitCostCents = /^0(?:[.,]0{1,2})?$/.test(cost) ? 0 : parseAmount(cost);
    if (unitCostCents === null) {
      setError('Enter the cost in florins with up to two decimal places.');
      return;
    }
    setError('');
    if (mode === 'existing') {
      if (!selected || selected.hasCost) { setError('Select a supply item without a recorded replacement cost.'); return; }
      mutation.save('set_initial_internal_cost', { itemId: selected.id, unit: selected.unit,
        unitCostCents, sourceReference: String(form.get('source')).trim() });
      return;
    }
    mutation.save('create_internal_stock_item', {
      sku: String(form.get('sku')).trim(),
      name: String(form.get('name')).trim(),
      unit: String(form.get('unit')).trim(),
      unitCostCents,
    });
  }
  return <main className={styles.page}>
    <header className={styles.head}><div><h1>Internal Supplies</h1>
      <p>Stock issues use the unit cost to calculate the replacement cost.</p></div></header>
    {mutation.status}
    {createdId ? <section className={styles.panel}>
      <h2>{openingSaved ? 'Opening cost saved' : 'Supply item created'}</h2><p>Record a physical count for stock you already have. For new purchases, receive the items against the supplier bill.</p>
      <div className={styles.actions}>
        {canCount && <Link href={'/inventory/?inventoryView=warehouse&itemKind=material&itemId=' + encodeURIComponent(createdId)}>Record warehouse count</Link>}
        <Link href="/expenses/?view=supplier-bills">Supplier Bills</Link>
        <button type="button" onClick={() => { setCreatedId(''); setCursor(''); setSelectedId(''); }}>Back to supplies</button>
      </div>
    </section> : <form onSubmit={submit} className={styles.panel}>
      <fieldset disabled={mutation.locked}>
        <label>Action<select aria-label="Action" value={mode} onChange={(event) => { setMode(event.target.value === 'new' ? 'new' : 'existing'); setCursor(''); setError(''); }}>
          <option value="new">Create supply item</option><option value="existing">Set opening cost for an existing supply item</option>
        </select></label>
        <div className={styles.fields} key={mode}>
        {mode === 'new' ? <>
        <label>Name<input name="name" required maxLength={140} placeholder="Electrical tape" /></label>
        <label>SKU<input name="sku" required maxLength={60} placeholder="SUP-TAPE" /></label>
        <label>Stock unit<input name="unit" required maxLength={30} placeholder="roll" /></label>
        </> : <>
          <label>Existing supply item<select aria-label="Existing supply item" required value={selectedId} onChange={(event) => setSelectedId(event.target.value)}>
            <option value="">Select an item</option>
            {items.map(item => <option key={item.id} value={item.id} disabled={item.hasCost}>{item.name} · {item.sku || item.id} · {stockUnitLabel(item.unit)}{item.hasCost ? ' · cost recorded' : ''}</option>)}
          </select></label>
          {loading && <p role="status">Loading supplies…</p>}
          {nextCursor && <button type="button" disabled={loading} onClick={() => setCursor(nextCursor)}>Load more supplies</button>}
          <label>Opening cost reference<input name="source" required maxLength={180} placeholder="Supplier bill or opening inventory sheet" /></label>
        </>}
        <label>Landed cost per {mode === 'existing' && selected ? stockUnitLabel(selected.unit) : 'unit'} (Afl.)<input name="cost" required inputMode="decimal" placeholder="0.00" /></label>
      </div><p className={styles.hint}>Use the same unit for counts, stock issues and usage.</p>
        {error && <p role="alert" className={styles.error}>{error}{mode === 'existing' && <button type="button" onClick={() => { setCursor(''); setRevision(rev => rev + 1); }}>Refresh list</button>}</p>}
        <div className={styles.actions}><button className={styles.primary} disabled={mode === 'existing' && (!selected || selected.hasCost)}>{mode === 'new' ? 'Create supply item' : 'Save opening cost'}</button><Link href="/catalog/">Back to catalog</Link></div>
      </fieldset>
    </form>}
  </main>;
}

export function InternalStockRegistration() {
  const { principal } = useAuth();
  if (!principal.active || !['super_admin', 'finance'].includes(principal.role))
    return <section className={styles.panel}><h1>Create internal supply item</h1><p>Administrator or finance access is required.</p></section>;
  return <RegistrationForm key={principal.userId} userId={principal.userId} canCount={principal.role === 'super_admin'} />;
}
