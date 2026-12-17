import test from 'node:test';
import assert from 'node:assert/strict';
import { reportsCmd } from '../src/commands/reports.js';
import { findHandler } from './support/command-test-helpers.js';

const REPORT = 'a'.repeat(32);

// The handlers run against an sdk that records every call; only update reads, to find the stored report.
function fixture() {
  const calls = [];
  const record = name => async (table, ...rest) => {
    calls.push({ name, table });
    if (name === 'listStrict' && table === 'sys_report') return [{ sys_id: REPORT, title: 'Open P1', table: 'incident', type: 'bar', field: 'assignment_group', aggregate: 'COUNT', user: 'GLOBAL' }];
    throw new Error(`unexpected ${name} on ${table} ${rest.length}`);
  };
  const app = { requireInstance() {}, sdk: Object.fromEntries(['list', 'listStrict', 'create', 'update', 'delete', 'aggregateCount', 'getCurrentUser'].map(name => [name, record(name)])), ok: () => assert.fail('a refusal reports nothing') };
  // The parser keeps the caller's tokens on argv as _rawArgs; the refusal's command is built from them.
  const run = (verb, argv, raw) => findHandler(reportsCmd(fn => fn), verb)(Object.defineProperty({ _: ['reports', verb], ...argv }, '_rawArgs', { value: raw }), app);
  return { calls, run };
}

test('--visible-to beside --groups or --users is refused with the same command without --visible-to, and writes nothing', async () => {
  const create = ['--title', 'Open key loans', '--table', 'incident', '--type', 'bar', '--group-by', 'assignment_group'];
  const cases = [
    ['create', { title: 'Open key loans', table: 'incident', type: 'bar', 'group-by': 'assignment_group', 'visible-to': 'everyone', groups: 'Key Desk', yes: true, 'expect-scope': 'global', 'expect-update-set': 'Keys' },
      ['--expect-scope', 'global', '--expect-update-set', 'Keys', 'reports', 'create', ...create, '--visible-to', 'everyone', '--groups', 'Key Desk', '--yes'],
      "jsn --expect-scope global --expect-update-set Keys reports create --title 'Open key loans' --table incident --type bar --group-by assignment_group --groups 'Key Desk' --yes",
      '--visible-to everyone would show the report to every user, but --groups and --users share it with only the groups and users they name. Give one or the other.'],
    ['create', { title: 'Open key loans', table: 'incident', type: 'bar', 'group-by': 'assignment_group', 'visible-to': 'me', groups: 'Key Desk', profile: 'dev' },
      ['reports', 'create', ...create, '--visible-to=me', '--groups', 'Key Desk'],
      "jsn reports create --title 'Open key loans' --table incident --type bar --group-by assignment_group --groups 'Key Desk' --profile dev",
      '--visible-to me would show the report to you only, but --groups and --users share it with only the groups and users they name. Give one or the other.'],
    ['update', { report: 'Open P1', 'visible-to': 'everyone', users: 'abel.tuter', yes: true },
      ['reports', 'update', 'Open P1', '--visible-to', 'everyone', '--users', 'abel.tuter', '--yes'],
      "jsn reports update 'Open P1' --users abel.tuter --yes",
      '--visible-to everyone would show the report to every user, but --groups and --users share it with only the groups and users they name. Give one or the other.'],
    // --roles needs --visible-to everyone, so the command without --visible-to would be refused in turn; no command is offered.
    ['create', { title: 'Open key loans', table: 'incident', type: 'bar', 'group-by': 'assignment_group', 'visible-to': 'everyone', roles: 'itil', groups: 'Key Desk' },
      ['reports', 'create', ...create, '--visible-to', 'everyone', '--roles', 'itil', '--groups', 'Key Desk'], null,
      '--visible-to everyone would show the report to every user, but --groups and --users share it with only the groups and users they name. Give one or the other.'],
  ];
  for (const [verb, argv, raw, fixed, message] of cases) {
    const f = fixture();
    await assert.rejects(f.run(verb, argv, raw), error => {
      assert.equal(error.code, 'usage_error');
      assert.equal(error.message, message);
      assert.equal(error.hint, fixed ? `To share it with only them, run: ${fixed}` : '');
      return true;
    }, raw.join(' '));
    assert.deepEqual(f.calls.filter(call => call.name !== 'listStrict'), [], raw.join(' '));
  }
});
