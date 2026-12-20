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
  return { sys_id: field(id(n)), name: field(name), operation: field(`op_${operation}`), 'operation.name': field(operation), type: field('record'), active: field('true'), decision_type: field('allow', 'Allow If'),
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

// What the Stats API answers: every rule counted, the ones the Table API hides included.
function countGroups(rows) {
  const groups = new Map();
  for (const row of rows) {
    const values = ['name', 'operation', 'decision_type', 'active'].map(name => ({ field: name, value: row[name]?.value ?? '' })), key = JSON.stringify(values);
    groups.set(key, { stats: { count: String(Number(groups.get(key)?.stats.count ?? 0) + 1) }, groupby_fields: values });
  }
  return { groups: [...groups.values()] };
}

function fakeApp({ acls = ACLS, links = LINKS, hidden = [], hiddenLinks = [], stats, roleStats, dictionary, format = 'json' } = {}) {
  const calls = [];
  const app = makeApp({ format, sdk: { aggregate: async (table, options) => {
    calls.push({ table: `stats ${table}`, query: options.query });
    if (table === 'sys_security_acl_role') {
      if (roleStats instanceof Error) throw roleStats;
      const ids = [...links, ...hiddenLinks].map(([n]) => id(n));
      return roleStats ?? { groups: [...new Set(ids)].map(value => ({ stats: { count: String(ids.filter(other => other === value).length) }, groupby_fields: [{ field: 'sys_security_acl', value }] })) };
    }
    if (stats instanceof Error) throw stats;
    const response = stats ?? countGroups([...acls, ...hidden]);
    const operation = options.query.match(/operation\.nameIN([^,^]+)/)?.[1];
    if (!operation || !Array.isArray(response?.groups)) return response;
    const rawOps = new Set([...acls, ...hidden].filter(row => (row['operation.name']?.value ?? '') === operation).map(row => row.operation?.value ?? ''));
    return { ...response, groups: response.groups.filter(group => rawOps.has(group.groupby_fields?.find(entry => entry.field === 'operation')?.value ?? '')) };
  }, listStrict: async (table, params) => {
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
const places = rules => rules.map(rule => [rule.use, rule.name, rule.decision_type]);

// One registered test: the suite is at its 1,000-test ceiling.
test('acls for <table>.<field> lists each operation\'s rules, marks the ones the platform uses, says what stands in for a missing field rule, and refuses what it cannot trust', async () => {
  // Every operation, wildcards and parents included, from bounded reads.
  {
    const { run, calls } = fakeApp();
    const { data } = await run();
    assert.deepEqual(data.tables, TABLES);
    assert.deepEqual(data.operations.map(op => op.operation), ['read', 'write', 'create', 'delete']);
    const [read, write, create, remove] = data.operations;
    assert.deepEqual(places(read.table_rules), [['any_is_enough', 'x_app_request', 'allow'], ['not_used', 'x_app_base', 'allow'], ['not_used', '*', 'allow']]);
    assert.deepEqual(places(write.field_rules), [
      ['all_must_pass', 'x_app_base.*', 'deny'], ['any_is_enough', 'x_app_request.notes', 'allow'], ['unclear', '*.[string]', 'allow'],
      ['not_used', 'x_app_base.notes', 'allow'], ['not_used', '*.notes', 'allow'], ['not_used', 'x_app_request.*', 'allow'], ['not_used', '*.*', 'allow']]);
    assert.deepEqual(write.field_rules.map(rule => rule.from), ['parent table, any field', 'this field', 'data type', 'parent table field', 'any table, this field', 'this table, any field', 'any table, any field']);
    assert.deepEqual(read.table_rules[0].roles, [{ sys_id: ITIL, name: 'itil' }, { sys_id: MANAGER, name: 'x_app.manager' }]);
    assert.deepEqual(write.field_rules[3].roles, [{ sys_id: GONE, name: null }], 'a role whose name does not come back is not given one');
    const [deny] = write.field_rules;
    assert.equal(deny.has_condition, false, 'EQ alone is no condition');
    assert.equal(deny.applies_to, 'state=3');
    assert.equal(write.field_rules[5].has_condition, true);
    assert.equal(write.field_rules[6].has_script, true);
    assert.deepEqual(places(remove.table_rules), [['all_must_pass', '*', 'deny'], ['all_must_pass', '*', 'deny'], ['any_is_enough', 'x_app_request', 'allow'], ['any_is_enough', 'x_app_request', 'allow']], 'Deny Unless and Allow If each take their own nearest name');
    assert.deepEqual(remove.table_rules[2].roles, [{ sys_id: null, name: null }], 'a required role the reply leaves blank is not dropped');
    assert.deepEqual([write.own_field_rule, create.own_field_rule, remove.own_field_rule], [true, false, false]);

    const read1 = calls.find(call => call.table === 'sys_security_acl');
    assert.equal(read1.query, 'type=record^operation.nameINread,write,create,delete^nameINx_app_request.notes,x_app_base.notes,*.notes,x_app_request.*,x_app_base.*,*.*,*.[string],x_app_request,x_app_base,*^ORDERBYname');
    assert.equal(read1.limit, '501');
    assert.match(calls.find(call => call.table === 'sys_security_acl_role').query, /^sys_security_aclIN0{31}1,/);
    assert.deepEqual(calls.filter(call => call.table === 'stats sys_security_acl').map(call => call.query).sort(),
      ['read', 'write', 'create', 'delete'].map(operation => read1.query.replace('operation.nameINread,write,create,delete', `operation.nameIN${operation}`).replace('^ORDERBYname', '')).sort(),
      'each count is of the same rules for one operation');
    assert.equal(data.hidden_count, 0);
    assert.ok(calls.every(call => call.table.startsWith('stats ') || Number(call.limit) > 0));
    assert.equal(isMutationCommand({ _: ['acls', 'for'] }), false);
  }

  // No field rule of its own, what applies instead, and no verdict.
  {
    const { run } = fakeApp({ format: 'styled' });
    const { data } = await run();
    const [read, write, create, remove] = data.operations;
    assert.equal(write.applies_instead, null);
    assert.equal(create.field_note, 'No active create rule on x_app_request.notes itself (1 inactive). The field rule used in its place is *.*. As shipped, that rule gives create the same conditions as write.');
    assert.deepEqual(create.applies_instead, { name: '*.*', from: 'any table, any field' });
    assert.deepEqual(create.field_rules.map(rule => [rule.use, rule.name, rule.active]), [['any_is_enough', '*.*', true], ['inactive', 'x_app_request.notes', false]]);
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
      'The active write rule on x_app_request.notes itself is Deny Unless, which restricts access and does not grant it. The Allow If field rule used is *.*.']);
    assert.deepEqual(await writeNote(acl(1, 'x_app_request.notes', 'write', deny)), [true, undefined,
      'The active write rule on x_app_request.notes itself is Deny Unless, which restricts access and does not grant it, and no other field rule matches it: only it and the table rules apply.']);
    const human = data._formatted;
    assert.match(human, /^ACLs for x_app_request\.notes \(string, defined on x_app_base\)/);
    assert.match(human, /\ncreate\n {2}No active create rule on x_app_request\.notes itself \(1 inactive\)\./);
    assert.match(human, /any one is enough\n {6}x_app_request\.notes \(this field\): Allow If, empty \(no role returned, .* which ServiceNow documents as denying access/);
    assert.match(human, /x_app_request \(this table\): Allow If, roles \(a required role not returned\)/);
    assert.match(human, /every one must pass\n {6}x_app_base\.\* \(parent table, any field\): Deny Unless, roles x_app\.manager, applies to state=3/);
    assert.match(human, /not used, .*\n {6}x_app_base\.notes \(parent table field\): Allow If, roles 0{29}386 \(no name returned\)/);
    assert.match(human, / {4}inactive\n {6}x_app_request\.notes \(this field\): Allow If/);
    assert.match(human, /rules, not a verdict/);
    assert.match(data.interpretation, /nearest name.*does not go on to a further name/);
    assert.match(human, /jsn access-analyzer check --user <user> --table x_app_request --record <sys_id>/);
  }

  // Which rules are used: the nearest name of each decision type, and unclear where a nearer rule may not cover every record.
  {
    const deny = { decision_type: field('deny', 'Deny Unless') }, some = { applies_to: field('state=3') };
    const readRules = async (acls, options) => places((await fakeApp({ acls, links: [], ...options }).run()).data.operations[0].table_rules);
    assert.deepEqual(await readRules([acl(1, 'x_app_request', 'read', deny), acl(2, 'x_app_base', 'read', deny), acl(3, 'x_app_base', 'read'), acl(4, '*', 'read')]),
      [['all_must_pass', 'x_app_request', 'deny'], ['any_is_enough', 'x_app_base', 'allow'], ['not_used', 'x_app_base', 'deny'], ['not_used', '*', 'allow']]);
    assert.deepEqual(await readRules([acl(1, 'x_app_request', 'read', some), acl(2, 'x_app_base', 'read'), acl(3, '*', 'read')]),
      [['any_is_enough', 'x_app_request', 'allow'], ['unclear', 'x_app_base', 'allow'], ['not_used', '*', 'allow']]);
    assert.deepEqual(await readRules([acl(1, 'x_app_request', 'read', some), acl(2, 'x_app_request', 'read'), acl(3, '*', 'read')]),
      [['any_is_enough', 'x_app_request', 'allow'], ['any_is_enough', 'x_app_request', 'allow'], ['not_used', '*', 'allow']]);
    assert.deepEqual(await readRules([acl(1, 'x_app_request', 'read'), acl(2, 'x_app_request', 'read', some), acl(3, '*', 'read')]),
      [['any_is_enough', 'x_app_request', 'allow'], ['any_is_enough', 'x_app_request', 'allow'], ['not_used', '*', 'allow']]);
    const { active: _active, ...noState } = acl(1, 'x_app_request', 'read');
    assert.deepEqual(await readRules([noState, acl(2, '*', 'read')], { stats: new Error('no stats') }), [['unclear', 'x_app_request', 'allow'], ['unclear', '*', 'allow']]);
    const { decision_type: _kind, ...noKind } = acl(1, 'x_app_request', 'read');
    assert.deepEqual(await readRules([noKind, acl(2, '*', 'read')]), [['unclear', 'x_app_request', null], ['unclear', '*', 'allow']], 'a nearer rule of unknown type may rule out the next name');
    assert.deepEqual((await readRules([noKind, acl(2, '*', 'read', deny)]))[1], ['unclear', '*', 'deny'], 'or the next Deny Unless one');
    const { active: _state, ...typedNoState } = acl(1, '*.[string]', 'write', deny);
    assert.equal((await fakeApp({ links: [], acls: [typedNoState] }).run()).data.operations[1].field_rules[0].use, 'unclear');
    const noted = (await fakeApp({ links: [], acls: [acl(1, 'x_app_base.notes', 'write', some), acl(2, '*.*', 'write')] }).run()).data.operations[1];
    assert.equal(noted.field_note, 'No active write rule on x_app_request.notes itself. The nearest field rule in its place is x_app_base.notes, which may not be the one used for every record.');
    const typed = (await fakeApp({ links: [], acls: [acl(1, '*.[string]', 'write', deny), acl(2, 'x_app_request.notes', 'write', deny)] }).run()).data.operations[1].field_rules;
    assert.deepEqual(typed.map(rule => rule.use), ['all_must_pass', 'all_must_pass'], 'a data type Deny Unless rule applies beside the nearest name');
  }

  // A rule the Table API leaves out is counted and placed, and a count that fails or falls short says so.
  {
    assert.equal((await fakeApp({ acls: [...ACLS, acl(30, 'X_App_Request', 'read')], stats: countGroups([...ACLS, acl(30, 'x_app_request', 'read')]) }).run()).data.hidden_count, 0, 'a name in another case is the same rule');
    const secret = [acl(40, 'x_app_request', 'read'), acl(41, 'x_app_request.notes', 'create')];
    const { run } = fakeApp({ hidden: secret, format: 'styled' });
    const { data, opts } = await run();
    const [read, , create] = data.operations;
    assert.deepEqual([data.count, data.hidden_count], [ACLS.length, 2]);
    assert.deepEqual(read.table_rules.filter(rule => rule.hidden), [{ use: 'any_is_enough', name: 'x_app_request', from: 'this table', sys_id: null, hidden: 1, active: true, decision_type: 'allow' }]);
    assert.equal(create.own_field_rule, true, 'a hidden rule on the field is still its own rule');
    assert.deepEqual(places(create.field_rules), [['any_is_enough', 'x_app_request.notes', 'allow'], ['unclear', '*.*', 'allow'], ['inactive', 'x_app_request.notes', 'allow']]);
    assert.match(data._formatted, /x_app_request \(this table\): Allow If, 1 rule\(s\) this account cannot read\n/);
    assert.match(data._formatted, /This account cannot read 2 of these rules/);
    assert.match(opts.summary, /16 ACL\(s\) apply to x_app_request\.notes, and 2 more this account cannot read/);
    const inactive = await fakeApp({ hidden: [42, 43].map(n => acl(n, 'x_app_request.notes', 'create', { active: field('false') })) }).run();
    assert.match(inactive.data.operations[2].field_note, /itself \(3 inactive\)\./);
    // Without the columns on every row the kind is unknown: nothing invented when nothing is hidden, one entry when something is.
    const { decision_type: _t, ...untyped } = acl(1, 'x_app_request', 'read');
    const mixed = [untyped, acl(2, 'x_app_request', 'read', { decision_type: field('deny', 'Deny Unless') })], whole = [acl(1, 'x_app_request', 'read'), mixed[1]];
    assert.equal((await fakeApp({ links: [], acls: mixed, stats: countGroups(whole) }).run()).data.hidden_count, 0);
    const short = (await fakeApp({ links: [], acls: mixed, stats: countGroups([...whole, acl(3, 'x_app_request', 'read')]) }).run()).data;
    assert.deepEqual(short.operations[0].table_rules.filter(rule => rule.hidden).map(rule => [rule.use, rule.hidden, rule.decision_type, rule.active]), [['unclear', 1, null, null]]);
    // An operation whose ACLs are all hidden has no visible row to map its raw operation id from, so its hidden rules must still be placed by operation.
    const hiddenCreate = [acl(50, 'x_app_request', 'create'), acl(51, 'x_app_request.notes', 'create')];
    const noVisibleCreate = (await fakeApp({ acls: ACLS.filter(row => row['operation.name'].value !== 'create'), hidden: hiddenCreate }).run()).data;
    const createOp = noVisibleCreate.operations[2];
    assert.deepEqual([noVisibleCreate.count, noVisibleCreate.hidden_count], [ACLS.length - 2, 2]);
    assert.deepEqual(createOp.table_rules.filter(rule => rule.hidden).map(rule => [rule.name, rule.from, rule.use, rule.hidden, rule.decision_type]),
      [['x_app_request', 'this table', 'any_is_enough', 1, 'allow']]);
    assert.deepEqual(createOp.field_rules.filter(rule => rule.hidden).map(rule => [rule.name, rule.from, rule.use, rule.hidden, rule.decision_type]),
      [['x_app_request.notes', 'this field', 'any_is_enough', 1, 'allow']]);
    assert.equal(createOp.own_field_rule, true, 'a hidden create rule on the field is still its own rule');
    for (const stats of [new Error('Access forbidden (HTTP 403)'), { stats: { count: '0' } }, countGroups(ACLS.slice(1)), { groups: [{ stats: {}, groupby_fields: [] }] }]) {
      const reply = await fakeApp({ stats, format: 'styled' }).run(), unchecked = reply.data;
      assert.match(reply.opts.summary, /hidden rules or roles could not be checked/);
      assert.match(unchecked.operations[0].field_note, /^No active read rule on x_app_request\.notes itself was returned, and hidden rules could not be checked/);
      assert.equal(unchecked.hidden_count, null);
      assert.equal(unchecked.count, ACLS.length);
      assert.match(unchecked._formatted, /Could not check whether rules or required roles are hidden from this account: /);
    }
  }

  // A required role the Table API leaves out is counted on its rule, so the rule is not called empty.
  {
    const many = fakeApp({ links: [], acls: Array.from({ length: 60 }, (_, n) => acl(n + 1, '*', 'read')) });
    await many.run();
    assert.deepEqual(many.calls.filter(call => /acl_role$/.test(call.table)).map(call => call.query.split(',').length), [50, 10, 50, 10]);
    const { data } = await fakeApp({ hiddenLinks: [[3, ITIL], [4, GONE]], format: 'styled' }).run();
    assert.deepEqual(data.operations[0].table_rules.map(rule => [rule.name, rule.roles.length, rule.hidden_roles]), [['x_app_request', 2, 1], ['x_app_base', 0, 1], ['*', 0, 0]]);
    assert.match(data._formatted, /x_app_base \(parent table\): Allow If, 1 required role\(s\) this account cannot read \[/);
    const stray = { groups: [...new Set(LINKS.map(([n]) => n)), 99].map(n => ({ stats: { count: '2' }, groupby_fields: [{ value: id(n) }] })) };
    for (const roleStats of [stray, new Error('Access forbidden (HTTP 403)'), {}, { groups: [{ stats: { count: '9' }, groupby_fields: [{ value: id(99) }] }] }]) {
      const unchecked = (await fakeApp({ roleStats, format: 'styled' }).run()).data;
      assert.deepEqual([unchecked.hidden_count, unchecked.operations[0].table_rules[0].hidden_roles], [0, null]);
      assert.doesNotMatch(unchecked._formatted, /documents as denying/);
      assert.match(unchecked._formatted, /x_app_base \(parent table\): Allow If, hidden required roles could not be checked/);
      assert.match(unchecked._formatted, /Could not check whether rules or required roles are hidden from this account: /);
    }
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
    assert.deepEqual([rule.has_script, rule.decision_type, rule.use, rule.not_returned], [null, null, 'unclear', ['decision_type', 'script']]);
  }
});
