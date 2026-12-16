# Commercial practice for the owner · 16 December 2026

Christian requested access to test the deployed office modules now. January is a possible future opening. No automated switch, financial cutover, use of customer records or technician changes are included.

## Deep Review

The task affects the test access boundary and finance workflows. Keep ordinary scheduling, catalog, cash, receipts, accounting and inventory untouched. The existing user profile in the authority matrix controls access. The synthetic store is disposable, with one private workspace per administrator. The system of record for real work does not change. See the [decision](../adrs/commercial-practice-20261216.md).

- Apply COMM-NATIVE-001 and COMM-CHART-001 to the test estimate, deposit, invoice, credit and expense exercises. Preserve the existing command and replay semantics.
- Use the existing COMM-CASH-001/002, COMM-TAX-001 and COMM-REPORT-001 calculations. Compare the sample sale of Afl 1,250 with the Afl 500 advance and Afl 750 balance. Keep the separate appointment receipt visible.
- Exercise COMM-SUPPLY-001, OPS-CATALOG-001, INV-REPLACE-001 and COMM-REPLACE-001 for supplier packages, roll transfers, dispatch, returns and consumption.
- Require verified administrator access for every request. Test revoked access, concurrent requests, corrupted state, stale pages after reset, print labels, the web export and isolation on mobile and desktop.
- Publish only the isolated test function and ERP web change. Do not update production accounting settings, external connections, customer communication or Firestore rules. Record final verification in the pull request.
