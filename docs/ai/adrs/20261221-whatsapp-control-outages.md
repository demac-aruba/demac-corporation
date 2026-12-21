# ADR — Separate WhatsApp transport lifetime from dispatch permission

Accepted 2026-12-21. ERP Communications and Operations. Supplements the
[operator reconnection decision](20261207-whatsapp-operator-reconnect.md) and WA-RECONNECT-001.

## Context and decision

A successful control request can arrive after the caller's deadline. Terminating
an idle provider process on a single missed response interrupts SQLite writes
and couples the availability of a linked device to HTTP latency. An interrupted
transaction can in turn block read-only authentication until it is recovered.

Keep one supervisor and one sender. A permit belongs to a verified interval on
a specific worker. A live renewal may wait nine seconds within a fifteen-second
permit. No response that crosses expiry can extend that permit. A transient
failure immediately revokes local permission and aborts the previous handle.
For an idle verified worker, retain the provider for at most sixty seconds from
the last approval. Recheck account and IPC socket, report the outage, and use
a new UUID to obtain a fresh Firestore cutoff before polling for work. A real
provider disconnect, failed proof or prolonged blind interval requires a new
worker. Time out unproved startup and back off repeated failures. Never infer
logout or start pairing from an auth read failure.

## Alternatives and consequences

Increasing the HTTP timeout alone would leave the same failure mode. Keeping
the old permit across a gap could deliver an old command. Replaying a lost
send grant could duplicate a provider submission. Retain the existing atomic
server cutoff, single-use authorization, suppression of unknown outcomes and
durable ACK reconciliation. At an interruption with a delegated write still
active, force cancellation to minimize the risk of a late write. Otherwise
prefer one graceful signal and wait for store closure. A hard stop may still
require the guarded recovery procedure.

A new cutoff can exclude genuinely unsent work during a gap. Do not change
timestamps, recreate commands or flush the backlog. The host's readiness
requires two recent successful outbound polls for the current permit and an
empty readable ACK directory. Readiness is separate from customer receipt.
No second dispatcher, additional business authority, change to roles or client
session, or Firebase migration is introduced.

## Operations

Use the [runbook](../../../ops/digitalocean/erp-reconnect.md) for diagnosis and
forward recovery. Roll back only to a build that recognizes the recovery marker
and honors the current dispatch protocol. Preserve checkpoints and gate state.
