// A list cut by --limit has to say so: 50 rows with `count: 50` read as the
// whole list when there are 71.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { recordProfiles, buildProfileCommand } from '../src/record-profiles.js';
import { columnsCmd } from '../src/commands/columns.js';
import { aliasesCmd } from '../src/commands/aliases.js';
import { b4rulesCmd } from '../src/commands/b4rules.js';
import { importCmd } from '../src/commands/import.js';
import { restmessageCmd } from '../src/commands/restmessage.js';
import { soapmessagesCmd } from '../src/commands/soapmessages.js';
import { usersCmd } from '../src/commands/users.js';
import { groupsCmd } from '../src/commands/groups.js';
import { groupMembersCmd } from '../src/commands/groupmembers.js';
import { groupRolesCmd } from '../src/commands/grouproles.js';
import { approvalsCmd } from '../src/commands/approvals.js';
import { atfCmd } from '../src/commands/atf.js';
import { catalogCmd } from '../src/commands/catalog.js';
import { decisiontablesCmd } from '../src/commands/decisiontables.js';
import { domainsCmd } from '../src/commands/domains.js';
import { flowsCmd } from '../src/commands/flows.js';
import { formsCmd } from '../src/commands/forms.js';
import { listsCmd } from '../src/commands/lists.js';
import { logsCmd } from '../src/commands/logs.js';
import { midserversCmd } from '../src/commands/midservers.js';
import { scopesCmd } from '../src/commands/scopes.js';
import { scrapiCmd } from '../src/commands/scrapi.js';
import { snippetsCmd } from '../src/commands/snippets.js';
import { updateSetsCmd } from '../src/commands/updatesets.js';
import { OutputWriter } from '../src/output.js';

const FAMILIES = [
  ['columns', columnsCmd, 'sys_dictionary'],
  ['aliases', aliasesCmd, 'sys_alias'],
  ['b4rules', b4rulesCmd, 'sys_script'],
  ['import', importCmd, 'sys_import_set'],
  ['restmessage', restmessageCmd, 'sys_rest_message'],
  ['soapmessages', soapmessagesCmd, 'sys_soap_message'],
  ['users', usersCmd, 'sys_user', 'user(s)'],
  ['groups', groupsCmd, 'sys_user_group', 'group(s)'],
  ['groupmembers', groupMembersCmd, 'sys_user_grmember', 'group member(s)'],
  ['grouproles', groupRolesCmd, 'sys_group_has_role', 'group role(s)'],
  ['approvals', approvalsCmd, 'sysapproval_approver', 'approval(s)'],
  ['atf', atfCmd, 'sys_atf_test', 'record(s)'],
  ['atf suites', atfCmd, 'sys_atf_test_suite', 'record(s)'],
  ['catalogitems', catalogCmd, 'sc_cat_item', 'catalog item(s)'],
  ['decisiontables', decisiontablesCmd, 'sys_decision', 'decision table(s)'],
  // domains first asks whether the domain table is there.
  ['domains', domainsCmd, 'domain', 'domain(s)', {}, ['1']],
  ['flows', flowsCmd, 'sys_hub_flow', 'flow(s)'],
  ['forms', formsCmd, 'sys_ui_form', 'form(s) for incident', { table: 'incident' }],
  ['lists', listsCmd, 'sys_ui_list', 'list view(s) for incident', { table: 'incident' }],
  ['logs', logsCmd, 'syslog', 'log entry(s)'],
  ['midservers', midserversCmd, 'ecc_agent', 'MID Server(s)'],
  ['scopes', scopesCmd, 'sys_scope', 'scope(s)'],
  ['scrapi', scrapiCmd, 'sys_ws_operation', 'operation(s)'],
  ['updatesets', updateSetsCmd, 'sys_update_set', 'update set(s)'],
  ['updatesets sources', updateSetsCmd, 'sys_update_set_source', 'update set source(s)'],
  // notifications list has its own paging.
  ...recordProfiles().filter(profile => (profile.kind || 'dev') === 'dev' && profile.name !== 'notifications')
    .map(profile => [profile.name, wrap => buildProfileCommand(profile.name, wrap), profile.table]),
];

const rows = count => Array.from({ length: count }, (_, index) => ({ sys_id: String(index).repeat(32), name: `r${index}`, element: `r${index}`, test: `t${index}` }));

async function list(build, argv, available, subcommand = 'list') {
  const commands = [];
  const y = { option: () => y, positional: () => y, epilogue: () => y, command(definition) { commands.push(definition); return y; } };
  build(handler => handler).builder(y);
  const out = { limits: [], tables: [] };
  await commands.find(command => command.command.split(' ')[0] === subcommand).handler({ columns: 'name', ...argv }, {
    sdk: {
      list: async (table, params) => {
        out.tables.push(table);
        out.limits.push(params.get('sysparm_limit'));
        // midservers events and issues first resolve one MID Server.
        return rows(table === 'ecc_agent' && subcommand !== 'list' ? 1 : available).slice(0, Number(params.get('sysparm_limit')));
      },
      listStrict: async () => { throw new Error('fixture: no metadata'); },
      get: async () => null,
      aggregateCount: async () => available,
      aggregate: async () => null,
    },
    requireInstance: () => {},
    output: { getFormat: () => 'json' },
    getEffectiveInstance: () => 'https://fixture.invalid',
    ok: (data, meta) => Object.assign(out, { data, meta }),
  });
  return out;
}

function written(format, { data, meta }) {
  let stdout = '';
  let stderr = '';
  new OutputWriter({ format, writer: { write: text => { stdout += text; } }, errorWriter: { write: text => { stderr += text; } } }).ok(data, meta);
  return { stdout, stderr };
}

describe('a list cut by --limit', () => {
  for (const [name, build, table, noun = `${name}(s)`, argv = {}, lookups = []] of FAMILIES) {
    const subcommand = name.split(' ')[1];
    it(`jsn ${name}${subcommand ? '' : ' list'} says more ${table} rows exist, and only then`, async () => {
      const cut = await list(build, { limit: 2, ...argv }, 3, subcommand);
      assert.deepEqual(cut.limits, [...lookups, '3'], 'one extra row, one request');
      assert.equal(cut.tables.at(-1), table);
      assert.equal(cut.data.count, 2);
      assert.deepEqual(cut.data.records.map(record => record.name), ['r0', 'r1']);
      assert.deepEqual(cut.data.pagination, { limit: 2, hasMore: true });
      assert.match(cut.data.warnings.join(' '), /first 2 records.*--limit/);
      assert.equal(cut.meta.summary, `2 ${noun}; more exist`);

      for (const available of [0, 1, 2]) {
        const whole = await list(build, { limit: 2, ...argv }, available, subcommand);
        assert.equal(whole.data.count, available);
        assert.equal('pagination' in whole.data, false);
        assert.equal('warnings' in whole.data, false);
        assert.equal(whole.meta.summary, `${available} ${noun}`);
      }
    });
  }

  it('is said for the tests of one ATF suite', async () => {
    const cut = await list(atfCmd, { limit: 2, suite: 'Smoke' }, 3);
    assert.deepEqual(cut.limits, ['1', '500', '3'], 'the suite, its members, then the tests');
    assert.deepEqual([cut.data.count, cut.data.suite, cut.data.pagination], [2, 'r0', { limit: 2, hasMore: true }]);
    assert.equal(cut.meta.summary, '2 record(s); more exist');
  });

  it('is said for flow executions, and not for the sample --summary reads', async () => {
    const cut = await list(flowsCmd, { limit: 2 }, 3, 'executions');
    assert.deepEqual(cut.limits, ['100', '3'], 'the field discovery, then one extra row');
    assert.deepEqual(cut.data.executions.map(execution => execution.flow), ['r0', 'r1']);
    assert.deepEqual([cut.data.count, cut.data.sample_count, cut.data.summary.count, cut.data.pagination], [2, 2, 2, { limit: 2, hasMore: true }]);
    assert.deepEqual(cut.data.warnings, ['Only the first 2 executions were read; raise --limit for the rest.']);
    assert.equal(cut.meta.summary, '2 flow execution(s); more exist');
    for (const format of ['json', 'quiet', 'styled']) assert.match(written(format, cut).stdout, /first 2 executions were read/, format);
    assert.match(written('markdown', cut).stdout, /; more exist/);

    const whole = await list(flowsCmd, { limit: 2 }, 2, 'executions');
    assert.deepEqual([whole.data.executions.length, 'pagination' in whole.data, 'warnings' in whole.data, whole.meta.summary], [2, false, false, '2 flow execution(s)']);
    const columns = result => written('csv', result).stdout.split('\n')[0];
    assert.equal(columns(cut), `${columns(whole)},pagination,warnings`);

    const summary = await list(flowsCmd, { limit: 2, summary: true }, 3, 'executions');
    assert.deepEqual([summary.limits, summary.data.sample_count, 'pagination' in summary.data, 'warnings' in summary.data], [['100', '2'], 2, false, false]);
    assert.equal(summary.meta.summary, '3 matching flow execution(s), 2 sampled');
  });

  // midservers issues shares the reader of midservers events.
  for (const [subcommand, table, label] of [['events', 'mid_server_event', 'lifecycle events'], ['issues', 'ecc_agent_issue', 'unresolved issues']]) {
    it(`is said for MID Server ${subcommand}, with the next offset, in every output format`, async () => {
      const read = (available, offset) => list(midserversCmd, { identifier: 'r0', limit: 2, offset }, available, subcommand);
      const cut = await read(3, 4);
      assert.deepEqual([cut.tables.at(-1), cut.limits.at(-1), cut.data.count], [table, '3', 2]);
      assert.deepEqual(cut.data.records.map(record => record.name), ['r0', 'r1']);
      assert.deepEqual(cut.data.pagination, { limit: 2, offset: 4, hasMore: true });
      assert.deepEqual(cut.data.warnings, [`More ${label} exist; use --offset 6 for the next page.`]);
      assert.equal(cut.meta.summary, `Showing 2 ${label} for MID Server 'r0' (offset 4); more exist`);
      for (const format of ['json', 'quiet']) assert.match(written(format, cut).stdout, /--offset 6/, format);
      assert.match(written('markdown', cut).stdout, /; more exist/);
      const { stdout } = written('styled', cut);
      assert.match(stdout, /^Showing 2 .* \(offset 4\); more exist\n/);
      assert.ok(stdout.includes(`\n${cut.data.warnings[0]}\n`), stdout);
      assert.match(written('csv', cut).stderr, /more available; next offset 6/);

      const whole = await read(2, 4);
      assert.deepEqual(whole.data.pagination, { limit: 2, offset: 4 });
      assert.equal('warnings' in whole.data, false);
      assert.equal(whole.meta.summary, `Showing 2 ${label} for MID Server 'r0' (offset 4)`);
      assert.doesNotMatch(whole.data._formatted, /[Mm]ore/);
    });
  }

  it('is said for a saved snippet, by the limit that applied', async t => {
    const saved = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-cut-'));
    t.after(() => {
      fs.rmSync(process.env.XDG_CONFIG_HOME, { recursive: true, force: true });
      if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = saved;
    });
    const save = limit => list(snippetsCmd, { name: 'mine', table: 'incident', limit, columns: undefined }, 0, 'save');
    const run = (limit, available) => list(snippetsCmd, { name: 'mine', limit }, available, 'run');
    for (const [stored, given, limit] of [[2, undefined, 2], [2, 3, 3], [undefined, undefined, 20]]) {
      await save(stored);
      const cut = await run(given, limit + 1);
      assert.deepEqual([cut.limits, cut.tables], [[String(limit + 1)], ['incident']]);
      assert.deepEqual([cut.data.count, cut.data.records], [limit, rows(limit)]);
      assert.deepEqual(cut.data.pagination, { limit, hasMore: true });
      assert.match(cut.data.warnings.join(' '), new RegExp(`first ${limit} records.*--limit`));
      assert.equal(cut.meta.summary, `${limit} record(s) from incident (snippet "mine"); more exist`);

      const whole = await run(given, limit);
      assert.deepEqual([whole.data.count, 'pagination' in whole.data, 'warnings' in whole.data, whole.meta.summary], [limit, false, false, `${limit} record(s) from incident (snippet "mine")`]);
    }
  });

  it('is named in every output format', async () => {
    const cut = await list(columnsCmd, { limit: 2 }, 3);
    for (const format of ['json', 'quiet', 'styled', 'markdown']) assert.match(written(format, cut).stdout, /first 2 records|more exist/, format);
    for (const format of ['csv', 'tsv']) assert.match(written(format, cut).stderr, /more available/, format);
  });

  it('keeps the missing-column warning beside the cut', async () => {
    const { data } = await list(columnsCmd, { limit: 2, columns: 'name,nope' }, 3);
    assert.deepEqual(data.missing_columns, ['nope']);
    assert.match(data.warnings.join(' '), /not returned by ServiceNow.*first 2 records/);
  });

  it('sends limit 0 as given, which the instance refuses', async () => {
    assert.deepEqual((await list(columnsCmd, { limit: 0 }, 3)).limits, ['0']);
  });

  it('lists what came back for a limit that is not positive, and claims no cut', async () => {
    const { limits, data, meta } = await list(usersCmd, { limit: -1 }, 3);
    assert.deepEqual([limits, data.count, 'pagination' in data, meta.summary], [['-1'], 2, false, '2 user(s)']);
  });

  it('keeps the cut when every field is asked for', async () => {
    const { data } = await list(usersCmd, { limit: 2, columns: '*' }, 3);
    assert.deepEqual(data.records, rows(2));
    assert.deepEqual(data.pagination, { limit: 2, hasMore: true });
  });
});
