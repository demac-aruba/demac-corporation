# Independent review · ERP Next visual audit · 29 December 2026

## Scope and boundaries
The reviewer did not author the implementation. The review covered shell and workspace styles, component changes, all confirmation callers and the associated browser tests. Special attention went to mobile account creation, keyboard use, permission changes, asynchronous responses, duplicate submissions, payments, scheduling and communications. The existing authority checks, identities, request bodies, server-side validation, warning strings and recovery paths are preserved. The browser remains responsible for the unload warning. No backend, data, rules, providers, Legacy or dependencies changed.

## Findings and verification
- Escape in the overtime confirmation could also close the underlying booking drawer. Both capturing handlers now leave the active dialog alone. The booking browser test dismisses the dialog and checks for zero writes before approving.
- A pending WhatsApp confirmation could outlive management access. The previous decision is aborted when the view, account or capability changes. A stale asynchronous callback cannot request consent on behalf of a new identity.
- The independent re-review found both issues addressed, with no outstanding blocking findings. The test for the historical finance client still uses the historical browser prompt. Current-client tests use the visible ERP dialog and preserve business assertions.
- Local Chromium with the actual dispatch control and synthetic transport verified loss of permission, replacement of the account, stale callbacks, Escape, focus return, cancellation, navigation, unmount, the optional reason input and exactly one request for each explicit approval. The initial detail layout checks passed at 390, 1366 and 1440 px. Git diff whitespace checks passed.

## Follow-up checks
- Switching from support back to a past appointment now retains the warning acknowledgement. The independent follow-up review also confirmed a separate historical support checkbox remains mandatory. The historical support and full booking browser checks passed after adapting to the themed warning.
- The Careers emulator and dwelling browser drivers use the same visible controls. No service logic changed. Local testing with synthetic input confirmed Cancel and Escape preserve the vacancy title, and only approval navigates away.
- All 159 pixels of the Create secure account button stayed inside the panel at 360, 390, 430, 480, 600 and 1440 px in both themes. The search palette had 18 icons for 18 results and no zero-count notification badge. The isolated Add-on Performance browser test passed history, filters, access, retry, dark and mobile checks.
- The follow-up sweep also identified two remaining 7 px labels in Reports and Executive AI. They now use the shared secondary text scale.

## Release conditions
The owner approved publishing only after validation. Record the final export, visual comparison, targeted browser results and required CI outcomes on the pull request before merging. Do not use production writes as a smoke test. Main residual risk is highly variable content or browser-specific focus and text rendering. Recovery is frontend-only rollback to the prior Vercel release.
