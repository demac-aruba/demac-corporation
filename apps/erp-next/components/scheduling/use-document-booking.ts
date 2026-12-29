'use client';

import { useEffect, useState } from 'react';
import type { UserRole } from '../../lib/domain';
import type { CommercialDocument } from '../commercial/documents-types';
import { commercialWorkspaceEnabled } from '../../lib/commercial-feature';
import { isAuthenticatedRouteAllowed } from '../../lib/role-routing';
import { callOfficeBookingAuthority, OfficeBookingRequestError } from '../../lib/office-booking-authority';
import { invoicePlan, type InvoiceWorkResult, scheduleDocumentHash, takeDocumentBooking, verifiedBookingDocument, type BookingDocument } from '../../lib/document-booking';

type BookingRequest =
  | { status: 'loading'; intent: NonNullable<ReturnType<typeof takeDocumentBooking>> }
  | { status: 'ready'; source: BookingDocument }
  | { status: 'unavailable'; message?: string };

export function useDocumentBooking(uid: string, role: UserRole, canManage: boolean) {
  const [request, setRequest] = useState<BookingRequest | null>(null);

  useEffect(() => {
    if (window.location.hash !== scheduleDocumentHash) return;
    try {
      window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
      const intent = takeDocumentBooking(window.sessionStorage, uid);
      if (intent && commercialWorkspaceEnabled && canManage &&
          isAuthenticatedRouteAllowed('/scheduling', role) && isAuthenticatedRouteAllowed('/' + intent.type + 's', role)) {
        setRequest({ status: 'loading', intent });
        return;
      }
    } catch {
      // Never guess a customer from an unreadable or expired request.
    }
    setRequest({ status: 'unavailable' });
  }, [uid, role, canManage]);

  useEffect(() => {
    if (request?.status !== 'loading') return;
    const { intent } = request;
    let active = true;
    const abort = new AbortController();
    async function verify() {
      try {
        const { commercialRequest } = await import('../../lib/commercial-workspace');
        if (!active) return;
        const result = await commercialRequest<{ document: CommercialDocument }>('get_document', { id: intent.id }, undefined, uid);
        const source = verifiedBookingDocument(intent, result.document);
        if (!active) return;
        if (source?.type === 'invoice') {
          const work = await callOfficeBookingAuthority<InvoiceWorkResult>(
            'get_invoice_work', { id: intent.id, version: intent.version }, 15000, abort.signal, uid,
          );
          const plan = invoicePlan(result.document, work);
          if (active) setRequest(plan ? { status: 'ready', source: {
            ...source, plan, customerName: result.document.customerName, propertyName: result.document.propertyName,
          } } : { status: 'unavailable', message: 'Could not verify the invoice workload. Reopen the invoice to check the services.' });
          return;
        }
        if (active) setRequest(source ? { status: 'ready', source } : { status: 'unavailable' });
      } catch (error) {
        const message = error instanceof OfficeBookingRequestError && error.reason?.startsWith('invoice-')
          ? error.message.split(' (')[0] : undefined;
        if (active) setRequest({ status: 'unavailable', message });
      }
    }
    void verify();
    return () => { active = false; abort.abort(); };
  }, [request, uid]);

  return { request, clear: () => setRequest(null) };
}
