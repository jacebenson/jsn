// Tests for groups, groupmembers, grouproles commands
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { groupsCmd } from '../src/commands/groups.js';
import { groupMembersCmd } from '../src/commands/groupmembers.js';
import { groupRolesCmd } from '../src/commands/grouproles.js';
import { makeApp } from './support/app-test-helpers.js';
import { OutputWriter } from '../src/output.js';
import { captureCommands, findHandler, wrapHandler } from './support/command-test-helpers.js';

for (const [name, factory, expected] of [
  ['Groups', groupsCmd, ['list', 'show', 'create', 'update', 'delete']],
  ['GroupMembers', groupMembersCmd, ['list', 'add', 'remove']],
  ['GroupRoles', groupRolesCmd, ['list', 'add', 'remove']],
]) {
  describe(`${name} Command`, () => {
    it('defines the expected subcommands', () => {
      const names = captureCommands(factory(wrapHandler)).map(s => s.command.split(' ')[0]);
      for (const name of expected) assert.ok(names.includes(name), `should have ${name}`);
    });
  });
}

describe('Groups handlers', () => {
  it('list should call sdk.list with sys_user_group', async () => {
    let listTable = '';
    const app = makeApp({ sdk: {
      list: async (table) => { listTable = table; return []; },
    } });
    await findHandler(groupsCmd(wrapHandler), 'list')({ app, _: ['list'], query: '', columns: '', limit: 20 });
    assert.strictEqual(listTable, 'sys_user_group');
  });

  it('create should call sdk.create with sys_user_group', async () => {
    let createTable = '';
    let createData = {};
    const app = makeApp({ sdk: {
      create: async (table, data) => {
        createTable = table;
        createData = data;
        return { sys_id: 'g123', name: 'Test Group' };
      },
    } });
    await findHandler(groupsCmd(wrapHandler), 'create')({ app, _: ['create'], name: 'Test Group', manager: 'manager.user' });
    assert.strictEqual(createTable, 'sys_user_group');
    assert.strictEqual(createData.name, 'Test Group');
    assert.strictEqual(createData.manager, 'manager.user');
  });
});

describe('groups show', () => {
  const group = { sys_id: { value: 'g1', display_value: 'g1' }, name: { value: 'Team A', display_value: 'Team A' } };
  const run = (argv, list) => {
    const calls = [];
    const app = makeApp({ sdk: { list: async (table, params) => { calls.push([table, Object.fromEntries(params)]); return list(table); } } });
    return { app, calls, done: findHandler(groupsCmd(wrapHandler), 'show')({ app, _: ['groups', 'show'], ...argv }) };
  };

  it('reads members and roles by the raw group sys_id, bounded at 100, under _essential', async () => {
    const { app, calls, done } = run({ name: 'Team A' }, table => table === 'sys_user_group' ? [structuredClone(group)]
      : table === 'sys_user_grmember' ? [{ sys_id: 'm1', user: { value: 'u1', display_value: 'Abel Tuter' } }] : []);
    await done;
    assert.deepStrictEqual(calls.slice(1).map(([table, p]) => [table, p.sysparm_query, p.sysparm_limit, p.sysparm_fields]), [
      ['sys_user_grmember', 'group=g1^ORDERBYuser.user_name', '101', 'sys_id,user.user_name,user'],
      ['sys_group_has_role', 'group=g1^ORDERBYrole', '101', 'sys_id,role,inherits'],
    ]);
    const { _essential: e, _context } = app.outputCalls[0].data;
    assert.strictEqual(_context.table, 'sys_user_group');
    let styled = '';
    new OutputWriter({ format: 'styled', writer: { write: text => { styled += text; } } }).ok(app.outputCalls[0].data);
    assert.match(styled, /name:\s+Team A/, 'the terminal prints the record card');
    assert.match(styled, /─ Essential: members \(1 loaded\) ─\n {2}user: Abel Tuter\n/);
    assert.match(styled, /─ Essential: roles \(0 loaded\) ─/);
    assert.strictEqual(e.members.loaded, 1);
    assert.strictEqual(e.members.records[0].user.display_value, 'Abel Tuter');
    assert.strictEqual(e.roles.status, 'loaded');
    assert.strictEqual(e.roles.loaded, 0);
    assert.match(e.roles.visibility, /ACLs/);
  });

  it('marks a denied child read unavailable and still shows the group', async () => {
    const { app, done } = run({ name: 'Team A' }, table => {
      if (table === 'sys_group_has_role') throw Object.assign(new Error('denied'), { status: 403 });
      return table === 'sys_user_group' ? [structuredClone(group)] : [];
    });
    await done;
    const { data } = app.outputCalls[0];
    assert.strictEqual(data.name.value, 'Team A');
    assert.strictEqual(data._essential.members.status, 'loaded');
    assert.deepStrictEqual([data._essential.roles.status, data._essential.roles.error.code], ['unavailable', 'forbidden']);
  });

  it('--no-essential reads the group alone', async () => {
    const { app, calls, done } = run({ name: 'Team A', essential: false }, () => [structuredClone(group)]);
    await done;
    assert.deepStrictEqual(calls.map(([table]) => table), ['sys_user_group']);
    assert.strictEqual(app.outputCalls[0].data._essential, undefined);
  });
});

describe('groups delete', () => {
  const run = (sdk, argv) => {
    const app = makeApp({ sdk });
    return { app, done: findHandler(groupsCmd(wrapHandler), 'delete')({ app, _: ['groups', 'delete'], ...argv }) };
  };

  it('looks the name up exactly, asks for at most two rows and deletes the raw sys_id with --force', async () => {
    const calls = [];
    const { app, done } = run({
      list: async (table, params) => { calls.push(['list', table, Object.fromEntries(params)]); return [{ sys_id: { value: 'g1', display_value: 'g1' }, name: 'Team A' }]; },
      delete: async (...args) => { calls.push(['delete', ...args]); },
    }, { name: 'Team A', force: true });
    await done;
    assert.deepStrictEqual(calls, [
      ['list', 'sys_user_group', { sysparm_query: 'name=Team A', sysparm_limit: '2', sysparm_display_value: 'all', sysparm_fields: 'sys_id,name' }],
      ['delete', 'sys_user_group', 'g1'],
    ]);
    assert.deepStrictEqual(app.outputCalls, [{ data: { identifier: 'Team A', message: 'Group deleted' }, opts: { summary: 'Deleted group Team A' } }]);
  });

  it('refuses a name that matches two groups, even with --force, and deletes nothing', async () => {
    let deletes = 0;
    const { app, done } = run({
      list: async () => [{ sys_id: 'g1', name: 'Team A' }, { sys_id: 'g2', name: 'Team A' }],
      delete: async () => { deletes++; },
    }, { name: 'Team A', force: true });
    await assert.rejects(done, (err) => {
      assert.strictEqual(err.code, 'ambiguous');
      assert.match(err.message, /Multiple Group found matching exact name: Team A/);
      return true;
    });
    assert.strictEqual(deletes, 0);
    assert.deepStrictEqual(app.outputCalls, []);
  });

  for (const [label, name, prompt, hint] of [
    ['a name', 'Team A', /^Delete group Team A .+confirmation required/, /jsn groups delete 'Team A' --force/],
    ['a sys_id, naming the group it found', 'a'.repeat(32), new RegExp(`^Delete group Team A \\(${'a'.repeat(32)}\\) .+confirmation required`), new RegExp(`jsn groups delete ${'a'.repeat(32)} --force`)],
  ]) {
    it(`without --force refuses ${label} with a rerun line and deletes nothing`, async () => {
      const previous = process.env.JSN_NO_PROMPTS;
      process.env.JSN_NO_PROMPTS = '1';
      try {
        let deletes = 0;
        const { app, done } = run({
          list: async () => [{ sys_id: 'g1', name: { value: 'Team A', display_value: 'Team A' } }],
          delete: async () => { deletes++; },
        }, { name });
        await assert.rejects(done, (err) => {
          assert.strictEqual(err.code, 'confirmation_required');
          assert.match(err.message, prompt);
          assert.match(err.hint, hint);
          return true;
        });
        assert.strictEqual(deletes, 0);
        assert.deepStrictEqual(app.outputCalls, []);
      } finally {
        if (previous === undefined) delete process.env.JSN_NO_PROMPTS; else process.env.JSN_NO_PROMPTS = previous;
      }
    });
  }

  it('reports a missing group as not found without a sys_id prefix match, and deletes nothing', async () => {
    let deletes = 0;
    const queries = [];
    const { done } = run({ list: async (_table, params) => { queries.push(params.get('sysparm_query')); return []; }, delete: async () => { deletes++; } }, { name: 'Nobody', force: true });
    await assert.rejects(done, { code: 'not_found', message: 'Group not found: Nobody' });
    assert.deepStrictEqual(queries, ['name=Nobody', 'sys_id=Nobody']);
    assert.strictEqual(deletes, 0);
  });
});

describe('groups update', () => {
  const run = (argv, users = [{ sys_id: { value: 'u1', display_value: 'u1' }, user_name: 'beth.anglin' }], update = data => ({ sys_id: 'g1', ...data })) => {
    const calls = [];
    const app = makeApp({ sdk: {
      list: async (table, params) => { calls.push(['list', table, params.get('sysparm_query')]); return table === 'sys_user_group' ? [{ sys_id: 'g1' }] : users; },
      update: async (...args) => { calls.push(['update', ...args]); return update(args[2]); },
    } });
    return { app, calls, done: findHandler(groupsCmd(wrapHandler), 'update')({ app, _: ['groups', 'update'], ...argv }) };
  };

  it('writes --name, --description, --email and the manager as a raw sys_id looked up by exact user_name', async () => {
    const { app, calls, done } = run({ identifier: 'Team A', name: 'Team B', manager: 'beth.anglin', description: 'Desk', email: 'b@example.com', field: ['type=itil'] });
    await done;
    assert.deepStrictEqual(calls, [
      ['list', 'sys_user_group', 'name=Team A'],
      ['list', 'sys_user', 'user_name=beth.anglin'],
      ['update', 'sys_user_group', 'g1', { type: 'itil', name: 'Team B', manager: 'u1', description: 'Desk', email: 'b@example.com' }],
    ]);
    assert.strictEqual(app.outputCalls[0].opts.breadcrumbs[0].cmd, "jsn groups show 'Team B'");
  });

  it('--manager "" clears the manager without a user lookup', async () => {
    const { calls, done } = run({ identifier: 'Team A', manager: '' });
    await done;
    assert.deepStrictEqual(calls.at(-1), ['update', 'sys_user_group', 'g1', { manager: '' }]);
    assert.strictEqual(calls.length, 2);
  });

  for (const [label, argv, message] of [
    ['no change', {}, /Nothing to update/],
    ['an empty --name', { name: ' ' }, /--name cannot be empty/],
  ]) {
    it(`refuses ${label} before any request`, async () => {
      const { calls, done } = run({ identifier: 'Team A', ...argv });
      await assert.rejects(done, { code: 'usage_error', message });
      assert.deepStrictEqual(calls, []);
    });
  }

  it('refuses a manager that matches no user and writes nothing', async () => {
    const { calls, done } = run({ identifier: 'Team A', manager: 'nobody' }, []);
    await assert.rejects(done, { code: 'not_found' });
    assert.ok(!calls.some(([kind]) => kind === 'update'));
  });

  it('exits 1 naming a flag that did not read back as written, as when a field write ACL skips it', async () => {
    const { app, done } = run({ identifier: 'Team A', manager: 'beth.anglin', email: 'b@example.com' }, undefined, data => ({ sys_id: 'g1', email: data.email, manager: 'old' }));
    try {
      await done;
      assert.strictEqual(process.exitCode, 1);
      const [{ data, opts }] = app.outputCalls;
      assert.deepStrictEqual([data.verified, data.unapplied], [false, ['manager']]);
      assert.match(opts.summary, /unconfirmed: manager did not read back/);
    } finally { process.exitCode = 0; }
  });

  it('refuses a matched manager with no readable sys_id and writes nothing', async () => {
    const { calls, done } = run({ identifier: 'Team A', manager: 'beth.anglin' }, [{ user_name: 'beth.anglin' }]);
    await assert.rejects(done, /no readable sys_id/);
    assert.ok(!calls.some(([kind]) => kind === 'update'));
  });

  it('refuses a manager user_name two users share and writes nothing', async () => {
    const { calls, done } = run({ identifier: 'Team A', manager: 'dup' }, [{ sys_id: 'u1' }, { sys_id: 'u2' }]);
    await assert.rejects(done, { code: 'ambiguous' });
    assert.ok(!calls.some(([kind]) => kind === 'update'));
  });
});

describe('GroupRoles bare help', () => {
  it('names sys_group_has_role, the table every subcommand reads and writes', (t) => {
    const lines = [];
    t.mock.method(console, 'log', (...args) => lines.push(args.join(' ')));
    groupRolesCmd(wrapHandler).handler();
    assert.strictEqual(lines[0], 'Manage group roles in sys_group_has_role.');
  });
});
