# Optional WhatsApp messages after a change of appointment time

## Context and acceptance

The Office scheduler should be able to change a date or time and skip all
messages, or choose which contacts to notify for each affected appointment.
The prior Work Order trigger treated a new time as an automatic confirmation.
An internal reassignment alone must never prompt a customer. Neither the Van
nor the other appointment belongs in a customer's message.

## Scope and authority

Deep Review applies to outbound side effects, concurrent updates and retries.
OPS-SCHED-NOTICE-001 covers Office moves, exchanges and reschedules in ERP Next.
Booking Authority owns the lifecycle event. The existing CRM directory owns
recipient eligibility. Transactional WhatsApp owns the outbound queue and
sender. A temporary reservation can receive only an explicitly selected
provisional time notice. It stays unconfirmed. Regular creation, explicit
confirmation, reminder preferences and technician messages remain separate.
No new collection, security policy, provider, migration or Legacy UI.

## Plan and recovery

After a successful time change, offer a read-only, appointment-specific preview.
Revalidate the active operator, last change, current placement and selected
contact identities in the same transaction as the queue rows and retry receipt.
A failure leaves the schedule committed. Do not silently substitute recipients
or repeat successful messages. Suppress superseded time notices before dispatch.
Release the sender guards and trigger/monitor together with Office before
enabling the web UI. On rollback remove the UI first, keep stale-message
checks and maintain the opt-in policy for committed changes.

## Verification

Use synthetic Office/Firestore fixtures, trigger and sender tests, browser tests
of independent choices and dismissal, negative authorization tests, retries,
contact and schedule races, type checking, Functions validation and web build.
No production queue writes or test messages to customers.

## Release notes

Use a coordinated, approved release. A normal main push can start independent
deployment jobs in parallel, including unrelated queue migration and crew
realignment steps in the general WhatsApp workflow. Keep those migrations out
of this change. Stage the merge using the repository's merge-only option and
target the following existing functions in order.

1. Update the wacli poll and acknowledgment handlers and their time and
   recipient checks. Retain the existing reconnect cutoff and send permit.
2. Update both the confirmation trigger and daily reminder producer, plus the
   message monitor's Work Order observer. Check that all three run the new code.
3. Update the Office Booking Authority and then the ERP Next web client.
4. Test with approved synthetic appointments only. Verify omission creates no
   message, an intentional selection produces one queue entry per number,
   and no missing-confirmation alert appears for an omitted notification.

The manual notification uses the configured wacli text transport. If outbound
messaging is disabled or Meta templates are selected, the ERP reports that the
notification is unavailable. It never routes a provisional notice through a
confirmation template. A completed send permit cannot be recalled.
