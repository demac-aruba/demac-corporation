# Review — Operator reconnection and forward-only delivery

## Scope and review mode

Independent review of runtime changes by the integration reviewer, who exercised the built ERP and bridge/control contract using synthetic inputs. Implementation was split between the ERP, control, gateway, producer and host maintainers. The integrator separately exercised Firestore/Auth, packaging and delivery from the real queue schema. Scope includes WA-RECONNECT-001, the existing sender and the existing corporate-account store.

## Findings and corrections

| Finding | Change and verification |
| --- | --- |
| Initial host handshake and Firebase revisions differed. | One revision contract covers empty deployments, already-linked startup, operator pairing and later heartbeat. Exercised the actual host supervisor and control together. |
| A seemingly read-only installer check could enroll the old bridge before cutover. | An explicit authenticated preflight verifies expected identity and key configuration. Emulator tests compare both control and heartbeat document versions before and after preflight. |
| A delayed job or a long attachment upload could appear new. | Producers carry the originating event or scheduled occurrence. The browser gets Firestore time before claiming a conversation or uploading. Timestamp precision and unprovable older jobs are covered at dispatch. |
| An ambiguous acknowledgment or an old generation could result in another provider call. | A one-use send permit checks the current generation immediately before submission. Tests cover concurrent permits, late ACKs, partial reference bundles and stale leases. |
| Old, stale-socket or foreign device data could open a session incorrectly. | A live provider connection, matching corporate identity and a listening local dispatch socket are checked. Only matching, verified credentials can be adopted. The host suite uses a temporary SQLite store and checks preservation of history. |
| The standalone Communication Center hid the first link placement. | Moved the connection link into the inbox. Browser coverage verifies independent access to reconnection when monitor telemetry is disabled. |

## Evidence and release boundary

- Targeted producer, gateway, dispatch, private media/reference, control and monitor tests include denial, expiry, duplicate grants, cutoff changes, original event time and retry ordering.
- The Firestore/Auth emulator exercises operator grant, owner-only QR, denied direct collection access, concurrent operator requests, competing confirmations, a pre-recovery queue document, a delayed producer and competing send permits. No provider receives any test traffic.
- The actual compiled Next route and standalone Communication Center use synthetic Firebase responses. Browser checks cover operator navigation, locally drawn QR, expiration and dismissal, role denial and the server-confirmed Aruba cutoff. Production Next build and typecheck are part of CI.
- DigitalOcean packaging verifies the complete single-file artifact before upload. Root installation and cloud secret deployment are separate production operations. The running host version and installation were not tested against the live business number. Preflight and a controlled first enrollment remain release checks.
- Release owner: DEMAC administrator. Restore only a compatible bridge and keep the durable cutoff through any recovery. Verify the first newly originated operational message during the approved release.

## DigitalOcean client compatibility correction

Release run 4 passed validation and stopped before the Google Cloud authentication step because the installed client's pairing command lacked the bounded-history option. An independent reviewer checked the official Linux/amd64 archive and executable, isolated account status for valid and revoked fixtures, all required command options and the separation between the original client and the enrolled service.

Review identified a local schema upgrade on the new client's first writable connection. The installer preserves the pre-upgrade history, credentials and any SQLite recovery files locally before that connection. The tests cover a logged-out store, WAL recovery, a busy writer, rejected or tampered files, insufficient space, retrying enrollment and retaining the original checkpoint. The production droplet and the operator's live session still require the guarded release and one-time host enrollment.
