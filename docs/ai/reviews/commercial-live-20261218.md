# Commercial opening review · 18 December 2026

## Independent review

The implementation team changed ERP Next and Firebase commerce on feature/commercial-erp-integration-en. A separate read-only reviewer examined numbering, booking and agent callers, roles, data boundaries, stock and recovery. See the [task and rule map](../tasks/commercial-live-20261218.md).

## Findings and disposition

- An absent global reservation policy blocked stock operations on issued invoices. Older customer workers can release agent reservations without consulting the policy. Resolved by keeping invoice holds private to the invoice writer and allowing manual release there only in the absence of a configured policy. Explicit restrictions, physical stock and valuation remain shared. Firestore denies direct access. Recheck older writers before any future activation of agent reservations.
- The annual counter could restart in January. A continuous cursor and a consistency check now protect each series across years and reject occupied IDs. Identical requests share one result. The API ignores client-supplied numbering.
- A login return path must stay internal. The allowlist checks the existing route permissions. Technician access and supplier and catalog privileges are unchanged. The administrator exercise is outside the live menu.

## Evidence and decision

The reviewer passed 97 backend and 51 UI model checks and independently exercised a new synthetic workspace without stock or policy. Five concurrent payment attempts with one request identity recorded a single receipt. An out-of-stock hold failed and a purchase receipt allowed reserve and delivery with one private hold. The implementation team passed the enabled production build, 222 native tests and 23 QuickBooks regression tests. The first-series availability and active administrator checks used read-only production queries.

Pass with operational follow-up. Require passing PR checks and the enabled browser export before release. Keep rollout evidence with the PR. No real customer issuance, collection, delivery, opening entries, bank instruction, or historical comparison is part of automated verification. Finance needs to verify physical counts, opening balances and item-specific allocation settings. Missing allocation evidence stays pending and can prevent discounts. Existing stored values, CSV vocabulary and some backend validation messages retain their original language.
