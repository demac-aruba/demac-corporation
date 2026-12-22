# Review of short commercial references and customer copies

## Scope and review mode

Independent reviewer `seriesreview` examined the numbering, lookup and transaction changes against `3a0c221`. The commercial server and register builders were `shortseries` and `shortui`. The coordinating maintainer implemented and checked the letterhead, print and PDF changes. The review covers COMM-NATIVE-001 and COMM-CASH-001, the existing authenticated writer, customer document register, linked sales, payments, printing and WhatsApp attachment creation. Authorization, accounting dates and the delivery provider are unchanged.

## Findings and corrections

| Risk | Evidence | Resolution |
| --- | --- | --- |
| High | Losing both active counters while an older annual record survived allowed an estimate to go backwards from EST-485447 to EST-485446. | The initial transaction checks for an existing short number before relying on legacy history. The reviewer reproduced the problem and confirmed rejection with zero writes after the fix for both types. |
| High | An earlier writer could erase the new position on rollback. | A transitioned counter uses shortYear. The previous writer rejects issuance for that prefix while still returning existing receipts. Preserve both original configured seeds. |
| Medium | Historical payment references could be lost by shortening only the displayed number. | Persist new IDs atomically, keep historical IDs intact and exercise both in exact-number search. |
| Medium | A cold print window could print before the official image loads. | Wait for the embedded image. Check its decoded dimensions in Chromium and compare the image extracted from each PDF with the artwork on white. |

## Evidence

- The independent review used real previous and current modules with an isolated transactional store. It checked cross-year transitions, exact replays across versions, older writer rejection, four competing issues per prefix, malformed counter cases and reverse lookups. All 50 focused server tests and 10 PDF tests passed. These are subsets of the integrated checks below.
- Firebase validation passed 275 commercial and 23 sandbox tests. Coverage included role denials, concurrency, edits, lost responses, collisions, exhaustion, appointments, conversion, advances, payments, inventory and reporting. The ERP typecheck, production build and 27 PDF, pricing and WhatsApp tests passed.
- Chromium desktop and mobile flows exercised short and historical lookup, PDF downloads and names, embedded letterhead on printed invoices and estimates, approval and conversion links, transfer application, access and duplicate send protection. The build tool warned about the absent Legacy Expo base configuration during the browser test. The ERP checks succeeded.
- Each example opened as a one-page Letter PDF, with readable service names, Afl 975.00 total, the expected short number and the supplied logo. Poppler extracted one 1006 × 267 image per file. Both matched the visible source on white with zero differing pixels. Only the invoice requested a transfer.

## Decision and remaining checks

Pass for owner preview. No production changes, customer messages or test sales. The Firestore emulator was unavailable locally. The commercial pull request workflow must verify actual Firestore transactions before release. The release owner should check the existing configuration, counters and proposed output at cutover without issuing a test record. Each additional issue reads the prior short document. Both counters remain bounded at 999999. Plan any extension before exhaustion. Use the [forward recovery plan](../adrs/demac-native-commerce-20261207.md#short-commercial-references--22-december-2026). Merge and production deployment await owner approval.
