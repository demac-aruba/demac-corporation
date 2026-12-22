# Native commercial documents and accountant handoff

**Status**: accepted product direction, gated implementation. **Owners**: DEMAC Operations, Finance and Accounting. **Date**: 2026-12-07.

Christian chose DEMAC ERP to author estimates, invoices, sales, expenses and inventory operations. The accountant can use the ERP export to post in QuickBooks. The integration is outside this transaction path. No new general ledger, bank synchronization, tax filing or rebuild of historical QuickBooks transactions is authorized.

## Authority and continuity

At the agreed cutover, new native commercial documents receive a separate DEMAC series. Existing QuickBooks documents retain their IDs, balances and numbers. Only the approved native writer may allocate the DEMAC sequence. Until activation the earlier accounting boundary continues to govern live operations. The deployment of new code alone does not transfer authority. A customer must be represented once in CRM, a catalog item once in Services & Products. Booking remains the source for work actually confirmed and payments from a visit. Stock remains owned by existing inventory balances and movement records.

The commercial workspace stores versioned documents, account definitions, classification defaults and expenditures. Accounts have a code, type, parent and lifecycle. The type distinguishes income, expenditure and inventory acquisition. The frozen hierarchy on a line supports historical reporting after an account is renamed, archived or reorganized. Quoting or invoicing never implies that an item was physically delivered. Services and labor carry no quantity on hand.

The accountant report takes invoice lines from the issued native documents, classifies purchase and expense lines by their stored account, and reads receipts from canonical payments using the actual Aruba business date. An estimate is excluded from sales even if approved. A receipt is a separate amount, even when its invoice falls in a different period. Historical receivables and opening balances need a reconciled cutover if introduced in future.

## Rollout

The feature uses the frontend switch `NEXT_PUBLIC_DEMAC_COMMERCIAL_ENABLED`, the independent backend switch `DEMAC_COMMERCIAL_ENABLED` and an explicit `DEMAC_COMMERCIAL_START_DATE` for new numbering. These are off or absent by default. Before enabling with real data, confirm the cutover and document series with the owner and accountant, validate the customer PDF and first manual export, and agree how credits and post-issuance corrections will be handled. Review a sample purchase, physical stock receipt, sale, delivery and receipt together to prevent duplicate expense recognition. Do not transmit past documents or money to a provider as part of activation.

If authority must be suspended, turn off the writer, keep all IDs, numbers, movements and receipts, and reconcile before resuming. Never reset the sequence, delete issued documents or repeat physical deliveries during recovery.

## Period cash distribution

Native receipts and appointment receipts linked to an issued native invoice supply cash at their effective Aruba dates. A separately authorized report compares issuance in the selected period with attributable receipts. It also lists unapplied receipts and identifies historical corrections for reconciliation. Allocation at the start and end of the period comes from the same invoice policy. Subtracting those cumulative allocations produces the new assignment, with sums preserved to the cent.

Finance approves marketing, profit reserve, operating targets and unit replacement costs by catalog item or appointment service. Issuance freezes price bases and available policies in the same transaction as the invoice, in private commercial records. When a commercial cost or allocation was unknown, Finance can complete the missing figures once, with source evidence and a reason. The customer document and office lookup contain sales information only. Approval of a changed catalog policy affects subsequent eligible invoices. Report generation is read-only: amounts in each destination describe assigned receipts. Bank balances and transfers already executed must be reconciled against banking records.

## Item-specific policies and operating targets

Catalog identity and its optional private policy can be saved in one transaction. This operation requires both catalog and finance writer permissions and the commercial switch. Each approved line's replacement cost is an amount per unit. Tax, marketing, profit reserve and any operating target are percentages of that line's actual sale price. At a known replacement cost and a positive remaining percentage, the reference price divides the cost by that remaining fraction. The actual selling price is retained for invoicing. Quote-based, tiered and uncosted services retain their established pricing behavior.

One effective-dated company schedule supplies the sales-tax rate, initially 7%, to purchase planning, catalog pricing and invoice issuance. Changes to that schedule require an approved business rate and effective date. The percentages for marketing, profit and operations belong to the individual SKU or service. A later receipt uses the terms in force at invoice issuance even if the company rate or an item's commercial targets have since changed.

The operating target is compared against the operating cash actually left after replacement, tax, marketing and profit allocations. This comparison explains the operating bucket without adding a second transfer. A historical policy that omits an operating target continues to use its original residual calculation. Invoice-specific rates and costs are shown only in the authorized distribution report, using the immutable lines from issuance.

## Supplier bills, physical custody and replacement funds

DEMAC records a supplier reference once. A bill can contain existing models, new sellable products or materials, and internal consumables. It records the supplier amount in its original currency and the acquisition value in AWG separately from landed planning costs. Finance-approved marketing, profit and operations terms belong to the sellable SKU, and the shared company tax schedule applies at issuance. Internal supplies require an inventory unit and a replacement cost. The supplier document records a pending quantity, including any remainder after partial delivery. A physical receipt into WH-MAIN makes the quantity available. A count records existing opening stock without manufacturing a supplier transaction.

Stock belongs to a location. Confirmed shipment, transit, arrival, consumption, customer delivery and return are distinct events. A warehouse dispatch values the replenishment need immediately. Transfer between vans preserves that basis. A customer delivery from a funded van links the sale to the covered units. A return to the warehouse reduces the requirement at its documented dispatch value. Equipment quantities are whole units; measurable stock supports thousandths of its registered purchasing and selling unit.

The Monday decision uses a physical replenishment reconciliation alongside Cash and Accrued. Physical use can precede a customer payment. Reconcile the line's frozen cash share and the documented delivery before aggregating each destination. Missing evidence needs review. Each already-executed bank transfer has a destination, reference, bank date and period covered. These confirmations feed the remaining amount, with a separate figure for funding needed ahead of collections. No account is debited by this workflow.

## Draft amendment · 2026-12-14 · advances, discounts and internal dispatch

Scope and authority are set out in [the task record](../tasks/native-receipts-discounts-20261214.md).
An advance stays in canonical payments under its estimate ID. Conversion links the two documents
and carries the verified total forward. Composite reads merge two existing single-field streams by
document ID at one transaction snapshot. Copying receipts would inflate cash and editing historical
receipt dates would shift prior closes. Reference collisions are checked within a sale, including
after conversion. The reconciliation cost grows with that sale's receipt count.

Discounts are entered as whole-line amounts in cents. Policies on a discounted estimate are retained
privately on approval to survive price changes during deposits. The invoice retains tax at issuance.
Version 3 applies fixed replacement and net tax before weighting the three discretionary buckets.
Cumulative allocations protect cent totals over repeated receipts, using a stable ordering for ties.
Version 1 and 2 retain their original calculation. A change in applicable tax that makes an agreed
sale infeasible requires Finance review. The standard customer document shows discounts and paid
balances only. Cash reports keep previous-period advances outside current receipts.

Internal supply dispatch comes from the physical inventory evidence. The weekly view breaks down
only internal supplies and does not add another liability. Legacy invoice evidence remains readable.
Deploy both gated consumers together only after operational approval. If interrupted, suspend new
commands, reconcile against command receipts and number claims, then forward-repair the reader
before reactivation. Older writers must not serve records with the new payment links.

## Draft amendment · 2026-12-14 · cable by the roll and by the metre

See the [scope](../tasks/material-rolls-20261214.md) and [review](../reviews/material-rolls-20261214.md).
The SKU identifies the cable. Purchase length describes its packaging, so the same cable can
be stocked in rolls of 50 and 100 metres without making those lengths separate products.
Use integer thousandths for quantity checks. Tracked remainders are a subset of location
balances. Existing untracked metres remain loose. The transfer retains identity and capacity
while in transit. Each roll supports a single active reservation. An exhausted roll leaves
the active set but remains in movement history. Cap active and in-transit rolls at 1,000 per SKU
to bound document size and transactional scans. Concurrency remains per stock document.

A supplier receipt writes the exact landed cost per roll under a private batch key derived
from its movement. Opening counts use documented replacement cost at first consumption when
available. Missing evidence requires review. The difference between rounded cumulative costs
ensures the last cut recovers the exact cost of that roll. Physical replacement starts at
consumption for identified rolls, overriding the default dispatch rule above. Invoice prices
and frozen allocations remain independent of physical costs. Reconcile differences in Finance.

Release matched inventory and sales writers together. Preserve movement, transfer and invoice
identifiers on retry. If interrupted, pause new writes, compare the location balances, roll
history, reservations and private evidence, and repair forward. Never restore an older writer
over active rolls. No automatic conversion of previously recorded loose quantities.

## Draft amendment · 2026-12-14 · corrections, cost and closing controls

The [office task](../tasks/commercial-completion-20261214.md) extends the same gated
transactions. Approval for production and the opening date is still outstanding.

- Packaging can differ on multiple lines of one bill for one explicitly linked item.
  The supplier line identifies the physical receipt. Individual roll IDs identify
  movement lines when the dispatch contains multiple rolls of one SKU. Boxes become
  loose units. The latest documented purchase ratio underlies replacement for those
  units, with deterministic cumulative rounding. This does not establish FIFO. The
  approved catalog reference determines pricing and estimated cash reserves.
- Nonbillable consumption, loss, damage, inspection and optional serial evidence use
  Inventory Authority. Separate physical and financial evidence lets a refund follow
  a return without posting the quantity a second time. Serial tracking covers receipt
  and delivery records, with location balances still authoritative for transfers.
- Credit notes preserve the original invoice and accounts. Refunds require evidence of
  money already returned. The writer checks the invoice version, receipt history and
  numbered adjustment copies, and rejects a reused refund reference. A partial price
  correction retains the original unit costs. A linked verified return reduces the
  cost basis by the share of units returned. A fully credited line releases its sales
  allocation. Its actual physical need changes only with a stock movement.
- Net cash, net accrued sales and the credit owed to a customer use independent dates.
  A credit against a paid invoice can reduce allocated reserves before the refund.
  A subsequent refund closes that liability. It cannot reduce the sale twice.
  Each period compares cumulative balances on both sides of the selected interval.
- The accountant worksheet recognizes invoiced sales and stock costs using the dates
  of their respective events. Its result includes only recorded expenses and taxes.
  It flags missing valuation and unresolved delivery evidence. No new journal or
  official ledger is created. The reporting method and treatment of work spanning
  multiple periods require accountant review.
- The coverage worksheet reads replenishment as of the cash report snapshot. It
  includes previously received advances upon assignment, subtracts recorded stock
  transfers once, and asks for confirmed available funds and existing tax, marketing
  and profit transfers. Results are a simulation. No bank instruction is generated.
  The bank CSV and opening comparisons remain in the browser. Their exports are
  working papers. They do not persist approvals, import history or change balances.

Before activation, verify employee access, invoice and correction series, opening
counts and receivables, real statement format and an independently balanced sample
with Finance. Deploy compatible readers and writers as one coordinated release.
Suspend the affected commands on discrepancy. Preserve evidence, compare by immutable
identities, replay uncertain requests only with their original keys and repair forward.
An older writer cannot safely continue across new adjustments and multi-roll transfers.

## Approved live opening · 18 December 2026

The owner authorized immediate operation in Aruba, including issuing documents, receiving payments and recording stock movements. Production uses DEMAC-INV-YYYY-693594 and DEMAC-EST-YYYY-485446 as independent first numbers for empty series. Each confirmed issue increments only its own suffix. The year describes the document date. A transaction updates both the continuous counter and the annual record, rejecting inconsistencies, lost cursors, changed configuration, exhausted sequences and occupied numbers. Failed requests and successful replays consume no additional number. There is no January reset.

Invoice holds and their request identities live under the private commercial workspace. Only the authenticated commercial stock transaction can open these holds using manual release when the optional agent policy is absent. Explicit disabled or incompatible policy still prevents a new hold. Older agents see only their own reservation collection. All stock balances, physical movements and valuations remain canonical. Before activating customer-agent reservations separately, align deployed agent writers with roll tracking.

The live menu uses English names. Historical records, external account numbers and user-entered labels remain unchanged. Administrator exercises are isolated and never promoted. Opening stock, prior receivables, bank files and allocation inputs must reflect verified business evidence. Finance retains responsibility for reconciliation before relying on period balances. Suspend new commands on divergence and preserve counters, audit events, stock and receipts for forward recovery.

## Proposed amendment · 19 December 2026

An operator previously chose the revenue account at sale time. Use the existing item mapping within the commercial transaction and a separate key space for the three unlinked Booking presets. Require explicit Finance classification. Inferring an account from terms such as “split” would conflate equipment and maintenance. Keep historical snapshots and existing series intact.

The canonical receipts remain the cash evidence. A grouped payment uses a single command result to link numbered applications. It creates one bank candidate. Refuse partial reversal and block changes when any application has an external allocation or reconciliation marker. An advance returned before conversion has a separate numbered outgoing receipt linked to its original deposit and estimate. Validate both sides before reporting. Payment review records the action and reason. These commands do not instruct a bank.

Calculate customer balances on demand rather than maintain a second mutable balance. Limit automatic review to 250 invoices and 2,500 receipt rows per customer, subject to the existing per-document limits. Flag an incomplete history. Match appointment costs only with verified customer, property, charge, work order, movement and valuation evidence. Limit automatic matching to 12 work orders and 120 movements per appointment. Flag larger or ambiguous cases and preserve the original expense period.

### Release and recovery

1. Review the proposed price permission change with the owner. Verify the catalog and pricing roles in a controlled environment. Stage the mapping reader and editor before enforcing required mappings. Use **Services & Products → Check income accounts** on a refreshed catalog. Confirm every active item and all three appointment presets with Finance.
2. Coordinate the new commercial and Booking writers, reports, approved rules and ERP client. Verify a known customer, document, payment and inventory reconciliation with Finance. Do not issue customer documents merely to test the release.
3. If coverage or balances disagree, suspend affected writes. Keep number claims, command results, receipts, revisions, assignments and physical evidence. Recover by exact replay or audited forward correction. Older readers cannot represent split collections or deposit returns reliably, so do not revert to older writers after those records exist.

See the [task](../tasks/finance-inventory-20261219.md) and [review](../reviews/finance-inventory-20261219.md).

## Short commercial references · 22 December 2026

Proposed for owner review before release. Customers need a concise bank reference that staff can enter directly. Assign the short number as the document ID and displayed number in the existing transaction. A display alias would require staff to translate references and could make historical payments ambiguous.

Start the new invoice sequence at INV-2027. The value 2027 is the first number, independent of the business date. Retain the original random estimate start of 485446 and continue above prior estimate activity. Increment each sequence by one on successful issuance, including conversion and appointment invoicing. Preserve every existing identifier, relationship, prior reference and replay result. Leave PAY, credit and refund sequences intact.

Keep both original six-digit configuration values and the opening date. On first short issuance for each prefix, check the prior series and annual counter, then atomically write the new ID, the previous counter increment and the short position. The continuous counter records `shortYear` in place of `year` and the new `shortLast`. The relevant annual counter mirrors both numeric positions. Check the prior short document on subsequent claims. Reject occupied IDs, missing or inconsistent evidence, and exhaustion at 999999. A missing continuous counter cannot be rebuilt from stale annual history when short documents exist.

After approval, coordinate the commercial writer and ERP client. No production data rewrite is needed. After a short number is issued, earlier writers reject further issuance for that prefix. If a problem occurs, pause the affected writer, retain all counters, documents, payments, audit and replay evidence, then restore a compatible version or correct forward. Never reseed or renumber. Retry uncertain submissions with the original request ID.

See the [task](../tasks/20261222-short-commercial-references.md) and [review](../reviews/20261222-short-commercial-references.md).
