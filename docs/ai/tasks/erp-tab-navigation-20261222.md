# Open ERP modules in another tab

## Context and scope

The owner reported Employees → Invoices in a new browser tab redirected to sign-in, then home.
The sidebar has real links. A new tab without an opener has no copy of the Firebase session.
The gate drops create shortcuts, and login recognizes only a subset of the sidebar.
Cover the ERP Next session provider, login return, private menu links and regression tests.
Exclude Legacy, provisioning, cloud configuration, business writes, security rules and deployment.

## Authority and acceptance

Deep Review applies. Firebase Auth and the active governed user profile own identity and role
(Authority Matrix, Identity and roles, Security Rules 1–6 and 10). Backend rules and service
checks still enforce access. A fresh tab must check the profile before displaying data.
Keep the first tab and its draft mounted. On real reauthentication accept only known,
role-allowed destinations and exact create actions. Never forward a password, business
draft, principal, return URL from outside the menu, or credential in a URL or durable store.
Logout, denial and account replacement must fence late replies. Preserve payment recovery.
No new telemetry or business-rule changes.

## Plan and verification

Use a short-lived private channel between live ERP tabs and a non-authorizing browser
revision for invalidation. Fall back to sign-in if the channel is unavailable. Roll back
with the previous web bundle and reload tabs. No migration or new authority.
Test synthetic browser sessions, denied roles, late responses, navigation with commercial
features on/off, typecheck, production build and independent review. See the matching review
record for results and remaining release checks.
