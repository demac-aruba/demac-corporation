# DEMAC estimates, invoices, inventory and expenses

## Owner request

On 2026-12-07 Christian requested that office staff operate sales and inventory in DEMAC ERP. The accountant receives a categorized report for manual posting in QuickBooks. The four operational modules are estimates, invoices, inventory and expenses, including purchases for stock, consumables, fleet fuel and overhead. DEMAC can maintain its own nested chart of accounts.

## Acceptance

- Issue a versioned estimate for a canonical customer and catalog items. When approved, convert it once to an invoice with the accepted prices and classifications. Allow direct invoices and invoicing from the confirmed work on a booking.
- Distinguish physical products from services and labor. A receipt, an invoice, a stock reservation and physical delivery are separate events.
- Classify each line by a customizable account. Preserve the account name, code and ancestry on existing documents after changes to the chart. Keep residential splits, commercial cassettes, floor ceilings, air handlers, packages, VRF and service/labor categories independently reportable.
- Record an expense using a supplier reference and a date in Aruba. Separate spending on inventory from operating expense and support corrected, traceable records.
- Provide a period report for manual accounting. Show invoiced sales, products and services, purchases for stock, operating expenses and money received separately. CSV exports must use a single coherent snapshot, including every page, and resist spreadsheet formula interpretation.
- Exercise duplicate submission, stale edits, role changes, exposure of documents from the wrong customer, same-appointment conversion, repeat physical movements and ambiguous outcomes.
- Keep the rollout confined to an opt-in candidate until the company is ready to issue new official document numbers. Existing production accounting and historic documents continue through their present paths before the cutover.

## Dependencies and verification

The [decision](../adrs/demac-native-commerce-20261207.md) describes the cutover and data sources. The [review](../reviews/demac-native-commerce-20261207.md) records test results and outstanding verification. No migration, stock opening balance or external posting is part of the candidate.

## Accrual and cash by period

For the same issued Afl 10,000 invoice, office records Afl 5,000 on 5 December and Afl 5,000 on 16 December. Administration preparing the first close on 7 December sees the full sale, the first Afl 5,000 of receipts and Afl 5,000 outstanding. The December 14–19 close shows zero new sales for this invoice, only the second receipt and zero outstanding. Show the original plan, previous allocations, current allocations and remaining amount for every destination. Retain the original approved rates and replacement costs across all installments. The owner’s example assigns Afl 4,000 to equipment replacement, Afl 1,000 to materials and a sale price of Afl 5,000 to labor.

## Commercial catalog setup

A catalog administrator can save the selling price, unit replacement costs and individual allocations when creating or editing a billable product, material or service. Use the item's approved terms when the invoice is issued. Verify a mixed invoice whose equipment and material use different marketing, profit and operating targets, with a partial payment before and another after changing the current catalog policy.

The owner clarified that the 7% sales-tax reserve is company-wide. Verify two different air-conditioning models and two services on one invoice, each with its own marketing, profit and operating percentages. The purchase calculator, item registration, invoice issuance and partial collection must agree on the applicable tax. Prevent individual overrides through the UI and the backend. Preserve the tax already recorded on an issued invoice.

For the treasury close, show only Cash and Accrued as monetary columns. Keep invoice and receipt details available for internal reconciliation and outside the printout. Test 30 November through 5 December 2026, including collections on older invoices and current-period sales with no receipt. Equipment, materials and consumables each have their own replacement row.

## Supplier intake and weekly physical replenishment

Cover stock already on hand, purchases pending receipt, partial receiving, warehouse-to-van dispatch and delivery/consumption for whole equipment, measurable materials and internal supplies. Route Purchasing, the catalog and Inventory to the same item identity and warehouse balances. Provide Finance a dated, reconcilable decision for each replenishment account, including prior transfers and amounts still to be funded from operations. Keep historical issued customer lines frozen and supplier purchases distinct from payments.
