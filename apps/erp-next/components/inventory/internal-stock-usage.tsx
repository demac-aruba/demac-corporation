'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createInventoryRequestId, issueInventoryToWorkOrder, InventoryRequestError, parseStockQuantity, type InventoryItem } from '../../lib/inventory-authority';
import { stockUnitLabel } from '../../lib/inventory-rolls';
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
    } catch { setError('Could not retrieve the usage reference. Check storage for this browser tab.'); }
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
      setError('The browser could not save the reference for this submission.');
      running.current = false;
      setBusy(false);
      return;
    }
    try {
      const result = await issueInventoryToWorkOrder(command, userId);
      if (!result?.success || !result.movement?.id) throw new Error('No confirmation received.');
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
        setError('This movement is unconfirmed. Check the same submission again.');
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
      setError('Check the work order and the quantity available for use.');
      return;
    }
    void send({ requestId: createInventoryRequestId('internal-use'), itemKind: 'material', itemId: selection.item.id,
      locationId: selection.locationId, workOrderId, quantity, reason: 'Consumo interno en orden de trabajo' });
  }
  return <div className={styles.modalBackdrop}><section className={styles.modal} role="dialog" aria-modal="true" aria-labelledby="usage-title">
    <header><div><span>{pending?.locationId || selection?.locationName}</span><h2 id="usage-title">Record internal usage</h2></div>
      {!pending && <button type="button" disabled={busy} aria-label="Close" onClick={close}>×</button>}</header>
    {pending ? <div className={styles.form}>
      <p className={styles.wide}>Work order {pending.workOrderId} · {pending.quantity} × {pending.itemId}.</p>
      {error && <p role="alert" className={styles.error}>{error}</p>}
      <button type="button" disabled={busy || !ready} onClick={() => void send(pending)}>Check submission</button>
    </div> : <form className={styles.form} onSubmit={submit}>
      <p className={styles.wide}><b>{selection?.item.name}</b> · Available {available} {stockUnitLabel(selection?.item.unit)}</p>
      <label>Work order ID<input name="workOrderId" required maxLength={180} disabled={busy} /></label>
      <label>Quantity used<input name="quantity" type="number" required min="0.001" max={available} step="0.001" disabled={busy} /></label>
      {error && <p role="alert" className={styles.error}>{error}</p>}
      <footer className={styles.wide}><button type="button" disabled={busy} onClick={close}>Cancel</button>
        <button className={styles.primary} disabled={!ready || busy}>Record usage</button></footer>
    </form>}
  </section></div>;
}
