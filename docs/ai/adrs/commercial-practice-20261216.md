# Decision · Private commercial practice

The owner wants immediate practice without live billing. The two production commercial switches and the accounting opening date have independent consequences. All stay unchanged. A separately installed Gen2 function serves only test data. It has its own entry point, separate from the live bootstrap.

## Isolation

The normal login and route gate allow super administrators to open /pruebas/. The service validates a fresh Firebase token including revocation, then rechecks the current active administrator role in every transaction. Its two fixed references are the read-only users/{uid} and commercialPracticeSessionsV1/{SHA256(uid)} for the private exercise. No client access rules are added. Only the in-memory PracticeStore is passed to the commercial, catalog and inventory commands. There is no copy, export-to-live or migration path. Catalog mutations use the existing isolated editing service. No live appointment, communications, photo upload, external provider, bank transaction or role change is available.

The frame runs with an opaque origin, no direct network access and no real credentials. The host checks a launch nonce, frame identity and a dedicated MessagePort. Production forms and browser storage are outside the frame. A session-scoped recovery buffer is identified by user and practice generation. The print adapter and download names label test copies. Always use fictional CSV and input values.

## Persistence and recovery

One transaction replaces a bounded compressed snapshot, preserving canonical request IDs, claims and document history. Snapshots above 4 MiB before compression or 850 KiB after base64 encoding fail without a partial write. Concurrent edits serialize through the outer transaction. Reports with stale page cursors must restart. A deliberate reset creates a new generation. Any command from a prior generation fails closed. In case of interruption open the saved workspace and verify the existing result before retrying. For a deployment rollback restore the previous web deployment and suspend the test endpoint separately. Preserve sessions until their owner elects to reset. Never import practice data, counters or stock into a commercial opening.

This is a training environment. It exercises the business commands with synthetic records and does not measure the behavior of a real Firestore workload or authorize any accounting transition. The [commercial decision](demac-native-commerce-20261207.md) still governs real transactions.
