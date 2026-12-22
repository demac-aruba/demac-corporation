# Independent review of ERP tab navigation

The session reviewer agent did not implement the reviewed changes. The primary
agent implemented session continuity, with separate contributors for route returns
and the exported-site test. Review covered the [task](../tasks/erp-tab-navigation-20261222.md)
against base f132c4d, including the session and principal readers, worker, AuthProvider,
AuthGate, login, sidebar permissions, QuickBooks, monitoring and test consumers.

## Findings and resolution

- A local storage quota failure during token renewal originally invalidated the other
  tabs. Shared denial now requires a credential or permission rejection. A browser
  regression confirms a failed local write leaves the original tab usable.
- Six fixtures seeded an old untagged session on every reload. They now preserve the
  session the application has already validated. All assertions remain in place.
- The recruitment network audit recorded a pending worker request on an ordinary
  page load. Now only a requesting tab starts the worker and the export test asserts
  zero worker requests before the new tab. The same workflow observed a WebKit
  reload before a note was confirmed. Require the update response and saved paragraph
  before reloading and verify the paragraph again afterwards.
- The worker is origin-scoped. Only reviewed scripts should run on that origin.
  See the [decision](../adrs/erp-tab-navigation-20261222.md) for the trust boundary.

## Evidence

- ERP Next typecheck and commercial export passed, including the prebuild tests.
  The monitor browser test initially used an export without its feature flag.
  Rebuilding with the monitor enabled and rerunning passed.
- Login destinations covered all nine roles with commercial features on and off.
  Unknown paths, nonlocal returns, duplicated destinations, mismatched shortcuts,
  unauthorized pages and non-owner QuickBooks returns fail closed.
- The session harness passed 41 transport checks and 25 Chromium groups, including
  delayed profile checks, denied and inactive accounts, network retry, account changes,
  no provider, disabled worker, public pages, last-tab closure and payment recovery.
- The exported ERP browser test used a synthetic profile and the real sidebar href
  in a new tab without an opener. Employees kept an unsaved calendar note while
  Invoices and Create Invoice opened after one password exchange. A separate browser
  context required a new login. Logout locked all related tabs and survived reload.
- Field security, the commercial and practice browser suites, 12 performance client
  tests, Firebase validation, edited script syntax and whitespace checks passed.
  The independent reviewer also verified cross-tab renewal failures and late replies.

## Decision

Pass for branch review with follow-up. The owner must approve production release.
Local browser coverage used Chromium and simulated services. GitHub Actions also passed
the 25 session groups on WebKit. The recruitment integration job failed before running
the browser because Playwright 1.58.2 does not support the rolling Ubuntu 26.04 image.
Pin only that job to Ubuntu 24.04 and rerun unchanged checks. Native browser context
menus, physical devices, live credentials and production are outside this run.
The reviewer observed a successful middle-click but could not reproduce the gesture
consistently in headless Chromium. The repeatable check opens the actual link in a separate tab.
Recheck on the deployed origin after approval. No production data or permissions changed.
