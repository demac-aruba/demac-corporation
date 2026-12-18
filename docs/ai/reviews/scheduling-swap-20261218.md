# Independent review of same-day appointment exchanges

The independent review agent examined the builder's changes against the
[task](../tasks/scheduling-swap-20261218.md) and the Office Booking Authority,
Work Order, crew, capacity, notification and history paths on base 8c5f911.
Review used synthetic data and local browser sessions only.

## Findings and disposition

| Finding | Severity | Resolution |
| --- | --- | --- |
| Obsolete role claim without a current Office profile | High | Require a provisioned active Office role for swapping and moving holds. Reject missing profiles, inactive users and Field roles. Ignore posted actors. |
| Legacy status spellings could bypass notification suppression | High | Only canonical hold Work Orders qualify. Display old spellings without enabling the shortcut. |
| A published Project may be linked solely by a booking claim | High | Read both claims inside the transaction and reject Project bookings. |
| Distinct lock IDs can conceal overlapping elapsed time | Medium | Check interval boundaries, stored end times, elapsed overlap and exact ownership. |
| Cancelled former support could prevent a single hold move | Medium | Ignore inactive orders while retaining complete checks on active assignments. |
| Refresh failure left stale placements beside a success message | Medium | Keep changes disabled, label the stale view and reload authoritative placements on recovery. |

Independent reproduction and retesting found no remaining blocker. The reviewer
verified the corrected authorization and reservation guards, delayed reads,
lost acknowledgements, and failed readback with recovery. The final independent
neighboring service test run passed 176 checks. The builder separately added
precision checks for Work Order timestamps and sector labels in the confirmation.

## Verification and recovery

- Builder verification covered 309 focused Node tests across Booking Authority,
  calendar capacity, holds, support, partial completion, notifications, history
  and the Office API. All passed.
- All 12 isolated Firestore emulator cases passed, including simultaneous writes,
  retries and explicit confirmation of an exchanged hold at the new time.
- Functions validation, ERP Next type checking, lifecycle and live scheduling
  acceptance and static build passed. Desktop and mobile browser tests exercised
  click, drag, full capacity, cancellation, conflicting snapshots, access denial
  and recovery. The synthetic browser fixture made no external requests.
- No live customer records or delivery checks. Existing communication behavior
  is unchanged. A confirmed appointment exchanged with a hold on another Van
  can leave the former crew without an automatic message. The operator sees a
  reminder to verify both crews. Production activation remains pending approval.

## Decision

Pass with the documented notification limitation. Release the Office service
before the web UI. If the response is lost, reload the canonical agenda before
considering another action. The same request ID returns its recorded result.
No migration or retroactive rewriting of appointments is required.
