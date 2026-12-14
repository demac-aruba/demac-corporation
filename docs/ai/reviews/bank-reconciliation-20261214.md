# Review of principal-account reconciliation

[Scope and acceptance](../tasks/bank-reconciliation-20261214.md). Deep Review of ERP
Next, commercialWorkspace access and the commercial report reader. The bank
implementer tested the end-to-end worksheet with synthetic data. A separate
accounting reviewer inspected links, signs, duplicates, privacy and pagination.
The invoice validator is shared by the two reports. Its author did not
implement the bank worksheet.

| Risk | Change and evidence |
| --- | --- |
| An omitted or malformed next page could indicate completion | Require a valid timestamp and consistent snapshot, an explicit final null or a new nonempty cursor. Negative cases cover absent, malformed and repeated cursors. |
| A receipt against a missing invoice could match the bank | Check direct invoice ownership and amounts at the same snapshot. The emulator rejects a payment after its invoice link is replaced by a missing ID. |
| Duplicate references and net-zero unmatched items can conceal errors | Only propose unique signed amounts with matching reference and date. Review both remaining lists independently. Preserve line numbers and recorded reasons in the exported CSV. |
| Financial information outlives a profile change | Require a fresh active role on each request, bind the user to each page, remount the worksheet on a role change. Revoking the auditor before page two denied the continuation. |

Six client-model and three backend tests passed, plus one isolated Firestore
workflow covering invoice receipts, appointments, credit, refund, stock fund
transfer, expense, revoked role and missing link. Chromium at 1320 and 390 px
checked confirmation, grouped cash, exclusion, CSV evidence and undo. The
synthetic transport received only the date range and paging metadata. Shared
Firebase and ERP release gates are tracked in the integration review.

The export records a local comparison, without a signed bank feed or storage
of approvals. Cash deposits, net processor fees, split settlements, movements
outside the period and transactions absent from the ERP require operator review.
Only same-sign groups with exact sums can be confirmed. Validate real export
format, scope and opening evidence with Finance before activation.
