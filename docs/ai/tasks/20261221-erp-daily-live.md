# Daily operations in the current ERP

## Context and scope

The owner requested production access to frequent documents, calendar, CRM and item creation. The previous home screen combined browser data and static numbers. Replace those displays in the live workspace, retire the hosted exercise entry point and carry an eligible estimate or invoice into regular scheduling. Limit release to ERP Next web.

## Governance

Firebase identity and the existing role routes govern visibility. Commercial Workspace still owns document reads and accounting summaries. Booking Authority and CRM continue to verify customer, site, capacity, alerts, and booking. The managed catalog still governs saves. Preserve PRICE-*, OPS-SVC-*, OPS-TEAM-* and OPS-ROUTE-*. This is a presentation and navigation change with no new ledger, authorization, migration, QuickBooks action or write endpoint. No Expo or legacy design change.

## Acceptance and plan

- Authorized operators reach invoices, estimates, calendar, CRM and catalog from the first navigation group. A shortcut never submits an action or replaces an unresolved save.
- A single-use per-tab key resolves to an authenticated document with matching owner, type, version and eligibility. An operator chooses the slot and work and explicitly confirms. Only exact CRM matches prefill the form.
- Use Aruba business dates, the scheduler projection, and one complete accounting report cutoff. Incomplete data must not become zeros. Isolate report failures from the schedule.
- Production no longer offers exercise forms. Old exercise links require an explicit step to enter the ERP.
- Retain existing audit paths. Do not log customer or document details. Roll back the web deployment if required. No database reversal needed.

## Verification

Run ERP typecheck, build, scheduling and commercial regressions, browser checks for permissions, dashboard reads, failed reports, booking handoff, and missed confirmations. Verify the production domain and release SHA after approval. No synthetic bookings, invoices or stock writes in production.
