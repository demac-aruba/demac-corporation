# Review of native receipts, discounts and internal dispatch

## Review mode and scope

Independent review by the sales reviewer, who did not implement this change. The implementation
was shared by the integration, receipts, allocation, commercial UI and replenishment contributors.
Reviewed the local draft relative to 8c59409, its command and reporting paths and the ERP Next
components. See [task and governance](../tasks/native-receipts-discounts-20261214.md) and
[commercial ADR](../adrs/demac-native-commerce-20261207.md). No release or production operations.

## Findings and corrections

| Priority | Finding | Checked correction |
|---|---|---|
| High | New cost after approval could strand a discounted estimate that had received deposits. | Capture private approved terms and validate a fingerprint at conversion. An increased cost after a 70% deposit did not rewrite the agreement. |
| High | A second request could reuse a card or wire reference after conversion. | Reconcile the full linked payment history inside the transaction. Exact retries replay the receipt, while another request with that reference and method fails. |
| Medium | Applying earlier advances could hide their breakdown from the Monday review. | Show an internal breakdown outside current Cash and the two-column PDF, including PAY numbers. |
| Medium | Rounding seven destinations in one step shifted a cent to equipment on a 70% receipt. | Separate cumulative tax and fixed recovery before variable allocation on discounted invoices. Afl 630 recovers Afl 420 of equipment and Afl 44.10 of tax in the test. |
| Medium | Users could still enter a general supply amount on an unclassified service. | Guard new policies and new invoice completion, keep historic classifications and require dispatch evidence. |

## Verification

- 136 Node tests for commerce, internal stock and catalog editing and 31 focused ERP tests for catalog pricing, purchase costing and reports passed.
- Four isolated Firestore workflows passed, including concurrent replay of a card payment, a bank transfer, deferred conversion, another receipt, paging and deliberate identity mismatch. Two payments totaling Afl 630 on a net Afl 900 sale left Afl 270. The first close had cash only. Issuance raised Accrued without another Afl 630. The final close reconciled each receipt once.
- The independent reviewer challenged proportionality and monotonicity in 5,000 varied scenarios. Automated regression cases include zero targets, residual operations, missing costs, incorrect permissions, stale versions, fractional quantities, repeated references, receipts spanning multiple pages, late Sunday dispatch and returns.
- Chromium covered office and Finance workflows on desktop and mobile, printed customer balances, number visibility, recovery after an interrupted payment, prior-advance disclosure, and weekly dispatch. Tests used synthetic records. Production build and backend checks passed. The mobile/desktop document harness reported a non-blocking missing Expo base-config warning in the root project. ERP Next used its own TypeScript configuration.
- The previous ambiguous service-charge test still exercises a stored historical invoice. A separate new transaction verifies rejection of a fresh per-service general supply allowance.

## Disposition

Development checks passed. Keep the feature gated pending owner review. The scope excludes
changes to appointment settlement, purchase-order or credit-note workflows, migration and real
bank execution. No real invoices, receipts, transfers or warehouse records were used. Production
volume and bank reconciliation remain release checks for Finance and Engineering.
