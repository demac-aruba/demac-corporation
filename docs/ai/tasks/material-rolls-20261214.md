# Task: whole rolls, measured usage and unit stock

## Context and scope

DEMAC buys cable by roll and charges customers for measured use. The owner asks to see
the actual remnant on each van while continuing to sell brackets one at a time.
Deep Review covers ERP Next catalog, purchases, inventory and commercial invoices plus
the corresponding Functions. No deployment, Legacy edits, migrations, new roles,
direct field-client writes or banking operations.

## Governance and plan

COMM-SUPPLY-001, COMM-NATIVE-001, COMM-REPLACE-001 and OPS-CATALOG-001.
Keep commercialProductStock authoritative. Explicit roll identifiers partition on-hand
metres. The existing audited movement, reservation, expense and fulfillment commands
coordinate every write. Verify the selected roll on the server, keep lot cost private and
calculate in integer thousandths of a metre. Preserve pre-existing loose stock and protect
old reservations. No guesses from product descriptions.

## Acceptance and recovery

- 50 m and 100 m for one SKU travel intact, each with its own location and identifier.
- Deliver 10 m at Afl 10 per metre and charge Afl 100. Leave 40 m and 100 m, including
  on retries. Price, private replacement cost and quantity remain independent.
- Reject excess usage of an individual roll, hidden consumption of tracked stock, fractional
  brackets, partial roll receipts or handoffs, stale selections and competing reservations.
- Check ERP types, browser paths, Functions, authorization/retry tests, Firestore workflow,
  build and independent adversarial review. Record results in the review.
- No backfill. On failure retry the same command or reconcile movement, linked invoice and
  stock balances. Keep writers gated until deployed together, including older clients.
