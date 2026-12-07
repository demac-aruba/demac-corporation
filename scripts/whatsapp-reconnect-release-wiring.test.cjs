'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const workflow = fs.readFileSync(path.join(root, '.github/workflows/whatsapp-operator-reconnect-release.yml'), 'utf8');
const stage = fs.readFileSync(path.join(root, 'ops/digitalocean/stage-erp-reconnect.sh'), 'utf8');

test('the full production release requires a deliberate dispatch for the reviewed main revision', () => {
  const job = workflow.split('\n  release:\n')[1];
  assert.match(job, /needs: validation/);
  assert.match(job, /github\.event_name == 'workflow_dispatch' && github\.ref == 'refs\/heads\/main' && inputs\.expected_sha == github\.sha/);
  assert.match(job, /inputs\.confirmation == 'RELEASE_WHATSAPP_RECONNECT'/);
  assert.match(job, /environment: production/);
  const actions = [
    'stage-erp-reconnect.sh inspect', 'whatsapp-reconnect-secrets.cjs preflight',
    'whatsapp-reconnect-source-release.cjs preflight', 'whatsapp-reconnect-secrets.cjs prepare',
    'whatsapp-reconnect-source-release.cjs deploy', 'gcloud functions deploy', 'stage-erp-reconnect.sh stage',
  ];
  let after = 0;
  for (const action of actions) {
    const at = job.indexOf(action, after);
    assert.ok(at >= after, action);
    after = at + action.length;
  }
  assert.doesNotMatch(workflow, /migrateLegacyMetaTransactionalQueue|taskTrackerProductionActivation|firebase deploy|\/home\/demac-deploy\/run\/task/);
  assert.deepEqual(workflow.match(/path: \$\{\{ runner.temp \}\}\/whatsapp-reconnect-source\/[^\n]+/g),
    ['path: ${{ runner.temp }}/whatsapp-reconnect-source/summary.json']);
});

test('staging checks capability, verifies bytes and publishes manifest last without touching the running unit', () => {
  assert.match(stage, /--history-max-per-chat/);
  assert.match(stage, /--webhook-events/);
  assert.match(stage, /sha256sum --check --status/);
  assert.ok(stage.indexOf('mv -f "manifest-$1.tmp"') > stage.indexOf('mv -f "server-$1.tmp"'));
  assert.match(stage, /\[\[ "\$mode" == stage \]\] \|\| exit 0/);
  assert.doesNotMatch(stage, /\b(?:sudo|systemctl|runuser)\b|wacliOutboundPoll|wacliOutboundAck|\/v1\/send/);
});
