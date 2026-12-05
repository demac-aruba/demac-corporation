# Effective dates for weekly Van partial days

**Requested outcome.** An operations user can select the Aruba date on which a Van switches its recurring partial day. December 7, 2026 is the requested example. Real fleet configuration is outside the scope of the code change.

**Authority and scope.** OPS-VAN-PROFILE-003. The existing Van document in `vanHalfDaySchedules` owns the work window. Deep Review covers the web editor, Legacy fallback, historical capacity, booking, technician communication schedule and payroll projections. Existing appointments, roster assignments, work orders and recorded attendance have their own owners.

**Acceptance.**

- A Van with a Monday partial day keeps that pattern for every date before the selected Monday. On the effective Monday it works its full ordinary shift. The following Saturday uses the configured partial-day window.
- The operator can enter a future return to Monday. Reading the intervening December dates after that save continues to show Saturday.
- Approved roles append through one save path. Invalid dates, yesterday in Aruba, an outdated full-document write and loss of previously saved versions are rejected. A retry cannot duplicate the same change. Two editors cannot silently overwrite each other's same-date change.
- Booking, technician schedules and payroll resolve by the service or work date, including cold reads. A change to the weekly rule emits no appointment, timesheet or WhatsApp mutation.
- Existing documents work without a migration. A first schedule for a previously unconfigured Van starts with an inactive historical baseline.

**Verification.** See the [review](../reviews/van-weekly-schedule-effective-date.md) for independent findings and results. The [decision](../adr/20261205-van-weekly-schedule-effective-date.md) records compatibility and rollout.
