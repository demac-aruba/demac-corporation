# Review of invoice and estimate entry

## Independent review

A separate reviewer inspected the ERP Next changes against d703b73, including the new files, directory reads, CRM creation, authentication, editor, guarded submission and test adapters. The scope is the existing live web module. Protected catalog pricing and booking authority rules remain in force.

## Findings and actions

- Resolve the appointment customer and property from their source IDs and reject missing or mismatched records. Allow the operator to refresh a changed closeout before retrying.
- Preserve permission retry after opening the form. A second click on Review or a held key must not issue the newly reviewed document.
- Invalidate a consumed creation shortcut in the static router cache. Check repeated opens and return to the register without losing input or requesting a second permission read.
- Scope directory caches to session and identity. Query only the selected customer's properties. Invalidate a previous quote when a line or other form input changes.

## Decision

Independent review approved the fixes. Release requires a successful final export, the browser regressions and the applicable repository checks. Include the previous deployment as a rollback option. The estimate validity date remains optional. Due on delivery records payment terms without starting calendar aging from an assumed delivery date. The explicit draft is local to this tab. A CRM property saved from the editor persists even if the document is canceled. Retain all existing production restrictions on the isolated test harness.
