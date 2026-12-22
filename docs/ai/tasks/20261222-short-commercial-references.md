# Official letterhead and shorter commercial references

## Context and scope

The owner supplied the official D.E.M.A.C wordmark and asked for an easier bank transfer reference. Replace the recreated header on invoice and estimate copies. Allow staff to find printed numbers in the registers and Payments. Issue independent, sequential short IDs in the existing commercial transaction. Leave prior records and external books intact. No live testing, external send, production configuration change, migration or deployment.

## Governance

Deep Review covers financial identity, concurrency, replay and recovery. Under COMM-NATIVE-001 and COMM-CASH-001, the authenticated commercial workspace retains exclusive authority over document IDs and payment links. Preserve sale permissions, tenant boundaries, revisions and audit. The client uses persisted values. The supplied logo is a packaged asset with only the transparent margins removed on the white page. Customer copies exclude internal account and cost data. Legacy and the isolated exercise environment gain no authority.

## Acceptance criteria

- Confirm both customer copies use the same official artwork on PDF and print. Keep the reference, registration, current office and delivery terms legible. An estimate must never request an invoice transfer.
- Start new invoices at INV-2027. Continue estimates from the configured random start or the next existing suffix. Preserve earlier IDs exactly on lookup, replay, edits, payment and reprint.
- Confirm sequential assignment across concurrent saves, year changes, appointment invoicing and conversion. Reject corrupted history, conflicts and exhaustion without consuming a number or changing a document.

## Plan, recovery and verification

Use the [existing writer and transition plan](../adrs/demac-native-commerce-20261207.md#short-commercial-references--22-december-2026). Do not reset configuration. An old writer cannot resume issuance after a short number has been issued. Preserve all transaction evidence during recovery. Test historical and new IDs with separate server, browser and customer-copy cases. Compare the embedded image with the source and inspect the generated PDFs. See the [review evidence](../reviews/20261222-short-commercial-references.md).
