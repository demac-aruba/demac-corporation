# Review of invoice capacity and discount entry

## Scope and authority

Independent review of the shared editor, catalog signals, commercial pricing, writer and financial controls against 6ffea9f. The writer continues to check permissions, allocations, estimate versions and the quote token. No new data authority, pricing policy, financial command or endpoint.

## Findings and resolutions

- Testing a service definition for truthiness displayed an unnecessary capacity input. Match the writer's booking-code rules. Confirm generic services priced by capacity still request BTU and hide it for fixed services.
- Dropping all hidden values could erase an older estimate's manual BTU. Keep it only for the unchanged original line without a canonical capacity. Added a revision regression test.
- An older bundle could read a percent draft as a flat discount after a rollback. Save new drafts in a separate version, read legacy amounts and clear both keys on discard or successful issue. Invalid modes fail closed.
- Compute cents from the gross after quantity. Check the writer's line identity, quantity and applied discount. For unavailable or changed tariffs, allow one extra read-only quote. Reject a second disagreement. Edits clear the quote and the existing submit guard prevents concurrent issuance.

## Evidence and limits

The independent reviewer exercised a mixture of percentage and amount discounts, fractional quantities, denied access, stale quote tokens and all 10,001 two-decimal percentage values from 0 to 100. Local verification covered 19 pricing, capacity, allocation and draft cases, 107 related server tests, TypeScript, and Chromium browser flows on desktop and mobile with isolated data. The catalog checks and commercial static export passed. Repository checks and the production deployment must use the reviewed code.

Draft mode is local to the current tab. Issued documents retain the approved discount in cents. If the server rejects a discount or pricing changes during review the operator must review again. No production invoices were created for verification.
