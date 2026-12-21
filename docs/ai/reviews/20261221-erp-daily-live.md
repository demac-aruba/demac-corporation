# Independent review of daily operations

## Review mode and scope

The independent review agent reviewed the ERP Next web diff against d2e106c, including new files. Separate builder agents implemented navigation, reporting, the exercise page retirement and regular booking handoff. The review covered route and capability guards, Firebase sessions, commercial read authority, CRM, scheduler projection and protected pricing and scheduling rule families listed in the corresponding task.

## Findings and actions

- A number in technician instructions is editable and does not create an accounting link. The drawer now warns staff to keep payments on the original invoice and avoid duplicate billing. Changing customer/site removes the reference while retaining operator notes.
- A catalog shortcut could open before an outstanding policy save was recovered. Mount it only after the correct operator's recovery check, with regression coverage.
- The catalog service still checks raw writer roles. UI access alone cannot grant price approval or write authority. No role expansion.

## Verification and decision

Independent code review found no high-severity blocker. Builders verified ERP types, static production export, isolated Chromium workflow reads, document actions, slot and modal behavior. Release depends on passing the final build, browser checks and applicable CI checks. Verify no sample amounts, no requests to exercise APIs, no automatic booking or billing, role denials, changed document versions, interrupted financial reports, and absence of the production exercise frame. Existing browser suites use local adapters. No production financial, booking, inventory or outbound message writes for validation.

Pass with the recorded limitation that a reference from a standalone document does not enforce uniqueness of a subsequent invoice or appointment. Operators must verify existing work before confirming. Any future durable relationship needs an explicit Booking Authority and commercial design review before implementation.
