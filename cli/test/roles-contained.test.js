// `jsn roles add-contained` and `remove-contained`: one sys_user_role_contains row,
// joined on raw sys_ids, previewed without --yes, and believed only on read-back.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { rolesCmd } from '../src/commands/roles.js';
import '../src/command-families.js';
import { isMutationCommand } from '../src/mutations.js';
import { makeApp } from './support/app-test-helpers.js';
import { captureCommands, findHandler, wrapHandler } from './support/command-test-helpers.js';

const commands = captureCommands(rolesCmd(wrapHandler));
const add = findHandler(commands, 'add-contained');
const remove = findHandler(commands, 'remove-contained');
const MANAGER = 'a1'.repeat(16);
const USER = 'b2'.repeat(16);
const LINK = 'c3'.repeat(16);
const roles = [
  { sys_id: MANAGER, name: 'x_acme.manager', elevated_privilege: 'false' },
  { sys_id: USER, name: 'x_acme.user', elevated_privilege: 'true' },
];

// links is the sys_user_role_contains table; afterWrite replaces it for the read-back when given.
function fixture({ links = [], afterWrite, stats = { groups: [{ stats: { count: '1' } }, { stats: { count: '2' } }] } } = {}) {
  const calls = [];
  let table = [...links];
  const sdk = {
    list: async (name, params) => {
      calls.push(['list', name, Object.fromEntries(params)]);
      const [, field, value] = /^(\w+)=(.*)$/.exec(params.get('sysparm_query')) || [];
      return name === 'sys_user_role' ? roles.filter(role => role[field] === value) : [];
    },
    listStrict: async (name, params) => { calls.push(['listStrict', name, Object.fromEntries(params)]); return table; },
    aggregate: async (name, opts) => { calls.push(['aggregate', name, opts]); if (stats instanceof Error) throw stats; return stats; },
    create: async (name, data) => { calls.push(['create', name, data]); table = afterWrite ?? [{ sys_id: LINK, role: data.role, contains: data.contains }]; return { sys_id: LINK }; },
    delete: async (name, sysId) => { calls.push(['delete', name, sysId]); table = afterWrite ?? table.filter(row => row.sys_id !== sysId); },
  };
  return { calls, app: makeApp({ sdk, format: 'text' }) };
}
const writes = calls => calls.filter(call => call[0] === 'create' || call[0] === 'delete');
const link = { sys_id: LINK, role: MANAGER, contains: USER };

afterEach(() => { process.exitCode = 0; });

describe('roles add-contained and remove-contained', () => {
  it('are mutations, so read-only profiles refuse them, and holders stays a read', () => {
    assert.equal(isMutationCommand({ _: ['roles', 'add-contained'] }), true);
    assert.equal(isMutationCommand({ _: ['roles', 'remove-contained'] }), true);
    assert.equal(isMutationCommand({ _: ['roles', 'holders'] }), false);
  });

  it('previews without --yes: who it reaches, the rerun, and no write', async () => {
    const { calls, app } = fixture();
    await add({ app, role: 'x_acme.manager', contained: 'x_acme.user' });
    assert.deepEqual(writes(calls), []);
    const { data, opts } = app.lastOk;
    assert.equal(data.dry_run, true);
    assert.equal(data.holders.distinct_users, 2);
    assert.match(data.rerun, /jsn roles add-contained x_acme\.manager x_acme\.user --yes/);
    assert.match(data._formatted, /Would make x_acme\.manager contain x_acme\.user, an elevated role\.\n2 user\(s\) hold x_acme\.manager/);
    assert.equal(opts.summary, 'Dry run: would make x_acme.manager contain x_acme.user, affecting 2 user(s); nothing written');
    assert.deepEqual(calls.find(call => call[0] === 'listStrict')[2], {
      sysparm_query: `role=${MANAGER}^contains=${USER}`, sysparm_fields: 'sys_id,role,contains', sysparm_limit: '10', sysparm_display_value: 'false',
    });
  });

  it('writes the row on raw sys_ids with --yes and reports it once the read-back shows it', async () => {
    const { calls, app } = fixture();
    await add({ app, role: 'x_acme.manager', contained: 'x_acme.user', yes: true });
    assert.deepEqual(writes(calls), [['create', 'sys_user_role_contains', { role: MANAGER, contains: USER }]]);
    assert.equal(app.lastOk.data.verified, true);
    assert.equal(app.lastOk.opts.summary, 'x_acme.manager now contains x_acme.user');
    assert.equal(process.exitCode, 0);
  });

  for (const [label, input, pattern, options] of [
    ['a role containing itself', { role: 'x_acme.user', contained: USER }, /cannot contain itself/],
    ['a link that is already there', { role: 'x_acme.manager', contained: 'x_acme.user' }, /already contains x_acme\.user\. Nothing was written/, { links: [link] }],
    ['a role that does not exist', { role: 'x_acme.nobody', contained: 'x_acme.user' }, /not found/i],
    ['an encoded query for a name', { role: 'x_acme.manager^ORname=admin', contained: 'x_acme.user' }, /Unsafe identifier/],
    ['an encoded query for the contained role', { role: 'x_acme.manager', contained: 'x_acme.user^ORname=admin' }, /Unsafe identifier/],
    ['an empty contained role', { role: 'x_acme.manager', contained: ' ' }, /needs the role and the role it contains/],
  ]) {
    it(`refuses ${label} with --yes and writes nothing`, async () => {
      const { calls, app } = fixture(options);
      await assert.rejects(add({ app, ...input, yes: true }), pattern);
      assert.deepEqual(writes(calls), []);
      if (/encoded query|empty/.test(label)) assert.deepEqual(calls, [], 'refused before any request');
    });
  }

  it('keeps the capture context in the rerun the preview prints', async () => {
    const { app } = fixture();
    await add({ app, role: 'x_acme.manager', contained: 'x_acme.user', expectScope: 'x_acme', expectUpdateSet: 'Acme roles' });
    assert.match(app.lastOk.data.rerun, /--yes --expect-scope x_acme --expect-update-set 'Acme roles'/);
  });

  it('refuses a link row that does not join the two roles, before any write', async () => {
    for (const row of [{ sys_id: LINK, role: USER, contains: USER }, { sys_id: LINK, role: MANAGER, contains: MANAGER }]) {
      const { calls, app } = fixture({ links: [row] });
      await assert.rejects(remove({ app, role: 'x_acme.manager', contained: 'x_acme.user', yes: true }), { code: 'malformed_response' });
      assert.deepEqual(writes(calls), []);
    }
  });

  it('exits nonzero when the read-back does not show the new row', async () => {
    const { app } = fixture({ afterWrite: [] });
    await add({ app, role: 'x_acme.manager', contained: 'x_acme.user', yes: true });
    assert.equal(app.lastOk.data.verified, false);
    assert.match(app.lastOk.data._formatted, /read-back says x_acme\.manager still does not contain x_acme\.user/);
    assert.equal(process.exitCode, 1);
  });

  it('removes the row with --yes, and refuses a link that is not there', async () => {
    const { calls, app } = fixture({ links: [link] });
    await remove({ app, role: 'x_acme.manager', contained: 'x_acme.user', yes: true });
    assert.deepEqual(writes(calls), [['delete', 'sys_user_role_contains', LINK]]);
    assert.equal(app.lastOk.opts.summary, 'x_acme.manager no longer contains x_acme.user');

    const missing = fixture();
    await assert.rejects(remove({ app: missing.app, role: 'x_acme.manager', contained: 'x_acme.user', yes: true }), /does not directly contain/);
    assert.deepEqual(writes(missing.calls), []);
  });

  it('exits nonzero when a removed row is still there on read-back', async () => {
    const { app } = fixture({ links: [link], afterWrite: [link] });
    await remove({ app, role: 'x_acme.manager', contained: 'x_acme.user', yes: true });
    assert.equal(app.lastOk.data.verified, false);
    assert.equal(process.exitCode, 1);
  });

  it('says the reach is unknown when the Stats API fails, rather than zero', async () => {
    const { app } = fixture({ links: [link], stats: new Error('HTTP 403') });
    await remove({ app, role: 'x_acme.manager', contained: 'x_acme.user' });
    assert.match(app.lastOk.data._formatted, /an unknown number of users \(Stats API unavailable \(HTTP 403\)\) hold x_acme\.manager and would lose x_acme\.user unless they hold it another way/);
  });
});
