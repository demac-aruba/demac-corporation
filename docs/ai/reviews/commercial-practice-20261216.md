# Commercial practice review · 16 December 2026

A separate reviewer inspected the non-printing portions of the authorization boundary, persistence, synthetic command dispatch, web frame, browser bridge and release isolation. The printing adapter received dedicated Chromium checks and an integrated browser test. The plan and residual limits are in the [task](../tasks/commercial-practice-20261216.md) and [decision](../adrs/commercial-practice-20261216.md).

- The default login redirect initially dropped the training path. The fixed list now accepts the exact practice path for administrators. Other roles and arbitrary redirects remain excluded.
- The base synthetic transaction helper lacked report ordering, field projection and read timestamps. The practice-only implementation supplies these and rejects a stale cursor after a write. Tests cover cross-page reads and duplicate submissions.
- The opaque frame needed an isolated storage buffer and print view. React form events require allow-forms. CSP denies outbound form submission and direct connections. The van image is included in the build. Frame tests found no outside requests.
- A separate Chromium pass exercised all 16 screens. The exported ERP and synthetic authenticated gateway were also tested together through the first sale, approval, advance, conversion, stock reservation and delivery, print view, reports, reload and confirmed reset. A five-page print test verified the practice label.
- Dedicated tests exercise inventory, cash reports, appointment invoices, catalog, stale generations and active administrator checks. The external service must reject untrusted origins and unsigned requests. Production smoke checks must never use a real invoice, run a payment or alter standard inventory. Record publication evidence in the PR.

Approve test-only release subject to successful build, action checks and endpoint verification. No approval for opening production accounting, migrating records, sharing credentials or changing technician workflows.
