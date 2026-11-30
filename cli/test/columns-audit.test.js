// `columns show` used to print the dictionary row's own audit flag alone, which
// reads false on fields the platform does audit (#807).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { columnsCmd } from '../src/commands/columns.js';
import { tablesCmd } from '../src/commands/_simple.js';
import { readTableAudit, formatTableAudit } from '../src/table-audit.js';
import { fieldBehaviorHelp } from '../src/field-behavior.js';
import { OutputWriter } from '../src/output.js';

const TASK = 'a'.repeat(32), INCIDENT = 'b'.repeat(32), NOTES = 'c'.repeat(32), PRIORITY = 'd'.repeat(32), COLLECTION = 'e'.repeat(32), NO_AUDIT = '7'.repeat(32);
const entry = (sys_id, name, element, extra = {}) => ({ sys_id, name, element, internal_type: element ? 'string' : 'collection', audit: 'false', attributes: '', choice: '0', ...extra });
const DICTIONARY = [entry(COLLECTION, 'incident', '', { audit: 'true' }), entry('f'.repeat(32), 'task', ''),
  entry(NOTES, 'task', 'work_notes', { attributes: 'no_audit=true' }), entry(PRIORITY, 'task', 'priority')];
const TABLES = {
  sys_db_object: query => ({ 'name=incident': [{ sys_id: INCIDENT, name: 'incident', super_class: { value: TASK } }],
    'name=task': [{ sys_id: TASK, name: 'task', super_class: '' }], [`sys_id=${TASK}`]: [{ sys_id: TASK, name: 'task', super_class: '' }] })[query],
  sys_dictionary: query => DICTIONARY.filter(row => query === `sys_id=${row.sys_id}` || (query.startsWith('nameIN') && query.split('^')[0].slice(6).split(',').includes(row.name)
    && (!query.includes('^element=') || query.endsWith(`^element=${row.element}`)))),
  sys_schema_attribute: () => [{ sys_id: NO_AUDIT, name: 'no_audit' }],
  sys_schema_attribute_m2m: () => [{ sys_id: '9'.repeat(32), schema: NOTES, attribute: NO_AUDIT, value: 'true' }],
  sys_properties: () => [{ name: 'glide.sys.audit_inserts', value: 'false' }],
};

function fixture(over = {}) {
  const calls = [];
  const read = async (table, params) => {
    const query = params.get('sysparm_query');
    calls.push({ table, query });
    const source = { ...TABLES, ...over }[table];
    if (source instanceof Error) throw source;
    return structuredClone(source?.(query) || []);
  };
  return { calls, sdk: { list: read, listStrict: read } };
}

function handler(command, match) {
  const found = [];
  const y = new Proxy({}, { get: (_, key) => key === 'command' ? definition => { found.push(definition); return y; } : () => y });
  command(fn => fn).builder(y);
  return found.find(item => item.command === match);
}

async function run(command, match, argv, over, format = 'json') {
  const { calls, sdk } = fixture(over);
  const out = {};
  await handler(command, match).handler(argv, { sdk, requireInstance() {}, output: { getFormat: () => format },
    getEffectiveInstance: () => 'https://example.service-now.com', ok: (data, meta) => Object.assign(out, { data, meta }) });
  return { calls, ...out };
}
const show = (identifier, over) => run(columnsCmd, 'show <identifier>', { identifier }, over);
const audit = (argv, over) => run(tablesCmd, 'audit <table>', { table: 'incident', ...argv }, over);
const styled = data => { let out = ''; new OutputWriter({ format: 'styled', writer: { write: text => { out += text; } } }).ok(data, {}); return out; };

describe('columns show audit verdict', () => {
  it('gives the verdict for the named table beside the raw flag', async () => {
    const { data, calls } = await show('incident.priority');
    assert.equal(data.audit, 'false');
    assert.deepEqual(data._audit, { table: 'incident', field: 'priority', audited: true, reason: 'incident is audited and nothing excludes priority.' });
    assert.equal(calls.filter(call => call.table === 'sys_db_object').length, 2, 'the hierarchy read for resolution is reused');
    assert.match(styled(data), /─ Audit ─\n {2}incident\.priority: audited\. incident is audited and nothing excludes priority\.\n/);
  });

  it('names the parent attribute that excludes an inherited field', async () => {
    const { data } = await show('incident.work_notes');
    assert.equal(data._audit.audited, false);
    assert.equal(data._audit.reason, 'task.work_notes carries the no_audit attribute.');
    assert.match(styled(data), /incident\.work_notes: not audited\. task\.work_notes carries/);
  });

  it('keeps an attribute disagreement with the verdict', async () => {
    const { data } = await show('incident.priority', { sys_schema_attribute_m2m: () => [{ sys_id: '9'.repeat(32), schema: PRIORITY, attribute: NO_AUDIT, value: 'true' }] });
    assert.equal(data._audit.audited, true);
    assert.deepEqual(data._audit.attribute_disagreements.map(item => [item.field, item.attribute_row]), [['priority', 'true']]);
    assert.match(styled(data), /Disagreement: task\.priority no_audit: attributes string absent, sys_schema_attribute_m2m true\n/);
  });

  it('judges a row named by sys_id on its own table, and skips a collection row', async () => {
    const { data } = await show(PRIORITY);
    assert.deepEqual([data._audit.table, data._audit.audited, data._audit.reason], ['task', false, 'Table auditing is off for task.']);
    const choice = await show(PRIORITY, { sys_dictionary: query => TABLES.sys_dictionary(query).map(row => ({ ...row, choice: '1' })) });
    assert.equal(choice.data._audit.table, 'task');
    assert.equal(choice.calls.filter(call => call.table === 'sys_db_object').length, 1, 'the hierarchy read for choices is reused');
    const collection = await show(COLLECTION);
    assert.equal('_audit' in collection.data, false);
    assert.equal(collection.calls.some(call => call.table === 'sys_properties'), false);
  });

  it('reports an unreadable or malformed audit read as unavailable, never as not audited, and still shows the column', async () => {
    for (const over of [{ sys_properties: () => [] }, { sys_properties: Object.assign(new Error('Forbidden'), { status: 403 }) }, { sys_schema_attribute_m2m: () => ['x'] }]) {
      const { data } = await show('incident.priority', over);
      assert.equal(data.element, 'priority');
      assert.equal('audited' in data._audit, false);
      assert.ok(data._audit.error);
      assert.match(styled(data), /─ Audit ─\n {2}Unavailable: /);
    }
  });
});

describe('tables audit --field with several fields', () => {
  it('gives each a verdict from one set of reads', async () => {
    const one = await audit({ field: 'priority' });
    assert.equal(one.data.field.name, 'priority');
    assert.equal('fields' in one.data, false);
    for (const field of ['priority, work_notes,priority', ['priority', 'work_notes']]) {
      const { data, calls, meta } = await audit({ field });
      assert.equal('field' in data, false);
      assert.deepEqual(data.fields.map(item => [item.name, item.table, item.audited]), [['priority', 'task', true], ['work_notes', 'task', false]]);
      assert.equal(calls.length, one.calls.length);
      assert.equal(meta.summary, 'Fields on incident: 1 audited, 1 not audited');
      assert.match(formatTableAudit(data), /Field priority: audited\n {2}incident is audited[^\n]*\n\nField work_notes: not audited\n/);
    }
  });

  it('refuses a bad list before any request, and names every unknown field', async () => {
    for (const field of ['priority,', 'priority,a^b', ['priority', ''], '', ',']) {
      const { calls, sdk } = fixture();
      await assert.rejects(handler(tablesCmd, 'audit <table>').handler({ table: 'incident', field }, { sdk, requireInstance() {}, output: { getFormat: () => 'json' }, ok() {} }), { code: 'usage_error' });
      assert.deepEqual(calls, [], JSON.stringify(field));
    }
    await assert.rejects(audit({ field: 'nope,priority,gone' }), /Fields nope, gone were not found on incident or its parents/);
    await assert.rejects(audit({ field: 'nope' }), /Field nope was not found on incident or its parents/);
  });

  it('keeps the single-field read for callers that pass one name', async () => {
    await assert.rejects(readTableAudit(fixture().sdk, 'incident', { field: 'a,b' }), /--field must be a column name/);
  });
});

describe('audit guidance', () => {
  it('points columns help and the missing-field phrases at tables audit', () => {
    assert.match(fieldBehaviorHelp, /jsn tables audit incident --field caller_id,priority --json/);
    const phrases = handler(tablesCmd, 'audit <table>').discoveryTasks.flatMap(task => task.phrases);
    for (const phrase of ['field not in sys_audit', 'audit history missing field', 'why is a field not in the audit history']) assert.ok(phrases.includes(phrase), phrase);
  });
});
