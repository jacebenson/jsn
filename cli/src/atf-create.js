// `jsn atf create`: author an ATF test, its steps in order and each step's inputs.
// `jsn atf suites create` (at the end) makes a suite and adds tests to it in order.
//
// The definition is the shape `atf steps` prints, so a test read with it can be
// made again. Step configs, input names and mandatory inputs are checked against
// the live sys_atf_step_config and atf_input_variable rows before anything is
// sent. The write is one background script that builds each step as the
// platform's AddTestTemplateAjax does (step.inputs[name] = value, then insert),
// so the step's before-insert rules see its inputs, as they do when the form
// saves it. A copied step that names an earlier step of its own test by sys_id,
// as steps('<sys_id>') and data pills do, is pointed at the new step instead.
// Everything is then read back through atf steps.

import fs from 'node:fs';
import path from 'node:path';
import { errUsage } from './errors.js';
import { readAtfSteps } from './atf-steps.js';

export const CREATE_RESULT_MARKER = 'JSN_ATF_CREATE_RESULT:';
const STEP_LIMIT = 200;
const VARIABLE_LIMIT = 1000;
const SYS_ID = /^[0-9a-f]{32}$/i;
const NOTHING = 'Nothing was written.';
const raw = value => value && typeof value === 'object' ? String(value.value ?? '') : String(value ?? '');
const text = value => typeof value === 'string' ? value : '';

function assertRef(value, what) {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || /[\^*\r\n]/.test(value)) throw errUsage(`${what} must be a sys_id or exact name (no ^ or *). ${NOTHING}`);
}

function inputValue(value, where, baseDir) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).join() === 'file' && typeof value.file === 'string') {
    if (process.env.JSN_MCP_PIN) throw errUsage(`${where}: {"file": ...} reads a host file, which is outside the MCP surface. ${NOTHING}`);
    try { return fs.readFileSync(path.resolve(baseDir, value.file), 'utf8'); }
    catch (error) { throw errUsage(`${where}: cannot read ${value.file} (${error.code || error.message}). ${NOTHING}`); }
  }
  throw errUsage(`${where} must be a string, number, boolean or {"file": "<path>"}. ${NOTHING}`);
}

function stepInputs(inputs, where, baseDir) {
  if (inputs == null) return {};
  const entries = Array.isArray(inputs) ? inputs.map(input => {
    if (!input || typeof input !== 'object' || typeof input.name !== 'string' || !input.name) throw errUsage(`${where}: each input needs a name. ${NOTHING}`);
    if (input.truncated === true) throw errUsage(`${where} input ${input.name} was cut short by atf steps; read the test again with --full. ${NOTHING}`);
    return [input.name, input.value];
  }) : typeof inputs === 'object' ? Object.entries(inputs) : null;
  if (!entries) throw errUsage(`${where}: inputs must be a list of {name, value} or an object of name: value. ${NOTHING}`);
  const out = {};
  for (const [name, value] of entries) {
    if (Object.hasOwn(out, name)) throw errUsage(`${where} sets input ${name} twice. ${NOTHING}`);
    out[name] = inputValue(value, `${where} input ${name}`, baseDir);
  }
  return out;
}

/** Plain checks on the definition; reads nothing. Accepts `atf steps --json` output as it is. */
export function normalizeAtfDefinition(input, { name, baseDir = process.cwd() } = {}) {
  const source = input && typeof input === 'object' && input.ok === true && input.data ? input.data : input;
  if (!source || typeof source !== 'object' || Array.isArray(source)) throw errUsage(`The definition must be a JSON object with a test name and steps. ${NOTHING}`);
  const test = source.test && typeof source.test === 'object' ? source.test : source;
  const testName = name ?? test.name;
  if (typeof testName !== 'string' || !testName.trim()) throw errUsage(`Give the test a name: "name" in the definition, or --name. ${NOTHING}`);
  assertRef(testName, 'The test name');
  const steps = Array.isArray(source.steps?.records) ? source.steps.records : source.steps;
  if (source.steps?.has_more === true || source.input_values?.has_more === true) throw errUsage(`This atf steps output says more ${source.steps?.has_more === true ? 'steps' : 'input values'} exist than it read, so a copy would be missing them. ${NOTHING}`);
  if (!Array.isArray(steps) || !steps.length) throw errUsage(`The definition needs at least one step in "steps". ${NOTHING}`);
  if (steps.length > STEP_LIMIT) throw errUsage(`A test can be created with at most ${STEP_LIMIT} steps; this one has ${steps.length}. ${NOTHING}`);
  return {
    test: { name: testName, description: text(test.description), active: test.active !== false },
    steps: steps.map((step, index) => {
      const where = `step ${index + 1}`;
      if (!step || typeof step !== 'object') throw errUsage(`${where} must be an object. ${NOTHING}`);
      const config = step.step_config || step.step_config_name;
      if (typeof config !== 'string' || !config) throw errUsage(`${where} needs a step_config (sys_id or exact name). ${NOTHING}`);
      assertRef(config, `${where} step_config`);
      return { ...(SYS_ID.test(step.sys_id ?? '') ? { sys_id: step.sys_id.toLowerCase() } : {}), step_config: config, active: step.active !== false, description: text(step.description), notes: text(step.notes), inputs: stepInputs(step.inputs, where, baseDir) };
    }),
  };
}

async function read(sdk, table, query, fields, limit) {
  const rows = await sdk.listStrict(table, new URLSearchParams({ sysparm_query: query, sysparm_fields: fields, sysparm_limit: String(limit), sysparm_display_value: 'false' }));
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) throw new Error(`Malformed table response for ${table}; ${NOTHING}`);
  return rows;
}

async function resolveOne(sdk, table, ref, what) {
  const byId = SYS_ID.test(ref);
  const rows = (await read(sdk, table, byId ? `sys_id=${ref}` : `name=${ref}`, 'sys_id,name', 2))
    .filter(row => (byId ? raw(row.sys_id) : raw(row.name)).toLowerCase() === ref.toLowerCase());
  if (!rows.length) throw errUsage(`No ${what} is ${byId ? 'sys_id' : 'named'} ${ref}, or you cannot read it. ${NOTHING}`);
  if (rows.length > 1) throw errUsage(`More than one ${what} is named ${ref} (${rows.map(row => raw(row.sys_id)).join(', ')}); give the sys_id. ${NOTHING}`);
  return { sys_id: raw(rows[0].sys_id).toLowerCase(), name: raw(rows[0].name) };
}

/** Read-only: resolves every reference and checks every input against its live definition. */
export async function planAtfCreate(sdk, definition, { suite } = {}) {
  const existing = (await read(sdk, 'sys_atf_test', `name=${definition.test.name}`, 'sys_id,name', 2))
    .filter(row => raw(row.name).toLowerCase() === definition.test.name.toLowerCase());
  if (existing.length) throw errUsage(`An ATF test named ${definition.test.name} already exists (${existing.map(row => raw(row.sys_id)).join(', ')}); pass --name for a new one. ${NOTHING}`);
  const configs = new Map();
  for (const step of definition.steps) if (!configs.has(step.step_config)) configs.set(step.step_config, await resolveOne(sdk, 'sys_atf_step_config', step.step_config, 'ATF step config'));
  const ids = [...new Set([...configs.values()].map(config => config.sys_id))];
  const variableRows = await read(sdk, 'atf_input_variable', `model_idIN${ids.join(',')}^active=true`, 'element,model_id,mandatory,default_value', VARIABLE_LIMIT + 1);
  if (variableRows.length > VARIABLE_LIMIT) throw new Error(`These step configs have more than ${VARIABLE_LIMIT} inputs; jsn cannot check them all. ${NOTHING}`);
  const inputsOf = configId => variableRows.filter(row => raw(row.model_id).toLowerCase() === configId);
  const steps = definition.steps.map((step, index) => {
    const config = configs.get(step.step_config), known = inputsOf(config.sys_id);
    const names = known.map(row => raw(row.element));
    const unknown = Object.keys(step.inputs).filter(name => !names.includes(name));
    if (unknown.length) throw errUsage(`step ${index + 1} (${config.name}) has no input ${unknown.join(', ')}; its inputs are ${names.join(', ') || 'none'}. ${NOTHING}`);
    const missing = known.filter(row => raw(row.mandatory) === 'true' && !raw(row.default_value) && !step.inputs[raw(row.element)]).map(row => raw(row.element));
    if (missing.length) throw errUsage(`step ${index + 1} (${config.name}) needs ${missing.join(', ')}: mandatory with no default. ${NOTHING}`);
    return { ...step, order: index + 1, step_config: config };
  });
  return { test: definition.test, steps, suite: suite === undefined ? null : (assertRef(suite, '--suite'), await resolveOne(sdk, 'sys_atf_test_suite', suite, 'ATF suite')) };
}

/** Every value reaches the script as a JSON literal, never as code. */
export function buildCreateScript(plan) {
  const data = JSON.stringify({
    test: plan.test,
    steps: plan.steps.map(step => ({ was: step.sys_id ?? '', order: step.order, step_config: step.step_config.sys_id, active: step.active, description: step.description, notes: step.notes, inputs: step.inputs })),
    suite: plan.suite?.sys_id ?? '',
  }).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return `(function() {
var plan = ${data};
var out = { test: '', steps: [], suite_member: '', failed: null }, renamed = [], i = -1;
function fail(stage, index, error) { out.failed = { stage: stage, index: index, error: String(error || '') }; }
try {
var test = new GlideRecord('sys_atf_test');
test.initialize();
test.name = plan.test.name;
test.description = plan.test.description;
test.active = plan.test.active;
out.test = String(test.insert() || '');
if (!out.test) fail('test', -1, test.getLastErrorMessage());
for (i = 0; out.test && !out.failed && i < plan.steps.length; i++) {
  var s = plan.steps[i], step = new GlideRecord('sys_atf_step');
  step.initialize();
  step.test = out.test;
  step.order = s.order;
  step.step_config = s.step_config;
  step.active = s.active;
  if (s.description) step.description = s.description;
  if (s.notes) step.notes = s.notes;
  var vars = step.inputs.getVariablesRecord(), absent = [];
  for (var name in s.inputs) {
    var value = String(s.inputs[name]);
    for (var r = 0; r < renamed.length; r++) value = value.split(renamed[r][0]).join(renamed[r][1]);
    if (vars.isValidField(name)) step.inputs[name] = value;
    else absent.push(name);
  }
  if (absent.length) { fail('step', i, 'The step does not take input ' + absent.join(', ')); break; }
  var stepId = String(step.insert() || '');
  if (!stepId) { fail('step', i, step.getLastErrorMessage()); break; }
  out.steps.push(stepId);
  if (s.was) renamed.push([s.was, stepId]);
}
if (out.test && !out.failed && plan.suite) {
  var member = new GlideRecord('sys_atf_test_suite_test');
  member.initialize();
  member.test_suite = plan.suite;
  member.test = out.test;
  out.suite_member = String(member.insert() || '');
  if (!out.suite_member) fail('suite', -1, member.getLastErrorMessage());
}
} catch (e) { fail(out.test ? 'step' : 'test', i, e); }
gs.print('${CREATE_RESULT_MARKER}' + JSON.stringify(out));
})();`;
}

function parseCreateOutput(output) {
  const line = String(output ?? '').split(/\r?\n/).find(item => item.includes(CREATE_RESULT_MARKER));
  let parsed;
  try { parsed = line && JSON.parse(line.slice(line.indexOf(CREATE_RESULT_MARKER) + CREATE_RESULT_MARKER.length)); } catch { parsed = null; }
  if (!parsed || typeof parsed.test !== 'string' || !Array.isArray(parsed.steps)) throw new Error(`The background script returned no readable ${CREATE_RESULT_MARKER} line, so the outcome is unknown; look for a test named in your definition before running this again.`);
  return parsed;
}

const lines = value => value.replace(/\r\n/g, '\n');

/** Sends the script, then reads the test, steps, inputs and suite row back. */
export async function executeAtfCreate(sdk, plan, { scope } = {}) {
  const made = parseCreateOutput(await sdk.executeScript(buildCreateScript(plan), scope || 'global'));
  const mismatches = [], replacedDescriptions = [];
  // References to the source test's steps were rewritten to the new steps; expect the same.
  const renamed = plan.steps.map((step, index) => [step.sys_id, made.steps[index]]).filter(([was, now]) => was && now);
  const expected = value => renamed.reduce((text, [was, now]) => text.split(was).join(now), value);
  let readback = null;
  try {
    readback = made.test ? await readAtfSteps(sdk, made.test, { full: true }) : null;
    if (made.test && !readback) mismatches.push(`test ${made.test} is not readable`);
  } catch (error) { mismatches.push(`the readback failed: ${error.message}`); }
  if (readback?.input_values.has_more) mismatches.push('more input values exist than atf steps reads, so not every input was checked');
  const records = readback?.steps.records ?? [];
  if (readback && !made.failed) {
    if (records.length !== plan.steps.length) mismatches.push(`${records.length} step(s) read back, ${plan.steps.length} planned`);
    plan.steps.forEach((step, index) => {
      const got = records[index];
      if (!got) return;
      if (got.step_config !== step.step_config.sys_id) mismatches.push(`step ${index + 1} is ${got.step_config_name || got.step_config}, not ${step.step_config.name}`);
      // A step config's description script can write its own text as the step is saved, so that is reported and fails nothing.
      if (step.description && lines(got.description) !== lines(step.description)) replacedDescriptions.push({ step: index + 1, sent: step.description, stored: got.description });
      if (step.notes && lines(got.notes) !== lines(step.notes)) mismatches.push(`step ${index + 1} notes reads back ${got.notes ? `as ${JSON.stringify(got.notes.slice(0, 80))}` : 'unset'}`);
      for (const [name, value] of Object.entries(step.inputs)) {
        const stored = got.inputs.find(input => input.name === name);
        if (!stored && readback.input_values.has_more) continue;
        if (lines(stored?.value ?? '') !== lines(expected(value))) mismatches.push(`step ${index + 1} ${name} reads back ${stored ? `as ${JSON.stringify(stored.value.slice(0, 80))}` : 'unset'}`);
      }
    });
  }
  let member = null;
  if (made.suite_member) {
    try {
      const rows = await read(sdk, 'sys_atf_test_suite_test', `sys_id=${made.suite_member}`, 'sys_id,test,test_suite', 1);
      member = rows.find(row => raw(row.test) === made.test && raw(row.test_suite) === plan.suite.sys_id) ? made.suite_member : null;
      if (!member) mismatches.push(`suite row ${made.suite_member} does not read back for this test`);
    } catch (error) { mismatches.push(`the suite row readback failed: ${error.message}`); }
  }
  return {
    test: { sys_id: made.test, name: plan.test.name },
    steps: { count: records.length, planned: plan.steps.length, records },
    suite: plan.suite ? { ...plan.suite, member } : null,
    failure: made.failed,
    mismatches,
    replaced_descriptions: replacedDescriptions,
    writes_performed: Boolean(made.test),
    verified: Boolean(made.test) && !made.failed && !mismatches.length,
  };
}

export function formatCreatePlan(plan) {
  const out = [`Create preview: ${plan.test.name}${plan.test.active ? '' : ' (inactive)'}`];
  if (plan.suite) out.push(`Suite: ${plan.suite.name} (${plan.suite.sys_id})`);
  out.push('', `Steps (${plan.steps.length}):`);
  for (const step of plan.steps) {
    out.push(`  ${String(step.order).padStart(3)}  ${step.step_config.name}${step.active ? '' : ' (inactive)'}`);
    for (const [name, value] of Object.entries(step.inputs)) {
      const first = value.split(/\r?\n/);
      out.push(`         ${name}: ${first[0]}${first.length > 1 ? ` (${first.length} lines)` : ''}`);
    }
  }
  out.push('', 'Nothing has been written.');
  return out.join('\n');
}

export function formatCreateResult(data) {
  const out = [];
  if (data.test.sys_id) out.push(`${data.test.name}`, `sys_atf_test ${data.test.sys_id}`, '');
  for (const step of data.steps.records) out.push(`  ${step.order.padStart(3)}  ${step.step_config_name || step.step_config}  ${step.sys_id}  ${step.inputs.length} input(s)`);
  if (data.suite) out.push('', data.suite.member ? `In suite ${data.suite.name} (${data.suite.member})` : `Not added to suite ${data.suite.name}`);
  if (data.failure) out.push('', `Failed at ${data.failure.stage}${data.failure.index >= 0 ? ` ${data.failure.index + 1}` : ''}: ${data.failure.error || 'the insert returned no sys_id'}`);
  if (data.failure && data.test.sys_id) out.push(`The test ${data.test.sys_id} is left with ${data.steps.count} of ${data.steps.planned} step(s); delete it or add the rest.`);
  for (const mismatch of data.mismatches) out.push(`Readback: ${mismatch}`);
  for (const item of data.replaced_descriptions) out.push(`Step ${item.step} does not keep the description you gave; the instance stored ${JSON.stringify(item.stored)}`);
  return out.join('\n');
}

// `jsn atf suites create`: a suite and its member rows, through the Table API.
const SUITE_TEST_LIMIT = 200;

/** Read-only: the suite name is free and every test resolves to exactly one record. */
export async function planSuiteCreate(sdk, { name, tests = [] }) {
  const suite = text(name).trim();
  if (!suite) throw errUsage(`The suite needs a name. ${NOTHING}`);
  assertRef(suite, 'The suite name');
  if (tests.length > SUITE_TEST_LIMIT) throw errUsage(`At most ${SUITE_TEST_LIMIT} tests can be added at once; ${tests.length} were given. ${NOTHING}`);
  tests.forEach(ref => assertRef(ref, '--test'));
  const existing = (await read(sdk, 'sys_atf_test_suite', `name=${suite}`, 'sys_id,name', 2)).filter(row => raw(row.name).toLowerCase() === suite.toLowerCase());
  if (existing.length) throw errUsage(`An ATF suite named ${suite} already exists (${existing.map(row => raw(row.sys_id)).join(', ')}). ${NOTHING}`);
  const resolved = [];
  for (const ref of tests) {
    const test = await resolveOne(sdk, 'sys_atf_test', ref, 'ATF test');
    if (resolved.some(seen => seen.sys_id === test.sys_id)) throw errUsage(`Test ${test.name} (${test.sys_id}) is given more than once. ${NOTHING}`);
    resolved.push({ ...test, order: (resolved.length + 1) * 100 });
  }
  return { suite: { name: suite }, tests: resolved };
}

/** Inserts the suite, then one member row per test, stopping at the first failure; then reads them back. */
export async function executeSuiteCreate(sdk, plan) {
  let failure = null;
  const members = [];
  const insert = async (stage, index, table, data) => {
    try {
      const made = raw((await sdk.create(table, data))?.sys_id);
      if (!made) failure = { stage, index, error: '' };
      return made;
    } catch (error) { failure = { stage, index, error: error.message }; return ''; }
  };
  const suite = await insert('suite', -1, 'sys_atf_test_suite', { name: plan.suite.name, active: 'true' });
  for (const [index, test] of plan.tests.entries()) {
    if (failure) break;
    const member = await insert('test', index, 'sys_atf_test_suite_test', { test_suite: suite, test: test.sys_id, order: String(test.order) });
    if (member) members.push(member);
  }
  const mismatches = [];
  let rows = [];
  if (suite) {
    try {
      const [row] = await read(sdk, 'sys_atf_test_suite', `sys_id=${suite}`, 'sys_id,name,active', 1);
      if (raw(row?.sys_id) !== suite || raw(row?.name) !== plan.suite.name || raw(row?.active) !== 'true') mismatches.push(`suite ${suite} does not read back as active ${plan.suite.name}`);
      rows = await read(sdk, 'sys_atf_test_suite_test', `test_suite=${suite}^ORDERBYorder`, 'sys_id,test,order', SUITE_TEST_LIMIT + 1);
      const got = rows.map(member => `${raw(member.test)}@${raw(member.order)}`).join(', ');
      const want = plan.tests.slice(0, members.length).map(test => `${test.sys_id}@${test.order}`).join(', ');
      if (got !== want) mismatches.push(`the suite's tests read back as [${got}], not [${want}]`);
    } catch (error) { mismatches.push(`the readback failed: ${error.message}`); }
  }
  return {
    suite: { sys_id: suite, name: plan.suite.name },
    tests: { count: members.length, planned: plan.tests.length, members: rows.map(member => ({ sys_id: raw(member.sys_id), test: raw(member.test), order: raw(member.order) })) },
    failure,
    mismatches,
    // An insert that answered without a sys_id may still have made the suite.
    writes_performed: suite ? true : failure?.error === '' ? null : false,
    verified: Boolean(suite) && !failure && !mismatches.length,
  };
}

export function formatSuitePlan(plan) {
  return [`Create preview: suite ${plan.suite.name}`, '', `Tests (${plan.tests.length}):`,
    ...plan.tests.map(test => `  ${String(test.order).padStart(4)}  ${test.name}  ${test.sys_id}`), '', 'Nothing has been written.'].join('\n');
}

export function formatSuiteResult(data) {
  const out = [];
  if (data.suite.sys_id) out.push(data.suite.name, `sys_atf_test_suite ${data.suite.sys_id}`, '', ...data.tests.members.map(member => `  ${member.order.padStart(4)}  ${member.test}  ${member.sys_id}`));
  if (data.failure) out.push('', `Failed at ${data.failure.stage}${data.failure.index >= 0 ? ` ${data.failure.index + 1}` : ''}: ${data.failure.error || 'the insert returned no sys_id'}`);
  if (data.failure && data.suite.sys_id) out.push(`The suite ${data.suite.sys_id} is left with ${data.tests.count} of ${data.tests.planned} test(s); delete it or add the rest.`);
  for (const mismatch of data.mismatches) out.push(`Readback: ${mismatch}`);
  return out.join('\n');
}
