# Van weekly schedule effective dates

**Review mode.** Independent review by a reviewer outside the implementation group. The reviewer exercised additional browser fixtures against the actual editor and ran the live scheduling acceptance suite, a whitespace/diff check and 97 backend tests including historical and current availability, work-order calculations and technician schedules. Scope covers OPS-VAN-PROFILE-003, the existing Firestore document, and the ERP, Legacy and Firebase readers.

| Finding | Resolution and evidence |
| --- | --- |
| A stale or previously installed client could replace the baseline or erase the version list. | Firestore accepts a single authenticated, append-only update with a current or future Aruba date. Emulator rejects old masked and replacement writes, drops and mutations of prior entries, unauthorized changes and forged attribution. |
| An unconfigured or disabled legacy Van could unexpectedly acquire a historical Monday. | Independent browser tests for both cases, including an opaque document ID. Reload preserved the prior baseline, original ID and existing metadata. |
| Moving the edit flow out of Legacy could remove the ability to disable a weekly partial day. | The canonical editor supports dated deactivation and later reactivation. Integration tests verify both operations. |
| Two operators, a retried request or a later correction could invalidate the date history. | Desktop and mobile browser scenarios exercise conditional REST updates, preservation of distinct future dates, stale same-date refusal, explicit replacement and no-op retry. |
| A revised grid could hide a previously booked afternoon or a retained 11:30 reservation. | Scheduling and capacity regressions exercise previously reserved slots and saved capacity endpoints. For legacy orders lacking recorded slot ownership, ambiguous slots remain reserved to prevent double-booking. The schedule writer never rewrites work orders or appointments. |
| An archived Van profile can still be the stored identity for the active lane's schedule. | Resolve the stored Van ID against the original fleet records while keeping the physical document and baseline intact during save. |

## Local verification

- ERP Next typecheck, production build (including prebuild acceptance suites), dated scheduling and workforce/payroll acceptance. Synthetic December and January projections were checked after reload. The authorized save was the only document write.
- Chromium with synthetic REST responses, 1440 px and 390 px. Actual editor, Firestore wire shape, Scheduling and Payroll. Dynamic fleet and roster regressions exercised separately.
- Firestore emulator, loopback demo project. `functions/vanRosterAuthority.emulator.test.cjs` covers access, actor identity, rejection of a backdated entry, record replacement, deletion and changes to previous versions. A real REST masked create with `currentDocument.exists=false` also passed.
- Functions Firebase validation, booking authority, transactional WhatsApp, manual capacity moves/consent and work-order calculations, plus isolated Firestore movement tests. Communication tests use synthetic data.
- Legacy Expo typecheck and `npm run build:web -- --max-workers 1`. The unrestricted parallel export exhausted local memory. The single-worker export completed including production prehooks. Legacy remains a date-aware reader and directs connected users to the canonical editor.

## CI runner compatibility

The first PR run failed in the installation step of three existing browser jobs (technician session, WhatsApp monitor and project budget). Their pinned Playwright versions do not support the Ubuntu 26.04 runner selected by `ubuntu-latest`. The browser jobs use Ubuntu 24.04, matching the existing ERP and roster browser jobs. Test commands, assertions, dependencies and production jobs were preserved.

## Release decision

Source reviewed for a feature branch. Operations must approve publication to production. Roll out the dated consumers, the rules guard and the editor in the sequence described in the [decision](../adr/20261205-van-weekly-schedule-effective-date.md). After publication, refresh clients before use. The implementation preserves history available at the time of adoption; there is no reconstruction of prior configuration changes for which no record exists. This change does not write any live fleet setting.
