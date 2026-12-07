'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const workflow = fs.readFileSync(path.join(__dirname, '../.github/workflows/whatsapp-operator-reconnect-release.yml'), 'utf8');
const automatic = workflow.split('\n  cloud-preflight:\n')[1].split('\n  release:\n')[0];

test('production preflight requires a marked main push affecting this release and successful validation', () => {
  const push = workflow.split('\n  push:\n')[1].split('\n  pull_request:\n')[0];
  assert.match(push, /branches: \[main\]/);
  assert.deepEqual(push.match(/^      - .+$/gm), [
    "      - '.github/workflows/whatsapp-operator-reconnect-release.yml'",
    "      - 'scripts/whatsapp-reconnect-*'",
  ]);
  assert.match(automatic, /^    needs: validation$/m);
  assert.match(automatic, /^    if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/main' && contains\(github\.event\.head_commit\.message, '\[whatsapp-reconnect-preflight\]'\)$/m);
  assert.match(automatic, /^    environment: production$/m);
  assert.match(workflow, /github\.event_name == 'workflow_dispatch' && 'wacli-connector-production' \|\| github\.event_name == 'push' && format\('reconnect-preflight-\{0\}', github\.run_id\)/);
});

test('marked push authenticates the pinned checkout and can execute only the two read-only modes', () => {
  assert.match(workflow, /^permissions:\n  contents: read$/m);
  assert.match(automatic, /ref: \$\{\{ github\.sha \}\}\n          fetch-depth: 0\n          persist-credentials: false/);
  assert.deepEqual([...automatic.matchAll(/^      - uses: (.+)$/gm)].map(match => match[1]), [
    'actions/checkout@v6', 'actions/setup-node@v6', 'google-github-actions/auth@v2', 'google-github-actions/setup-gcloud@v2',
  ]);
  assert.deepEqual(automatic.match(/secrets\.[A-Z_]+/g), ['secrets.FIREBASE_SERVICE_ACCOUNT_DEMAC_CORPORATION']);
  const run = automatic.split('        run: |\n');
  assert.equal(run.length, 2);
  assert.deepEqual(run[1].trim().split('\n').map(line => line.trim()), [
    'node scripts/whatsapp-reconnect-secrets.cjs preflight',
    'node scripts/whatsapp-reconnect-source-release.cjs preflight',
  ]);
  assert.doesNotMatch(automatic, /(?:^|\s)run: (?!\|$)|^    permissions:|^    env:|^        env:|^        shell:/m);
});
