# Review of catalog, sales, collections and inventory controls

## Review mode

- [x] Independent Review

The independent reviewer, audit_final_dec19, made no implementation changes. The ERP maintainer and the catalog, sales, CRM, payment and stock contributors implemented the changes. The maintainer performed final integration checks separately.

## Scope reviewed

The [task](../tasks/finance-inventory-20261219.md) covers the changes from the 18 December opening in #664 on `fix/finance-inventory-receivables`. Review included the commercial service, Booking receipt paths, CRM projections, pricing authorization, reporting, stock, ERP screens, and Firestore rules. The [decision record](../adrs/demac-native-commerce-20261207.md) states the authority, release order and recovery plan.

## Findings

| Severity | Evidence and impact | Resolution |
| --- | --- | --- |
| High | A single receipt and a grouped payment could reuse a reference across different invoices. Booking could also receive it again. | A shared check looks up recorded references by customer and method on each transaction attempt. Tests include legacy pages, both write directions and replay. |
| High | A linked receipt could be edited or voided after external allocation or a bank match. | Check external IDs, reconciliation markers and payment allocations. A group with a linked second receipt preserves both documents and all receipts. |
| High | A refund in a later period could appear valid in isolation when the original advance had been voided. | Check posted original, estimate, customer, amounts and cumulative returns on cash, bank and accountant reads. Corrupt evidence stops the calculation. |

The reviewer verified these corrections, ran five focused regressions and independently exercised the grouped reversal and simultaneous retry. This scenario was also added to the automated suite. No unresolved blocking finding remained within the reviewed flows.

## Verification on synthetic records

| Gate | Result |
| --- | --- |
| Functions commercial, inventory, Booking, pricing, catalog and project tests | 424 passed |
| ERP commercial model, catalog allocation and supplier costing tests | 53 passed |
| Local Firestore emulator for commercial transactions and inventory | 16 passed |
| Local Firestore emulator for Booking and role-based catalog and pricing rules | 15 passed |
| Functions validate:firebase | Passed, including 265 and 23 test cases. Coverage overlaps the focused runs. |
| ERP Next typecheck and production build | Passed, including the static export |
| Chromium | Passed document and payment paths, stock, catalog accounts, CRM, live menu and isolated practice. Desktop and mobile checks used synthetic data. |
| Integrity | Checked staged whitespace, changed paths and documentation links. No generated Next configuration included. |

Permission checks include Office price escalation, inactive actors and unauthorized correction attempts. Business checks include immutable sales snapshots, conversion, duplicate customer review, overdue terms, exact receipt quantities, roll cuts, cost periods and separate refunds. Recovery tests include lost responses, replay, stale versions, concurrent collections, partial failures and duplicate references beyond the first query page.

## Decision

- [x] Pass with recorded follow-up for release

Before activation, Finance must review mapping coverage and historical exceptions. The maintainer must coordinate compatible readers, writers and rule changes. Production data quality, real bank statements, live access and deployed behavior were not tested. The owner must approve the access change and release. No deployment, live counter, customer, stock, bank or legacy accounting write was performed.
