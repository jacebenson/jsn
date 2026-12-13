import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { incidentsCmd } from '../src/commands/incidents.js';
import { changesCmd } from '../src/commands/changes.js';
import { captureSubcommands, findCommand, wrapHandler } from './support/command-test-helpers.js';
import { makeApp } from './support/app-test-helpers.js';

// Stock dl_u_priority rows as dev485581 holds them (6 Dec 2026): order runs impact first.
const RULES = [[1, 1, 1, 100], [1, 2, 2, 200], [1, 3, 3, 300], [2, 1, 2, 400], [2, 2, 3, 500], [2, 3, 4, 600], [3, 1, 3, 700], [3, 2, 4, 800], [3, 3, 4, 900]]
  .map(([impact, urgency, priority, order]) => ({ impact: String(impact), urgency: String(urgency), priority: String(priority), order: String(order) }));

const command = (module, name) => findCommand(captureSubcommands(module(wrapHandler)), name);

function fixture({ rules = RULES, stored, current = {} } = {}) {
  const calls = [], writes = [];
  const sdk = {
    listStrict: async (table, params) => {
      calls.push({ table, params: Object.fromEntries(params) });
      const priority = params.get('sysparm_query').match(/priority=(\d+)/)[1];
      return rules.filter(rule => rule.priority === priority);
    },
    list: async (table, params) => { calls.push({ table, query: params.get('sysparm_query') }); return [{ sys_id: 'inc-sys-id', number: 'INC0010023', ...current }]; },
    create: async (table, body) => { writes.push({ table, body }); return { sys_id: 'new-id', number: 'INC0010099', priority: stored ?? null, ...body }; },
    update: async (table, id, body) => { writes.push({ table, id, body }); return { sys_id: id, number: 'INC0010023', priority: stored ?? null, ...body }; },
  };
  return { calls, writes, app: makeApp({ sdk }) };
}

describe('incident priority goes through the priority lookup', () => {
  it('create --priority 1 reads dl_u_priority and writes impact and urgency only', async () => {
    const f = fixture({ stored: '1' });
    await command(incidentsCmd, 'create').handler({ app: f.app, description: 'VPN down', priority: '1' });
    // The shared write-field check reads the dictionary; the priority lookup is the only other read.
    assert.deepEqual(f.calls.filter(call => call.table !== 'sys_db_object'), [{ table: 'dl_u_priority', params: { sysparm_query: 'active=true^priority=1^ORDERBYorder', sysparm_fields: 'impact,urgency,priority,order', sysparm_display_value: 'false', sysparm_limit: '100' } }]);
    assert.deepEqual(f.writes, [{ table: 'incident', body: { short_description: 'VPN down', impact: '1', urgency: '1' } }]);
    assert.equal(f.app.lastOk.opts.notice, 'Priority 1 comes from impact 1, urgency 1 in dl_u_priority; jsn wrote impact and urgency, not priority.');
  });

  it('picks the lowest-order pair, names the others, and lets -f impact choose', async () => {
    const f = fixture({ stored: '2' });
    await command(incidentsCmd, 'create').handler({ app: f.app, description: 'VPN down', priority: '2' });
    assert.deepEqual(f.writes[0].body, { short_description: 'VPN down', impact: '1', urgency: '2' });
    assert.equal(f.app.lastOk.opts.notice, 'Priority 2 comes from impact 1, urgency 2 in dl_u_priority; jsn wrote impact and urgency, not priority. Also priority 2: impact 2, urgency 1; choose one with --priority 2 -f impact=N.');
    const pinned = fixture({ stored: '2' });
    await command(incidentsCmd, 'create').handler({ app: pinned.app, description: 'VPN down', priority: '2', field: ['impact=2'] });
    assert.deepEqual(pinned.writes[0].body, { impact: '2', short_description: 'VPN down', urgency: '1' });
  });

  it('update --priority reads the incident, then the pair, and writes impact and urgency', async () => {
    const f = fixture({ stored: '3' });
    await command(incidentsCmd, 'update').handler({ app: f.app, number: 'INC0010023', priority: '3', field: ['impact=2'] });
    assert.deepEqual(f.calls.map(call => call.table).filter(table => table !== 'sys_db_object'), ['incident', 'dl_u_priority']);
    assert.deepEqual(f.writes, [{ table: 'incident', id: 'inc-sys-id', body: { impact: '2', urgency: '2' } }]);
    assert.match(f.app.lastOk.opts.summary, /^Updated incidents INC0010023\. Priority 3 comes from impact 2, urgency 2/);
  });

  it('update keeps the incident\'s current pair when it gives the priority, else its impact', async () => {
    for (const [current, priority, body] of [[{ impact: { value: '2', display_value: '2 - Medium' }, urgency: { value: '1', display_value: '1 - High' } }, '2', { impact: '2', urgency: '1' }],
      [{ impact: '2', urgency: '2' }, '2', { impact: '2', urgency: '1' }], [{ impact: '3', urgency: '1' }, '4', { impact: '3', urgency: '2' }], [{ impact: '3', urgency: '3' }, '3', { impact: '3', urgency: '1' }]]) {
      const f = fixture({ stored: priority, current });
      await command(incidentsCmd, 'update').handler({ app: f.app, number: 'INC0010023', priority });
      assert.deepEqual(f.writes[0].body, body, `${JSON.stringify(current)} to priority ${priority}`);
    }
  });

  it('refuses priority in -f or --data before any read or write', async () => {
    for (const [name, argv] of [
      ['create', { description: 'VPN down', field: ['priority=1'] }],
      ['create', { description: 'VPN down', data: '{"priority":"1"}' }],
      ['create', { description: 'VPN down', priority: '1', field: ['priority=1'] }],
      ['update', { number: 'INC0010023', field: ['priority=1'] }],
      ['update', { number: 'INC0010023', data: '{"priority":"1","state":"2"}' }],
    ]) {
      const f = fixture();
      await assert.rejects(command(incidentsCmd, name).handler({ app: f.app, ...argv }), error => {
        assert.equal(error.code, 'usage_error');
        assert.match(error.message, /^priority on incident is set from impact and urgency by the priority lookup \(dl_u_priority\)/);
        assert.match(error.hint, /--priority N/);
        return true;
      });
      assert.deepEqual([f.calls, f.writes], [[], []], `${name} ${JSON.stringify(argv)} must not touch the instance`);
    }
  });

  it('refuses a priority no active rule gives, or a non-number, and writes nothing', async () => {
    for (const [argv, message] of [
      [{ priority: '5' }, /^No active rule in dl_u_priority gives priority 5\.$/],
      [{ priority: '1', field: ['impact=3'] }, /^No active rule in dl_u_priority gives priority 1 with impact 3\.$/],
      [{ priority: '2', field: ['impact=1', 'urgency=1'] }, /gives priority 2 with impact 1 and urgency 1\./],
    ]) {
      const f = fixture();
      await assert.rejects(command(incidentsCmd, 'create').handler({ app: f.app, description: 'VPN down', ...argv }), { message });
      assert.equal(f.writes.length, 0);
    }
    const empty = fixture({ rules: [] });
    await assert.rejects(command(incidentsCmd, 'update').handler({ app: empty.app, number: 'INC0010023', priority: '1' }), /No active rule/);
    assert.deepEqual(empty.calls.map(call => call.table), ['incident', 'dl_u_priority']);
    assert.equal(empty.writes.length, 0);
    for (const name of ['create', 'update']) {
      const word = fixture();
      await assert.rejects(command(incidentsCmd, name).handler({ app: word.app, description: 'VPN down', number: 'INC0010023', priority: 'high' }), { message: /^--priority must be a number such as 1, got "high"\.$/ });
      assert.deepEqual([word.calls, word.writes], [[], []], `${name} sends nothing`);
    }
  });

  it('never reports success when the stored priority is not the one asked for', async () => {
    for (const [stored, message] of [['4', /^Created incidents INC0010099, but the instance stored priority 4, not 1, after jsn wrote impact 1, urgency 1\.$/],
      [undefined, /^Updated incidents INC0010023, but its priority could not be read back/]]) {
      const f = fixture({ stored });
      const name = stored ? 'create' : 'update';
      await assert.rejects(command(incidentsCmd, name).handler({ app: f.app, description: 'VPN down', number: 'INC0010023', priority: '1' }), error => {
        assert.equal(error.code, 'priority_mismatch');
        assert.match(error.message, message);
        return true;
      });
      assert.equal(f.writes.length, 1);
      assert.equal(f.app.lastOk, undefined);
    }
  });

  it('leaves other ticket families writing priority as before', async () => {
    const f = fixture();
    await command(changesCmd, 'create').handler({ app: f.app, description: 'Patch', priority: '2', field: ['impact=3'] });
    assert.deepEqual([f.calls.filter(call => call.table !== 'sys_db_object'), f.writes], [[], [{ table: 'change_request', body: { impact: '3', short_description: 'Patch', priority: '2' } }]]);
  });

  it('shows --priority on the real incidents update help', () => {
    const result = spawnSync(process.execPath, ['bin/jsn.js', 'incidents', 'update', '--help'], { encoding: 'utf8', env: { ...process.env, JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1' } });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /--priority +Priority such as 1, from the instance's priority lookup; writes impact and\s+urgency/);
  });
});
