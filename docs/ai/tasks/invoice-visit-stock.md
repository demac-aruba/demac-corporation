# Schedule issued invoices and reserve their products

## Context and scope

The owner reported two standard installations losing their work and opening a one-spot
drawer. An approved estimate converted to an invoice left five product rows unreserved.
ERP Next office scheduling and the native commercial writer are in scope. Do not create
appointments, send messages, backfill stock or change historical financial documents in production.
Keep manual booking and estimate handoffs, KPI counts and customer documents intact.

## Governance and risk

Deep Review. Booking Authority owns CRM verification, per-van availability, work and
capacity locks (OPS-SCHED-SPOTS-001, OPS-SCHED-SUPPORT-001). The commercial writer owns
issued invoices and claims (COMM-NATIVE-001). Use existing warehouse balances, roll
policy and stock permissions. Keep customer details out of URLs, persisted handoff state
and log evidence. No new system of record, rules, Legacy change or data migration.

## Acceptance and verification

- Derive four spots from two 120-minute visits. Do not count materials or included work.
- Find valid working starts across days, with an explicit whole-work split on two vans.
  Keep the verified invoice, customer, property and work through date changes. Deny stale
  or inadequate bookings. No implicit confirmation, overtime, payment or duplicate bill.
- Reserve eligible products on issuance or conversion once, even with repeated products.
  Keep shortages visible, allow a guarded retry for older invoices and keep delivery separate.
- Run synthetic browser journeys, work and allocation tests, stock and booking transaction
  regressions, typecheck, build and Firebase validation. Record a separate review.
- Recover uncertain writes by their original request IDs. Roll back UI first if necessary,
  preserve valid reservations, claims and appointments. Reconcile holds using existing
  release/dispatch controls. Require release approval.
