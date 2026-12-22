# Review of commercial document actions

## Independent review

Reviewed the ERP Next changes against 53ca320, the native document and payment writers, existing approval flow, CRM, operator communication permissions, Firestore rules, media upload and wacli gateway. The reviewer did not implement the feature. No change to access boundaries, persisted document schema, invoice numbering, accounting policy or provider.

## Findings and resolutions

- A conversation owned by another operator must be protected. Read the owner before upload and again before enqueueing. Reject a conflicting assignment. Cover both stages without claiming another operator's conversation.
- An editor shortcut could reopen after cancelling a later edit. Clear it on edit and each new document read. A matching document and version can open only a confirmation step. A browser regression covers cancellation.
- Customer copies now share a field allowlist and the payment, credit and refund reconciliation used for printing. Recheck the issued document before sharing. Draft copies cannot enter the send path. Revisions, approval, invoice creation and payment application still use existing server commands and recovery.
- The operator sees a queued acknowledgement. After a lost response, verify the specific queue receipt or retry with the same key in the open dialog. A new dialog is a new send intent. Check Communication Center before reopening after an uncertain result.

## Verification

The reviewer found no further blocking issues after the corrections. Browser checks covered Save and resume, print, PDF download, isolated attachment upload, duplicate clicks, roles, account mapping failures, amount parity, conversion and recovery. The two-line scenario totals Afl 1,043.75. Attachment bytes matched the downloaded customer copy. Additional local tests covered operator changes, queue acknowledgement loss, concurrent attempts, payment reconciliation, numbering, gateway behavior and multipage draft marking. No live messages or financial operations were used. Delivery to a recipient still depends on the configured WhatsApp transport. The built-in PDF fonts represent unsupported characters with visible Unicode codes.
