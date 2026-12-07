# ADR — Effective time for operator-assisted WhatsApp reconnection

Proposed on 2026-12-07 by DEMAC Communications and ERP operations. Applies to the wacli transport and rule WA-RECONNECT-001.

## Decision

Keep one recipient queue, one dispatcher and the existing linked business account. The browser requests pairing through the authenticated Firebase control. The host initiates all connections to Firebase. It manages one wacli store and a single active connection. A verified live socket for the expected account and the corresponding connection ID are required to resume dispatch. Operators use their existing ERP session and the corporate phone.

Firestore commits the recovery timestamp and delivery generation in the same transaction. Dispatch checks the queue document's immutable create time and the business action's original timestamp. Retry time and lease time cannot make an old action eligible. The poll transaction withholds old commands and releases their recipient lock. A separate non-repeatable transaction immediately before provider submission validates the connection generation and claim. ACK retries reconcile confirmed outcomes without a second provider submission. Unknown delivery remains suppressed.

Active staff identity and delegation are checked server-side every time. Only the requesting operator can retrieve the active QR. Firebase stores it encrypted under a server-only key with a short validity period, deleting it on terminal transitions. The UI generates the image locally. The store, QR and account credentials are never exposed by the host's health endpoint.

## Tradeoffs and recovery

A manual cutoff or clearing the queue once would miss delayed producers. Retrying every expired lease could duplicate a message accepted by WhatsApp just before an interruption. This design can withhold one genuinely unsent message when the provider's response is lost. It favors the owner's requested delivery policy and retains the original record for review.

A stop or loss of verification revokes the local permit. During first enrollment, the verified handoff establishes the first cutoff. The facility is dormant before enrollment. After enrollment, missing connection proof or an incompatible bridge blocks dispatch. Preserve the gate and its generation through rollback. Recover using a compatible build and a fresh server-confirmed cutoff.

## Compatibility at first enrollment

The production capability check in release run 4 found that the installed client lacks bounded pairing history. Pin the operator bridge to an official, versioned wacli executable and verify the archive and executable on both sides of the handoff. The current service uses its existing executable until the handoff. The verified new client can upgrade the local SQLite schema on its first writable connection. After fencing dispatch and stopping both owners, preserve the original databases and their recovery files in a private snapshot on the same host. Keep Firebase as the authority for the delivery cutoff during recovery.
