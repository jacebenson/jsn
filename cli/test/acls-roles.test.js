import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { aclsCmd } from '../src/commands/acls.js';
import { isMutationCommand } from '../src/mutations.js';
import '../src/command-families.js';
import { makeApp } from './support/app-test-helpers.js';
import { captureCommands, findHandler, wrapHandler } from './support/command-test-helpers.js';

const handler = name => findHandler(captureCommands(aclsCmd(wrapHandler)), name);
const ACL = 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1';
const ACL_WRITE = 'a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2';
const ACL_GLOBAL = 'a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3';
const APP = 'f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1';
const OPERATION_ID = 'f6861c32c0a8016400647951e901525d';
const READER = 'b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1';
const WRITER = 'b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2';
const INTERNAL = 'b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3';
const SET = { sys_id: 'c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1', name: 'My changes' };
const roles = [{ sys_id: READER, name: 'x_app.reader' }, { sys_id: WRITER, name: 'x_app.writer' }, { sys_id: INTERNAL, name: 'snc_internal' }];

// A Table API stand-in that captures like the platform: each ACL or role row written or deleted gets a
// sys_update_xml row named <table>_<sys_id> in the session's set. explicitRoles adds snc_internal to a new ACL,
// capture: false captures nothing, seed holds update rows already there, dropWrites leaves role rows unchanged,
// failRole refuses that role's insert, noUpdate ignores an ACL update, noAclId answers an ACL insert without its sys_id,
// and lostAcl hides a new ACL from reads.
function fakeApp({ links = [[ACL, WRITER, 'l1']], dropWrites = false, explicitRoles = false, capture = true, seed = [], failRole, noUpdate = false, noAclId = false, lostAcl = false } = {}) {
  const calls = [];
  const writes = [];
  let next = 0;
  const newId = () => `e${String(++next).padStart(31, '0')}`;
  const scope = { value: APP, display_value: 'x_app' };
  const acls = [
    { sys_id: ACL, name: 'x_app_case', operation: { value: 'o1', display_value: 'read' }, type: { value: 'record', display_value: 'record' }, active: 'true', sys_scope: scope },
    { sys_id: ACL_WRITE, name: 'x_app_case', operation: { value: 'o2', display_value: 'write' }, type: { value: 'record', display_value: 'record' }, active: 'true', sys_scope: scope },
    { sys_id: ACL_GLOBAL, name: 'incident', operation: { value: 'write', display_value: 'write' }, type: { value: 'record', display_value: 'record' }, active: 'true', sys_scope: { value: 'global', display_value: 'Global' } },
  ];
  let rows = links.map(([acl, role, id]) => ({ sys_id: id, sys_security_acl: acl, sys_user_role: role }));
  const updates = [...seed];
  const captured = (table, id, action) => { if (capture) updates.push({ name: `${table}_${id}`, action, update_set: SET.sys_id }); };
  const addLink = data => { const row = { sys_id: newId(), ...data }; rows.push(row); captured('sys_security_acl_role', row.sys_id, 'INSERT_OR_UPDATE'); return row; };
  const app = makeApp({ mutationContext: { verified: true, scope: 'x_app', application_id: APP, update_set: SET }, sdk: {
    list: async (table, params) => {
      const query = params.get('sysparm_query');
      calls.push(['list', table, query]);
      if (table === 'sys_user_role') return roles.filter(r => query === `name=${r.name}` || query === `sys_id=${r.sys_id}`);
      if (table === 'sys_security_acl') return acls.filter(a => query === `sys_id=${a.sys_id}`);
      return [];
    },
    listStrict: async (table, params) => {
      const query = params.get('sysparm_query');
      calls.push(['listStrict', table, query]);
      if (table === 'sys_security_acl') {
        const [, name, op] = query.match(/^(?:sys_id|name)=([^^]+)(?:\^operation\.name=(.+))?$/) || [];
        if (lostAcl && !name.startsWith('a')) return [];
        return acls.filter(a => (a.sys_id === name || a.name === name) && (!op || a.operation.display_value === op)).slice(0, Number(params.get('sysparm_limit')));
      }
      if (table === 'sys_update_xml') {
        // Matched on name only, as a server ignoring the set clause would: jsn checks each row's set itself.
        const [, names] = query.match(/^update_set=\w+\^nameIN(.+)$/);
        return updates.filter(u => names.split(',').includes(u.name));
      }
      const [, acl] = query.match(/^sys_security_acl=(\w+)/) || [];
      return rows.filter(r => r.sys_security_acl === acl)
        .map(r => ({ ...r, sys_user_role: { value: r.sys_user_role, display_value: roles.find(x => x.sys_id === r.sys_user_role)?.name } }));
    },
    get: async (table, id) => acls.find(a => a.sys_id === id) || null,
    create: async (table, data) => {
      writes.push(['create', table, data]);
      if (table === 'sys_security_acl') {
        // An operation's sys_id is not always its name, and the insert reply holds only the sys_id.
        const acl = { ...data, sys_id: newId(), operation: { value: OPERATION_ID, display_value: data.operation }, sys_scope: scope };
        acls.push(acl);
        captured(table, acl.sys_id, 'INSERT_OR_UPDATE');
        if (explicitRoles) addLink({ sys_security_acl: acl.sys_id, sys_user_role: INTERNAL });
        return noAclId ? {} : { ...acl, operation: { link: 'https://x/api/now/table/sys_security_operation', value: OPERATION_ID } };
      }
      if (data.sys_user_role === failRole) throw new Error('Access forbidden (HTTP 403)');
      return dropWrites ? { sys_id: newId() } : addLink(data);
    },
    update: async (table, id, data) => {
      writes.push(['update', table, id, data]);
      if (!noUpdate) Object.assign(acls.find(a => a.sys_id === id), data);
      captured(table, id, 'INSERT_OR_UPDATE');
      return {};
    },
    delete: async (table, id) => {
      writes.push(['delete', table, id]);
      if (dropWrites) return;
      rows = rows.filter(r => r.sys_id !== id);
      captured(table, id, 'DELETE');
    },
  } });
  return { app, calls, writes, acls, rows };
}

afterEach(() => { process.exitCode = undefined; });

describe('acls roles', () => {
  it('add-role previews with the current roles and writes nothing, then --yes writes raw sys_ids and finds the row captured', async () => {
    const preview = fakeApp();
    await handler('add-role')({ app: preview.app, acl: 'x_app_case', role: 'x_app.reader', operation: 'read', yes: false });
    assert.deepEqual(preview.writes, []);
    const data = preview.app.lastOk.data;
    assert.equal(data.dry_run, true);
    assert.deepEqual(data.roles_before.map(r => r.name), ['x_app.writer']);
    assert.match(data._formatted, /Would add x_app\.reader to the read ACL x_app_case\.[\s\S]*captured in update set "My changes"/);
    assert.match(data.rerun, /acls add-role x_app_case x_app\.reader --operation read --yes/);

    const { app, writes, calls } = fakeApp();
    await handler('add-role')({ app, acl: 'x_app_case', role: 'x_app.reader', operation: 'read', yes: true });
    assert.deepEqual(writes, [['create', 'sys_security_acl_role', { sys_security_acl: ACL, sys_user_role: READER }]]);
    const out = app.lastOk.data;
    assert.equal(out.verified, true);
    assert.equal(out.capture.status, 'captured');
    assert.deepEqual(out.capture.captured, [{ name: 'sys_security_acl_role_e0000000000000000000000000000001', action: 'INSERT_OR_UPDATE' }]);
    assert.ok(calls.some(([, table, query]) => table === 'sys_update_xml' && query === `update_set=${SET.sys_id}^nameINsys_security_acl_role_e0000000000000000000000000000001`));
    assert.match(app.lastOk.opts.summary, /^Added x_app\.reader to the read ACL x_app_case; captured in update set "My changes"$/);
    assert.notEqual(process.exitCode, 1);
  });

  it('remove-role refuses to take away the last role unless --allow-no-roles, then deletes the link row and finds its DELETE captured', async () => {
    const refused = fakeApp();
    await assert.rejects(handler('remove-role')({ app: refused.app, acl: ACL, role: 'x_app.writer', yes: true }), /last role.*--allow-no-roles/s);
    assert.deepEqual(refused.writes, []);

    const { app, writes } = fakeApp();
    await handler('remove-role')({ app, acl: ACL, role: 'x_app.writer', yes: true, 'allow-no-roles': true });
    assert.deepEqual(writes, [['delete', 'sys_security_acl_role', 'l1']]);
    assert.equal(app.lastOk.data.verified, true);
    assert.deepEqual(app.lastOk.data.capture.captured, [{ name: 'sys_security_acl_role_l1', action: 'DELETE' }]);

    const two = fakeApp({ links: [[ACL, WRITER, 'l1'], [ACL, READER, 'l2']] });
    await handler('remove-role')({ app: two.app, acl: ACL, role: 'x_app.reader', yes: true });
    assert.deepEqual(two.writes, [['delete', 'sys_security_acl_role', 'l2']]);
    assert.notEqual(process.exitCode, 1);
  });

  it('refuses before any write: a role already there or not there, a name matching two ACLs, an unknown or repeated --role, and an unsafe name before any request', async () => {
    const { app, calls, writes } = fakeApp();
    await assert.rejects(handler('add-role')({ app, acl: ACL, role: 'x_app.writer', yes: true }), /already requires x_app\.writer/);
    await assert.rejects(handler('remove-role')({ app, acl: ACL, role: 'x_app.reader', yes: true }), /does not require x_app\.reader/);
    await assert.rejects(handler('add-role')({ app, acl: 'x_app_case', role: 'x_app.reader', yes: true }), /More than one ACL.*--operation/s);
    await assert.rejects(handler('add-role')({ app, acl: ACL_WRITE, role: 'x_app.reader', operation: 'read', yes: true }), /write ACL x_app_case, not read/);
    await assert.rejects(handler('add-role')({ app, acl: 'incident.*', role: 'x_app.reader', yes: true }), /Wildcard ACL names/);
    await assert.rejects(handler('add-role')({ app, acl: ACL_GLOBAL, role: 'x_app.reader' }), /ACL scope .*differs from verified intended scope/);
    const create = role => handler('create')({ app, _: ['acls', 'create'], field: ['name=x_app_case', 'operation=write'], role });
    await assert.rejects(create(['x_app.reader', 'x_app.nobody']), /x_app\.nobody/);
    await assert.rejects(create(['x_app.reader', READER]), /given more than once/);
    assert.deepEqual(writes, []);
    calls.length = 0;
    await assert.rejects(handler('add-role')({ app, acl: 'x_app_case', role: 'x^ORname=admin', yes: true }));
    await assert.rejects(handler('add-role')({ app, acl: ' ', role: 'x_app.reader', yes: true }), /Nothing was written/);
    await assert.rejects(create(['x^ORname=admin']));
    // The generic field check may read the table's columns; no role or ACL is looked up.
    assert.deepEqual(calls.filter(([, table]) => table === 'sys_user_role' || table.startsWith('sys_security_acl')), []);
    assert.equal(isMutationCommand({ _: ['acls', 'add-role'] }), true);
    assert.equal(isMutationCommand({ _: ['acls', 'remove-role'] }), true);
  });

  it('create --role inserts the ACL inactive, writes each role, drops the role the platform added, activates it and finds every row captured', async () => {
    const { app, writes, acls } = fakeApp({ explicitRoles: true });
    await handler('create')({ app, _: ['acls', 'create'], field: ['name=x_app_case.cost', 'operation=write'], role: ['x_app.writer', 'x_app.reader'] });
    const acl = acls.at(-1);
    assert.deepEqual(writes.map(w => w.slice(0, 2).join(' ')), ['create sys_security_acl', 'create sys_security_acl_role', 'create sys_security_acl_role', 'delete sys_security_acl_role', 'update sys_security_acl']);
    assert.equal(writes[0][2].active, 'false');
    assert.deepEqual(writes.slice(1, 3).map(w => w[2]), [{ sys_security_acl: acl.sys_id, sys_user_role: WRITER }, { sys_security_acl: acl.sys_id, sys_user_role: READER }]);
    assert.deepEqual(writes[4].slice(2), [acl.sys_id, { active: 'true' }]);
    const data = app.lastOk.data;
    assert.equal(data.sys_id, acl.sys_id);
    assert.equal(data.verified, true);
    assert.equal(data.active, true);
    assert.deepEqual(data.roles_after.map(r => r.name).sort(), ['x_app.reader', 'x_app.writer']);
    assert.deepEqual(data.removed_automatic_roles.map(r => r.name), ['snc_internal']);
    assert.equal(data.capture.status, 'captured');
    assert.deepEqual(data.capture.captured.map(c => c.action), ['INSERT_OR_UPDATE', 'DELETE', 'INSERT_OR_UPDATE', 'INSERT_OR_UPDATE']);
    assert.match(data._formatted, /Removed snc_internal, which the platform added/);
    assert.match(app.lastOk.opts.summary, /^Created the write ACL x_app_case\.cost requiring/);
    assert.notEqual(process.exitCode, 1);

    const asked = fakeApp({ explicitRoles: true });
    await handler('create')({ app: asked.app, _: ['acls', 'create'], field: ['name=x_app_case.cost', 'operation=write'], role: ['snc_internal'] });
    assert.deepEqual(asked.writes.map(w => w.slice(0, 2).join(' ')), ['create sys_security_acl', 'update sys_security_acl']);
    assert.equal(asked.app.lastOk.data.verified, true);
    assert.deepEqual(asked.app.lastOk.data.roles_after.map(r => r.name), ['snc_internal']);

    const kept = fakeApp();
    await handler('create')({ app: kept.app, _: ['acls', 'create'], field: ['name=x_app_case.cost', 'operation=write', 'active=false'], role: ['x_app.reader'] });
    assert.equal(kept.writes.some(w => w[0] === 'update'), false);
    assert.equal(kept.app.lastOk.data.verified, true);
    assert.equal(kept.app.lastOk.data.active, false);
  });

  it('exits nonzero when the read-back or the capture does not show the write, and a failed role leaves the new ACL inactive', async () => {
    const dropped = fakeApp({ dropWrites: true });
    await handler('add-role')({ app: dropped.app, acl: ACL, role: 'x_app.reader', yes: true });
    assert.equal(dropped.writes.length, 1);
    assert.equal(dropped.app.lastOk.data.verified, false);
    assert.equal(dropped.app.lastOk.data.capture.status, 'unchecked');
    assert.equal(process.exitCode, 1);
    process.exitCode = undefined;

    // The set holds an earlier INSERT of the row, and another set holds its DELETE: neither is this delete's capture.
    const uncaptured = fakeApp({ capture: false, seed: [{ name: 'sys_security_acl_role_l1', action: 'INSERT_OR_UPDATE', update_set: SET.sys_id },
      { name: 'sys_security_acl_role_l1', action: 'DELETE', update_set: 'd1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1' }] });
    await handler('remove-role')({ app: uncaptured.app, acl: ACL, role: 'x_app.writer', yes: true, 'allow-no-roles': true });
    assert.equal(uncaptured.app.lastOk.data.verified, true);
    assert.equal(uncaptured.app.lastOk.data.capture.status, 'missing');
    assert.match(uncaptured.app.lastOk.opts.summary, /capture is missing/);
    assert.equal(process.exitCode, 1);
    process.exitCode = undefined;

    const failed = fakeApp({ failRole: READER });
    await handler('create')({ app: failed.app, _: ['acls', 'create'], field: ['name=x_app_case.cost', 'operation=write'], role: ['x_app.writer', 'x_app.reader'] });
    assert.equal(failed.writes.some(w => w[0] === 'update'), false);
    assert.equal(failed.acls.at(-1).active, 'false');
    const data = failed.app.lastOk.data;
    assert.equal(data.verified, false);
    assert.equal(data.active, false);
    assert.match(data._formatted, /left inactive: Access forbidden/);
    assert.equal(process.exitCode, 1);
    process.exitCode = undefined;

    const create = options => fakeApp(options);
    for (const [options, message] of [[{ dropWrites: true }, /read back as no role, not x_app\.reader/], [{ noUpdate: true }, /reads back inactive/], [{ lostAcl: true }, /^the ACL could not be read back$/]]) {
      const run = create(options);
      await handler('create')({ app: run.app, _: ['acls', 'create'], field: ['name=x_app_case.cost', 'operation=write'], role: ['x_app.reader'] });
      assert.equal(run.app.lastOk.data.verified, false);
      assert.match(run.app.lastOk.data.error, message);
      assert.equal(process.exitCode, 1);
      process.exitCode = undefined;
    }
    const uncapturedCreate = create({ capture: false });
    await handler('create')({ app: uncapturedCreate.app, _: ['acls', 'create'], field: ['name=x_app_case.cost', 'operation=write'], role: ['x_app.reader'] });
    assert.equal(uncapturedCreate.app.lastOk.data.verified, true);
    assert.equal(uncapturedCreate.app.lastOk.data.capture.status, 'missing');
    assert.equal(process.exitCode, 1);
    process.exitCode = undefined;
    const noId = create({ noAclId: true });
    await assert.rejects(handler('create')({ app: noId.app, _: ['acls', 'create'], field: ['name=x_app_case.cost', 'operation=write'], role: ['x_app.reader'] }), /returned no sys_id, so no role was written/);
    assert.deepEqual(noId.writes.map(w => w[1]), ['sys_security_acl']);
  });
});
