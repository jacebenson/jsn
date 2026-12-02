import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { rolesCmd } from '../src/commands/roles.js';
import { yargs } from '../src/cli-adapter.js';
import { makeApp } from './support/app-test-helpers.js';
import { captureCommands, findHandler, wrapHandler } from './support/command-test-helpers.js';

const handler = name => findHandler(captureCommands(rolesCmd(wrapHandler)), name);
const ROLE_ID = '282bf1fac6112285017366cb5f867469';
const ADMIN_ID = '2831a114c611228501d4ea6c309d626d';
const roles = [
  { sys_id: ROLE_ID, name: 'x_app.editor', sys_scope: { value: 'global', display_value: 'Global' } },
  { sys_id: ADMIN_ID, name: 'admin', sys_scope: { value: 'global', display_value: 'Global' } },
];

function fakeApp() {
  const writes = [];
  const app = makeApp({ sdk: {
    list: async (table, params) => {
      const query = params.get('sysparm_query') || '';
      if (table !== 'sys_user_role') return [];
      return roles.filter(role => query === `sys_id=${role.sys_id}` || query === `name=${role.name}`);
    },
    create: async (table, data) => { writes.push(['create', table, data]); return { sys_id: 'new', name: data.name }; },
    update: async (table, id, data) => { writes.push(['update', table, id, data]); return { sys_id: id, ...data }; },
  } });
  return { app, writes };
}

describe('roles create and update named flags', () => {
  it('create writes each named flag to its field, with --assignable-by resolved to the role sys_id', async () => {
    const { app, writes } = fakeApp();
    await handler('create')({ app, name: 'x_app.editor', description: 'Edits app records', 'elevated-privilege': true, grantable: false, 'can-delegate': true, 'assignable-by': 'admin' });
    assert.deepEqual(writes, [['create', 'sys_user_role', {
      name: 'x_app.editor', description: 'Edits app records', elevated_privilege: true, grantable: false, can_delegate: true, assignable_by: ADMIN_ID,
    }]]);
  });

  it('update sends only the flags given, merged over -f fields', async () => {
    const { app, writes } = fakeApp();
    await handler('update')({ app, identifier: 'x_app.editor', field: ['suffix=editor'], grantable: false });
    assert.deepEqual(writes, [['update', 'sys_user_role', ROLE_ID, { suffix: 'editor', grantable: false }]]);
  });

  it('through the real parser, an update sends --no-grantable as false and leaves the unset booleans out', async () => {
    const seen = [];
    await yargs(['roles', 'update', 'x_app.editor', '--description', 'd', '--no-grantable']).command(rolesCmd(_fn => argv => { seen.push(argv); })).parse();
    const { app, writes } = fakeApp();
    await handler('update')({ ...seen[0], app });
    assert.deepEqual(writes, [['update', 'sys_user_role', ROLE_ID, { description: 'd', grantable: false }]]);
  });

  it('refuses with nothing to write, and an --assignable-by no role matches, before any write', async () => {
    const { app, writes } = fakeApp();
    await assert.rejects(handler('create')({ app }), /--name/);
    await assert.rejects(handler('update')({ app, identifier: 'x_app.editor' }), /--name/);
    await assert.rejects(handler('create')({ app, name: 'x_app.editor', 'assignable-by': 'no_such_role' }), /no_such_role|not found/i);
    roles[1].sys_id = '';
    await assert.rejects(handler('create')({ app, name: 'x_app.editor', 'assignable-by': 'admin' }), /sys_id/);
    roles[1].sys_id = ADMIN_ID;
    assert.equal(writes.length, 0);
  });

  it('lists the flags in roles create and roles update help', async () => {
    const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
    const env = { ...process.env, JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1' };
    for (const verb of ['create', 'update']) {
      const { stdout } = await promisify(execFile)(process.execPath, [cli, 'roles', verb, '--help'], { env, timeout: 15000 });
      for (const flag of ['--name', '--description', '--elevated-privilege', '--grantable', '--can-delegate', '--assignable-by']) assert.match(stdout, new RegExp(flag), `${verb} ${flag}`);
    }
  });
});
