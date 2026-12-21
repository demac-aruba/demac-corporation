# Service allocations and catalog details

## Context and scope

The owner could not submit an allocation for a service without entering a reason in a supplier cost field. The existing financial writer accepts explicit zero replacement costs. Allow an administrator to submit service percentages with no cost entry, and display saved allocations next to the selected item. Limit changes to ERP Next web. No bulk edit of catalog records, new accounting policy, role change, schema, QuickBooks operation or historical invoice update.

## Governance

Keep the existing versioned catalog and financial command, retry controls and private Commercial Workspace read. OPS-CATALOG-001 governs pricing and versions. COMM-CASH-002, COMM-TAX-001 and COMM-REPLACE-001 govern per-item weights, the Aruba sales-tax schedule and replenishment. Preserve PRICE-* company tariffs. No new source of truth and no Legacy change.

## Acceptance criteria

- A service at Afl 195 with 25% profit and 10% marketing at the current 7% sales tax leaves Afl 113.10 for operations. No supplier note or replacement input required. Store the actual rule as audit context.
- Never silently clear existing costs. Keep product cost confirmations and source notes. Preserve the difference between a target and the available balance.
- Only authorized financial readers see the selected item's saved breakdown. A missing rule, a failed read or an unpriced item never becomes a fabricated financial amount. A late response must not replace the current selection.
- Show per-unit catalog estimates before discounts. No changes to posting, global taxes, collections or inventory.

## Plan, risk and verification

Use the existing catalog preview and isolated authenticated requests. Test service creation and revision, product allocation, delayed requests, role boundaries, retries, mobile width, matrix tariffs and category changes. Run type checking, the production build, commercial browser tests and the relevant service and cash allocation suites. Roll back the web deployment if required. Retain any real versions saved by operators.
