# Independent review of installation extras

Separate review agents checked the [task](../tasks/installation-extras-20261229.md) against the ERP Next editor, commercial writer, catalog service definitions, Office scheduling and Field integrations. The release preparation uses the main versions of the reviewed files. Apply OPS-CATALOG-INSTALL-001 and the existing chart and inventory rules.

## Findings and verification

| Risk | Resolution and evidence |
| --- | --- |
| Changing floors retained a previous removal ID. | Clear the previous removal pick when changing floors. Exercise editing an existing sale. |
| A stale client might silently reduce a multiple-piece sale to one piece per AC. | Require an editor that understands the quantity ratio when revising such a record. Reject a stale update and verify that its historical quantities survive a subsequent authorized edit. |
| Included charges could become independent visits or lose their code. | Protect the timing mode across versioned edits and prohibit inconsistent flags and minutes. Exclude these charges from normal, legacy, emergency and Field work. Preserve active claims. |
| A quantity change could bypass pricing. | Exercise fractional and inconsistent ratios, review-bound amounts, separate catalog pricing and exact command replays. Keep normal bracket counts tied to units. |

The independent pass covered 325 focused cases, 56 combinations of size, support and location, 216 quantity combinations and four direct Field denials. It exercised estimate approval and idempotent conversion, revocation, competing versions and code claims using isolated data. The charge integration checks preserve the work order and the two or three existing slots after separately billing removal. No test changes live appointments or creates an invoice for a real customer.

## Release decision

Proceed only after final browser, type, build, transaction and deployment checks for the reviewed revision. The owner authorized release after successful verification. The added sales quantity capability requires the commercial writer as well as the web client. Operations must preserve server-side timing guards once included services exist. See the [release decision](../adrs/installation-extras-20261229.md).
