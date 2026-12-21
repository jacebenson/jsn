import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
const { load } = createRequire(new URL('../../cli/package.json', import.meta.url))('js-yaml');

test('repository artifact policy runs before change selection on every PR', () => {
  const workflow = load(fs.readFileSync(new URL('../workflows/ci.yml', import.meta.url), 'utf8'));
  const job = workflow.jobs.changes;
  const guardIndex = job.steps.findIndex(step => step.run === 'node --test cli/test/repository-layout.test.js');
  assert.ok(guardIndex >= 0, 'the always-required changes job must enforce repository layout');
  assert.equal(job.if, undefined);
  assert.equal(job.steps[guardIndex].if, undefined);
  assert.equal(job.steps[guardIndex]['continue-on-error'], undefined);
  assert.ok(guardIndex < job.steps.findIndex(step => step.id === 'changes'));
});

test('required Tests gate rejects GitHub tooling failures without rerunning the CLI suite', () => {
  const workflow = load(fs.readFileSync(new URL('../workflows/ci.yml', import.meta.url), 'utf8'));
  const job = workflow.jobs.workflows;
  assert.equal(job.if, "needs.changes.outputs.cli == 'true'");
  assert.ok(job.steps.some(step => step.run === 'npm run test:workflows'));
  assert.ok(!job.steps.some(step => step.run === 'npm test'));
  assert.equal(job.steps.find(step => step.uses?.startsWith('actions/checkout')).with['fetch-depth'], 0);
  assert.ok(workflow.jobs.test.needs.includes('workflows'));
  const checkout = workflow.jobs.test.steps.find(step => step.uses?.startsWith('actions/checkout'));
  assert.ok(checkout, 'required Tests job checks out policy scripts before verifying release gate evidence');
  const gateStep = workflow.jobs.test.steps.find(step => step.name === 'Require successful release validation for generated release branches');
  assert.ok(gateStep, 'required Tests job must refuse missing release validation on release branches');
  assert.equal(gateStep.if, "github.event_name == 'pull_request' && startsWith(github.head_ref, 'release/v')");
  assert.equal(gateStep.env.RELEASE_SHA, '${{ github.event.pull_request.head.sha }}');
  assert.equal(gateStep.env.PR_NUMBER, '${{ github.event.pull_request.number }}');
  assert.equal(gateStep.env.GH_TOKEN, '${{ github.token }}');
  assert.match(gateStep.run, /verify-release-gate\.mjs/);
  assert.equal(workflow.jobs.test.permissions.checks, 'read');
  assert.equal(workflow.jobs.test.permissions.actions, 'read');
  const script = workflow.jobs.test.steps.find(step => step.name === 'Require successful checks for affected applications').run;
  const run = result => spawnSync('bash', ['-eo', 'pipefail', '-c', script], {
    env: { PATH: process.env.PATH, TARGET: 'skipped', CHANGES: 'success', CLI: 'success', SITE: 'success', DOCS: 'skipped', WORKFLOWS: result },
  });
  for (const result of ['success', 'skipped']) assert.equal(run(result).status, 0);
  for (const result of ['failure', 'cancelled', '']) assert.notEqual(run(result).status, 0);
});
