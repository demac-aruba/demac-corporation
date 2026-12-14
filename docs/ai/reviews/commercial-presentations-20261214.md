# Mixed presentations and transfers

## Focused adversarial self-review

This focused pass is by the implementation author. See the
[acceptance record](../tasks/commercial-presentations-20261214.md) for scope, owners
and rules. The combined commercial release review governs any production decision.

| Risk | Verification or correction |
| --- | --- |
| A second presentation could overwrite the pricing rule or claim another SKU. | Validate the explicit link, identity and policy. Plan a single catalog write and reject stale versions, mismatched terms or repeated sizes. |
| The same total metres can hide a shipment of the wrong size. | Keep the supplier line ID and its own receipt balance. Reject half a roll or an incomplete box even when the aggregate quantity could cover it. |
| Later transfer lines could overwrite earlier balances. | Stage each mutation against the prior result, persist stock once per item, and record each movement separately. Test a mix of two equal lengths, a third roll and loose stock. |
| Two workers could dispatch the same rolls. | Race two transfer transactions under the emulator. Exactly one succeeded. A changed actor, roll selection or assigned pickup person cannot reuse the same roll request. |
| A partial scanner submission could silently confirm the remaining rolls. | Require matching individual lines for each leg of a new transfer. Test omitted lines, altered quantities, cancellations and retries. |

## Independent follow-up on package valuation

The inventory incident reviewer identified a loss of precision when multiplying
rounded unit costs for a physical movement. At Afl 50 per 10,000 pieces this could
have doubled the provision. The correction values the physical issue using the
full pack amount and a transactional rounding position. Three separate pieces of
an Afl 10 pack receive 333, 334 and 333 cents even across a partial receipt. A
10,000-piece pack totals 5,000 cents across separate issues. The reviewer
independently checked both cases under concurrent requests. The form discloses
rounding and the use of the latest confirmed receipt for physical replacement.
Historical movements and the agreed reference for customer pricing are preserved.

## Evidence

- Functions focused suites cover supplier bills, physical receipts and transfers.
  The isolated Firestore workflow bought two 50 m rolls and a 100 m roll plus
  two boxes of six pieces and a box of ten. Six separate receipts populated the
  warehouse. A single dispatch of 200 m and five pieces left 17 pieces at source.
  The destination received all three original roll IDs and five pieces. The eight
  movement records generated a single Afl 15.50 dispatch provision for the pieces.
- ERP supplier model tests cover explicit links and package size validation.
  Isolated Chromium exercises covered switching the catalog reference and adding a
  box of 12 at 1440 and 410 px. A 100 m and 50 m roll on one dispatch were picked
  up and confirmed at 1550 and 410 px. Synthetic fixtures only.
- ERP Next type checking passed. The inventory browser harness warned about the
  separate root Expo base tsconfig. The production build, Firebase validation and
  broader integration review are recorded centrally.

## Remaining constraints

Keep activation gated. Confirm representative packaging, sales policy and cost
rounding with Finance before cutover. Purchased boxes become loose pieces on receipt.
Roll labels remain essential for custody. One customer sale line per selected roll
and a maximum of 100 lines per dispatch remain in effect.
