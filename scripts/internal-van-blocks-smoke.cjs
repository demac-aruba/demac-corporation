"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");
const { createRequire } = require("node:module");
const root = path.resolve(process.argv[2]);
const name = process.argv[3];
const load = createRequire(path.join(root, "package.json"));
assert.equal(
  typeof load(root)[name],
  "function",
  "Runtime entry point missing: " + name,
);
console.log("PASS: real bootstrap and " + name);
