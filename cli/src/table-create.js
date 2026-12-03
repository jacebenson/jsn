// `tables create` with columns: one sys_db_object row, then a sys_dictionary row per column and a
// sys_choice row per choice. Everything the input can get wrong is refused before the first write.
import process from 'node:process';
import { errUsage, errUsageHint } from './errors.js';
import { FormatAuto, FormatStyled } from './output.js';
import { invalidateAfterMutation } from './query-validate.js';

const NAME = /^[a-z][a-z0-9_]{0,79}$/;
const SYS_ID = /^[a-f0-9]{32}$/;
const RESERVED = ['element', 'internal_type', 'column_label'];
const COLUMNS_HINT = 'Example: --data \'{"name":"u_demo","columns":[{"name":"u_owner","type":"reference","label":"Owner","reference":"sys_user"}]}\'';
const raw = value => value && typeof value === 'object' ? value.value ?? '' : value ?? '';
const scalar = value => ['string', 'number', 'boolean'].includes(typeof value);

function checkName(name, what) {
  if (typeof name !== 'string' || !NAME.test(name)) throw errUsage(`${what} "${name ?? ''}" must start with a letter and hold only lowercase letters, digits and underscores, at most 80 characters.`);
  return name;
}

function fromSpec(spec) {
  const [name, type, ...label] = String(spec).split(':');
  if (!type) throw errUsage(`Invalid --column "${spec}": expected name:type[:label].`);
  if (type === 'reference') throw errUsageHint(`--column "${spec}" cannot say which table it references.`, COLUMNS_HINT);
  return { name, type, label: label.join(':') || name, fields: {}, choices: [] };
}

function fromJson(column) {
  if (!column || typeof column !== 'object' || Array.isArray(column)) throw errUsageHint('Each entry in columns must be an object with name and type.', COLUMNS_HINT);
  const { name, type, label = name, choices = [], ...fields } = column;
  if (typeof type !== 'string') throw errUsageHint(`Column ${name ?? ''} needs a type, such as string, integer or reference.`, COLUMNS_HINT);
  const reserved = RESERVED.find(key => key in fields);
  if (reserved) throw errUsage(`Column ${name}: give ${reserved} as ${reserved === 'element' ? 'name' : reserved === 'internal_type' ? 'type' : 'label'}.`);
  const nested = Object.keys(fields).find(key => !scalar(fields[key]));
  if (nested) throw errUsage(`Column ${name}: ${nested} must be a string, number or boolean.`);
  if (!Array.isArray(choices)) throw errUsage(`Column ${name}: choices must be an array of values or {value, label} objects.`);
  return { name, type, label, fields, choices: choices.map(choice => {
    const { value, label: text = value } = scalar(choice) ? { value: choice } : choice || {};
    if (!scalar(value) || String(value) === '' || !scalar(text)) throw errUsage(`Column ${name}: each choice needs a value, and a label if it is an object.`);
    return { value: String(value), label: String(text) };
  }) };
}

// Shape only: no request is made until this returns.
export function planTableCreate(payload, { column = [], extends: parent } = {}) {
  const { columns = [], ...table } = payload;
  if (parent !== undefined) table.super_class = parent;
  checkName(table.name, 'Table name');
  if (table.super_class !== undefined && !SYS_ID.test(table.super_class)) checkName(table.super_class, 'Parent table');
  if (!Array.isArray(columns)) throw errUsageHint('columns must be a JSON array; pass it in --data or --data-file.', COLUMNS_HINT);
  const planned = [...[column].flat().map(fromSpec), ...columns.map(fromJson)];
  const seen = new Set();
  for (const item of planned) {
    checkName(item.name, 'Column name');
    if (!/^[a-z0-9_]+$/.test(item.type)) throw errUsage(`Column ${item.name}: type "${item.type}" is not a type name.`);
    if (typeof item.label !== 'string' || !item.label.trim()) throw errUsage(`Column ${item.name}: label must be text.`);
    if (seen.has(item.name)) throw errUsage(`Column ${item.name} is given twice.`);
    seen.add(item.name);
    if (item.type === 'reference') checkName(item.fields.reference, `Column ${item.name}: reference table`);
    if (new Set(item.choices.map(choice => choice.value)).size !== item.choices.length) throw errUsage(`Column ${item.name}: a choice value is given twice.`);
  }
  return { table, columns: planned };
}

const read = (sdk, table, query, fields, limit) => sdk.listStrict(table, new URLSearchParams({ sysparm_query: query, sysparm_fields: fields, sysparm_limit: String(limit) }));

// What only the instance knows: the table is new, the parent extendable, the types and references real.
export async function checkTableCreate(sdk, plan, context) {
  const { table, columns } = plan;
  const prefix = context?.verified ? (context.scope === 'global' ? 'u_' : `${context.scope}_`) : '';
  if (prefix && !table.name.startsWith(prefix)) throw errUsage(`Table name ${table.name} must start with ${prefix}, the prefix of the selected scope ${context.scope}.`);
  // Global custom columns carry u_ too; a scoped app's own new table needs no column prefix.
  const bare = prefix === 'u_' && columns.find(item => !item.name.startsWith('u_'));
  if (bare) throw errUsage(`Column ${bare.name} must start with u_, as columns of a global table do.`);
  const parent = table.super_class;
  const references = columns.filter(item => item.type === 'reference').map(item => item.fields.reference);
  const names = [...new Set([table.name, ...(parent && !SYS_ID.test(parent) ? [parent] : []), ...references])];
  const rows = await read(sdk, 'sys_db_object', `nameIN${names}${parent && SYS_ID.test(parent) ? `^ORsys_id=${parent}` : ''}`, 'sys_id,name,is_extendable', names.length + 1);
  const named = name => rows.find(row => raw(row.name) === name);
  if (named(table.name)) throw errUsageHint(`Table ${table.name} already exists (${raw(named(table.name).sys_id)}). No change was made.`, `Add columns to it with: jsn columns create -f name=${table.name} -f element=<column> -f internal_type=<type>`);
  if (parent) {
    const row = rows.find(candidate => raw(candidate.sys_id) === parent) || named(parent);
    if (!row) throw errUsage(`Parent table ${parent} was not found. No change was made.`);
    if (raw(row.is_extendable) !== 'true') throw errUsage(`${raw(row.name)} is not extendable. No change was made.`);
    table.super_class = raw(row.sys_id);
  }
  for (const item of columns) {
    if (item.type === 'reference' && item.fields.reference !== table.name && !named(item.fields.reference)) throw errUsage(`Column ${item.name} references ${item.fields.reference}, which was not found. No change was made.`);
  }
  const types = [...new Set(columns.map(item => item.type))];
  if (!types.length) return;
  const known = new Set((await read(sdk, 'sys_glide_object', `nameIN${types}`, 'name', types.length + 1)).map(row => raw(row.name)));
  const unknown = types.filter(type => !known.has(type));
  if (unknown.length) throw errUsageHint(`Unknown column type ${unknown.join(', ')}. No change was made.`, 'List the types with: jsn records list --table sys_glide_object --query "nameSTARTSWITH<part>"');
}

// The rows each column writes, in order: its dictionary entry, then its choices.
export function columnRecords(tableName, item) {
  return [
    { table: 'sys_dictionary', data: { name: tableName, element: item.name, internal_type: item.type, column_label: item.label, ...(item.choices.length ? { choice: '1' } : {}), ...item.fields } },
    ...item.choices.map((choice, index) => ({ table: 'sys_choice', data: { name: tableName, element: item.name, value: choice.value, label: choice.label, language: 'en', sequence: String((index + 1) * 10) } })),
  ];
}

// Stops at the first failed insert; every record made is then read back and compared with what was sent.
export async function writeTableCreate(sdk, plan, context) {
  const records = [{ table: 'sys_db_object', data: plan.table }, ...plan.columns.flatMap(item => columnRecords(plan.table.name, item))];
  const written = [];
  let error;
  for (const record of records) {
    try {
      const sysId = raw((await sdk.create(record.table, record.data))?.sys_id);
      if (!sysId) throw new Error(`The ${record.table} insert returned no sys_id.`);
      written.push({ table: record.table, sys_id: sysId, data: record.data });
    } catch (failure) {
      error = `${record.table} ${record.data.element || record.data.name}${record.table === 'sys_choice' ? `=${record.data.value}` : ''}: ${failure.message || failure}`;
      break;
    }
  }
  const mismatches = [];
  for (const record of written) {
    const expected = { ...record.data, ...(record.table === 'sys_db_object' && context?.verified ? { sys_scope: context.application_id } : {}) };
    let stored;
    try { stored = await sdk.get(record.table, record.sys_id); } catch (failure) { stored = null; record.read_error = failure.message || String(failure); }
    if (!stored) { mismatches.push({ table: record.table, sys_id: record.sys_id, field: null, sent: null, stored: null }); continue; }
    for (const [field, sent] of Object.entries(expected)) {
      if (String(raw(stored[field])) !== String(sent)) mismatches.push({ table: record.table, sys_id: record.sys_id, field, sent: String(sent), stored: String(raw(stored[field])) });
    }
  }
  return { written: written.map(({ table, sys_id, data }) => ({ table, sys_id, ...(data.element ? { element: data.element } : { name: data.name }), ...(table === 'sys_choice' ? { value: data.value } : {}) })),
    mismatches, verified: !error && !mismatches.length && written.length === records.length, ...(error ? { error } : {}) };
}

const describeColumn = item => ({ element: item.name, internal_type: item.type, column_label: item.label, ...item.fields, ...(item.choices.length ? { choices: item.choices } : {}) });
const formatColumns = columns => columns.map(item => `  ${item.name.padEnd(24)} ${item.type.padEnd(16)} ${item.label}${item.choices.length ? ` (${item.choices.length} choice(s))` : ''}${item.fields.reference ? ` -> ${item.fields.reference}` : ''}`);

// Hooks for the generic `tables create`: the same -f/--data payload, plus columns and a parent.
export const tableCreateHooks = {
  createOptions: y => y
    .option('column', { type: 'string', array: true, describe: 'Column as name:type[:label]; repeatable. References and choices go in a columns array in --data' })
    .option('extends', { type: 'string', describe: 'Parent table name, written as super_class' })
    .option('dry-run', { type: 'boolean', default: false, describe: 'Check everything against the instance and write nothing' }),
  createHelp: [
    'Columns: repeat --column name:type[:label]; the label defaults to the name. For a reference, choices or other dictionary fields (max_length, mandatory, default_value), put a columns array in --data or --data-file:',
    '  {"name":"u_demo","label":"Demo","columns":[{"name":"u_status","type":"choice","label":"Status","choices":["new",{"value":"done","label":"Done"}]},{"name":"u_owner","type":"reference","label":"Owner","reference":"sys_user"}]}',
    'The table is created in the selected scope (--expect-scope, --expect-update-set); its name must start with u_ in global or with the scope prefix in a scoped app.',
    'Before the first write jsn checks names and types, that the table is new, the parent extendable and each referenced table there. Inserts stop at the first failure; every record made is read back and listed, and a failure or a difference exits 1.',
    '--dry-run makes the same checks, except the scope prefix, and writes nothing, so it also runs on a read-only profile.',
    'Example: jsn tables create -f name=u_demo -f label=Demo --extends task --column u_size:integer:Size --dry-run',
  ].join('\n'),
  async create(argv, app, payload) {
    const plan = planTableCreate(payload, argv);
    await checkTableCreate(app.sdk, plan, app.mutationContext);
    const human = [FormatAuto, FormatStyled].includes(app.output.getFormat());
    const choices = plan.columns.reduce((sum, item) => sum + item.choices.length, 0);
    const parent = payload.super_class ?? argv.extends;
    const heading = `${plan.table.name}${parent ? ` extends ${parent}` : ''}${app.mutationContext?.scope ? ` in ${app.mutationContext.scope}` : ''}`;
    const data = { dry_run: argv.dryRun === true, table: plan.table, columns: plan.columns.map(describeColumn) };
    const send = (out, summary, lines, breadcrumbs = []) => app.ok(human ? { ...out, _formatted: [summary, ...lines].join('\n') } : out, { summary, breadcrumbs });
    if (argv.dryRun === true) return send(data, `Dry run: would create table ${plan.table.name} with ${plan.columns.length} column(s) and ${choices} choice(s); nothing written`, [`Table ${heading}`, ...formatColumns(plan.columns)]);
    const result = await writeTableCreate(app.sdk, plan, app.mutationContext);
    invalidateAfterMutation(app, 'sys_db_object');
    const tableSysId = result.written[0]?.sys_id ?? null;
    const out = { ...plan.table, sys_id: tableSysId, ...data, table: { ...plan.table, sys_id: tableSysId }, ...result };
    const problems = [...(result.error ? [`failed: ${result.error}`] : []), ...(result.mismatches.length ? [`${result.mismatches.length} field(s) read back differently`] : [])];
    send(out, result.verified
      ? `Created table ${plan.table.name} with ${plan.columns.length} column(s) and ${choices} choice(s); every record read back`
      : `Create incomplete or unverified: ${result.written.length} record(s) made; ${problems.join('; ')}`,
    [`Table ${heading}`, ...formatColumns(plan.columns), ...(result.verified ? [] : ['Records made:', ...result.written.map(record => `  ${record.table} ${record.sys_id} ${record.element ?? record.name}${record.value ? `=${record.value}` : ''}`),
      ...result.mismatches.map(m => `  ${m.table} ${m.sys_id}: ${m.field ? `${m.field} sent ${JSON.stringify(m.sent)}, stored ${JSON.stringify(m.stored)}` : 'could not be read back'}`)])],
    result.written.length ? [
      { action: 'show', cmd: `jsn tables show ${plan.table.name}`, description: 'View the new table' },
      { action: 'columns', cmd: `jsn columns list --table ${plan.table.name} --direct-only`, description: 'List the columns made on it' },
    ] : []);
    if (!result.verified) process.exitCode = 1;
  },
};
