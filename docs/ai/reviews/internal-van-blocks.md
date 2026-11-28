# Review of internal van blocks

PR 649 reserves consecutive operating spots through the canonical Booking Authority. Scope includes the office schedule, support, moves, customer booking and historical Project recovery. The operator supplies a reason. The server owns the entire reservation and its release. The group records non-billable minutes and the operator who performed each action.

## Findings and verification

| Finding | Correction and verification |
| --- | --- |
| A detached appointment lock and an active internal lock could be treated alike during a move. | Check lock ownership inside the transaction. Exercise both moves and lifecycle edits against internal reservations. |
| A released lock could retain private internal metadata when subsequently reused by a customer booking. | Replace the per-spot record on release. Keep attribution on the separate group document. Exercise customer reuse and a late release retry. |
| A multi-spot support or move suggestion could span an internal block. | Check all occupied spots. Confirm historical, ordinary and support contention using synthetic bookings. |
| A failed list request could hide jobs or expose stale capacity. | Keep existing appointments visible, mark capacity pending, and recover on refresh. Exercise desktop and mobile, with no outbound customer traffic. |
| The availability engine scanned internal reservations for every candidate. | Build one date/van/spot lookup per scheduling read. Check staff, absences and service reads for typical and legacy requests. |
| Live Cloud Functions are packaged independently, and a generic source deployment can remove changes already in production. | Audit each deployed package and validate the patched copy in isolation before publication. Update readers before enabling Office writes. |

The Firestore emulator exercised a race between a booking and a two-spot block, collision at the second spot, rejection of unauthorized access, release, and reuse. Each race produced one owner with no partial reservation. Local ERP production build and Firebase validation passed. The customer-facing service package also requires verification of dated crew assignments on commit. Production readiness depends on the independent package audit and the final CI results for the exact source tree.
