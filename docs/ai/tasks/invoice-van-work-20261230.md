# Split invoice dispatch and verification

The owner requested separate crew instructions and authorized release after successful tests. A synthetic booking for two split installations reproduced a 2 + 2 allocation with two installations visible on each card and a one-spot label in the support message.

## Scope and acceptance

Apply OPS-SCHED-SPOTS-001 and OPS-SCHED-SUPPORT-001. Keep one commercial scope and one customer confirmation. For the Jan 5 example each crew takes one installation from 13:30 to 15:30. Distinguish the van, size, equipment origin, number of reserved slots and the other van's work at this address. Keep customer text independent. No access, inventory, payment, legacy or provider changes. Booking Authority validates the units and reuses its transaction, actor, revision, offer and retry checks.

## Independent review

A separate reviewer who did not implement the code inspected the diff from 51035a4, including Booking Authority, rescheduling, the fast schedule read path, Field and technician notifications. No release blockers. Historical data without an equipment link cannot identify the owner. Free-text notes remain shared visit notes. Same-day coordination alerts remain distinct from the normal schedule and from customer confirmation. See [decision](../adrs/invoice-van-work-20261230.md).

## Verification and recovery

- Synthetic office confirmation, wrong unit, changed source on replay, split to solo, 12K plus 12K and 12K plus 18K. Checked inverse van assignments, one customer command including retries, shared notes and no service price in technician instructions.
- Isolated Chromium tested the drawer, both job cards and technician summary. No production bookings or messages. The transport was simulated.
- Run booking, field authority, transactional WhatsApp, visit references, web type checks, scheduling and Field presentation suites. Release only the five affected functions and ERP Next web after checks pass. On failure retain the previous web deployment and restore affected code from the prior revision. Do not replay notifications or modify existing appointments.
