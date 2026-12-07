# Operator recovery of the DEMAC WhatsApp connection

## Scope and acceptance

An active DEMAC office operator with delegated access can obtain a short-lived pairing code inside the ERP and scan it with the corporate phone. The DigitalOcean host owns the existing wacli identity and the Firebase gateway owns the existing outbound queue. The messaging monitor and Communication Center are the operator entry points.

- A healthy connection exposes its status. Starting an unnecessary pairing is rejected.
- After an 08:00 outage and a 09:00 confirmed recovery, commands originating at 08:59:59 are excluded even if written, retried or claimed after 09:00. A fresh command originating at the cutoff or later is eligible.
- Several operators, browser retries, delayed provider events, process restarts and lost acknowledgments must not create another automatic delivery attempt for an uncertain send.
- A pairing attempt expires. An unauthorized user cannot start an attempt, take over another operator's code, choose the corporate account, or enter a cutoff manually.
- Existing business history stays available. There is no outage replay job or bulk queue deletion.

## Boundaries and verification

The office browser, privileged Firebase control, canonical producer timestamps, existing wacli queue and outbound-only DigitalOcean bridge participate. Meta delivery, van scheduling rules and message copy are outside the change.

The transport decision and rollout sequence are recorded in the [ADR](../adrs/20261207-whatsapp-operator-reconnect.md) and [operator runbook](../../../ops/digitalocean/erp-reconnect.md). The [review](../reviews/20261207-whatsapp-operator-reconnect.md) tracks synthetic browser, bridge, producer and real emulator evidence. Require verified running producer/bridge revisions and actual host capability checks before first production enrollment.
