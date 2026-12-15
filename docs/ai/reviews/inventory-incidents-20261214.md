# Office inventory incidents, returns and equipment references

## Review and scope

Deep Review against f87986e. The inventory incident author performed a separate adversarial
self-review. The engineer who implemented packaging independently reviewed the incident
writer and exercised missing and historical stock records. See the [task](../tasks/inventory-incidents-20261214.md)
for ownership, approval boundaries and acceptance criteria. The combined release review
covers ERP Next, inventory and finance integration.

## Findings and resolution

| Risk | Resolution and evidence |
| --- | --- |
| A return could recreate a missing stock record, promote unassigned historical balances or silently correct an invalid reservation. | Require a verified or versioned stock record, attributable location balances, compatible units, sound reservations and the observed count. Tests reject missing, legacy and corrupt balances. A van-only product can return to the warehouse. |
| An older delivery might have been returned already or belong to a different serial. | Reference lookup retrieves the remaining quantity. Recheck current delivery and private cost identity, serial, cumulative quantity and active operator inside the transaction. Competing requests share the same delivery control record. |
| A second issue of an already-funded van item could double the amount to transfer. | Use the covered value for the operating statement and preserve zero incremental replenishment. A measured cut uses its historical roll cost. Unpriced entries require review. Returned cost is subtracted from the matched delivery before comparing cash and physical need. |
| A dropped response, blocked roll or corrupt valuation could cause a repeat. | Save a user-scoped request in the current tab, retry the exact payload and reject altered evidence. Translate known valuation conflicts into operator-visible rejections. A Chromium test interrupts the response and reloads the page before checking the original request. |
| Reconciliation could hide the return reference or expose costs. | Display the movement ID on success and in history. The original delivery lookup shows the latest return ID. Older returns are linked to their predecessor. Private cost evidence stays in the commercial workspace. |

## Verification

- The three focused Functions suites for inventory, sales and replenishment passed together.
  Coverage includes authorization, stale counts, stock reservations, duplicate operations,
  wrong serials, unknown cost, damaged stock, non-billable cuts, partial customer returns,
  and exact-cent recovery on three returns.
- The isolated Firestore test committed an 8 m sale, then raced two requests for 2 m of
  waste. One request succeeded and left 40 m on the original 50 m roll. Replaying an
  inspected 1.5 m return created one loose warehouse balance. The private cost events
  were Afl 40, Afl 10 and minus Afl 7.50. No customer, invoice or payment was changed.
- ERP Next TypeScript and Chromium checks passed. The test at
  [inventory-incidents-browser.cjs](../../../apps/erp-next/scripts/inventory-incidents-browser.cjs)
  uses the browser environment of the commercial document harness. Both 1440 px and
  390 px widths covered recovery after reload, serial registration, documented warranty
  expiry, return, movement ID and historical reference lookup. All test data was synthetic.

## Decision and limits

Pass for the gated draft with the following operational limits. A serial is optional
documentary evidence by product on supplier receipt or customer delivery. The physical
transfer workflow tracks quantities and roll labels. It does not track individual
equipment serials in transit. Expiry comes from operator documentation. A returned
cut becomes loose material. Only inspected resale-ready items return to warehouse
stock. Any customer credit and any refund require separate Finance actions. Preserve
the audit and all private evidence when recovering. Keep production disabled until
the wider commercial release, including approval and opening reconciliation.
