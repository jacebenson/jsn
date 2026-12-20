// acls for <table>.<field>: every record ACL that applies to one field, for read, write, create and delete, and which of
// them the platform uses. A user must pass the table rules and the field rules. Within each, Deny Unless and Allow If are
// looked up separately, each on the nearest name that has rules; a further name is not tried when the nearer one fails
// (seen in Access Analyzer results and a real read on a live instance, 20 Dec 2026). It lists configuration and never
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

// Nearest name first, as ServiceNow documents (Explore ACLs, "ACL types"). Data type rules (*.[string]) stand apart.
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

const ruleQuery = (names, operations = OPERATIONS) => `type=record^operation.nameIN${operations.join(',')}^nameIN${names.join(',')}`;

async function readRules(sdk, names) {
  const rows = await sdk.listStrict('sys_security_acl', new URLSearchParams({
    sysparm_query: `${ruleQuery(names)}^ORDERBYname`,
    sysparm_fields: ['sys_id', 'name', 'operation', 'operation.name', 'sys_scope', 'controlled_by_refs', ...COLUMNS].join(','), sysparm_limit: String(RULE_LIMIT + 1), sysparm_display_value: 'all' }));
  if (rows.length > RULE_LIMIT) throw new AppError(CodeAPI, `More than ${RULE_LIMIT} ACLs match this field, so the list would be incomplete. Narrow it with jsn acls list --query.`);
  // The base system ships * rules for every operation, so nothing at all means the rows are hidden.
  if (!rows.length) throw new AppError(CodeAPI, 'No ACL was returned, not even the any-table rules (*) every instance ships, so this account cannot read sys_security_acl. Use a profile with the admin role.');
  for (const row of rows) {
    if (!row || !isSysId(raw(row.sys_id)) || !names.some(name => same(name, raw(row.name))) || !OPERATIONS.includes(raw(row['operation.name']))) throw malformed('sys_security_acl', 'a row is not one of the ACLs asked for');
  }
  return rows;
}

// The Table API drops rows its own ACLs hide, some even from admin, and says nothing. The Stats API still counts them,
// so each name, operation, decision type and state with more rules counted than returned becomes one entry.
async function readHidden(sdk, names, rows, operation) {
  const query = ruleQuery(names, [operation]), fields = ['name', 'operation', 'decision_type', 'active'];
  const groups = (await sdk.aggregate('sys_security_acl', { query, groupBy: fields }))?.groups;
  const counted = (Array.isArray(groups) ? groups : []).map(group => {
    const value = Object.fromEntries((group?.groupby_fields || []).map(entry => [entry.field, raw(entry.value)]));
    return { ...value, active: value.active === 'true', count: Number(group?.stats?.count) };
  });
  // The query restricts the counts to this operation, so a group naming another operation's raw id is a wrong reply.
  const known = new Map(rows.map(row => [raw(row.operation), raw(row['operation.name'])]));
  const listedForOperation = rows.filter(row => raw(row['operation.name']) === operation).length;
  if (counted.some(group => !Number.isInteger(group.count) || !group.name || !group.operation
    || (known.has(group.operation) && !same(known.get(group.operation), operation)))
    || counted.reduce((sum, group) => sum + group.count, 0) < listedForOperation) throw malformed('sys_security_acl', 'the count does not cover the rows returned');
  const together = (a, b) => same(a.name, b.name) && a.operation === b.operation;
  return counted.flatMap((group, index) => {
    const listed = rows.filter(row => together({ name: raw(row.name), operation: raw(row.operation) }, group)), counts = counted.filter(other => together(other, group));
    const missing = counts.reduce((sum, other) => sum + other.count, 0) - listed.length;
    // Without those columns on every row, which kind is missing cannot be told, so the rules get one entry.
    const knownKind = listed.every(row => row.decision_type !== undefined && row.active !== undefined);
    if (!knownKind) return counted.indexOf(counts[0]) === index && missing > 0 ? [{ name: group.name, operation, decision_type: null, active: null, hidden: missing }] : [];
    const hidden = group.count - listed.filter(row => raw(row.decision_type) === group.decision_type && (raw(row.active) === 'true') === group.active).length;
    return hidden > 0 ? [{ name: group.name, operation, decision_type: group.decision_type || 'allow', active: group.active, hidden }] : [];
  });
}

const inChunks = ids => Array.from({ length: Math.ceil(ids.length / ROLE_CHUNK) }, (_, i) => ids.slice(i * ROLE_CHUNK, (i + 1) * ROLE_CHUNK));

// Required roles go missing the same way, and a rule without them reads as easier to pass than it is.
async function readHiddenRoles(sdk, roles) {
  const counts = new Map([...roles.keys()].map(id => [id, 0]));
  const pages = await boundedReads(inChunks([...roles.keys()]), chunk => sdk.aggregate('sys_security_acl_role', { query: `sys_security_aclIN${chunk.join(',')}`, groupBy: ['sys_security_acl'] }));
  for (const group of pages.flatMap(page => page?.groups || [])) counts.set(raw(group?.groupby_fields?.[0]?.value), Number(group?.stats?.count));
  if (counts.size !== roles.size || [...roles].some(([id, list]) => !(counts.get(id) >= list.length))) throw malformed('sys_security_acl_role', 'the count does not cover the rows returned');
  return new Map([...roles].map(([id, list]) => [id, counts.get(id) - list.length]));
}

async function readRoles(sdk, ids) {
  const chunks = inChunks(ids);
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

function describeRule(row, [name, from], roles, hidden_roles) {
  // A column the account may not read, or its release lacks, is left out of the reply; that is unknown, not false.
  const not_returned = COLUMNS.filter(column => row[column] === undefined);
  const read = (column, use) => not_returned.includes(column) ? null : use(raw(row[column]));
  const query = column => read(column, value => analyzeCondition(value).empty ? '' : value);
  const condition = query('condition');
  const rule = {
    use: null, name, from, sys_id: raw(row.sys_id), active: read('active', value => value === 'true'),
    decision_type: read('decision_type', value => value || 'allow'), roles, hidden_roles,
    has_condition: condition === null ? null : Boolean(condition), condition, applies_to: query('applies_to'),
    has_script: read('script', value => Boolean(value.trim())), advanced: read('advanced', value => value === 'true'),
    security_attribute: read('security_attribute', value => value ? shown(row.security_attribute) : ''), controlled_by_refs: shown(row.controlled_by_refs),
    admin_overrides: read('admin_overrides', value => value === 'true'), scope: shown(row.sys_scope) || null,
  };
  return not_returned.length ? { ...rule, not_returned } : rule;
}

const USES = ['all_must_pass', 'any_is_enough', 'unclear', 'not_used', 'inactive'];
// A further name is ruled out only by a nearer rule known to be active and to cover every record. One with an Applies To,
// or one this account cannot read in full, may leave records to the next name, so that name is unclear.
function markUse(rules) {
  for (const deny of [true, false]) {
    let nearest = null, covered = false, further = false;
    for (const rule of rules.filter(entry => entry.active !== false && (entry.decision_type === null || (entry.decision_type === 'deny') === deny))) {
      const unread = rule.active === null || rule.decision_type === null;
      if (rule.from === 'data type') { rule.use = deny && !unread ? 'all_must_pass' : 'unclear'; continue; }
      if (nearest && rule.name !== nearest.name) { further = true; if (nearest.covers) covered = true; nearest = null; }
      nearest = { name: rule.name, covers: Boolean(nearest?.covers) || (!unread && rule.applies_to === '') };
      rule.use = rule.decision_type === null ? 'unclear' : covered ? 'not_used' : further || unread ? 'unclear' : deny ? 'all_must_pass' : 'any_is_enough';
    }
  }
  for (const rule of rules) if (rule.active === false) rule.use = 'inactive';
  return USES.flatMap(use => rules.filter(rule => rule.use === use));
}

// What stands in for a missing field rule is the nearest Allow If one. Deny Unless is looked up separately and only
// restricts access, so a field whose own rule is one still takes its access from a rule on a further name.
function fieldNote(operation, column, rules, checked) {
  const own = rules.filter(rule => rule.from === 'this field'), activeOwn = own.filter(rule => rule.active !== false);
  if (activeOwn.some(rule => rule.decision_type !== 'deny')) return { own_field_rule: true, applies_instead: null };
  const others = rules.filter(rule => rule.active !== false && rule.from !== 'this field');
  const next = others.find(rule => rule.decision_type !== 'deny' && rule.from !== 'data type');
  const none = activeOwn.length ? `The active ${operation} rule on ${column} itself is Deny Unless, which restricts access and does not grant it`
    : `No active ${operation} rule on ${column} itself${own.length ? ` (${own.reduce((sum, rule) => sum + (rule.hidden || 1), 0)} inactive)` : ''}${checked ? '' : ' was returned, and hidden rules could not be checked'}`;
  const result = { own_field_rule: activeOwn.length > 0, applies_instead: next ? { name: next.name, from: next.from } : null };
  const sure = checked && !others.some(rule => rule.use === 'unclear' && rule.decision_type !== 'deny' && rule.from !== 'data type');
  const label = `${activeOwn.length ? 'Allow If field rule' : 'field rule'}${sure ? ' used' : ''}${activeOwn.length ? '' : ' in its place'}`;
  if (next) return { ...result, field_note: `${none}. The ${sure ? '' : 'nearest '}${label} is ${next.name}${sure ? '' : ', which may not be the one used for every record'}.${operation === 'create' && next.name === '*.*' ? ' As shipped, that rule gives create the same conditions as write.' : ''}` };
  if (!others.length) return { ...result, field_note: `${none}, and no other field rule matches it: only ${activeOwn.length ? 'it and ' : ''}the table rules apply.` };
  return { ...result, field_note: `${none}. The only other field rules that match are Deny Unless or data type rules: ${[...new Set(others.map(rule => rule.name))].join(', ')}.` };
}

const INTERPRETATION = ['These are the rules, not a verdict for a user.',
  'A user must pass both the table rules and the field rules.',
  'For each, the platform uses the nearest name that has active Deny Unless rules, where every one must pass, and separately the nearest name that has active Allow If rules, where any one is enough.',
  'Deny Unless rules on the data type of the field, such as *.[string], must pass as well.',
  'When those fail it does not go on to a further name, so rules marked not_used change nothing while the nearer ones are there. Rules marked unclear may or may not be used.',
  'A rule with Applies To covers only the records that match it.'].join(' ');

export async function aclsForField(sdk, input) {
  const asked = parseColumn(input);
  const tables = (await loadHierarchy(sdk, asked.table)).map(node => node.name);
  const { field, defined_on, type } = await readColumn(sdk, tables, asked.field, `${asked.table}.${asked.field}`);
  const [table] = tables, column = `${table}.${field}`;
  const names = matchingNames(tables, field, type);
  const every = [...names.field_rules, ...names.table_rules].map(([name]) => name);
  const rows = await readRules(sdk, every);
  const roles = await readRoles(sdk, rows.map(row => raw(row.sys_id)));
  // The counts are a check on the list, so the list stands without them, and the output says the check failed.
  // Counted per operation: the Table API keeps hidden ACLs out of visible rows, so their raw operation id may have no row to map from.
  const [hidden, hiddenRoles] = await Promise.all([
    boundedReads(OPERATIONS, operation => readHidden(sdk, every, rows, operation)).then(parts => parts.flat()).catch(error => error),
    readHiddenRoles(sdk, roles).catch(error => error)]);
  const failed = [hidden, hiddenRoles].find(result => result instanceof Error);
  const hiddenRows = hidden instanceof Error ? [] : hidden;
  const operations = OPERATIONS.map(operation => {
    const pick = list => markUse(list.flatMap(([name, from]) => [
      ...rows.filter(row => same(raw(row.name), name) && raw(row['operation.name']) === operation).map(row => describeRule(row, [name, from], roles.get(raw(row.sys_id)), hiddenRoles instanceof Error ? null : hiddenRoles.get(raw(row.sys_id)))),
      ...hiddenRows.filter(group => same(group.name, name) && group.operation === operation).map(({ decision_type, active, hidden: count }) => ({ use: null, name, from, sys_id: null, hidden: count, active, decision_type })),
    ]));
    const table_rules = pick(names.table_rules), field_rules = pick(names.field_rules);
    return { operation, ...fieldNote(operation, column, field_rules, !(hidden instanceof Error)), table_rules, field_rules };
  });
  return { table, field, defined_on, type, tables, count: rows.length, hidden_count: hidden instanceof Error ? null : hiddenRows.reduce((sum, group) => sum + group.hidden, 0),
    ...(failed ? { hidden_check_error: failed.message } : {}), operations, interpretation: INTERPRETATION,
    verdict_commands: { record: `jsn access-analyzer check --user <user> --table ${table} --record <sys_id>`, field: `jsn access-analyzer run --user <user> --table ${table} --record <sys_id> --field ${field}` } };
}

function ruleLine(rule) {
  const parts = [];
  if (rule.active === null) parts.push('active state not returned');
  parts.push({ allow: 'Allow If', deny: 'Deny Unless' }[rule.decision_type] ?? (rule.decision_type || 'decision type not returned'));
  if (rule.hidden) return `      ${rule.name} (${rule.from}): ${parts.join(', ')}, ${rule.hidden} rule(s) this account cannot read`;
  if (rule.roles.length) parts.push(`roles ${rule.roles.map(role => role.name || (role.sys_id ? `${role.sys_id} (no name returned)` : '(a required role not returned)')).join(', ')}`);
  if (rule.hidden_roles) parts.push(`${rule.hidden_roles} required role(s) this account cannot read`);
  if (rule.hidden_roles === null && !rule.roles.length) parts.push('hidden required roles could not be checked');
  if (rule.security_attribute) parts.push(`security attribute ${rule.security_attribute}`);
  if (rule.condition) parts.push(`condition ${rule.condition}`);
  if (rule.has_script) parts.push(`script${rule.advanced === false ? ' (Advanced is off)' : ''}`);
  const unread = (rule.not_returned || []).filter(name => !['active', 'decision_type', 'advanced', 'admin_overrides'].includes(name));
  if (rule.controlled_by_refs) parts.push(`controlled by references ${rule.controlled_by_refs}`);
  if (unread.length) parts.push(`not returned: ${unread.join(', ')}`);
  else if (!rule.roles.length && rule.hidden_roles === 0 && !rule.security_attribute && !rule.condition && !rule.has_script && !rule.controlled_by_refs) parts.push('empty (no role returned, and no security attribute, condition or script), which ServiceNow documents as denying access');
  if (rule.applies_to) parts.push(`applies to ${rule.applies_to}`);
  return `      ${rule.name} (${rule.from}): ${parts.join(', ')} [${rule.sys_id}]`;
}

const USE_LABELS = { all_must_pass: 'every one must pass', any_is_enough: 'any one is enough', unclear: 'may be used, as a nearer name may not cover every record, a column was not returned, or the rule is a data type Allow If',
  not_used: 'not used, as a nearer name has rules of the same type', inactive: 'inactive' };

export function formatAclsForField(data) {
  const column = `${data.table}.${data.field}`;
  const lines = [`ACLs for ${column} (${data.type || 'type not returned'}, defined on ${data.defined_on})`, `Tables: ${data.tables.join(', ')}`];
  for (const op of data.operations) {
    lines.push('', op.operation);
    if (op.field_note) lines.push(`  ${op.field_note}`);
    for (const [label, rules] of [['Table rules', op.table_rules], ['Field rules', op.field_rules]]) {
      lines.push(`  ${label}:${rules.length ? '' : ' none returned'}`);
      for (const use of USES) {
        const marked = rules.filter(rule => rule.use === use);
        if (marked.length) lines.push(`    ${USE_LABELS[use]}`, ...marked.map(ruleLine));
      }
    }
  }
  lines.push('');
  if (data.hidden_count) lines.push(`This account cannot read ${data.hidden_count} of these rules, so their roles, conditions and scripts are not shown.`);
  if (data.hidden_check_error) lines.push(`Could not check whether rules or required roles are hidden from this account: ${data.hidden_check_error}`);
  lines.push(data.interpretation, `Whether one user passes them on one record, for the operations access-analyzer takes: ${data.verdict_commands.record}`, `The same for this field, on a profile that is not read-only: ${data.verdict_commands.field}`);
  return lines.join('\n');
}
