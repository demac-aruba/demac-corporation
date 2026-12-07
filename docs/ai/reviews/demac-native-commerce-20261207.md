# Review of DEMAC native commerce

## Scope

Review mode: cross-review by contributors working on distinct components, plus an integration and regression pass. The report reviewer did not implement the report. The document-domain reviewer did not implement the booking/stock boundary. The integrating maintainer provided the report, transport and verification. The comparison base includes main through b9ed5be.

## Findings addressed

| Area | Finding and resolution |
| --- | --- |
| Billing from a booking | The claim for an issued native invoice now prevents reconfirming a different booking total. Office can still record or correct receipts under existing rules. Field stock cannot be issued again as a counter sale. |
| Reporting | A purchase keeps stable line IDs and reconciles expense and stock subtotals independently. Reports preserve the account hierarchy at issue, the export time and the distinction between invoicing and receipts. Readers are authorized before each page. Pages use the same Firestore read time. |
| Purchases and physical stock | Confirmation of physical receipt writes one identified movement, updates the canonical balance and records the expense revision together. Once receipt has occurred, the simple amendment/void path is closed. |
| Duplicate attempts | Server-side transactions use a payload fingerprint and a per-actor request identity. A retried conversion has one invoice, and a repeated payment has one receipt. The browser ties a pending financial command to its operator for recovery. |
| Customer documents | The customer print view exposes sale lines, prices, payments and outstanding amount. Internal income account codes, distribution, cost and profit stay internal. |

## Verification

- Functions validation, TypeScript and focused domain, HTTP, permissions, recovery, inventory and reporting tests.
- Isolated Firestore emulator with real SDK transactions. Approved estimate became a single Afl 1,250 invoice under concurrent retries. Afl 500 in receipts left Afl 750 outstanding. A stock receipt and a delivery changed the correct warehouse balance. Afl 40 fuel and Afl 600 stock acquisition were exported separately. A new backdated expense entered during pagination was correctly excluded from the earlier report snapshot.
- Independent Chromium journeys with synthetic records. Office edited, approved, converted, collected, recovered a lost response, delivered inventory and printed the document. The accounts and expenses flow covered a mixed supplier document, cost correction, physical receipt and export of detail plus hierarchy subtotals.
- No real customer, supplier, financial or physical stock records were altered. No production switch was activated.

## Release disposition

Candidate for operational review. Before first live issuance, agree series and start date, invoice presentation, tax treatment and the workflow for corrections or credits after issue. Publish the booking and native commercial backends coherently, validate inventory reservation policy and compare the accountant's first report. Individual serial registration, partial receipt/delivery of one line and reversal after physical receipt require additional work. The new period report calculates allocation to treasury accounts. Bank transfers and general-ledger posting remain external.

## Accrual and receipts across two closes

An independent Firestore emulator test exercised a 10,000-florin native sale and two 5,000-florin payments in separate weeks. Each payment allocates 350 to tax, 850 to profit reserve, 425 to marketing, 2,000 to equipment replacement, 500 to materials and 875 to operations at the example rates. The later close shows zero new accrual and zero remaining balance. Tests cover a simultaneous duplicate payment, frozen historical cost bases, missing-policy confirmation, access revocation between pages and consistent read time during a backdated insertion.

A separate Chromium review opened both periods with the real report component and verified the on-screen and printable tables. On mobile it opened the historical classification editor for an unclassified amount. Review identified a need to show the exact reason for each reconciliation warning and to flag rules supplied after a historical close. Both were addressed. Receipt and invoice permissions remain independent of access to internal cost data.

Report totals reflect effective receipt dates at the time of consultation. Corrections to prior receipts require reconciliation with bank transfers already executed. Older open invoices are included through paginated reads. Live bank activity and production-volume latency were not verified in the isolated tests.
