'use client';

import Link from 'next/link';
import { useEffect, useState, type FormEvent } from 'react';
import { commercialRequest } from '@/lib/commercial-workspace';
import { useAuth } from '@/components/auth/auth-provider';
import { useAccountingMutation } from '@/components/commercial/accounting-shell';
import { parseAmount } from '@/components/commercial/accounting-model';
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
      }).catch((cause: unknown) => { if (active) setError(cause instanceof Error ? cause.message : 'No se pudo cargar el inventario.'); })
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
      setError('Ingresa un costo en florines con hasta dos decimales.');
      return;
    }
    setError('');
    if (mode === 'existing') {
      if (!selected || selected.hasCost) { setError('Selecciona una ficha sin costo de reposición registrado.'); return; }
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
    <header className={styles.head}><div><h1>Insumos internos</h1>
      <p>Los despachos usarán el costo por unidad para calcular la reposición.</p></div></header>
    {mutation.status}
    {createdId ? <section className={styles.panel}>
      <h2>{openingSaved ? 'Costo inicial registrado' : 'Insumo creado'}</h2><p>Para ingresar unidades que ya tienes, registra un conteo físico. Si vienen de una compra, recibe la factura del proveedor.</p>
      <div className={styles.actions}>
        {canCount && <Link href={'/inventory/?inventoryView=warehouse&itemKind=material&itemId=' + encodeURIComponent(createdId)}>Registrar conteo en depósito</Link>}
        <Link href="/expenses/?view=supplier-bills">Facturas de proveedor</Link>
        <button type="button" onClick={() => { setCreatedId(''); setCursor(''); setSelectedId(''); }}>Volver a insumos</button>
      </div>
    </section> : <form onSubmit={submit} className={styles.panel}>
      <fieldset disabled={mutation.locked}>
        <label>Operación<select aria-label="Operación" value={mode} onChange={(event) => { setMode(event.target.value === 'new' ? 'new' : 'existing'); setCursor(''); setError(''); }}>
          <option value="new">Crear insumo</option><option value="existing">Asignar costo inicial a un insumo existente</option>
        </select></label>
        <div className={styles.fields} key={mode}>
        {mode === 'new' ? <>
        <label>Nombre<input name="name" required maxLength={140} placeholder="Cinta aislante" /></label>
        <label>SKU<input name="sku" required maxLength={60} placeholder="INS-CINTA" /></label>
        <label>Unidad de inventario<input name="unit" required maxLength={30} placeholder="rollo" /></label>
        </> : <>
          <label>Insumo existente<select aria-label="Insumo existente" required value={selectedId} onChange={(event) => setSelectedId(event.target.value)}>
            <option value="">Seleccionar ficha</option>
            {items.map(item => <option key={item.id} value={item.id} disabled={item.hasCost}>{item.name} · {item.sku || item.id} · {item.unit}{item.hasCost ? ' · costo registrado' : ''}</option>)}
          </select></label>
          {loading && <p role="status">Cargando insumos…</p>}
          {nextCursor && <button type="button" disabled={loading} onClick={() => setCursor(nextCursor)}>Cargar más insumos</button>}
          <label>Referencia del costo de apertura<input name="source" required maxLength={180} placeholder="Factura de compra o hoja de inventario inicial" /></label>
        </>}
        <label>Costo landed por {mode === 'existing' && selected ? selected.unit : 'unidad'} (Afl.)<input name="cost" required inputMode="decimal" placeholder="0.00" /></label>
      </div><p className={styles.hint}>Usa la misma unidad para el conteo, el despacho y el consumo.</p>
        {error && <p role="alert" className={styles.error}>{error}{mode === 'existing' && <button type="button" onClick={() => { setCursor(''); setRevision(rev => rev + 1); }}>Actualizar lista</button>}</p>}
        <div className={styles.actions}><button className={styles.primary} disabled={mode === 'existing' && (!selected || selected.hasCost)}>{mode === 'new' ? 'Crear insumo' : 'Guardar costo inicial'}</button><Link href="/catalog/">Volver al catálogo</Link></div>
      </fieldset>
    </form>}
  </main>;
}

export function InternalStockRegistration() {
  const { principal } = useAuth();
  if (!principal.active || !['super_admin', 'finance'].includes(principal.role))
    return <section className={styles.panel}><h1>Crear insumo interno</h1><p>Se requiere acceso de administración o finanzas.</p></section>;
  return <RegistrationForm key={principal.userId} userId={principal.userId} canCount={principal.role === 'super_admin'} />;
}
