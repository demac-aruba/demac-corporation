// Apply this PR's reviewed hunks to each function's actual running package.
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { manifest } = require("./appointment-finance-release-audit.cjs");
const {
  safePaths,
  isolatedTestEnv,
  configHash,
} = require("./booking-dwelling-release.cjs");
const {
  validateAttendanceCandidate,
} = require("./employee-split-candidate.cjs");
const {
  createZip,
  retainZip,
  sourceVerifier,
} = require("./appointment-finance-transport.cjs");
const {
  verifyPrivateBucket,
  verifyInheritedPolicies,
} = require("./appointment-finance-prepare.cjs");
const { updateSource } = require("./appointment-finance-source-update.cjs");
const { verifyTraffic } = require("./appointment-finance-release.cjs");

const BASE = "32337f07d58322040976fa55e89651bd4c6234bf";
const PROJECT = "demac-corporation";
const BUCKET = "gcf-v2-sources-1053571783393-us-central1";
const REGION = "us-central1";
const shared = [
  "bookingCapacityAvailability.js",
  "bookingAuthoritySchedulingProvider.js",
  "bookingAuthorityAppointmentLifecycle.js",
];
const agent = {
  files: shared,
  tests: [
    "bookingAuthoritySchedulingProvider.test.js",
    "bookingCapacityAvailability.test.js",
    "demacCustomerAgentTools.test.js",
  ],
};
// Upgrade the consumers before enabling creation of the first block in Office.
const targets = {
  processCustomerAgentInbound: agent,
  processCustomerAgentReactivation: agent,
  projectAuthority: {
    files: ["projectHistoricalBooking.js"],
    tests: [
      "projectRecords.test.js",
      "bookingProjectHistoricalCapacity.test.js",
    ],
  },
  officeBookingAuthority: {
    files: [
      ...shared,
      "bookingOperationalMove.js",
      "internalVanBlocks.js",
      "officeBookingAuthority.js",
    ],
    tests: [
      "bookingAdhocSupport.test.js",
      "bookingCapacityAvailability.test.js",
      "bookingAuthorityAppointmentLifecycle.test.js",
      "bookingOperationalMove.test.js",
      "officeBookingAuthority.test.js",
    ],
  },
};
const run = (command, args, options = {}) =>
  execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: 50 * 1024 * 1024,
    ...options,
  });
const stable = (v) =>
  v && typeof v === "object"
    ? Array.isArray(v)
      ? v.map(stable)
      : Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, stable(v[k])]),
        )
    : v;
const hash = (v) =>
  crypto
    .createHash("sha256")
    .update(
      Buffer.isBuffer(v) || typeof v === "string"
        ? v
        : JSON.stringify(stable(v)),
    )
    .digest("hex");
const cloud = (args) => run("gcloud", args);
const json = (args) => JSON.parse(cloud([...args, "--format=json"]));

function applyHunks(directory, diff, file) {
  try {
    run("git", ["apply", "--no-index", "-p2", "--check", "-"], {
      cwd: directory,
      input: diff,
    });
    run("git", ["apply", "--no-index", "-p2", "-"], {
      cwd: directory,
      input: diff,
    });
  } catch {
    throw Error(
      "Release hunk conflicts with deployed " +
        file +
        "; inspect live delta before proceeding",
    );
  }
}
// The two WhatsApp functions use the shared provider with a customer context.
// Upgrade only provider code and the specific dependencies that resolve crews
// and calendar dates. Full output and commit parity is checked on both packages.
const customerProviderSteps = [
  {before:"359b9b30a575208c8c390c41a2919561c33cbf37",after:"f615370af669a234c0bd2501234efa20a9132a56",
    files:["bookingAuthoritySchedulingProvider.js","bookingAuthoritySchedulingEngine.js"]},
  {before:"8327da2c4eef7cf9f07d2ab54100838069a83712",after:"ff02340169e6f8eaace308eea115b44dec5876d8",
    files:["bookingAuthoritySchedulingProvider.js","bookingSchedulingPrimitives.js","vanRosterHistory.js"]},
  // Commit-time target recheck only. Keep the deployed customer search rules.
  {before:"6821b04e81bb7e8af67d7ae9954f2920250825bd",after:"905854c05df81a995bb4fa7c27c3de36c11485e7",
    files:["bookingAuthoritySchedulingProvider.js"]},
];
function synchronizeCustomerProvider(root, candidate) {
  const observed=fs.readFileSync(path.join(candidate,"bookingAuthoritySchedulingProvider.js"),"utf8");
  if (!observed.includes('"erp-booking-scheduling-provider-v15"')) return [];
  const changed=new Set();
  for(const {before,after,files} of customerProviderSteps) {
    for(const file of files) {
      const source="functions/"+file;
      const patch=run("git",["diff",before,after,"--",source],{cwd:root});
      assert.ok(patch,"Missing reviewed provider delta: "+file);
      const canonical=run("git",["show",after+":"+source],{cwd:root});
      const current=path.join(candidate,file);
      if(fs.existsSync(current) && fs.readFileSync(current,"utf8")===canonical) continue;
      try {
        run("git",["apply","--no-index","-p2","--reverse","--check","-"],{cwd:candidate,input:patch});
        continue;
      } catch { /* Forward application must match the actual deployed source. */ }
      applyHunks(candidate,patch,file);
      changed.add(file);
    }
  }
  return [...changed];
}
function prepareSource(root, baseline, candidate, files, name) {
  fs.cpSync(baseline, candidate, { recursive: true });
  const original = manifest(baseline);
  const compatibilityFiles=name.startsWith("processCustomerAgent") ? synchronizeCustomerProvider(root,candidate) : [];
  for (const file of files) {
    const diff = run("git", ["diff", BASE, "HEAD", "--", "functions/" + file], {
      cwd: root,
    });
    assert.ok(diff, "Expected reviewed change to " + file);
    applyHunks(candidate, diff, file);
  }
  const after = manifest(candidate);
  assert.deepEqual(
    Object.keys(after)
      .filter((f) => after[f] !== original[f])
      .sort(),
    [...new Set([...files,...compatibilityFiles])].sort(),
  );
  for (const file of Object.keys(original))
    assert.ok(Object.hasOwn(after, file));
  return hash(after);
}
function privacy(sha) {
  const bucket = json(["storage", "buckets", "describe", "gs://" + BUCKET]);
  const policy = json([
    "storage",
    "buckets",
    "get-iam-policy",
    "gs://" + BUCKET,
  ]);
  verifyPrivateBucket(bucket, policy);
  const evidence = {
    sourceSha: sha,
    recoveryBucketConfigHash: hash(bucket),
    recoveryBucketPolicyHash: hash(policy),
  };
  if (
    (bucket.public_access_prevention ??
      bucket.iamConfiguration?.publicAccessPrevention) === "enforced"
  ) {
    evidence.inheritedPrivacy = { mode: "bucket-public-access-prevention" };
    return evidence;
  }
  try {
    const p = json([
      "org-policies",
      "describe",
      "constraints/storage.publicAccessPrevention",
      "--effective",
      "--project=" + PROJECT,
    ]);
    if (
      p.spec?.rules?.length &&
      p.spec.rules.every((r) => r.enforce === true && !r.condition)
    ) {
      evidence.inheritedPrivacy = {
        mode: "effective-public-access-prevention",
        policyHash: hash(p),
      };
      return evidence;
    }
  } catch {
    /* verify the complete ancestor policies instead */
  }
  const ancestors = json(["projects", "get-ancestors", PROJECT]);
  const policies = ancestors.map((a) => {
    const kind = String(a.type).toLowerCase();
    assert.ok(["project", "folder", "organization"].includes(kind));
    return json([
      ...(kind === "project"
        ? ["projects"]
        : kind === "folder"
          ? ["resource-manager", "folders"]
          : ["organizations"]),
      "get-iam-policy",
      String(a.id),
    ]);
  });
  verifyInheritedPolicies(ancestors, policies);
  evidence.inheritedPrivacy = {
    mode: "complete-ancestry-iam",
    levels: ancestors.length,
    policyHashes: policies.map(hash),
  };
  return evidence;
}
// Other reviewed releases can reuse the same source-only update and recovery protocol.
async function runRelease(plan) {
  const {
    GITHUB_REF_NAME: branch,
    GITHUB_REPOSITORY: repo,
    GITHUB_SHA: sha,
    RUNNER_TEMP: tmp,
  } = process.env;
  assert.equal(repo, "demac-aruba/demac-corporation");
  assert.ok(plan.branches.includes(branch), "Unexpected release branch");
  assert.ok(path.isAbsolute(tmp));
  assert.equal(process.versions.node.split(".")[0], "22");
  const deploy = plan.isPublish(branch);
  const gate = () => {
    assert.equal(run("git", ["rev-parse", "HEAD"]).trim(), sha);
    for (const ref of plan.exactRefs(branch, deploy))
      assert.equal(
        run("git", ["ls-remote", "origin", "refs/heads/" + ref]).split(/\s/)[0],
        sha,
      );
    plan.verifyProduct?.();
  };
  gate();
  const root = process.cwd(),
    out = path.join(tmp, plan.output(deploy));
  fs.mkdirSync(out);
  const tree = run("git", ["rev-parse", "HEAD^{tree}"]).trim();
  const summary = {
    mode: deploy ? "publish" : "audit",
    tree,
    stage: "preflight",
    functions: [],
  };
  const save = () =>
    fs.writeFileSync(
      path.join(out, "summary.json"),
      JSON.stringify(summary, null, 2),
    );
  save();
  const audited = deploy
    ? JSON.parse(fs.readFileSync(path.join(tmp, "prior-audit", "summary.json")))
    : null;
  if (deploy) {
    assert.equal(audited.mode, "audit");
    assert.equal(audited.stage, "complete");
    assert.equal(audited.tree, tree);
  }
  const scope = ["--region=" + REGION, "--project=" + PROJECT];
  let downloadId = 0;
  const download = (source) => {
    assert.equal(source.bucket, BUCKET);
    assert.ok(source.object);
    assert.match(String(source.generation), /^\d+$/);
    const directory = path.join(out, "package-" + ++downloadId);
    const zip = directory + ".zip";
    cloud([
      "storage",
      "cp",
      "gs://" + BUCKET + "/" + source.object + "#" + source.generation,
      zip,
      "--quiet",
    ]);
    const compressed = fs
      .readFileSync(zip)
      .subarray(0, 2)
      .equals(Buffer.from([0x1f, 0x8b]));
    const tool = compressed ? "tar" : "unzip";
    safePaths(
      run(tool, compressed ? ["-tzf", zip] : ["-Z1", zip])
        .trim()
        .split("\n"),
    );
    fs.mkdirSync(directory);
    run(
      tool,
      compressed
        ? ["-xzf", zip, "-C", directory]
        : ["-q", zip, "-d", directory],
    );
    return {
      directory,
      sourceHash: hash(manifest(directory)),
      archiveHash: hash(fs.readFileSync(zip)),
    };
  };
  const inspect = (name, allowFailed = false) => {
    const fn = json(["functions", "describe", name, "--gen2", ...scope]);
    if (!allowFailed) assert.equal(fn.state, "ACTIVE");
    assert.equal(fn.buildConfig.entryPoint, name);
    assert.ok(fn.serviceConfig.environmentVariables?.DEMAC_COMMERCIAL_ENABLED !== "true", "Unexpected commercial activation");
    assert.equal(fn.buildConfig.runtime, "nodejs22");
    const service = fn.serviceConfig.service.split("/").pop();
    if (fn.state === "ACTIVE")
      verifyTraffic(
        json(["run", "services", "describe", service, ...scope]),
        fn.serviceConfig.revision,
      );
    return {
      fn,
      configHash: configHash(fn),
      iamHash: hash(
        json(["run", "services", "get-iam-policy", service, ...scope]),
      ),
    };
  };
  const prepared = [];
  summary.failures = [];
  for (const [name, { files, tests }] of Object.entries(plan.targets)) {
    console.log("Checking " + name);
    let stage="inspect";
    try {
    const expected = audited?.functions.find((i) => i.name === name);
    const current = inspect(name);
    const source =
      expected?.source ?? current.fn.buildConfig.source.storageSource;
    stage="download";
    const baseline = download(source);
    stage="prepare-source";
    const candidate = path.join(out, name);
    const candidateHash = plan.prepareSource(
      root,
      baseline.directory,
      candidate,
      files,
      name,
    );
    const record = {
      name,
      source,
      sourceHash: baseline.sourceHash,
      candidateHash,
      configHash: current.configHash,
      iamHash: current.iamHash,
      revision: expected?.revision ?? current.fn.serviceConfig.revision,
    };
    if (deploy) {
      for (const key of Object.keys(record))
        assert.deepEqual(record[key], expected[key], name + " drift: " + key);
      const active = download(current.fn.buildConfig.source.storageSource);
      assert.ok(
        active.sourceHash === record.candidateHash ||
          (active.sourceHash === record.sourceHash &&
            current.fn.serviceConfig.revision === record.revision),
      );
    }
    stage="isolated-tests";
    const testRoot = path.join(out, "tests-" + name);
    fs.mkdirSync(testRoot);
    const result = validateAttendanceCandidate({
      source: candidate,
      root,
      out: testRoot,
      env: isolatedTestEnv(process.env),
      candidate: true,
      reconstruct: false,
      name: name + "-candidate",
      selectedTests: tests,
      updatedTests: plan.targets[name].updatedTests ?? tests,
      testFixtures: name === "officeBookingAuthority" ? ["commercialDocuments.js","commercialAccounting.js","commercialAdjustments.js","inventoryUnits.js","demacServicePricingRules.js"] : [],
      smokeScript:
        name === "officeBookingAuthority"
          ? "booking-dwelling-runtime-smoke.cjs"
          : "internal-van-blocks-smoke.cjs",
    });
    if(name.startsWith("processCustomerAgent")) {
      stage="customer-offer-and-commit-parity";
      const modules=path.join(testRoot,"dependencies-"+result.dependencyLockSha256,"node_modules");
      const makeCopy=(dir,label)=>{
        const dest=path.join(testRoot,"parity-"+label);
        fs.cpSync(dir,dest,{recursive:true});fs.symlinkSync(modules,path.join(dest,"node_modules"),"dir");
        return dest;
      };
      const parity=run(process.execPath,["--require",path.join(root,"scripts/booking-dwelling-test-network.cjs"),path.join(root,"scripts/customer-booking-provider-parity.cjs"),
        makeCopy(baseline.directory,"before"),makeCopy(candidate,"after")],{env:isolatedTestEnv(process.env)});
      const match=parity.match(/CUSTOMER_BOOKING_PARITY_PASS (.+)/);
      assert.ok(match,"Missing actual-source customer parity proof");record.customerParity=JSON.parse(match[1]);
    }
    assert.equal(hash(manifest(candidate)), candidateHash);
    Object.assign(record, {
      tests: result.testsPassed,
      dependencyLockHash: result.dependencyLockSha256,
    });
    if (deploy)
      assert.equal(record.dependencyLockHash, expected.dependencyLockHash);
    console.log("Audited", name, record.revision, record.tests, "tests, candidate", record.candidateHash);
    summary.functions.push(record);
    prepared.push({ record, baseline, candidate });
    save();
    } catch (error) {
      const lines=String(error.stderr||"").split("\n");
      const fixture=lines.find(line=>line.startsWith("Customer booking parity mismatch:") || line.startsWith("CUSTOMER_BOOKING_PARITY_MISMATCH"));
      const missing=lines.join("\n").match(/Cannot find module '[^']*?([a-zA-Z0-9_-]+(?:\.js)?)'/);
      const message=stage==="customer-offer-and-commit-parity" ?
        (fixture?.slice(0,280) || (missing ? "Missing test/runtime dependency: "+missing[1] : "Parity process exited "+String(error.status??error.code??"unknown"))) :
        String(error.message).split("\n")[0].slice(0,400);
      console.error(name+" "+stage+": "+message);
      summary.failures.push({name,stage,message});
      save();
    }
  }
  assert.equal(summary.failures.length,0,"One or more deployed packages failed audit; see per-function evidence");
  if (deploy) {
    const retention = privacy(sha);
    const api = async (resource, method = "GET", body) => {
      const response = await fetch(
        "https://cloudfunctions.googleapis.com/v2/" + resource,
        {
          method,
          headers: {
            Authorization:
              "Bearer " + cloud(["auth", "print-access-token"]).trim(),
            ...(body ? { "Content-Type": "application/json" } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
          signal: AbortSignal.timeout(30000),
        },
      );
      assert.equal(
        response.status,
        200,
        "Cloud source API HTTP " + response.status,
      );
      return response.json();
    };
    const prefix = "projects/" + PROJECT + "/locations/" + REGION;
    // Retain every recovery package before publishing any function.
    for (const item of prepared) {
      const { record, baseline, candidate } = item;
      const retain = (name, directory, sha256) =>
        retainZip({
          name,
          directory,
          archive: { sha256 },
          out,
          prepared: retention,
          cloud,
        });
      record.recovery = await retain(
        record.name + "Baseline",
        baseline.directory,
        baseline.archiveHash,
      );
      item.transport = await retain(
        record.name,
        candidate,
        createZip(candidate, path.join(out, record.name + "-proof.zip")).sha256,
      );
      save();
    }
    for (const { record, transport } of prepared) {
      const { name } = record;
      const patch = {
        name: prefix + "/functions/" + name,
        buildConfig: {
          source: {
            storageSource: {
              bucket: BUCKET,
              object: transport.uri.slice(("gs://" + BUCKET + "/").length),
              generation: transport.generation,
            },
          },
        },
      };
      const state = ({ allowFailed = false } = {}) => {
        const live = inspect(name, allowFailed);
        assert.equal(live.configHash, record.configHash);
        assert.equal(live.iamHash, record.iamHash);
        const active = download(live.fn.buildConfig.source.storageSource);
        const alreadyApplied = active.sourceHash === record.candidateHash;
        assert.ok(
          alreadyApplied ||
            (active.sourceHash === record.sourceHash &&
              live.fn.serviceConfig.revision === record.revision),
          "Unreviewed running package",
        );
        return { fn: live.fn, alreadyApplied };
      };
      summary.stage = "publishing " + name;
      save();
      gate();
      const result = await updateSource({
        patch,
        baselineRevision: record.revision,
        inspect: state,
        operations: async () => {
          const entries = [];
          let page;
          do {
            const r = await api(
              prefix +
                "/operations?pageSize=100" +
                (page ? "&pageToken=" + encodeURIComponent(page) : ""),
            );
            entries.push(...(r.operations || []));
            page = r.nextPageToken;
          } while (page);
          return entries;
        },
        publish: (body) => {
          gate();
          state();
          return api(
            patch.name + "?updateMask=buildConfig.source",
            "PATCH",
            body,
          );
        },
        getOperation: (op) => api(op),
        wait: (ms) => new Promise((r) => setTimeout(r, ms)),
        record: () => {},
        sourceMatches: sourceVerifier({
          name,
          transport,
          downloadHash: (source) => download(source).archiveHash,
        }),
      });
      record.publishedRevision = result.fn.serviceConfig.revision;
      console.log("Verified active revision", name, record.publishedRevision, "candidate", record.candidateHash, "tests", record.tests);
      save();
      if (["officeBookingAuthority", "inventoryAuthority", "projectAuthority"].includes(name)) {
        const endpoint =
          "https://" + REGION + "-" + PROJECT + ".cloudfunctions.net/" + name;
        const origin = "https://demac-aruba.com";
        const cors = await fetch(endpoint, {
          method: "OPTIONS",
          headers: {
            Origin: origin,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "authorization,content-type",
          },
          signal: AbortSignal.timeout(20000),
        });
        assert.equal(cors.status, 204);
        assert.ok(
          [origin, "*"].includes(
            cors.headers.get("access-control-allow-origin"),
          ),
        );
        const denied = await fetch(endpoint, {
          method: "POST",
          headers: { Origin: origin, "Content-Type": "application/json" },
          body: JSON.stringify({
            action:
              name === "officeBookingAuthority"
                ? (plan.probeAction || "list_internal_blocks")
                : name === "inventoryAuthority" ? "get_snapshot" : "list",
            data: {},
          }),
          signal: AbortSignal.timeout(20000),
        });
        assert.equal(denied.status, 401, "Anonymous access must be denied");
        record.httpVerified = true;
        console.log("CORS and anonymous rejection verified", name);
        save();
      }
    }
  }
  summary.stage = "complete";
  save();
  console.log(
    "Verified " +
      summary.mode +
      " for " +
      prepared.length +
      " function packages.",
  );
}
const internalBlocksPlan = {
  branches: ["audit/internal-van-blocks", "release/internal-van-blocks"],
  isPublish: branch => branch.startsWith("release/"),
  exactRefs: (branch, deploy) => deploy ? [branch, "main"] : [branch],
  output: () => "internal-blocks",
  prepareSource,
  targets,
};
module.exports = { applyHunks, prepareSource, targets, runRelease };
if (require.main === module)
  runRelease(internalBlocksPlan).catch((e) => {
    console.error(String(e.message).slice(0, 500));
    process.exitCode = 1;
  });
