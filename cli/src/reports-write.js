// Writes one sys_report and, when it is shared with groups and users, one sys_report_users_groups row each.
// Every check reads; nothing is written until all of them pass.
import { errAPI, errUsage } from './errors.js';
import { readTableMetadata, resolveField } from './query-metadata.js';
import { assertWriteQuery } from './query-validate.js';
import { parseEncodedQuery } from './query-parse.js';
import { resolveRecord, unwrapSysId } from './resolve-record.js';
import { verifyWriteBack } from './helpers.js';
import { findReport } from './reports.js';

export const CHART_TYPES = ['bar', 'horizontal_bar', 'pie', 'donut', 'semi_donut'];
export const TYPES = [...CHART_TYPES, 'list', 'single_score'];
export const AGGREGATES = { count: 'COUNT', count_distinct: 'COUNT(DISTINCT', sum: 'SUM', avg: 'AVG', min: 'MIN', max: 'MAX' };
// Sum and average take durations too: the platform's own example averages business_duration.
const NUMERIC = new Set(['integer', 'longint', 'decimal', 'float', 'currency', 'price', 'numeric', 'glide_duration', 'timer']);
const AGGREGATE_KEYS = Object.fromEntries(Object.entries(AGGREGATES).map(([key, value]) => [value, key]));
const SHARE_FIELDS = 'sys_id,report_id,user_id,group_id';
const raw = value => value && typeof value === 'object' ? String(value.value ?? '') : String(value ?? '');
const csv = value => value === undefined ? [] : String(value).split(',').map(item => item.trim()).filter(Boolean);
const lineFree = (value, what) => { if (/[\r\n]/.test(value)) throw errUsage(`${what} cannot contain line breaks.`); return value; };

// Checks that need no instance, in the order a caller would fix them. An update passes the stored values, which are not checked again.
export function checkSpec(spec, stored = {}) {
  const title = lineFree(String(spec.title ?? '').trim(), '--title');
  if (!title) throw errUsage('A nonempty --title is required.');
  if (typeof spec.table !== 'string' || !/^[a-z][a-z0-9_]*$/.test(spec.table)) throw errUsage('--table must be a table name such as incident.');
  if (spec.filter && spec.filter !== stored.filter) {
    const parsed = parseEncodedQuery(spec.filter);
    const why = parsed.diagnostics.find(item => item.severity === 'error')?.message;
    if (parsed.invalid || !parsed.terms.some(term => ['clause', 'ambiguous', 'unsupported'].includes(term.kind))) throw errUsage(`--filter is not a usable encoded query${why ? `: ${why}` : '; it needs at least one condition, not only ordering'}.`);
  }
  if (!TYPES.includes(spec.type)) throw errUsage(`--type must be one of ${TYPES.join(', ')}. Trend, line, pivot, calendar, map and gauge reports need settings this command does not write; use jsn records create --table sys_report.`);
  const aggregate = spec.aggregate ?? 'count';
  if (!AGGREGATES[aggregate]) throw errUsage(`--aggregate must be one of ${Object.keys(AGGREGATES).join(', ')}.`);
  for (const [flag, value, kept] of [['--group-by', spec.groupBy, stored.field], ['--field', spec.field, stored.sumfield]]) {
    if (value !== undefined && value !== kept && (typeof value !== 'string' || !/^[a-z_][a-z0-9_]*$/i.test(value))) throw errUsage(`${flag} takes one field of the table itself, such as assignment_group; dot-walked fields are not supported.`);
  }
  if (aggregate !== 'count' && !spec.field) throw errUsage(`--aggregate ${aggregate} needs --field, the field to ${aggregate === 'count_distinct' ? 'count distinct values of' : aggregate}.`);
  if (aggregate === 'count' && spec.field) throw errUsage('--field names the field to aggregate; give --aggregate count_distinct, sum, avg, min or max with it.');
  if (spec.type === 'list' && aggregate !== 'count') throw errUsage('A list report shows rows; it takes no --aggregate.');
  if (CHART_TYPES.includes(spec.type) && !spec.groupBy) throw errUsage(`A ${spec.type} report needs --group-by, the field whose values become its bars or slices.`);
  if (spec.type === 'single_score' && spec.groupBy) throw errUsage('A single_score report shows one number; it takes no --group-by.');
  const groups = csv(spec.groups), users = csv(spec.users), roles = csv(spec.roles);
  const visibleTo = groups.length || users.length ? 'groups_and_users' : spec.visibleTo ?? 'me';
  if (spec.visibleTo !== undefined && !['me', 'everyone'].includes(spec.visibleTo)) throw errUsage('--visible-to takes me or everyone; --groups and --users share it with groups and users.');
  // drop tells the command which flag to leave out of the corrected command it puts in the hint; with --roles, which needs --visible-to everyone, there is none.
  if (spec.visibleTo !== undefined && visibleTo === 'groups_and_users') throw Object.assign(errUsage(`--visible-to ${spec.visibleTo} would show the report to ${spec.visibleTo === 'me' ? 'you only' : 'every user'}, but --groups and --users share it with only the groups and users they name. Give one or the other.`), roles.length ? {} : { drop: 'visible-to' });
  if (roles.length && visibleTo !== 'everyone') throw errUsage('--roles narrows a report visible to everyone; give --visible-to everyone with it.');
  return { title, table: spec.table, type: spec.type, aggregate, groupBy: spec.groupBy, field: spec.field, filter: spec.filter, visibleTo, groups, users, roles };
}

const exact = (sdk, table, matchField, resource) => async identifier => {
  const row = await resolveRecord(sdk, { table, identifier, matchField, fields: [matchField], displayValue: 'false', resource, partial: false });
  return { sys_id: unwrapSysId(row), name: raw(row[matchField]) };
};

const readShares = async (sdk, id) => {
  const rows = await sdk.listStrict('sys_report_users_groups', new URLSearchParams({ sysparm_query: `report_id=${id}^ORDERBYsys_id`, sysparm_fields: SHARE_FIELDS, sysparm_limit: '201' }));
  if (!Array.isArray(rows) || rows.some(row => raw(row.report_id) !== id)) throw errAPI(200, `sys_report_users_groups did not return the share rows of ${id}.`);
  return rows;
};

// Reads everything the write depends on; returns the sys_report body, the share rows and how many rows the filter matches now.
// For an update, stored is the report as it is (its sys_id among it), and keepSharing leaves who can see it as it is.
export async function planReport(app, spec, { stored = {}, keepSharing = false } = {}) {
  const s = checkSpec(spec, stored);
  const sdk = app.sdk, sysId = stored.sys_id;
  if (s.title !== stored.title) {
    const twins = await sdk.listStrict('sys_report', new URLSearchParams({ sysparm_query: `title=${s.title}^ORDERBYsys_id`, sysparm_fields: 'sys_id', sysparm_limit: '2' }));
    if (!Array.isArray(twins)) throw errAPI(200, 'sys_report did not return a list. Nothing was written.');
    const twin = twins.find(row => raw(row.sys_id) !== sysId);
    if (twin) throw errUsage(`A report titled ${s.title} already exists (${raw(twin.sys_id)}). Choose another title, or change that report with jsn reports update.`);
  }
  const metadata = await readTableMetadata(sdk, s.table);
  if (metadata.state !== 'observed') throw errUsage(`Cannot verify table ${s.table}: ${metadata.reason || metadata.state}. Nothing was written.`);
  for (const [flag, name, kept] of [['--group-by', s.groupBy, stored.field], ['--field', s.field, stored.sumfield]]) {
    if (!name || (name === kept && name.includes('.'))) continue; // a dot-walk the report designer stored is left as it is
    const found = resolveField(metadata, s.table, name);
    if (!found) throw errUsage(`${s.table} has no field ${name} (${flag}).`);
    if (flag === '--field' && ['sum', 'avg'].includes(s.aggregate) && !NUMERIC.has(found.type)) throw errUsage(`${s.table}.${name} is ${found.type || 'not numeric'}; --aggregate ${s.aggregate} needs a number field.`);
  }
  if (s.filter && s.filter !== stored.filter) await assertWriteQuery(app, { table: s.table, query: s.filter, action: 'Report write' });
  const roles = [];
  for (const role of s.roles) {
    const resolved = await exact(sdk, 'sys_user_role', 'name', 'role')(role);
    if (!resolved?.name) throw errUsage(`Role ${role} has no readable name; refusing to write an unrestricted report.`);
    roles.push(resolved.name);
  }
  const groups = [], users = [];
  for (const group of s.groups) groups.push(await exact(sdk, 'sys_user_group', 'name', 'group')(group));
  for (const user of s.users) users.push(await exact(sdk, 'sys_user', 'user_name', 'user')(user));
  let user = s.visibleTo === 'everyone' ? 'GLOBAL' : 'group';
  if (s.visibleTo === 'me' && !keepSharing) {
    const me = await sdk.getCurrentUser({ touchLastSeen: false });
    if (!me?.sys_id) throw errUsage('Cannot tell which user is signed in, so the report cannot be made visible to you only. Give --visible-to everyone, or --groups or --users.');
    user = me.sys_id;
  }
  const write = { title: s.title, table: s.table, type: s.type, field: s.groupBy || '', aggregate: AGGREGATES[s.aggregate], sumfield: s.field || '', filter: s.filter || '', ...(keepSharing ? {} : { user, roles: roles.join(',') }) };
  const matches = await sdk.aggregateCount(s.table, s.filter || '', { strict: true });
  const wanted = [...groups.map(who => ['group_id', who]), ...users.map(who => ['user_id', who])];
  // An update that names groups or users replaces the share rows; one that does not leaves them.
  const current = sysId && wanted.length ? await readShares(sdk, sysId) : [];
  const has = (row, [key, who]) => raw(row[key]) === who.sys_id;
  return { write, visible_to: keepSharing ? null : s.visibleTo, shares: { groups, users }, matches,
    share_changes: { add: wanted.filter(want => !current.some(row => has(row, want))), remove: current.filter(row => !wanted.some(want => has(row, want))).map(row => raw(row.sys_id)) } };
}

const STORED = 'sys_id,title,table,type,field,aggregate,sumfield,filter,user,roles';
const visibleOf = user => user === 'GLOBAL' ? 'everyone' : user === 'group' ? 'groups_and_users' : 'me';

// update: the stored report with the given options laid over it, checked as a whole by planReport.
// Only the fields that change are written.
export async function planUpdate(app, identifier, options) {
  const row = await findReport(app.sdk, identifier, STORED);
  const stored = Object.fromEntries(STORED.split(',').map(name => [name, raw(row[name])]));
  if (!TYPES.includes(stored.type)) throw errUsage(`${stored.title} is a ${stored.type || 'typeless'} report; reports update changes ${TYPES.join(', ')} reports only. Use jsn records update --table sys_report.`);
  const type = options.type ?? stored.type;
  const aggregate = options.aggregate ?? (type === 'list' ? 'count' : AGGREGATE_KEYS[stored.aggregate || 'COUNT'] ?? 'count');
  const keepSharing = ['visibleTo', 'roles', 'groups', 'users'].every(key => options[key] === undefined);
  const spec = { title: options.title ?? stored.title, table: stored.table, type,
    // A group-by kept under a single score, or a sumfield kept under Count, is stale and never carried over.
    groupBy: options.groupBy ?? (type === 'single_score' || stored.type === 'single_score' ? undefined : stored.field || undefined),
    aggregate, field: options.field ?? (aggregate === 'count' || stored.aggregate === 'COUNT' || !stored.aggregate ? undefined : stored.sumfield || undefined),
    filter: options.filter ?? stored.filter,
    ...(keepSharing ? {} : { visibleTo: options.visibleTo, roles: options.roles, groups: options.groups, users: options.users }) };
  const plan = await planReport(app, spec, { stored, keepSharing });
  // A stale sumfield under Count, or field under a single score, means nothing, so clearing it is no change.
  const stale = name => (name === 'sumfield' && plan.write.aggregate === 'COUNT') || (name === 'field' && plan.write.type === 'single_score');
  const changes = Object.fromEntries(Object.entries(plan.write).filter(([name, value]) => value !== stored[name] && !stale(name)).map(([name, value]) => [name, { from: stored[name], to: value }]));
  if (!Object.keys(changes).length && !plan.share_changes.add.length && !plan.share_changes.remove.length) throw errUsage(`Nothing to change: ${stored.title} already has these settings.`);
  return { ...plan, sys_id: stored.sys_id, title: stored.title, visible_to: plan.visible_to ?? visibleOf(stored.user), changes,
    write: Object.fromEntries(Object.entries(changes).map(([name, change]) => [name, change.to])) };
}

// Writes the plan (a create, or the changed fields of plan.sys_id), then reads every row back.
// A share row that does not stick fails the command after the report is written.
export async function writeReport(app, plan) {
  const sdk = app.sdk;
  let id = plan.sys_id;
  if (!id) id = unwrapSysId(await sdk.create('sys_report', plan.write));
  else if (Object.keys(plan.write).length) await sdk.update('sys_report', id, plan.write);
  if (!id) throw errAPI(200, 'The report write returned no sys_id. Inspect the instance before retrying.');
  const mismatches = await verifyWriteBack(app, 'sys_report', id, plan.write);
  if (mismatches.length) throw errAPI(200, `Write-back verification failed for sys_report/${id}: ${mismatches.map(item => item.field).join(', ')}. The report may exist; inspect it with jsn reports show ${id} before retrying.`);
  const { add, remove } = plan.share_changes;
  const failed = [];
  for (const shareId of remove) {
    try { await sdk.delete('sys_report_users_groups', shareId); } catch (err) { failed.push(`share row ${shareId} (${err.message || err})`); }
  }
  for (const [key, who] of add) {
    try { await sdk.create('sys_report_users_groups', { report_id: id, [key]: who.sys_id }); } catch (err) { failed.push(`${who.name} (${err.message || err})`); }
  }
  if (add.length || remove.length) {
    let rows;
    try { rows = await readShares(sdk, id); }
    catch (err) { throw errAPI(200, `Report ${id} was written, but its share rows could not be read back (${err.message || err}). Inspect it with jsn reports show ${id}.`); }
    const held = rows.flatMap(row => [raw(row.group_id), raw(row.user_id)]).filter(Boolean);
    const wanted = [...plan.shares.groups, ...plan.shares.users];
    const missing = wanted.filter(who => !held.includes(who.sys_id)).map(who => who.name);
    const extra = held.filter(sysId => !wanted.some(who => who.sys_id === sysId));
    if (failed.length || missing.length || extra.length) {
      throw errAPI(200, `Report ${id} was written, but its sharing is not as asked${missing.length ? `; not shared with ${missing.join(', ')}` : ''}${extra.length ? `; still shared with ${extra.join(', ')}` : ''}${failed.length ? `; failed: ${failed.join('; ')}` : ''}. Inspect it with jsn reports show ${id}.`);
    }
  }
  return { sys_id: id, verified: true };
}
