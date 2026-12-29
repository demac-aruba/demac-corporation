# Task · Finish the ERP Next visual rollout

## Context and scope
Follow up the owner's 29 December visual audit. Preserve the location, order, labels, routes, roles and intent of all controls. Cover the shell, small operational labels, mobile account creation, dark surfaces and the browser confirmations in the audit. Leave the public website, printing, Legacy, backend, storage, dependencies and infrastructure untouched.

## Governance
Deep Review for the multi-module change. Firebase Auth and governed profiles, Booking Authority, CRM, Project Authority, personnel, commercial and messaging services retain all decisions. No change to PRICE, OPS, finance, HR or messaging rules, API contracts, consent, replay identifiers or telemetry. No ADR, migration or new authority. The owner authorized merge and deployment after successful checks.

## Acceptance and risks
- Preserve control groups and handlers, positive and negative role checks, contrast, focus and access to primary actions on small screens.
- Retain original warning strings and prompt validation. Only acceptance may continue a pending request. Escape, cancellation, navigation and unmount must never approve it. Do not replace unload protections.
- Avoid destructive or external live tests. Compare local synthetic fixtures with the previous release in light and dark, on mobile and desktop. Run typecheck, ERP build, targeted authorization, booking, document and dialog tests, then review the entire diff and CI. Record outcomes in the separate review.
- A regression can be rolled back by restoring the previous frontend release without changes to data.
