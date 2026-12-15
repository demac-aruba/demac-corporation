# Commercial controls and inventory for the office

## Request and scope

Christian asked to continue all recommended work on accounting, finance, administration,
invoices and product inventory. Defer the technician application. Deep Review applies.
The baseline is f87986e on the existing commercial feature branch, including the previous
advance, discount and roll changes. Only ERP Next and the existing gated commercial and
inventory authorities are in scope. No provider transactions, official opening journal,
historical import, production changes, legacy edits or security-rule changes.

## Governance and risks

COMM-NATIVE-001, COMM-CHART-001, COMM-REPORT-001, COMM-CASH-001/002, COMM-TAX-001,
COMM-SUPPLY-001, INV-REPLACE-001, COMM-REPLACE-001 and OPS-CATALOG-001 apply.
Protect fixed replacement and the immutable original invoice. Credits change net sales
on their own dates. Refunds reduce net receipts only when recorded. Product custody
requires separate evidence. Keep private costs and bank data within Finance. Use the
existing transaction, version, reference claim, replay and movement histories for writes.
The native commerce ADR governs release and recovery. No change of accounting authority.

## Acceptance and verification

- Cover mixed packaging, physical receipts and dispatches, adjustments, waste, returns
  and equipment identification with positive and negative tests. No double deduction.
- Exercise credit, refund, duplicate, stale, over-limit and authorization cases. Validate
  separate closing dates and the effect of credits on prior and current allocations.
- Show documented cost of sales and operating result with gaps visible. Check exports
  and the opening-to-closing bank comparison without writing to an external account.
- Compare outstanding transfers with confirmed available cash, including prior deposits,
  physical replacement and previously executed transfers. Flag uncertainty and deficits.
- Run focused domain and UI tests, emulator scenarios, Firebase validation, type checking,
  production build, diff checks and a separate review. Document evidence and untested cases.
  Before activation reconcile opening records and permissions, validate a parallel sample,
  and have the owner approve the cutover. Suspend new writes and retain all IDs, claims,
  historical evidence and confirmed money movements in any recovery.
