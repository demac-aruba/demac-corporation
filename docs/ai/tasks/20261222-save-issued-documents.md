# Save and share numbered commercial documents

## Request and scope

The owner clicked Save on a standalone invoice and received a tab draft. Print put DRAFT on the copy. Share stopped at a quote without obvious feedback. Save must persist a numbered document, later edits must keep its number, and customer outputs must use a verified issued version. Apply consistent editor behavior to estimates. Keep old tab drafts recoverable. No live messages, financial test data, QuickBooks, migrations or deployment during development.

## Authorities and risks

Deep Review applies to issuance, revision and outbound messages. COMM-NATIVE-001 and COMM-CHART-001 keep the gated commercial workspace responsible for numbering, account checks, exact replay and revision history. COMM-CASH-001/002, COMM-TAX-001 and COMM-REPLACE-001 require protection of payments, costs and tax. Preserve original identity and historical evidence. Limit invoice revisions to standalone invoices without financial or stock activity. Recheck version, role, discount rights and sales quote in the transaction. Keep historical allocation data private. No new system of record or change to Legacy, access rules or providers.

## Acceptance and verification

- Save a valid invoice or estimate directly. Re-read it by ID. Edit an eligible document and save under the same number. Require confirmation if the server's prices differ. Keep explicit customer approval for conversion.
- Print and WhatsApp must disclose that they save first. Show progress, errors and the assigned number. Use only the persisted copy for printing, download and sharing. An operator confirms a specific recipient before the PDF enters the existing queue. Distinguish queued, sent and uncertain outcomes.
- Exercise duplicate attempts, lost results, stale versions, roles, activity races, invalid pricing, historical evidence, browser interactions and mobile layouts with isolated data. Run the Firebase validation, ERP typecheck and build. Record independent review separately.

## Recovery

Ship the backward compatible commercial writer before the web client. Roll back the UI first if necessary. Keep the prior versions, command receipts and allocation history. Recover uncertain results with the original key. Never recreate a sale or requeue a message as a deployment step.
