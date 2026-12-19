'use client';
import { useEffect, useState } from 'react';
import { useAuth } from '@/components/auth/auth-provider';
import { commercialRequest } from '@/lib/commercial-workspace';
import { listCanonicalCatalog } from '@/lib/service-catalog';
import { getInventorySnapshot, type InventoryItem, type InventoryLocation } from '@/lib/inventory-authority';
import { money, type Expense } from './accounting-model';
import { isMeterUnit, pendingUnits, receivedUnits, supplierReceiptUnits } from './supplier-bill-model';
import { errorText } from './accounting-shell';
import styles from './accounting.module.css';

type Line = Expense['lines'][number];
type StockItem = Pick<InventoryItem, 'id' | 'itemKind' | 'name' | 'sku' | 'unit'>;
type Directory = { items: StockItem[]; locations: Pick<InventoryLocation, 'id' | 'name'>[] };
export type StockDraft = { selection: string; quantity: string; locationId: string };
export function stockDraft(line?: Line): StockDraft {
  const order = line?.stockOrder;
  return { selection: order ? order.itemKind + '/' + order.itemId : '',
    quantity: order ? String(order.quantity) : '', locationId: order?.locationId || 'WH-MAIN' };
}

// Finance can identify a prior purchase without acquiring warehouse access.
async function loadDirectory(finance: boolean, uid: string): Promise<Directory> {
  if (!finance) {
    const snapshot = await getInventorySnapshot();
    return { items:snapshot.items.filter(item => item.active !== false),
      locations:snapshot.locations.filter(location => location.active && !location.readOnly && location.type !== 'legacy') };
  }
  const catalog = await listCanonicalCatalog();
  const items: StockItem[] = catalog.filter(row => row.active !== false && row.itemType === 'Producto')
    .map(row => ({ id:row.id, itemKind:'product', name:row.name, sku:row.sku, unit:row.inventoryUnit || 'unit' }));
  let cursor: string | null = null;
  do {
    const page: { items: Omit<StockItem, 'itemKind'>[]; nextCursor:string | null } =
      await commercialRequest('list_internal_stock_items', { limit:50, cursor }, undefined, uid);
    for (const row of page.items) items.push({ ...row, itemKind:'material' });
    cursor = page.nextCursor;
  } while (cursor);
  return { items, locations:[{id:'WH-MAIN', name:'Main Warehouse'}, {id:'OFFICE-MAIN', name:'Main Office'}] };
}

export function useOrderDirectory(enabled: boolean) {
  const { principal } = useAuth();
  const [values, setValues] = useState<Directory | null>(null);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    setValues(null);
    setError('');
    if (enabled) loadDirectory(principal.role === 'finance', principal.userId).then(data => {
      if (active) setValues(data);
    }).catch(e => { if (active) setError(errorText(e)); });
    return () => { active = false; };
  }, [enabled, principal.userId, principal.role, retry]);
  return { values, error, reload: () => setRetry(n => n + 1) };
}

export function orderCommand(directory: Directory | null, draft?: StockDraft) {
  const item = directory?.items.find(row => row.itemKind + '/' + row.id === draft?.selection);
  const quantity = draft?.quantity.trim().replace(',', '.') || '';
  if (!draft || !item || !directory?.locations.some(row => row.id === draft.locationId) ||
      !/^\d+(?:\.\d{1,3})?$/.test(quantity) || Number(quantity) <= 0)
    throw Error('Choose the billed item and destination, then enter a positive quantity with up to three decimal places.');
  return { itemKind:item.itemKind, itemId:item.id, unit:item.unit, sku:item.sku || '',
    quantity:Number(quantity), locationId:draft.locationId };
}

export function OrderFields({ draft, directory, update }: {
  draft:StockDraft; directory:ReturnType<typeof useOrderDirectory>; update:(draft:StockDraft) => void;
}) {
  if (directory.error) return <p className={styles.error} role="alert">{directory.error}{' '}
    <button type="button" onClick={directory.reload}>Reload Items</button></p>;
  if (!directory.values) return <p role="status">Loading inventory items…</p>;
  const {items, locations} = directory.values;
  const selected = items.find(item => item.itemKind + '/' + item.id === draft.selection);
  return <div className={styles.fields}>
    <label>Billed Item
      <select required value={selected ? draft.selection : ''} onChange={e => update({...draft, selection:e.target.value, quantity:''})}>
        <option value="">Select an item</option>
        {items.map(item => <option key={item.itemKind + '/' + item.id} value={item.itemKind + '/' + item.id}>
          {item.sku || item.id} · {item.name} · {item.itemKind === 'product' ? 'Product' : 'Supply'}
        </option>)}
      </select>
    </label>
    <label>Billed Quantity{selected && ' · ' + selected.unit}
      <input inputMode="decimal" required value={draft.quantity} onChange={e => update({...draft, quantity:e.target.value})} />
    </label>
    <label>Receive At
      <select required value={locations.some(loc => loc.id === draft.locationId) ? draft.locationId : ''}
        onChange={e => update({...draft, locationId:e.target.value})}>
        <option value="">Select a destination</option>
        {locations.map(loc => <option key={loc.id} value={loc.id}>{loc.name}</option>)}
      </select>
    </label>
  </div>;
}

type ReceiptProps = {
  expense: Expense; line: Line; disabled:boolean; submit:(data:object) => void; cancel:() => void;
};

export function StockReviewForm({ expense, line, disabled, submit, cancel }: ReceiptProps) {
  const [draft, setDraft] = useState(() => stockDraft(line));
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const directory = useOrderDirectory(true);
  return <form className={styles.panel} onSubmit={event => {
    event.preventDefault();
    try {
      const stockOrder = orderCommand(directory.values, draft);
      submit({id:expense.id, expectedVersion:expense.version, reason:reason.trim(), stockReview:{lineId:line.lineId, stockOrder}});
    } catch (e) { setError(errorText(e)); }
  }}>
    <h2>Match Purchase to Inventory</h2>
    <p>{expense.supplier} · {expense.reference} · {line.description} · {money(line.amountCents)}</p>
    <p className={styles.hint}>Check the original bill. This identifies a pending purchase without changing financial amounts, previous receipts or stock.</p>
    <fieldset disabled={disabled}>
      <OrderFields directory={directory} draft={draft} update={setDraft} />
      <label>Reason for Match<input required maxLength={500} value={reason} onChange={e => setReason(e.target.value)} /></label>
      {error && <p role="alert" className={styles.error}>{error}</p>}
      <div className={styles.actions}>
        <button type="button" onClick={cancel}>Cancel</button>
        <button className={styles.primary} disabled={!directory.values || !reason.trim()}>Save Item Match</button>
      </div>
    </fieldset>
  </form>;
}

export function StockReceiptForm({ expense, line, disabled, submit, cancel }: ReceiptProps) {
  const order = line.stockOrder;
  if (!order) return <p role="alert">Ask Finance to match this purchase before receiving it.</p>;
  return <form className={styles.panel} onSubmit={event => {
    event.preventDefault();
    submit({ expenseId:expense.id, lineId:line.lineId, expectedExpenseVersion:expense.version, itemKind:order.itemKind,
      itemId:order.itemId, locationId:order.locationId, quantity:order.quantity });
  }}>
    <h2>Receive Goods</h2>
    <p>{expense.supplier} · {expense.reference} · {line.description}</p>
    <p><b>{order.sku || order.itemId} · {order.itemName}</b> · {order.quantity} {order.unit} · {order.locationId}</p>
    <p className={styles.hint}>Confirm the full delivery at the recorded location. If the item, quantity or destination differs, cancel and ask Finance to review the bill.</p>
    <fieldset disabled={disabled}>
      <div className={styles.actions}>
        <button type="button" onClick={cancel}>Cancel</button>
        <button className={styles.primary}>Confirm Stock Receipt</button>
      </div>
    </fieldset>
  </form>;
}

export function SupplierStockReceiptForm({
  expense, line, disabled, submit, cancel,
}: {
  expense: Expense;
  line: Expense['lines'][number];
  disabled: boolean;
  submit: (data: object) => void;
  cancel: () => void;
}) {
  const pending = pendingUnits(expense, line);
  const roll = line.purchase?.rollLength;
  const pack = line.purchase?.packSize;
  const [quantity, setQuantity] = useState(() => String(roll ? Math.min(1000, pending / roll) : pack ? pending / pack : pending));
  const [error, setError] = useState('');
  const purchase = line.purchase;
  if (!purchase) return null;
  const reference = purchase.presentationOf ? expense.lines[purchase.presentationOf - 1]?.purchase : null;
  const roundedPack = pack && purchase.packLandedCostCents != null &&
    BigInt(purchase.packLandedCostCents) !== BigInt(purchase.unitLandedCostCents) * BigInt(pack);
  return (
    <form className={styles.panel} onSubmit={e => {
      e.preventDefault();
      let units;
      try { units = supplierReceiptUnits(purchase, pending, quantity); }
      catch (err) { setError(errorText(err)); return; }
      submit({ expenseId: expense.id, expectedExpenseVersion: expense.version, lineId: line.lineId,
        itemId: purchase.itemId, itemKind: purchase.itemKind, locationId: 'WH-MAIN', quantity: units });
    }}>
      <h2>Receive at Main Warehouse</h2>
      <p>{expense.supplier} · {expense.reference} · {line.description}</p>
      <p className={styles.hint}>Billed {purchase.quantity} · Received {receivedUnits(expense, line.lineId)} · Pending {pending} {purchase.unit}</p>
      <fieldset disabled={disabled}>
        <label>{roll ? 'Rolls received, each ' + roll + ' m'
          : pack ? 'Packs received, each ' + pack + ' pieces' : 'Quantity received at warehouse (' + purchase.unit + ')'}
          <input required inputMode={roll || pack ? 'numeric' : 'decimal'} value={quantity} onChange={e => {setError(''); setQuantity(e.target.value);}} />
        </label>
        {(pack || reference && !roll) && <p className={styles.hint}>
          This receipt will set the replacement cost for {isMeterUnit(purchase.unit) ? 'individual meters' : 'individual pieces'}.
          {roundedPack && purchase.packLandedCostCents != null && <>
            {' '}The unit cost of {money(purchase.unitLandedCostCents)} is rounded. Replenishment is calculated at {money(purchase.packLandedCostCents)} per {pack} pieces.
          </>}
          {reference && reference.unitLandedCostCents !== purchase.unitLandedCostCents &&
            <> The base packaging on this bill costs {money(reference.unitLandedCostCents)} per {isMeterUnit(purchase.unit) ? 'meter' : 'piece'}.</>}
        </p>}
        {pack && <p className={styles.hint}>Pending {pending / pack} packs.
          {/^[0-9]+$/.test(quantity) && Number(quantity) > 0 && Number(quantity) * pack <= pending &&
            ' The warehouse will receive ' + (Number(quantity) * pack) + ' pieces, leaving ' + (pending - Number(quantity) * pack) + ' pieces pending.'}
        </p>}
        {roll && <p className={styles.hint}>
          Pending {pending / roll} rolls.
          {/^[0-9]+$/.test(quantity) && Number(quantity) > 0 && Number(quantity) <= 1000 && Number(quantity) * roll <= pending &&
            ' The warehouse will receive ' + (Number(quantity) * roll) + ' m, leaving ' + (pending - Number(quantity) * roll) + ' m pending.'}
        </p>}
        {error && <p role="alert" className={styles.error}>{error}</p>}
        <div className={styles.actions}>
          <button type="button" onClick={cancel}>Cancel</button>
          <button className={styles.primary}>Confirm Receipt</button>
        </div>
      </fieldset>
    </form>
  );
}
