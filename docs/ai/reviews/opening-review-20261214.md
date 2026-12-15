# Opening comparison review

Solo Maintainer Adversarial Review by the opening comparison maintainer of the
[read-only opening task](../tasks/opening-review-20261214.md) against f87986e. The
commercial workspace integrates access, current receipt resolution and reporting.
No migration, transfer, posting, role assignment or technician workflow.

## Findings and verification

- A changing inventory could mix two cutoffs. Fixed-snapshot emulator pagination
  held a warehouse quantity at 10 after a concurrent write to 40. A deactivated
  auditor could not resume. Finance could resume. Office access failed.
- Invoice-only comparison could hide a different customer. The UI flags that
  mismatch even at equal amounts and refuses duplicate invoices. The emulator
  showed Afl 200 due, Afl 100 owed to the customer after a credit, then zero
  after reimbursement. Open estimates are outside this invoice-only comparison.
- The inventory comparison counts reserved and tracked stock once, rejects
  inconsistent aggregate balances and surfaces transfers in transit. External
  values stay in memory and exports escape formula prefixes.
- An independent integration pass by the reconciliation maintainer identified
  an invalid roll quantity hidden inside an apparently correct total. Opening
  now invokes the inventory roll validator and rejects missing locations,
  duplicate roll IDs, excess lengths or unbacked reservations.
- Three Functions cases, one Firestore emulator workflow, three ERP model tests
  and ERP type checking passed. Chromium at 390 and 1400 pixels verified CSV
  selection, discrepancies, warning, export, duplicate handling and local-only
  file processing with a synthetic API. Shared release gates belong to the
  commercial integration review.

The comparison reads current positions and does not reconstruct an earlier
inventory. For the cutover, Finance must supply corresponding input files, check
unassigned and in-transit stock and reconcile external identifiers. No data
imports or provider writes are approved by these results.
