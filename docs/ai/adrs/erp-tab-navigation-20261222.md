# ERP Next tab continuity

Proposed on 2026-12-22 by ERP engineering for [the navigation fix](../tasks/erp-tab-navigation-20261222.md).
No previous authority, rule or record owner changes.

## Decision

ERP Next is a static export with Firebase REST sessions. Keep the existing per-tab
credential storage. A verified top-level ERP tab listens for a request on a same-origin
channel scoped to the project and login revision. Only a random request ID is
broadcast. On demand a short-lived SharedWorker pairs two ports for that request.
Live tabs communicate through those ports. The worker receives no credentials.
An eligible new tab has 1.5 seconds to obtain a session, then uses the normal Firebase
refresh and governed user profile checks before opening any module. No role or draft
comes from the other tab. Links and the new-tab command stay native.

Local storage holds only a random change marker, never a password, user identifier,
Firebase token or authenticated profile. The marker can invalidate a credential.
It cannot authenticate to any service. A different login, explicit logout or confirmed
denial invalidates older copies. The normal session reader and read-only monitoring
reader check freshness even before a storage event arrives. Page restoration and
visibility changes recheck it too. Exact known destinations, fixed create actions
and role checks guard the login return. Existing service and Firestore checks remain
authoritative.

## Trade-offs and release

Persistent browser credentials extend access on shared computers. A broadcast
channel for credentials would deliver them to unrelated listeners. A new server
session service would require a separate backend lifecycle and release.
This design keeps the existing same-origin script trust boundary. Page eligibility
is an application check, not protection against arbitrary code executing on the
same origin. Keep third-party and untrusted active content isolated. Revisit this
decision before introducing such scripts or changing the hosting boundary.

Unsupported browsers, missing providers and timeout fall back to login. A session
from a previous build needs one reload to participate. The existing UI shows retry
or sign-in on failure. No additional tracking. Roll back with the previous export
and reload the tabs. See the [verification record](../reviews/erp-tab-navigation-20261222.md).
