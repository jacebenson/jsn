// Table cleanup rules (sys_auto_flush): what the platform's table cleaner deletes, when, and whether it will.
//
// The stored age is in seconds and nothing on the record says so, which is how 90 meant as days deletes records after
// 90 seconds. Every view here gives the age in plain units beside the stored number.
//
// The cleaner's job runs hourly. It deletes the records of a rule's table, child tables included, whose match field is
// older than the age and which match the conditions, with the age applied to every ^NQ branch. It skips a rule that is
// inactive, that has a match field but no age, or whose table's data management policy (sys_dm_policy) is off; a table with
// no policy still has its rules run. A rule with no age and no match field runs on its conditions alone.
//
// With Cascade delete on, a record that refers to a deleted one is deleted too only where its reference field's own delete
// rule says so. Otherwise it stays, with the reference cleared, or left as it was where that rule is none. With Cascade
// delete off, referring records stay and keep the dead reference.
import { AppError, CodeAmbiguous, CodeAPI, errNotFoundHint, errUsage, errUsageHint } from './errors.js';
import { assertSafeExactMatch, cutList, lookaheadLimit } from './helpers.js';
import { readTableMetadata, resolveField } from './query-metadata.js';
import { assertWriteQuery, queryDiagnostics, validateReadQuery } from './query-validate.js';
import { isSysId } from './resolve-record.js';
import { loadHierarchy, tableName } from './table-behavior.js';

export const CLEANUP_TABLE = 'sys_auto_flush';
const POLICY_TABLE = 'sys_dm_policy';
// The cleaner's log: one row per rule per run, kept 30 days out of the box.
const RUN_TABLE = 'sys_dm_run';
// clean_peripheral is the column behind the form's Clean journals option.
const FIELDS = 'sys_id,name,description,tablename,matchfield,age,conditions,active,cascade_delete,clean_audit,clean_peripheral,sys_scope';
const NAMING = ['number', 'name', 'title', 'short_description', 'label'];
const TABLE = /^[a-zA-Z][a-zA-Z0-9_]*$/;
const MAX_AGE = 2147483647;
const CHILD_LIMIT = 200;
const REFERENCE_LIMIT = 500;
const REFERENCES_SHOWN = 20;
const HOUR = 3600;
const UNITS = [['d', 'day', 86400], ['h', 'hour', HOUR], ['m', 'minute', 60], ['s', 'second', 1]];
const raw = value => String(value && typeof value === 'object' ? value.value ?? '' : value ?? '');
const isOn = value => ['true', '1'].includes(raw(value));
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const trimEnd = conditions => raw(conditions).replace(/(?:^|\^)EQ$/, '');
const read = (query, fields, limit) => new URLSearchParams({ sysparm_query: query, sysparm_fields: fields, sysparm_limit: String(limit), sysparm_display_value: 'false' });
const utc = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

/** 7776000 -> "90 days", 5400 -> "1 hour 30 minutes", 90 -> "90 seconds". */
export function ageText(seconds) {
  if (!Number.isSafeInteger(seconds) || seconds < 0) return 'unreadable';
  if (seconds < 120) return plural(seconds, 'second');
  let left = seconds;
  return UNITS.map(([, name, size]) => { const n = Math.floor(left / size); left %= size; return n ? plural(n, name) : ''; }).filter(Boolean).join(' ');
}

function parseAge(value) {
  const example = 'Use a whole number and a unit: 90d, 12h, 30m or 45s (days, hours, minutes, seconds). Nothing was written.';
  const [, amount, unit] = /^(\d+)([a-z]?)$/i.exec(String(value).trim()) || [];
  if (amount && !unit) throw errUsageHint(`--age needs a unit, such as ${amount}d for ${amount} days or ${amount}s for ${plural(Number(amount), 'second')}. Nothing was written.`, 'The platform stores the age in seconds, so jsn does not guess what a bare number means.');
  const size = UNITS.find(([letter]) => letter === unit?.toLowerCase())?.[2];
  if (!size) throw errUsage(`--age "${value}" is not an age. ${example}`);
  const seconds = Number(amount) * size;
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > MAX_AGE) throw errUsage(`--age ${value} is out of range: 1 second to ${Math.floor(MAX_AGE / 86400)} days. ${example}`);
  return seconds;
}

function readRule(row, { lenient = false } = {}) {
  const rule = { sys_id: raw(row?.sys_id), name: raw(row?.name), description: raw(row?.description), table: raw(row?.tablename), match_field: raw(row?.matchfield), age: null,
    conditions: raw(row?.conditions), active: isOn(row?.active), cascade_delete: isOn(row?.cascade_delete), clean_audit: isOn(row?.clean_audit), clean_journals: isOn(row?.clean_peripheral), scope: raw(row?.sys_scope) };
  if (lenient && isSysId(rule.sys_id) && !TABLE.test(rule.table)) rule.table = '';
  else if (!isSysId(rule.sys_id) || !TABLE.test(rule.table)) throw new AppError(CodeAPI, `A ${CLEANUP_TABLE} row came back without a readable sys_id or table. Check your read access to ${CLEANUP_TABLE} (admin).`);
  const age = raw(row.age);
  // A field the caller cannot read is missing from the row, which is not the same as empty or false.
  const hidden = ['matchfield', 'age', 'conditions', 'active', 'cascade_delete'].filter(field => row[field] === undefined);
  if (hidden.length && !lenient) throw new AppError(CodeAPI, `${CLEANUP_TABLE} ${rule.sys_id} came back without ${hidden.join(', ')}, so what it does is unknown. Check your read access to those fields (admin).`);
  if (hidden.length) rule.unreadable_fields = hidden;
  rule.conditions_only = !hidden.length && !age && !rule.match_field;
  rule.missing_age = !hidden.length && !age && Boolean(rule.match_field);
  if (/^\d+$/.test(age)) rule.age = { seconds: Number(age), text: ageText(Number(age)) };
  return rule;
}

const ruleLabel = rule => `${rule.name || (rule.table ? `Rule on ${rule.table}` : 'Rule')} [${rule.sys_id}]`;

// A rule is named by sys_id, by name, or, as base system rules often have no name, by a table with one rule.
async function findRule(sdk, identifier) {
  const value = String(identifier ?? '').trim();
  if (!value) throw errUsage('Name a cleanup rule by sys_id, name or table. jsn cleanup list lists them.');
  try { assertSafeExactMatch(value); }
  catch (error) { throw errUsageHint(error.message, 'Name the rule by its sys_id instead; jsn cleanup list shows it.'); }
  for (const field of isSysId(value) ? ['sys_id'] : ['name', 'tablename']) {
    const clock = {};
    const rows = (await sdk.listStrict(CLEANUP_TABLE, read(`${field}=${value}`, FIELDS, 21), { responseClock: clock })).map(row => readRule(row));
    if (rows.length > 1) {
      throw new AppError(CodeAmbiguous, `${rows.length > 20 ? 'More than 20' : rows.length} cleanup rules match "${value}". Name one by sys_id.`,
        rows.slice(0, 20).map(rule => `${rule.sys_id}  ${rule.name || '(no name)'} on ${rule.table}: ${ageLine(rule)}${trimEnd(rule.conditions) ? `, ${trimEnd(rule.conditions)}` : ''}`).join('\n'));
    }
    const now = Date.parse(clock.date);
    if (rows.length) return { rule: rows[0], now: Number.isNaN(now) ? Date.now() : now };
  }
  throw errNotFoundHint('Cleanup rule', value, 'jsn cleanup list --table <table> lists the rules that reach a table, with their sys_ids.');
}

// The policy state per table: on, off, none (no policy row you can read) or unreadable.
async function readPolicies(sdk, tables) {
  const policies = new Map(tables.map(table => [table, { state: 'none' }]));
  const names = [...policies.keys()];
  for (let i = 0; i < names.length; i += 50) {
    const chunk = names.slice(i, i + 50);
    let rows;
    try { rows = await sdk.listStrict(POLICY_TABLE, read(`tablenameIN${chunk.join(',')}`, 'sys_id,name,tablename,active', 500)); }
    catch (error) {
      if (![400, 403, 404].includes(error?.status)) throw error;
      for (const name of chunk) policies.set(name, { state: 'unreadable' });
      continue;
    }
    for (const row of rows) {
      const table = raw(row?.tablename);
      if (!chunk.includes(table) || policies.get(table).state === 'off') continue;
      const state = !raw(row.active) ? 'unreadable' : isOn(row.active) ? 'on' : 'off';
      policies.set(table, { state, sys_id: raw(row.sys_id), name: raw(row.name) });
    }
  }
  return policies;
}

/** false when the cleaner skips the rule, null when jsn cannot tell. */
function willRun(rule, policy) {
  if (policy.state === 'off') return false;
  if (rule.unreadable_fields || !rule.table) return null;
  if (!rule.active || rule.missing_age) return false;
  return policy.state !== 'unreadable' && (rule.conditions_only || Boolean(rule.age && rule.match_field)) ? true : null;
}

// The rule's newest run in the cleaner's log: null when the log holds none, state unreadable when it cannot be read (an
// earlier release has no such table).
async function readLastRun(sdk, rule) {
  try {
    const [row] = await sdk.listStrict(RUN_TABLE, read(`rule_id=${rule.sys_id}^ORDERBYDESCstart`, 'rule_id,start,end,state,record_count', 1));
    // The platform drops a condition it cannot read, and then this is some other rule's run.
    if (row && raw(row.rule_id) !== rule.sys_id) return { state: 'unreadable' };
    return row ? { state: raw(row.state), start: raw(row.start), end: raw(row.end), records_deleted: /^\d+$/.test(raw(row.record_count)) ? Number(raw(row.record_count)) : null } : null;
  } catch (error) {
    if (![400, 403, 404].includes(error?.status)) throw error;
    return { state: 'unreadable' };
  }
}

function ruleWarnings(rule, policy) {
  const out = [];
  if (!rule.active) out.push('This rule will not run: it is not active.');
  if (policy.state === 'off') out.push(`This rule will not run: the data management policy for ${rule.table} is off. Turning it on starts every active rule for that table: jsn records update --table ${POLICY_TABLE} ${policy.sys_id} -f active=true`);
  if (policy.state === 'unreadable') out.push(`The data management policy for ${rule.table} could not be read (${POLICY_TABLE}), so jsn cannot say whether this rule runs.`);
  if (rule.conditions_only) out.push('The rule has no age and no match field, so it deletes every record that matches its conditions, however new.');
  else if (rule.missing_age) out.push(`This rule will not run: it has a match field and no age. Set one: jsn cleanup update ${rule.sys_id} --age <age> --dry-run`);
  else if (!rule.age) out.push('The rule has no readable age.');
  else if (rule.age.seconds < HOUR) out.push(`The age is ${rule.age.text} after ${rule.match_field}. The stored number is seconds, and the cleaner runs about once an hour.${rule.age.seconds ? ` If ${rule.age.seconds} was meant as days: jsn cleanup update ${rule.sys_id} --age ${rule.age.seconds}d --dry-run` : ''}`);
  if (!trimEnd(rule.conditions) && !rule.missing_age) out.push(`The rule has no conditions, so it deletes every ${rule.table} record${rule.conditions_only ? '' : ' past the age'}.`);
  return out;
}

// Why a field cannot be the match field, or null. Unverified metadata is said, never taken as an absent field.
function matchFieldProblem(metadata, table, field) {
  if (!field) return 'it is empty';
  const found = resolveField(metadata, table, field);
  if (!found) return metadata.state === 'observed' ? `${field} is not a field on ${table}` : `${field} could not be checked on ${table} (${metadata.reason || metadata.state})`;
  return ['glide_date_time', 'due_date'].includes(found.type) ? null : `${field} on ${table} is a ${found.type} field, and a match field is a Date/Time field`;
}

async function childTables(sdk, table) {
  const found = new Set();
  let parents = [table];
  for (let depth = 0; parents.length && depth < 10; depth++) {
    const next = [];
    for (let i = 0; i < parents.length; i += 50) {
      const rows = await sdk.listStrict('sys_db_object', read(`super_class.nameIN${parents.slice(i, i + 50).join(',')}^ORDERBYname`, 'name', CHILD_LIMIT + 1));
      for (const name of rows.map(row => raw(row?.name))) if (TABLE.test(name) && name !== table && !found.has(name)) { found.add(name); next.push(name); }
      if (found.size > CHILD_LIMIT) return { tables: [...found].slice(0, CHILD_LIMIT), truncated: true };
    }
    parents = next;
  }
  return { tables: [...found], truncated: parents.length > 0 };
}

// The reference fields that can point at a record the rule deletes, by their own delete rule. A field can point at the table, a child table, or an ancestor whose field holds this table's records too.
async function referringFields(sdk, tables, own) {
  // Fields with a delete rule sort before the blank ones, so a cut list loses only fields that keep the platform's default.
  const rows = await sdk.listStrict('sys_dictionary', read(`internal_type=reference^referenceIN${tables.join(',')}^elementISNOTEMPTY^ORDERBYDESCreference_cascade_rule^ORDERBYname`, 'name,element,reference,reference_cascade_rule', lookaheadLimit(REFERENCE_LIMIT)));
  const { records, more } = cutList(rows, REFERENCE_LIMIT);
  const out = { set_to_delete: [], set_to_restrict: [], kept: [], truncated: Boolean(more) };
  for (const row of records) {
    const rule = raw(row?.reference_cascade_rule);
    const field = `${raw(row?.name)}.${raw(row?.element)}`;
    if (['cascade', 'delete', 'delete_no_workflow'].includes(rule)) out.set_to_delete.push(field);
    else if (rule === 'restrict') out.set_to_restrict.push(field);
    else if (own.includes(raw(row?.reference))) out.kept.push(field);
  }
  out.kept_count = out.kept.length;
  out.kept = out.kept.slice(0, REFERENCES_SHOWN);
  return out;
}

export async function listRules(sdk, { table, active, limit = 50, offset = 0 } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw errUsage('--limit must be a whole number from 1 to 200.');
  if (!Number.isInteger(offset) || offset < 0) throw errUsage('--offset must be a nonnegative whole number.');
  // A rule on a parent table deletes this table's records too, so leaving it out would read as "nothing cleans this table".
  const tables = table === undefined ? null : (await loadHierarchy(sdk, tableName(table))).map(node => node.name);
  const query = [tables && `tablenameIN${tables.join(',')}`, active !== undefined && `active=${active}`, 'ORDERBYtablename', 'ORDERBYsys_id'].filter(Boolean).join('^');
  const params = read(query, FIELDS, lookaheadLimit(limit));
  params.set('sysparm_offset', String(offset));
  const { records, more } = cutList(await sdk.listStrict(CLEANUP_TABLE, params), limit);
  const rules = records.map(row => readRule(row, { lenient: true }));
  const policies = await readPolicies(sdk, rules.map(rule => rule.table).filter(Boolean));
  const policyOf = rule => policies.get(rule.table) ?? { state: 'none' };
  return { ...(tables ? { table, tables_read: tables } : {}), count: rules.length, rules: rules.map(rule => ({ ...rule, policy: policyOf(rule), will_run: willRun(rule, policyOf(rule)) })),
    pagination: { limit, offset, has_more: Boolean(more), ...(more ? { next_offset: offset + rules.length } : {}) }, note: CHECKED };
}

export async function showRule(sdk, identifier) {
  const { rule } = await findRule(sdk, identifier);
  const policy = (await readPolicies(sdk, [rule.table])).get(rule.table);
  const lastRun = await readLastRun(sdk, rule);
  const metadata = await readTableMetadata(sdk, rule.table);
  const children = await childTables(sdk, rule.table);
  const references = rule.cascade_delete ? await referringFields(sdk, [rule.table, ...children.tables, ...metadata.hierarchy.slice(1)], [rule.table, ...children.tables]) : null;
  const problem = rule.conditions_only ? null : matchFieldProblem(metadata, rule.table, rule.match_field);
  return { ...rule, policy, will_run: willRun(rule, policy), last_run: lastRun,
    also_deletes: { child_tables: children.tables, child_tables_truncated: children.truncated, journals: rule.clean_journals, audit: rule.clean_audit, referring_records: references?.set_to_delete ?? [] },
    references, warnings: [...ruleWarnings(rule, policy), ...(willRun(rule, policy) && !lastRun ? [NEVER_RAN] : []), ...(problem ? [`Check the match field: ${problem}.`] : [])], note: CHECKED };
}

// The cutoff joins every ^NQ branch. ^NQ starts a new query, so added once at the end it would leave the others unbounded.
function effectQuery(rule, now) {
  if (rule.conditions_only) return trimEnd(rule.conditions);
  const older = `${rule.match_field}<${utc(now - rule.age.seconds * 1000)}`;
  return raw(rule.conditions).split('^NQ').map(branch => trimEnd(branch)).map(branch => branch ? `${branch}^${older}` : older).join('^NQ');
}

async function readEffect(sdk, rule, metadata, now, limit) {
  const query = effectQuery(rule, now);
  const count = await sdk.aggregateCount(rule.table, query, { strict: true });
  const classed = resolveField(metadata, rule.table, 'sys_class_name');
  const out = { cutoff: rule.conditions_only ? null : utc(now - rule.age.seconds * 1000), query, count, by_class: null, examples: [] };
  if (!count) return { ...out, by_class: classed ? [] : null };
  if (classed) {
    const { groups } = await sdk.aggregate(rule.table, { query, groupBy: 'sys_class_name' });
    out.by_class = (groups ?? []).map(group => ({ class: raw(group?.groupby_fields?.find(item => item?.field === 'sys_class_name')), count: Number(group?.stats?.count) })).sort((a, b) => b.count - a.count);
    if (!out.by_class.length || out.by_class.some(group => !group.class || !Number.isSafeInteger(group.count))) throw new AppError(CodeAPI, `The count of ${rule.table} records by class came back unreadable, so the effect of this rule is unknown.`);
  }
  if (limit) {
    const order = rule.match_field || 'sys_created_on';
    const fields = ['sys_id', ...NAMING, order, 'sys_class_name'];
    const rows = await sdk.listStrict(rule.table, read(`${query}^ORDERBY${order}`, [...new Set(fields)].join(','), limit));
    out.examples = rows.map(row => Object.fromEntries(fields.filter(field => raw(row?.[field]) !== '').map(field => [field, raw(row[field])])));
  }
  return out;
}

function effectWarnings(rule, effect) {
  const others = (effect.by_class ?? []).filter(group => group.class !== rule.table);
  const total = others.reduce((n, group) => n + group.count, 0);
  if (!total) return [];
  return [`${total} of the ${effect.count} records ${total === 1 ? 'is' : 'are'} in ${others.length === 1 ? 'a child table' : 'child tables'} (${others.slice(0, 5).map(group => group.class).join(', ')}${others.length > 5 ? ', ...' : ''}). To keep child tables, add sys_class_name=${rule.table} to ${rule.conditions.includes('^NQ') ? 'every ^NQ branch of ' : ''}the conditions.`];
}

const CHECKED = 'Whether a rule runs is judged by the rule and its policy alone. jsn does not check for table rotation, the Disable Table Cleaner attribute, or a slow rule the cleaner is leaving out for now; jsn cleanup show gives a rule\'s last run from the cleaner\'s log.';
const NEVER_RAN = 'The cleaner\'s log (sys_dm_run) holds no run of this rule that you can read. A rule that can run does so about once an hour, so one added or changed in the last hour may not have run yet.';
const VISIBLE = `Counts cover the records you can read. The cleaner is not limited by your access, so it can delete more. ${CHECKED}`;

function checkLimit(limit) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw errUsage('--limit must be a whole number from 1 to 50.');
}

// A rule with no age, or no usable match field, has no effect jsn can count.
function assertCountable(rule, metadata) {
  if (rule.conditions_only) return;
  if (!rule.age) throw errUsage(`${ruleLabel(rule)} has no ${rule.missing_age ? '' : 'readable '}age, so there is nothing to count. Set one with jsn cleanup update ${rule.sys_id} --age <age> --dry-run.`);
  if (!resolveField(metadata, rule.table, rule.match_field)) throw errUsage(`Cannot count what ${ruleLabel(rule)} matches: ${matchFieldProblem(metadata, rule.table, rule.match_field)}.`);
}

export async function previewRule(app, identifier, { limit = 5, refresh = false } = {}) {
  checkLimit(limit);
  const { sdk } = app;
  const { rule, now } = await findRule(sdk, identifier);
  const metadata = await readTableMetadata(sdk, rule.table);
  assertCountable(rule, metadata);
  const policy = (await readPolicies(sdk, [rule.table])).get(rule.table);
  const verdict = await validateReadQuery(app, { table: rule.table, query: trimEnd(rule.conditions), refresh });
  const effect = await readEffect(sdk, rule, metadata, now, limit);
  return { rule, policy, will_run: willRun(rule, policy), as_of: utc(now), ...effect,
    warnings: [...ruleWarnings(rule, policy), ...(queryDiagnostics(verdict).warnings ?? []), ...effectWarnings(rule, effect)], note: VISIBLE };
}

/** Read the rule, work out the change and its effect, and refuse what cannot be checked. Writes nothing. */
export async function planUpdate(app, identifier, { age, matchField, conditions, limit = 5, refresh = false } = {}) {
  if (age === undefined && matchField === undefined && conditions === undefined) throw errUsage('Name what to change: --age, --match-field or --conditions. Nothing was written.');
  checkLimit(limit);
  const seconds = age === undefined ? undefined : parseAge(age);
  const { sdk } = app;
  const { rule, now } = await findRule(sdk, identifier);
  const metadata = await readTableMetadata(sdk, rule.table);
  if (!rule.match_field && (seconds === undefined) !== (matchField === undefined)) throw errUsageHint(`${ruleLabel(rule)} has no match field${rule.age ? '' : ' and no age'}. Nothing was written.`, 'Pass --age and --match-field together, such as --age 90d --match-field sys_created_on. The cleaner skips a rule that has a match field and no age.');
  const proposed = { ...rule, ...(seconds === undefined ? {} : { age: { seconds, text: ageText(seconds) } }), ...(matchField === undefined ? {} : { match_field: String(matchField).trim() }), ...(conditions === undefined ? {} : { conditions: String(conditions).trim() }) };
  proposed.conditions_only = rule.conditions_only && seconds === undefined && matchField === undefined;
  proposed.missing_age = !proposed.conditions_only && !proposed.age && (rule.conditions_only || rule.missing_age);
  if (matchField !== undefined) {
    const problem = matchFieldProblem(metadata, rule.table, proposed.match_field);
    if (problem) throw errUsageHint(`--match-field: ${problem}. Nothing was written.`, `List its fields with: jsn columns list --table ${rule.table}`);
  }
  assertCountable(proposed, metadata);
  // The platform drops a condition it cannot read and deletes by the rest, so new conditions must check out in full.
  let diagnostics = [];
  if (trimEnd(proposed.conditions)) {
    const check = { table: rule.table, query: trimEnd(proposed.conditions), refresh };
    if (conditions === undefined) diagnostics = queryDiagnostics(await validateReadQuery(app, check)).warnings ?? [];
    else await assertWriteQuery(app, { ...check, action: 'Cleanup rule update' });
  }
  const payload = {}, changes = [];
  if (proposed.age && proposed.age.seconds !== rule.age?.seconds) {
    payload.age = String(proposed.age.seconds);
    changes.push({ field: 'age', from: rule.age ? String(rule.age.seconds) : '', to: payload.age, from_text: rule.age?.text ?? '', to_text: proposed.age.text });
  }
  if (proposed.match_field !== rule.match_field) { payload.matchfield = proposed.match_field; changes.push({ field: 'matchfield', from: rule.match_field, to: payload.matchfield }); }
  if (trimEnd(proposed.conditions) !== trimEnd(rule.conditions)) { payload.conditions = proposed.conditions; changes.push({ field: 'conditions', from: rule.conditions, to: payload.conditions }); }
  const policy = (await readPolicies(sdk, [rule.table])).get(rule.table);
  const after = await readEffect(sdk, proposed, metadata, now, limit);
  // A rule too broken to count is one this command is there to fix, so that count is unknown rather than a refusal.
  let before = { count: null };
  try {
    if (rule.missing_age) throw errUsage('the rule has no age, so it does not run');
    assertCountable(rule, metadata);
    if (trimEnd(rule.conditions)) await validateReadQuery(app, { table: rule.table, query: trimEnd(rule.conditions) });
    before = await readEffect(sdk, rule, metadata, now, 0);
  } catch (error) { before.error = error.message; }
  return { rule, proposed, payload, changes, policy, will_run: willRun(proposed, policy), as_of: utc(now),
    effect: { now: { count: before.count, ...(before.query ? { query: before.query } : {}), ...(before.error ? { error: before.error } : {}) }, after },
    warnings: [...(willRun(rule, policy) === false && willRun(proposed, policy) !== false ? ['This change starts the rule: it does not run today, because it has no age.'] : []), ...ruleWarnings(proposed, policy), ...diagnostics, ...effectWarnings(proposed, after)], note: VISIBLE };
}

/** Write the planned fields and read the rule back. */
export async function writeUpdate(sdk, { rule, payload, policy }) {
  await sdk.update(CLEANUP_TABLE, rule.sys_id, payload);
  let row;
  try { [row] = await sdk.listStrict(CLEANUP_TABLE, read(`sys_id=${rule.sys_id}`, FIELDS, 1)); }
  catch (error) { return { rule, verified: false, mismatches: [], error: `The update was sent, but the rule could not be read back: ${error.message}` }; }
  if (!row) return { rule, verified: false, mismatches: [], error: 'The update was sent, but the rule was not there when it was read back.' };
  const got = field => field === 'conditions' ? trimEnd(row.conditions) : raw(row[field]);
  const mismatches = Object.entries(payload).filter(([field, sent]) => got(field) !== (field === 'conditions' ? trimEnd(sent) : sent)).map(([field, sent]) => ({ field, sent, got: raw(row[field]) }));
  const stored = readRule(row, { lenient: true });
  return { rule: stored, will_run: willRun(stored, policy), verified: !mismatches.length, mismatches, ...(mismatches.length ? { warnings: ruleWarnings(stored, policy) } : {}) };
}

const runs = value => value === null ? 'unknown' : value ? 'yes' : 'no';
const ageLine = rule => rule.conditions_only ? 'none; the conditions alone decide' : rule.missing_age ? `none (match field ${rule.match_field})` : rule.age ? `${rule.age.text} after ${rule.match_field} (stored as ${rule.age.seconds})` : 'unreadable';
const names = (list, none = 'none') => list.length ? list.join(', ') : none;
const warningLines = warnings => warnings.map(text => `! ${text}`);

export function formatRules(data) {
  const lines = ['Table cleanup rules (read-only)'];
  for (const rule of data.rules) lines.push(`  ${rule.table || '(no readable table)'}: ${ageLine(rule)}; runs: ${runs(rule.will_run)}${rule.will_run === false ? ` (${!rule.active ? 'inactive' : rule.missing_age ? 'no age' : 'policy off'})` : ''}`, `    ${ruleLabel(rule)}${trimEnd(rule.conditions) ? `; ${trimEnd(rule.conditions)}` : '; no conditions'}`);
  if (!data.count) lines.push(`  No cleanup rules you can read${data.table ? ` reach ${data.table}` : ''}.`);
  if (data.pagination.has_more) lines.push(`More rules: --offset ${data.pagination.next_offset}`);
  lines.push(data.note);
  return lines.join('\n');
}

export function formatRule(data) {
  const { also_deletes: also, references } = data;
  return [ruleLabel(data), ...(data.description ? [`  ${data.description}`] : []), ...warningLines(data.warnings),
    `  Table:       ${data.table}`, `  Age:         ${ageLine(data)}`, `  Conditions:  ${trimEnd(data.conditions) || 'none'}`,
    `  Will run:    ${runs(data.will_run)} (rule ${data.active ? 'active' : 'inactive'}, policy ${data.policy.state})`,
    `  Last run:    ${!data.last_run ? 'none in the log that you can read' : data.last_run.state === 'unreadable' ? 'unknown (the log could not be read)' : `${data.last_run.start} UTC, ${data.last_run.state}, ${data.last_run.records_deleted ?? 'an unreadable number of'} deleted, with any referring records`}`,
    `  Also deletes: ${names([...(also.child_tables.length ? [`rows in child tables ${also.child_tables.slice(0, 10).join(', ')}${also.child_tables.length > 10 || also.child_tables_truncated ? ' and more' : ''}`] : []), ...(also.journals ? ['journal entries'] : []), ...(also.audit ? ['audit records'] : [])], 'nothing else')}`,
    ...(references ? ['  Cascade delete: on. Reference fields to these records, by their own delete rule:', `    set to delete: ${names(references.set_to_delete)}`, `    set to restrict: ${names(references.set_to_restrict)}`,
      `    neither, so kept without the reference, or with a dead one where the rule is none: ${names(references.kept)}${references.kept_count > references.kept.length ? ` and ${references.kept_count - references.kept.length} more` : ''}`, ...(references.truncated ? [`    Only the first ${REFERENCE_LIMIT} reference fields were read.`] : [])]
      : ['  Cascade delete: off. Records that refer to a deleted one stay, and keep the dead reference.']), data.note].join('\n');
}

const effectLines = (effect, matchField) => [...(effect.by_class?.length ? [`  By class: ${effect.by_class.map(group => `${group.class} ${group.count}`).join(', ')}`] : []),
  ...(effect.examples.length ? ['  Oldest:', ...effect.examples.map(row => `    ${[row[matchField || 'sys_created_on'], NAMING.map(field => row[field]).find(Boolean), row.sys_class_name].filter(Boolean).join('  ')} [${row.sys_id}]`)] : [])];

export function formatPreview(data) {
  return [`${ruleLabel(data.rule)} matches ${plural(data.count, 'record')} now (read-only)`, ...warningLines(data.warnings), `  Age: ${ageLine(data.rule)}`, `  Query: ${data.query}`, ...effectLines(data, data.rule.match_field), `Times are UTC. ${data.note}`].join('\n');
}

export function formatUpdate(data) {
  const heading = !data.changes.length ? 'already has these values; nothing was written' : data.dry_run ? 'would change; nothing was written' : data.verified ? 'was updated and read back' : 'was sent the update, but it did not check out';
  return [`${ruleLabel(data.rule)} ${heading}`, ...(data.error ? [`! ${data.error}`] : []), ...(data.mismatches ?? []).map(item => `! ${item.field}: sent ${item.sent}, read back ${item.got}`), ...warningLines(data.warnings),
    ...data.changes.map(change => `  ${change.field}: ${change.from_text ? `${change.from_text} (${change.from})` : change.from || '(empty)'} -> ${change.to_text ? `${change.to_text} (${change.to})` : change.to || '(empty)'}`),
    `  Matches now: ${data.effect.now.count ?? `unknown (${data.effect.now.error})`}; with the change: ${data.effect.after.count}`, ...effectLines(data.effect.after, data.match_field),
    `Times are UTC. ${data.note}`, ...(data.rerun ? [`Write it with: ${data.rerun}`] : []), ...(data.rerun_note ? [data.rerun_note] : [])].join('\n');
}
