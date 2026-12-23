// jsn discovery: the ITOM Discovery readers over a scripted transport. Every name, id and address is made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createYamlWorkflowMock, failure, json } from './helpers/yaml-workflow-mock.js';

const hex = n => n.toString(16).padStart(32, '0');
const ref = (value, display_value) => ({ value, display_value });
const LINUX = hex(1), LINUX_VIP = hex(2), SSH = hex(3), SSH_ALT = hex(4), PORT_22 = hex(5), PORT_2222 = hex(6), PROBE = hex(7), PATTERN = hex(8), FN_ALL = hex(9), FN_SSH = hex(10), BEHAVIOR = hex(11), RUN = hex(12), OPERATION = hex(15);
const PROFILES = { fixture: { instance_url: 'https://fixture.invalid', auth_method: 'basic', username: 'fixture', read_only: true } };

// Quotes hold braces and escaped quotes, one step runs its operation through an IF, and its other branch is a nop.
const body = name => `pattern {
  name = "${name}"
  step {
    name = "Read hostname"
    runcmd_to_var {
      cmd = "echo \\"{ not a block }\\""
      var_names = "host"
      parsing_strategy = regex_parsing { regex = "(\\\\w+)" }
    }
  }
  step {
    name = "Call API"
    if {
      condition = eq { get_attr {"enabled"} "true" }
      on_true = custom_operation {
        sys_id_op = "${OPERATION}"
        parsing_strategy = custom_parsing_strategy { sys_id = "${hex(56)}" }
      }
      on_false = nop {}
    }
  }
}`;

const TABLES = {
  discovery_classy: [
    { sys_id: LINUX, name: 'Fixture Linux', sys_class_name: 'discovery_classy_unix', table: 'cmdb_ci_linux_server', order: '110', active: 'true', disabled: 'false', match_criteria: 'Any', script: '' },
    { sys_id: LINUX_VIP, name: 'Fixture Linux VIP', sys_class_name: 'discovery_classy_unix', table: 'cmdb_ci_linux_server', order: '120', active: 'true', disabled: 'true', match_criteria: 'All', script: '' }],
  discovery_class_criteria: [{ sys_id: hex(20), classy: ref(LINUX, 'Fixture Linux'), name: 'name', operator: ref('equals', 'equals'), value: 'Linux' }],
  discovery_classifier_probe: [{ sys_id: hex(21), classy: ref(LINUX, 'Fixture Linux'), child: ref(PROBE, 'Fixture Pattern Launcher'), pattern: ref(PATTERN, 'Fixture Linux Pattern'), phase: ref('exploration', 'Exploration'), active: 'true' }],
  sa_pattern: [
    { sys_id: PATTERN, name: 'Fixture Linux Pattern', ci_type: ref('cmdb_ci_linux_server', 'Linux Server'), cpattern_type: ref('1', 'Infrastructure'), active: 'true', sys_scope: ref(hex(16), 'Global'), ndl: body('Fixture Linux Pattern') },
    { sys_id: hex(17), name: 'Fixture Web Pattern', ci_type: ref('cmdb_ci_web_server', 'Web Server'), cpattern_type: ref('2', 'Application'), active: 'false', sys_scope: ref(hex(16), 'Global'), ndl: body('Fixture Web Pattern') }],
  sa_pattern_prepost_script: [
    { sys_id: hex(50), name: 'Fixture set hostname', when_to_exec: ref('pre', 'Pre sensor'), execution_type: ref('sync', 'Sync'), order: '100', active: 'true', pattern: `${hex(17)},${PATTERN}`, script: 'rtrn = payload;' },
    { sys_id: hex(51), name: 'Fixture add tags', when_to_exec: ref('post', 'Post sensor'), execution_type: ref('sync', 'Sync'), order: '200', active: 'false', pattern: `${PATTERN},${hex(18)}`, script: '' },
    { sys_id: hex(52), name: 'Fixture web only', when_to_exec: ref('post', 'Post sensor'), execution_type: ref('sync', 'Sync'), order: '100', active: 'true', pattern: hex(17), script: '' }],
  sa_ci_to_pattern: [['cmdb_ci_linux_server', 'true'], ['cmdb_ci_network_adapter', 'false']].map(([type, main], n) => ({ sys_id: hex(53 + n), pattern: ref(PATTERN, 'Fixture Linux Pattern'), ci_type: ref(type, type), is_main_ci: main })),
  sa_custom_operation: [{ sys_id: OPERATION, name: 'Fixture Get HTTP', is_pagination_capable: 'true' }],
  sa_custom_operation_param: [{ sys_id: hex(55), operation: ref(OPERATION, 'Fixture Get HTTP'), name: 'url', order: '1', mandatory: 'true', default_value: '' }],
  sa_custom_parsing_strategy: [{ sys_id: hex(56), name: 'Fixture Key Value', description: 'Splits on =', script: 'parse(output);' }],
  discovery_behavior: [{ sys_id: BEHAVIOR, name: 'Fixture Behavior', sys_updated_on: '2026-01-01 00:00:00' }],
  discovery_func_criterion: [{ sys_id: hex(57), functionality: ref(hex(22), ''), name: 'mid_server', operator: ref('is', 'is'), value: 'fixture-mid', active: 'true' }],
  discovery_schedule: [{ sys_id: hex(58), name: 'Fixture Nightly', active: 'false', behavior: ref(BEHAVIOR, 'Fixture Behavior') }, { sys_id: hex(59), name: 'Fixture Weekly', behavior: '' }],
  sys_dictionary: ['discovery_functionality', 'discovery_schedule'].map((table, n) => ({ sys_id: hex(60 + n), name: table, element: 'behavior', reference: ref('discovery_behavior', 'Discovery Behavior'), internal_type: ref('reference', 'Reference') })),
  discovery_port_probe: [
    { sys_id: SSH, name: 'fixture-ssh', scanner: ref('SSH', 'SSH'), active: 'true', classy: 'discovery_classy_unix', services: `${PORT_22},${PORT_2222}`, triggers_probe: ref(PROBE, 'Fixture Classify'), classification_priority: '2', conditional: 'false', supplementary: 'false', script: '' },
    { sys_id: SSH_ALT, name: 'fixture-ssh-alt', scanner: ref('SSH', 'SSH'), active: 'false', classy: 'discovery_classy_unix', services: '', triggers_probe: ref(hex(13), ''), classification_priority: '', conditional: 'false', supplementary: 'false', script: '' }],
  trigger_probe_m2m: [{ sys_id: hex(23), port_probe: ref(SSH, 'fixture-ssh'), classification_probe: ref(hex(14), 'Fixture Second Classify'), active: 'true' }],
  cmdb_ip_service: [{ sys_id: PORT_22, name: 'ssh', port: ref('22', '22'), protocol: 'TCP' }, { sys_id: PORT_2222, name: 'ssh-alt', port: ref('2222', '2,222'), protocol: 'TCP' }],
  discovery_function_def: [{ sys_id: FN_ALL, name: 'Fixture All', functionality: `${SSH},${SSH_ALT}` }, { sys_id: FN_SSH, name: 'Fixture SSH only', functionality: SSH }],
  discovery_functionality: [
    { sys_id: hex(24), behavior: ref(BEHAVIOR, 'Fixture Behavior'), functionality: ref(hex(19), 'Fixture Late'), phase: '10', active: 'true', mid_servers: '', match_criteria: 'all' },
    { sys_id: hex(22), behavior: ref(BEHAVIOR, 'Fixture Behavior'), functionality: ref(FN_SSH, 'Fixture SSH only'), phase: '1', active: 'true', mid_servers: ref(hex(62), 'fixture-mid'), match_criteria: 'any' }],
  discovery_device_history: [5, 4, 3, 2].map(n => ({ sys_id: hex(30 + n), source: `192.0.2.${n}`, cmdb_ci: ref(hex(40 + n), `fixture-host-${n}`), classified_as: 'cmdb_ci_linux_server', status: ref(RUN, 'DIS0000001'), sys_created_on: `2026-01-0${n} 00:00:00` })),
};

// The shared mock has no LIKE; this answers it, and says "Invalid table" for a table the instance lacks.
async function world(t, { missing = [], tables = {}, route } = {}) {
  const mock = await createYamlWorkflowMock(t, { profiles: PROFILES, tables: { ...TABLES, ...tables }, route: req => {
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

test('discovery records show what each is connected to, in both directions, on a read-only profile', async t => {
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

  // The same chain from the other end: function, behavior, and the schedule that uses the behavior.
  const fn = await run('function', 'show', 'Fixture SSH only');
  assert.deepEqual([fn.exit, names(fn.data.port_probes), fn.data.behaviors], [0, ['fixture-ssh'], [{ sys_id: BEHAVIOR, name: 'Fixture Behavior', phase: 1, active: true }]], text(fn));
  const behavior = await run('behavior', 'show', 'Fixture Behavior');
  assert.equal(behavior.exit, 0, text(behavior));
  assert.deepEqual(behavior.data.functionalities.map(f => [f.phase, f.function.name, f.mid_servers, f.criteria]), [
    [1, 'Fixture SSH only', ['fixture-mid'], [{ name: 'mid_server', operator: 'is', value: 'fixture-mid', active: true }]], [10, 'Fixture Late', [], []]]);
  assert.deepEqual(behavior.data.used_by, [{ table: 'discovery_schedule', sys_id: hex(58), name: 'Fixture Nightly', active: false }]);
  assert.match((await run('behavior', 'show', 'Fixture Behavior', '--styled')).stdout, /1: Fixture SSH only on fixture-mid \(match any\)\n +when mid_server is fixture-mid\n[^]*Fixture Nightly \(discovery_schedule\), inactive/);

  // A script lists its patterns in one field, so both of this pattern's scripts are found among others'.
  const pattern = await run('pattern', 'show', 'Fixture Linux Pattern');
  assert.equal(pattern.exit, 0, text(pattern));
  assert.deepEqual(pattern.data.prepost.map(s => [s.name, s.when, s.order, s.active, s.pattern_count]), [['Fixture set hostname', 'Pre sensor', 100, true, 2], ['Fixture add tags', 'Post sensor', 200, false, 2]]);
  assert.deepEqual(pattern.data.ci_types.map(c => [c.ci_type, c.main]), [['cmdb_ci_linux_server', true], ['cmdb_ci_network_adapter', false]]);
  assert.deepEqual(pattern.data.triggered_by.map(c => [c.classifier.name, c.probe.name, c.phase]), [['Fixture Linux', 'Fixture Pattern Launcher', 'exploration']]);
  const csv = await run('patterns', 'list', '--csv');
  assert.equal(csv.stdout.trim(), `sys_id,name,type,ci_type,active,scope\n${PATTERN},Fixture Linux Pattern,Infrastructure,cmdb_ci_linux_server,true,Global\n${hex(17)},Fixture Web Pattern,Application,cmdb_ci_web_server,false,Global`);
  assert.ok(mock.requestsTo('GET', '/table/sa_pattern').every(r => !/ndl/.test(r.url)) && !/Read hostname/.test(text(pattern) + text(csv)));
  // Ids the instance does not return are named, and a list column's second pattern is one of them here.
  const script = await run('prepost', 'show', 'Fixture add tags');
  assert.deepEqual([names(script.data.patterns), script.data.unreadable], [['Fixture Linux Pattern'], { patterns: [hex(18)] }], text(script));
  assert.deepEqual((await run('customops', 'show', 'Fixture Get HTTP')).data.parameters, [{ sys_id: hex(55), name: 'url', order: 1, mandatory: true, default_value: null }]);
  const parsers = [await run('customparsers', 'list'), await run('customparser', 'show', 'Fixture Key Value')];
  assert.deepEqual(parsers.map(r => /parse\(output\)/.test(text(r))), [false, true]);

  { // What the steps run, counted from the bodies: no row for IF or nop, and a custom part goes by its record's name.
    const operations = await run('patterns', 'operations');
    assert.equal(operations.exit, 0, text(operations));
    assert.deepEqual([operations.data.records, operations.data.patterns_scanned, operations.data.warnings], [[
      { name: 'Fixture Get HTTP (custom)', uses: 2, patterns: 2, example: 'Fixture Linux Pattern > Call API' },
      { name: 'runcmd_to_var', uses: 2, patterns: 2, example: 'Fixture Linux Pattern > Read hostname' }], 2, undefined]);
    assert.deepEqual(names((await run('patterns', 'strategies', '--query', 'active=true')).data.records), ['Fixture Key Value (custom)', 'regex_parsing']);
    const command = await run('patterns', 'operations', 'runcmd_to_var', '--limit', '1');
    assert.deepEqual([command.data.examples, command.data.more], [[{ pattern: { sys_id: PATTERN, name: 'Fixture Linux Pattern' }, step: 'Read hostname',
      block: 'runcmd_to_var {\n  cmd = "echo \\"{ not a block }\\""\n  var_names = "host"\n  parsing_strategy = regex_parsing { regex = "(\\\\w+)" }\n}' }], true], text(command));
    for (const name of ['Fixture Get HTTP', 'Fixture Get HTTP (custom)', OPERATION]) assert.deepEqual((await run('patterns', 'operations', name)).data.examples.map(e => [e.step, e.block.split('\n')[0]]), Array(2).fill(['Call API', 'custom_operation {']), name);
  }
  { // Bodies are read a page at a time, the reply stays small, and a body that cannot be read is named and not counted.
    const step = n => `step { name = "Step ${n} ${'long name '.repeat(9)}" operation_${n % 70} { parsing_strategy = everywhere {} ${Array.from({ length: 30 }, (_, line) => `line_${line} = "value"`).join('\n')} } }`;
    const many = await world(t, { tables: { sa_pattern: Array.from({ length: 250 }, (_, n) => ({ sys_id: hex(1000 + n), name: `Fixture Pattern ${n} ${'long name '.repeat(9)}`, ndl: n === 7 ? 'pattern { step { name = "cut' : n === 8 ? '' : n === 9 ? 'pattern { step { name = "open" }' : n === 11 ? '    pattern { step {\n    scripted { cmd = "\nif x:\n    y(\\"a)\n        z()"\n      last = "1"\n    } } }' : `pattern { ${step(n)} ${step(n)} }` })) } });
    const all = await many.run('patterns', 'operations');
    assert.deepEqual([all.exit, all.data.records.length, all.data.total, all.data.patterns_scanned], [0, 25, 71, 250], text(all));
    assert.match(all.data.warnings.join(' '), /1 pattern\(s\) have no readable body\. 2 pattern\(s\) could not be parsed and are not counted: Fixture Pattern 7 .*, Fixture Pattern 9 /);
    assert.ok(all.data.records.every(r => r.uses === 2 * r.patterns));
    assert.ok(all.stdout.length < 5000, `${all.stdout.length} characters`);
    assert.deepEqual(many.mock.requestsTo('GET', '/table/sa_pattern').map(r => new URL(r.url).searchParams).map(q => [q.get('sysparm_offset'), q.get('sysparm_display_value')]), [null, '100', '200', '300'].map(offset => [offset, 'false']));
    // Quoted text keeps its own indentation.
    assert.equal((await many.run('patterns', 'operations', 'scripted')).data.examples[0].block, 'scripted { cmd = "\nif x:\n    y(\\"a)\n        z()"\n  last = "1"\n}');
    for (const [limit, advice] of [['9', /raise --limit, up to 10/], ['10', /pick others with --query/]]) assert.match((await many.run('patterns', 'strategies', 'everywhere', '--limit', limit, '--styled')).stdout, advice);
    const long = (await many.run('patterns', 'operations', 'operation_3')).data.examples[0].block;
    assert.match(long, /\n… 10 more lines$/);
    assert.equal(long.split('\n').length, 21);
  }
  // Each search leads to the command that answers it, and the slow query patterns of jsn perf are still found.
  for (const [query, first] of [['discovery', 'jsn discovery --help'], ['port probe', 'jsn discovery portprobes list'], ['discovery pattern', 'jsn discovery patterns list'],
    ['pattern operation', 'jsn discovery patterns operations'], ['parsing strategy', 'jsn discovery patterns strategies'], ['classifier', 'jsn discovery classifiers list'], ['discovery behavior', 'jsn discovery behaviors list'],
    ['query patterns', 'jsn perf --help']]) {
    assert.equal((await mock.run(['find', query])).data.results[0]?.invocation, first, query);
  }
  assert.match(JSON.stringify((await mock.run(['find', 'pattern'])).data.results), /jsn perf slow show/);
  assert.equal(mock.writes().length, 0);
});

test('discovery names a table the instance lacks and never reads a denied, malformed or ambiguous reply as an answer', async t => {
  const bare = await world(t, { missing: ['discovery_classifier_probe', 'discovery_function_def', 'discovery_functionality'] });
  const linux = await bare.run('classifiers', 'show', LINUX);
  assert.deepEqual([linux.exit, linux.data.triggers, linux.data.missing_tables], [0, null, ['discovery_classifier_probe']], text(linux));
  const ssh = await bare.run('portprobes', 'show', SSH);
  assert.deepEqual([ssh.data.functions, ssh.data.behaviors, ssh.data.missing_tables], [null, null, ['discovery_function_def']], text(ssh));
  const behavior = await bare.run('behaviors', 'show', BEHAVIOR);
  assert.deepEqual([behavior.exit, behavior.data.functionalities, behavior.data.missing_tables], [0, null, ['discovery_functionality']], text(behavior));

  let mode;
  const { mock, run } = await world(t, { route: (req, table) => {
    if (mode === 'absent' && table === 'discovery_classy') return failure(400, 'Invalid table discovery_classy');
    if (mode === 'denied' && table === 'discovery_class_criteria') return failure(403, 'User Not Authorized');
    if (mode === 'stray' && table === 'discovery_class_criteria') return json({ result: [{ sys_id: hex(20), classy: LINUX_VIP, name: 'name' }] });
    if (mode === 'twice' && table === 'discovery_classy') return json({ result: [{ sys_id: LINUX, name: 'Fixture Linux' }, { sys_id: LINUX_VIP, name: 'Fixture Linux' }] });
    if (mode === 'hidden' && table === 'cmdb_ip_service') return json({ result: TABLES.cmdb_ip_service.slice(0, 1) });
    if (mode === 'unread' && table === 'sa_pattern') return json({ result: TABLES.sa_pattern.slice(0, req.query && /sysparm_offset/.test(req.url) ? 0 : 2).map(({ sys_id, name }) => ({ sys_id, name })) });
    if (mode === 'no patterns' && table === 'sa_pattern') return json({ result: [] });
    if (mode === 'all broken' && table === 'sa_pattern') return json({ result: /sysparm_offset/.test(req.url) ? [] : [{ sys_id: PATTERN, name: 'Fixture Linux Pattern', ndl: 'pattern { step { name = "open' }] });
    if (mode === 'no custom' && table === 'sa_custom_operation') return failure(403, 'User Not Authorized');
    if (mode === 'gone custom' && table === 'sa_custom_operation') return failure(400, 'Invalid table sa_custom_operation');
    if (mode === 'slow' && table === 'discovery_device_history') return failure(500, 'Transaction cancelled: maximum execution time exceeded');
    if (mode === 'no dictionary' && table === 'sys_dictionary') return failure(403, 'User Not Authorized');
    if (mode === 'empty dictionary' && table === 'sys_dictionary') return json({ result: [] });
    if (mode === 'no schedules' && table === 'discovery_schedule') return failure(500, 'Transaction cancelled: maximum execution time exceeded');
    if (mode === 'no field') return json({ result: TABLES[table].slice(0, 1).map(({ sys_id, name }) => ({ sys_id, name })) });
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
  // What uses a behavior is null, never an empty list, when any of the reads behind it did not answer.
  for (const [want, why] of [['no dictionary', /sys_dictionary was not read/], ['empty dictionary', /does not show which columns/], ['no schedules', /discovery_schedule was not read/]]) {
    mode = want;
    const behavior = await run('behaviors', 'show', BEHAVIOR);
    assert.deepEqual([behavior.exit, behavior.data.functionalities.length, behavior.data.used_by], [0, 2, null], `${want}: ${text(behavior)}`);
    assert.match(behavior.data.warnings.join(), why);
  }
  // The Table API leaves out a field that is hidden or not on the table, which is no evidence that it is empty.
  mode = 'no field';
  const hidden = [await run('prepost', 'show', 'Fixture set hostname'), await run('customparsers', 'show', 'Fixture Key Value'), await run('functions', 'list')];
  assert.deepEqual([hidden[0].data.patterns, hidden[0].data.pattern_count, hidden[0].data.script, hidden[1].data.script, hidden[2].data.records[0].port_probe_count], Array(5).fill(null), hidden.map(text).join());
  assert.match(hidden[0].data.warnings.join(), /patterns was not read/);
  const reads = () => mock.requestsTo('GET', '/table/discovery_').length + mock.requestsTo('GET', '/table/sa_').length;
  const before = reads();
  await refused('limit', /1 to 100/, 'portprobes', 'show', 'fixture-ssh', '--limit', '101');
  await refused('limit', /1 to 10 for examples/, 'patterns', 'operations', 'runcmd_to_var', '--limit', '11');
  for (const name of [[], ['runcmd_to_var']]) for (const query of ['', 'active=true\nx=1']) await refused('query', /--query must be an encoded query on one line/, 'patterns', 'operations', ...name, '--query', query);
  assert.equal(reads(), before);
  await refused('none', /No operation .*nop.* in the steps of the 2 pattern\(s\) read/, 'patterns', 'operations', 'nop');
  // Nothing counted is refused, never reported as nothing in use.
  await refused('unread', /came back empty/, 'patterns', 'operations');
  await refused('no patterns', /No Discovery pattern matches --query, or the signed-in user may not read them/, 'patterns', 'operations', '--query', 'active=true');
  await refused('all broken', /None of the 1 pattern bodies read could be parsed.*Fixture Linux Pattern .*never closed/, 'patterns', 'strategies');
  // The names of custom operations are extra: without them the rest still answers, and a denied table says so.
  for (const [want, note, key] of [['no custom', /sa_custom_operation was not read: .*Not Authorized|403/, 'warnings'], ['gone custom', /^sa_custom_operation$/, 'missing_tables']]) {
    mode = want;
    const all = await run('patterns', 'operations');
    assert.deepEqual([all.exit, names(all.data.records)], [0, [`${OPERATION} (custom)`, 'runcmd_to_var']], text(all));
    assert.match(all.data[key].join(), note);
    const one = await run('patterns', 'operations', 'runcmd_to_var');
    assert.deepEqual([one.exit, one.data.examples.length, one.data.warnings?.length], [0, 2, want === 'no custom' ? 1 : undefined], text(one));
  }
  await refused('no custom', /No operation .*Fixture Get HTTP.*no custom one was looked for/, 'patterns', 'operations', 'Fixture Get HTTP');
  assert.equal(mock.writes().length, 0);
});
