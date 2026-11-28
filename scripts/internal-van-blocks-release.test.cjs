"use strict";
const test = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");
const { applyHunks, targets } = require("./internal-van-blocks-release.cjs");
const patch =
  "diff --git a/functions/booking.js b/functions/booking.js\n--- a/functions/booking.js\n+++ b/functions/booking.js\n@@ -1,3 +1,3 @@\n first\n-old\n+new\n third\n";
test("apply only the reviewed hunk and preserve live-only behavior", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "van-blocks-release-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "booking.js");
  fs.writeFileSync(file, "first\nold\nthird\nlive-only\n");
  // The fixture includes trailing context (no implied end-of-file match).
  const bounded = patch.replace("@@ -1,3 +1,3 @@", "@@ -2,3 +2,3 @@");
  fs.writeFileSync(file, "live-only\nfirst\nold\nthird\n");
  applyHunks(dir, bounded, "booking.js");
  assert.equal(fs.readFileSync(file, "utf8"), "live-only\nfirst\nnew\nthird\n");
  assert.throws(() => applyHunks(dir, bounded, "booking.js"), /conflicts/);
});
test("all readers precede Office; notify, payroll and payment functions excluded", () => {
  assert.deepEqual(Object.keys(targets), [
    "processCustomerAgentInbound",
    "processCustomerAgentReactivation",
    "projectAuthority",
    "officeBookingAuthority",
  ]);
});
