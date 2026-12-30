# Review of scheduling and reservations from an issued invoice

## Review mode

- [x] Independent Review

Reviewer — safety_review, separate read-only agent.
Implementation — main maintainer with booking_backend, drawer and reserve agents.

## Scope reviewed

PR #698, fix/invoice-visit-stock against main after #697. Review included document
handoff, CRM and service identities, dated availability, support, cancellation and
rebooking, payment ownership, product holds and retries, credit notes, and the
technician projection. Booking Authority, Commercial Workspace and Inventory retain
their existing responsibilities under OPS-SCHED-SPOTS-001, OPS-SCHED-SUPPORT-001
and COMM-NATIVE-001. See ../tasks/invoice-visit-stock.md.

## Findings

| Severity | Evidence and impact | Resolution |
| --- | --- | --- |
| High | A fully credited installation on a partly credited document could still contribute time. | Exclude fully credited services and materials. Require review on a partially credited service. Preserve zero-price work. |
| High | Confirmation by offer could omit the session revocation check. | Check revocation at both confirmation routes and on scheduling remaining work. |
| Medium | Notes for the support van could survive a change to one van. | Preview the split separately. Derive the field assignment from current work order membership and offer on read. |

The independent reviewer rechecked all three corrections. No outstanding blocking finding.

## Verification

The independent pass was static. Maintainers ran synthetic regressions covering two
120-minute installations, false matches, a 2+2 split with one billing owner, support
changes and one-van reassignment. Booking tests also exercise a concurrent invoice
claim, rebooking after cancellation, stale work, credits and revoked sessions.
Commercial tests cover stock permissions, insufficient units, repeated SKUs, roll cuts,
idempotency, conversion and explicit release. The review branch uses the repository's
Firebase, transaction emulator, web typecheck, build and browser checks. See PR checks
for final revision results. No production writes or live availability tests.

## Decision

- [x] Pass with recorded follow-up

Release owner must confirm passing checks on the final head before deployment, enable
commercial mode on Office Booking Authority, and coordinate Commercial Workspace,
Office Booking Authority, Field Operations Authority and ERP Next. Verify invoice and
warehouse eligibility after release without creating a live booking. Do not backfill
past invoices. Use the existing controlled retry for approved outstanding items only.
No change to security rules. Explicit owner approval is still required for production.
