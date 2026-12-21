# Deep review — recurrent WhatsApp interruptions

## Scope, evidence and acceptance

The owner requested an architecture and failure review of recurring interruptions
and authorized deployment with no historical sends. The host was terminating a
linked worker after one lost control reply. A protected local session recovery
restored read access. The read-only correlation study found control delays near
a subset of interruptions. It does not attribute every interruption to HTTP,
or identify which process originally interrupted a database write.

Change only the connector, deployment checks, tests and operating instructions.
Keep the Firebase control and transactional queue authoritative. Preserve
WA-RECONNECT-001, one sender, authenticated operator consent for pairing, the
role and QR boundary, and existing Legacy and ERP Next interfaces. Require an
unexpired permit before and after authorization, a new cutoff after a gap,
positive ACK validation, bounded startup and a sanitized local diagnosis.
See the [decision](../adrs/20261221-whatsapp-control-outages.md).

## Independent technical review

The integration builder and the delivery test contributor implemented the
change. An independent reviewer familiar with the pinned provider inspected the
delta from b8887c67 and its callers. A separate verification contributor tested
the host against the real control and gateway with an in-memory store.

| Risk | Evidence | Resolution |
| --- | --- | --- |
| High | A stale event, repeated connected event or late renewal could keep old permission | Revoke the handle and require fresh proof, reject late replies |
| High | Rejected client calls or timeouts could abruptly terminate an idle worker | Close gracefully after a returned failure, bound idle retention, preserve a hard fence for an active write |
| High | An invalid 200 response could remove an ACK | Validate the explicit receipt and retain the file on failure |
| Medium | Immediate reconnect loops and unbounded startup | Provider backoff, socket probes and startup watchdog |
| Medium | A stale poll or unreadable ACK directory could look healthy | Require two fresh successful polls on the current permit and a readable empty ACK store |

## Verification and decision

Independent review passed with the active-write and release-race risks recorded.
Local Node 22 verification passed Firebase validation, 160 transactional tests,
121 combined integration and host tests, the origin regression, 26 isolated
Python store tests and standalone bundle checks. The reviewer reran all 23 new
cases. The synthetic provider test used a local socket double and no customer
traffic. No tests change business records. Live verification needs separate
proof of the deployed artifact, live account and poll progress. Delivery to a
customer requires a later legitimate event.

Operations must verify no active pairing, pending ACK or work before a release.
The check is a point-in-time observation. The one-use authorization still applies
during races. Do not restart again on an ambiguous release. Monitor retained
ACKs, control latency, provider events and forced cancellations on the next shift.

## Follow-up — single control read batch

The first live recheck observed a transient control timeout with no lost
provider connection. In comparable samples, high latency was concentrated
in the control function rather than the outbound poll. This establishes a
reason to reduce round trips, not a definitive infrastructure diagnosis.

Only the bridge-side transaction changes. The Firestore SDK waits for the
first transaction ID before subsequent independent reads. A single getAll
reads the same gate and heartbeat in order and under the same transaction.
No changes to role checks, timeouts, queue policy, documents, secrets, or
the operator endpoint. The added regression failed against the earlier
implementation and passes for both read-only and heartbeat-update polls.
The 122 host and integration cases, 160 transactional cases, 26 store tests,
origin and Firebase validation passed. The compiled host remains identical.

Release only the existing bridge control function from its verified source,
then compare request latency and gate freshness. Keep the previous source
generation available. On failure verify the active revision before any retry.
