# Invoice capacity and discount entry

## Scope and authority

The owner requested removing redundant BTU entry and adding line discounts by percentage or florins. Apply to the shared ERP Next invoice and estimate editor. The owner authorized merge and production deployment of the web change. No change to appointment closeout, posted documents, catalog prices, access policy, server schema, QuickBooks or Legacy.

## Rules and design

Use Deep Review for discount handling. OPS-CATALOG-001 and the PRICE rules keep pricing authority in the catalog and company tariff service. Catalog booking codes can resolve BTU. Free text, SKU and a service definition alone cannot determine a tariff. Keep the commercial document writer, permissions, quote token, idempotency, version checks and allocation validation intact. COMM-CASH-002, COMM-TAX-001 and COMM-REPLACE-001 continue to govern financial processing.

## Acceptance

- A fixed Afl 125 service or a capacity-specific booking code needs no BTU prompt. Generic tariff and tiered services still require capacity. Preserve manually entered historical BTU when revising the same line.
- Afl 10 leaves Afl 115 on one unit. Choosing 10% leaves Afl 112.50 on one and Afl 225 on two. Round to cents once per full line. Apply a flat amount only once.
- Recalculate on input changes. Require a fresh review and send only confirmed cents to the existing writer. Reconcile company rates without issuing documents during review.
- Preserve earlier drafts and keep percentage drafts separate from previous clients. Reopening an issued estimate for revision uses its recorded monetary discount.

## Verification and recovery

Exercise pricing parity, line rounding, mixed modes, role boundaries, tab drafts, preview, issue and revision against isolated in-memory records. Check the production build, commercial export and hosted web version. Roll back to the preceding ERP web deployment if needed. Leave all real documents intact. No data migration or new architecture decision is required.
