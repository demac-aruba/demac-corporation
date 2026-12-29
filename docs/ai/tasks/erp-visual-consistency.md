# Task · ERP visual consistency

## Context and scope

The owner approved the visual style of Invoices, Estimates and Scheduling & Dispatch. Apply that presentation to the remaining ERP Next workspaces while retaining button placement, information order and workflows. The shared sidebar is already live. Include the internal standalone communication center, ERP sign-in and the Next.js field portal. Preserve the public website, published documents, legacy app and the three reference screens.

## Governance and acceptance

- The existing authentication and role checks, business actions, financial calculations, scheduling authority and data sources stay in their current components. No change to the authority matrix or business rules is intended.
- No new API, dependency, persisted value, role, workflow, integration or migration. No new architectural decision.
- Preserve the keyboard order, focus cues, loading, disabled, selected, error and warning states in both themes. Keep commercial live notices, internal samples, report states and role restrictions.
- Screen styles must not affect public pages or print output. Preserve module navigation and page-specific responsive layouts.

## Plan, risks and verification

Reuse the schedule palette and the existing shell. Scope styles to ERP page roots. Retain existing component boundaries and selectors for specialized controls. Compare the previous and new exports with local synthetic reads for order and availability of actions. Check desktop and mobile, light and dark, the independent technician shell and permission-sensitive flows. Run ERP Next type checking, production build, relevant browser suites and CI. Deliver a visual preview before requesting publication approval. If a visual regression is found, the previous frontend can be served with the same stored data.
