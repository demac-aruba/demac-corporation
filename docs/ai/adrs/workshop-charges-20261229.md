# Workshop charges in the canonical service catalog

Proposed 29 December 2026 by Operations and Engineering. Applies to OPS-CATALOG-WORKSHOP-001 and [workshop billing](../tasks/workshop-charges-20261229.md).

## Decision

Use the existing service ID, sale price and income account. On creation the office can set `serviceDefinition.workshopOnly` to true. Both duration fields then contain zero visit minutes and `featured` is false. The marker never measures actual workshop labor. The mode stays fixed for the life of the record. Ordinary service durations keep their current bounds.

The commercial catalog reserves active codes even for services that have no visit preset. Booking and Field exclude these items from visit work. Scheduling Work Types retain their own duration. A second inventory product would risk double counting a unit. A nominal visit duration could allocate time to a van. No new collection, invoice writer, data migration or stock movement is involved.

## Compatibility and release

ERP Next owns this creation option. Older editors cannot change its meaning by omitting the flag on a full edit. Use ERP Next for maintenance. Preserve current role checks, pricing authorization and version checks. The additional reference checks operate on the loaded catalog.

Verify both Office and Field deployments before creating any workshop entries. Old servers reject zero-minute writes. If either deployment fails, defer creation and correct the release. Once entries exist, keep the server guards in place during any web rollback. Recover forward, retaining existing IDs, code claims, historical sales and appointment records.
