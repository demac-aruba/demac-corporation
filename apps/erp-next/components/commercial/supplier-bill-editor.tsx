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
      <label>Item Type<select disabled={hasOtherSizes} value={line.use} onChange={e => select(e.target.value as PurchaseUse, '')}>
        {Object.entries(purchaseUses).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
      </select></label>
      <label>Catalog Item<select disabled={hasOtherSizes} value={selected} onChange={e => select(line.use, e.target.value)}>
        <option value="">Select an item</option><option value="__create__">+ Create an item with this bill</option>
        {candidates.map(item => <option key={item.id} value={item.id}>{item.sku ? item.sku + ' · ' : ''}{item.name}</option>)}
      </select></label>
    </div>}
    {selected && <div className={styles.fields}>
      {!linked && <><Input label="Item Name" value={line.name} readOnly={!line.isNew} edit={name => update({ name })} />
      <Input label="SKU" value={line.sku} readOnly={!line.isNew} edit={sku => update({ sku })} /></>}
      <label>Purchase Packaging
        <select value={byRoll ? 'roll' : byPack ? 'pack' : 'base'} onChange={e => {
          const roll = e.target.value === 'roll', pack = e.target.value === 'pack';
          update({ rollLength: roll ? '' : undefined, packSize: pack ? '' : undefined, quantity: '1', unitCost: '',
            unit: roll && !isMeterUnit(line.unit) ? 'm' : pack && !isPieceUnit(line.unit) ? 'unidad' : line.unit });
        }}>
          <option value="base">Per inventory unit</option>
          {line.use === 'material' && <option value="roll" disabled={lockedUnit && !isMeterUnit(line.unit)}>Rolls · sold by the meter</option>}
          <option value="pack" disabled={lockedUnit && !isPieceUnit(line.unit)}>Box or pack · tracked by the piece</option>
        </select>
      </label>
      <Input label={line.use === 'material' ? 'Inventory and Sales Unit' : 'Purchase Unit'}
        value={line.unit} placeholder="Unit, meter, liter…" limit={40} readOnly={byRoll || byPack || lockedUnit} edit={unit => update({ unit })} />
      {byPack && <Input label="Pieces per Pack" value={line.packSize ?? ''} numeric placeholder="e.g. 12"
        edit={packSize => update({ packSize })} />}
      {byRoll && <Input label="Meters per Roll" value={line.rollLength ?? ''} numeric placeholder="50, 100 or another length"
        edit={rollLength => update({ rollLength })} />}
    </div>}
    <div className={styles.fields}>
      <Input label={byRoll ? 'Number of Rolls' : byPack ? 'Number of Packs' : 'Billed Quantity'} value={line.quantity} numeric edit={quantity => update({ quantity })} />
      <Input label={(byRoll ? 'Cost per Roll (' : byPack ? 'Cost per Pack (' : 'Supplier Unit Cost (') + (currency === 'USD' ? 'USD' : 'Afl') + ')'} value={line.unitCost}
        numeric edit={unitCost => update({ unitCost })} />
      <label>Inventory Account<select disabled={linked} value={inventoryAccounts.some(a => a.id === line.accountId) ? line.accountId : ''}
        onChange={e => update({ accountId: e.target.value })}>
        <option value="">Select an account</option>
        {inventoryAccounts.map(a => <option value={a.id} key={a.id}>{a.code} · {a.name}</option>)}
      </select></label>
      {currency === 'USD' && <Input label="Freight and Import Costs for This Line (%)" value={line.importOverride ?? ''}
        numeric placeholder="Use bill percentage" edit={v => update({ importOverride: v.trim() ? v : null })} />}
    </div>
    {byRoll && <p className={styles.hint}>Receive the full roll. Sales and inventory are tracked by the meter.</p>}
    {!internal && !linked && selected && <><h3>{byRoll ? 'Price and Allocation per Meter' : 'Item Price and Allocation'}</h3>
      {busy && <p role="status">Loading catalog rule…</p>}
      {policyError && <p role="alert" className={styles.error}>{policyError} <button type="button" onClick={retryPolicy}>Reload Rule</button></p>}
      {!busy && !policyError && <div className={styles.fields}>
        <Input label="Marketing (%)" value={line.marketing} numeric edit={marketing => update({ marketing })} />
        <Input label="Profit Reserve (%)" value={line.profit} numeric edit={profit => update({ profit })} />
        <Input label="Operations Target (%)" value={line.operations} numeric edit={operations => update({ operations })} />
        <Input label={byRoll ? 'Selling Price per Meter (Afl)' : 'Final Selling Price (Afl)'} value={line.finalPrice} numeric placeholder="Use suggested price"
          edit={finalPrice => update({ finalPrice })} />
      </div>}
    </>}
    {internal && <p className={styles.hint}>The landed cost in Aruba determines the replacement cost when the supply is issued or consumed.</p>}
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
    // A failed policy lookup can be retried for the same item. A different SKU
    // must never silently inherit the previous item's account or purchase terms.
    const changed = Boolean(line.itemId) && !sameItem;
    const base = { ...blank, key: line.key, quantity: changed ? '1' : line.quantity,
      unitCost: changed ? '' : line.unitCost, rollLength: sameItem ? line.rollLength : undefined,
      packSize:sameItem ? line.packSize : undefined, importOverride: changed ? null : line.importOverride,
      accountId: changed ? '' : use === line.use ? line.accountId : blank.accountId };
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
    if (blocked) { setExpanded(blocked.key); setError('Load the current item rule before recording the bill.'); return; }
    try {
      const activeParents = new Set(accounts.filter(a => a.active).map(a => a.parentId));
      const eligible = new Set(accounts.filter(a => a.type === 'inventory_asset' && a.active && !activeParents.has(a.id)).map(a => a.id));
      const invalidAccount = purchases.find(line => !eligible.has(line.accountId));
      if (invalidAccount) { setExpanded(invalidAccount.key); throw Error('Select an active inventory account for each item.'); }
      save(supplierBillCommand(header, lines, taxDate));
    } catch (e) {
      const message = errorText(e), match = /^Line (\d+) ·/.exec(message);
      if (match && lines[Number(match[1]) - 1]) setExpanded(lines[Number(match[1]) - 1].key);
      setError(message);
    }
  }
  return <form className={styles.panel} onSubmit={e => { e.preventDefault(); submit(); }}>
    <header className={styles.head}><div><h2>New Supplier Bill</h2><p>Enter purchase terms for each item. Confirm receipt to add the items to inventory.</p></div></header>
    <fieldset disabled={locked}>
      <div className={styles.fields}>
        <Input label="Supplier" value={header.supplier} edit={supplier => patchHeader({ supplier })} />
        <Input label="Supplier Bill Number" value={header.reference} edit={reference => patchHeader({ reference })} />
        <label>Bill Date<input type="date" required value={header.date} onChange={e => patchHeader({ date: e.target.value })} /></label>
        <label>Purchase Type<select value={header.currency} onChange={e => patchHeader({ currency: e.target.value as 'USD' | 'AWG' })}>
          <option value="AWG">Local · Afl</option><option value="USD">Import · USD</option></select></label>
      </div>
      {header.currency === 'USD' && <div className={styles.fields}>
        <Input label="Bank Transfer Fee (%)" numeric value={header.wire} edit={wire => patchHeader({ wire })} />
        <Input label="Default Freight and Import Costs (%)" numeric value={header.generalImport} edit={generalImport => patchHeader({ generalImport })} />
        <p className={styles.hint}>Exchange rate · USD 1 = Afl 1.80</p>
      </div>}
      {dirError ? <p role="alert" className={styles.error}>{dirError} <button type="button" onClick={() => setDirAttempt(n => n + 1)}>Reload Items</button></p>
        : !dir && <p role="status">Loading catalog and supplies…</p>}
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
              {index + 1}. {line.name || 'Pending Item'} {line.unit && <small>· {line.rollLength !== undefined
                ? (line.quantity + ' × ' + (line.rollLength || '…') + ' m' + (preview.roll ? ' = ' + preview.roll.metres + ' m' : ''))
                : line.packSize !== undefined ? line.quantity + ' × ' + (line.packSize || '…') + ' pieces' +
                  (preview.pack ? ' = ' + preview.pack.units + ' pieces' : '')
                : line.quantity + ' ' + line.unit}</small>}
              {hasOtherSizes && <small> · Base packaging</small>}
              {base && <small> · Packaging for line {purchases.indexOf(base) + 1}</small>}
            </button>
            <button type="button" aria-label={'Remove Line ' + (index + 1)} disabled={lines.length === 1 || hasOtherSizes} title={hasOtherSizes ? "Remove the additional packaging options first." : undefined} onClick={() => {
              reads.current.delete(line.key);
              setLines(current => current.filter(x => x.key !== line.key));
              if (expanded === line.key) setExpanded(lines.find(x => x.key !== line.key)?.key ?? null);
            }}>Remove</button>
          </div>
          {dir && expanded === line.key && <div className={css.lineBody}>
            {hasOtherSizes && <p className={styles.hint}>
              {line.use !== 'internal' && 'The base packaging sets the reference cost, price and allocation in the catalog. '}
              Each packaging option retains its purchase cost. Remove additional options to change the item.</p>}
            {base && <p className={styles.hint}>This packaging uses the same item and account as line {purchases.indexOf(base) + 1}.
              {line.use !== 'internal' && ' The calculation uses the cost of this packaging and the selling price from the base line.'}</p>}
            <PurchaseLineEditor line={line} hasOtherSizes={hasOtherSizes} directories={dir} accounts={accounts} currency={header.currency}
              update={change => update(line.key, change)} select={(use, val) => void select(line, use, val)}
              busy={policyState[line.key] === 'loading'} policyError={policyState[line.key] === 'loading' ? undefined : policyState[line.key]}
              retryPolicy={() => void select(line, line.use, line.itemId)} />
            {preview.cost && <div className={css.figure}>
              {preview.pack && <>
                <span>Pieces to Receive <b>{preview.pack.count} × {line.packSize} = {preview.pack.units}</b></span>
                <span>Landed Cost per Pack <b>Afl {amount(preview.pack.full.landed)}</b></span>
              </>}
              {preview.roll && <>
                <span>Meters to Receive <b>{preview.roll.count} × {line.rollLength} m = {preview.roll.metres} m</b></span>
                <span>Landed Cost per Roll <b>Afl {amount(preview.roll.full.landed)}</b></span>
              </>}
              <span>{preview.roll ? 'Landed Cost per Meter' : 'Landed Cost per Unit'} <b>Afl {amount(preview.cost.landed)}</b></span>
              {!!line.otherReplacementCents && <span>Other Approved Replacement Costs <b>Afl {amount(BigInt(line.otherReplacementCents))}</b></span>}
              {preview.quote && !base && <span>{preview.roll ? 'Suggested Price per Meter' : 'Suggested Price'} <b>Afl {amount(preview.quote.recommended)}</b></span>}
              {line.use !== 'internal' && <span>Overall Tax Rate <b>{salesTaxBpsOn(taxDate) / 100} %</b></span>}
            </div>}
            {roundedPack && preview.pack && <p role="status" className={styles.hint}>
              <b>Rounded unit cost.</b> The suggested price uses whole cents per piece. Replenishment spreads Afl {amount(preview.pack.full.landed)} across {line.packSize} pieces using cumulative rounding.
            </p>}
            {reference && preview.cost && reference.landed !== preview.cost.landed &&
              <p role="status" className={styles.hint}>
                <b>This cost differs from the base cost of Afl {amount(reference.landed)} per {isMeterUnit(line.unit) ? 'meter' : 'piece'}.</b>
                {preview.roll ? ' Each roll is valued by its own lot.' : isMeterUnit(line.unit) ? ' The latest receipt sets the replacement cost for individual meters.' :
                  ' The latest confirmed receipt sets the replacement cost for individual pieces.'}
              </p>}
            {preview.quote?.allocation && (
              preview.quote.allocation.operations < 0n ? <p role="alert" className={styles.error}>
                The selected price falls short by Afl {amount(-preview.quote.allocation.operations)} after costs and fund allocations.
              </p> : <p className={styles.hint}>{preview.roll ? 'Each meter sold' : 'Each unit sold'} leaves Afl {amount(preview.quote.allocation.operations)} for operations at a final price of Afl {amount(preview.quote.allocation.price)}.</p>
            )}
            {canAdd && <div><button type="button" disabled={lines.length >= 50 || Boolean(policyState[line.key])}
              onClick={() => {
                const extra = { ...line, baseKey:line.key, key:crypto.randomUUID(), quantity:'1', unitCost:'',
                  rollLength:isMeterUnit(line.unit) ? '' : undefined, packSize:isPieceUnit(line.unit) ? '' : undefined };
                setLines(current => [...current, extra]);
                setExpanded(extra.key);
              }}>Add Packaging for This Item</button></div>}
            {base && line.use !== 'internal' && !preview.error && <div><button type="button" onClick={() => useAsBase(line, base)}>
              Use as Base Packaging</button></div>}
          </div>}
        </section>;
      })}
      <div><button type="button" disabled={!dir || lines.length >= 50} onClick={() => {
        const line = newPurchaseLine(); setLines(current => [...current, line]); setExpanded(line.key);
      }}>Add Item</button></div>
      {purchases.some(line => line.packSize !== undefined) && <p className={styles.hint}>
        Boxes enter inventory as individual pieces. The latest confirmed receipt sets their replacement cost.
      </p>}
      {allCosts && <dl className={styles.totals}><div><dt>Supplier Bill</dt><dd>{header.currency === 'USD' ? 'USD' : 'Afl'} {amount(totals.supplier)}</dd></div>
        <div><dt>Total Landed Cost in Aruba</dt><dd>Afl {amount(totals.landed)}</dd></div></dl>}
      {error && <p role="alert" className={styles.error}>{error}</p>}
      <div className={styles.actions}><button type="button" onClick={cancel}>Cancel</button>
        <button className={styles.primary} disabled={!dir}>Record Bill Pending Receipt</button></div>
    </fieldset>
  </form>;
}
