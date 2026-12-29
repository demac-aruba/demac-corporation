# Workshop charges with zero visit time

## Context and scope

On 29 December 2026 the owner clarified that workshop staff prepare coated units before dispatch. The office sells this preparation by unit. The service editor currently requires at least 30 minutes, and an exact catalog reference can create a visit workload even when the quick picker omits the item.

Add an explicit creation option in ERP Next and enforce the distinction in the existing catalog, booking and Field service projections. Keep sales, stock balances, labor costs, payroll, approval rules and existing appointments unchanged. A separate painted inventory count would require actual stock data and is outside this change.

## Governance and acceptance

- Office Booking Authority owns catalog edits and bookings. Field Operations uses the same visit service projection. Finance owns prices, accounts and allocations. Apply OPS-CATALOG-001, OPS-CATALOG-WORKSHOP-001 and COMM-CHART-001.
- A new workshop charge can be saved, priced, classified and repriced. Regular service and product records retain their type and timing rules.
- Reject contradictory durations, conversions, attempts to reserve workshop work and unauthorized price edits. Retain code and SKU claims, version conflicts, exact retry and the existing audit trail.
- A separate coating charge must leave a two-hour installation at two hours. Verify Office and Field handling, including direct IDs and legacy paths, using isolated data.

## Verification and recovery

Run catalog, finance, booking, Field and browser coverage, TypeScript and the web build. See the [decision](../adrs/workshop-charges-20261229.md) for rollout and recovery. Record adverse cases and verification in the [review](../reviews/workshop-charges-20261229.md).
