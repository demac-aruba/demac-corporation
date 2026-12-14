# Opening balance comparison

## Context and scope

Christian asked to continue administration, accounting and product inventory. Deep Review.
Before a cutover, Finance needs a dry run against the current receivables and stock.
The ERP Next report compares a local CSV with the commercial and inventory authorities
at a consistent read time. This does not create opening records, import accounting
history, change the technician application or enable production.

## Authority, acceptance and recovery

- COMM-NATIVE-001, COMM-REPORT-001 and COMM-CASH-001 apply. Check invoice identity,
  appointment ownership and the recorded receipt total, including converted advances,
  credits and refunds. Separate customer credits from outstanding receivables.
- COMM-SUPPLY-001 and OPS-CATALOG-001 apply. Compare physical stock by item kind, ID,
  location and catalog unit. Include reserved quantities once, without adding rolls.
  Flag legacy unassigned quantities and transfers in transit for physical reconciliation.
- Finance report access on every page. Keep CSV data in the browser only. Flag duplicate
  identities, wrong customers or units and missing balances on either side. Use exact
  cents or thousandths and export the evidence without mixing units or exposing costs.
- If a page fails or the snapshot expires, discard the candidate and read again. No
  command, balance adjustment, provider write, migration or rollback is involved.
- Verify negative cases, fixed-snapshot pagination in the emulator, CSV cases and UI
  typing. The integration review records the shared Firebase and ERP build gates.
