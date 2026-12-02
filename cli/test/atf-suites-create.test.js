// `jsn atf suites create`: makes a suite and adds tests to it in run order.
//
// The suite name and every test are checked before the first write, a refused
// or --dry-run invocation writes nothing, and the suite and its member rows are
// read back before success is claimed.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { captureSubcommands, findCommand, wrapHandler } from './support/command-test-helpers.js';
import { atfCmd } from '../src/commands/atf.js';
import { isMutationCommand } from '../src/mutations.js';
import { isLocalPreview } from '../src/capabilities.js';
import { needsMutationContext } from '../src/mutation-context.js';

const id = n => n.toString(16).padStart(32, '0');
const SUITE = id(30), T1 = id(1), T2 = id(2), M1 = id(41), M2 = id(42);
const tests = [{ sys_id: T1, name: 'Login works' }, { sys_id: T2, name: 'Logout works' }];

function makeSdk({ suites = [], extraTests = [], failAt = -1, throwAt = -1, readback = null, readbackThrows = false, suiteActive = 'true' } = {}) {
  const calls = [], writes = [];
  const made = [];
  const sdk = {
    calls, writes,
    async listStrict(table, params) {
      const query = params.get('sysparm_query') || '';
      calls.push({ table, query, fields: params.get('sysparm_fields') });
      if (table === 'sys_atf_test_suite' && made.length) {
        if (readbackThrows) throw new Error('HTTP 502 from the load balancer');
        return [{ sys_id: SUITE, name: made[0].data.name, active: suiteActive }];
      }
      if (table === 'sys_atf_test_suite') return suites.filter(row => query === `name=${row.name}`);
      if (table === 'sys_atf_test') return [...tests, ...extraTests].filter(row => query === `sys_id=${row.sys_id}` || query === `name=${row.name}`);
      if (table === 'sys_atf_test_suite_test') return readback ?? made.slice(1).map((write, index) => ({ sys_id: [M1, M2][index], test: write.data.test, order: write.data.order }));
      return [];
    },
    async create(table, data) {
      calls.push({ op: 'create', table, data });
      writes.push(table);
      if (writes.length - 1 === throwAt) throw new Error('HTTP 403 ACL refused the insert');
      made.push({ table, data });
      if (writes.length - 1 === failAt) return { sys_id: '' };
      return { sys_id: table === 'sys_atf_test_suite' ? SUITE : [M1, M2][writes.length - 2] };
    },
    async update() { writes.push('update'); throw new Error('update must not be used'); },
    async delete() { writes.push('delete'); throw new Error('delete must not be used'); },
    async executeScript() { writes.push('executeScript'); throw new Error('no background script'); },
  };
  return sdk;
}

const appFor = sdk => ({
  sdk,
  config: { profiles: {}, activeProfile: null },
  requireInstance() {},
  getEffectiveInstance: () => 'https://dev.example.service-now.com',
  ok(data, opts) { this.lastOk = { data, opts }; },
});
const createCommand = () => findCommand(captureSubcommands(findCommand(captureSubcommands(atfCmd(wrapHandler)), 'suites')), 'create');
const run = (sdk, extra = {}) => {
  const app = appFor(sdk);
  return createCommand().handler({ name: 'Smoke', test: ['Login works', T2], ...extra, app }, app).then(() => app);
};

afterEach(() => { process.exitCode = 0; });

describe('atf suites create declaration', () => {
  it('is a captured customization with a local preview; the suites list stays a read', () => {
    assert.ok(isMutationCommand({ _: ['atf', 'suites', 'create'] }));
    assert.ok(!isMutationCommand({ _: ['atf', 'suites'] }));
    assert.ok(isLocalPreview({ _: ['atf', 'suites', 'create'], dryRun: true }));
    assert.ok(!isLocalPreview({ _: ['atf', 'suites', 'create'] }));
    assert.ok(!isLocalPreview({ _: ['atf', 'suites'], dryRun: true }));
    assert.equal(needsMutationContext({ _: ['atf', 'suites', 'create'] }), true);
  });
});

describe('atf suites create refusals write nothing', () => {
  for (const [label, sdkOptions, extra, pattern] of [
    ['a suite name already in use', { suites: [{ sys_id: id(99), name: 'Smoke' }] }, {}, /already exists/],
    ['an unknown test', {}, { test: ['No such test'] }, /No ATF test is named No such test/],
    ['a test name two tests share', { extraTests: [{ sys_id: id(3), name: 'Login works' }] }, {}, /More than one ATF test/],
    ['the same test twice', {}, { test: ['Login works', T1] }, /more than once/],
    ['a test reference with ^', {}, { test: ['nameLIKElogin^ORactive=true'] }, /sys_id or exact name/],
    ['an empty suite name', {}, { name: ' ' }, /needs a name/],
    ['more than 200 tests', {}, { test: Array.from({ length: 201 }, (_, n) => id(1000 + n)) }, /At most 200 tests/],
  ]) it(`refuses ${label} before any write`, async () => {
    const sdk = makeSdk(sdkOptions);
    await assert.rejects(run(sdk, extra), pattern);
    assert.equal(sdk.writes.length, 0);
    if (label === 'more than 200 tests') assert.equal(sdk.calls.length, 0);
  });

  it('--dry-run resolves everything and writes nothing', async () => {
    const sdk = makeSdk();
    const app = await run(sdk, { dryRun: true });
    assert.equal(sdk.writes.length, 0);
    assert.equal(app.lastOk.data.dry_run, true);
    assert.equal(app.lastOk.data.writes_performed, false);
    assert.deepEqual(app.lastOk.data.tests.map(test => [test.sys_id, test.order]), [[T1, 100], [T2, 200]]);
  });
});

describe('atf suites create writes', () => {
  it('makes the suite, adds each test in order and reads them back', async () => {
    const sdk = makeSdk();
    const app = await run(sdk);
    const creates = sdk.calls.filter(call => call.op === 'create');
    assert.deepEqual(creates.map(call => call.table), ['sys_atf_test_suite', 'sys_atf_test_suite_test', 'sys_atf_test_suite_test']);
    assert.equal(creates[0].data.name, 'Smoke');
    assert.deepEqual(creates.slice(1).map(call => [call.data.test_suite, call.data.test, call.data.order]), [[SUITE, T1, '100'], [SUITE, T2, '200']]);
    assert.ok(sdk.calls.some(call => call.table === 'sys_atf_test_suite_test' && call.query?.startsWith(`test_suite=${SUITE}`)), 'members are read back');
    assert.equal(app.lastOk.data.verified, true);
    assert.equal(process.exitCode, 0);
  });

  it('a suite with no tests is made and read back', async () => {
    const sdk = makeSdk();
    const app = await run(sdk, { test: undefined });
    assert.deepEqual(sdk.writes, ['sys_atf_test_suite']);
    assert.equal(app.lastOk.data.verified, true);
  });

  it('stops at a member insert that returns no sys_id, reports what it made and exits 1', async () => {
    const sdk = makeSdk({ failAt: 1 });
    const app = await run(sdk);
    assert.deepEqual(sdk.writes, ['sys_atf_test_suite', 'sys_atf_test_suite_test']);
    assert.equal(app.lastOk.data.suite.sys_id, SUITE);
    assert.equal(app.lastOk.data.failure.stage, 'test');
    assert.equal(app.lastOk.data.verified, false);
    assert.match(app.lastOk.opts.summary, new RegExp(SUITE));
    assert.equal(process.exitCode, 1);
  });

  it('a suite insert that throws reports nothing made and exits 1', async () => {
    const sdk = makeSdk({ throwAt: 0 });
    const app = await run(sdk);
    assert.deepEqual(sdk.writes, ['sys_atf_test_suite']);
    assert.equal(app.lastOk.data.writes_performed, false);
    assert.match(app.lastOk.opts.summary, /Nothing was created/);
    assert.equal(process.exitCode, 1);
  });

  it('a suite insert that answers without a sys_id is not reported as nothing made', async () => {
    const sdk = makeSdk({ failAt: 0 });
    const app = await run(sdk);
    assert.deepEqual(sdk.writes, ['sys_atf_test_suite']);
    assert.equal(app.lastOk.data.writes_performed, null);
    assert.match(app.lastOk.opts.summary, /may or may not exist; look for suite Smoke/);
    assert.equal(process.exitCode, 1);
  });

  it('a suite that reads back inactive is not success', async () => {
    const sdk = makeSdk({ suiteActive: 'false' });
    const app = await run(sdk);
    assert.equal(app.lastOk.data.verified, false);
    assert.match(app.lastOk.data.mismatches.join(' '), /active Smoke/);
    assert.equal(process.exitCode, 1);
  });

  it('a member list that reads back differently is not success', async () => {
    const sdk = makeSdk({ readback: [{ sys_id: M1, test: T2, order: '100' }, { sys_id: M2, test: T1, order: '200' }] });
    const app = await run(sdk);
    assert.equal(app.lastOk.data.verified, false);
    assert.ok(app.lastOk.data.mismatches.length);
    assert.equal(process.exitCode, 1);
  });

  it('a readback that fails still names the suite it made, and exits 1', async () => {
    const sdk = makeSdk({ readbackThrows: true });
    const app = await run(sdk);
    assert.equal(app.lastOk.data.suite.sys_id, SUITE);
    assert.match(app.lastOk.data.mismatches.join(' '), /502/);
    assert.equal(process.exitCode, 1);
  });
});
