# Bank and book opening controls for the principal account

Deep Review under the [commercial completion task](commercial-completion-20261214.md).
The owner asked to continue Finance and Administration. COMM-REPORT-001,
COMM-CASH-001, COMM-NATIVE-001 and COMM-REPLACE-001 apply. The existing
commercial report privileges govern a read-only worksheet in ERP Next.
Accounting supplies the books opening. The bank supplies the AWG statement,
opening and closing. Neither becomes a new balance authority.

Compare the principal account for an inclusive Aruba date range. A single
snapshot must cover all pages of receipts, refunds, replacement transfers
and expense vouchers. Transfers use the bank date. A supplier bill alone
does not establish settlement. Import and compare locally, preserve duplicate
statement lines, prevent reused records and require explicit evidence for
manual links or exclusions. A deposit can cover multiple receipts. Show
both the CSV arithmetic check and unmatched entries, even if they net to zero.
Export the session user, snapshot, dates, opening evidence and decisions.

Limit a worksheet to 5,000 rows per side and the UTF-8 statement to 2 MB.
Use the normalized template with one movement per line. No online bank
access, journal posting, debit, statement upload, local storage, historical
import or new record type. No changes to the field app or external accounting.
Discard interrupted snapshots and repeat the comparison with the original CSV.
Test role denial, revoked access, malformed input, signs, replays, duplicate
keys, missing source links, grouped deposits, rounding and workbook safety.
