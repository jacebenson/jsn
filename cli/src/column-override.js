import { errAPI, errNotFoundHint, errUsage, errUsageHint } from './errors.js';
import { assertMutationScope } from './intended-context.js';
import { isSysId, unwrapSysId } from './resolve-record.js';
import { loadHierarchy } from './table-behavior.js';

// `columns override`: one sys_dictionary_override row, which changes an inherited column on one table (and the tables
// that extend it) and leaves the parent's dictionary entry alone. A row with no base_table saves without error and
// changes nothing, and each value counts only with its own <field>_override flag on.
const TABLE = 'sys_dictionary_override';
// argv key, the override's value field, what people call it, and the longest value the field holds. Read-only is left out: the platform keeps it in two field pairs.
const ASPECTS = [['default', 'default_value', 'default value', 512], ['mandatory', 'mandatory', 'mandatory'], ['referenceQual', 'reference_qual', 'reference qualifier', 255], ['attributes', 'attributes', 'attributes', 1000]];
const COLUMN = /^([a-z0-9_]+)\.([a-z0-9_]+)$/;
const NOTHING = 'Nothing was written.';
const NO_ATTRIBUTES = 'With no attributes, the override leaves the inherited ones in force. Give at least one to replace them.';
const raw = value => String((value && typeof value === 'object' ? value.value : value) ?? '');
const label = field => ASPECTS.find(([, name]) => name === field)?.[2] || field;

// A dictionary entry keeps its qualifier in the field its kind names; an override has only reference_qual.
function dictionaryValue(row, field) {
  const kind = field === 'reference_qual' ? raw(row.use_reference_qualifier) || 'simple' : '';
  if (kind === 'dynamic') return `dynamic filter option ${raw(row.dynamic_ref_qual)}`;
  return raw(row[kind === 'simple' ? 'reference_qual_condition' : field]);
}

const read = (sdk, table, query, fields, limit) => sdk.listStrict(table, new URLSearchParams({
  sysparm_query: query, sysparm_fields: fields, sysparm_limit: String(limit), sysparm_display_value: 'false' }));

async function readOverrides(sdk, tables, element) {
  const rows = await read(sdk, TABLE, `nameIN${tables.join(',')}^element=${element}`,
    ['sys_id', 'name', 'element', 'base_table', 'sys_scope', ...ASPECTS.flatMap(([, field]) => [field, `${field}_override`])].join(','), 100);
  if (rows.some(row => !isSysId(unwrapSysId(row)) || !tables.includes(raw(row.name)) || raw(row.element) !== element)) throw errAPI(200, `Malformed ${TABLE} response for ${element}.`);
  return rows;
}

/** Everything is read and checked here, before any write. */
export async function planColumnOverride(sdk, argv, context) {
  const match = COLUMN.exec(String(argv.column ?? '').trim().toLowerCase());
  if (!match) throw errUsage(`Name the column as <table>.<column>, with the table that should differ, for example incident.priority. ${NOTHING}`);
  const [identifier, table, element] = match;
  const wanted = ASPECTS.filter(([key]) => argv[key] !== undefined).map(([key, field]) => [field, String(argv[key])]);
  if (!wanted.length) throw errUsage(`Say what to override: --default, --mandatory, --reference-qual or --attributes. ${NOTHING}`);
  for (const [key, , name, max] of ASPECTS) if (max && String(argv[key] ?? '').length > max) throw errUsage(`The ${name} is ${String(argv[key]).length} characters; an override holds ${max}. ${NOTHING}`);

  const hierarchy = await loadHierarchy(sdk, table);
  const names = hierarchy.map(node => node.name);
  const rows = await read(sdk, 'sys_dictionary', `nameIN${names.join(',')}^element=${element}`,
    'sys_id,name,element,reference,default_value,mandatory,use_reference_qualifier,reference_qual,reference_qual_condition,dynamic_ref_qual,attributes', names.length + 1);
  if (rows.some(row => !isSysId(unwrapSysId(row)) || !names.includes(raw(row.name)) || raw(row.element).toLowerCase() !== element)) throw errAPI(200, `Malformed sys_dictionary response for ${identifier}. ${NOTHING}`);
  // CMDB classes keep their own copy of an inherited column, so the table furthest up that has it is the base.
  const parent = names.slice(1).findLast(name => rows.some(row => raw(row.name) === name));
  if (!parent) {
    if (rows.length) throw errUsageHint(`${element} is defined on ${table} itself, so there is nothing to override. ${NOTHING}`, `Change the column: jsn columns update ${unwrapSysId(rows[0])}`);
    throw errNotFoundHint('column', identifier, `${table} does not inherit a column ${element}. ${NOTHING} List its columns: jsn columns list --table ${table}`);
  }
  const base = rows.find(row => raw(row.name) === parent);
  if (argv.referenceQual !== undefined && !raw(base.reference)) throw errUsage(`${parent}.${element} is not a reference column, so it takes no --reference-qual. ${NOTHING}`);

  const overrides = await readOverrides(sdk, names, element);
  const own = overrides.filter(row => raw(row.name) === table);
  if (own.length > 1) throw errUsageHint(`${identifier} already has ${own.length} overrides: ${own.map(unwrapSysId).join(', ')}. ${NOTHING}`, `Keep one and delete the rest: jsn records delete --table ${TABLE} --sys-id <sys_id>`);
  const [existing] = own;
  if (context?.verified) {
    // The platform's form offers only tables in the override's own scope.
    const [record] = await read(sdk, 'sys_db_object', `sys_id=${hierarchy[0].sys_id}`, 'sys_id,sys_scope', 1);
    assertMutationScope(context, record?.sys_scope, `Table ${table}`);
    if (existing) assertMutationScope(context, existing.sys_scope, 'Existing override');
  }

  // What the table has now: the nearest table's say, where an override beats that table's own copy of the column.
  const inherited = field => {
    for (const name of names) {
      const override = name !== table && overrides.find(row => raw(row.name) === name && raw(row[`${field}_override`]) === 'true' && !(field === 'attributes' && !raw(row[field]).trim())); // blank attributes leave the inherited ones in force
      if (override) return { value: raw(override[field]), name };
      const entry = rows.find(row => raw(row.name) === name);
      if (entry) return { value: dictionaryValue(entry, field), name };
    }
  };
  const changes = [];
  const payload = {};
  const set = (field, value) => { if (!existing || raw(existing[field]) !== value) payload[field] = value; };
  for (const [field, value] of wanted) {
    const from = existing && raw(existing[`${field}_override`]) === 'true' ? raw(existing[field]) : null;
    const source = inherited(field);
    if (from !== value) changes.push({ field, inherited: source.value, inherited_from: source.name, from, to: value });
    set(field, value);
    set(`${field}_override`, 'true');
  }
  // An existing base table is kept when it is a parent that has the column.
  const baseTable = existing && rows.some(row => raw(row.name) === raw(existing.base_table) && raw(row.name) !== table) ? raw(existing.base_table) : parent;
  set('base_table', baseTable);
  if (!existing) Object.assign(payload, { name: table, element });
  return { column: { table, element, base_table: baseTable }, action: !existing ? 'create' : Object.keys(payload).length ? 'update' : 'none',
    override: existing ? { sys_id: unwrapSysId(existing) } : null, changes, ...(existing && payload.base_table ? { base_table_repaired: true } : {}), ...(wanted.some(([field, value]) => field === 'attributes' && !value.trim()) ? { note: NO_ATTRIBUTES } : {}), payload };
}

export async function writeColumnOverride(sdk, plan) {
  const { table, element } = plan.column;
  let sysId = plan.override?.sys_id;
  if (sysId) await sdk.update(TABLE, sysId, plan.payload);
  else {
    sysId = unwrapSysId(await sdk.create(TABLE, plan.payload));
    if (!isSysId(sysId)) throw errAPI(200, `Creating the override returned no sys_id; run the same command without --yes to see whether ${table}.${element} has one before trying again.`);
  }
  const where = `The override of ${table}.${element} (${TABLE} ${sysId}) was written`;
  const row = (await readOverrides(sdk, [table], element).catch(error => { throw errAPI(200, `${where} but could not be read back: ${error.message}`); })).find(item => unwrapSysId(item) === sysId);
  if (!row) throw errAPI(200, `${where} but did not read back.`);
  const differ = Object.keys(plan.payload).filter(field => raw(row[field]) !== plan.payload[field]);
  if (differ.length) throw errAPI(200, `${where} but reads back different ${differ.join(', ')}.`);
  return { sys_id: sysId };
}

const value = text => text === '' ? '(empty)' : text;

export function formatColumnOverride(data) {
  const { table, element, base_table } = data.column;
  if (data.action === 'none') return `${table}.${element} is already overridden that way (${TABLE} ${data.override.sys_id}). Nothing was written.`;
  const verb = data.dry_run ? `Would ${data.action}` : { create: 'Created', update: 'Updated' }[data.action];
  const lines = [`${verb} the override of ${table}.${element}, a column from ${base_table}${data.override ? ` (${TABLE} ${data.override.sys_id})` : ''}:`];
  for (const c of data.changes) lines.push(`  ${label(c.field)}: ${value(c.from ?? c.inherited)}${c.from === null ? ` (from ${c.inherited_from})` : ''} -> ${value(c.to)}`);
  if (data.base_table_repaired) lines.push(`  base table: ${base_table}; the override named no table that holds the column, so it had no effect`);
  const attributes = data.changes.find(c => c.field === 'attributes');
  if (attributes) lines.push(data.note ?? 'These attributes replace every attribute the column inherits.');
  lines.push(`Tables that extend ${table} get it too; ${base_table} keeps its own.`);
  if (data.rerun) lines.push('', `Run: ${data.rerun}`);
  return lines.join('\n');
}

export function columnOverrideSummary(data) {
  const column = `${data.column.table}.${data.column.element}`;
  if (data.action === 'none') return `${column} is already overridden that way; nothing written`;
  if (data.dry_run) return `Dry run: would ${data.action} the override of ${column}; nothing written`;
  return `${data.action === 'create' ? 'Created' : 'Updated'} the override of ${column}; read back`;
}
