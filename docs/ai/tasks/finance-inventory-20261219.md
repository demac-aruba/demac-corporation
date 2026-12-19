# Catalog income accounts and reliable customer balances

## Context

The owner found that an operator could choose a revenue account for a routine Split Unit service on an Invoice. The same risk affected Estimates and the appointment flow. This change addresses the associated review of sales, payments, purchasing, inventory, customer records and reporting.

## Scope and governance

- ERP Next, commercial and Booking commands, catalog editing, pricing rules and read-only CRM projections. No technician app, Legacy rewrite, external accounting sync, automatic bank transfer or production migration.
- Commercial Workspace owns revenue assignments, documents, application of receipts and financial evidence. Booking retains appointment collections. Inventory Authority supplies physical movements. CRM owns customer and property identities.
- Apply COMM-CHART-001, COMM-NATIVE-001, COMM-CASH-001/002, COMM-SUPPLY-001, COMM-REPORT-001 and OPS-CATALOG-001. See the [decision record](../adrs/demac-native-commerce-20261207.md).
- Keep item and preset assignments private to the authorized commercial workflow. Restrict selling prices and the shared BTU matrix to administrators. The proposed rules require release approval.

## Acceptance criteria

- [x] Finance can find missing or inactive assignments. The sales server rejects missing accounts and conflicting client submissions. Recheck customer and property and preserve agreed commercial terms on conversion.
- [x] Calculate recognized invoice terms and show payment status. Resolve CRM balances from current customer documents and receipts, with separate amounts owed and refundable. Review possible duplicate identities without merging them.
- [x] Record one payment across eligible invoices with a single bank entry. Prevent reference reuse across Booking and sales. Require versions, evidence and an actor for corrections. Record a completed deposit refund separately from the original receipt.
- [x] Verify location, item and quantities before receiving stock. Tie an appointment product to its verified work order costs once or surface an exception.
- [x] Reject role escalation, inconsistent evidence, stale writes and partial reversals. Replay an identical request without consuming another number.

## Risk and recovery

Unassigned items can interrupt invoicing. Review coverage and configure approved accounts before enforcing the writer. Do not infer categories from names or overwrite historical documents. If a discrepancy appears, pause affected commands and reconcile by receipt, document and movement identity before resuming. No automatic backfill.

## Verification

See the [review and test record](../reviews/finance-inventory-20261219.md) for automated checks, independent findings and release boundaries.
