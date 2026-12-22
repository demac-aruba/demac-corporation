'use client';

import { useEffect, useRef, useState } from 'react';
import { useAuth } from '@/components/auth/auth-provider';
import { loadFirebaseWebSession } from '@/lib/firebase/session';
import { documentLabel, money, type CommercialDocument } from './documents-types';
import { printCustomerCopy, readCustomerCopy } from './documents-print';
import { buildDocumentPdf, canDownloadPdf, type CustomerCopy } from './document-pdf';
import { canShareDocument, loadDocumentRecipient, queueDocumentPdf } from './document-whatsapp';
import { Icon } from './document-presentation';
import s from './document-actions.module.css';

export type NextAction = 'share' | 'convert';
type Source = { issued: CommercialDocument; startSharing?: boolean; draftCopy?: never; onShare?: never }
  | { draftCopy: () => CustomerCopy; onShare: () => void; issued?: never; startSharing?: never };
type Props = Source & { disabled: boolean; canSell: boolean };
type Mode = 'output' | 'share';

function pdfFile(copy: CustomerCopy) {
  const name = copy.number || 'DEMAC-' + documentLabel[copy.type] + '-DRAFT';
  return new File([buildDocumentPdf(copy)], name.replace(/[^a-zA-Z0-9_-]/g, '-') + '.pdf', { type: 'application/pdf' });
}

export function DocumentActions(props: Props) {
  const { principal } = useAuth();
  const share = props.canSell && canShareDocument(principal);
  const [mode, setMode] = useState<Mode | null>(props.startSharing && share ? 'share' : null);
  return <>
    <button className={s.action} type="button" disabled={props.disabled} onClick={() => setMode('output')}>
      <Icon name="print" />Print or Download
    </button>
    {share && <button className={s.action + ' ' + s.whatsApp} type="button" disabled={props.disabled}
      onClick={() => props.issued ? setMode('share') : props.onShare()}>
      <Icon name="chat" />Share on WhatsApp
    </button>}
    {mode && (mode === 'output' || share) &&
      <CopyDialog {...props} mode={mode} close={() => setMode(null)} />}
  </>;
}

function CopyDialog({ issued, draftCopy, mode, disabled, close }: Props & { mode: Mode; close: () => void }) {
  const { principal } = useAuth();
  const uid = principal.userId;
  const dialog = useRef<HTMLDialogElement>(null);
  const sending = useRef(false);
  const [requestId] = useState(() => crypto.randomUUID());
  const [copy, setCopy] = useState<CustomerCopy>();
  const [recipient, setRecipient] = useState('');
  const [busy, setBusy] = useState(false);
  const [queued, setQueued] = useState(false);
  const [error, setError] = useState('');
  const sharing = mode === 'share';
  const title = sharing ? 'Share on WhatsApp' : 'Print or Download';

  // Snapshot the selected row or draft for this modal only. Opening it never sends or issues.
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    let current = true;
    async function prepare() {
      const ready = issued ? await readCustomerCopy(issued, uid) : draftCopy!();
      if (!current) return;
      if (sharing && issued) {
        const phone = await loadDocumentRecipient(issued.customerId, principal);
        if (!current) return;
        setRecipient(phone);
      }
      setCopy(ready);
    }
    void prepare().catch(e => {
      if (current) setError(e instanceof Error ? e.message : 'Could not prepare the customer copy.');
    });
    return () => { current = false; node.close(); };
  }, []);

  function verifyUser() {
    if (loadFirebaseWebSession()?.uid !== uid) throw Error('Session changed. Reopen the document.');
  }
  function output(download: boolean) {
    if (!copy || disabled) return;
    try {
      verifyUser();
      if (download) {
        const file = pdfFile(copy);
        const link = document.createElement('a');
        link.href = URL.createObjectURL(file);
        link.download = file.name;
        document.body.append(link);
        try { link.click(); }
        finally {
          link.remove();
          window.setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
        }
      } else printCustomerCopy(copy);
      close();
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not open the customer copy.'); }
  }

  async function send() {
    if (!issued || !copy || copy.draft || !recipient || sending.current || disabled || queued) return;
    const startedAt = performance.now();
    sending.current = true;
    setBusy(true);
    setError('');
    try {
      verifyUser();
      const current = await readCustomerCopy(issued, uid);
      if (!dialog.current?.open) return;
      if (JSON.stringify(current) !== JSON.stringify(copy)) throw Error('Document changed. Close and refresh before sharing.');
      await queueDocumentPdf({
        customerId: issued.customerId, principal, recipient, file: pdfFile(current), startedAt, requestId,
        caption: 'DEMAC · ' + documentLabel[issued.type] + ' ' + issued.number,
      });
      setQueued(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not confirm the WhatsApp request. Check Communication Center.');
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return <dialog ref={dialog} className={s.dialog} aria-label={title}
    onCancel={e => { e.preventDefault(); if (!sending.current) close(); }}>
    <header>
      <Icon name={sharing ? 'chat' : 'print'} />
      <h2>{title}</h2>
      <button className={s.action} type="button" onClick={close} disabled={busy} aria-label="Close dialog"><Icon name="close" /></button>
    </header>
    {!copy && !error && <p role="status">Preparing customer copy…</p>}
    {copy && <>
      <div className={s.summary}>
        <div><strong>{copy.customerName}</strong>{recipient && <span dir="ltr">{recipient}</span>}</div>
        <div><span>{copy.number || 'DRAFT · ' + documentLabel[copy.type]}</span><strong>{money(copy.totalCents)}</strong></div>
      </div>
      {copy.draft && <p>This copy is marked DRAFT. Issue the {copy.type} for a numbered copy.</p>}
      {sharing && (queued ? <p role="status"><strong>Queued for WhatsApp</strong> · Check delivery in Communication Center.</p> :
        <p>Send the {copy.type} as a PDF to the WhatsApp number shown above.</p>)}
    </>}
    {error && <p role="alert" className={s.error}>{error}</p>}
    <div className={s.controls}>
      <button type="button" className={s.action} onClick={close} disabled={busy}>{queued ? 'Done' : 'Cancel'}</button>
      {copy && !queued && (sharing ?
        <button type="button" className={s.send} disabled={busy || disabled} onClick={send}>
          <Icon name="chat" />{busy ? 'Sending…' : 'Send PDF'}
        </button> :
        <>
          <button className={s.action} type="button" disabled={disabled} onClick={() => output(false)}><Icon name="print" />Print</button>
          {canDownloadPdf && <button className={s.download} type="button" disabled={disabled} onClick={() => output(true)}>
            <Icon name="download" />Download PDF
          </button>}
        </>)}
    </div>
  </dialog>;
}
