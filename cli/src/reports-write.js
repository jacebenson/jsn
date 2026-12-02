// Writes one sys_report and, when it is shared with groups and users, one sys_report_users_groups row each.
// Every check reads; nothing is written until all of them pass.
import { errAPI, errUsage } from './errors.js';
import { readTableMetadata, resolveField } from './query-metadata.js';
import { assertWriteQuery } from './query-validate.js';
import { parseEncodedQuery } from './query-parse.js';
import { resolveRecord, unwrapSysId } from './resolve-record.js';
import { verifyWriteBack } from './helpers.js';

export const CHART_TYPES = ['bar', 'horizontal_bar', 'pie', 'donut', 'semi_donut'];
export const TYPES = [...CHART_TYPES, 'list', 'single_score'];
export const AGGREGATES = { count: 'COUNT', count_distinct: 'COUNT(DISTINCT', sum: 'SUM', avg: 'AVG', min: 'MIN', max: 'MAX' };
// Sum and average take durations too: the platform's own example averages business_duration.
const NUMERIC = new Set(['integer', 'longint', 'decimal', 'float', 'currency', 'price', 'numeric', 'glide_duration', 'timer']);
const raw = value => value && typeof value === 'object' ? String(value.value ?? '') : String(value ?? '');
const csv = value => value === undefined ? [] : String(value).split(',').map(item => item.trim()).filter(Boolean);
const lineFree = (value, what) => { if (/[\r\n]/.test(value)) throw errUsage(`${what} cannot contain line breaks.`); return value; };

// Checks that need no instance, in the order a caller would fix them.
export function checkSpec(spec) {
  const title = lineFree(String(spec.title ?? '').trim(), '--title');
  if (!title) throw errUsage('A nonempty --title is required.');
  if (typeof spec.table !== 'string' || !/^[a-z][a-z0-9_]*$/.test(spec.table)) throw errUsage('--table must be a table name such as incident.');
  if (spec.filter) {
    const parsed = parseEncodedQuery(spec.filter);
    const why = parsed.diagnostics.find(item => item.severity === 'error')?.message;
    if (parsed.invalid || !parsed.terms.some(term => ['clause', 'ambiguous', 'unsupported'].includes(term.kind))) throw errUsage(`--filter is not a usable encoded query${why ? `: ${why}` : '; it needs at least one condition, not only ordering'}.`);
  }
  if (!TYPES.includes(spec.type)) throw errUsage(`--type must be one of ${TYPES.join(', ')}. Trend, line, pivot, calendar, map and gauge reports need settings this command does not write; use jsn records create --table sys_report.`);
  const aggregate = spec.aggregate ?? 'count';
  if (!AGGREGATES[aggregate]) throw errUsage(`--aggregate must be one of ${Object.keys(AGGREGATES).join(', ')}.`);
  for (const [flag, value] of [['--group-by', spec.groupBy], ['--field', spec.field]]) {
    if (value !== undefined && (typeof value !== 'string' || !/^[a-z_][a-z0-9_]*$/i.test(value))) throw errUsage(`${flag} takes one field of the table itself, such as assignment_group; dot-walked fields are not supported.`);
  }
  if (aggregate !== 'count' && !spec.field) throw errUsage(`--aggregate ${aggregate} needs --field, the field to ${aggregate === 'count_distinct' ? 'count distinct values of' : aggregate}.`);
  if (aggregate === 'count' && spec.field) throw errUsage('--field names the field to aggregate; give --aggregate count_distinct, sum, avg, min or max with it.');
  if (spec.type === 'list' && aggregate !== 'count') throw errUsage('A list report shows rows; it takes no --aggregate.');
  if (CHART_TYPES.includes(spec.type) && !spec.groupBy) throw errUsage(`A ${spec.type} report needs --group-by, the field whose values become its bars or slices.`);
  if (spec.type === 'single_score' && spec.groupBy) throw errUsage('A single_score report shows one number; it takes no --group-by.');
  const groups = csv(spec.groups), users = csv(spec.users), roles = csv(spec.roles);
  const visibleTo = groups.length || users.length ? 'groups_and_users' : spec.visibleTo ?? 'me';
  if (spec.visibleTo !== undefined && !['me', 'everyone'].includes(spec.visibleTo)) throw errUsage('--visible-to takes me or everyone; --groups and --users share it with groups and users.');
  if (spec.visibleTo !== undefined && visibleTo === 'groups_and_users') throw errUsage('Give --visible-to, or --groups and --users, not both.');
  if (roles.length && visibleTo !== 'everyone') throw errUsage('--roles narrows a report visible to everyone; give --visible-to everyone with it.');
  return { title, table: spec.table, type: spec.type, aggregate, groupBy: spec.groupBy, field: spec.field, filter: spec.filter, visibleTo, groups, users, roles };
}

const exact = (sdk, table, matchField, resource) => async identifier => {
  const row = await resolveRecord(sdk, { table, identifier, matchField, fields: [matchField], displayValue: 'false', resource, partial: false });
  return { sys_id: unwrapSysId(row), name: raw(row[matchField]) };
};

// Reads everything the write depends on; returns the sys_report body, the share rows and how many rows the filter matches now.
export async function planReport(app, spec) {
  const s = checkSpec(spec);
  const sdk = app.sdk;
  const twins = await sdk.listStrict('sys_report', new URLSearchParams({ sysparm_query: `title=${s.title}^ORDERBYsys_id`, sysparm_fields: 'sys_id', sysparm_limit: '2' }));
  if (!Array.isArray(twins)) throw errAPI(200, 'sys_report did not return a list. Nothing was written.');
  if (twins.length) throw errUsage(`A report titled ${s.title} already exists (${raw(twins[0].sys_id)}). Choose another title, or change that report.`);
  const metadata = await readTableMetadata(sdk, s.table);
  if (metadata.state !== 'observed') throw errUsage(`Cannot verify table ${s.table}: ${metadata.reason || metadata.state}. Nothing was written.`);
  for (const [flag, name] of [['--group-by', s.groupBy], ['--field', s.field]]) {
    if (!name) continue;
    const found = resolveField(metadata, s.table, name);
    if (!found) throw errUsage(`${s.table} has no field ${name} (${flag}).`);
    if (flag === '--field' && ['sum', 'avg'].includes(s.aggregate) && !NUMERIC.has(found.type)) throw errUsage(`${s.table}.${name} is ${found.type || 'not numeric'}; --aggregate ${s.aggregate} needs a number field.`);
  }
  if (s.filter) await assertWriteQuery(app, { table: s.table, query: s.filter, action: 'Report write' });
  const roles = [];
  for (const role of s.roles) roles.push((await exact(sdk, 'sys_user_role', 'name', 'role')(role)).name);
  const groups = [], users = [];
  for (const group of s.groups) groups.push(await exact(sdk, 'sys_user_group', 'name', 'group')(group));
  for (const user of s.users) users.push(await exact(sdk, 'sys_user', 'user_name', 'user')(user));
  let user = s.visibleTo === 'everyone' ? 'GLOBAL' : 'group';
  if (s.visibleTo === 'me') {
    const me = await sdk.getCurrentUser({ touchLastSeen: false });
    if (!me?.sys_id) throw errUsage('Cannot tell which user is signed in, so the report cannot be made visible to you only. Give --visible-to everyone, or --groups or --users.');
    user = me.sys_id;
  }
  const write = { title: s.title, table: s.table, type: s.type, field: s.groupBy || '', aggregate: AGGREGATES[s.aggregate], sumfield: s.field || '', filter: s.filter || '', user, roles: roles.join(',') };
  const matches = await sdk.aggregateCount(s.table, s.filter || '', { strict: true });
  return { write, visible_to: s.visibleTo, shares: { groups, users }, matches };
}

// Writes the plan, then reads every row back. A share row that does not stick fails the command after the report exists.
export async function writeReport(app, plan) {
  const sdk = app.sdk;
  const id = unwrapSysId(await sdk.create('sys_report', plan.write));
  if (!id) throw errAPI(200, 'The report write returned no sys_id. Inspect the instance before retrying.');
  const mismatches = await verifyWriteBack(app, 'sys_report', id, plan.write);
  if (mismatches.length) throw errAPI(200, `Write-back verification failed for sys_report/${id}: ${mismatches.map(item => item.field).join(', ')}. The report may exist; inspect it with jsn reports show ${id} before retrying.`);
  const wanted = [...plan.shares.groups.map(g => ['group_id', g]), ...plan.shares.users.map(u => ['user_id', u])];
  const failed = [];
  for (const [key, who] of wanted) {
    try { await sdk.create('sys_report_users_groups', { report_id: id, [key]: who.sys_id }); } catch (err) { failed.push(`${who.name} (${err.message || err})`); }
  }
  if (wanted.length) {
    let rows;
    try { rows = await sdk.listStrict('sys_report_users_groups', new URLSearchParams({ sysparm_query: `report_id=${id}^ORDERBYsys_id`, sysparm_fields: 'sys_id,report_id,user_id,group_id', sysparm_limit: '201' })); }
    catch (err) { throw errAPI(200, `Report ${id} was written, but its share rows could not be read back (${err.message || err}). Inspect it with jsn reports show ${id}.`); }
    const held = new Set((Array.isArray(rows) ? rows : []).filter(row => raw(row.report_id) === id).flatMap(row => [raw(row.group_id), raw(row.user_id)]).filter(Boolean));
    const missing = wanted.filter(([, who]) => !held.has(who.sys_id)).map(([, who]) => who.name);
    if (failed.length || missing.length) throw errAPI(200, `Report ${id} was written, but it is not shared with ${[...new Set([...missing, ...failed.map(f => f.split(' (')[0])])].join(', ')}${failed.length ? `: ${failed.join('; ')}` : ''}. Inspect it with jsn reports show ${id}.`);
  }
  return { sys_id: id, verified: true };
}
