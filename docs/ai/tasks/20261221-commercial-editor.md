# Invoice and estimate entry

## Context and scope

The owner approved the new invoice editor and requested the same layout for estimates in the current ERP. Release ERP Next web only. Reduce the time to enter data without blocking on the register, full catalog or unrelated properties. Keep commercial data and workflows in the existing ERP. No QuickBooks import or synchronization, database change, new pricing authority or changes to printed documents.

## Ownership and constraints

Preserve the Firebase session and CRM permissions. Office Booking Authority owns new properties. Commercial Workspace owns quotes, receipts, document numbers and inventory effects. Preserve existing catalog and PRICE-* rules, customer and property attribution, booking charge versions, and OPS-SVC-* constraints. No new capabilities. No customer details in telemetry.

## Acceptance and verification

- Open directly through the daily work shortcuts. Accept text while directory reads are in flight. Keep permissions, recovery locks and the server quote mandatory for standalone issue.
- Share autocomplete, property controls, per-line search, quantities, discounts, totals, preview and review across both editors. Keep appointment charges fixed. Show Aruba issue dates and allow backdating.
- Default invoices to Due on delivery without inventing a calendar due date. Allow explicit alternatives. Keep Valid until and optional terms for estimates.
- Keep one explicit tab draft per operator and document type for standalone creation. Resume requires another review. Closing a tab can lose a draft. Saving a property is a separate CRM operation.
- Verify types, static export, price and commercial regressions, desktop and mobile Chromium, roles, navigation, appointment closeout, conversion, payment and stock handling. Use intercepted requests and local fixtures. Verify the production domain and asset versions after deployment without posting data.

## Rollback

Restore the previous ERP Next web deployment. No data migration or new server contract. Keep any real financial documents created by operators.
