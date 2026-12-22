# Independent review of Save, print and WhatsApp

## Scope and decision

Independent reviewer `writerreview` inspected the commercial UI and writer diff against f132c4d. Separate contributors implemented the editor and server, WhatsApp and Chromium coverage. The reviewer checked the pricing and replay logic, permissions, private allocation history, stock and financial locks, prior customers' documents, Firestore permissions and gateway acknowledgements. No critical issue remained. The existing role and delivery boundaries remain in place.

## Findings

- A stale reservation could act on a replacement line if the revision reused positional IDs. Version-specific IDs reject old commands and pending Finance forms. Existing stock records block editing.
- An edit while the PDF uploads could make it stale. The sender now rechecks both the issued copy and destination after upload before creating the queue request. A regression test changes the document during upload and verifies zero queue writes.
- Keep explicit date overrides when changing automatic payment terms. The mobile and desktop cases cover both paths.

## Evidence and limits

The independent pass ran 128 commercial server checks and nine WhatsApp checks. The reviewer exercised the three-line Afl 1,094.25 case, identical retries, an edit to Afl 1,319.25 with the same number and preserved percentages, and the payment lock. The integrated verification included the ERP build, TypeScript, Firebase validation, Chromium with isolated records and 21 focused price, copy and WhatsApp tests including the upload race. The GitHub workflow runs the isolated Firestore emulator test. No customer was contacted and no real financial event was used for testing. Gateway acknowledgement does not prove delivery to a handset. Publish the reviewed server before the web client after approval.
