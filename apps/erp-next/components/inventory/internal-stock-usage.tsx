'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createInventoryRequestId, issueInventoryToWorkOrder, InventoryRequestError, parseStockQuantity, type InventoryItem } from '../../lib/inventory-authority';
import styles from './consolidated-inventory-workspace.module.css';

type Selection = { item: InventoryItem; locationId: string; locationName: string };
type Command = Parameters<typeof issueInventoryToWorkOrder>[0];

export function InternalStockUsage({ selection, userId, close, onSaved }: {
  selection: Selection | null; userId: string; close: () => void; onSaved: () => void;
}) {
  const key = 'demac.inventory.internal-use.v1.' + userId;
  const [pending, setPending] = useState<Command | null>(null);
  const [error, setError] = useState('');
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  useEffect(() => {
    try {
      const stored = sessionStorage.getItem(key);
      const saved = stored ? JSON.parse(stored) as Command : null;
      if (saved && (!saved.requestId || !saved.workOrderId || saved.itemKind !== 'material' || !saved.itemId || !saved.locationId || !(saved.quantity > 0)))
        throw new Error('invalid command');
      setPending(saved);
      setReady(true);
    } catch { setError('El navegador no pudo recuperar la referencia del consumo. Comprueba el almacenamiento de esta pestaña.'); }
  }, [key]);
  useEffect(() => { if (selection && ready) setError(''); }, [selection, ready]);
  async function send(command: Command) {
    if (!ready || running.current) return;
    running.current = true;
    setBusy(true);
    setError('');
    try {
      sessionStorage.setItem(key, JSON.stringify(command));
    } catch {
      setError('El navegador no pudo guardar la referencia de este envío.');
      running.current = false;
      setBusy(false);
      return;
    }
    try {
      const result = await issueInventoryToWorkOrder(command, userId);
      if (!result?.success || !result.movement?.id) throw new Error('Sin confirmación.');
      sessionStorage.removeItem(key);
      setPending(null);
      close();
      onSaved();
    } catch (cause) {
      if (cause instanceof InventoryRequestError && cause.confirmedRejection) {
        sessionStorage.removeItem(key);
        setPending(null);
        setError(cause.message);
      } else {
        setPending(command);
        setError('Falta confirmar este movimiento. Vuelve a comprobar el mismo envío.');
      }
    } finally { running.current = false; setBusy(false); }
  }
  if (!selection && !pending) return error ? <p role="alert" className={styles.error}>{error}</p> : null;
  const value = selection?.item.balances[selection.locationId];
  const available = Math.round(((value?.onHand ?? 0) - (value?.reserved ?? 0)) * 1000) / 1000;
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selection || pending) return;
    const form = new FormData(event.currentTarget);
    const quantity = parseStockQuantity(String(form.get('quantity')), 0.001);
    const workOrderId = String(form.get('workOrderId')).trim();
    if (!workOrderId || workOrderId.includes('/') || quantity === null || quantity <= 0 || quantity > available) {
      setError('Verifica la orden y la cantidad disponible para el consumo.');
      return;
    }
    void send({ requestId: createInventoryRequestId('internal-use'), itemKind: 'material', itemId: selection.item.id,
      locationId: selection.locationId, workOrderId, quantity, reason: 'Consumo interno en orden de trabajo' });
  }
  return <div className={styles.modalBackdrop}><section className={styles.modal} role="dialog" aria-modal="true" aria-labelledby="usage-title">
    <header><div><span>{pending?.locationId || selection?.locationName}</span><h2 id="usage-title">Registrar consumo interno</h2></div>
      {!pending && <button type="button" disabled={busy} aria-label="Cerrar" onClick={close}>×</button>}</header>
    {pending ? <div className={styles.form}>
      <p className={styles.wide}>Orden {pending.workOrderId} · {pending.quantity} del insumo {pending.itemId}.</p>
      {error && <p role="alert" className={styles.error}>{error}</p>}
      <button type="button" disabled={busy || !ready} onClick={() => void send(pending)}>Comprobar envío</button>
    </div> : <form className={styles.form} onSubmit={submit}>
      <p className={styles.wide}><b>{selection?.item.name}</b> · Disponible {available} {selection?.item.unit}</p>
      <label>Identificador de la orden de trabajo<input name="workOrderId" required maxLength={180} disabled={busy} /></label>
      <label>Cantidad utilizada<input name="quantity" type="number" required min="0.001" max={available} step="0.001" disabled={busy} /></label>
      {error && <p role="alert" className={styles.error}>{error}</p>}
      <footer className={styles.wide}><button type="button" disabled={busy} onClick={close}>Cancelar</button>
        <button className={styles.primary} disabled={!ready || busy}>Registrar consumo</button></footer>
    </form>}
  </section></div>;
}
