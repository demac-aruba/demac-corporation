# Independent review of the bank reconciliation worksheet

Scope against f87986e: the bank reconciliation route, service, model, UI, tests, role checks and
callers in the [commercial completion task](../tasks/commercial-completion-20261214.md).
The accounting report implementer reviewed the bank contributor's changes without editing those
modules. Shared receipt, adjustment and pagination helpers written by the accounting contributor
are outside this independent-review claim and were cross-checked by the bank contributor.
COMM-REPORT-001, COMM-CASH-001 and COMM-REPLACE-001 apply.

| Severity | Finding | Resolution checked |
| --- | --- | --- |
| Medium | A page without a valid terminal cursor could be treated as a complete account. | A null cursor ends pagination. Invalid pages, timestamps, repeated cursors and missing fields now fail closed. |
| High | A recorded direct receipt could produce an exact suggestion even if its invoicing link was broken. | The bank reader calls the shared direct receipt validation at its report snapshot. The emulator rejects an orphaned receipt. Separate checks cover customer, property, amount and appointment-owned mismatches. |

The gated service retains fresh Finance, administration and audit checks on each page. The
worksheet sends the report interval, limit and cursor. The uploaded bank file, balances, manual
evidence and matches remain in the tab and downloaded CSV. Exact matches require confirmation.
Duplicates, cash and supplier evidence require manual handling. The reader creates neither a
financial entry nor a bank instruction.

After the corrections, 63 focused tests passed across the two reports, commercial workspace,
cash and replenishment. Five isolated Firestore scenarios passed, including roles revoked
between reads and a concurrent stock movement during a report. Chromium at 1320 and 390 px
confirmed exact matching, grouped manual matching, explanations for exclusions, undo and CSV
export with synthetic data. No external bank, customer records or live systems were used.

Decision: pass for the reviewed draft with follow-up. Finance should validate the AWG import
format and evidence against a representative sanitized statement before activation. The account
selection assumes the principal account. A deposit can cover several same-sign records. Partial
settlements and fees without evidence remain pending. Incomplete worksheets must be exported
before leaving the tab. Production activation remains subject to owner approval.
