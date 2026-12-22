# Flexible attendance and unpaid breaks, 22 December 2026

## Request and decision

The owner requested the eight-hour cap on actual daily work, automatic 150% overtime and no leave prompt for an unpaid meal. The acceptance case is a five-hour 13:00 to 18:00 schedule and actual 08:00 to 18:15 with a 60-minute break. Expected minutes are 555 worked, 480 regular, 75 overtime, zero missing. Changing the recurring schedule is unnecessary.

Employee Calendar and save use the same pay projection over the existing time evidence. Payroll and its export keep reading stored amounts. The existing authenticated employeeTimesheets write, identity, history, adjacent-day conflict checks, permissions, time zone and 27–26 period remain authoritative. No Firestore rule, automatic backfill, Legacy schema, weekly template or new storage is involved. See OPS-STAFF-ATTENDANCE-PART-TIME in BUSINESS_RULES.md.

## Independent review

A reviewer who did not implement the changes inspected the UI, shared calculation, save and Work Order paths, payroll consumers and tests. The following findings were corrected and rechecked.

- Changing the outside-shift premium must require the existing reason and actor checks even when automatic rates have no manual allocation.
- Firestore map ordering must not turn a historical note edit into a new calculation.
- An incompatible absence must not silently post a hidden premium from the worked-time draft.
- A meal in a manual interval must not reduce separate Work Order premium minutes. Replaying 240 manual minutes and 75 added minutes now gives 315 regular by default or 240 regular plus 75 with explicit premium approval in both paths.

## Verification and recovery

Local synthetic tests include both daily-shift modes, the 479/480/481 minute boundary, unpaid breaks, late and split gaps, overnight and duplicate evidence, rate selection, PDF amounts, retry and historical totals. Desktop and mobile browser checks used isolated persistence to verify preview, save, reload, the payroll summary and manual 200%. The independent review compared 39,150 combinations of clock and break inputs for the five-hour plan. No live attendance data was used.

The initial preview build required an explicit numeric annotation on the retry counter in the new acceptance test. The PR checks record the final type check, authenticated emulator, browser, build, and function results. Deploy only once those checks pass. A failed write must surface to the operator. A failed release can be reverted by deploying the prior web and Work Order revisions. Review records made during any affected window separately.

This change covers recorded workdays. The system still derives unrecorded days from the applicable weekly template. Previously saved amounts require a separate, authorized review before correction.
