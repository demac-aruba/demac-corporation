'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  createInventoryRequestId, inventoryQuantityStep, InventoryRequestError, lookupInventoryReference,
  parseStockQuantity, recordInventoryIncident, type EquipmentReference, type InventoryIncident,
  type InventoryItem, type InventoryMovement,
} from '../../lib/inventory-authority';
import { rollLabel, stockByRoll } from '../../lib/inventory-rolls';
import styles from './consolidated-inventory-workspace.module.css';

const labels = {
  stock_damage: 'Daño', stock_loss: 'Pérdida', stock_waste: 'Desperdicio', stock_internal_use: 'Uso interno',
  customer_return: 'Devolución de cliente', serial_registration: 'Serial y garantía',
  received: 'Recibido', delivered: 'Entregado', returned: 'Devuelto', stock_count_adjustment: 'Conteo físico',
  supplier_purchase_receipt: 'Recepción de compra', commercial_reservation_committed: 'Entrega al cliente',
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
        throw Error('El movimiento cambió. Actualiza el historial.');
      if (movement.quantity <= (movement.returnedQuantity || 0))
        throw Error('La entrega ya se devolvió por completo.');
      if (type === 'serial_registration' && movement.quantity <= (movement.returnedQuantity || 0) + (movement.registeredSerials || 0))
        throw Error('Todos los equipos disponibles en este movimiento ya tienen serial.');
      select({ item: product, locationId: 'WH-MAIN', source: movement, type });
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Revisa el movimiento.'); }
    finally { setBusy(false); }
  }
  return <>
    {row.type === 'commercial_reservation_committed' &&
      <button type="button" disabled={busy} onClick={() => void open(item, 'customer_return')}>Recibir devolución</button>}
    {item.inventoryUse === 'equipment' &&
      <button type="button" disabled={busy} onClick={() => void open(item, 'serial_registration')}>Registrar serial</button>}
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
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'No se pudo consultar el registro.'); }
    finally { setBusy(false); }
  }
  return <section className={styles.panel}>
    <header className={styles.panelHead}><div><strong>Devoluciones, seriales y garantías</strong>
      <span>Busca por referencia o elige una entrega o recepción en el historial.</span></div></header>
    <form className={styles.form} onSubmit={lookup} onChange={clear}>
      <label>Buscar por<select disabled={busy} value={bySerial ? 'serial' : 'movement'} onChange={e => setBySerial(e.target.value === 'serial')}>
        <option value="movement">ID del movimiento</option><option value="serial">Serial del equipo</option></select></label>
      {bySerial && <label>Producto<select name="itemId" disabled={busy} required defaultValue="">
        <option value="" disabled>Selecciona un equipo</option>
        {items.filter(i => i.itemKind === 'product' && i.inventoryUse === 'equipment').map(i =>
          <option key={i.id} value={i.id}>{i.name} · {i.sku || i.id}</option>)}</select></label>}
      <label>{bySerial ? 'Serial' : 'ID de recepción, entrega o devolución'}
        <input key={String(bySerial)} name="reference" required maxLength={bySerial ? 96 : 180} disabled={busy} /></label>
      <div><button className={styles.primary} disabled={busy}>Buscar referencia</button></div>
      {error && <p role="alert" className={styles.wide}>{error}</p>}
      {serial && <div className={styles.wide}>
        <strong>{serial.serial} · {incidentLabel(serial.status)}</strong>
        <p>Recepción {serial.receiptId || 'sin identificar'} · Entrega {serial.deliveryId || 'sin identificar'}</p>
        <p>Vencimiento con proveedor {serial.supplierWarrantyUntil || 'sin registrar'} · Garantía de venta {serial.warrantyUntil || 'sin registrar'}</p>
      </div>}
      {row && <div className={styles.wide}><strong>{row.itemName} · {incidentLabel(row.type)}</strong>
        {row.type === 'customer_return' ? <>
          <p>Devolución {row.id} · {row.quantity} reintegrados a inventario</p>
          <p>Factura {row.saleId} · Entrega {row.originalMovementId}</p>
          {row.previousReturnId && <p>Devolución anterior {row.previousReturnId}</p>}
        </> : <>
          <p>{row.quantity} en origen · {row.returnedQuantity} devueltos · {row.registeredSerials} seriales asociados</p>
          {row.lastReturnId && <p>Última devolución {row.lastReturnId}</p>}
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
    } catch { setError('No se pudo recuperar la referencia de esta pestaña. Revisa el almacenamiento local.'); }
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
        setError('Falta confirmar el movimiento. Comprueba el mismo envío antes de continuar.');
      }
    } finally { running.current = false; setBusy(false); }
  }
  if (!selection && !pending) return error ? <p role="alert" className={styles.error}>{error}</p> : null;
  return <div className={styles.modalBackdrop}><section className={styles.modal} role="dialog" aria-modal="true" aria-labelledby="incident-title">
    <header><div><span>{pending?.locationId || selection?.locationId}</span>
      <h2 id="incident-title">{pending ? 'Movimiento pendiente' : selection?.source ? incidentLabel(selection.type) : 'Baja no facturable'}</h2></div>
      {!pending && <button type="button" disabled={busy} aria-label="Cerrar" onClick={close}>×</button>}</header>
    {error && <p role="alert" className={styles.error}>{error}</p>}
    {pending ? <div className={styles.form}>
      <p className={styles.wide}>{incidentLabel(pending.type)} · {pending.quantity} × {pending.itemId} · {pending.reason}</p>
      <button type="button" disabled={busy || !ready} onClick={() => void send(pending)}>Comprobar envío</button>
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
      setError('Revisa el motivo y la cantidad disponible.'); return;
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
      <p className={styles.wide}>Solo descuenta la parte sin cobro. Los metros vendidos se descuentan al confirmar la entrega de la factura.</p>
      <label>Motivo de baja<select name="type" disabled={disabled} defaultValue="" required>
        <option value="" disabled>Selecciona el motivo</option>
        <option value="stock_damage">Daño</option><option value="stock_loss">Pérdida</option>
        <option value="stock_waste">Desperdicio</option><option value="stock_internal_use">Uso interno</option>
      </select></label>
      {rolls.length > 0 && <label>Rollo o metros sueltos<select disabled={disabled} required value={rollId} onChange={e => setRollId(e.target.value)}>
        <option disabled value="">Selecciona el origen</option>
        {looseAvailable > 0 && <option value="loose">{looseAvailable} m sueltos</option>}
        {rolls.filter(r => !r.reservationId).map(r => <option key={r.id} value={r.id}>{rollLabel(r)}</option>)}
      </select></label>}
      {item.sellable && <label>ID de entrega vinculada (opcional)<input name="originalMovementId" disabled={disabled} maxLength={180} /></label>}
    </>}
    {!registering && <label>Cantidad · máximo {max} {item.unit}<input required name="quantity" type="number" step={step} min={step} max={max} disabled={disabled} /></label>}
    {item.inventoryUse === 'equipment' && <label>Serial {registering ? 'del equipo' : '(si se registró)'}
      <input name="serial" disabled={disabled} required={registering} maxLength={96} /></label>}
    {registering && <label>Garantía hasta (si consta)<input type="date" name="warrantyUntil" disabled={disabled} /></label>}
    {returning && <>
      <p className={styles.wide}>La devolución física se recibe en el depósito. Registra el crédito o reembolso por separado.
        {source?.rollId && ' Los cortes regresan como metros sueltos.'}</p>
      <label className={styles.confirmTransfer + ' ' + styles.wide}><input name="inspected" required type="checkbox" disabled={disabled} />
        Inspeccioné el artículo y está apto para volver a venderse.</label>
    </>}
    <label className={styles.wide}>Motivo o comprobante<textarea required name="reason" minLength={4} maxLength={800} rows={2} disabled={disabled} /></label>
    {error && <p role="alert" className={styles.wide}>{error}</p>}
    <footer className={styles.wide}><button type="button" disabled={disabled} onClick={close}>Cancelar</button>
      <button className={styles.primary} disabled={disabled}>{registering ? 'Guardar serial' : returning ? 'Reintegrar al depósito' : 'Confirmar baja'}</button></footer>
  </form>;
}
