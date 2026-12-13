// Import sets have no name, but `import show` said "by name or sys_id", so agents passed the import's
// name (a transform map or data source) and got "import set not found". That name now resolves to the
// newest import set it loaded; a name that matches nothing says what to pass instead.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { importCmd } from '../src/commands/import.js';
import { findCommand } from './support/command-test-helpers.js';
import { makeApp } from './support/app-test-helpers.js';

const SET = 'e'.repeat(32), MAP = 'c'.repeat(32), DS = 'd'.repeat(32);
const ref = (value, display) => ({ value, display_value: display ?? value });
const set = () => ({ sys_id: ref(SET), number: ref('ISET0010204'), table_name: ref('u_snb_dept_import'), state: ref('processed') });
const map = (sys_id = MAP) => ({ sys_id: ref(sys_id), name: ref('Snb Weekly departments'), source_table: ref('u_snb_dept_import') });
const source = { sys_id: ref(DS), name: ref('Nightly users') };
const show = findCommand(importCmd(fn => fn), 'show');

// Each table answers by exact query; anything else gets no rows. Every read is recorded.
async function run(identifier, answers, reads = [], argv = {}) {
  const answer = (table, params) => {
    const query = params.get('sysparm_query');
    reads.push(`${table}?${query}`);
    return answers[`${table}?${query}`] ?? [];
  };
  const app = makeApp({ sdk: { listStrict: async (table, params) => answer(table, params), list: async (table, params) => answer(table, params), aggregateCount: async () => 3 } });
  await show.handler({ identifier, app, ...argv }, app);
  return { reads, out: app.lastOk };
}
const NEWEST = '^ORDERBYDESCsys_created_on^ORDERBYDESCnumber';

test('import show help says what it takes', () => {
  assert.equal(show.command, 'show <identifier>');
  assert.equal(show.describe, 'Show an import set by number or sys_id, the newest one from a data source of that name, or the newest one in the staging table of a transform map of that name');
});

test('a transform map name shows the newest import set in its staging table', async () => {
  const { reads, out } = await run('snb weekly DEPARTMENTS', {
    'sys_transform_map?name=snb weekly DEPARTMENTS': [map()],
    [`sys_import_set?table_name=u_snb_dept_import${NEWEST}`]: [{ sys_id: ref(SET), number: ref('ISET0010204'), table_name: ref('u_snb_dept_import') }],
    [`sys_import_set?sys_id=${SET}`]: [set()],
  });
  assert.equal(out.data.number.value, 'ISET0010204');
  assert.deepEqual(out.data._resolved_from, { transform_map: { sys_id: MAP, name: 'Snb Weekly departments', source_table: 'u_snb_dept_import' } });
  assert.equal(out.opts.details[0], '  Newest import set in staging table u_snb_dept_import (transform map Snb Weekly departments)');
  assert.deepEqual(reads.slice(0, 4), ['sys_import_set?number=snb weekly DEPARTMENTS', 'sys_data_source?name=snb weekly DEPARTMENTS',
    'sys_transform_map?name=snb weekly DEPARTMENTS', `sys_import_set?table_name=u_snb_dept_import${NEWEST}`]);
});

test('a data source name shows the newest import set it loaded', async () => {
  const { reads, out } = await run('Nightly users', {
    'sys_data_source?name=Nightly users': [source],
    [`sys_import_set?data_source=${DS}${NEWEST}`]: [{ sys_id: ref(SET), number: ref('ISET0010204'), data_source: ref(DS, 'Nightly users') }],
    [`sys_import_set?sys_id=${SET}`]: [set()],
  });
  assert.equal(out.data.number.value, 'ISET0010204');
  assert.deepEqual(out.data._resolved_from, { data_source: { sys_id: DS, name: 'Nightly users' } });
  assert.equal(out.opts.details[0], '  Newest import set from data source Nightly users');
  assert.ok(!reads.some(read => read.startsWith('sys_transform_map')));
});

test('an import set number is shown as given, with no name lookups', async () => {
  const { reads, out } = await run('ISET0010204', { 'sys_import_set?number=ISET0010204': [set()] });
  assert.equal(out.data.number.value, 'ISET0010204');
  assert.equal(out.data._resolved_from, undefined);
  assert.ok(!reads.some(read => /sys_data_source|sys_transform_map/.test(read)));
});

test('a name that matches nothing is not found, and the hint says import sets have no name', async () => {
  await assert.rejects(run('Weekly depts', {}), error => {
    assert.equal(error.code, 'not_found');
    assert.match(error.hint, /Import sets have no name/);
    assert.match(error.hint, /jsn import runs <data source>, jsn import maps <staging table>/);
    return true;
  });
});

test('two transform maps of that name are refused, naming both', async () => {
  await assert.rejects(run('Snb Weekly departments', { 'sys_transform_map?name=Snb Weekly departments': [map(), map('b'.repeat(32))] }),
    { code: 'usage_error', message: `2 transform maps are named Snb Weekly departments (${MAP}, ${'b'.repeat(32)}); pass an import set number or sys_id (jsn import runs; jsn import maps).` });
});

test('a transform map that has loaded nothing says so and points at its maps', async () => {
  await assert.rejects(run('Snb Weekly departments', { 'sys_transform_map?name=Snb Weekly departments': [map()] }), error => {
    assert.equal(error.code, 'not_found');
    assert.equal(error.message, 'Import set not found: none yet for transform map Snb Weekly departments');
    assert.match(error.hint, /jsn import maps u_snb_dept_import/);
    return true;
  });
});

test('a newest set that reads back from another staging table is refused, never shown', async () => {
  await assert.rejects(run('Snb Weekly departments', {
    'sys_transform_map?name=Snb Weekly departments': [map()],
    [`sys_import_set?table_name=u_snb_dept_import${NEWEST}`]: [{ sys_id: ref(SET), number: ref('ISET0010204'), table_name: ref('u_other') }],
  }), /read back as a different record/);
});

test('--identifier-field and a ^ in the name skip the name lookups', async () => {
  const reads = [];
  await run('u_snb_dept_import', { 'sys_import_set?table_name=u_snb_dept_import': [set()] }, reads, { identifierField: 'table_name' });
  assert.ok(!reads.some(read => /sys_data_source|sys_transform_map/.test(read)), reads.join('\n'));
  const refused = [];
  await assert.rejects(run('Weekly^ORDERBYname', {}, refused), { code: 'usage_error' });
  assert.deepEqual(refused, []);
});
