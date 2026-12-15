'use client';

import { useEffect, useRef, useState } from 'react';
import { arubaDateKey } from '@/lib/aruba-date';
import { commercialRequest } from '@/lib/commercial-workspace';
import { catalogItemType, listCanonicalCatalog, type CatalogItem } from '@/lib/service-catalog';
import { getInventorySnapshot, type InventoryItem } from '@/lib/inventory-authority';
import { salesTaxBpsOn, type CatalogPolicy } from '@/lib/catalog-allocation';
import { amount } from '@/lib/supplier-bill-draft';
import { errorText } from './accounting-shell';
import { decimalCents, type Account } from './accounting-model';
import {
  isMeterUnit, isPieceUnit, purchaseLinesWithSharedTerms, newPurchaseLine, previewPurchaseLine, purchaseUses, supplierBillCommand,
  type PurchaseUse, type SupplierBillHeader, type SupplierBillLine,
} from './supplier-bill-model';
import styles from './accounting.module.css';
import css from './supplier-bill.module.css';

function Input({ label, value, edit, numeric = false, limit = 160, placeholder, readOnly }: {
  label: string; value: string; edit: (s: string) => void; numeric?: boolean; limit?: number; placeholder?: string; readOnly?: boolean;
}) {
  return <label>{label}<input inputMode={numeric ? 'decimal' : 'text'} value={value}
    readOnly={readOnly} maxLength={numeric ? 16 : limit} placeholder={placeholder} onChange={e => edit(e.target.value)} /></label>;
}

type Directories = { products: CatalogItem[]; internal: InventoryItem[] };

function PurchaseLineEditor({ line, directories, accounts, currency, update, select, busy, retryPolicy, policyError, hasOtherSizes }: {
  line: SupplierBillLine; directories: Directories; accounts: Account[]; currency: SupplierBillHeader['currency'];
  update: (patch: Partial<SupplierBillLine>) => void; select: (use: PurchaseUse, selection: string) => void;
  busy: boolean; retryPolicy: () => void; policyError?: string; hasOtherSizes: boolean;
}) {
  const internal = line.use === 'internal';
  const selected = line.isNew ? '__create__' : line.itemId;
  const byRoll = line.rollLength !== undefined, byPack = line.packSize !== undefined;
  const linked = Boolean(line.baseKey);
  const lockedUnit = linked || hasOtherSizes || !line.isNew && Boolean(internal ? directories.internal.find(i => i.id === line.itemId)?.unit :
    directories.products.find(i => i.id === line.itemId)?.inventoryUnit);
  const activeParents = new Set(accounts.filter(a => a.active).map(a => a.parentId));
  const inventoryAccounts = accounts.filter(a => a.type === 'inventory_asset' && a.active && !activeParents.has(a.id));
  const candidates = internal ? directories.internal : directories.products.filter(item => !item.inventoryUse || item.inventoryUse === line.use);
  return <>
    {!linked && <div className={styles.fields}>
      <label>Tipo de artículo<select disabled={hasOtherSizes} value={line.use} onChange={e => select(e.target.value as PurchaseUse, '')}>
        {Object.entries(purchaseUses).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
      </select></label>
      <label>Artículo del catálogo<select disabled={hasOtherSizes} value={selected} onChange={e => select(line.use, e.target.value)}>
        <option value="">Seleccionar artículo</option><option value="__create__">+ Crear artículo con esta factura</option>
        {candidates.map(item => <option key={item.id} value={item.id}>{item.sku ? item.sku + ' · ' : ''}{item.name}</option>)}
      </select></label>
    </div>}
    {selected && <div className={styles.fields}>
      {!linked && <><Input label="Nombre del artículo" value={line.name} readOnly={!line.isNew} edit={name => update({ name })} />
      <Input label="SKU" value={line.sku} readOnly={!line.isNew} edit={sku => update({ sku })} /></>}
      <label>Presentación de compra
        <select value={byRoll ? 'roll' : byPack ? 'pack' : 'base'} onChange={e => {
          const roll = e.target.value === 'roll', pack = e.target.value === 'pack';
          update({ rollLength: roll ? '' : undefined, packSize: pack ? '' : undefined, quantity: '1', unitCost: '',
            unit: roll && !isMeterUnit(line.unit) ? 'm' : pack && !isPieceUnit(line.unit) ? 'unidad' : line.unit });
        }}>
          <option value="base">Por unidad de inventario</option>
          {line.use === 'material' && <option value="roll" disabled={lockedUnit && !isMeterUnit(line.unit)}>Rollos · venta por metro</option>}
          <option value="pack" disabled={lockedUnit && !isPieceUnit(line.unit)}>Caja o paquete · control por pieza</option>
        </select>
      </label>
      <Input label={line.use === 'material' ? 'Unidad de inventario y venta' : 'Unidad de compra'}
        value={line.unit} placeholder="Equipo, metro, litro…" limit={40} readOnly={byRoll || byPack || lockedUnit} edit={unit => update({ unit })} />
      {byPack && <Input label="Piezas por empaque" value={line.packSize ?? ''} numeric placeholder="Ej. 12"
        edit={packSize => update({ packSize })} />}
      {byRoll && <Input label="Metros por rollo" value={line.rollLength ?? ''} numeric placeholder="50, 100 u otra longitud"
        edit={rollLength => update({ rollLength })} />}
    </div>}
    <div className={styles.fields}>
      <Input label={byRoll ? 'Cantidad de rollos' : byPack ? 'Cantidad de empaques' : 'Cantidad facturada'} value={line.quantity} numeric edit={quantity => update({ quantity })} />
      <Input label={(byRoll ? 'Costo por rollo (' : byPack ? 'Costo por empaque (' : 'Costo unitario del proveedor (') + (currency === 'USD' ? 'USD' : 'Afl') + ')'} value={line.unitCost}
        numeric edit={unitCost => update({ unitCost })} />
      <label>Cuenta de inventario<select disabled={linked} value={inventoryAccounts.some(a => a.id === line.accountId) ? line.accountId : ''}
        onChange={e => update({ accountId: e.target.value })}>
        <option value="">Seleccionar cuenta</option>
        {inventoryAccounts.map(a => <option value={a.id} key={a.id}>{a.code} · {a.name}</option>)}
      </select></label>
      {currency === 'USD' && <Input label="Flete e importación de esta línea (%)" value={line.importOverride ?? ''}
        numeric placeholder="Usar porcentaje de la factura" edit={v => update({ importOverride: v.trim() ? v : null })} />}
    </div>
    {byRoll && <p className={styles.hint}>Se recibe el rollo completo. La venta y el control de existencias se hacen por metro.</p>}
    {!internal && !linked && selected && <><h3>{byRoll ? 'Precio y reparto por metro' : 'Precio y reparto del artículo'}</h3>
      {busy && <p role="status">Cargando la regla del catálogo…</p>}
      {policyError && <p role="alert" className={styles.error}>{policyError} <button type="button" onClick={retryPolicy}>Volver a cargar la regla</button></p>}
      {!busy && !policyError && <div className={styles.fields}>
        <Input label="Marketing (%)" value={line.marketing} numeric edit={marketing => update({ marketing })} />
        <Input label="Reserva de ganancia (%)" value={line.profit} numeric edit={profit => update({ profit })} />
        <Input label="Objetivo de operaciones (%)" value={line.operations} numeric edit={operations => update({ operations })} />
        <Input label={byRoll ? 'Precio de venta por metro (Afl)' : 'Precio de venta final (Afl)'} value={line.finalPrice} numeric placeholder="Usar precio sugerido"
          edit={finalPrice => update({ finalPrice })} />
      </div>}
    </>}
    {internal && <p className={styles.hint}>El costo puesto en Aruba se utiliza para reponer el insumo cuando se despacha o se consume.</p>}
  </>;
}

export function SupplierBillEditor({ accounts, userId, locked, save, cancel }: {
  accounts: Account[]; userId: string; locked: boolean; save: (data: object) => void; cancel: () => void;
}) {
  const [header, setHeader] = useState<SupplierBillHeader>(() => ({ date: arubaDateKey(), supplier: '', reference: '',
    currency: 'AWG', wire: '2', generalImport: '' }));
  const [lines, setLines] = useState<SupplierBillLine[]>(() => [newPurchaseLine()]);
  const [expanded, setExpanded] = useState<string | null>(lines[0].key);
  const [dir, setDir] = useState<Directories | null>(null);
  const [dirAttempt, setDirAttempt] = useState(0);
  const [dirError, setDirError] = useState('');
  const [policyState, setPolicyState] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const reads = useRef(new Map<string, number>());
  useEffect(() => {
    let active = true;
    setDirError('');
    Promise.all([listCanonicalCatalog(), getInventorySnapshot()]).then(([catalog, inventory]) => {
      if (active) setDir({ products: catalog.filter(i => catalogItemType(i) === 'Producto' && i.active !== false),
        internal: inventory.items.filter(i => i.itemKind === 'material' && !i.sellable && i.active !== false) });
    }).catch(e => { if (active) setDirError(errorText(e)); });
    return () => { active = false; };
  }, [dirAttempt, userId]);
  const patchHeader = (change: Partial<SupplierBillHeader>) => setHeader(current => ({ ...current, ...change }));
  const update = (key: string, patch: Partial<SupplierBillLine>) =>
    setLines(current => current.map(row => row.key === key ? { ...row, ...patch } : row));
  async function select(line: SupplierBillLine, use: PurchaseUse, value: string) {
    if (!dir) return;
    const seq = (reads.current.get(line.key) || 0) + 1;
    reads.current.set(line.key, seq);
    const setState = (v: string) => setPolicyState(current => ({ ...current, [line.key]: v }));
    const blank = newPurchaseLine(use);
    const sameItem = use === line.use && value === line.itemId;
    const resetRoll = !sameItem && (line.rollLength !== undefined || line.packSize !== undefined);
    const base = { ...blank, key: line.key, quantity: resetRoll ? '1' : line.quantity,
      unitCost: resetRoll ? '' : line.unitCost, rollLength: sameItem ? line.rollLength : undefined,
      packSize:sameItem ? line.packSize : undefined, importOverride: line.importOverride, accountId: use === line.use ? line.accountId : blank.accountId };
    setState('');
    if (!value || value === '__create__') {
      update(line.key, { ...base, isNew: value === '__create__', itemId: value === '__create__' ? crypto.randomUUID() : '',
        unit: value === '__create__' && use === 'equipment' ? 'unidad' : '' });
      return;
    }
    if (use === 'internal') {
      const item = dir.internal.find(i => i.id === value);
      if (item) update(line.key, { ...base, itemId: item.id, name: item.name, sku: item.sku || '', unit: item.unit });
      return;
    }
    const item = dir.products.find(i => i.id === value);
    if (!item) return;
    update(line.key, { ...base, itemId: item.id, name: item.name, sku: item.sku || '',
      expectedToken: item.catalogToken || null, unit: item.inventoryUnit || (use === 'equipment' ? 'unidad' : ''),
      finalPrice: typeof item.basePrice === 'number' ? item.basePrice.toFixed(2) : '' });
    setState('loading');
    try {
      const { policy } = await commercialRequest<{ policy: CatalogPolicy | null }>('get_allocation_policy', { catalogItemId: value }, undefined, userId);
      if (reads.current.get(line.key) !== seq) return;
      const otherReplacementCents = policy
        ? (use === 'equipment' ? 0 : policy.unitEquipmentCostCents)
          + (use === 'material' ? 0 : policy.unitMaterialsCostCents)
          + (use === 'consumable' ? 0 : policy.unitConsumablesCostCents) : 0;
      update(line.key, { expectedPolicyVersion: policy?.version || 0, otherReplacementCents, marketing: policy ? decimalCents(policy.marketingBps) : '',
        profit: policy ? decimalCents(policy.profitBps) : '', operations: policy?.operationsBps != null ? decimalCents(policy.operationsBps) : '' });
      setState('');
    } catch (e) { if (reads.current.get(line.key) === seq) setState(errorText(e)); }
  }
  const taxDate = arubaDateKey();
  const purchases = purchaseLinesWithSharedTerms(lines);
  const previews = purchases.map(line => {
    const base = line.baseKey && purchases.find(row => row.key === line.baseKey);
    const price = base && previewPurchaseLine(header, base, taxDate).quote?.allocation?.price;
    if (typeof price !== 'bigint') return previewPurchaseLine(header, line, taxDate);
    const finalPrice = String(price / 100n) + '.' + String(price % 100n).padStart(2, '0');
    return previewPurchaseLine(header, { ...line, finalPrice }, taxDate);
  });
  function useAsBase(line: SupplierBillLine, base: SupplierBillLine) {
    const terms = ({ rollLength, packSize, quantity, unitCost, importOverride }: SupplierBillLine) =>
      ({ rollLength, packSize, quantity, unitCost, importOverride });
    setLines(current => current.map(row => row.key === base.key ? { ...row, ...terms(line) }
      : row.key === line.key ? { ...row, ...terms(base) } : row));
    setExpanded(base.key);
  }
  const allCosts = previews.every(p => p.cost && p.cost.landed > 0n);
  const totals = previews.reduce((sum, p) => ({ supplier: sum.supplier + (p.cost?.supplierTotal ?? 0n),
    landed: sum.landed + (p.cost?.landedTotal ?? 0n) }), { supplier: 0n, landed: 0n });
  function submit() {
    setError('');
    const blocked = lines.find(line => Boolean(policyState[line.key]));
    if (blocked) { setExpanded(blocked.key); setError('Carga la regla vigente del artículo antes de registrar.'); return; }
    try {
      const activeParents = new Set(accounts.filter(a => a.active).map(a => a.parentId));
      const eligible = new Set(accounts.filter(a => a.type === 'inventory_asset' && a.active && !activeParents.has(a.id)).map(a => a.id));
      const invalidAccount = purchases.find(line => !eligible.has(line.accountId));
      if (invalidAccount) { setExpanded(invalidAccount.key); throw Error('Selecciona una cuenta de inventario activa para cada artículo.'); }
      save(supplierBillCommand(header, lines, taxDate));
    } catch (e) {
      const message = errorText(e), match = /^Línea (\d+) ·/.exec(message);
      if (match && lines[Number(match[1]) - 1]) setExpanded(lines[Number(match[1]) - 1].key);
      setError(message);
    }
  }
  return <form className={styles.panel} onSubmit={e => { e.preventDefault(); submit(); }}>
    <header className={styles.head}><div><h2>Nueva factura de proveedor</h2><p>Registra la compra y sus condiciones por artículo. Las unidades entran en inventario al confirmar la recepción.</p></div></header>
    <fieldset disabled={locked}>
      <div className={styles.fields}>
        <Input label="Proveedor" value={header.supplier} edit={supplier => patchHeader({ supplier })} />
        <Input label="Número de factura del proveedor" value={header.reference} edit={reference => patchHeader({ reference })} />
        <label>Fecha de factura<input type="date" required value={header.date} onChange={e => patchHeader({ date: e.target.value })} /></label>
        <label>Tipo de compra<select value={header.currency} onChange={e => patchHeader({ currency: e.target.value as 'USD' | 'AWG' })}>
          <option value="AWG">Local · Afl</option><option value="USD">Importación · USD</option></select></label>
      </div>
      {header.currency === 'USD' && <div className={styles.fields}>
        <Input label="Banco / wire (%)" numeric value={header.wire} edit={wire => patchHeader({ wire })} />
        <Input label="Flete e importación general (%)" numeric value={header.generalImport} edit={generalImport => patchHeader({ generalImport })} />
        <p className={styles.hint}>Cambio de cálculo · USD 1 = Afl 1,80</p>
      </div>}
      {dirError ? <p role="alert" className={styles.error}>{dirError} <button type="button" onClick={() => setDirAttempt(n => n + 1)}>Volver a cargar artículos</button></p>
        : !dir && <p role="status">Cargando catálogo e insumos…</p>}
      {purchases.map((line, index) => {
        const preview = previews[index];
        const base = line.baseKey && purchases.find(row => row.key === line.baseKey);
        const reference = base ? previews[purchases.indexOf(base)]?.cost : null;
        const roundedPack = preview.pack && preview.cost &&
          preview.pack.full.landed !== preview.cost.landed * BigInt(Number(line.packSize));
        const hasOtherSizes = purchases.some(row => row.baseKey === line.key);
        const canAdd = !base && line.itemId && (isPieceUnit(line.unit) || (line.use === 'material' && isMeterUnit(line.unit)));
        return <section className={css.purchaseLine} key={line.key}>
          <div className={css.lineHead}>
            <button type="button" className={css.lineToggle} aria-expanded={expanded === line.key}
              onClick={() => setExpanded(expanded === line.key ? null : line.key)}>
              {index + 1}. {line.name || 'Artículo pendiente'} {line.unit && <small>· {line.rollLength !== undefined
                ? (line.quantity + ' × ' + (line.rollLength || '…') + ' m' + (preview.roll ? ' = ' + preview.roll.metres + ' m' : ''))
                : line.packSize !== undefined ? line.quantity + ' × ' + (line.packSize || '…') + ' piezas' +
                  (preview.pack ? ' = ' + preview.pack.units + ' piezas' : '')
                : line.quantity + ' ' + line.unit}</small>}
              {hasOtherSizes && <small> · Base del artículo</small>}
              {base && <small> · Presentación de la línea {purchases.indexOf(base) + 1}</small>}
            </button>
            <button type="button" aria-label={'Quitar línea ' + (index + 1)} disabled={lines.length === 1 || hasOtherSizes} title={hasOtherSizes ? "Quita primero las presentaciones adicionales." : undefined} onClick={() => {
              reads.current.delete(line.key);
              setLines(current => current.filter(x => x.key !== line.key));
              if (expanded === line.key) setExpanded(lines.find(x => x.key !== line.key)?.key ?? null);
            }}>Quitar</button>
          </div>
          {dir && expanded === line.key && <div className={css.lineBody}>
            {hasOtherSizes && <p className={styles.hint}>
              {line.use !== 'internal' && 'La presentación base fija el costo de referencia, el precio y el reparto en el catálogo. '}
              Cada presentación conserva su costo de compra. Quita las adicionales para cambiar de artículo.</p>}
            {base && <p className={styles.hint}>Esta presentación comparte artículo y cuenta con la línea {purchases.indexOf(base) + 1}.
              {line.use !== 'internal' && ' La estimación usa el costo de esta presentación y el precio de venta de la línea base.'}</p>}
            <PurchaseLineEditor line={line} hasOtherSizes={hasOtherSizes} directories={dir} accounts={accounts} currency={header.currency}
              update={change => update(line.key, change)} select={(use, val) => void select(line, use, val)}
              busy={policyState[line.key] === 'loading'} policyError={policyState[line.key] === 'loading' ? undefined : policyState[line.key]}
              retryPolicy={() => void select(line, line.use, line.itemId)} />
            {preview.cost && <div className={css.figure}>
              {preview.pack && <>
                <span>Piezas por recibir <b>{preview.pack.count} × {line.packSize} = {preview.pack.units}</b></span>
                <span>Costo en Aruba por empaque <b>Afl {amount(preview.pack.full.landed)}</b></span>
              </>}
              {preview.roll && <>
                <span>Metros por recibir <b>{preview.roll.count} × {line.rollLength} m = {preview.roll.metres} m</b></span>
                <span>Costo en Aruba por rollo <b>Afl {amount(preview.roll.full.landed)}</b></span>
              </>}
              <span>{preview.roll ? 'Costo en Aruba por metro' : 'Costo puesto en Aruba por unidad'} <b>Afl {amount(preview.cost.landed)}</b></span>
              {!!line.otherReplacementCents && <span>Otros costos de reposición ya aprobados <b>Afl {amount(BigInt(line.otherReplacementCents))}</b></span>}
              {preview.quote && !base && <span>{preview.roll ? 'Precio sugerido por metro' : 'Precio sugerido'} <b>Afl {amount(preview.quote.recommended)}</b></span>}
              {line.use !== 'internal' && <span>Impuesto global <b>{salesTaxBpsOn(taxDate) / 100} %</b></span>}
            </div>}
            {roundedPack && preview.pack && <p role="status" className={styles.hint}>
              <b>Costo unitario redondeado.</b> El precio sugerido usa centavos por pieza. La reposición física reparte
              Afl {amount(preview.pack.full.landed)} entre {line.packSize} piezas con redondeo acumulado.
            </p>}
            {reference && preview.cost && reference.landed !== preview.cost.landed &&
              <p role="status" className={styles.hint}>
                <b>El costo difiere de la base de Afl {amount(reference.landed)} por {isMeterUnit(line.unit) ? 'metro' : 'pieza'}.</b>
                {preview.roll ? ' Cada rollo se valora por su propio lote.' : isMeterUnit(line.unit) ? ' La última recepción fija la reposición de los metros sueltos.' :
                  ' La última recepción confirmada fija el costo de reposición de las piezas sueltas.'}
              </p>}
            {preview.quote?.allocation && (
              preview.quote.allocation.operations < 0n ? <p role="alert" className={styles.error}>
                Al precio elegido faltan Afl {amount(-preview.quote.allocation.operations)} para cubrir el costo y los fondos asignados.
              </p> : <p className={styles.hint}>{preview.roll ? 'Por metro vendido' : 'Por unidad vendida'} quedan Afl {amount(preview.quote.allocation.operations)} para operaciones al precio final de Afl {amount(preview.quote.allocation.price)}.</p>
            )}
            {canAdd && <div><button type="button" disabled={lines.length >= 50 || Boolean(policyState[line.key])}
              onClick={() => {
                const extra = { ...line, baseKey:line.key, key:crypto.randomUUID(), quantity:'1', unitCost:'',
                  rollLength:isMeterUnit(line.unit) ? '' : undefined, packSize:isPieceUnit(line.unit) ? '' : undefined };
                setLines(current => [...current, extra]);
                setExpanded(extra.key);
              }}>Añadir otra presentación del mismo artículo</button></div>}
            {base && line.use !== 'internal' && !preview.error && <div><button type="button" onClick={() => useAsBase(line, base)}>
              Usar esta presentación como base del artículo</button></div>}
          </div>}
        </section>;
      })}
      <div><button type="button" disabled={!dir || lines.length >= 50} onClick={() => {
        const line = newPurchaseLine(); setLines(current => [...current, line]); setExpanded(line.key);
      }}>Añadir artículo</button></div>
      {purchases.some(line => line.packSize !== undefined) && <p className={styles.hint}>
        Las cajas ingresan como piezas sueltas. Para su reposición se usa el costo de la última recepción confirmada.
      </p>}
      {allCosts && <dl className={styles.totals}><div><dt>Factura del proveedor</dt><dd>{header.currency === 'USD' ? 'USD' : 'Afl'} {amount(totals.supplier)}</dd></div>
        <div><dt>Valor de la compra puesta en Aruba</dt><dd>Afl {amount(totals.landed)}</dd></div></dl>}
      {error && <p role="alert" className={styles.error}>{error}</p>}
      <div className={styles.actions}><button type="button" onClick={cancel}>Cancelar</button>
        <button className={styles.primary} disabled={!dir}>Registrar pendiente de recibir</button></div>
    </fieldset>
  </form>;
}
