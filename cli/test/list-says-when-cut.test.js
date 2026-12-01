// A list cut by --limit has to say so: 50 rows with `count: 50` read as the
// whole list when there are 71.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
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
  // notifications list has its own paging.
  ...recordProfiles().filter(profile => (profile.kind || 'dev') === 'dev' && profile.name !== 'notifications')
    .map(profile => [profile.name, wrap => buildProfileCommand(profile.name, wrap), profile.table]),
];

const rows = count => Array.from({ length: count }, (_, index) => ({ sys_id: String(index).repeat(32), name: `r${index}`, element: `r${index}` }));

async function list(build, argv, available) {
  const commands = [];
  const y = { option: () => y, positional: () => y, epilogue: () => y, command(definition) { commands.push(definition); return y; } };
  build(handler => handler).builder(y);
  const out = { limits: [], tables: [] };
  await commands.find(command => command.command === 'list').handler({ columns: 'name', ...argv }, {
    sdk: {
      list: async (table, params) => {
        out.tables.push(table);
        out.limits.push(params.get('sysparm_limit'));
        return rows(available).slice(0, Number(params.get('sysparm_limit')));
      },
      listStrict: async () => { throw new Error('fixture: no metadata'); },
      get: async () => null,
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
  for (const [name, build, table, noun = `${name}(s)`] of FAMILIES) {
    it(`jsn ${name} list says more ${table} rows exist, and only then`, async () => {
      const cut = await list(build, { limit: 2 }, 3);
      assert.deepEqual(cut.limits, ['3'], 'one extra row, one request');
      assert.equal(cut.tables.at(-1), table);
      assert.equal(cut.data.count, 2);
      assert.deepEqual(cut.data.records.map(record => record.name), ['r0', 'r1']);
      assert.deepEqual(cut.data.pagination, { limit: 2, hasMore: true });
      assert.match(cut.data.warnings.join(' '), /first 2 records.*--limit/);
      assert.equal(cut.meta.summary, `2 ${noun}; more exist`);

      for (const available of [0, 1, 2]) {
        const whole = await list(build, { limit: 2 }, available);
        assert.equal(whole.data.count, available);
        assert.equal('pagination' in whole.data, false);
        assert.equal('warnings' in whole.data, false);
        assert.equal(whole.meta.summary, `${available} ${noun}`);
      }
    });
  }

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
