# Same-day appointment exchanges and temporary hold moves

## Context and scope

The office needs to move an unconfirmed reservation without confirming it and to
exchange two equal appointments, including across Vans and on a fully booked day.
The live board previously rejected holds before selecting a destination and only
offered vacant capacity. Changes apply to ERP Next and Office Booking Authority.

## Governance and risks

Deep Review applies because a competing change or a retried request must never
commit one side or reverse a completed exchange. OPS-SCHED-SWAP-001 extends the
existing manual move path. Booking Authority owns appointments, linked Work Orders,
capacity and lifecycle history. Existing permission, crew, calendar and Field
constraints apply. No new store, migration, security rule, Legacy change, automatic
customer confirmation, payroll adjustment or external message command is part of this work.

## Acceptance and verification

- Double-click a regular single-Van appointment or hold, choose an occupied card,
  review both placements, and confirm or cancel. Free slots still use Move.
- Keep identity, state, scope and communication settings. Reassign scheduled crew
  and capacity atomically. Record both before/after events and the operator.
- Reject unequal duration or spots, changed records, internal blocks, unavailable
  resources, executed work and unsupported coordinated assignments.
- Verify authorization, duplicate requests, conflicting actions, later hold
  confirmation, browser interactions, type checks and build with synthetic data.
- On uncertainty reload canonical data. Roll back the web first, then the Office
  endpoint. Committed exchanges remain valid ordinary placements with history.
