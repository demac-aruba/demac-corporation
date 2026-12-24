'use client';

import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useAuth } from '@/components/auth/auth-provider';
import { loadFirebaseWebSession } from '@/lib/firebase/session';
import { documentLabel, money, type CommercialDocument } from './documents-types';
import { printCustomerCopy, readCustomerCopy } from './documents-print';
import { buildDocumentPdf, canDownloadPdf, type CustomerCopy } from './document-pdf';
import { canShareDocument, loadDocumentRecipient, queueDocumentPdf, type SendStage, type SendTracker } from './document-whatsapp';
import { Icon } from './document-presentation';
import s from './document-actions.module.css';

export type NextAction = 'share' | 'convert' | 'output';
type Source = { issued: CommercialDocument; startSharing?: boolean; startOutput?: boolean; onOutput?: never; onShare?: never }
  | { onOutput: () => void; onShare: () => void; issued?: never; startSharing?: never; startOutput?: never };
type Props = Source & { disabled: boolean; canSell: boolean };
type Mode = 'output' | 'share';

function pdfFile(copy: CustomerCopy) {
  if (copy.draft || !copy.number) throw Error('Save the document before sharing a PDF.');
  return new File([buildDocumentPdf(copy)], copy.number.replace(/[^a-zA-Z0-9_-]/g, '-') + '.pdf', { type: 'application/pdf' });
}

async function within<T>(task: Promise<T>, ms: number, message: string, cancel?: AbortController) {
  let timer: number | undefined;
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      timer = window.setTimeout(() => {
        cancel?.abort();
        reject(Error(message));
      }, ms);
    })]);
  } finally { window.clearTimeout(timer); }
}

function preventRepeat(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
}

function actionError(e: unknown, fallback: string) {
  if (!(e instanceof Error)) return fallback;
  if (/^(PERMISSION_DENIED|UNAUTHENTICATED|Forbidden|Unauthorized)$/.test(e.message))
    return 'You do not have access. Check your sign-in and permissions with an administrator.';
  if (e instanceof TypeError && /fetch|network|load failed/i.test(e.message))
    return 'The connection failed. Check your network and try again in this window.';
  return e.message || fallback;
}

export function DocumentActions(props: Props) {
  const { principal } = useAuth();
  const share = props.canSell && canShareDocument(principal);
  const [mode, setMode] = useState<Mode | null>(props.startSharing && share ? 'share' : props.startOutput ? 'output' : null);
  return <>
    <button className={s.action} type="button" disabled={props.disabled}
      onKeyDown={preventRepeat} onClick={e => e.detail <= 1 && (props.issued ? setMode('output') : props.onOutput())}>
      <Icon name="print" />Print or Download
    </button>
    {share && <button className={s.action + ' ' + s.whatsApp} type="button" disabled={props.disabled}
      onKeyDown={preventRepeat} onClick={e => e.detail <= 1 && (props.issued ? setMode('share') : props.onShare())}>
      <Icon name="chat" />Share on WhatsApp
    </button>}
    {props.issued && mode && (mode === 'output' || share) &&
      <CopyDialog issued={props.issued} disabled={props.disabled} mode={mode} close={() => setMode(null)} />}
  </>;
}

// Check the single receipt more frequently while the bridge is picking up
// the PDF. Back off on slow sends and keep the automatic wait bounded.
const pollDelays = [400, 850, 1000, 1100, 1350, 2500, 4300, 7000, 10000];
const stageText: Record<SendStage, string> = {
  checking: 'Checking the document and WhatsApp number…',
  uploading: 'Uploading the PDF…',
  verifying: 'Verifying the latest document and recipient…',
  queueing: 'Adding the PDF to the WhatsApp queue…',
};
function SendProgress({ tracker }: { tracker: SendTracker }) {
  const [status, setStatus] = useState(tracker.initial);
  const [attempt, setAttempt] = useState(0);
  const pending = status === 'queued' || status === 'processing';
  const checking = attempt === -1 || (pending && attempt < pollDelays.length);
  useEffect(() => {
    if (!checking) return;
    let current = true;
    const timer = window.setTimeout(async () => {
      const result = await within(tracker.check(), 6000, 'Status unavailable.').catch(() => 'unknown' as const);
      if (!current) return;
      setStatus(result);
      setAttempt(attempt + 1);
    }, pollDelays[attempt] ?? 0);
    return () => { current = false; window.clearTimeout(timer); };
  }, [tracker, attempt, checking]);

  const [heading, detail] = {
    queued: ['Queued for WhatsApp', 'Waiting for the WhatsApp sender to pick up this PDF.'],
    processing: ['Sending via WhatsApp…', 'Waiting for confirmation from WhatsApp.'],
    sent: ['Sent on WhatsApp', 'The sender confirmed this PDF was sent. Delivery to the phone is separate.'],
    failed: ['WhatsApp send failed', 'Check the WhatsApp connection and customer number before trying again.'],
    cancelled: ['WhatsApp send cancelled', 'Check Communication Center before sending again.'],
    unknown: ['WhatsApp send unconfirmed', 'Check the status or Communication Center before sending again.'],
  }[status];
  return <div className={s.progress} data-outcome={checking ? 'pending' : status === 'sent' ? 'sent' : 'warning'}>
    <div role={pending || status === 'sent' ? 'status' : 'alert'}>
      <strong>{heading}</strong>
      <div>{attempt === -1 ? 'Checking status…' : pending && !checking
        ? 'Still waiting for confirmation. Check the status before sending again.' : detail}</div>
    </div>
    {!checking && (pending || status === 'unknown') &&
      <button type="button" className={s.action} onClick={() => setAttempt(-1)}>Check status</button>}
  </div>;
}

function CopyDialog({ issued, mode, disabled, close }: {
  issued: CommercialDocument; mode: Mode; disabled: boolean; close: () => void;
}) {
  const { principal } = useAuth();
  const uid = principal.userId;
  const dialog = useRef<HTMLDialogElement>(null);
  const sending = useRef<AbortController | null>(null);
  const [requestId] = useState(() => crypto.randomUUID());
  const [copy, setCopy] = useState<CustomerCopy>();
  const [recipient, setRecipient] = useState('');
  const [attachment, setAttachment] = useState<File>();
  const [stage, setStage] = useState<SendStage>();
  const busy = !!stage;
  const [tracker, setTracker] = useState<SendTracker>();
  const [error, setError] = useState('');
  const sharing = mode === 'share';
  const title = sharing ? 'Share on WhatsApp' : 'Print or Download';

  // Prepare the exact displayed copy in memory. Opening or cancelling the
  // dialog never uploads the file or creates a WhatsApp request.
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    let current = true;
    const prepare = Promise.all([
      readCustomerCopy(issued, uid),
      sharing ? loadDocumentRecipient(issued.customerId, principal) : '',
    ]);
    void within(prepare, 20000, 'The document took too long to load. Close this window and try again.').then(([ready, phone]) => {
      if (!current) return;
      if (ready.draft || !ready.number) throw Error('Save the document before continuing.');
      if (sharing) setAttachment(pdfFile(ready));
      setRecipient(phone);
      setCopy(ready);
    }).catch(e => {
      if (current) setError(actionError(e, 'Could not prepare the customer copy.'));
    });
    return () => { current = false; sending.current?.abort(); node.close(); };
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
    if (!copy || copy.draft || !attachment || !recipient || sending.current || disabled || tracker) return;
    const startedAt = performance.now();
    const controller = new AbortController();
    sending.current = controller;
    setStage('checking');
    setError('');
    try {
      verifyUser();
      const confirmed = JSON.stringify(copy);
      const request = queueDocumentPdf({
        customerId: issued.customerId, principal, recipient, file: attachment, startedAt, requestId,
        caption: 'DEMAC · ' + documentLabel[issued.type] + ' ' + issued.number,
        onStage: setStage,
        async recheckCopy() {
          const latest = await within(readCustomerCopy(issued, uid), 20000,
            'Could not recheck this document in time. Please try again.');
          controller.signal.throwIfAborted();
          if (!dialog.current?.open || JSON.stringify(latest) !== confirmed)
            throw Error('The document changed. Refresh it before sharing the PDF.');
        },
      }, controller.signal);
      setTracker(await within(request, 30000,
        'WhatsApp did not respond in time. Check Communication Center before sending again.', controller));
    } catch (e) {
      setError(actionError(e, 'Could not confirm the WhatsApp request. Check Communication Center.'));
    } finally {
      sending.current = null;
      setStage(undefined);
    }
  }

  return <dialog ref={dialog} className={s.dialog} aria-label={title}
    onCancel={e => { e.preventDefault(); if (!sending.current) close(); }}>
    <header>
      <Icon name={sharing ? 'chat' : 'print'} />
      <h2>{title}</h2>
      <button className={s.action} type="button" onClick={close} disabled={busy} aria-label="Close dialog"><Icon name="close" /></button>
    </header>
    {!copy && !error && <p role="status">{sharing ? 'Checking the document and WhatsApp recipient…' : 'Preparing customer copy…'}</p>}
    {copy && <>
      <div className={s.summary}>
        <div><strong>{copy.customerName}</strong>{recipient && <span dir="ltr">{recipient}</span>}</div>
        <div><span>{copy.number}</span><strong>{money(copy.totalCents)}</strong></div>
      </div>
      {sharing && (tracker ? <SendProgress tracker={tracker} /> : stage ?
        <div className={s.progress} role="status" data-outcome="pending">{stageText[stage]}</div> :
        <p>Send the {copy.type} as a PDF to the WhatsApp number shown above.</p>)}
    </>}
    {error && <p role="alert" className={s.error}>{error}</p>}
    <div className={s.controls}>
      <button type="button" className={s.action} onClick={close} disabled={busy}>{tracker ? 'Done' : 'Cancel'}</button>
      {copy && !tracker && (sharing ?
        <button type="button" className={s.send} disabled={busy || disabled} onClick={send} onKeyDown={preventRepeat}>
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
