import { queueWhatsAppMedia, startWhatsAppSend, type LiveConversation } from '../../lib/browser-communications';
import { getFirestoreDocument } from '../../lib/firebase/firestore-rest';
import { loadFirebaseWebSession } from '../../lib/firebase/session';
import type { LiveCrmClient } from '../../lib/live-crm';
import type { AuthPrincipal } from '../../lib/security';

export type SendStage = 'checking' | 'uploading' | 'verifying' | 'queueing';
type SendDocument = {
  customerId: string; principal: AuthPrincipal; recipient: string; file: File;
  caption: string; startedAt: number; requestId: string;
  recheckCopy: () => Promise<void>;
  onStage?: (stage: SendStage) => void;
};
type Settings = { id: string; whatsappProvider?: string; transactionalProvider?: string; transactionalOutboundEnabled?: boolean };
type Receipt = {
  id: string; createdByUserId: string; clientId?: string; provider: string; to: string;
  text: string; type: string; status: string; media?: { fileName?: string };
  cancellationReason?: string; lateTransportAck?: { sent?: boolean }; lastAcknowledgedSent?: boolean;
  messageId?: string;
};

export type SendStatus = 'queued' | 'processing' | 'sent' | 'failed' | 'cancelled' | 'unknown';
export type SendTracker = { initial: SendStatus; check: () => Promise<SendStatus> };

export function canShareDocument(principal: AuthPrincipal): boolean {
  return process.env.NEXT_PUBLIC_ISOLATED_PREVIEW !== 'true' && principal.active &&
    ['super_admin', 'operations', 'office_operator'].includes(principal.role) &&
    principal.capabilities?.has('communications.reply') === true;
}

function assertOperator(principal: AuthPrincipal) {
  if (!canShareDocument(principal)) throw Error('You need permission to send WhatsApp attachments.');
  if (!principal.userId || loadFirebaseWebSession()?.uid !== principal.userId) throw Error('The sign-in session changed.');
}

// Only individual numbers from the canonical customer. Do not extract digits from
// group JIDs, extensions or arbitrary text, or infer a country for foreign local numbers.
function customerNumber(value: string | undefined, country?: string) {
  const raw = String(value ?? '').trim();
  if (!/^\+?[\d\s().-]+$/.test(raw)) return '';
  let digits = raw.replace(/\D/g, '');
  if (digits.length === 7 && !raw.startsWith('+') && /^(AW|Aruba|\+?297)?$/i.test(country?.trim() || '')) {
    digits = '297' + digits;
  }
  if (!/^[1-9]\d{7,14}$/.test(digits) || (digits.startsWith('297') && digits.length !== 10)) return '';
  return '+' + digits;
}

export async function loadDocumentRecipient(customerId: string, principal: AuthPrincipal): Promise<string> {
  assertOperator(principal);
  if (!customerId || customerId.includes('/') || customerId === '.' || customerId === '..') throw Error('Check the customer in CRM.');
  const customer = await getFirestoreDocument<LiveCrmClient>('clients', customerId, {
    expectedUid: principal.userId, fieldPaths: ['active', 'phone', 'phoneCountry', 'whatsapp', 'whatsappCountry'],
  });
  assertOperator(principal);
  if (!customer || customer.id !== customerId || customer.active === false) throw Error('Choose an active CRM customer.');
  const recipient = customer.whatsapp?.trim()
    ? customerNumber(customer.whatsapp, customer.whatsappCountry || customer.phoneCountry)
    : customerNumber(customer.phone, customer.phoneCountry);
  if (!recipient) throw Error('Update the customer’s WhatsApp number in CRM before sharing.');
  return recipient;
}

async function checkDestination(input: SendDocument, chatId: string) {
  const expectedUid = input.principal.userId;
  const [recipient, comms, transport, chat] = await Promise.all([
    loadDocumentRecipient(input.customerId, input.principal),
    getFirestoreDocument<Settings>('businessSettings', 'communications', { expectedUid, fieldPaths: ['whatsappProvider'] }),
    getFirestoreDocument<Settings>('businessSettings', 'whatsapp', {
      expectedUid, fieldPaths: ['transactionalProvider', 'transactionalOutboundEnabled'],
    }),
    getFirestoreDocument<LiveConversation>('communicationConversations', chatId, {
      expectedUid, fieldPaths: ['customerId', 'phone', 'chatJid', 'ownerUserId'],
    }),
  ]);
  assertOperator(input.principal);
  if (recipient !== input.recipient) throw Error('The customer’s number changed. Reopen WhatsApp sharing to confirm it.');
  if (chat?.ownerUserId && chat.ownerUserId !== expectedUid) {
    throw Error('This conversation is assigned to another operator. Check Communication Center before sharing.');
  }
  if (transport?.transactionalOutboundEnabled === false ||
      (transport?.transactionalProvider ?? 'wacli') !== 'wacli' || (comms?.whatsappProvider ?? 'wacli') !== 'wacli') {
    throw Error('WhatsApp document delivery is unavailable. Check the communication settings.');
  }
  if (chat && ((chat.customerId && chat.customerId !== input.customerId) ||
      (chat.phone && customerNumber(chat.phone) !== recipient) || (chat.chatJid && chat.chatJid !== chatId))) {
    throw Error('This WhatsApp conversation does not match the customer. Check the number in CRM.');
  }
}

function receiptStatus(saved: Receipt, input: SendDocument): SendStatus {
  assertOperator(input.principal);
  if (saved.id !== 'wa-commercial-' + input.requestId || saved.provider !== 'wacli' || saved.type !== 'document' ||
      saved.createdByUserId !== input.principal.userId || saved.clientId !== input.customerId ||
      saved.to !== input.recipient.slice(1) || saved.media?.fileName !== input.file.name || saved.text !== input.caption.trim()) {
    throw Error('Check the previous WhatsApp request in the Communication Center before sharing again.');
  }
  // Only the gateway can acknowledge a send. A queued PDF is not evidence of delivery.
  if (saved.status === 'sent') return saved.lastAcknowledgedSent && saved.messageId ? 'sent' : 'unknown';
  if (saved.status === 'cancelled') {
    if (saved.lateTransportAck?.sent === true) return 'sent';
    return saved.cancellationReason === 'whatsapp-delivery-unconfirmed' ? 'unknown' : 'cancelled';
  }
  if (saved.status === 'queued' || saved.status === 'processing' || saved.status === 'failed') return saved.status;
  return 'unknown';
}

async function readStatus(id: string, input: SendDocument) {
  assertOperator(input.principal);
  const saved = await getFirestoreDocument<Receipt>('whatsappOutboundQueue', id, {
    expectedUid: input.principal.userId,
    fieldPaths: ['provider', 'type', 'createdByUserId', 'clientId', 'to', 'media.fileName', 'text', 'status',
      'messageId', 'lastAcknowledgedSent', 'cancellationReason', 'lateTransportAck.sent'],
  });
  return saved ? receiptStatus(saved, input) : null;
}

export async function queueDocumentPdf(input: SendDocument, signal?: AbortSignal): Promise<SendTracker> {
  const { principal, recipient, requestId, file, caption, customerId, startedAt } = input;
  assertOperator(principal);
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(requestId) ||
      !/^\+[1-9]\d{7,14}$/.test(recipient) || !customerId || customerId.includes('/') ||
      file.type !== 'application/pdf' || !/\.pdf$/i.test(file.name) || await file.slice(0, 5).text() !== '%PDF-') {
    throw Error('Reopen the document and check the PDF and recipient before sharing.');
  }
  const id = 'wa-commercial-' + requestId;
  const phone = recipient.slice(1);
  const chatId = phone + '@s.whatsapp.net';
  const track = (initial: SendStatus): SendTracker => ({
    initial, check: async () => (await readStatus(id, input)) ?? 'unknown',
  });
  signal?.throwIfAborted();
  // These are independent reads. Finish every check before uploading anything.
  const [exists, sourceOccurredAtMs] = await Promise.all([
    readStatus(id, input), startWhatsAppSend(customerId, startedAt, 'clients'),
    checkDestination(input, chatId), input.recheckCopy(),
  ]);
  signal?.throwIfAborted();
  if (exists === 'failed' || exists === 'cancelled') throw Error('Check the previous WhatsApp request in Communication Center.');
  if (exists) return track(exists);

  // The same explicit intent always addresses one create-only queue record. Never
  // retry automatically or claim a conversation on the operator's behalf.
  let committing = false;
  try {
    assertOperator(principal);
    input.onStage?.('uploading');
    const saved = await queueWhatsAppMedia({ id: chatId, phone }, file, caption, principal, 'wacli', sourceOccurredAtMs, 'document', {
      id, clientId: customerId,
      async beforeQueue() {
        signal?.throwIfAborted();
        input.onStage?.('verifying');
        // Upload can be slow. Reject an edit, payment or identity change made during upload.
        await Promise.all([checkDestination(input, chatId), input.recheckCopy()]);
        signal?.throwIfAborted();
        assertOperator(principal);
        input.onStage?.('queueing');
        committing = true;
      },
    });
    return track(receiptStatus(saved, input));
  } catch (error) {
    if (!committing) throw error;
    // The create may have reached Firestore even if its response was lost.
    assertOperator(principal);
    const status = await readStatus(id, input).catch(() => null);
    if (status) return track(status);
    throw Error('WhatsApp queue status is unknown. Retry in this window or check the Communication Center first.');
  }
}
