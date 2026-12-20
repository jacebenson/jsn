// `tables create` with columns: one sys_db_object row, then a sys_dictionary row per column and a
// sys_choice row per choice. Everything the input can get wrong is refused before the first write.
// --role does what the New Table form's Create access controls does: user_role plus create_access_controls,
// and the platform's business rule then writes the table's create, read, write and delete ACLs for that role.
// Access is always chosen: without --role, --no-acls or create_access_controls nothing is written.
import process from 'node:process';
import { errUsage, errUsageHint } from './errors.js';
import { FormatAuto, FormatStyled } from './output.js';
import { invalidateAfterMutation } from './query-validate.js';

const NAME = /^[a-z][a-z0-9_]{0,79}$/;
const SYS_ID = /^[a-f0-9]{32}$/;
const ROLE = /^[A-Za-z][A-Za-z0-9_.]{0,99}$/;
const OPERATIONS = ['create', 'read', 'write', 'delete'];
const ACCESS_HINT = 'Add --role <name>, and the platform makes create, read, write and delete ACLs for that role, or --no-acls to make the table without any.';
const RESERVED = ['element', 'internal_type', 'column_label'];
// sys_glide_object lists these aliases, but the platform stores sys_dictionary.internal_type
// under the canonical name, so sending the alias reads back as a mismatch.
const TYPE_ALIASES = { date: 'glide_date', datetime: 'glide_date_time' };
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
export function planTableCreate(payload, { column = [], extends: parent, role, acls } = {}) {
  const { columns = [], ...table } = payload;
  if (parent !== undefined) table.super_class = parent;
  checkName(table.name, 'Table name');
  if (role !== undefined) {
    if (typeof role !== 'string' || !(ROLE.test(role) || SYS_ID.test(role))) throw errUsage(`Role name "${role ?? ''}" must start with a letter and hold only letters, digits, underscores and dots, at most 100 characters.`);
    if ('user_role' in table || 'create_access_controls' in table) throw errUsage('Give --role or user_role and create_access_controls in -f/--data, not both. No change was made.');
    if (acls === false) throw errUsage('Give --role or --no-acls, not both. No change was made.');
    table.create_access_controls = 'true';
  } else if (acls === false) {
    if ('user_role' in table || 'create_access_controls' in table) throw errUsage('Give --no-acls or user_role and create_access_controls in -f/--data, not both. No change was made.');
  } else if (!('create_access_controls' in table)) {
    throw errUsageHint(`No access chosen for ${table.name}: a table with no ACLs of its own can be used only by admin${table.super_class === undefined ? '' : `, beyond what the ACLs on ${table.super_class} allow`}. No change was made.`, ACCESS_HINT);
  }
  if (table.super_class !== undefined && !SYS_ID.test(table.super_class)) checkName(table.super_class, 'Parent table');
  if (!Array.isArray(columns)) throw errUsageHint('columns must be a JSON array; pass it in --data or --data-file.', COLUMNS_HINT);
  const planned = [...[column].flat().map(fromSpec), ...columns.map(fromJson)];
  const seen = new Set();
  for (const item of planned) {
    checkName(item.name, 'Column name');
    if (!/^[a-z0-9_]+$/.test(item.type)) throw errUsage(`Column ${item.name}: type "${item.type}" is not a type name.`);
    item.type = TYPE_ALIASES[item.type] || item.type;
    if (typeof item.label !== 'string' || !item.label.trim()) throw errUsage(`Column ${item.name}: label must be text.`);
    if (seen.has(item.name)) throw errUsage(`Column ${item.name} is given twice.`);
    seen.add(item.name);
    if (item.type === 'reference') checkName(item.fields.reference, `Column ${item.name}: reference table`);
    if (new Set(item.choices.map(choice => choice.value)).size !== item.choices.length) throw errUsage(`Column ${item.name}: a choice value is given twice.`);
  }
  return { table, columns: planned, ...(role !== undefined ? { role: { name: role } } : {}) };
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
  if (plan.role) {
    const { name } = plan.role;
    const found = await read(sdk, 'sys_user_role', `${SYS_ID.test(name) ? 'sys_id' : 'name'}=${name}`, 'sys_id,name', 2);
    if (found.length > 1) throw errUsage(`More than one role is named ${name}. Give its sys_id. No change was made.`);
    if (found.length) plan.role = { name: raw(found[0].name), sys_id: raw(found[0].sys_id), created: false };
    else if (SYS_ID.test(name)) throw errUsage(`Role ${name} was not found. No change was made.`);
    else if (prefix && prefix !== 'u_' && !name.startsWith(`${context.scope}.`)) throw errUsage(`New role ${name} must start with ${context.scope}., the prefix of the selected scope ${context.scope}. No change was made.`);
    else plan.role = { name, created: true };
    if (plan.role.sys_id) table.user_role = plan.role.sys_id;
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

// The table's own record ACLs (name is the bare table name), each with the roles it requires, as raw sys_ids.
// The CRUD operations' sys_ids are their names, so operation reads back as create, read, write or delete.
async function readAccess(sdk, tableName) {
  const acls = await read(sdk, 'sys_security_acl', `name=${tableName}^type=record`, 'sys_id,operation,active', 50);
  const ids = acls.map(acl => raw(acl.sys_id));
  const links = ids.length ? await read(sdk, 'sys_security_acl_role', `sys_security_aclIN${ids}`, 'sys_security_acl,sys_user_role', 500) : [];
  return acls.map(acl => ({ sys_id: raw(acl.sys_id), operation: raw(acl.operation), active: raw(acl.active),
    roles: links.filter(link => raw(link.sys_security_acl) === raw(acl.sys_id)).map(link => raw(link.sys_user_role)) }));
}

// Stops at the first failed insert; every record made is then read back and compared with what was sent,
// and the table's ACLs are read back: with --role, each CRUD operation must have an active ACL requiring it.
export async function writeTableCreate(sdk, plan, context) {
  const records = [...(plan.role?.created ? [{ table: 'sys_user_role', data: { name: plan.role.name } }] : []),
    { table: 'sys_db_object', data: plan.table }, ...plan.columns.flatMap(item => columnRecords(plan.table.name, item))];
  const written = [];
  let error;
  for (const record of records) {
    try {
      const sysId = raw((await sdk.create(record.table, record.data))?.sys_id);
      if (!sysId) throw new Error(`The ${record.table} insert returned no sys_id.`);
      written.push({ table: record.table, sys_id: sysId, data: record.data });
      // A new role is made first; its sys_id goes into the table row (plan.table) before that is inserted.
      if (record.table === 'sys_user_role') plan.table.user_role = plan.role.sys_id = sysId;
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
      // A label that is the table's name in lower case is kept capitalised on the table row; sys_documentation, the label people see, has it as sent.
      const compared = value => record.table === 'sys_db_object' && field === 'label' ? String(value).toLowerCase() : String(value);
      if (compared(raw(stored[field])) !== compared(sent)) mismatches.push({ table: record.table, sys_id: record.sys_id, field, sent: String(sent), stored: String(raw(stored[field])) });
    }
  }
  let access = [];
  let accessError;
  if (written.some(record => record.table === 'sys_db_object')) {
    try { access = await readAccess(sdk, plan.table.name); } catch (failure) { accessError = failure.message || String(failure); }
  }
  const missing = plan.role && !error ? OPERATIONS.filter(operation => !access.some(acl => acl.operation === operation && acl.active === 'true' && acl.roles.includes(plan.role.sys_id))) : [];
  return { written: written.map(({ table, sys_id, data }) => ({ table, sys_id, ...(data.element ? { element: data.element } : { name: data.name }), ...(table === 'sys_choice' ? { value: data.value } : {}) })),
    mismatches, ...(plan.role ? { role: plan.role } : {}), access_controls: access, ...(missing.length ? { missing_acls: missing } : {}), ...(accessError ? { access_error: accessError } : {}),
    verified: !error && !mismatches.length && written.length === records.length && !missing.length, ...(error ? { error } : {}) };
}

const describeColumn = item => ({ element: item.name, internal_type: item.type, column_label: item.label, ...item.fields, ...(item.choices.length ? { choices: item.choices } : {}) });
const formatColumns = columns => columns.map(item => `  ${item.name.padEnd(24)} ${item.type.padEnd(16)} ${item.label}${item.choices.length ? ` (${item.choices.length} choice(s))` : ''}${item.fields.reference ? ` -> ${item.fields.reference}` : ''}`);

// Hooks for the generic `tables create`: the same -f/--data payload, plus columns and a parent.
export const tableCreateHooks = {
  // `columns` is this family's own payload key: planTableCreate expands it into
  // sys_dictionary rows and never inserts it on sys_db_object.
  payloadFields: ['columns'],
  createOptions: y => y
    .option('column', { type: 'string', array: true, describe: 'Column as name:type[:label]; repeatable. References and choices go in a columns array in --data' })
    .option('extends', { type: 'string', describe: 'Parent table name, written as super_class' })
    .option('role', { type: 'string', describe: 'Role (name or sys_id) users need to use the table; a new name makes the role. The platform writes create, read, write and delete ACLs for it' })
    .option('acls', { type: 'boolean', describe: '--no-acls makes the table with no ACLs of its own, so only admin can use it; needed when --role is not given' })
    .option('dry-run', { type: 'boolean', default: false, describe: 'Check everything against the instance and write nothing' }),
  createHelp: [
    'Columns: repeat --column name:type[:label]; the label defaults to the name. For a reference, choices or other dictionary fields (max_length, mandatory, default_value), put a columns array in --data or --data-file:',
    '  {"name":"u_demo","label":"Demo","columns":[{"name":"u_status","type":"choice","label":"Status","choices":["new",{"value":"done","label":"Done"}]},{"name":"u_owner","type":"reference","label":"Owner","reference":"sys_user"}]}',
    'The table is created in the selected scope (--expect-scope, --expect-update-set); its name must start with u_ in global or with the scope prefix in a scoped app.',
    'Access: choose --role <name> or --no-acls; with neither, nothing is written. --no-acls makes a table with no ACLs of its own, so only admin can use it, beyond what any ACLs on its parent allow. --role does what the New Table form\'s Create access controls does: it sets user_role and create_access_controls, making the role first when no role has that name (in a scoped app a new role starts with the scope, as x_app.user), and the platform writes create, read, write and delete ACLs requiring it. jsn reads those ACLs back. Then grant the role with jsn grouproles add. create_access_controls in -f or --data counts as the choice too.',
    'Before the first write jsn checks names and types, that the table is new, the parent extendable and each referenced table there. Inserts stop at the first failure; every record made is read back and listed, and a failure or a difference exits 1.',
    '--dry-run makes the same checks, except the scope prefix, and writes nothing, so it also runs on a read-only profile.',
    'Example: jsn tables create -f name=u_demo -f label=Demo --extends task --column u_size:integer:Size --role u_demo_user --dry-run',
  ].join('\n'),
  async create(argv, app, payload) {
    const plan = planTableCreate(payload, argv);
    await checkTableCreate(app.sdk, plan, app.mutationContext);
    const human = [FormatAuto, FormatStyled].includes(app.output.getFormat());
    const choices = plan.columns.reduce((sum, item) => sum + item.choices.length, 0);
    const parent = payload.super_class ?? argv.extends;
    const heading = `${plan.table.name}${parent ? ` extends ${parent}` : ''}${app.mutationContext?.scope ? ` in ${app.mutationContext.scope}` : ''}`;
    const data = { dry_run: argv.dryRun === true, table: plan.table, columns: plan.columns.map(describeColumn), ...(plan.role ? { role: plan.role } : {}) };
    const send = (out, summary, lines, breadcrumbs = [], warnings = []) => app.ok(human ? { ...out, _formatted: [summary, ...lines].join('\n') } : out, { summary, breadcrumbs, ...(warnings.length ? { meta: { warnings } } : {}) });
    const manual = !plan.role && String(plan.table.create_access_controls) === 'true';
    const roleAcls = plan.role ? `create, read, write and delete ACLs for ${plan.role.created ? 'new' : 'existing'} role ${plan.role.name}`
      : manual ? 'create_access_controls is true, so the platform writes ACLs for user_role' : 'no ACLs of its own';
    if (argv.dryRun === true) return send(data, `Dry run: would create table ${plan.table.name} with ${plan.columns.length} column(s) and ${choices} choice(s)${manual ? '' : `, with ${roleAcls}`}; nothing written`,
      [`Table ${heading}`, ...formatColumns(plan.columns), `Access: ${roleAcls}`]);
    const result = await writeTableCreate(app.sdk, plan, app.mutationContext);
    invalidateAfterMutation(app, 'sys_db_object');
    const tableSysId = result.written.find(record => record.table === 'sys_db_object')?.sys_id ?? null;
    const out = { ...plan.table, sys_id: tableSysId, ...data, table: { ...plan.table, sys_id: tableSysId }, ...result };
    const missing = result.missing_acls || [];
    const problems = [...(result.error ? [`failed: ${result.error}`] : []), ...(result.mismatches.length ? [`${result.mismatches.length} field(s) read back differently`] : []),
      ...(result.access_error && plan.role ? [`ACLs could not be read back: ${result.access_error}`]
        : missing.length ? [`no ${missing.length > 1 ? `${missing.slice(0, -1).join(', ')} or ${missing.at(-1)}` : missing[0]} ACL for role ${plan.role.name} was found`] : [])];
    const made = !!tableSysId;
    const bare = !result.access_error && !result.access_controls.length;
    const warnings = !made || plan.role ? [] : result.access_error ? [`Could not read back the ACLs on ${plan.table.name}: ${result.access_error}`]
      : bare && manual ? [`${plan.table.name} has no ACLs of its own, so only admin can read or change its records${parent ? `, beyond what the ACLs on ${parent} allow` : ''}.`] : [];
    const access = !made ? [] : [`Access: ${plan.role ? `role ${plan.role.name}${plan.role.created ? ' (new)' : ''}; ` : ''}${result.access_error ? 'ACLs could not be read back' : result.access_controls.length ? `ACLs ${result.access_controls.map(acl => `${acl.operation}${acl.active === 'true' ? '' : ' (inactive)'}`).join(', ')}` : 'no ACLs of its own'}`];
    send(out, result.verified
      ? `Created table ${plan.table.name} with ${plan.columns.length} column(s) and ${choices} choice(s)${!plan.role ? bare ? ', with no ACLs of its own' : '' : plan.role.created ? `, and role ${plan.role.name} with create, read, write and delete ACLs` : `, with create, read, write and delete ACLs for role ${plan.role.name}`}; every record read back`
      : `Create incomplete or unverified: ${result.written.length} record(s) made; ${problems.join('; ')}`,
    [`Table ${heading}`, ...formatColumns(plan.columns), ...access, ...(result.verified ? [] : ['Records made:', ...result.written.map(record => `  ${record.table} ${record.sys_id} ${record.element ?? record.name}${record.value ? `=${record.value}` : ''}`),
      ...result.mismatches.map(m => `  ${m.table} ${m.sys_id}: ${m.field ? `${m.field} sent ${JSON.stringify(m.sent)}, stored ${JSON.stringify(m.stored)}` : 'could not be read back'}`)])],
    made ? [
      { action: 'show', cmd: `jsn tables show ${plan.table.name}`, description: 'View the new table' },
      { action: 'columns', cmd: `jsn columns list --table ${plan.table.name} --direct-only`, description: 'List the columns made on it' },
      ...(plan.role ? [{ action: 'grant', cmd: `jsn grouproles add --group <group> --role ${plan.role.name}`, description: 'Grant the role to the group that uses the table' }] : []),
    ] : [], warnings);
    if (!result.verified) process.exitCode = 1;
  },
};
