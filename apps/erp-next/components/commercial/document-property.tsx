'use client';

import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { useAuth } from '@/components/auth/auth-provider';
import type { LiveCrmProperty } from '@/lib/live-crm';
import { callOfficeBookingAuthority, createOfficeLifecycleRequestId, officeBookingOutcomeUnknown } from '@/lib/office-booking-authority';
import styles from './document-property.module.css';

type Props = {
  customerId: string;
  customerName?: string;
  disabled?: boolean;
  onCreated: (property: LiveCrmProperty) => void;
};
type AddressFields = typeof import('../crm/property-address-fields')['PropertyAddressFields'];

export function DocumentProperty({ customerId, customerName, disabled, onCreated }: Props) {
  const { principal } = useAuth();
  const [open, setOpen] = useState(false);
  if (!principal.active || !principal.capabilities?.has('crm.manage') ||
      !['super_admin', 'operations', 'office_operator'].includes(principal.role)) return null;
  return <>
    <button className={styles.add} type="button" aria-haspopup="dialog" disabled={disabled || !customerId}
      title={customerId ? 'Add a property to this customer' : 'Select a customer first'}
      onClick={() => setOpen(true)}>+ New property</button>
    {open && customerId && createPortal(
      <PropertyDialog key={principal.userId + ':' + customerId} uid={principal.userId} customerId={customerId}
        customerName={customerName} disabled={disabled} onCreated={onCreated} close={() => setOpen(false)} />,
      document.body,
    )}
  </>;
}

function PropertyDialog({ uid, customerId, customerName, disabled, onCreated, close }: Props & { uid: string; close: () => void }) {
  const title = useId();
  const modal = useRef<HTMLDialogElement>(null);
  const inFlight = useRef(false);
  const [Address, setAddress] = useState<AddressFields | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [street, setStreet] = useState({ street: '', house: '' });
  const [property, setProperty] = useState({ name: '', type: 'Casa', address: '', zone: '', neighborhood: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [pending, setPending] = useState<{ requestId: string; customerId: string; property: typeof property } | null>(null);

  useEffect(() => {
    const dialog = modal.current!;
    dialog.showModal();
    // The Aruba address index is unnecessary for ordinary document creation.
    import('../crm/property-address-fields')
      .then(module => setAddress(() => module.PropertyAddressFields))
      .catch(() => setLoadFailed(true));
    return () => dialog.close();
  }, []);

  async function save(event: FormEvent) {
    // React propagates events through a portal. Never submit the invoice or estimate.
    event.preventDefault();
    event.stopPropagation();
    if (inFlight.current || disabled || !Address || !street.street.trim() || !property.address.trim() || !property.zone.trim()) return;
    const command = pending ?? { requestId: createOfficeLifecycleRequestId('crm-property-create'), customerId, property };
    inFlight.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await callOfficeBookingAuthority<{ success: boolean; property: LiveCrmProperty }>(
        'create_property', command, 10_000, undefined, uid,
      );
      if (!result.success || !result.property?.id || result.property.clientId !== customerId || result.property.active === false)
        throw Error('Unconfirmed property');
      if (!modal.current?.open) return;
      onCreated(result.property);
      close();
    } catch (cause) {
      if (officeBookingOutcomeUnknown(cause)) {
        setPending(command);
        setError('Save not confirmed. Retry this same request to avoid creating a duplicate property.');
      } else {
        setPending(null);
        setError(cause instanceof Error ? cause.message : 'Could not create the property.');
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return <dialog className={styles.modal} ref={modal} aria-labelledby={title} aria-modal="true"
    onCancel={event => { event.preventDefault(); if (!inFlight.current && !pending) close(); }}>
    <form onSubmit={save} onChange={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}>
      <h2 id={title}>New property</h2>
      <p>Save to the CRM record for <strong>{customerName || 'the selected customer'}</strong>.</p>
      <fieldset disabled={busy || !!pending || disabled}>
        <label>Property name<input autoFocus autoComplete="off" value={property.name} placeholder="Optional" maxLength={180}
          onChange={e => setProperty({ ...property, name: e.target.value })} /></label>
        <label>Property type<select value={property.type} onChange={e => setProperty({ ...property, type: e.target.value })}>
          <option value="Casa">House</option><option value="Apartamento">Apartment</option>
          <option value="Complejo de apartamentos">Apartment complex</option><option value="Oficina">Office</option>
          <option value="Local comercial">Commercial property</option><option value="Otro">Other</option>
        </select></label>
        {Address ? <Address draft={street} zone={property.zone} onChange={(draft, fields) => {
          setStreet(draft);
          setProperty(current => ({ ...current, ...fields }));
        }} /> : loadFailed ? <p role="alert">Could not load address fields. Close and try again.</p>
          : <p role="status">Loading address fields…</p>}
      </fieldset>
      {error && <p role="alert">{error}</p>}
      <footer>
        <button className="btn" type="button" disabled={busy || !!pending} onClick={close}>Cancel</button>
        <button className="btn primary" type="submit" disabled={busy || disabled || !Address || !street.street.trim() || !property.zone.trim()}>
          {busy ? 'Saving…' : pending ? 'Retry save' : 'Create property'}
        </button>
      </footer>
    </form>
  </dialog>;
}
