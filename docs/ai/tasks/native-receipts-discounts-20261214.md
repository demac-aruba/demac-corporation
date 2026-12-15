# Task: deposits, line discounts and weekly supplies

## Context and scope

The owner confirmed variable deposits, irrevocable annual document numbers, a fixed replacement
amount and the company tax rate on the actual sale. General supplies are measured at dispatch,
while measurable items can be delivered by quantity. Office, warehouse and Finance use the gated
ERP Next workflow. Before this change direct receipts require an invoice and sales use list price.
This task changes the native commercial command, reporting and their existing UI. It does not
issue credits or purchase orders, grant roles, change Legacy, settle bank transactions, deploy
or migrate records.

## Governance

Deep Review. COMM-NATIVE-001, COMM-CASH-001/002, COMM-TAX-001, COMM-REPLACE-001.
Service pricing owns the gross unit amount. Only existing Finance roles can authorize a
discount. Office records payments, the existing commercial writer issues numbers, inventory
owns movements and Finance reviews allocation. Reuse the canonical receipt identity and
the estimate-to-invoice link. Keep costs private. See the native commerce ADR.

## Acceptance criteria and risk

- Approved estimates accept variable receipts including card and bank transfer. Preserve the
  actual cash date, pending balance and receipt number across approval, conversion, partial
  settlement, concurrent attempts and retries. Do not duplicate sales or cash across periods.
- Reject overpayment, mismatched identity, unauthorized or unsupported discounts. Use net sales
  and fixed replacement by quantity. Share discretionary funds by the original line weights.
  Verify cent conservation on multiple payments. Preserve preexisting classified sales.
- Highlight general consumables dispatched over the last full Aruba week. Do not charge service
  consumption or subsequent customer collection again. Separate dispatch from transfers due.
- Retain actor, version, immutable audit and command receipts. No bank execution or access
  expansion. Keep the gate closed on failure. Forward repair reconciles existing numbers and
  links before resuming, without replaying receipts or deleting issued records.

## Verification

Run relevant Node unit and isolated Firestore suites, Functions validation, ERP typecheck,
browser workflow, build and adverse review. Record results and exceptions in the review.
