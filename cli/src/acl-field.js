// acls for <table>.<field>: every record ACL that applies to one field, for read, write, create and delete, in the
// order ServiceNow documents (Explore ACLs, "ACL types"): table rules first, then field rules, each from the most
// specific name to the wildcards, with Deny Unless rules ahead of Allow If ones. It lists configuration and never
// evaluates a role, condition or script; access-analyzer gives a verdict for one user.
import { boundedReads } from './bounded-reads.js';
import { AppError, CodeAPI, errNotFoundHint, errUsageHint } from './errors.js';
import { isSysId } from './resolve-record.js';
import { loadHierarchy } from './table-behavior.js';
import { analyzeCondition, assertFieldName, assertTableName } from './why-checks.js';

const OPERATIONS = ['read', 'write', 'create', 'delete'];
const RULE_LIMIT = 500, ROLE_CHUNK = 50, ROLE_LIMIT = 1000;
const COLUMNS = ['active', 'decision_type', 'condition', 'applies_to', 'script', 'advanced', 'security_attribute', 'admin_overrides'];
const raw = value => value && typeof value === 'object' ? String(value.value ?? '') : String(value ?? '');
const shown = value => value && typeof value === 'object' ? String(value.display_value ?? value.value ?? '') : String(value ?? '');
const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const malformed = (table, detail) => Object.assign(new Error(`Malformed ${table} response: ${detail}`), { code: 'malformed_response' });

function parseColumn(column) {
  const [table, field, ...rest] = String(column ?? '').trim().split('.');
  if (!table || !field || rest.length) throw errUsageHint('Give one column as <table>.<field>, such as incident.short_description.', 'For the rules on a table alone: jsn acls list --query "name=incident"');
  return { table: assertTableName(table), field: assertFieldName(field) };
}

// Names in documented order. The docs give data type rules (*.[string]) no place in that order, so they have none here.
function matchingNames([table, ...parents], field, type) {
  return {
    field_rules: [
      [`${table}.${field}`, 'this field'], ...parents.map(name => [`${name}.${field}`, 'parent table field']), [`*.${field}`, 'any table, this field'],
      [`${table}.*`, 'this table, any field'], ...parents.map(name => [`${name}.*`, 'parent table, any field']), ['*.*', 'any table, any field'],
      ...(type ? [[`*.[${type}]`, 'data type']] : []),
    ],
    table_rules: [[table, 'this table'], ...parents.map(name => [name, 'parent table']), ['*', 'any table']],
  };
}

// The nearest table's dictionary row names the field and its type; without one, a typo would list only wildcards.
async function readColumn(sdk, tables, field, column) {
  const rows = await sdk.listStrict('sys_dictionary', new URLSearchParams({ sysparm_query: `nameIN${tables.join(',')}^element=${field}`,
    sysparm_fields: 'name,element,internal_type', sysparm_limit: String(tables.length + 1), sysparm_display_value: 'all' }));
  const row = tables.map(name => rows.find(r => raw(r?.name) === name && same(raw(r?.element), field))).find(Boolean);
  if (!row) throw errNotFoundHint('column', column, `No readable sys_dictionary row for ${field} on ${tables.join(', ')}. List the columns: jsn columns list --table ${tables[0]}`);
  return { field: raw(row.element), defined_on: raw(row.name), type: raw(row.internal_type) || null };
}

async function readRules(sdk, names) {
  const rows = await sdk.listStrict('sys_security_acl', new URLSearchParams({
    sysparm_query: `type=record^operation.nameIN${OPERATIONS.join(',')}^nameIN${names.join(',')}^ORDERBYname`,
    sysparm_fields: ['sys_id', 'name', 'operation.name', 'sys_scope', 'controlled_by_refs', ...COLUMNS].join(','), sysparm_limit: String(RULE_LIMIT + 1), sysparm_display_value: 'all' }));
  if (rows.length > RULE_LIMIT) throw new AppError(CodeAPI, `More than ${RULE_LIMIT} ACLs match this field, so the list would be incomplete. Narrow it with jsn acls list --query.`);
  // The base system ships * rules for every operation, so nothing at all means the rows are hidden.
  if (!rows.length) throw new AppError(CodeAPI, 'No ACL was returned, not even the any-table rules (*) every instance ships, so this account cannot read sys_security_acl. Use a profile with the admin role.');
  for (const row of rows) {
    if (!row || !isSysId(raw(row.sys_id)) || !names.some(name => same(name, raw(row.name))) || !OPERATIONS.includes(raw(row['operation.name']))) throw malformed('sys_security_acl', 'a row is not one of the ACLs asked for');
  }
  return rows;
}

async function readRoles(sdk, ids) {
  const chunks = [];
  for (let i = 0; i < ids.length; i += ROLE_CHUNK) chunks.push(ids.slice(i, i + ROLE_CHUNK));
  const roles = new Map(ids.map(id => [id, []]));
  const pages = await boundedReads(chunks, chunk => sdk.listStrict('sys_security_acl_role', new URLSearchParams({ sysparm_query: `sys_security_aclIN${chunk.join(',')}`,
    sysparm_fields: 'sys_id,sys_security_acl,sys_user_role', sysparm_limit: String(ROLE_LIMIT + 1), sysparm_display_value: 'all' })));
  for (const page of pages) {
    if (page.length > ROLE_LIMIT) throw new AppError(CodeAPI, `More than ${ROLE_LIMIT} required roles match these ACLs, so the list would be incomplete.`);
    for (const row of page) {
      const list = roles.get(raw(row?.sys_security_acl)), role = raw(row?.sys_user_role);
      if (!list) throw malformed('sys_security_acl_role', 'a row belongs to another ACL');
      list.push({ sys_id: role || null, name: (role && shown(row.sys_user_role)) || null });
    }
  }
  return roles;
}

function describeRule(row, [name, from], roles) {
  // A column the account may not read, or its release lacks, is left out of the reply; that is unknown, not false.
  const not_returned = COLUMNS.filter(column => row[column] === undefined);
  const read = (column, use) => not_returned.includes(column) ? null : use(raw(row[column]));
  const query = column => read(column, value => analyzeCondition(value).empty ? '' : value);
  const condition = query('condition');
  const rule = {
    step: null, name, from, sys_id: raw(row.sys_id), active: read('active', value => value === 'true'),
    decision_type: read('decision_type', value => value || 'allow'), roles,
    has_condition: condition === null ? null : Boolean(condition), condition, applies_to: query('applies_to'),
    has_script: read('script', value => Boolean(value.trim())), advanced: read('advanced', value => value === 'true'),
    security_attribute: read('security_attribute', value => value ? shown(row.security_attribute) : ''), controlled_by_refs: shown(row.controlled_by_refs),
    admin_overrides: read('admin_overrides', value => value === 'true'), scope: shown(row.sys_scope) || null,
  };
  return not_returned.length ? { ...rule, not_returned } : rule;
}

// Allow If rules on one name share a step, as ServiceNow documents them as alternatives. Each Deny Unless rule has to
// pass, so each has its own.
function inOrder(rules) {
  const place = rule => rule.active === false ? 3 : rule.from === 'data type' ? 2 : rule.decision_type === 'deny' ? 0 : 1;
  const sorted = rules.map((rule, index) => ({ rule, index })).sort((a, b) => place(a.rule) - place(b.rule) || a.index - b.index).map(entry => entry.rule);
  let step = 0, last;
  for (const rule of sorted) {
    if (place(rule) > 1) continue;
    if (rule.name !== last) step += 1;
    last = rule.decision_type === 'deny' ? undefined : rule.name;
    rule.step = step;
  }
  return sorted;
}

// What stands in for a missing field rule is the first one that can grant access and has a documented place. A Deny
// Unless rule only gates access, so a field whose own rule is one still takes its access from a rule further down.
function fieldNote(operation, column, rules) {
  const own = rules.filter(rule => rule.from === 'this field'), activeOwn = own.filter(rule => rule.active !== false);
  if (activeOwn.some(rule => rule.decision_type !== 'deny')) return { own_field_rule: true, applies_instead: null };
  const others = rules.filter(rule => rule.active !== false && rule.from !== 'this field');
  const next = others.find(rule => rule.decision_type !== 'deny' && rule.from !== 'data type');
  const none = activeOwn.length ? `The active ${operation} rule on ${column} itself is Deny Unless, which restricts access and does not grant it`
    : `No active ${operation} rule on ${column} itself${own.length ? ` (${own.length} inactive)` : ''}`;
  const result = { own_field_rule: activeOwn.length > 0, applies_instead: next ? { name: next.name, from: next.from } : null };
  if (next) return { ...result, field_note: `${none}. The first ${activeOwn.length ? 'Allow If field rule' : 'field rule in its place'} is ${next.name}.${operation === 'create' && next.name === '*.*' ? ' As shipped, that rule gives create the same conditions as write.' : ''}` };
  if (!others.length) return { ...result, field_note: `${none}, and no other field rule matches it: only ${activeOwn.length ? 'it and ' : ''}the table rules apply.` };
  return { ...result, field_note: `${none}. The only other field rules that match are Deny Unless or data type rules: ${[...new Set(others.map(rule => rule.name))].join(', ')}.` };
}

const interpretation = operations => ['These are the rules, not a verdict for a user, and only rules and roles this account can read are listed.',
  'ServiceNow documents that a user must pass both the table rules and the field rules: every Deny Unless rule that applies to the record, then the Allow If rules in step order until one passes. Allow If rules with the same step are alternatives.',
  ...(operations.some(op => op.field_rules.some(rule => rule.from === 'data type')) ? ['Data type rules have no step: ServiceNow does not document their place in the order.'] : [])].join(' ');

export async function aclsForField(sdk, input) {
  const asked = parseColumn(input);
  const tables = (await loadHierarchy(sdk, asked.table)).map(node => node.name);
  const { field, defined_on, type } = await readColumn(sdk, tables, asked.field, `${asked.table}.${asked.field}`);
  const [table] = tables, column = `${table}.${field}`;
  const names = matchingNames(tables, field, type);
  const rows = await readRules(sdk, [...names.field_rules, ...names.table_rules].map(([name]) => name));
  const roles = await readRoles(sdk, rows.map(row => raw(row.sys_id)));
  const operations = OPERATIONS.map(operation => {
    const pick = list => inOrder(list.flatMap(entry => rows.filter(row => same(raw(row.name), entry[0]) && raw(row['operation.name']) === operation)
      .map(row => describeRule(row, entry, roles.get(raw(row.sys_id))))));
    const table_rules = pick(names.table_rules), field_rules = pick(names.field_rules);
    return { operation, ...fieldNote(operation, column, field_rules), table_rules, field_rules };
  });
  return { table, field, defined_on, type, tables, count: rows.length, operations, interpretation: interpretation(operations),
    verdict_commands: { record: `jsn access-analyzer check --user <user> --table ${table} --record <sys_id>`, field: `jsn access-analyzer run --user <user> --table ${table} --record <sys_id> --field ${field}` } };
}

function ruleLine(rule) {
  const parts = [];
  if (rule.active === false) parts.push('inactive');
  if (rule.active === null) parts.push('active state not returned');
  parts.push({ allow: 'Allow If', deny: 'Deny Unless' }[rule.decision_type] ?? (rule.decision_type || 'decision type not returned'));
  if (rule.roles.length) parts.push(`roles ${rule.roles.map(role => role.name || (role.sys_id ? `${role.sys_id} (no name returned)` : '(a required role not returned)')).join(', ')}`);
  if (rule.security_attribute) parts.push(`security attribute ${rule.security_attribute}`);
  if (rule.condition) parts.push(`condition ${rule.condition}`);
  if (rule.has_script) parts.push(`script${rule.advanced === false ? ' (Advanced is off)' : ''}`);
  const unread = (rule.not_returned || []).filter(name => !['active', 'decision_type', 'advanced', 'admin_overrides'].includes(name));
  if (rule.controlled_by_refs) parts.push(`controlled by references ${rule.controlled_by_refs}`);
  if (unread.length) parts.push(`not returned: ${unread.join(', ')}`);
  else if (!rule.roles.length && !rule.security_attribute && !rule.condition && !rule.has_script && !rule.controlled_by_refs) parts.push('empty (no role returned, and no security attribute, condition or script), which ServiceNow documents as denying access');
  if (rule.applies_to) parts.push(`applies to ${rule.applies_to}`);
  return `    ${rule.step ?? '-'}. ${rule.name} (${rule.from}): ${parts.join(', ')} [${rule.sys_id}]`;
}

export function formatAclsForField(data) {
  const column = `${data.table}.${data.field}`;
  const lines = [`ACLs for ${column} (${data.type || 'type not returned'}, defined on ${data.defined_on})`, `Tables: ${data.tables.join(', ')}`];
  for (const op of data.operations) {
    lines.push('', op.operation);
    if (op.field_note) lines.push(`  ${op.field_note}`);
    for (const [label, rules] of [['Table rules', op.table_rules], ['Field rules', op.field_rules]]) {
      lines.push(`  ${label}:${rules.length ? '' : ' none returned'}`, ...rules.map(ruleLine));
    }
  }
  lines.push('', data.interpretation, `Whether one user passes them on one record, for the operations access-analyzer takes: ${data.verdict_commands.record}`, `The same for this field: ${data.verdict_commands.field}`);
  return lines.join('\n');
}
