# Commercial document actions

## Scope

In the ERP Next invoice and estimate editor, rename the tab draft action to Save. Offer printing and PDF downloads, WhatsApp document sharing and an estimate conversion shortcut. Keep the controls usable on a phone. Provide the same output actions on persisted documents.

## Authority and design

Use Deep Review for financial transitions and external communications. Keep the existing commercial writer, including catalog authority, quote token, account assignment, client approval, optimistic versions, payment reconciliation, request recovery, numbering and inventory boundaries. No change to pricing, cash distribution, stock, historical data, QuickBooks, or access rules. Save keeps the existing per-user, per-type tab draft.

Use the existing CRM customer, authenticated attachment service, communication settings, Firestore queue and wacli sender. The operator confirms one PDF to one number. The UI does not own delivery status. There is no new outbound service, public document endpoint or second source of truth.

## Acceptance and verification

- A complete unissued draft prints and downloads with a draft marking, even when income account setup blocks issuance. The issued copy uses a fresh read and reconciled payment history. Keep account classifications, allocation costs, stock and internal notes private.
- Pressing Share on WhatsApp in the editor requests review. Issuance remains explicit. Show the customer, number, document and total before an authorized operator sends a PDF. Revalidate on confirmation. Block conflicting identities, permissions, ownership and provider changes. Reuse the same create-only request on retry.
- Convert to Invoice can start in the editor or estimate detail. Preserve recorded approval, deposits and final confirmation. An invoiced estimate links to the existing invoice.
- Exercise type checking, customer PDF generation, queue failures, Chromium desktop/mobile interactions with isolated records, existing commercial writer tests and the production build. Never contact a real customer in verification.

## Rollback

Restore the preceding web build if needed. Do not reissue documents or repeat queue requests. No data migration, backend deployment, application configuration or security-rule change is needed.
