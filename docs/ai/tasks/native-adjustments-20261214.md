# Task · issued sales corrections and customer refunds

## Context and scope

Continue the owner's native invoicing, administration and accounting work. An issued direct
invoice or one converted from an estimate must support partial and full corrections while
retaining its original lines, customer, dates, amounts, numbers and receipts. A customer
refund needs separate evidence. Both actions are entered by Finance in ERP Next. No action
on a bank, the technician application, live data, access rules or historical records. Linked
appointment balances stay with appointment finance until its own correction process can
also account for credits.

## Governance and risk

Deep Review. COMM-NATIVE-001, COMM-REPORT-001 and COMM-CASH-001. Use the existing gated
commercial transaction, actor, annual numbering and replay request. No second ledger.
Derive dates from server time in Aruba. Finance and privileged users can issue a credit
against the original line or record an executed refund. Existing readers can inspect the
invoice history. Customer copies exclude account mappings, internal notes and operator IDs.
The credit does not post a return or consume stock. An active reservation on an affected
line must be resolved first. Prevent delivery against a fully credited line.

## Acceptance and recovery

- A credit reduces sales and receivables. Paid excess becomes a clearly visible liability.
  Reimbursements can only consume that liability and never reduce sales a second time.
- Disallow excess credit, excess payment, unsubstantiated refunds, stale versions and
  repeated evidence. Keep payment identities and their gross sum intact.
- Preserve the original revenue account on the numbered event and the same history on the
  invoice. Keep the operator, server time, amount, justification and reference.
- Check financial permissions, readback, numbering, retries, conflicting writes, print and
  recovery. Verify with focused Functions, emulator, browser, typing and integration gates.
- After an interrupted request retry its original key. If evidence disagrees, suspend new
  adjustments and reconcile document history, numbered events, references and receipts
  before forward repair. Do not reactivate an older writer against adjusted balances.

## Verified product returns

A note can reference an already inspected warehouse return for a delivered product line.
The inventory movement, its private valuation and the invoice fulfillment must all match.
Save only the verified return identifier and quantity alongside the credit amount and original
account. A price adjustment alone carries no physical return. Block a reused movement,
a mismatched item, a return without inspection or a cumulative quantity beyond the delivery.
