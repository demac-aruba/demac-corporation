# Task · physical losses, equipment identification and customer returns

## Scope, governance and acceptance

Deep Review. Continue Office inventory in ERP Next. COMM-NATIVE-001, COMM-SUPPLY-001,
INV-REPLACE-001, COMM-REPLACE-001 and OPS-CATALOG-001 apply. Inventory Authority retains
location balances, reservations and the immutable inventoryMovements audit. Finance retains
all private replacement and cost evidence. No access rule, provider, technician client,
historical migration or customer financial transaction changes.

- The authorized office can classify a non-billable quantity as damage, loss, waste or
  internal use with source, quantity, actor and reason. Keep reserved rolls and units safe.
  A delivered 8 m cut and 2 m of waste from 50 m leave 40 m. Do not add a second dispatch
  cost to units funded at pickup.
- Record an inspected return to the warehouse against the original delivery. Preserve
  original cost evidence, partial returns, exact cents and item identity. No automatic
  sales credit, customer payment or warranty assumption. Returned cuts are loose material.
- Permit a serial reference per received or delivered unit of equipment. Capture explicit
  warranty dates when documented. Check the serial and original movement on return.
  Serial evidence cannot create or relocate physical stock.
- Check provisioned roles, stale state, wrong references, over-returns, duplicate serials
  and requests, missing prices, retry and reconciliation. Verify focused Functions tests,
  isolated Firestore, ERP types and release build. Never use live data.

## Recovery

Enable both matching readers and writers together under the native commercial switches.
If interrupted retry the captured command. Pause new incidents if serial references, stock,
delivery or cost history disagree and reconcile from immutable movements before resuming.
