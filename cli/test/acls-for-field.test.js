import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aclsCmd } from '../src/commands/acls.js';
import { isMutationCommand } from '../src/mutations.js';
import { makeApp } from './support/app-test-helpers.js';
import { captureCommands, findHandler, wrapHandler } from './support/command-test-helpers.js';

const id = n => n.toString(16).padStart(32, '0');
const field = (value, display = value) => ({ value, display_value: display });
const TABLES = ['x_app_request', 'x_app_base'];
const ITIL = id(900), MANAGER = id(901), GONE = id(902);
const roleNames = { [ITIL]: 'itil', [MANAGER]: 'x_app.manager', [GONE]: '' };

function acl(n, name, operation, rest = {}) {
  return { sys_id: field(id(n)), name: field(name), 'operation.name': field(operation), type: field('record'), active: field('true'), decision_type: field('allow', 'Allow If'),
    condition: field(''), applies_to: field(''), script: field(''), advanced: field('false'), security_attribute: field(''), admin_overrides: field('true'), sys_scope: field('global', 'Global'), ...rest };
}
const script = { script: field('answer = gs.hasRole("itil");'), advanced: field('true') };
const ACLS = [
  acl(1, '*.*', 'write', script),
  acl(2, '*', 'read', script),
  acl(3, 'x_app_base', 'read'),
  acl(4, 'x_app_request', 'read'),
  acl(5, 'x_app_request.*', 'write', { condition: field('active=true^EQ') }),
  acl(6, '*.notes', 'write'),
  acl(7, 'x_app_base.notes', 'write'),
  acl(8, 'x_app_request.notes', 'write'),
  acl(9, 'x_app_base.*', 'write', { decision_type: field('deny', 'Deny Unless'), applies_to: field('state=3'), condition: field('EQ') }),
  acl(10, '*.*', 'create', script),
  acl(11, 'x_app_request.notes', 'create', { active: field('false') }),
  acl(12, '*.[string]', 'write', { security_attribute: field(id(77), 'UserIsAuthenticated') }),
  acl(13, 'x_app_request', 'delete'),
  acl(14, 'x_app_request', 'delete'),
  acl(15, '*', 'delete', { decision_type: field('deny', 'Deny Unless'), ...script }),
  acl(16, '*', 'delete', { decision_type: field('deny', 'Deny Unless'), ...script }),
];
const LINKS = [[4, ITIL], [4, MANAGER], [5, ITIL], [6, ITIL], [7, GONE], [9, MANAGER], [13, '']];

function fakeApp({ acls = ACLS, links = LINKS, dictionary, format = 'json' } = {}) {
  const calls = [];
  const app = makeApp({ format, sdk: { listStrict: async (table, params) => {
    const query = params.get('sysparm_query');
    calls.push({ table, query, limit: params.get('sysparm_limit'), fields: params.get('sysparm_fields') });
    if (table === 'sys_db_object') return [{ sys_id: field(id(500)), name: field(TABLES[0]), super_class: field(id(501)), 'super_class.sys_id': field(id(501)), 'super_class.name': field(TABLES[1]), 'super_class.super_class': field('') }];
    if (table === 'sys_dictionary') return dictionary ?? [{ name: field(TABLES[1]), element: field('notes'), internal_type: field('string', 'String') }];
    if (table === 'sys_security_acl') { if (acls instanceof Error) throw acls; return acls; }
    if (table === 'sys_security_acl_role') {
      if (links instanceof Error) throw links;
      return links.map(([n, role], i) => ({ sys_id: field(id(700 + i)), sys_security_acl: field(id(n)), sys_user_role: field(role, roleNames[role]) }));
    }
    throw new Error(`unexpected read of ${table}`);
  } } });
  const run = async (column = 'x_app_request.notes') => { await findHandler(captureCommands(aclsCmd(wrapHandler)), 'for')({ app, _: ['acls', 'for'], column }); return app.lastOk; };
  return { app, calls, run };
}
const places = rules => rules.map(rule => [rule.step, rule.name, rule.decision_type]);

// One registered test: the suite is at its 1,000-test ceiling.
test('acls for <table>.<field> lists each operation\'s rules in order, says what stands in for a missing field rule, and refuses what it cannot trust', async () => {
  // Every operation, wildcards and parents included, from bounded reads.
  {
    const { run, calls } = fakeApp();
    const { data } = await run();
    assert.deepEqual(data.tables, TABLES);
    assert.deepEqual(data.operations.map(op => op.operation), ['read', 'write', 'create', 'delete']);
    const [read, write, create, remove] = data.operations;
    assert.deepEqual(places(read.table_rules), [[1, 'x_app_request', 'allow'], [2, 'x_app_base', 'allow'], [3, '*', 'allow']]);
    assert.deepEqual(places(write.field_rules), [
      [1, 'x_app_base.*', 'deny'], [2, 'x_app_request.notes', 'allow'], [3, 'x_app_base.notes', 'allow'], [4, '*.notes', 'allow'],
      [5, 'x_app_request.*', 'allow'], [6, '*.*', 'allow'], [null, '*.[string]', 'allow']]);
    assert.deepEqual(write.field_rules.map(rule => rule.from), ['parent table, any field', 'this field', 'parent table field', 'any table, this field', 'this table, any field', 'any table, any field', 'data type']);
    assert.deepEqual(read.table_rules[0].roles, [{ sys_id: ITIL, name: 'itil' }, { sys_id: MANAGER, name: 'x_app.manager' }]);
    assert.deepEqual(write.field_rules[2].roles, [{ sys_id: GONE, name: null }], 'a role whose name does not come back is not given one');
    const [deny] = write.field_rules;
    assert.equal(deny.has_condition, false, 'EQ alone is no condition');
    assert.equal(deny.applies_to, 'state=3');
    assert.equal(write.field_rules[4].has_condition, true);
    assert.equal(write.field_rules[5].has_script, true);
    assert.deepEqual(places(remove.table_rules), [[1, '*', 'deny'], [2, '*', 'deny'], [3, 'x_app_request', 'allow'], [3, 'x_app_request', 'allow']], 'each Deny Unless rule is its own step; Allow If rules on one name share one');
    assert.deepEqual(remove.table_rules[2].roles, [{ sys_id: null, name: null }], 'a required role the reply leaves blank is not dropped');
    assert.deepEqual([write.own_field_rule, create.own_field_rule, remove.own_field_rule], [true, false, false]);

    const read1 = calls.find(call => call.table === 'sys_security_acl');
    assert.equal(read1.query, 'type=record^operation.nameINread,write,create,delete^nameINx_app_request.notes,x_app_base.notes,*.notes,x_app_request.*,x_app_base.*,*.*,*.[string],x_app_request,x_app_base,*^ORDERBYname');
    assert.equal(read1.limit, '501');
    assert.match(calls.find(call => call.table === 'sys_security_acl_role').query, /^sys_security_aclIN0{31}1,/);
    assert.ok(calls.every(call => Number(call.limit) > 0));
    assert.equal(isMutationCommand({ _: ['acls', 'for'] }), false);
  }

  // No field rule of its own, what applies instead, and no verdict.
  {
    const { run } = fakeApp({ format: 'styled' });
    const { data } = await run();
    const [read, write, create, remove] = data.operations;
    assert.equal(write.applies_instead, null);
    assert.equal(create.field_note, 'No active create rule on x_app_request.notes itself (1 inactive). The first field rule in its place is *.*. As shipped, that rule gives create the same conditions as write.');
    assert.deepEqual(create.applies_instead, { name: '*.*', from: 'any table, any field' });
    assert.deepEqual(create.field_rules.map(rule => [rule.step, rule.name, rule.active]), [[1, '*.*', true], [null, 'x_app_request.notes', false]]);
    assert.equal(read.field_note, 'No active read rule on x_app_request.notes itself, and no other field rule matches it: only the table rules apply.');
    assert.equal(remove.applies_instead, null);
    // A Deny Unless rule gates access without granting it, so it never stands in for the missing rule.
    const denied = await fakeApp({ acls: ACLS.filter(row => !['x_app_request.notes', '*.[string]'].includes(row.name.value)) }).run();
    assert.equal(denied.data.operations[1].field_rules[0].decision_type, 'deny');
    assert.equal(denied.data.operations[1].applies_instead.name, 'x_app_base.notes');
    const writeNote = async (...acls) => { const [, op] = (await fakeApp({ acls, links: [] }).run()).data.operations; return [op.own_field_rule, op.applies_instead?.name, op.field_note]; };
    const deny = { decision_type: field('deny', 'Deny Unless') };
    assert.deepEqual(await writeNote(acl(1, '*.[string]', 'write'), acl(2, 'x_app_base.*', 'write', deny)), [false, undefined,
      'No active write rule on x_app_request.notes itself. The only other field rules that match are Deny Unless or data type rules: x_app_base.*, *.[string].']);
    assert.deepEqual(await writeNote(acl(1, 'x_app_request.notes', 'write', deny), acl(2, '*.*', 'write')), [true, '*.*',
      'The active write rule on x_app_request.notes itself is Deny Unless, which restricts access and does not grant it. The first Allow If field rule is *.*.']);
    assert.deepEqual(await writeNote(acl(1, 'x_app_request.notes', 'write', deny)), [true, undefined,
      'The active write rule on x_app_request.notes itself is Deny Unless, which restricts access and does not grant it, and no other field rule matches it: only it and the table rules apply.']);
    const human = data._formatted;
    assert.match(human, /^ACLs for x_app_request\.notes \(string, defined on x_app_base\)/);
    assert.match(human, /\ncreate\n {2}No active create rule on x_app_request\.notes itself \(1 inactive\)\./);
    assert.match(human, /2\. x_app_request\.notes \(this field\): Allow If, empty \(no role returned, .* which ServiceNow documents as denying access/);
    assert.match(human, /x_app_request \(this table\): Allow If, roles \(a required role not returned\)/);
    assert.match(human, /1\. x_app_base\.\* \(parent table, any field\): Deny Unless, roles x_app\.manager, applies to state=3/);
    assert.match(human, /3\. x_app_base\.notes \(parent table field\): Allow If, roles 0{29}386 \(no name returned\)/);
    assert.match(human, /-\. x_app_request\.notes \(this field\): inactive, Allow If/);
    assert.match(human, /rules, not a verdict/);
    assert.match(data.interpretation, /Data type rules have no step/);
    assert.match(human, /jsn access-analyzer check --user <user> --table x_app_request --record <sys_id>/);
  }

  // A bad column is refused before any request; an unknown field, unreadable rules or a reply it cannot trust after one.
  {
    for (const bad of ['incident', 'incident.', '.notes', 'incident.a.b', 'incident.a^ORb', 'inc*dent.notes']) {
      const { run, calls } = fakeApp();
      await assert.rejects(run(bad), { code: 'usage_error' }, bad);
      assert.equal(calls.length, 0, bad);
    }
    const unknown = fakeApp({ dictionary: [] });
    await assert.rejects(unknown.run(), error => error.code === 'not_found' && /jsn columns list --table x_app_request/.test(error.hint));
    assert.ok(!unknown.calls.some(call => call.table === 'sys_security_acl'));
    await assert.rejects(fakeApp({ acls: [] }).run(), /No ACL was returned.* this account cannot read sys_security_acl/);
    await assert.rejects(fakeApp({ acls: [acl(1, 'incident', 'read')] }).run(), /Malformed sys_security_acl response/);
    await assert.rejects(fakeApp({ links: [[50, ITIL]] }).run(), /Malformed sys_security_acl_role response/);
    const denied = Object.assign(new Error('Access forbidden (HTTP 403)'), { status: 403 });
    await assert.rejects(fakeApp({ links: denied }).run(), /403/);
    await assert.rejects(fakeApp({ acls: Array.from({ length: 501 }, (_, n) => acl(n + 1, '*', 'read')) }).run(), /More than 500/);
    // A column the reply leaves out is unknown, not false.
    const { data } = await fakeApp({ acls: ACLS.map(({ script: _script, decision_type: _type, ...row }) => row) }).run();
    const [rule] = data.operations[0].table_rules;
    assert.deepEqual([rule.has_script, rule.decision_type, rule.not_returned], [null, null, ['decision_type', 'script']]);
  }
});
