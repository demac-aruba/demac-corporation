'use client';

import { useEffect, useState } from 'react';
import type { UserRole } from '../../lib/domain';
import type { CommercialDocument } from '../commercial/documents-types';
import { commercialWorkspaceEnabled } from '../../lib/commercial-feature';
import { isAuthenticatedRouteAllowed } from '../../lib/role-routing';
import { scheduleDocumentHash, takeDocumentBooking, verifiedBookingDocument, type BookingDocument } from '../../lib/document-booking';

type BookingRequest =
  | { status: 'loading'; intent: NonNullable<ReturnType<typeof takeDocumentBooking>> }
  | { status: 'ready'; source: BookingDocument }
  | { status: 'unavailable' };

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
    async function verify() {
      try {
        const { commercialRequest } = await import('../../lib/commercial-workspace');
        if (!active) return;
        const result = await commercialRequest<{ document: CommercialDocument }>('get_document', { id: intent.id }, undefined, uid);
        const source = verifiedBookingDocument(intent, result.document);
        if (active) setRequest(source ? { status: 'ready', source } : { status: 'unavailable' });
      } catch {
        if (active) setRequest({ status: 'unavailable' });
      }
    }
    void verify();
    return () => { active = false; };
  }, [request, uid]);

  return { request, clear: () => setRequest(null) };
}
