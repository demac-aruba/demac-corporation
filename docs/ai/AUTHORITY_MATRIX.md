# Authority Matrix

Authority means the component allowed to decide and persist truth. UI state, AI output,
provider callbacks, and cached projections are never authority by themselves.

| Domain | Authoritative source/service | Allowed callers | Required controls |
| --- | --- | --- | --- |
| Identity and roles | Firebase Auth plus governed user/role records | Authenticated clients; admin functions | Token verification, server-side role checks, least privilege, audit |
| Customer identity | Canonical `Customer` record through CRM/domain services | Authorized office/operations flows | Stable ID, duplicate detection, merge/alias audit |
| Internal customer alerts | `customerAlerts` with private child events/exceptions, through Office Booking Authority | Active admin, office and supervisor | Canonical owner, optional normalized phone/address evidence, unit-aware matching, version/retry audit and reasoned new-occupant exception; no customer, scheduling, payment or notification writes |
| Property identity | Canonical `Property` record linked to its Customer | Authorized CRM and scheduling flows | Stable ID, preserved history, no embedded duplicate identity |
| Property-contained dwellings/areas (preview) | Child subcollections of canonical `properties`, through existing Office Booking Authority; assigned on-site area/equipment creation through Field Authority | Authorized office or assigned Field commands | Full Customer/Property/Dwelling/Area/Equipment chain, stable IDs, container-local codes, transaction/version/retry audit; no automatic classification of historical records |
| Contact identity | Canonical `Contact` record | Authorized CRM and communication flows | Stable ID, deduplication, consent and audit |
| Contact-to-Property responsibility | `contactPropertyAssignments` | Authorized CRM/communication flows | Explicit role/responsibility and effective configuration |
| Scheduling and capacity | Booking Authority and approved canonical company/calendar/capacity settings | Office tools, ERP Next, allowlisted AI tool | Commit-time revalidation, conflict prevention, idempotency |
| Internal van blocks | Office Booking Authority, using the existing per-spot identifiers in `bookingCapacityLocks` | Active provisioned scheduling staff | Atomic create/release, grouped audit record, idempotent retry and exclusive capacity across booking paths |
| Booking visit references (pending approved release) | `appointments.visitReferences`, atomically created by Booking Authority and edited through authenticated `bookingVisitReferences` | Active provisioned office schedulers write; current-day assigned Field roles read through canonical Work Order authorization | Optional notes/GPS/ordered private files, per-file explanations, upload ownership, version/idempotency/audit. `bookingReferenceUploads` is private staging/retention metadata; `whatsappOutboundDispatchLocks` is transport coordination. Existing WhatsApp queue owns delivery; neither collection is a new booking or notification authority. |
| Shared Project planning and booking links | `projectRecords` through authenticated `projectAuthority`; Booking Authority atomically appends shared Project links. For historical capacity adjustment, `projectAuthority` authenticates/orchestrates and delegates the mutation to its internal `bookingProjectHistoricalCapacity` service, which owns the atomic Appointment/Work Order/lock/Project transaction | Super Admin, Operations and Project Manager manage; Finance reads planning; Office Operator may read a scheduling-only projection and book an existing published Project through Booking Authority | Fresh provisioned roles, distinct scheduling vs planning permissions, canonical CRM/link validation, optimistic version, number/booking claims, explicit dry-run import, planning audit. Office Operators may register previously unscheduled past work against a published, schedulable Project through acknowledged Booking Authority backdating, but cannot save Project planning or adjust/replace an already recorded historical Project booking. Historical single-Van Project slot adjustment preserves the Appointment/Work Order identity and changes only canonical capacity locks plus the linked Project assignment in one Booking Authority transaction, with request audit, local finance/Field evidence checks and explicit no-billing attestation; it never writes technician actual hours. The old cancel/replacement path remains available only to recover a booking already cancelled, with fresh Field/commercial/claim checks and no-billing attestation; the UI does not initiate cancellation for a new correction. No Field/payroll/financial actuals authority. Browser records remain unpublished until explicit import. |
| Internal operational Task lifecycle | `taskRecords` plus append-only `taskEvents`, with mutations through authenticated `taskTrackerApi` | Super Admin, Operations and Project Manager administer; assigned Office Operator executes own Task | Canonical `staffProfiles` assignee, server-side role/staff checks, optimistic version, terminal transitions, audit, fail-closed `backendEnabled`; no Appointment/Work Order/Scheduling effect |
| Task evidence | Task attachment metadata on canonical `taskRecords`; private bytes under Firebase Storage `task-evidence/` via `taskTrackerAttachments` | Same authorized Task actor; manager or assigned Office Operator | Authenticated private read/write, no public URL, approved file types, 20 MB limit, version check, orphan cleanup on failed metadata commit |
| Work-order lifecycle | Work-order application service | Assigned/authorized roles | Valid transitions, evidence rules, actor/time audit |
| Physical field execution | Field Operations Authority over `workVisits`, Visit Assets, Work Interventions and governed child records | Current assigned field roles through authenticated commands | Complete linear visit chain, transaction-scoped assignment, optimistic version, idempotency and append-only audit |
| Professional Report readiness | Read-only projection derived by Field Operations Authority from canonical field truth | Assigned field readers and authorized office readers | No independent persistence or editorial state; fail closed on identity/reconciliation/report contradictions |
| Field commercial sale lines | Field Operations Authority over `fieldSaleLines`, using canonical `services` Product identity and Pricing Authority snapshots | Current accountable field roles through authenticated commands; customer decision captured as immutable `FieldApproval` evidence | Catalog identity/price are server-owned, exact retry and optimistic version are mandatory, non-catalog remains unpriced for Office Review, and no Inventory/Billing effect is implied |
| Customer and Equipment Field histories | Read-only projections from canonical Work Visits, Work Interventions, Field Findings and Field Sale Lines | Assigned Field readers through the already-authorized Work Order job context | Customer identity must match the assigned job; every child resolves to its canonical visit/intervention/asset; no independently writable history store |
| Field equipment QR identification | Field Operations Authority validating the presented QR against the canonical `equipmentSystems` record inside the assigned active Work Visit transaction | Current assigned roles with server-projected `asset.add`; ERP Next may only select from the assignment-scoped equipment projection | QR is optional and identification-only; exact Customer/Property/Asset identity, active equipment, current visit and canonical QR must match; QR never creates or reassigns an Asset |
| Field-to-Inventory handoff candidate | Immutable `fieldInventoryHandoffs` emitted transactionally by Field Operations only when Office Review approves a frozen revision containing sold catalog Products | Authorized Office Review approval boundary; later consumption belongs exclusively to Inventory Authority | Exact review/revision/Work Order/Customer/Property/Visit/Sale Line identity, deterministic replay, explicit source-location or quantity blockers, and zero stock/movement effects until Inventory Authority acts |
| Field-to-Billing candidate | Immutable `fieldBillingCandidates` emitted transactionally by Field Operations when Office Review approves frozen completed interventions or Field Sale Lines | Authorized Office Review approval boundary; later pricing resolution, invoicing and accounting belong to their existing authorities | Exact review/revision/Work Order/Customer/Property/Visit/source-line identity, deterministic replay, explicit missing-price/mixed-currency blockers, and zero invoice/QBO effects |
| Field offline transport | User-scoped browser IndexedDB cache, version-linked drafts and exact-payload outbox; never an authoritative source | Authenticated ERP Next Field client only | No tokens stored; cached reads are visibly stale/read-only; queued writes retain the original request ID, never render as committed, and authoritative conflicts block instead of overwrite |
| Office Review lifecycle | Field Operations Authority over `fieldOfficeReviews` and immutable `fieldOfficeReviewRevisions` | Accountable lead may submit; authorized Office/Operations roles may review | Server-derived readiness, one review per Work Order, immutable revisions, exact retry, approval lock, atomic audit and no implicit customer delivery |
| Pricing and service duration | Approved company rule/settings hierarchy | Read consumers; authorized settings editor | Rule version, effective date, no AI invention |
| Employee master identity | `staffProfiles` | Authorized workforce/admin flows | Firebase users remain authentication identities, never a duplicate employee master |
| Regular Van crew and Van vehicle profile | `vans`; embedded effective crew history for dated readers | Atomic regular-crew command through Office Booking Authority; authorized profile flows retain vehicle-only edits | Van owns responsible driver, regular helper, optional third helper; employee `primaryVanId` and linked `users.vanId` are compatibility metadata; no simultaneous regular assignment; planned booking links update atomically and recorded execution/payroll remains untouched. Proposed rollout: ADR-20261026-atomic-van-roster |
| Van maintenance / repair history | `vanMaintenanceLogs` plus current service milestone projection on `vans` | Authorized operations/scheduling flows | Additive history, stable Van identity, no duplicate maintenance source |
| Dated staff unavailability | `staffAbsences` | Authorized workforce/operations flows | Vacation, sickness, and one-off dated ranges only |
| Van-assigned technical recurring schedule | `vanHalfDaySchedules` for the Van/team plus company calendar | Active operations roles via Office Booking Authority, pending release | Preserve the original rule and append effective work windows. Assigned technical staff inherit the dated Van rule. |
| Individual recurring employee schedule | `employeePayrollSettings` | Authorized workforce/payroll flows | Office/non-technical employees and technical employees with no canonical Van assignment only; payroll permission boundary, effective versions, employee linkage; Van assignment takes precedence for technical staff |
| Explicit daily attendance/payroll exception | `employeeTimesheets`, interpreted against the canonical resolved employee schedule | Authorized payroll-sensitive Employees/Payroll flows | Deterministic employee/date ID, overtime on net daily work, classified remaining shortfalls, schedule snapshot, actor/time audit, payroll-only Firestore access |
| Manual employee bonus inputs | Existing `employeePayrollSettings/{owner}.payrollAdjustments` array; Legacy contract retained | Payroll-authorized Employees/Bonuses; Finance consumes the same entries | Canonical/unique legacy identity resolution, 27–26 period, explicit Afl. amount and concept, stable request ID, version-checked field patch, edit/delete history with reason, actor and before/after values; existing payroll-only Firestore rules. Monetary bonuses never alter hours or calculate statutory payroll |
| Salary advance inputs | Existing `employeePayrollSettings` documents with `recordType=salaryAdvance` | Payroll-authorized Employees editor; Employees/Finance report consumers | Existing payrollRole rules, inclusive employment overlap for new and moved advances, web batchGet/commit with document version for corrections, required reason and atomic history, retained voids excluded from totals, no automatic deduction |
| Temporary crew override | `dailyVanAssignments` | Authorized operations/scheduling flows | Date-scoped driver/helper/optional third helper; no simultaneous dated assignment; does not rewrite regular crew ownership |
| Commercial Product / Service catalog | `services`, with candidate Office facade write commands | Existing admin/office/supervisor roles; admin/supervisor deletion | Snapshot CAS, fresh authorization, exact retry/audit, booking-code claims and retired-ID protection; direct-write closure requires coordinated cutover |
| Sellable Product stock | `commercialProductStock`, including location balances | Warehouse/authorized work-order flows through Firebase `inventoryAuthority` for transactional operations | Atomic validated balance updates, stable Product/location identity, reconciliation and audit |
| Material / consumable stock | `warehouseInventory`, including location balances | Warehouse/authorized work-order flows through Firebase `inventoryAuthority` for transactional operations | Atomic validated balance updates, stable item/location identity, reconciliation and audit |
| Tool catalog | `toolCatalog` | Authorized catalog and warehouse flows | One canonical Tool catalog; no location-specific duplicate catalogs |
| Physical Tool assets | `vanToolAssets`, supporting Warehouse, Office, and Van locations | Authorized warehouse/custody flows through governed operations | Stable asset/location identity, custody validation, reconciliation and audit |
| Inventory transfer workflow / custody state | `inventoryTransfers` | Authorized warehouse/custody flows | Workflow state only; never treated as canonical stock balance or another ledger |
| Inventory physical-movement audit | Immutable `inventoryMovements` | Firebase `inventoryAuthority` and authorized audit/reconciliation readers | Append-only audit evidence; never treated as canonical balance authority |
| Operational finance records | DEMAC ERP governed operational workflows | Finance roles and verified integrations | Operational traceability; no competing accounting balances or books |
| Accounting books | QuickBooks Online, the planned/official accounting system of record, through a governed integration | Authorized finance integration | No parallel accounting engine, duplicate official numbering authority, or competing reconstruction of QBO history |
| QuickBooks catalog comparison (owner-only reads enabled 2026-10-14) | QBO customer/item/account identities and existing ERP CRM/services; transient comparison only | Designated active owner through the existing read-only boundary | Fixed realm/entities, bounded pages, shared OAuth lease, no inferred identity/absence; persistent confirmation belongs to the separate boundary below; see `adrs/quickbooks-catalog-20261014.md` |
| QuickBooks confirmed identity links (2026-10-19) | Private versioned references under `integrationPrivate/quickbooksProduction`; canonical clients/services and QBO remain authoritative | Designated active owner, fresh prepare and explicit confirmation through `quickbooksLinks` | One-to-one target claims, source/connection CAS, 5-minute observation, replay-safe confirm/revoke and immutable history; identity only, no financial send; see `adrs/quickbooks-confirmed-links-20261019.md` |
| WhatsApp operator reconnection (candidate) | Authenticated Firebase connection control plus the live wacli host | Existing sender checks the server-committed recovery time and connection generation on every eligible claim and send permit | One linked business account and one outbound queue. ERP office access and per-user delegation are checked by the control. See [recovery decision](adrs/20261207-whatsapp-operator-reconnect.md). |
| Transactional WhatsApp | Communication authority using canonical provider configuration; current default is `wacli` | Governed producers and the configured transport adapter | One queue/sender/contact model/notification authority; another provider such as Meta requires explicit canonical configuration |
| Optional schedule-change notice (pending release) | Office Booking Authority verifies the committed lifecycle event and the CRM directory. Transactional WhatsApp owns delivery. | The active Office operator who saved the change | Explicit per-contact selection, current phone and appointment rechecked, one receipt per appointment/change in `bookingIdempotency` and recipient snapshots in `whatsappOutboundQueue`. A manual provisional notice cannot confirm a hold. |
| Operational message copy (pending approved release) | Existing `businessSettings/whatsapp` configuration; child `messageCopy/{templateId}_{language}` with immutable history/receipts | Active administrators through authenticated `messageCopySettings`; transactional producers read validated copy | Version/idempotency-checked configuration only. Operational details, recipient eligibility, queue/sender authority and already queued text remain unchanged. Browser subcollection access stays denied. |
| AI actions | Allowlists and domain tools | Approved agent runtimes | Risk tier, explicit approval where required, bounded inputs, audit |
| External provider state | Provider adapter, translated into canonical records | Verified webhook/poll workers | Signature/auth verification, replay protection, raw-event trace ID |

## Conflict rule

When two sources disagree, do not use recency alone. Prefer the designated authority,
record the discrepancy, and require reconciliation before a high-impact write.

## Task Tracker boundary

- Task Tracker owns internal operational follow-up only. `taskRecords` and `taskEvents` do not
  reserve company capacity, create Appointments or Work Orders, move Schedule cards, change route
  availability, or become input to Booking Authority unless a future explicitly approved architecture
  decision defines a governed handoff.
- The assignee is always an existing canonical `staffProfiles` identity. Name and phone values on a
  Task are historical snapshots, not another employee directory or authorization source.
- `taskTrackerApi` is the authenticated mutation authority. Manager roles may create/administer Tasks;
  an Office Operator may execute only the Task assigned to its provisioned canonical `staffId`.
  Optimistic versions reject stale writes and terminal Tasks cannot be reopened by ordinary mutation.
- Task evidence metadata remains on the Task. File bytes are private Firebase Storage objects reached
  only through `taskTrackerAttachments`; no direct/public download URL is authoritative or required.
- Reminder planning belongs to Task Tracker, but message delivery remains exclusively owned by the
  existing transactional WhatsApp authority through `whatsappOutboundQueue`. Deterministic reminder
  identifiers prevent Task Tracker from creating the same scheduled reminder repeatedly.
- `businessSettings/task-tracker.backendEnabled` is the fail-closed activation gate. It is not a
  normal UI setting. Production activation/deployment remains a human-approved rollout action.

## Van crew boundary

- A regular field assignment is written on the canonical `vans` document, not independently
  on an employee profile. Employee, Technician and Scheduling screens may project that relationship.
- `responsibleStaffId`, `regularHelperId`, and optional `additionalHelperId` are mutually exclusive
  positions within one Van. `technicianIds` is a compatibility/derived projection of those slots.
- `dailyVanAssignments` may replace those positions for one date. Once that date is over or the
  override is removed, regular Van crew resolves again without rewriting the Van profile.
- A person must not resolve onto two Vans on the same date. Regular and dated writes validate this
  before persistence.
- New Van profiles begin out of service and therefore do not silently expand booking capacity.

## Employee recurring schedule boundary

- A technical employee who is part of a canonical regular Van crew resolves recurring schedule
  authority from that Van/team. `vanHalfDaySchedules` controls the Van partial-day window and an
  employee-level payroll schedule must not override it.
- A technical employee who is not assigned to any canonical Van may use the existing
  `employeePayrollSettings` authority for an effective individual schedule, using the same
  versioning, worked-hour and payroll controls as other individual employee schedules.
- Assigning that employee to a Van immediately makes the Van/team schedule authoritative for active
  resolution without deleting the employee's versioned individual schedule history. Removing the
  employee from all Vans makes the applicable individual schedule active again.
- The supported Employee Profile write flow revalidates canonical Van membership before saving an
  individual technical schedule. Domain writes also require explicit confirmation that no Van owns
  that schedule; omission defaults to rejection.
- Sunday remains a protected company closure regardless of individual or Van schedule authority.

## Workforce attendance boundary

- `employeeTimesheets` is not a second recurring schedule authority. Explicit daily records
  are interpreted against the employee schedule resolved from the existing schedule authorities.
- A payroll-sensitive operator may explicitly adjust the regular shift window for one
  attendance date using `attendanceShiftOverride`, retaining canonical/saved regular minutes
  and paid-free entitlement. This dated attendance decision does not change recurring schedule
  authority. The snapshot includes `scheduledEndDayOffset`; an increasing
  `attendanceShiftRevision` protects it from older web writers.
- For scheduled days with actual clocks, Employee Calendar and the attendance writer use
  `calculateAttendancePay` on unique net minutes. Schedule-window diagnostics alone never
  grant automatic overtime. Work Order completion reconciles new time in its transaction.
  Payroll reads posted minute amounts. Recalculating a saved day requires explicit action,
  a reason and the existing payroll-sensitive before/after history.
- Normal scheduled attendance remains synthesized and is not materialized as a daily record.
- `staffAbsences` remains the dated full-day/operational unavailability authority. A partial
  late arrival, early departure, or extended break is stored on the explicit daily timesheet
  so separate payroll treatment can be preserved without inventing another absence collection.
- Schedule snapshot fields on a timesheet are audit evidence for the calculation used when
  that explicit record was edited; they do not supersede canonical schedule history.

## Inventory boundary

Warehouse, Office, and Vans are locations, not separate Product, Consumable, Material, or
Tool catalogs. Canonical balances remain on `commercialProductStock`, `warehouseInventory`,
and the applicable physical Tool asset records. Firebase `inventoryAuthority` is the
authenticated transactional operation boundary that validates and applies inventory
operations; it is not another catalog, stock ledger, or balance authority. No agent may
introduce a second Product, Consumable, Material, or Tool authority without an explicitly
approved architecture decision and human approval for the new source-of-truth boundary.

## Identity and communication history constraints

- Historical recipient snapshots record what was sent to whom at that time. Later Contact
  or `contactPropertyAssignments` changes must not rewrite those snapshots.
- Legacy embedded property contacts are compatibility fallback only. They must not become
  a second canonical Customer, Property, Contact, or communication-responsibility model.
- Browser/localStorage and `browser-*` operational records are preview, compatibility, and
  non-canonical unless a specific approved architecture document explicitly designates a
  particular record as canonical.
- Booking Authority is the commit-time scheduling authority. Suggestions, rendered agenda
  state, caches, browser models, and AI output may not commit around it.
- No agent may introduce another WhatsApp queue, sender, contact model, or notification
  authority without an approved architecture decision and explicit human approval for the
  new source-of-truth boundary.

## Accounting boundary

**Short references proposed 2026-12-22.** The same gated writer assigns the full invoice or estimate number during issuance. Registers, Payments, print, PDF and WhatsApp consume the persisted identifier, including historical numbers. A preview never reserves a number. The business date remains authoritative for reporting. See the [transition and recovery plan](adrs/demac-native-commerce-20261207.md#short-commercial-references--22-december-2026).

**Live opening approved 2026-12-18.** The existing commercial writer owns new DEMAC Invoices and Estimates with continuous suffixes and transaction-private invoice holds. Booking keeps appointment receipts, Inventory keeps physical balances and movements, and external history remains with the accountant. The separate exercise store has no live authority. See [opening decision](adrs/demac-native-commerce-20261207.md#approved-live-opening--18-december-2026).

**Decision of 2026-12-07.** DEMAC chose native estimates, invoices, inventory control and expenses with an accountant export. The prior rules below apply to historical QuickBooks records and until the native cutover. After activation DEMAC exclusively numbers new documents in its own series. The accountant controls entries in the external books. See [native commercial documents and accountant handoff](adrs/demac-native-commerce-20261207.md).

DEMAC ERP owns operational workflows. QuickBooks Online is the planned/official system of
record for accounting workflows. ERP may reference, synchronize, present, and initiate
governed workflows through the QuickBooks integration, but it must not become a competing
accounting engine.

Agents must not create inside DEMAC ERP:

- a parallel accounting engine or second accounting ledger/book of record;
- duplicate official invoice-numbering authority;
- duplicate official estimate-numbering authority;
- recreated historical QuickBooks accounting transactions as a competing source of truth; or
- independent accounting balances that compete with QuickBooks.

## Appointment operational charges (2026-10-10)

Under owner-approved `OPS-SCHED-CHARGES-001`, Booking Authority owns optional
`appointments.jobCharges` projections/final charge and append-only `chargeEvents`.
The existing `payments` collection holds office-recorded appointment receipts with
`source = appointment-operational`. They are operational evidence, not a parallel
accounting ledger, official invoice or bank reconciliation. QBO's authority is unchanged.
See [the decision](adrs/appointment-operational-charges-20261010.md).


### Appointment editing coordination (candidate 2026-10-12)

The existing Office facade owns private `appointments/{id}/chargeEditing/current`
coordination. It is not another finance authority or ledger. User + per-activation session +
generation token + server expiry fence each new mutation; `jobCharges.version` still
protects drafts. Direct client access remains denied by the existing fallback rules.
Frontend and backend must be released/recovered together; see
[the decision](adrs/appointment-finance-governance-20261012.md). No production activation
is implied by this document. Catalog governance uses the same facade and canonical services, with private coordination/audit subcollections; production activation requires the documented ERP/Legacy/rules and consumer cutover.

Native commercial cash distribution reads issued documents and the canonical linked receipts at one consistent report snapshot. Finance and authorized auditors may read it. Only Finance and privileged administrators may approve catalog policies or confirm missing invoice data with documented reasons. No payment or bank transfer is authored by this report.

The commercial catalog command coordinates the existing catalog writer with the private allocation-policy planner in a single Firestore transaction. It rechecks catalog- and finance-write privileges and versions inside the transaction. Public catalog reads contain sale information; invoice profit, cost and operating targets are finance-only.

The purchase calculator, catalog pricing and native invoice issuance read the same company sales-tax schedule. Finance defines marketing, profit, operating targets and replacement costs for each item. It cannot override the company tax rate through a catalog edit or when completing missing invoice allocations. Previously frozen invoice lines retain their historical rates.

Supplier invoice registration uses the commercial writer under the combined catalog/finance privilege. It coordinates the existing catalog, private pricing policy, acquisition document and duplicate reference/SKU claims. The inventory receipt writer posts the physical increase against the exact bill line, preserving its outstanding quantity. Physical counts and transfers remain under inventory authority. Movement valuation and bank-transfer evidence are private to the commercial workspace. The finance report reads those records and frozen invoice allocations. Confirming an executed transfer records the evidence in DEMAC only.

The 2026-12-14 commercial draft continues to use the gated commercial writer. The existing Office group records receipts on an approved estimate or an issued commercial invoice. Finance and privileged roles authorize discounts. Approved discounted estimates retain a private cost basis under the existing allocation path. An immutable canonical payment belongs to a single origin. Conversion resolves those payments through the bidirectional estimate and invoice link. The same transaction records the annual PAY counter, uniqueness claim, payment, document version, audit and retry result. No appointment ledger, bank, security rule or external accounting write is introduced.

The measured-stock extension keeps on-hand metres and roll identities in the existing product stock document. Only inventory counts and supplier receipts register new rolls. Existing authorized inventory commands move a whole remainder, or consume a measured quantity on a work order. The native commercial writer binds the selected roll to the invoice line and its existing sales reservation. A confirmed delivery records the deduction, movement and private valuation in one transaction. Private batch values stay under the commercial workspace. Catalog, van and customer views never require supplier costs. See the [commercial decision](adrs/demac-native-commerce-20261207.md).

### Commercial office controls · 2026-12-14 · gated draft

| Action | Authority and evidence | Access |
| --- | --- | --- |
| Issue a credit or record a completed refund | Commercial Workspace checks the current native invoice, numbered adjustments and original receipts in one transaction. A linked return requires the inspection movement, fulfillment and private cost event. Appointment balances remain with appointment finance. | Finance and privileged writers. Existing invoice readers see history. |
| Deduct damaged, missing, wasted or internally used stock, record a return, or attach a serial | Inventory Authority verifies active staff, counts, stock, reservations and references. An immutable inventory movement records the action. Per-movement control totals and optional serial history support validation. No payment or sales write. | Existing inventory roles under the commercial gate |
| Reconcile a period, check openings or simulate funding | Authorized reports read commercial records, stock, movements, payment and fulfillment evidence. Browser-only CSV comparisons and what-if amounts produce no bank instruction, opening entry or approval. | Finance, privileged roles and auditors, authorized again on every report page |

The [decision record](adrs/demac-native-commerce-20261207.md) describes the operating statement, opening comparison, treasury controls and activation sequence. There is no change to provider, technician, payroll or direct database permissions.

## Catalog and payment controls proposed on 19 December 2026

| Operation | Authority and evidence | Access |
| --- | --- | --- |
| Assign revenue to a product, service or Booking preset | Commercial Workspace verifies the active income account, identity and expected mapping version. The issued line stores the assignment. | Finance and privileged administrators |
| Change catalog selling prices or the BTU matrix | Catalog command compares the effective tariff. Firestore rules protect the shared matrix. | Administrators |
| Record one receipt across multiple invoices | Commercial Workspace validates one customer and all invoice balances. Numbered allocations belong to one command. Booking owns its own receipts. | Office and Finance may record. Finance reviews and voids all allocations together. |
| Review a direct collection or returned advance | Commercial Workspace checks the original receipt, linked evidence, versions, reason and actor. A completed return has its own number. | Finance and privileged administrators |
| Read a customer balance or match work order costs | CRM reads the customer's reconciled invoices. Operating Statement uses historical Inventory Authority records. Neither projection writes balances. | Existing commercial readers for balances and authorized reporting roles for costs |

### Commercial invoice revisions · 2026-12-22

Commercial Workspace verifies the same active Office selling role for `update_invoice` as for issuance and the Finance role for existing or proposed discounts. A revision checks native documents, payments, fulfillment and the private issue capture in one transaction. It stores the previous version under the document's revisions and the previous allocation under the private snapshot's revisions, then replaces the active invoice and capture. A revision does not advance a counter, collect payment or send a communication. Eligible replacement product lines follow the issue reservation policy below. Client availability flags are advisory. The WhatsApp queue remains the delivery authority.


### Scheduling issued invoices and holding products · 2026-12-29

- Commercial Workspace verifies the issued document, adjustment evidence, actor and native invoice identity. Only the existing stock authority reserves eligible WH-MAIN units, both at issue and during an explicit retry. The last stock check is informational. The fulfillment and warehouse balances govern actual reservations and deliveries.
- Office Booking Authority resolves approved service definitions, validates the CRM identities and locks the full allocation in the booking transaction. It binds the invoice through the existing booking idempotency and appointment invoice records. The board proposes possible starts. Only confirmation creates a visit.
- The primary work order owns scope and customer notifications. Support assignments are operational. The original invoice remains the sole payment and credit reference. Field instructions display current assignments separately from the saved notes. No new financial ledger or client-side write access is introduced.
- Booking Authority binds per-unit equipment origin to ordered invoice work at confirmation. It rebuilds dispatch descriptions from the current assignment when the visit moves. Field and internal van messages use that allocation for display only. They retain the existing billable scope, execution checks and customer communication owner. See [the allocation decision](adrs/invoice-van-work-20261230.md).
