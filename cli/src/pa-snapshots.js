// jsn pa snapshots: the lists of records (sys_ids) collected with a score, for automated indicators with Collect records
// on (pa_snapshots). Analytics Hub and KPI Details drill into them and compare two of them; PASnapshot.getCompareIDs
// names the sets: moved out (in the first, not the second), shared, and moved in (in the second, not the first).
// Reads use the Table API; the records behind a snapshot are read from the indicator source's facts table by sys_id,
// bounded, and ids that do not read back are counted, not dropped. Cleaning deletes snapshot rows only, never records.
import { errNotFoundHint, errUsage } from './errors.js';
import { CHOICES, SYS_ID, raw, shown, malformed, read, resolve, pageArgs, dateArg, params } from './pa-core.js';

const FIELDS = 'sys_id,indicator,breakdown,element,breakdown_level2,element_level2,start_at,job_sys_id,sys_created_on';
const FREQUENCIES = ['10', '20', '30', '35', '40', '50', '60', '65', '70', '80', '85'];
const RETENTION_PROPERTY = 'com.snc.pa.dc.keep_snapshots_for.frequency';
const MAX_CLEAN = 1000;
const day = value => { const v = raw(value); return /^\d{8}$/.test(v) ? `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}` : v || null; };
const compact = date => date.replaceAll('-', '');
const ref = value => raw(value) ? { sys_id: raw(value), name: shown(value) } : null;

const record = row => ({ sys_id: raw(row.sys_id), indicator: ref(row.indicator), breakdown: ref(row.breakdown), element: ref(row.element),
  ...(raw(row.breakdown_level2) ? { breakdown_level2: ref(row.breakdown_level2), element_level2: ref(row.element_level2) } : {}),
  date: day(row.start_at), job: raw(row.job_sys_id) || null, created: raw(row.sys_created_on) || null });
const ids = row => raw(row.sys_ids).split(',').map(id => id.trim()).filter(Boolean);

function elementArg({ breakdown, element }) {
  if ((breakdown === undefined) !== (element === undefined)) throw errUsage('--breakdown and --element go together: a snapshot is the indicator total, or one element of one breakdown.');
  const el = element === undefined ? null : String(element).trim();
  if (el !== null && !SYS_ID.test(el)) throw errUsage('--element must be the sys_id of a breakdown element; jsn pa snapshots list --indicator <indicator> --breakdown <breakdown> shows them.');
  return el;
}
function fieldsArg(fields) {
  const list = String(fields ?? 'number,name,short_description').split(',').map(f => f.trim()).filter(Boolean);
  if (!list.length || list.length > 10 || list.some(f => !/^[a-z0-9_]+(\.[a-z0-9_]+)*$/.test(f))) throw errUsage('--fields must be up to 10 comma-separated field names of the records\' table.');
  return list;
}

async function indicatorOf(sdk, input) {
  const ind = await resolve(sdk, 'indicators', input, 'type,frequency,cube,collect_records,override_periods,snapshot_periods');
  const [cube] = raw(ind.cube) ? await read(sdk, 'pa_cubes', `sys_id=${raw(ind.cube)}`, 'sys_id,name,facts_table', 1) : [];
  if (raw(ind.cube) && raw(cube?.sys_id) !== raw(ind.cube)) throw malformed(`indicator source ${raw(ind.cube)} did not read back`);
  return { row: ind, sys_id: raw(ind.sys_id), name: shown(ind.name), automated: raw(ind.type) === '1', collect_records: raw(ind.collect_records) === 'true',
    frequency: raw(ind.frequency), table: raw(cube?.facts_table) || null, source: cube ? { sys_id: raw(cube.sys_id), name: shown(cube.name) } : null };
}

// How many periods of snapshots the platform keeps for an indicator: its own override, else the global property's value
// for its frequency (daily; weekly; bi-weekly; four weeks; monthly; ...).
async function retentionOf(sdk) {
  const [prop] = await read(sdk, 'sys_properties', `name=${RETENTION_PROPERTY}`, 'sys_id,name,value', 1);
  const global = prop && raw(prop.name) === RETENTION_PROPERTY ? raw(prop.value).split(';').map(v => Number(v.trim())) : null;
  return ind => {
    if (raw(ind.row.override_periods) === 'true' && raw(ind.row.snapshot_periods) !== '') return { periods: Number(raw(ind.row.snapshot_periods)), from: 'indicator override' };
    const at = FREQUENCIES.indexOf(ind.frequency);
    return global && at >= 0 && Number.isFinite(global[at]) ? { periods: global[at], from: RETENTION_PROPERTY } : { periods: null, from: global ? 'unknown frequency' : `${RETENTION_PROPERTY} not readable` };
  };
}

async function breakdownOf(sdk, breakdown) {
  return breakdown === undefined ? null : await resolve(sdk, 'breakdowns', breakdown, 'type');
}
const kpiQuery = (indId, bd, el) => `indicator=${indId}^${bd ? `breakdown=${raw(bd.sys_id)}^element=${el}` : 'breakdownISEMPTY^elementISEMPTY'}^breakdown_level2ISEMPTY`;

// One snapshot: the indicator total or one element, on one date. Two rows for one KPI and date are an error, never a pick.
async function snapshotAt(sdk, ind, bd, el, date) {
  const rows = await read(sdk, 'pa_snapshots', `${kpiQuery(ind.sys_id, bd, el)}^start_at=${compact(date)}`, `${FIELDS},sys_ids`, 2);
  const what = `${ind.name}${bd ? ` / ${shown(bd.name)} = ${el}` : ''} on ${date}`;
  if (!rows.length) throw errNotFoundHint('Snapshot', what, !ind.automated || !ind.collect_records ? `"${ind.name}" does not collect records, so it has no snapshots.` : `List its dates: jsn pa snapshots list --indicator ${ind.sys_id}${bd ? ` --breakdown ${raw(bd.sys_id)} --element ${el}` : ''}`);
  if (rows.length > 1) throw malformed(`two snapshots for ${what}: ${rows.map(r => raw(r.sys_id)).join(', ')}`);
  const row = rows[0];
  if (raw(row.indicator) !== ind.sys_id || raw(row.start_at) !== compact(date) || raw(row.breakdown) !== (bd ? raw(bd.sys_id) : '') || raw(row.element) !== (el ?? '')) throw malformed(`asked for the snapshot of ${what}, got ${raw(row.sys_id)}`);
  return { ...record(row), ids: ids(row) };
}

// Records by sys_id from the facts table, a page at a time; ids that do not read back are deleted or hidden by ACLs.
async function recordsOf(sdk, table, list, fields) {
  const out = [];
  for (let i = 0; i < list.length; i += 100) {
    const page = list.slice(i, i + 100);
    const rows = await sdk.listStrict(table, params(`sys_idIN${page.join(',')}`, ['sys_id', ...fields].join(','), page.length + 1));
    if (rows.some(row => !row || !page.includes(raw(row.sys_id)))) throw malformed(`${table} returned a record that was not asked for`);
    out.push(...rows);
  }
  const byId = new Map(out.map(row => [raw(row.sys_id), row]));
  return list.map(id => byId.has(id) ? { sys_id: id, ...Object.fromEntries(fields.map(f => [f, shown(byId.get(id)[f]) || null])) } : { sys_id: id, unreadable: true });
}

// ---- Reads ----

export async function listSnapshots(sdk, { indicator, breakdown, element, from, to, ...page } = {}) {
  const bounds = pageArgs(page, 200);
  const el = elementArg({ breakdown, element });
  const start = dateArg(from, '--from'), end = dateArg(to, '--to');
  if (start && end && start > end) throw errUsage('--from must be on or before --to.');
  if (breakdown !== undefined && indicator === undefined) throw errUsage('--breakdown needs --indicator.');
  const ind = indicator === undefined ? null : await indicatorOf(sdk, indicator);
  const bd = await breakdownOf(sdk, breakdown);
  const query = [ind && `indicator=${ind.sys_id}`, bd && `breakdown=${raw(bd.sys_id)}^element=${el}`, start && `start_at>=${compact(start)}`, end && `start_at<=${compact(end)}`, 'ORDERBYDESCstart_at^ORDERBYsys_id'].filter(Boolean).join('^');
  const rows = await read(sdk, 'pa_snapshots', query, FIELDS, bounds.limit + 1, bounds.offset);
  const snapshots = rows.slice(0, bounds.limit).map(record);
  const outside = s => (ind && s.indicator?.sys_id !== ind.sys_id) || (bd && (s.breakdown?.sys_id !== raw(bd.sys_id) || s.element?.sys_id !== el)) || (start && s.date < start) || (end && s.date > end);
  if (snapshots.some(outside)) throw malformed('pa_snapshots returned a snapshot outside the filter');
  return { ...(ind ? { indicator: { sys_id: ind.sys_id, name: ind.name, collect_records: ind.collect_records } } : {}), count: snapshots.length, snapshots,
    pagination: { limit: bounds.limit, offset: bounds.offset, has_more: rows.length > bounds.limit, ...(rows.length > bounds.limit ? { next_offset: bounds.offset + bounds.limit } : {}) },
    ...(ind && !ind.collect_records ? { warnings: [`"${ind.name}" does not collect records now, so no new snapshots are made.`] } : {}) };
}

export async function showSnapshot(sdk, input) {
  const id = String(input ?? '').trim();
  if (!SYS_ID.test(id)) throw errUsage('The snapshot must be a pa_snapshots sys_id, from jsn pa snapshots list.');
  const [row] = await read(sdk, 'pa_snapshots', `sys_id=${id}`, `${FIELDS},sys_ids`, 1);
  if (!row) throw errNotFoundHint('Snapshot', id, 'List them: jsn pa snapshots list --indicator <indicator>');
  if (raw(row.sys_id) !== id) throw malformed(`asked for snapshot ${id}, got ${raw(row.sys_id)}`);
  const snap = record(row), list = ids(row);
  const ind = snap.indicator ? await indicatorOf(sdk, snap.indicator.sys_id) : null;
  const retention = ind ? (await retentionOf(sdk))(ind) : null;
  return { ...snap, records: list.length, table: ind?.table ?? null, source: ind?.source ?? null, frequency: ind ? CHOICES.frequency[ind.frequency] ?? null : null, retention, first_ids: list.slice(0, 20) };
}

export async function snapshotRecords(sdk, { indicator, date, breakdown, element, fields, ...page }) {
  const bounds = pageArgs(page, 200);
  const el = elementArg({ breakdown, element });
  const at = dateArg(date, '--date');
  if (!at) throw errUsage('--date is required: the date of the score, as YYYY-MM-DD.');
  const cols = fieldsArg(fields);
  const ind = await indicatorOf(sdk, indicator);
  if (!ind.table) throw errUsage(`"${ind.name}" has no indicator source, so it has no records.`);
  const bd = await breakdownOf(sdk, breakdown);
  const snap = await snapshotAt(sdk, ind, bd, el, at);
  const slice = snap.ids.slice(bounds.offset, bounds.offset + bounds.limit);
  const records = await recordsOf(sdk, ind.table, slice, cols);
  const unreadable = records.filter(r => r.unreadable).length;
  return { snapshot: { sys_id: snap.sys_id, date: snap.date, indicator: { sys_id: ind.sys_id, name: ind.name }, breakdown: snap.breakdown, element: snap.element }, table: ind.table, total: snap.ids.length, count: records.length, records,
    pagination: { limit: bounds.limit, offset: bounds.offset, has_more: bounds.offset + bounds.limit < snap.ids.length, ...(bounds.offset + bounds.limit < snap.ids.length ? { next_offset: bounds.offset + bounds.limit } : {}) },
    ...(unreadable ? { warnings: [`${unreadable} record(s) did not read back from ${ind.table}: deleted since, or hidden from this user.`] } : {}) };
}

export async function compareSnapshots(sdk, { indicator, from, to, breakdown, element, fields, limit = 20 }) {
  pageArgs({ limit }, 200);
  const el = elementArg({ breakdown, element });
  const first = dateArg(from, '--from'), second = dateArg(to, '--to');
  if (!first || !second) throw errUsage('--from and --to are both required: the two score dates to compare, as YYYY-MM-DD.');
  if (first > second) throw errUsage('--from must be on or before --to, as KPI Details compares them.');
  const cols = fieldsArg(fields);
  const ind = await indicatorOf(sdk, indicator);
  if (!ind.table) throw errUsage(`"${ind.name}" has no indicator source, so it has no records.`);
  const bd = await breakdownOf(sdk, breakdown);
  const a = await snapshotAt(sdk, ind, bd, el, first), b = await snapshotAt(sdk, ind, bd, el, second);
  const inB = new Set(b.ids), inA = new Set(a.ids);
  const movedOut = a.ids.filter(id => !inB.has(id)), movedIn = b.ids.filter(id => !inA.has(id)), shared = a.ids.filter(id => inB.has(id)).length;
  const part = async list => ({ count: list.length, records: await recordsOf(sdk, ind.table, list.slice(0, limit), cols), more: list.length > limit });
  return { indicator: { sys_id: ind.sys_id, name: ind.name }, breakdown: a.breakdown, element: a.element, table: ind.table,
    from: { date: first, snapshot: a.sys_id, records: a.ids.length }, to: { date: second, snapshot: b.sys_id, records: b.ids.length },
    moved_out: await part(movedOut), shared, moved_in: await part(movedIn) };
}

// ---- Clean ----

export const MAX_CLEAN_RUN = MAX_CLEAN;

export async function planClean(sdk, { before, indicator, limit = 100 }) {
  const cut = dateArg(before, '--before');
  if (!cut) throw errUsage('--before is required: snapshots dated before this day (YYYY-MM-DD) are deleted.');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_CLEAN) throw errUsage(`--limit must be a whole number from 1 to ${MAX_CLEAN}: the most snapshots one run may delete.`);
  const ind = indicator === undefined ? null : await indicatorOf(sdk, indicator);
  const query = `start_at<${compact(cut)}${ind ? `^indicator=${ind.sys_id}` : ''}`;
  const stats = await sdk.aggregate('pa_snapshots', { query, groupBy: ['indicator'], minimumFields: ['start_at'], maximumFields: ['start_at'] });
  const groups = Array.isArray(stats) ? stats : stats?.groups;
  if (!Array.isArray(groups)) throw malformed('pa_snapshots stats had no groups');
  const byInd = groups.map(g => ({ indicator: String(g?.groupby_fields?.[0]?.value ?? ''), count: Number(g?.stats?.count), oldest: day(g?.stats?.min?.start_at), newest: day(g?.stats?.max?.start_at) }));
  if (byInd.some(g => !Number.isSafeInteger(g.count) || g.count < 0 || (ind && g.indicator !== ind.sys_id))) throw malformed('pa_snapshots stats were not counts by indicator');
  const total = byInd.reduce((sum, g) => sum + g.count, 0);
  const named = byInd.map(g => g.indicator).filter(id => SYS_ID.test(id));
  const inds = named.length ? await read(sdk, 'pa_indicators', `sys_idIN${named.join(',')}`, 'sys_id,name,frequency,override_periods,snapshot_periods', named.length) : [];
  const keep = await retentionOf(sdk);
  const indicators = byInd.sort((x, y) => y.count - x.count).map(g => {
    const row = inds.find(r => raw(r.sys_id) === g.indicator);
    return { ...g, name: row ? shown(row.name) : null, retention: row ? keep({ row, frequency: raw(row.frequency) }) : null };
  });
  return { before: cut, query, ...(ind ? { indicator: { sys_id: ind.sys_id, name: ind.name } } : {}), total, limit, over_limit: total > limit, indicators };
}

export async function applyClean(sdk, plan) {
  if (plan.over_limit) throw errUsage(`${plan.total} snapshots match, more than --limit ${plan.limit}; raise --limit or narrow with --before or --indicator. Nothing was deleted.`);
  const rows = await read(sdk, 'pa_snapshots', `${plan.query}^ORDERBYstart_at^ORDERBYsys_id`, 'sys_id,indicator,start_at', plan.limit + 1);
  if (rows.length > plan.limit) throw errUsage(`More than --limit ${plan.limit} snapshots match now; preview again. Nothing was deleted.`);
  if (rows.some(row => raw(row.start_at) >= compact(plan.before) || (plan.indicator && raw(row.indicator) !== plan.indicator.sys_id))) throw malformed('pa_snapshots returned a snapshot outside the filter');
  const deleted = [], failed = [];
  for (const row of rows) {
    try { await sdk.delete('pa_snapshots', raw(row.sys_id)); deleted.push(raw(row.sys_id)); }
    catch (error) { failed.push({ sys_id: raw(row.sys_id), error: error.message }); if (error.status === 403 || error.status === 401) break; }
  }
  const left = await sdk.aggregateCount('pa_snapshots', plan.query, { strict: true });
  const ok = !failed.length && deleted.length === rows.length && left === 0;
  return { ...plan, dry_run: false, deleted: deleted.length, deleted_ids: deleted, failed, remaining: left, ok };
}

// ---- Human output ----

const kpiName = s => `${s.indicator?.name ?? s.indicator?.sys_id ?? '?'}${s.breakdown ? ` / ${s.breakdown.name} = ${s.element?.name ?? s.element?.sys_id}` : ''}${s.breakdown_level2 ? ` / ${s.breakdown_level2.name} = ${s.element_level2?.name}` : ''}`;
const more = data => data.pagination?.has_more ? `\n(more: --offset ${data.pagination.next_offset})` : '';
const warn = data => data.warnings?.length ? `\n${data.warnings.map(w => `Warning: ${w}`).join('\n')}` : '';
const recLine = (r, fields) => r.unreadable ? `  ${r.sys_id}  (not readable: deleted or hidden)` : `  ${r.sys_id}  ${fields.map(f => r[f]).filter(Boolean).join('  ')}`;
const fieldsOf = records => Object.keys(records.find(r => !r.unreadable) || {}).filter(k => k !== 'sys_id');

export const formatSnapshots = d => (d.snapshots.length ? d.snapshots.map(s => `${s.date}  ${kpiName(s)}  [${s.sys_id}]`).join('\n') : 'No snapshots.') + more(d) + warn(d);

export const formatSnapshot = d => [`Snapshot of ${kpiName(d)} on ${d.date} [${d.sys_id}]`, `  ${d.records} record(s) from ${d.table ?? '?'}${d.source ? ` (source ${d.source.name})` : ''}; collected ${d.created ?? '?'} UTC by job ${d.job ?? '?'}`,
  `  Kept for ${d.retention?.periods ?? '?'} ${d.frequency ?? ''} period(s) (${d.retention?.from ?? 'unknown'})`, ...(d.first_ids.length ? [`  First ids: ${d.first_ids.join(', ')}${d.records > d.first_ids.length ? ', ...' : ''}`] : [])].join('\n');

export const formatRecords = d => [`${d.total} record(s) behind ${kpiName(d.snapshot)} on ${d.snapshot.date}, from ${d.table}:`, ...d.records.map(r => recLine(r, fieldsOf(d.records)))].join('\n') + more(d) + warn(d);

export function formatCompare(d) {
  const fields = fieldsOf([...d.moved_out.records, ...d.moved_in.records]);
  const block = (title, p) => [`${title}: ${p.count}`, ...p.records.map(r => recLine(r, fields)), ...(p.more ? [`  ... ${p.count - p.records.length} more; raise --limit`] : [])];
  return [`${kpiName(d)} (${d.table}): ${d.from.records} record(s) on ${d.from.date}, ${d.to.records} on ${d.to.date}`, ...block('Moved out (on the first date only)', d.moved_out), `Shared: ${d.shared}`, ...block('Moved in (on the second date only)', d.moved_in)].join('\n');
}

export function formatClean(d) {
  const head = d.dry_run === false ? `${d.ok ? 'Deleted' : 'Deleted only'} ${d.deleted} of ${d.total} snapshot(s) dated before ${d.before}; ${d.remaining} left.` : `Dry run: ${d.total} snapshot(s) dated before ${d.before}${d.indicator ? ` of ${d.indicator.name}` : ''} would be deleted; nothing written.${d.over_limit ? ` That is more than --limit ${d.limit}: ${d.total > MAX_CLEAN ? `more than one run may delete (${MAX_CLEAN}), so narrow it with an earlier --before or --indicator` : 'raise it or narrow the filter'}.` : ''}`;
  return [head, ...d.indicators.map(i => `  ${i.name ?? i.indicator}: ${i.count} (${i.oldest} to ${i.newest}); the platform keeps ${i.retention?.periods ?? '?'} period(s) (${i.retention?.from ?? 'indicator not readable'})`),
    ...(d.failed || []).map(f => `  Failed ${f.sys_id}: ${f.error}`)].join('\n');
}
