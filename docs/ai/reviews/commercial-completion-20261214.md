# Commercial office controls · integration review

## Scope and review mode

Independent cross-review of the [office task](../tasks/commercial-completion-20261214.md)
against f87986e, including the prior changes on the draft branch. The reviewed code
and test tree before this review record is 28c9cbcf64e768a90b2738d4ac459fb789f9529f.
Integration reviewed the combined changes and reran tests. Separate agents who did
not implement each reviewed surface examined the areas below. The individual
author reviews remain identified in their own records.

| Reviewed surface | Independent reviewer | Finding and resolution |
| --- | --- | --- |
| Commercial workspace, allocation and coverage | Invoice adjustments reviewer | Reversals could be described as deficits. Use neutral reversal wording. Compare numbered adjustment evidence on the first read. Prevent double counting advances and physical replenishment. |
| Credits, refunds and returned quantities | Opening balances reviewer | A private valuation alone could support an incorrect return claim. Require inspection, physical movement, matching delivery, invoice, quantity, SKU and original cost evidence in the transaction. |
| Inventory incidents and serials | Packaging reviewer | Prevent returns from creating missing stock or implicitly adopting legacy stock. Recover cleanly after an invalid batch or lost response. |
| Supplier presentations, receipt and dispatch | Inventory incidents reviewer | Repeated rounding of tiny unit costs could double replacement. Use cumulative cents at the documented pack ratio. Test competing requests and Afl 50 for 10,000 pieces. |
| Operating statement and opening comparison | Bank reconciliation reviewer | An unsupported return could increase earnings. Require the origin and cost or mark it pending. Check duplicate and unlocated rolls, tracked length and fresh staff access. |
| Bank reconciliation | Operating statement reviewer | Reject incomplete pages and receipts without matching native documents. Keep possible expenses pending until manually matched. |

COMM-NATIVE-001, COMM-CHART-001, COMM-REPORT-001, COMM-CASH-001/002, COMM-TAX-001,
COMM-SUPPLY-001, COMM-REPLACE-001, INV-REPLACE-001 and OPS-CATALOG-001 apply. Existing
authorities and roles remain in place. No technician application, Legacy, security
rule, provider, messaging or production configuration changes.

## Verification

- Functions Firebase validation passed. The native test command ran 211 tests. A further
  23 tests ran in the validation prerequisite. ERP pricing, purchasing, accounting, cash,
  bank and opening comparisons passed 46 focused tests. No skipped tests in these runs.
- All 14 isolated Firestore scenarios passed. Coverage includes replay, competing
  submissions, changed permissions, stock reservations, historical allocations,
  mixed purchases, returns, grants and revocation during pagination. A transfer
  recorded after the cash report changed only a fresh reading of the closing balance.
- The integrated statement fixture sold two units for Afl 1,800 after discount.
  A verified return, credit and refund of Afl 900 left Afl 900 of net sales and
  cash, Afl 600 of direct costs and Afl 63 of tax reserve. The Afl 100 expense
  and Afl 600 damage produced an operating loss of Afl 400.
- ERP TypeScript and the optimized production build passed with the commercial
  UI enabled locally. Both new report routes were exported. Chromium desktop
  and phone checks covered purchase, transfer, nonbillable use, credit, refund,
  printing, statement, CSVs, opening and cash coverage. The browser harness
  reported a root Expo configuration warning. ERP Next uses its own type configuration.
- The final integration pass checked changed paths, generated files and whitespace.
  See [inventory incidents](inventory-incidents-20261214.md),
  [presentations](commercial-presentations-20261214.md),
  [adjustments](native-adjustments-20261214.md),
  [openings](opening-review-20261214.md) and
  [bank verification](native-bank-check-20261214.md).

## Decision

Pass for continued validation on the gated draft. Before production, Finance and
Operations must validate actual statements, opening documents, physical counts,
staff privileges, reporting period, reserve policies and document sequences.
Review expense and tax coverage with the accountant. Current open balances are a
comparison at read time. The bank and opening worksheets export evidence locally.
There is no historical migration, banking connection, automatic posting to external
books or production smoke test. Appointment-originated receipts stay under the
appointment workflow. The release and recovery plan is in the
[commercial decision](../adrs/demac-native-commerce-20261207.md).
