# Review · invoice credits, refunds and product returns

## Scope and method

Deep Review of [the adjustments task](../tasks/native-adjustments-20261214.md) against
f87986e. The invoice implementer made a separate adversarial pass over the planner, HTTP
workspace, transaction boundaries, stock, accounting and distribution readers, command
recovery, office UI and print paths. The opening-review implementer independently challenged
the inventory evidence. The treasury implementer integrated the Finance-only commands and
the cash calculation. COMM-NATIVE-001, COMM-REPORT-001 and COMM-CASH-001 apply.

## Findings and corrections

| Severity | Finding | Resolution |
| --- | --- | --- |
| High | A credit can leave collected funds above the revised total. | Keep gross receipts intact and separate customer credit from receivables. Require a positive recorded refund within that credit, a method, operator confirmation, unique payment evidence and an audit reason. |
| High | A private valuation alone does not prove a physical return. | The invoice writer checks the fulfillment, original movement link, inspected warehouse movement, SKU, quantity, date and matching private valuation. It rejects reused movements and excess units. Reads and further adjustments recheck the evidence. Tests include missing inspection, inconsistent quantities and a real emulated return. |
| High | A repeated or conflicting request could credit the same sale twice. | Exercise exact concurrent replay, competing refunds, stale versions, reference and numbering conflicts. The posting and updated invoice are atomic. Recheck prior numbered events before writing. |
| Medium | A credit could lead to a second change to on-hand stock. | Credits record no physical changes. Resolve reservations first, disallow a new sale delivery against a fully credited line, and preserve delivered stock history. |
| Medium | Customer copies could disclose internal evidence. | Whitelist printable fields, verify the receipt totals and check individual note, refund and invoice PDFs in Chromium. |
| Medium | A late adjustment could rewrite earlier reports. | A three-date emulator case verifies both distribution and paginated accounting rows. An Afl 1,000 sale with Afl 800 in advances, a later Afl 300 note and Afl 80 reimbursement yields Afl 700 in sales, Afl 720 in net collections and Afl 20 due to the customer. |

## Evidence and release boundary

- Functions validation passed. The focused documents, operations and workspace suites
  passed 38 tests. The adjustments, bank and operating-statement emulator files passed
  three scenarios using isolated synthetic projects, including Office and auditor denials.
- ERP Next type checking and the desktop and phone document workflow passed. A lost
  refund response survived reload and recovery exactly once. The browser bundle warned
  about the root Expo base configuration. The ERP uses a separate TypeScript config.
- Integrated build and release disposition belong to the combined commercial review.
  No provider action, production migration, deployment, security rule or technician app change.

Reconcile real document numbering, the first customer copies and the opening balances before
activation. Appointment-origin invoices still require the appointment finance authority. A
note links at most one inspected return per line. A further return on the same line can be
linked to a further note for an available amount. A price correction without a physical
link leaves the inventory movement untouched. The writer rejects a projected command
result larger than 750,000 bytes, leaving headroom for the atomic command receipt. Histories
grow with the number of adjustments and linked returns. Monitor large invoices and reconcile
any rejected adjustment before continuing. All refunds record money already returned.
