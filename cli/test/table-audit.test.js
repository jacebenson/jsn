// `tables audit` and `columns show` against a fixture whose child table carries dictionary overrides.
// Override rules from ServiceNow's "Define a dictionary override" page: an override reaches the tables that
// extend its own, and its attributes replace the whole list on the base table.
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { tablesCmd } from '../src/commands/_simple.js';
import { columnsCmd } from '../src/commands/columns.js';
import { FormatStyled } from '../src/output.js';
import { findCommand, findHandler } from './support/command-test-helpers.js';
import { makeApp } from './support/app-test-helpers.js';

const id = n => String(n).padStart(32, '0');
const TABLES = [['u_agreement', 1, ''], ['u_supply', 2, id(1)], ['u_supply_local', 3, id(2)], ['u_lease', 4, id(1)]];
const field = (n, name, element, attributes = '', internal_type = 'string') => ({ sys_id: id(n), name, element, internal_type, audit: 'false', attributes });
const collection = (n, name, attributes = '') => ({ ...field(n, name, '', attributes, 'collection'), audit: 'true' });
const override = (n, name, element, attributes, extra = {}) => ({ sys_id: id(n), name, base_table: 'u_agreement', element, attributes_override: 'true', attributes, ...extra });

function fixture({ supply = 'audit_type=whitelist', overrides = [], copies = [], denied } = {}) {
  const calls = [];
  const data = {
    sys_db_object: TABLES.map(([name, n, parent]) => ({ sys_id: id(n), name, label: name, super_class: parent })),
    sys_dictionary: [collection(10, 'u_agreement'), collection(11, 'u_supply', supply), collection(12, 'u_supply_local', supply), collection(13, 'u_lease'),
      field(20, 'u_agreement', 'u_owner', 'no_truncate=true'), field(21, 'u_agreement', 'u_rate', 'no_audit=true'), field(22, 'u_agreement', 'u_notice'),
      field(23, 'u_supply', 'u_terms', 'audit=true'), ...copies],
    sys_dictionary_override: overrides,
    sys_schema_attribute: [{ sys_id: id(40), name: 'no_audit' }], sys_schema_attribute_m2m: [],
    sys_properties: [{ name: 'glide.sys.audit_inserts', value: 'false' }],
  };
  const term = (row, part) => {
    const [, key, operator, value] = /^(\w+?)(=|IN|ISEMPTY)(.*)$/.exec(part);
    return operator === 'IN' ? value.split(',').includes(row[key]) : row[key] === value;
  };
  const list = async (table, params) => {
    const query = params.get('sysparm_query');
    calls.push({ table, query, fields: params.get('sysparm_fields') });
    if (table === denied) throw Object.assign(new Error(`Forbidden: ${table}`), { status: 403 });
    const rows = data[table].filter(row => query.replaceAll('^OR', '|').split('^').every(all => all.split('|').some(part => term(row, part))));
    return params.get('sysparm_display_value') === 'all' ? rows.map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, { value, display_value: value }]))) : structuredClone(rows);
  };
  const app = makeApp({ sdk: { list, listStrict: list, create: () => assert.fail('a read must not write'), update: () => assert.fail('a read must not write') } });
  return { app, calls };
}
async function audit(table, fields, options) {
  const { app, calls } = fixture(options);
  await findHandler(tablesCmd(fn => fn), 'audit')({ table, field: fields }, app);
  const { data } = app.lastOk;
  const styled = fixture(options).app;
  styled.output = { getFormat: () => FormatStyled };
  await findHandler(tablesCmd(fn => fn), 'audit')({ table, field: fields }, styled);
  return { data, calls, text: styled.lastOk.data._formatted, verdicts: Object.fromEntries((data.fields || [data.field]).map(item => [item.name, item])) };
}
async function show(identifier, options) {
  const { app, calls } = fixture(options);
  await findHandler(columnsCmd(fn => fn), 'show')({ identifier }, app);
  return { audit: app.lastOk.data._audit, calls };
}

it('an audit verdict follows the dictionary override that governs the field on that table', async () => {
  const overrides = [override(30, 'u_supply', 'u_owner', 'no_truncate=true,audit=true'), override(31, 'u_supply', 'u_rate', 'audit=true')];
  const { verdicts, data, calls, text } = await audit('u_supply', 'u_owner,u_rate,u_notice,u_terms', { overrides });
  assert.deepEqual(Object.values(verdicts).map(item => [item.name, item.audited]), [['u_owner', true], ['u_rate', true], ['u_notice', false], ['u_terms', true]]);
  assert.equal(verdicts.u_rate.reason, 'u_supply is in whitelist mode and the dictionary override of u_agreement.u_rate on u_supply carries audit=true.');
  assert.deepEqual(verdicts.u_rate.override, { sys_id: id(31), table: 'u_supply', attributes: 'audit=true' });
  assert.equal(verdicts.u_notice.override, undefined);
  assert.deepEqual([data.included_fields.map(item => item.field), data.excluded_fields], [['u_owner', 'u_rate', 'u_terms'], []]);
  assert.deepEqual(calls.filter(call => call.table === 'sys_dictionary_override').map(call => call.query), ['nameINu_supply,u_agreement^attributes_override=true']);
  assert.match(text, /Included +u_owner \(override on u_supply\), u_rate \(override on u_supply\), u_terms \(audit=true\)/);
  // The base row's string and attribute rows disagree here, which matters only where that row decides.
  assert.deepEqual([data.attribute_rows.disagreements.length, verdicts.u_rate.attribute_disagreements], [1, undefined]);
  // columns show gives the same verdict, from the overrides of that one column.
  const shown = await show('u_supply.u_rate', { overrides });
  assert.deepEqual([shown.audit.audited, shown.audit.reason, shown.audit.override], [true, verdicts.u_rate.reason, verdicts.u_rate.override]);
  assert.ok(shown.calls.some(call => call.query === 'nameINu_supply,u_agreement^attributes_override=true^elementINu_rate'));
  // A table that extends u_supply inherits its overrides; the nearest one wins. The parent and the other child keep the base row.
  const local = await audit('u_supply_local', 'u_owner,u_rate', { overrides: [...overrides, override(32, 'u_supply_local', 'u_rate', 'no_audit=true')] });
  assert.deepEqual([local.verdicts.u_owner.audited, local.verdicts.u_owner.override.table], [true, 'u_supply']);
  assert.deepEqual([local.verdicts.u_rate.audited, local.verdicts.u_rate.override.table], [false, 'u_supply_local']);
  assert.match(local.verdicts.u_rate.reason, /does not carry audit=true\. An override's attributes replace the whole list on the base table\.$/);
  for (const table of ['u_agreement', 'u_lease']) {
    const other = await audit(table, 'u_owner,u_rate', { overrides });
    assert.deepEqual([other.verdicts.u_owner.audited, other.verdicts.u_rate.audited, other.verdicts.u_rate.override], [true, false, undefined], table);
    assert.deepEqual(other.data.excluded_fields, [{ field: 'u_rate', table: 'u_agreement' }], table);
    assert.equal(other.verdicts.u_rate.attribute_disagreements.length, 1, table);
    assert.equal(other.calls.some(call => call.table === 'sys_dictionary_override'), table === 'u_lease', 'a table that extends nothing has no overrides to read');
  }
  assert.equal((await audit('u_lease', 'u_rate', { overrides })).verdicts.u_rate.reason, 'u_agreement.u_rate carries the no_audit attribute.');
  // A row the table holds itself for an inherited column, as CMDB classes do, does not stop an inherited override.
  const copied = await audit('u_supply_local', 'u_rate', { overrides, copies: [field(24, 'u_supply_local', 'u_rate')] });
  assert.deepEqual([copied.verdicts.u_rate.audited, copied.verdicts.u_rate.table, copied.verdicts.u_rate.override.table], [true, 'u_supply_local', 'u_supply']);
  // Outside whitelist mode an override can let an excluded field back in, or leave one out.
  const all = await audit('u_supply', 'u_owner,u_rate', { supply: '', overrides: [override(33, 'u_supply', 'u_owner', 'no_audit=true'), override(34, 'u_supply', 'u_rate', 'read_only_clickthrough=true')] });
  assert.deepEqual([all.verdicts.u_owner.audited, all.verdicts.u_rate.audited], [false, true]);
  assert.equal(all.verdicts.u_owner.reason, 'The dictionary override of u_agreement.u_owner on u_supply carries the no_audit attribute.');
  assert.deepEqual(all.data.excluded_fields, [{ field: 'u_owner', table: 'u_agreement', override: 'u_supply' }]);
  // An override saved with no base table changes nothing, and the verdict says why it is left out.
  const loose = await audit('u_supply', 'u_rate', { overrides: [override(35, 'u_supply', 'u_rate', 'audit=true', { base_table: '' })] });
  assert.deepEqual([loose.verdicts.u_rate.audited, loose.verdicts.u_rate.override], [false, undefined]);
  assert.match(loose.verdicts.u_rate.reason, new RegExp(`The dictionary override ${id(35)} on u_supply has no base table, so it is not counted\\.$`));
  // Nor does one with no attributes: the next one up decides, or the column's own list, and the no_audit there still holds.
  const blank = override(36, 'u_supply', 'u_rate', ' ');
  const empty = await audit('u_supply', 'u_rate', { supply: '', overrides: [blank] });
  assert.equal(empty.verdicts.u_rate.reason, `u_agreement.u_rate carries the no_audit attribute. The dictionary override ${id(36)} on u_supply has no attributes, so it is not counted.`);
  assert.deepEqual([empty.verdicts.u_rate.audited, empty.verdicts.u_rate.override, empty.data.excluded_fields], [false, undefined, [{ field: 'u_rate', table: 'u_agreement' }]]);
  const under = await audit('u_supply_local', 'u_rate', { overrides: [overrides[1], override(37, 'u_supply_local', 'u_rate', '')] });
  assert.deepEqual([under.verdicts.u_rate.audited, under.verdicts.u_rate.override.table], [true, 'u_supply']);
  // The switches change the column's row, so they refuse a field an override governs, name the override and write nothing.
  const change = (verb, table, field, options) => findHandler(findCommand(tablesCmd(fn => fn), 'audit'), verb).call(null, { table, field, yes: true }, fixture(options).app);
  for (const [table, verb, attributes, copies] of [['u_supply', 'exclude', 'no_truncate=true', []], ['u_supply_local', 'exclude', 'no_truncate=true', [field(24, 'u_supply_local', 'u_owner')]]]) {
    await assert.rejects(change(verb, table, 'u_owner', { overrides, copies }), error => error.message.includes(`u_owner on ${table} follows the dictionary override ${id(30)} on u_supply`) && /No change was made\.$/.test(error.message)
      && error.hint.endsWith(`jsn records update --table sys_dictionary_override --sys-id ${id(30)} -f attributes=${attributes}`));
  }
  // An empty one on the table that defines the column governs nothing there, so the switch plans the column's own row.
  const own = fixture({ supply: '', overrides: [override(39, 'u_supply', 'u_terms', '')] }).app;
  await findHandler(findCommand(tablesCmd(fn => fn), 'audit'), 'exclude')({ table: 'u_supply', field: 'u_terms' }, own);
  assert.deepEqual([own.lastOk.data.target, own.lastOk.data.set, own.lastOk.data.dry_run], [{ table: 'sys_dictionary', sys_id: id(23), name: 'u_supply', element: 'u_terms' }, { attributes: 'audit=true,no_audit=true' }, true]);
  // The value they hand over is never empty, which would bring the column's own attributes back, and keeps the ones an empty override would drop.
  for (const [verb, name, supply, rows, value] of [
    ['include', 'u_rate', '', [override(38, 'u_supply', 'u_rate', 'no_audit=true')], 'audit=true'],
    ['exclude', 'u_rate', undefined, [override(38, 'u_supply', 'u_rate', 'audit=true')], 'no_audit=true'],
    ['include', 'u_rate', '', [{ ...blank, sys_id: id(38) }], 'audit=true'],
    ['include', 'u_owner', undefined, [override(38, 'u_supply', 'u_owner', '')], 'no_truncate=true,audit=true'],
  ]) {
    await assert.rejects(change(verb, 'u_supply', name, { supply, overrides: rows }), error => /No change was made\.$/.test(error.message)
      && `${error.hint}\n`.includes(`jsn records update --table sys_dictionary_override --sys-id ${id(38)} -f attributes=${value}\n`), `${verb} ${name}`);
  }
  // Filling one that has no base table would change nothing either, nor would filling one whose field is already as asked, so neither is offered.
  await assert.rejects(change('include', 'u_supply', 'u_owner', { supply: '', overrides: [override(38, 'u_supply', 'u_owner', '')] }), error => error.hint === 'To change it for all of them: jsn tables audit include u_agreement u_owner');
  await assert.rejects(change('include', 'u_supply', 'u_rate', { supply: '', overrides: [{ ...blank, base_table: '' }] }), error => error.hint === 'To change it for all of them: jsn tables audit include u_agreement u_rate');
  // One that already has what the switch would give it is no error, and is named as the record that decides.
  const { app } = fixture({ overrides });
  app.output = { getFormat: () => FormatStyled };
  await findHandler(findCommand(tablesCmd(fn => fn), 'audit'), 'include')({ table: 'u_supply_local', field: 'u_owner', yes: true }, app);
  assert.equal(app.lastOk.opts.summary, 'No change: the dictionary override of u_owner on u_supply already carries audit=true.');
  assert.deepEqual([app.lastOk.data.target, app.lastOk.data.written], [{ table: 'sys_dictionary_override', sys_id: id(30), name: 'u_supply', element: 'u_owner' }, []]);
  assert.match(app.lastOk.data._formatted, new RegExp(`Record   sys_dictionary_override ${id(30)} \\(u_supply\\.u_owner\\)`));
  await assert.rejects(change('exclude', 'u_supply', 'u_notice', { overrides }), error => /u_notice is defined on u_agreement; .*except where a dictionary override applies/.test(error.message) && error.hint.endsWith('jsn tables audit exclude u_agreement u_notice'));
  // Overrides that cannot be read leave no verdict.
  await assert.rejects(audit('u_supply', 'u_rate', { overrides, denied: 'sys_dictionary_override' }), /Forbidden: sys_dictionary_override/);
  const unread = await show('u_supply.u_rate', { overrides, denied: 'sys_dictionary_override' });
  assert.deepEqual([unread.audit.audited, unread.audit.error], [undefined, 'Forbidden: sys_dictionary_override']);
});
