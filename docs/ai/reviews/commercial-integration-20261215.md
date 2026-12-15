# Commercial ERP release review · 15 December 2026

## Scope

The owner authorized merge and deployment of PR 656. This release integrates
ae17bbc9 with bfbc6a54. The [commercial task](../tasks/commercial-completion-20261214.md)
and [commercial decision](../adrs/demac-native-commerce-20261207.md) still apply.
Deploy the office code with commercial activation pending. Leave the technician
application, external accounting, bank transfers and historical records untouched.

## Independent review

The implementation and integration were performed by the coordinating agent.
Separate agents reviewed commercial access and retry behavior, production
dependencies and the release triggers. See also the
[combined review](commercial-completion-20261214.md).

- COMM-TAX-001 and COMM-SUPPLY-001. Keep the new supplier, bank and import
  breakdown and discount scenarios in both the normal and promotional views.
  Show the rate used by the dated calculation. Preserve older draft behavior.
- INV-REPLACE-001. An early roll count could introduce identities before
  reservation writers understand tracked stock. Require the commercial flag for
  new roll counts in both inventory commands and in the UI. Check previously
  accepted requests before this restriction. Loose counts remain available.
  Physical movements can record supporting valuation evidence even when
  commercial billing is inactive.
- COMM-NATIVE-001. Keep appointment charges under the appointment authority.
  Preserve role checks, document versions, confirmation recovery and the
  existing server controls on posting. No access policy or schema migration.
- Use the repository's selective release process. A broad production push
  could activate unrelated jobs. Publish the reviewed ERP web build and
  targeted services only. Verify function health without sending customer
  messages or writing business data.

## Evidence and decision

The focused pricing, supplier and reporting suites passed 50 tests. Inventory
passed 45 tests, including disabled roll entry through both commands, ordinary
counts and replay across deactivation. Desktop and mobile Chromium exercised
both feature states, role boundaries, receipt recovery, credits and stock.
The build, service validation and branch checks are release gates. Record the
actual publication and final results in the PR after verification.

Proceed with the gated deployment only after the release checks succeed.
Before enabling commercial writes, validate opening records, the accounting
start date, numbering, access and the bank statement format. Synchronize
reservation writers, including customer-agent workers, before opening rolls.
If a check fails, keep activation off and use the recovery procedure in the
commercial decision.
