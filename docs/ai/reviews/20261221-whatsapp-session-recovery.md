# WhatsApp session recovery and diagnostics

## Task and authority

Restore the supported ERP reconnection path when an operator requests a QR but cannot start a working provider session. The incident produced an expired attempt without a recorded QR. The bridge heartbeat continued while dispatch was paused. This evidence does not establish the production SQLite error.

- Limit the candidate to the DigitalOcean connector, its regression tests, test registration and runbook. No Firebase writes outside the established protocol, configuration changes, alternative sender, custom replay or data migration.
- The [existing recovery decision](../adrs/20261207-whatsapp-operator-reconnect.md) and WA-RECONNECT-001 still govern recovery. Only Firebase can authorize an operator request and establish a new generation. No change to the business account, history, operator roles, Legacy app or ERP Next client.
- Accept a local recovery only after two unsuccessful reads, an exact SQLite rollback diagnosis, a recent matching paused operator command, ample remaining time and exclusive local access. Verify the restored identity on a disposable copy first. Preserve the private checkpoint. Verify integrity and identity on the original before a fresh CLI read. Require the normal live provider connection and Firebase grant before dispatch.
- Fail closed on a possible interrupted repair, wrong account or unknown outcome. A WAL recovery error may reflect another reader. Leave it for manual inspection. Only enumerated diagnostic categories may leave the supervisor. Never expose raw provider output.

## Independent technical review

The verification agent reviewed the implementation separately from the builder. Its initial adverse tests exposed a path where a successful subsequent read could reopen dispatch after an uncertain repair. The revised supervisor blocks new workers in memory and checks a durable pending marker at startup. The recovery helper creates this marker before opening the original for write and clears it after integrity, account and read-only verification. Tests simulate an interruption between checks. Another test confirms a clean WAL database does not acquire new auxiliary files during diagnosis.

The subsequent review accepted the local change with an operational constraint. A previous connector build cannot recognize the new marker. After any recovery attempt, retain the current pause and have an administrator inspect the checkpoint before considering a rollback. See the [operator runbook](../../../ops/digitalocean/erp-reconnect.md).

## Verification and release decision

- The Firebase validation, 160 transactional WhatsApp tests, 98 focused Node tests, one action-origin regression and 26 isolated Python tests passed locally. The Python tests use synthetic stores, including an interrupted transaction, concurrent readers, wrong accounts and unverifiable outcomes. The compiled Node 22 bundle passed the existing artifact validation.
- This review covers local behavior. A live session, authorization for a production release, operator verification, renewed outbound polling and acceptance of a subsequent legitimate message are separate release checks. No customer message is part of testing.
