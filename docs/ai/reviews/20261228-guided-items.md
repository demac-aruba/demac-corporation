# Guided commercial items review

## Scope and decision

Independent review by the read-only review agent of the ERP Next commercial editor, matching, history, customer outputs, commercial writer and tests on feature/commercial-guided-items against 896ec8b. Implementation by the main, catalog and commercial writer agents. The owner explicitly requested integration into live estimates and invoices on December 28. No permission, schedule, payment, inventory or dashboard changes. Rules COMM-NATIVE-001, COMM-CHART-001, OPS-CATALOG-001 and COMM-CASH-002 apply.

## Findings resolved

- Preserved manually chosen models, discounts and notes when setting an initial capacity. Replacing generated access text now retains custom notes.
- Excluded conflicting removal floors and mixed support types. Prevented a combined accessory from being added twice in one guided group. Kept a shared service SKU usable for multiple capacities.
- Resolved the type-check issue and verified the original reproduction cases independently. No open blocking findings.

## Verification and follow-up

- Passed 74 focused ERP Next tests, browser flows on desktop and mobile, including document editing, draft recovery, price changes, PDF, authorization, number lookup, payment and inventory regressions. Passed 303 Firebase checks and 18 commerce emulator tests. The isolated release set contains 121 passing tests.
- Confirmed stale quotes, conflicting revisions, old clients, duplicate requests, group consistency, conversion, role checks and failure handling. No real customer transaction or communication was used.
- Pass with follow-up. Release requires green build, CI and active source verification. The commercial team should verify catalog coverage and terminology during first live use. A missing rate is never invented. Reports show current decisions for loaded documents only. Restore the previous web deployment if needed and retain server support for existing guided documents.
