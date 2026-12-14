# Supplier presentations and dispatches of several rolls

## Request and boundaries

Complete the purchasing and office inventory workflow for one SKU bought or moved in
multiple presentations. This is the mixed packaging portion of the
[commercial task](commercial-completion-20261214.md), under Deep Review. The prior
implementation at f87986e rejected two different roll lengths on one bill or transfer.
ERP Next and the existing commercial and inventory writers are the affected surfaces.
No new source of stock, technician application, data conversion, roles or production changes.

## Authority and acceptance

COMM-SUPPLY-001, OPS-CATALOG-001, INV-REPLACE-001 and COMM-REPLACE-001 apply. The
administrator chooses a base presentation for the catalog and can switch it before saving.
Additional lines retain their own quantities, purchase prices and import overrides. The
server requires a one-based link to the earlier base line, the same catalog identity,
account and policy version, and a distinct presentation. Consolidate repeated sizes.
One purchase updates a SKU and its private allocation rule once. The supplier bill and
costs remain separate from the public stock projection.

A roll contains 1 to 100,000 whole metres. A box or pack contains 2 to 100,000 whole
pieces. A receipt posts a positive whole number of the packages on that line, up to
its own remaining quantity. Base-unit purchases keep the existing quantity rules.
Exact supplier and landed totals remain recorded even when the unit cost rounds.
A roll carries its private physical batch cost. Pieces enter the ordinary unit balance.
For pieces the latest confirmed receipt sets the physical replacement rate. Preserve
its exact cost per pack and pack size. Each physical hub issue uses the difference
of cumulative costs at the active rate. A private rounding position per SKU, package
size and pack cost survives partial receipts and reactivation of the same rate.
The immutable event records that position and receipt. The counter never holds
a second stock balance. Van movements continue at their historical funded value.
The catalog uses a rounded unit price independently from that physical cost.
The form flags rounding and any difference from the selected base. There is no
per-box trace or FIFO valuation for loose pieces.

A transfer can include multiple complete roll remnants plus loose metres. The new
client explicitly requests individual roll-line IDs. Every roll needs its own line
through pickup and receipt. Preserve the single-roll contract of earlier clients.
Read and update each stock record once in the transaction, keep separate movements,
and reject duplicate, stale, short, conflicting and overdrawn selections. A failed
transfer must leave neither hidden reservations nor a second deduction.

## Verification and recovery

Check the administrator-only purchase gate, policy conflicts, partial receipts, mixed
units and individual transfer lines. Verify cancellation, retries, competing dispatches,
in-transit custody and physical costs. Exercise the purchase and transfer forms on
desktop and mobile. Include shared type, build and Firebase checks in the joint review.

Use matching writers and readers. Stop new commands on any disagreement and verify
the original supplier expense, line receipts, stock balances, movements, and in-transit
identities before resuming. Preserve the same request ID after transport failure.
Do not revert to a writer that cannot identify individual lines on pending transfers.
