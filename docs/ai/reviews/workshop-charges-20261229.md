# Independent review of workshop-only charges

The release reviewer was separate from the catalog, UI and scheduling implementers. The review covered the [task](../tasks/workshop-charges-20261229.md), catalog and price permissions, booking and Field projections, existing commercial flows and the inventory boundary. The baseline is the equipment-title fix in PR #692.

## Findings and corrections

| Severity | Issue | Correction and verification |
| --- | --- | --- |
| High | A workshop code could shadow the ID of an existing service. | Resolve real IDs first. The reviewer repeated 32 combinations of state, order, legacy or current service, name and code overlap. The existing ID and 90 minutes were preserved. |
| High | An emergency could accept a workshop ID under an ordinary preset. | Validate explicit service references in after-hours requests before writes. The reviewer reproduced the rejected mixed request. |
| High | A legacy offer could reference an ID assigned to workshop use after availability was checked. | Revalidate visit IDs from the transaction snapshot. The reviewer observed a slot conflict without a booking, work order or locks. |

## Verification and decision

The reviewer passed 103 focused cases and the diff check after correction. Builder checks include the real catalog UI with synthetic persistence, pricing permission denial, immutable mode, stale edits, duplicate claims, exact retry, two-hour installation with separate charges, and zero minutes on a subsequent price edit. Live customer appointments are excluded from testing.

Independent review passed. Release still requires green checks, explicit authorization and successful Office and Field deployments before creating the first workshop entry. Operations should maintain workshop records through ERP Next. A physical distinction between prepared and untreated stock remains outside this change.
