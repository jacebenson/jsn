// `jsn atf create`: authors a test, its ordered steps and their inputs.
//
// Every definition is checked against the live step configurations before the
// first write, a rejected one sends no script, --dry-run sends none, and the
// result is read back through atf steps before success is claimed.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { captureSubcommands, findCommand, wrapHandler } from './support/command-test-helpers.js';
import { atfCmd } from '../src/commands/atf.js';
import { isMutationCommand } from '../src/mutations.js';
import { isLocalPreview } from '../src/capabilities.js';
import { needsMutationContext } from '../src/mutation-context.js';
import { CREATE_RESULT_MARKER, buildCreateScript, normalizeAtfDefinition, planAtfCreate } from '../src/atf-create.js';

const id = n => n.toString(16).padStart(32, '0');
const field = (value, display = value) => ({ value, display_value: display });
const TEST = id(1), STEP_A = id(10), STEP_B = id(11), SUITE = id(30), MEMBER = id(31), SCOPE = id(40);
const INSERT = id(110), SCRIPT = id(111);
const SERVER_SCRIPT = "(function(outputs, steps, stepResult, assertEqual) {\n  assertEqual({ name: 'x', shouldbe: 1, value: 1 });\n})(outputs, steps, stepResult, assertEqual);";

const configs = [
  { sys_id: field(INSERT), name: field('Record Insert') },
  { sys_id: field(SCRIPT), name: field('Run Server Side Script') },
];
const variables = [
  { element: field('table'), model_id: field(INSERT), mandatory: field('true'), default_value: field('') },
  { element: field('field_values'), model_id: field(INSERT), mandatory: field('true'), default_value: field('') },
  { element: field('enforce_security'), model_id: field(INSERT), mandatory: field('false'), default_value: field('true') },
  { element: field('jasmine_version'), model_id: field(SCRIPT), mandatory: field('true'), default_value: field("javascript: '3.1'") },
  { element: field('script'), model_id: field(SCRIPT), mandatory: field('false'), default_value: field('') },
];

const definition = () => ({
  test: { name: 'Synthetic create', description: 'Made by jsn', active: true },
  steps: [
    { step_config: 'Record Insert', inputs: { table: 'incident', field_values: 'short_description=Synthetic' } },
    { step_config: SCRIPT, description: 'Check it', inputs: [{ name: 'script', value: SERVER_SCRIPT }] },
  ],
});

function makeSdk({ tests = [], scriptOutput, readbackThrows = false, suiteMember = '', stored = {}, extraConfigs = [], suites = [{ sys_id: field(SUITE), name: field('Synthetic suite') }] } = {}) {
  const calls = [], writes = [];
  let created = false;
  const out = scriptOutput ?? `${CREATE_RESULT_MARKER}${JSON.stringify({ test: TEST, steps: [STEP_A, STEP_B], suite_member: suiteMember, failed: null })}`;
  const value = (n, step, element, text) => ({ sys_id: field(id(n)), document: field('sys_atf_step'), document_key: field(step), variable: field(id(n + 500)), 'variable.element': field(element), 'variable.internal_type': field(element === 'script' ? 'script' : 'string'), order: field('100'), value: field(text) });
  const readable = {
    sys_atf_test: () => created ? [{ sys_id: field(TEST), name: field('Synthetic create'), active: field('true') }] : [],
    sys_atf_step: () => [
      { sys_id: field(STEP_A), test: field(TEST), order: field('1'), active: field('true'), step_config: field(INSERT, 'Record Insert'), description: field(''), notes: field('') },
      { sys_id: field(STEP_B), test: field(TEST), order: field('2'), active: field('true'), step_config: field(SCRIPT, 'Run Server Side Script'), description: field('Check it'), notes: field('') },
    ].filter(row => out.includes(row.sys_id.value)),
    sys_variable_value: () => [
      value(20, STEP_A, 'table', stored.table ?? 'incident'),
      value(21, STEP_A, 'field_values', 'short_description=Synthetic'),
      value(22, STEP_B, 'script', (stored.script ?? SERVER_SCRIPT).replace(/\n/g, '\r\n')),
    ],
    sys_atf_test_suite_test: () => [{ sys_id: field(MEMBER), test: field(TEST), test_suite: field(SUITE) }],
  };
  const matches = (row, clause) => {
    const [, name, op, val] = clause.match(/^([\w.]+?)(=|IN)(.*)$/) || [];
    if (!name || name === 'active') return true;
    const raw = String(row[name]?.value ?? '');
    return op === 'IN' ? val.split(',').includes(raw) : raw.toLowerCase() === val.toLowerCase();
  };
  const sdk = {
    calls, writes,
    async listStrict(table, params) {
      const query = params.get('sysparm_query') || '';
      calls.push({ table, query, fields: params.get('sysparm_fields') });
      if (readbackThrows && created && table === 'sys_atf_step') throw new Error('HTTP 502 from the load balancer');
      let rows;
      if (table === 'sys_atf_test' && !created) rows = tests;
      else if (table === 'sys_atf_step_config') rows = [...configs, ...extraConfigs];
      else if (table === 'atf_input_variable') rows = variables;
      else if (table === 'sys_atf_test_suite') rows = suites;
      else rows = readable[table]?.() ?? [];
      return rows.filter(row => query.split('^').filter(c => !c.startsWith('ORDERBY')).every(c => matches(row, c)));
    },
    async executeScript(script, scope) { calls.push({ op: 'executeScript', script, scope }); writes.push('executeScript'); created = true; return out; },
    async create() { writes.push('create'); throw new Error('create must not be used'); },
    async update() { writes.push('update'); throw new Error('update must not be used'); },
    async delete() { writes.push('delete'); throw new Error('delete must not be used'); },
  };
  return sdk;
}

const appFor = (sdk, mutationContext) => ({
  sdk, mutationContext,
  config: { profiles: {}, activeProfile: null },
  requireInstance() {},
  getEffectiveInstance: () => 'https://dev.example.service-now.com',
  ok(data, opts) { this.lastOk = { data, opts }; },
});
const createCommand = () => findCommand(captureSubcommands(atfCmd(wrapHandler)), 'create');
const run = (sdk, extra = {}, mutationContext) => {
  const app = appFor(sdk, mutationContext);
  return createCommand().handler({ data: JSON.stringify(definition()), ...extra, app }, app).then(() => app);
};

afterEach(() => { process.exitCode = 0; });

describe('atf create declaration', () => {
  it('is a captured customization with a local preview; run stays operational', () => {
    assert.ok(isMutationCommand({ _: ['atf', 'create'] }));
    assert.ok(isLocalPreview({ _: ['atf', 'create'], dryRun: true }));
    assert.equal(needsMutationContext({ _: ['atf', 'create'] }), true);
    assert.equal(needsMutationContext({ _: ['atf', 'run', 'x'] }), false);
    assert.equal(needsMutationContext({ _: ['atf', 'run-suite', 'x'] }), false);
  });
});

describe('atf create definition', () => {
  it('takes the envelope atf steps --json prints and keeps step order and inputs', () => {
    const steps = { ok: true, data: { test: { table: 'sys_atf_test', sys_id: TEST, name: 'Old', active: false }, steps: { count: 1, records: [
      { sys_id: STEP_A, order: '1', active: true, step_config: INSERT, step_config_name: 'Record Insert', description: 'd', notes: '', inputs: [{ name: 'table', value: 'incident', truncated: false }] },
    ] } } };
    const def = normalizeAtfDefinition(steps, { name: 'New copy' });
    assert.deepEqual(def, { test: { name: 'New copy', description: '', active: false }, steps: [{ sys_id: STEP_A, step_config: INSERT, active: true, description: 'd', notes: '', inputs: { table: 'incident' } }] });
  });

  it('reads a {"file"} input from a path relative to the definition', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-atf-create-'));
    fs.writeFileSync(path.join(dir, 'check.js'), SERVER_SCRIPT);
    const def = normalizeAtfDefinition({ name: 'T', steps: [{ step_config: SCRIPT, inputs: { script: { file: 'check.js' } } }] }, { baseDir: dir });
    assert.equal(def.steps[0].inputs.script, SERVER_SCRIPT);
  });

  for (const [label, input, pattern] of [
    ['no name', { steps: [{ step_config: SCRIPT }] }, /name/],
    ['no steps', { name: 'T', steps: [] }, /at least one step/],
    ['a step with no step config', { name: 'T', steps: [{ inputs: {} }] }, /step 1 .*step_config/],
    ['an input atf steps cut short', { name: 'T', steps: [{ step_config: SCRIPT, inputs: [{ name: 'script', value: 'x', truncated: true }] }] }, /--full/],
    ['atf steps output with more steps than it read', { name: 'T', steps: { has_more: true, records: [{ step_config: SCRIPT }] } }, /more steps exist/],
    ['atf steps output with more input values than it read', { name: 'T', input_values: { has_more: true }, steps: { has_more: false, records: [{ step_config: SCRIPT }] } }, /more input values exist/],
    ['an input named twice', { name: 'T', steps: [{ step_config: SCRIPT, inputs: [{ name: 'script', value: 'a' }, { name: 'script', value: 'b' }] }] }, /twice/],
    ['an object value', { name: 'T', steps: [{ step_config: SCRIPT, inputs: { script: { code: 'x' } } }] }, /string/],
    ['more than 200 steps', { name: 'T', steps: Array.from({ length: 201 }, () => ({ step_config: SCRIPT })) }, /200/],
  ]) it(`refuses ${label}`, () => assert.throws(() => normalizeAtfDefinition(input, {}), pattern));
});

describe('atf create refusals write nothing', () => {
  for (const [label, sdkOptions, extra, pattern] of [
    ['a name another test has', { tests: [{ sys_id: field(id(99)), name: field('synthetic CREATE') }] }, {}, /already/],
    ['an unknown step config', {}, { data: JSON.stringify({ name: 'T', steps: [{ step_config: 'No Such Step' }] }) }, /No Such Step/],
    ['a step config name two configs share', { extraConfigs: [{ sys_id: field(id(112)), name: field('Record Insert') }] }, {}, /More than one/],
    ['an input the config does not have', {}, { data: JSON.stringify({ name: 'T', steps: [{ step_config: SCRIPT, inputs: { tabel: 'incident' } }] }) }, /tabel.*jasmine_version, script/],
    ['a mandatory input with no default left out', {}, { data: JSON.stringify({ name: 'T', steps: [{ step_config: INSERT, inputs: { table: 'incident' } }] }) }, /field_values/],
    ['an unknown suite', {}, { suite: 'Nope' }, /suite/],
  ]) it(`refuses ${label} before any write`, async () => {
    const sdk = makeSdk(sdkOptions);
    await assert.rejects(run(sdk, extra), pattern);
    assert.deepEqual(sdk.writes, []);
  });

  it('--dry-run checks everything and sends no script', async () => {
    const sdk = makeSdk();
    const app = await run(sdk, { dryRun: true, suite: 'Synthetic suite' });
    assert.deepEqual(sdk.writes, []);
    assert.equal(app.lastOk.data.dry_run, true);
    assert.equal(app.lastOk.data.writes_performed, false);
    assert.deepEqual(app.lastOk.data.steps.map(step => step.step_config), [{ sys_id: INSERT, name: 'Record Insert' }, { sys_id: SCRIPT, name: 'Run Server Side Script' }]);
    assert.equal(app.lastOk.data.suite.sys_id, SUITE);
  });
});

describe('atf create writes', () => {
  it('sends one script in the verified scope and reads the test back', async () => {
    const sdk = makeSdk({ suiteMember: MEMBER });
    const app = await run(sdk, { suite: SUITE }, { application_id: SCOPE });
    const sent = sdk.calls.filter(call => call.op === 'executeScript');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].scope, SCOPE);
    const { data } = app.lastOk;
    assert.equal(data.verified, true);
    assert.equal(data.test.sys_id, TEST);
    assert.deepEqual(data.steps.records.map(step => step.sys_id), [STEP_A, STEP_B]);
    assert.equal(data.suite.member, MEMBER);
    assert.equal(process.exitCode, 0);
  });

  it('reports what a partial failure made and exits 1', async () => {
    const failed = { test: TEST, steps: [STEP_A], suite_member: '', failed: { stage: 'step', index: 1, error: 'Operation against file sys_atf_step was aborted by Business Rule' } };
    const sdk = makeSdk({ scriptOutput: `${CREATE_RESULT_MARKER}${JSON.stringify(failed)}` });
    const app = await run(sdk);
    const { data, opts } = app.lastOk;
    assert.equal(process.exitCode, 1);
    assert.equal(data.verified, false);
    assert.equal(data.failure.index, 1);
    assert.match(opts.summary, new RegExp(`${TEST}.*1 of 2 step`));
  });

  it('a value the readback does not show is not reported as success', async () => {
    const sdk = makeSdk({ stored: { table: '' } });
    const app = await run(sdk);
    assert.equal(process.exitCode, 1);
    assert.equal(app.lastOk.data.verified, false);
    assert.match(app.lastOk.data.mismatches.join('\n'), /step 1 table/);
  });

  it('a readback that fails still names the test it wrote, and exits 1', async () => {
    const app = await run(makeSdk({ readbackThrows: true }));
    assert.equal(process.exitCode, 1);
    assert.equal(app.lastOk.data.test.sys_id, TEST);
    assert.match(app.lastOk.data.mismatches.join('\n'), /readback failed: HTTP 502/);
  });

  it('a copy expects references to the source test\'s steps to point at the new steps', async () => {
    const OLD_A = id(80), OLD_B = id(81);
    const def = { name: 'Synthetic create', steps: [
      { sys_id: OLD_A, step_config: INSERT, inputs: { table: 'incident', field_values: 'short_description=Synthetic' } },
      { sys_id: OLD_B, step_config: SCRIPT, inputs: { script: `steps('${OLD_A}').record_id` } },
    ] };
    const app = await run(makeSdk({ stored: { script: `steps('${STEP_A}').record_id` } }), { data: JSON.stringify(def) });
    assert.equal(app.lastOk.data.verified, true, app.lastOk.data.mismatches.join('; '));
  });

  it('a script that prints no result is an unknown outcome, not success', async () => {
    const sdk = makeSdk({ scriptOutput: 'nothing here' });
    await assert.rejects(run(sdk), /outcome is unknown/);
  });
});

describe('atf create script', () => {
  it('carries every value as JSON data, line separators escaped', async () => {
    const plan = await planAtfCreate(makeSdk(), normalizeAtfDefinition({ name: 'T"; gs.print(1); //', steps: [{ step_config: SCRIPT, inputs: { script: 'a\u2028b' } }] }, {}), {});
    const script = buildCreateScript(plan);
    assert.ok(!script.includes('\u2028'));
    assert.match(script, /"T\\"; gs\.print\(1\); \/\/"/);
    assert.match(script, /step\.inputs\[name\] = /);
  });
});

// The generated script, run against a stand-in for the platform's GlideRecord.
function runScript(script, { failInsertOf = null, throwOn = null } = {}) {
  const inserted = [], printed = [];
  let n = 0;
  class GlideRecord {
    constructor(table) { this.table = table; this.inputs = { getVariablesRecord: () => ({ isValidField: name => name !== 'nope' }) }; }
    initialize() {}
    insert() {
      if (throwOn === this.table) throw new Error('rule threw');
      if (failInsertOf === this.table && inserted.some(row => row.table === this.table)) return null;
      const { getVariablesRecord: _vars, ...inputs } = this.inputs;
      inserted.push({ table: this.table, order: this.order, step_config: this.step_config, inputs: { ...inputs } });
      return id(200 + n++);
    }
    getLastErrorMessage() { return `Operation against file '${this.table}' was aborted`; }
  }
  vm.runInNewContext(script, { GlideRecord, gs: { print: line => printed.push(line) } });
  return { inserted, out: JSON.parse(printed[0].slice(CREATE_RESULT_MARKER.length)) };
}

describe('atf create script behaviour', () => {
  const plan = (steps, suite = null) => ({ test: { name: 'T', description: '', active: true }, suite,
    steps: steps.map((step, index) => ({ order: index + 1, active: true, description: '', notes: '', step_config: { sys_id: SCRIPT, name: 'S' }, ...step })) });

  it('sets inputs before each insert, in order, and points copied references at the new steps', () => {
    const { inserted, out } = runScript(buildCreateScript(plan([{ sys_id: id(80), inputs: { script: 'first' } }, { sys_id: id(81), inputs: { script: `steps('${id(80)}')` } }], { sys_id: SUITE })));
    assert.deepEqual(inserted.map(row => row.table), ['sys_atf_test', 'sys_atf_step', 'sys_atf_step', 'sys_atf_test_suite_test']);
    assert.deepEqual(inserted.slice(1, 3).map(row => [row.order, row.inputs.script]), [[1, 'first'], [2, `steps('${out.steps[0]}')`]]);
    assert.equal(out.failed, null);
    assert.equal(out.suite_member, id(203));
  });

  it('stops at the first step insert that returns nothing, and adds no suite row', () => {
    const { inserted, out } = runScript(buildCreateScript(plan([{ inputs: {} }, { inputs: {} }, { inputs: {} }], { sys_id: SUITE })), { failInsertOf: 'sys_atf_step' });
    assert.equal(inserted.filter(row => row.table === 'sys_atf_step').length, 1);
    assert.deepEqual(out.failed, { stage: 'step', index: 1, error: "Operation against file 'sys_atf_step' was aborted" });
    assert.equal(out.suite_member, '');
  });

  it('refuses an input the step does not take, and still prints what it made when a rule throws', () => {
    assert.match(runScript(buildCreateScript(plan([{ inputs: { nope: 'x' } }]))).out.failed.error, /does not take input nope/);
    const { out } = runScript(buildCreateScript(plan([{ inputs: {} }])), { throwOn: 'sys_atf_step' });
    assert.equal(out.test, id(200));
    assert.match(out.failed.error, /rule threw/);
  });
});
