'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  createInventoryRequestId, inventoryQuantityStep, InventoryRequestError, lookupInventoryReference,
  parseStockQuantity, recordInventoryIncident, type EquipmentReference, type InventoryIncident,
  type InventoryItem, type InventoryMovement,
} from '../../lib/inventory-authority';
import { rollLabel, stockByRoll, stockUnitLabel } from '../../lib/inventory-rolls';
import styles from './consolidated-inventory-workspace.module.css';

const labels = {
  stock_damage: 'Damage', stock_loss: 'Loss', stock_waste: 'Waste', stock_internal_use: 'Internal use',
  customer_return: 'Customer Return', serial_registration: 'Serial number and warranty',
  received: 'Received', delivered: 'Delivered', returned: 'Returned', stock_count_adjustment: 'Physical count',
  supplier_purchase_receipt: 'Purchase receipt', commercial_reservation_committed: 'Customer delivery',
};
export function incidentLabel(type: string) {
  return Object.hasOwn(labels, type) ? labels[type as keyof typeof labels] : type.replaceAll('_', ' ');
}

export type IncidentSelection = {
  item: InventoryItem; locationId: string; type: InventoryIncident['type']; source?: InventoryMovement;
};
type ActionProps = { items: InventoryItem[]; select: (selection: IncidentSelection) => void };

export function ReferenceActions({ items, select, row, userId }: ActionProps & { row: InventoryMovement; userId: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (row.itemKind !== 'product' || !['commercial_reservation_committed', 'supplier_purchase_receipt'].includes(row.type)) return null;
  const item = items.find(i => i.id === row.itemId && i.itemKind === 'product');
  if (!item) return null;
  async function open(product: InventoryItem, type: 'customer_return' | 'serial_registration') {
    if (busy) return;
    setBusy(true); setError('');
    try {
      const { movement } = await lookupInventoryReference({ movementId: row.id }, userId);
      if (!movement || movement.itemId !== product.id || movement.type !== row.type)
        throw Error('The movement changed. Refresh the history.');
      if (movement.quantity <= (movement.returnedQuantity || 0))
        throw Error('This delivery has already been returned in full.');
      if (type === 'serial_registration' && movement.quantity <= (movement.returnedQuantity || 0) + (movement.registeredSerials || 0))
        throw Error('All available units in this movement already have serial numbers.');
      select({ item: product, locationId: 'WH-MAIN', source: movement, type });
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Check the movement.'); }
    finally { setBusy(false); }
  }
  return <>
    {row.type === 'commercial_reservation_committed' &&
      <button type="button" disabled={busy} onClick={() => void open(item, 'customer_return')}>Receive return</button>}
    {item.inventoryUse === 'equipment' &&
      <button type="button" disabled={busy} onClick={() => void open(item, 'serial_registration')}>Register serial number</button>}
    {error && <small role="alert">{error}</small>}
  </>;
}

export function InventoryReferenceSearch({ items, select, userId }: ActionProps & { userId: string }) {
  const [bySerial, setBySerial] = useState(false);
  const [serial, setSerial] = useState<EquipmentReference>();
  const [row, setRow] = useState<InventoryMovement>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  function clear() { setRow(undefined); setSerial(undefined); setError(''); }
  async function lookup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    const value = String(form.get('reference')).trim();
    if (!value) return;
    clear(); setBusy(true);
    try {
      const result = await lookupInventoryReference(bySerial ? { itemId: String(form.get('itemId')), serial: value } : { movementId: value }, userId);
      setRow(result.movement);
      setSerial(result.serial);
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not retrieve the record.'); }
    finally { setBusy(false); }
  }
  return <section className={styles.panel}>
    <header className={styles.panelHead}><div><strong>Returns, Serial Numbers and Warranties</strong>
      <span>Search by reference or select a delivery or receipt from the movement history.</span></div></header>
    <form className={styles.form} onSubmit={lookup} onChange={clear}>
      <label>Search by<select disabled={busy} value={bySerial ? 'serial' : 'movement'} onChange={e => setBySerial(e.target.value === 'serial')}>
        <option value="movement">Movement ID</option><option value="serial">Equipment serial number</option></select></label>
      {bySerial && <label>Product<select name="itemId" disabled={busy} required defaultValue="">
        <option value="" disabled>Select equipment</option>
        {items.filter(i => i.itemKind === 'product' && i.inventoryUse === 'equipment').map(i =>
          <option key={i.id} value={i.id}>{i.name} · {i.sku || i.id}</option>)}</select></label>}
      <label>{bySerial ? 'Serial number' : 'Receipt, delivery or return ID'}
        <input key={String(bySerial)} name="reference" required maxLength={bySerial ? 96 : 180} disabled={busy} /></label>
      <div><button className={styles.primary} disabled={busy}>Find reference</button></div>
      {error && <p role="alert" className={styles.wide}>{error}</p>}
      {serial && <div className={styles.wide}>
        <strong>{serial.serial} · {incidentLabel(serial.status)}</strong>
        <p>Receipt {serial.receiptId || 'unknown'} · Delivery {serial.deliveryId || 'unknown'}</p>
        <p>Supplier warranty expires {serial.supplierWarrantyUntil || 'not recorded'} · Sales warranty expires {serial.warrantyUntil || 'not recorded'}</p>
      </div>}
      {row && <div className={styles.wide}><strong>{row.itemName} · {incidentLabel(row.type)}</strong>
        {row.type === 'customer_return' ? <>
          <p>Return {row.id} · {row.quantity} returned to stock</p>
          <p>Invoice {row.saleId} · Delivery {row.originalMovementId}</p>
          {row.previousReturnId && <p>Previous return {row.previousReturnId}</p>}
        </> : <>
          <p>{row.quantity} originally · {row.returnedQuantity} returned · {row.registeredSerials} linked serial numbers</p>
          {row.lastReturnId && <p>Latest return {row.lastReturnId}</p>}
        </>}
        <ReferenceActions items={items} select={select} userId={userId} row={row} /></div>}
    </form>
  </section>;
}

export function InventoryIncidents({ selection, userId, close, onSaved }: {
  selection: IncidentSelection | null; userId: string; close: () => void; onSaved: (movement: InventoryMovement) => void;
}) {
  const key = 'demac.inventory.incident.v1.' + userId;
  const [pending, setPending] = useState<InventoryIncident | null>(null);
  const [error, setError] = useState('');
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  useEffect(() => {
    try {
      const saved = sessionStorage.getItem(key);
      const command = saved ? JSON.parse(saved) as InventoryIncident : null;
      if (command && (!command.requestId || !command.itemId || !command.type || !command.quantity)) throw new Error();
      setPending(command);
      setReady(true);
    } catch { setError('Could not retrieve the reference for this tab. Check local storage.'); }
  }, [key]);
  useEffect(() => { if (selection && ready) setError(''); }, [selection, ready]);

  async function send(command: InventoryIncident) {
    if (!ready || running.current) return;
    running.current = true;
    setBusy(true);
    setError('');
    try {
      sessionStorage.setItem(key, JSON.stringify(command));
      const result = await recordInventoryIncident(command, userId);
      if (!result?.success || !result.movement?.id) throw new Error();
      sessionStorage.removeItem(key);
      setPending(null); close(); onSaved(result.movement);
    } catch (cause) {
      if (cause instanceof InventoryRequestError && cause.confirmedRejection) {
        sessionStorage.removeItem(key);
        setPending(null);
        setError(cause.message);
      } else {
        setPending(command);
        setError('This movement is unconfirmed. Check the same submission before continuing.');
      }
    } finally { running.current = false; setBusy(false); }
  }
  if (!selection && !pending) return error ? <p role="alert" className={styles.error}>{error}</p> : null;
  return <div className={styles.modalBackdrop}><section className={styles.modal} role="dialog" aria-modal="true" aria-labelledby="incident-title">
    <header><div><span>{pending?.locationId || selection?.locationId}</span>
      <h2 id="incident-title">{pending ? 'Pending movement' : selection?.source ? incidentLabel(selection.type) : 'Non-billable write-off'}</h2></div>
      {!pending && <button type="button" disabled={busy} aria-label="Close" onClick={close}>×</button>}</header>
    {error && <p role="alert" className={styles.error}>{error}</p>}
    {pending ? <div className={styles.form}>
      <p className={styles.wide}>{incidentLabel(pending.type)} · {pending.quantity} × {pending.itemId} · {pending.reason}</p>
      <button type="button" disabled={busy || !ready} onClick={() => void send(pending)}>Check submission</button>
    </div> : selection && <IncidentForm selection={selection} disabled={!ready || busy} close={close} send={send} />}
  </section></div>;
}

function IncidentForm({ selection, disabled, close, send }: {
  selection: IncidentSelection; disabled: boolean; close: () => void; send: (command: InventoryIncident) => Promise<void>;
}) {
  const { item, source, locationId, type } = selection;
  const [rollId, setRollId] = useState('');
  const [error, setError] = useState('');
  const registering = type === 'serial_registration';
  const returning = type === 'customer_return';
  const { rolls, looseAvailable } = stockByRoll(item, locationId);
  const step = inventoryQuantityStep(item);
  const selected = rolls.find(r => r.id === rollId && !r.reservationId);
  const max = source ? Math.round((source.quantity - (source.returnedQuantity || 0)) * 1000) / 1000
    : selected?.remaining ?? looseAvailable;
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    const form = new FormData(event.currentTarget);
    const get = (name: string) => String(form.get(name) || '').trim();
    const quantity = registering ? 1 : parseStockQuantity(get('quantity'), step);
    if (!quantity || quantity > max || get('reason').length < 4) {
      setError('Check the reason and available quantity.'); return;
    }
    setError('');
    const originalMovementId = source?.id || get('originalMovementId');
    void send({
      requestId: createInventoryRequestId('incident'), type: source ? type : get('type') as InventoryIncident['type'],
      itemId: item.id, itemKind: item.itemKind, quantity, reason: get('reason'),
      ...(!registering ? { locationId, expectedOnHand: item.balances[locationId]?.onHand ?? 0 } : {}),
      ...(originalMovementId ? { originalMovementId } : {}), ...(selected ? { rollId } : {}),
      ...(get('serial') ? { serial: get('serial') } : {}), ...(get('warrantyUntil') ? { warrantyUntil: get('warrantyUntil') } : {}),
      ...(returning ? { inspected: form.has('inspected') } : {}),
    });
  }
  return <form className={styles.form} onSubmit={submit}>
    <div className={styles.wide}><strong>{item.name} · {item.sku || item.id}</strong>
      {source && <p>{incidentLabel(source.type)} · {source.saleId || source.expenseId} · {source.id}</p>}</div>
    {!source && <>
      <p className={styles.wide}>Deduct only the unbilled quantity. The system deducts sold lengths when you confirm delivery on the invoice.</p>
      <label>Write-off reason<select name="type" disabled={disabled} defaultValue="" required>
        <option value="" disabled>Select a reason</option>
        <option value="stock_damage">Damage</option><option value="stock_loss">Loss</option>
        <option value="stock_waste">Waste</option><option value="stock_internal_use">Internal use</option>
      </select></label>
      {rolls.length > 0 && <label>Roll or loose length<select disabled={disabled} required value={rollId} onChange={e => setRollId(e.target.value)}>
        <option disabled value="">Select a source</option>
        {looseAvailable > 0 && <option value="loose">{looseAvailable} m in loose lengths</option>}
        {rolls.filter(r => !r.reservationId).map(r => <option key={r.id} value={r.id}>{rollLabel(r)}</option>)}
      </select></label>}
      {item.sellable && <label>Linked delivery ID (optional)<input name="originalMovementId" disabled={disabled} maxLength={180} /></label>}
    </>}
    {!registering && <label>Quantity · maximum {max} {stockUnitLabel(item.unit)}<input required name="quantity" type="number" step={step} min={step} max={max} disabled={disabled} /></label>}
    {item.inventoryUse === 'equipment' && <label>{registering ? 'Equipment serial number' : 'Serial number (if recorded)'}
      <input name="serial" disabled={disabled} required={registering} maxLength={96} /></label>}
    {registering && <label>Warranty expiration date (if known)<input type="date" name="warrantyUntil" disabled={disabled} /></label>}
    {returning && <>
      <p className={styles.wide}>The warehouse receives the returned item. Record any credit or refund separately.
        {source?.rollId && ' Cut lengths return to stock as loose lengths.'}</p>
      <label className={styles.confirmTransfer + ' ' + styles.wide}><input name="inspected" required type="checkbox" disabled={disabled} />
        I inspected the item and confirmed it is fit for resale.</label>
    </>}
    <label className={styles.wide}>Reason or supporting reference<textarea required name="reason" minLength={4} maxLength={800} rows={2} disabled={disabled} /></label>
    {error && <p role="alert" className={styles.wide}>{error}</p>}
    <footer className={styles.wide}><button type="button" disabled={disabled} onClick={close}>Cancel</button>
      <button className={styles.primary} disabled={disabled}>{registering ? 'Save serial number' : returning ? 'Return to warehouse' : 'Confirm write-off'}</button></footer>
  </form>;
}
