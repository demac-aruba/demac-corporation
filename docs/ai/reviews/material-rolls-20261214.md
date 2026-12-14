# Review of cable rolls and sales by unit

## Scope and method

Deep Review of [the measured-stock task](../tasks/material-rolls-20261214.md) against 8cffccc.
The independent integration tester authored the Firestore scenario and reviewed the implemented
paths without implementing the production changes. The maintainers reviewed the combined diff,
including authority boundaries, movement replay, competing reservations and cost reconciliation.
The existing gated ERP and Functions writers retain ownership. No Legacy, permission, role,
banking, production configuration or data migration changes.

## Findings and corrections

| Risk | Resolution and test |
| --- | --- |
| One roll can be overdrawn while the van still has enough cable overall. | Bind location, roll and quantity to the reservation. A request for 40.25 m failed on a 40 m remnant and succeeded on a 100 m roll. |
| A generic reservation can consume tracked metres or a transfer can orphan a remnant. | Check loose stock independently and require full pickup and receipt. Exercise cancellations, replays, invalid selections, stale quantities and conflicting requests. |
| Treating the transfer as usage could fund the entire roll early. Rounding cuts can also change the cost. | Charge physical use once on delivery or issue. Two cuts of 40.25 m and 59.75 m recovered exactly Afl 499.99. Cumulative rounding also covers priced opening counts. |
| Receipts of an internal item sold or counted in pieces could accept fractions. | Validate the catalog's unit in the supplier receiver for both inventories. Add regression checks for half a piece. |
| Mixed summaries can add metres and units. | Show separate totals by unit and inspect van, warehouse and invoice flows at desktop and phone widths. |

## Verification

- Functions Firebase validation, 179 focused backend tests, 32 ERP pricing, report and purchase tests and five isolated Firestore workflows passed. All fixtures were synthetic.
- ERP Next type checking and production build passed. Chromium covered the direct invoice, printed quantities, reservation, delivery, bracket and other document flows. Separate browser checks covered supplier entry and inventory at desktop and mobile sizes. The browser bundler warned about the root Expo base configuration. The ERP uses its own TypeScript configuration.
- Two supplier bills for one SKU produced 50 m and 100 m at the van. Delivering 10 m at Afl 10/m billed Afl 100, left 40 m and 100 m and valued the cut at Afl 50 on a test cost of Afl 5/m. Collecting the balance preserved stock and matched recovery. Two brackets became one. The stock projection excluded private cost data.

## Release limits

One size per SKU on a supplier bill and one identified roll per SKU per transfer. A sale
spanning rolls needs one line per roll. The office enters the technician's reported quantity
on the direct invoice. No new field app screen or automatic linkage of separate work-order issues.
Use only one physical deduction path per cut. Existing loose stock is retained. Validate real
labels, stock volumes and permissions before enabling these changes. No publication or deployment.
