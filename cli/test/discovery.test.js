// jsn discovery: the ITOM Discovery readers over a scripted transport. Every name, id and address is made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createYamlWorkflowMock, failure, json } from './helpers/yaml-workflow-mock.js';

const hex = n => n.toString(16).padStart(32, '0');
const ref = (value, display_value) => ({ value, display_value });
const LINUX = hex(1), LINUX_VIP = hex(2), SSH = hex(3), SSH_ALT = hex(4), PORT_22 = hex(5), PORT_2222 = hex(6), PROBE = hex(7), PATTERN = hex(8), FN_ALL = hex(9), FN_SSH = hex(10), BEHAVIOR = hex(11), RUN = hex(12);
const PROFILES = { fixture: { instance_url: 'https://fixture.invalid', auth_method: 'basic', username: 'fixture', read_only: true } };

const TABLES = {
  discovery_classy: [
    { sys_id: LINUX, name: 'Fixture Linux', sys_class_name: 'discovery_classy_unix', table: 'cmdb_ci_linux_server', order: '110', active: 'true', disabled: 'false', match_criteria: 'Any', script: '' },
    { sys_id: LINUX_VIP, name: 'Fixture Linux VIP', sys_class_name: 'discovery_classy_unix', table: 'cmdb_ci_linux_server', order: '120', active: 'true', disabled: 'true', match_criteria: 'All', script: '' }],
  discovery_class_criteria: [{ sys_id: hex(20), classy: ref(LINUX, 'Fixture Linux'), name: 'name', operator: ref('equals', 'equals'), value: 'Linux' }],
  discovery_classifier_probe: [{ sys_id: hex(21), classy: ref(LINUX, 'Fixture Linux'), child: ref(PROBE, 'Fixture Pattern Launcher'), pattern: ref(PATTERN, 'Fixture Linux Pattern'), phase: ref('exploration', 'Exploration'), active: 'true' }],
  discovery_port_probe: [
    { sys_id: SSH, name: 'fixture-ssh', scanner: ref('SSH', 'SSH'), active: 'true', classy: 'discovery_classy_unix', services: `${PORT_22},${PORT_2222}`, triggers_probe: ref(PROBE, 'Fixture Classify'), classification_priority: '2', conditional: 'false', supplementary: 'false', script: '' },
    { sys_id: SSH_ALT, name: 'fixture-ssh-alt', scanner: ref('SSH', 'SSH'), active: 'false', classy: 'discovery_classy_unix', services: '', triggers_probe: ref(hex(13), ''), classification_priority: '', conditional: 'false', supplementary: 'false', script: '' }],
  trigger_probe_m2m: [{ sys_id: hex(23), port_probe: ref(SSH, 'fixture-ssh'), classification_probe: ref(hex(14), 'Fixture Second Classify'), active: 'true' }],
  cmdb_ip_service: [{ sys_id: PORT_22, name: 'ssh', port: ref('22', '22'), protocol: 'TCP' }, { sys_id: PORT_2222, name: 'ssh-alt', port: ref('2222', '2,222'), protocol: 'TCP' }],
  discovery_function_def: [{ sys_id: FN_ALL, name: 'Fixture All', functionality: `${SSH},${SSH_ALT}` }, { sys_id: FN_SSH, name: 'Fixture SSH only', functionality: SSH }],
  discovery_functionality: [{ sys_id: hex(22), behavior: ref(BEHAVIOR, 'Fixture Behavior'), functionality: ref(FN_SSH, 'Fixture SSH only'), phase: '1', active: 'true' }],
  discovery_device_history: [5, 4, 3, 2].map(n => ({ sys_id: hex(30 + n), source: `192.0.2.${n}`, cmdb_ci: ref(hex(40 + n), `fixture-host-${n}`), classified_as: 'cmdb_ci_linux_server', status: ref(RUN, 'DIS0000001'), sys_created_on: `2026-01-0${n} 00:00:00` })),
};

// The shared mock has no LIKE; this answers it, and says "Invalid table" for a table the instance lacks.
async function world(t, { missing = [], route } = {}) {
  const mock = await createYamlWorkflowMock(t, { profiles: PROFILES, tables: TABLES, route: req => {
    const table = req.pathname.match(/^\/api\/now\/table\/([^/]+)$/)?.[1];
    const reply = route?.(req, table);
    if (reply) return reply;
    if (missing.includes(table)) return failure(400, `Invalid table ${table}`);
    const like = req.query.match(/([a-z_]+)LIKE([^^]*)/);
    if (!like) return undefined;
    return json({ result: mock.table(table).filter(row => String(row[like[1]]?.display_value ?? row[like[1]] ?? '').toLowerCase().includes(like[2].toLowerCase())) });
  } });
  return { mock, run: (...args) => mock.run(['discovery', ...args]) };
}
const text = r => r.stdout + r.stderr;
const names = rows => rows.map(row => row.name);

test('discovery classifiers and portprobes show what each record is connected to, in both directions, on a read-only profile', async t => {
  const { mock, run } = await world(t);
  const page = await run('classifier', 'list', '--limit', '1');
  assert.equal(page.exit, 0, text(page));
  assert.deepEqual([page.data.records, page.data.pagination], [[{ sys_id: LINUX, name: 'Fixture Linux', kind: 'discovery_classy_unix', table: 'cmdb_ci_linux_server', order: 110, active: true, disabled: false, match_criteria: 'Any' }], { limit: 1, offset: 0, has_more: true, next_offset: 1 }]);
  assert.deepEqual(names((await run('portprobes', 'list', '--name', 'alt')).data.records), ['fixture-ssh-alt']);

  const linux = await run('classifier', 'show', 'Fixture Linux', '--limit', '3');
  assert.equal(linux.exit, 0, text(linux));
  assert.deepEqual(linux.data.criteria, [{ sys_id: hex(20), name: 'name', operator: 'equals', value: 'Linux' }]);
  assert.deepEqual(linux.data.triggers, [{ sys_id: hex(21), probe: { sys_id: PROBE, name: 'Fixture Pattern Launcher' }, pattern: { sys_id: PATTERN, name: 'Fixture Linux Pattern' }, phase: 'exploration', active: true }]);
  assert.deepEqual(names(linux.data.port_probes), ['fixture-ssh', 'fixture-ssh-alt']);
  // Devices are recorded by class, so the reply names the other classifier that gives the same class.
  assert.deepEqual([linux.data.recent_devices.map(d => d.source), names(linux.data.same_class), linux.data.truncated], [['192.0.2.5', '192.0.2.4', '192.0.2.3'], ['Fixture Linux VIP'], ['recent_devices']]);

  const ssh = await run('portprobe', 'show', 'fixture-ssh');
  assert.equal(ssh.exit, 0, text(ssh));
  assert.deepEqual(ssh.data.services.map(s => [s.name, s.port, s.protocol]), [['ssh', 22, 'TCP'], ['ssh-alt', 2222, 'TCP']]);
  assert.deepEqual([ssh.data.triggers_probe, names(ssh.data.classifiers), names(ssh.data.functions)], [{ sys_id: PROBE, name: 'Fixture Classify' }, ['Fixture Linux', 'Fixture Linux VIP'], ['Fixture All', 'Fixture SSH only']]);
  assert.deepEqual(ssh.data.behaviors, [{ sys_id: BEHAVIOR, name: 'Fixture Behavior', function: 'Fixture SSH only', phase: 1, active: true }]);
  assert.deepEqual(ssh.data.also_triggers.map(r => r.probe.name), ['Fixture Second Classify']);
  assert.equal(ssh.data.missing_tables, undefined);
  // A reference to a record that is gone keeps its sys_id and has no name.
  assert.deepEqual((await run('portprobe', 'show', SSH_ALT)).data.triggers_probe, { sys_id: hex(13), name: null });
  assert.equal(mock.writes().length, 0);
});

test('discovery names a table the instance lacks and never reads a denied, malformed or ambiguous reply as an answer', async t => {
  const bare = await world(t, { missing: ['discovery_classifier_probe', 'discovery_function_def', 'discovery_functionality'] });
  const linux = await bare.run('classifiers', 'show', LINUX);
  assert.deepEqual([linux.exit, linux.data.triggers, linux.data.missing_tables], [0, null, ['discovery_classifier_probe']], text(linux));
  const ssh = await bare.run('portprobes', 'show', SSH);
  assert.deepEqual([ssh.data.functions, ssh.data.behaviors, ssh.data.missing_tables], [null, null, ['discovery_function_def']], text(ssh));

  let mode;
  const { mock, run } = await world(t, { route: (req, table) => {
    if (mode === 'absent' && table === 'discovery_classy') return failure(400, 'Invalid table discovery_classy');
    if (mode === 'denied' && table === 'discovery_class_criteria') return failure(403, 'User Not Authorized');
    if (mode === 'stray' && table === 'discovery_class_criteria') return json({ result: [{ sys_id: hex(20), classy: LINUX_VIP, name: 'name' }] });
    if (mode === 'twice' && table === 'discovery_classy') return json({ result: [{ sys_id: LINUX, name: 'Fixture Linux' }, { sys_id: LINUX_VIP, name: 'Fixture Linux' }] });
    if (mode === 'hidden' && table === 'cmdb_ip_service') return json({ result: TABLES.cmdb_ip_service.slice(0, 1) });
    if (mode === 'slow' && table === 'discovery_device_history') return failure(500, 'Transaction cancelled: maximum execution time exceeded');
    return undefined;
  } });
  const refused = async (want, pattern, ...args) => {
    mode = want;
    const r = await run(...args);
    assert.notEqual(r.exit, 0, `${want}: ${text(r)}`);
    assert.match(text(r), pattern);
  };
  await refused('absent', /no discovery_classy table/, 'classifiers', 'list');
  await refused('denied', /Not Authorized|403|denied/i, 'classifiers', 'show', 'Fixture Linux');
  await refused('stray', /Malformed Discovery response/, 'classifiers', 'show', 'Fixture Linux');
  await refused('twice', /2 Discovery classifier records are named/, 'classifiers', 'show', 'Fixture Linux');
  await refused('none', /Discovery port probe.*not found/i, 'portprobes', 'show', 'fixture-none');
  // A list whose rows are not all readable says which are missing, and one table that is too slow does not cost the rest.
  mode = 'hidden';
  const partly = await run('portprobes', 'show', 'fixture-ssh');
  assert.deepEqual([partly.exit, names(partly.data.services), partly.data.unreadable], [0, ['ssh'], { services: [PORT_2222] }], text(partly));
  mode = 'slow';
  const late = await run('classifiers', 'show', 'Fixture Linux');
  assert.deepEqual([late.exit, late.data.criteria.length, late.data.recent_devices], [0, 1, null], text(late));
  assert.match(late.data.warnings.join(), /discovery_device_history was not read: .*execution time/);
  const before = mock.requestsTo('GET', '/table/discovery_').length;
  await refused('limit', /1 to 100/, 'portprobes', 'show', 'fixture-ssh', '--limit', '101');
  assert.equal(mock.requestsTo('GET', '/table/discovery_').length, before);
  assert.equal(mock.writes().length, 0);
});
