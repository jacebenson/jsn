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

test('required Tests aggregate reports affected checks only and runs no release gate verifier', () => {
  const workflow = load(fs.readFileSync(new URL('../workflows/ci.yml', import.meta.url), 'utf8'));
  const job = workflow.jobs.workflows;
  assert.equal(job.if, "needs.changes.outputs.cli == 'true'");
  assert.ok(job.steps.some(step => step.run === 'npm run test:workflows'));
  assert.ok(!job.steps.some(step => step.run === 'npm test'));
  assert.equal(job.steps.find(step => step.uses?.startsWith('actions/checkout')).with['fetch-depth'], 0);
  assert.ok(workflow.jobs.test.needs.includes('workflows'));
  const aggregate = workflow.jobs.test;
  assert.equal(aggregate.permissions, undefined, 'the aggregate needs no check/actions API permissions');
  assert.equal(aggregate.steps.some(step => step.uses?.startsWith('actions/checkout')), false,
    'the aggregate must not check out a release verifier');
  assert.equal(aggregate.steps.some(step => /verify-release-gate/.test(String(step.run || ''))), false,
    'the aggregate must never invoke the release verifier prematurely');
  assert.deepEqual(aggregate.steps.map(step => step.name), ['Require successful checks for affected applications']);
  const script = aggregate.steps[0].run;
  const run = result => spawnSync('bash', ['-eo', 'pipefail', '-c', script], {
    env: { PATH: process.env.PATH, TARGET: 'skipped', CHANGES: 'success', CLI: 'success', SITE: 'success', DOCS: 'skipped', WORKFLOWS: result },
  });
  for (const result of ['success', 'skipped']) assert.equal(run(result).status, 0);
  for (const result of ['failure', 'cancelled', '']) assert.notEqual(run(result).status, 0);
});
