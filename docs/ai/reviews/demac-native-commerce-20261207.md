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

## Catalog rules on a mixed invoice

The catalog saves the approved private allocation policy and the sale-price edit together. The current catalog writer and the financial policy writer must both authorize the actor. A retry uses the same command fingerprint and each record has its own concurrency check. Ordinary catalog edits never overwrite a financial policy.

Independent Firestore verification created an air conditioner at Afl 1,000 with Afl 600 replacement and a material at Afl 200 with Afl 76 replacement. Their marketing / profit / operating target rates were 5 / 20 / 8 and 10 / 30 / 15 percent respectively, with an example 7 percent tax reserve on both. Each Afl 600 payment assigned Afl 42 tax, 35 marketing, 130 profit, 300 equipment replacement, 38 material replacement and 55 operations. Changing the current catalog policy after issuance preserved the invoice's original allocation on the later payment. A customer print view was checked separately for internal costs and percentages.

Review identified that an explicit zero operating goal must remain distinguishable from choosing the operating remainder. Both settings can be saved intentionally. An older writer omitting a field cannot clear an existing explicit operating goal. A failed catalog or financial version check rolls back the full edit. Production cutover requires the commercial switch in both the office catalog and commercial services.

Chromium exercised the real catalog form for a product, an installation material and a service, including an interrupted save and recovery, a mobile session and restricted access. The suggested-price regression uses a cost of Afl 10.02 with 7%, 30%, 10% and 15% destinations: Afl 26.38 covers the individually rounded allocations. A receipt allocation and the private report's original-line rates were verified after editing the current item defaults.

## Company sales tax and item-level percentages

Independent review followed direct issuance, estimate conversion, issuance from a booking, manual completion of missing distributions and payment reporting. One effective-dated tax schedule now serves the purchase calculator, catalog and invoice writer. An item edit or manual classification cannot override that schedule. Frozen historical allocations retain their original terms. A future rate change can be introduced by adding its approved effective date to the schedule.

The Firestore regressions passed with two different split models and two services. Each half of their Afl 4,000 invoice allocated 140 to tax, 179 to marketing, 399.50 to profit reserve, 800 to equipment replacement and 481.50 to operations. The tests changed the catalog between payments, submitted an invalid tax override and separately verified that a previously frozen synthetic 9% invoice still reported its historical amount.

The reviewer reproduced the owner's pricing screenshot: Afl 413.10 landed, Afl 860.63 suggested, Afl 60.24 tax, Afl 86.06 marketing, Afl 172.13 profit reserve and Afl 129.10 operations. New simulations and catalog suggestions use the same per-cent coverage calculation. Opening an older downloaded simulation retains its original rounding and final price. An isolated synthetic future tax change tested both sides of midnight in Aruba, backdated issuance and the second collection of an older invoice.

## Weekly Cash and Accrued comparison

The independent Firestore check verified the 30 November–5 December 2026 example across all seven destinations. Afl 5,000 in collections allocated 4,125 to reserves and 875 to operations. Afl 10,000 invoiced allocated 8,250 to reserves and 1,750 to operations. Another period collected Afl 5,000 on an older invoice while issuing a new Afl 5,000 unpaid service invoice. Although the two headlines matched, equipment replacement was 2,000 in Cash and zero in Accrued. Marketing was 425 in Cash and 600 in Accrued. Four integration tests passed, including pagination, duplicate receipts, frozen terms and permissions.

An independent Chromium check exercised the real date selection and print action. The example printed on one letter-size page with Cash and Accrued as the only amount columns. Expanding internal reconciliation on screen before printing kept customer, receipt and invoice details outside the PDF. The report assigns funds for the selected dates; bank movements already executed must still be reconciled.

## Supplier receipt, van dispatch and weekly reserve

An independent Firestore exercise followed supplier registration through a fractional receipt, stock in transit, arrival in a van, subsequent sale and consumption, a return, and partial customer collection. A ten-model bill kept every line pending until receipt. The tests distinguish foreign supplier consideration from estimated landed value, protect existing secondary replacement costs and earlier invoice terms, and reject stale or duplicate mutations. Catalog and finance permissions were tested using an isolated client SDK as well as the privileged writers.

An independent Chromium exercise followed the Finance navigation and the Monday cutoff. With Afl 5,000 of initial consumables, Afl 1,000 dispatched and zero customer receipts, the weekly requirement was Afl 1,000, payable in advance of collections. A bank confirmation of Afl 400 for that close left Afl 600 pending. Correction to Afl 750 left Afl 250 and voiding the confirmation restored Afl 1,000. Cash remained zero. Separate customer orders with the same SKU require an identified delivery before overlap can be claimed. A validated historical delivery can support opening positions for later collections.

Supplier invoice entry, partial receiving, finance reports, inventory counts and role checks were exercised with synthetic data only. Estimated landed costs must be reviewed against acquisition evidence when the company begins using the module. Confirming a transfer in this workspace assumes Finance has checked the transaction at its bank. Voiding a still-pending supplier bill cancels the prospective receipt; approved catalog prices remain independently versioned.

Release-candidate checks included 150 native commerce unit tests, five Firestore commercial workflow integration tests, 21 purchase-calculator tests, and the catalog client-rules suite. QA also verified the physical count, van destination, interrupted consumption retry and partial receiving screens in Chromium. The inventory rules deny direct update and deletion of newly created location-aware internal stock. The shared catalog and stock remain the authoritative records; this review did not activate the commercial module.
