import { test } from 'node:test';
import assert from 'node:assert/strict';
import { identifiersApply } from './helpers/cmdb-identifiers-apply-scenario.js';
import { identifiersFile } from './helpers/cmdb-identifiers-file-scenario.js';
import { createYamlWorkflowMock, failure } from './helpers/yaml-workflow-mock.js';

const hex = number => number.toString(16).padStart(32, '0');
const ancestry = (...names) => Object.fromEntries(names.flatMap((name, level) => [[`${'super_class.'.repeat(level)}name`, name], [`${'super_class.'.repeat(level)}super_class`, names[level + 1] ? 'f'.repeat(32) : '']]));

/** Rule tables as the Table API returns them, dot-walked columns included. */
function rules({ classes, identifiers = [], entries = [], related = [], containment = [], hosting = [] }) {
  const id = applies => hex(1000 + identifiers.findIndex(([name]) => name === applies));
  return {
    sys_db_object: classes.map(names => ancestry(...names)),
    cmdb_identifier: identifiers.map(([applies_to, independent, extra]) => ({ sys_id: id(applies_to), name: `${applies_to} rule`, applies_to, independent: String(independent), active: 'true', description: '', ...extra })),
    cmdb_identifier_entry: entries.map(([applies, order, attributes, extra], i) => ({ sys_id: hex(2000 + i), identifier: id(applies), 'identifier.applies_to': applies, order: String(order), attributes, table: applies, condition: '', active: 'true', exact_count_match: 'false', allow_fallback: 'false', allow_null_attribute: 'false', hybrid_entry_ci_criterion_attributes: '', ...extra })),
    cmdb_related_entry: related.map(([applies, order, table, referenced_field, attributes, extra], i) => ({ sys_id: hex(3000 + i), identifier: id(applies), 'identifier.applies_to': applies, order: String(order), table, referenced_field, attributes, condition: '', active: 'true', allow_null_attribute: 'false', ...extra })),
    cmdb_metadata_containment: containment.map(([ci_type, container, type, reverse = false], i) => ({ sys_id: hex(4000 + i), ci_type, parent_id: hex(4500 + i), 'parent_id.ci_type': container, 'rel_type.name': type, is_reverse: String(reverse) })),
    cmdb_metadata_hosting: hosting.map(([parent_type, child_type, type, reverse = false], i) => ({ sys_id: hex(5000 + i), parent_type, child_type, 'rel_type.name': type, is_reverse: String(reverse) })),
  };
}

const CI = ['cmdb_ci', 'cmdb'];
const HARDWARE = ['cmdb_ci_hardware', ...CI];
const APPL = ['cmdb_ci_appl', ...CI];
const TOMCAT = ['cmdb_ci_app_server_tomcat', 'cmdb_ci_app_server', ...APPL];
const steps = data => data.parents.map(step => [step.level, step.class, step.kind, step.parent, step.parent_independent, step.defined_on]);

test('cmdb identifiers show lists the rule that applies, own or inherited, with its entries, related entries and every parent up to an independent class, and never reads a table it cannot see as no rule', async t => {
  const mock = await createYamlWorkflowMock(t, { tables: rules({
    classes: [['cmdb_ci_linux_server', 'cmdb_ci_server', 'cmdb_ci_computer', ...HARDWARE], HARDWARE, TOMCAT, ['cmdb_ci_app_server_tomcat_war', ...CI], ['cmdb_ci_lonely', ...CI], ['cmdb_ci_bare', ...CI], ['cmdb_ci_kiosk', ...HARDWARE]],
    identifiers: [['cmdb_ci_hardware', true], ['cmdb_ci_server', true, { active: 'false' }], ['cmdb_ci_appl', false], ['cmdb_ci_app_server_tomcat', false], ['cmdb_ci_app_server_tomcat_war', false], ['cmdb_ci_lonely', false], ['cmdb_ci_kiosk', false]],
    entries: [
      ['cmdb_ci_hardware', 1000, 'name'], ['cmdb_ci_hardware', 200, 'serial_number', { condition: 'model_id.nameISNOTEMPTY^EQ' }],
      ['cmdb_ci_hardware', 100, 'serial_number,serial_number_type', { table: 'cmdb_serial_number', exact_count_match: 'true', hybrid_entry_ci_criterion_attributes: 'name' }],
      ['cmdb_ci_hardware', 400, 'mac_address,name', { table: 'cmdb_ci_network_adapter', allow_null_attribute: 'true' }], ['cmdb_ci_hardware', 500, 'ip_address', { active: 'false' }],
      ['cmdb_ci_appl', 100, 'running_process_command,sys_class_name'], ['cmdb_ci_app_server_tomcat', 100, 'install_directory,sys_class_name', { allow_fallback: 'true' }],
      ['cmdb_ci_app_server_tomcat_war', 100, 'name,install_directory'], ['cmdb_ci_lonely', 100, 'name'], ['cmdb_ci_lonely', 100, 'port'], ['cmdb_ci_kiosk', 100, 'name', { active: 'false' }],
    ],
    related: [['cmdb_ci_hardware', 100, 'cmdb_key_value', 'configuration_item', 'key,value', { allow_null_attribute: 'true' }], ['cmdb_ci_hardware', 50, 'cmdb_software_instance', 'installed_on', 'name', { active: 'false' }]],
    containment: [['cmdb_ci_app_server_tomcat_war', 'cmdb_ci_app_server_tomcat', 'Contains::Contained by']],
    hosting: [['cmdb_ci_appl', 'cmdb_ci_hardware', 'Runs on::Runs']],
  }) });

  // Inherited, with the nearer inactive rule passed over; entries come in priority order with the inactive ones counted, not listed.
  const linux = await mock.run(['cmdb', 'identifiers', 'show', 'cmdb_ci_linux_server']);
  assert.equal(linux.exit, 0, linux.stdout + linux.stderr);
  const { rule } = linux.data;
  assert.deepEqual([rule.class, rule.inherited, rule.independent], ['cmdb_ci_hardware', true, true]);
  assert.deepEqual(rule.entries.map(entry => [entry.order, entry.type, entry.table, entry.attributes]), [
    [100, 'hybrid', 'cmdb_serial_number', ['serial_number', 'serial_number_type']], [200, 'regular', 'cmdb_ci_hardware', ['serial_number']],
    [400, 'lookup', 'cmdb_ci_network_adapter', ['mac_address', 'name']], [1000, 'regular', 'cmdb_ci_hardware', ['name']],
  ]);
  assert.deepEqual([rule.entries[0].exact_count, rule.entries[0].ci_attributes, rule.entries[1].condition, rule.entries[2].allow_null], [true, ['name'], 'model_id.nameISNOTEMPTY^EQ', true]);
  assert.deepEqual(rule.related.map(entry => [entry.order, entry.table, entry.referenced_field, entry.attributes, entry.allow_null]), [[100, 'cmdb_key_value', 'configuration_item', ['key', 'value'], true]]);
  assert.deepEqual([linux.data.hidden, linux.data.parents, linux.data.reaches_independent], [{ rules: 1, entries: 1, related: 1 }, [], true]);
  assert.match(linux.data.warnings.join('\n'), /cmdb_ci_server rule is inactive/);
  // A regular entry's condition counts only while a property is true, and that property usually has no row.
  assert.deepEqual([rule.entries[1].condition_applies, linux.data.warnings.filter(text => /enable_identifier_optional_condition is not set/.test(text)).length], [null, 1]);
  for (const [value, applies, warned] of [['false', false, 1], ['true', true, 0]]) {
    mock.tables.set('sys_properties', [{ sys_id: hex(9), name: 'glide.identification_engine.enable_identifier_optional_condition', value }]);
    const set = await mock.run(['cmdb', 'identifiers', 'show', 'CMDB_CI_LINUX_SERVER']);
    assert.deepEqual([set.data.class, set.data.rule.entries[1].condition_applies, set.data.warnings.filter(text => /optional_condition/.test(text)).length], ['cmdb_ci_linux_server', applies, warned]);
  }

  // Dynamic IRE identifies hardware without the rule, unless the class or one it extends is excluded. Only an unset property is unknown.
  const DYNAMIC = 'glide.identification_engine.dynamic_ire_enabled', dynamicWarning = result => result.data.warnings.filter(text => /dynamic_ire_enabled|Dynamic IRE/.test(text));
  assert.deepEqual([linux.data.dynamic_ire, dynamicWarning(linux).length, /IRE needs only the attributes below/.test(linux.data.explanation[0])], [null, 1, true]);
  const engine = async (value, excluded, name = 'cmdb_ci_linux_server') => {
    mock.tables.set('sys_properties', [{ sys_id: hex(8), name: DYNAMIC, value }]);
    mock.tables.set('cmdb_dynamic_ire_skip_class', excluded);
    return mock.run(['cmdb', 'identifiers', 'show', name, '--styled']).then(async styled => ({ ...await mock.run(['cmdb', 'identifiers', 'show', name]), text: styled.stdout }));
  };
  const skip = (name, active = 'true') => ({ sys_id: hex(7), class: name, active });
  const on = await engine('true', []);
  assert.deepEqual([on.data.dynamic_ire, on.data.rule.class, dynamicWarning(on)], [true, 'cmdb_ci_hardware', []]);
  assert.match(on.text, /^Dynamic IRE is on and identifies cmdb_ci_linux_server with its own algorithms, so the inherited cmdb_ci_hardware rule below is not used/);
  for (const [value, excluded, expected] of [['false', [], false], ['true', [skip('cmdb_ci_server')], false], ['true', [skip('cmdb_ci_server', 'false')], true], ['true', [skip('cmdb_ci_storage_server')], true]]) {
    const result = await engine(value, excluded);
    assert.deepEqual([result.data.dynamic_ire, dynamicWarning(result), /IRE needs only the attributes below/.test(result.text)], [expected, [], !expected], JSON.stringify([value, excluded]));
  }
  // A class outside hardware keeps its rule, and its hardware parent is named.
  const onTomcat = await engine('true', [], 'cmdb_ci_app_server_tomcat');
  assert.deepEqual([onTomcat.data.dynamic_ire, dynamicWarning(onTomcat)], [false, ['Dynamic IRE is on, so IRE identifies cmdb_ci_hardware without the rule shown for the parent.']]);
  mock.tables.delete('sys_properties');

  const all = await mock.run(['cmdb', 'identifiers', 'show', 'cmdb_ci_linux_server', '--all']);
  assert.deepEqual([all.data.rule.entries.map(entry => [entry.order, entry.active]), all.data.rule.related.length, all.data.hidden], [[[100, true], [200, true], [400, true], [500, false], [1000, true]], 2, { rules: 0, entries: 0, related: 0 }]);

  // Contained, then hosted by a rule on an ancestor, up to an independent class. Each step carries the relationship a payload needs.
  const war = await mock.run(['cmdb', 'identifiers', 'show', 'cmdb_ci_app_server_tomcat_war']);
  assert.deepEqual(steps(war.data), [
    [1, 'cmdb_ci_app_server_tomcat_war', 'containment', 'cmdb_ci_app_server_tomcat', false, 'cmdb_ci_app_server_tomcat_war'],
    [2, 'cmdb_ci_app_server_tomcat', 'hosting', 'cmdb_ci_hardware', true, 'cmdb_ci_appl'],
  ]);
  assert.deepEqual(war.data.parents.map(step => step.relationship), [
    { type: 'Contains::Contained by', parent: 'cmdb_ci_app_server_tomcat', child: 'cmdb_ci_app_server_tomcat_war' }, { type: 'Runs on::Runs', parent: 'cmdb_ci_app_server_tomcat', child: 'cmdb_ci_hardware' },
  ]);
  assert.deepEqual([war.data.reaches_independent, war.data.parent_rules.map(entry => entry.class), war.data.parent_fallback_rules.map(entry => entry.class)], [true, ['cmdb_ci_app_server_tomcat', 'cmdb_ci_hardware'], ['cmdb_ci_appl']]);
  assert.deepEqual(war.data.parents.map(step => [step.parent_rule.class, step.parent_fallback_rules.map(entry => entry.class)]), [['cmdb_ci_app_server_tomcat', ['cmdb_ci_appl']], ['cmdb_ci_hardware', []]]);
  const human = (await mock.run(['cmdb', 'identifiers', 'show', 'cmdb_ci_app_server_tomcat_war', '--styled'])).stdout;
  assert.match(human, /contained by cmdb_ci_app_server_tomcat, which is hosted on cmdb_ci_hardware \(independent\)/);

  // An entry that allows fallback brings in the parent class's rule.
  const tomcat = await mock.run(['cmdb', 'identifiers', 'show', 'cmdb_ci_app_server_tomcat']);
  assert.deepEqual([tomcat.data.rule.class, tomcat.data.rule.inherited, tomcat.data.fallback_rules.map(entry => [entry.class, entry.entries.length])], ['cmdb_ci_app_server_tomcat', false, [['cmdb_ci_appl', 1]]]);

  // Dependent with nothing to depend on, and two entries that tie.
  const lonely = await mock.run(['cmdb', 'identifiers', 'show', 'cmdb_ci_lonely']);
  assert.deepEqual([lonely.exit, lonely.data.parents, lonely.data.reaches_independent], [0, [], false]);
  assert.match(lonely.data.warnings.join('\n'), /cmdb_ci_lonely is dependent, but no containment or hosting rule that you can read covers it/);
  assert.match(lonely.data.warnings.join('\n'), /priority 100.*random order/);

  // ServiceNow applies a rule only when at least one of its entries is active.
  const kiosk = await mock.run(['cmdb', 'identifiers', 'show', 'cmdb_ci_kiosk']);
  assert.deepEqual([kiosk.data.rule.class, kiosk.data.hidden.rules], ['cmdb_ci_hardware', 1]);
  assert.match(kiosk.data.warnings.join('\n'), /cmdb_ci_kiosk rule has no active entry/);

  const bare = await mock.run(['cmdb', 'identifiers', 'show', 'cmdb_ci_bare']);
  assert.deepEqual([bare.exit, bare.data.rule, bare.data.reaches_independent], [0, null, false]);
  assert.match(bare.data.warnings.join('\n'), /No identification rule that you can read covers cmdb_ci_bare/);

  const unknown = await mock.run(['cmdb', 'identifiers', 'show', 'cmdb_ci_nope']);
  assert.equal(unknown.envelope.code, 'not_found');
  assert.match(unknown.envelope.hint, /cannot read sys_db_object/);
  mock.requests.length = 0;
  const unsafe = await mock.run(['cmdb', 'identifiers', 'show', 'cmdb_ci^ORname=x']);
  assert.deepEqual([unsafe.envelope.code, mock.requests.length], ['usage_error', 0]);
  assert.deepEqual(mock.writes(), []);

  // Alternative parents are each listed once, and a cycle ends the walk.
  let denied, omitted;
  const tables = rules({
    classes: [['cmdb_ci_volume', 'cmdb_ci_storage', ...CI], ['cmdb_ci_pool', ...CI], HARDWARE, ['cmdb_ci_datacenter', ...CI]],
    identifiers: [['cmdb_ci_volume', false], ['cmdb_ci_pool', false], ['cmdb_ci_hardware', true], ['cmdb_ci_datacenter', true]],
    entries: [['cmdb_ci_volume', 100, 'name'], ['cmdb_ci_pool', 100, 'name'], ['cmdb_ci_hardware', 100, 'name'], ['cmdb_ci_datacenter', 100, 'object_id']],
    containment: [['cmdb_ci_volume', '', 'Contains::Contained by']],
    hosting: [['cmdb_ci_volume', 'cmdb_ci_hardware', 'Contains::Contained by', true], ['cmdb_ci_volume', 'cmdb_ci_pool', 'Hosted on::Hosts'], ['cmdb_ci_pool', 'cmdb_ci_volume', 'Hosted on::Hosts'], ['cmdb_ci_pool', 'cmdb_ci_datacenter', 'Hosted on::Hosts'], ['cmdb_ci_storage', 'cmdb_ci_pool', 'Hosted on::Hosts']],
  });
  const looped = await createYamlWorkflowMock(t, { tables, route: req => {
    if (denied && req.pathname.endsWith(`/${denied}`)) return failure(403, 'Denied by ACL');
    if (omitted && req.pathname.endsWith(`/${omitted[0]}`)) return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ result: tables[omitted[0]].map(({ [omitted[1]]: _gone, ...row }) => row) }) };
    return undefined;
  } });
  const volume = await looped.run(['cmdb', 'identifiers', 'show', 'cmdb_ci_volume']);
  assert.equal(volume.exit, 0, volume.stdout + volume.stderr);
  assert.deepEqual(steps(volume.data).map(([level, name, , parent, independent]) => [level, name, parent, independent]), [
    [1, 'cmdb_ci_volume', 'cmdb_ci_hardware', true], [1, 'cmdb_ci_volume', 'cmdb_ci_pool', false],
    [2, 'cmdb_ci_pool', 'cmdb_ci_volume', false], [2, 'cmdb_ci_pool', 'cmdb_ci_datacenter', true],
  ]);
  assert.deepEqual(volume.data.parents[0].relationship, { type: 'Contains::Contained by', parent: 'cmdb_ci_hardware', child: 'cmdb_ci_volume' });
  assert.match(volume.data.explanation.join('\n'), /one of these parents.*cmdb_ci_hardware.*cmdb_ci_pool/);
  assert.match(volume.data.warnings.join('\n'), /cycle: cmdb_ci_volume, cmdb_ci_pool, cmdb_ci_volume/);
  assert.match(volume.data.warnings.join('\n'), /1 containment rule.*parent/);

  assert.deepEqual([volume.data.parents[2].parent_rule.sys_id, volume.data.parent_rules.map(entry => entry.class)], [volume.data.rule.sys_id, ['cmdb_ci_hardware', 'cmdb_ci_pool', 'cmdb_ci_datacenter']]);

  // Rows hidden by an ACL arrive as an empty page, and a parent class can be hidden too. Neither is stated as fact.
  const entries = looped.table('cmdb_identifier_entry'), classes = looped.table('sys_db_object');
  looped.tables.set('cmdb_identifier_entry', entries.slice(0, 1)); looped.tables.set('sys_db_object', classes.slice(0, 2));
  const hidden = await looped.run(['cmdb', 'identifiers', 'show', 'cmdb_ci_volume']);
  assert.deepEqual([hidden.exit, hidden.data.reaches_independent, hidden.data.warnings.some(text => /No parent of/.test(text))], [0, null, false]);
  assert.match(hidden.data.warnings.join('\n'), /cmdb_ci_pool rule has no entries that you can read/);
  looped.tables.set('cmdb_identifier_entry', entries); looped.tables.set('sys_db_object', classes);

  for (const table of ['cmdb_identifier', 'cmdb_identifier_entry', 'cmdb_related_entry', 'cmdb_metadata_containment', 'cmdb_metadata_hosting']) {
    denied = table;
    const result = await looped.run(['cmdb', 'identifiers', 'show', 'cmdb_ci_volume']);
    assert.notEqual(result.exit, 0, table);
    assert.equal(result.ok, false, table);
  }
  denied = null;
  for (const column of [['cmdb_identifier', 'independent'], ['cmdb_identifier_entry', 'allow_fallback'], ['cmdb_metadata_hosting', 'child_type']]) {
    omitted = column;
    const result = await looped.run(['cmdb', 'identifiers', 'show', 'cmdb_ci_volume']);
    assert.notEqual(result.exit, 0, column.join('.'));
    assert.match(result.stdout + result.stderr, new RegExp(`${column[0]} omitted ${column[1]}`));
  }

  await identifiersApply(await identifiersFile(t));
});
