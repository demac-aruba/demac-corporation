# Guided commercial line metadata

Accepted 2026-12-28 by commercial maintainers for the owner's guided line request. Applies to COMM-NATIVE-001, COMM-CHART-001 and OPS-CATALOG-001.

## Decision

Store internal choices on a group of ordinary commercial lines. Use one document-local group and one main line per equipment or installation selection. The main line records decisions and a child line represents each charge. Selecting Heavy Duty replaces standard brackets. Only standard brackets can record a declined upgrade. PVC, rubber and no new support mean the upgrade was inapplicable. A pending decision is different from a rejection. A copied equipment group needs fresh answers.

The catalog and the writer retain all commercial authority. Suggestions use active item labels, capacity, category, pricing rules and SKU clues. Ambiguous choices require verification. No price comes from an offer record. Missing items require catalog review. Estimates retain their decisions through conversion, so the aggregate counts units on estimates and direct invoices only. Edits update the current decision and preserve the previous revision.

## Consequences and alternatives

Flat SKU search remains available. A separate offer database would add synchronization and retry risk. Keeping the metadata with the document ties it to the same reviewed quote, transaction, permissions and revision. The history view uses loaded documents and is not a company-wide sales report. No backfill, new privileges, separate writes or customer-facing objection text. Old clients cannot silently remove guided answers on revision. A UI rollback should retain the compatible writer. Any superseding ADR must reference this one.
