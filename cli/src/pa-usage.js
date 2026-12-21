// jsn pa usage and jsn pa cache: who looks at Performance Analytics indicators, and the score cache. Read-only.
// Usage is pa_indicator_aggregated_metrics, the per-indicator roll-up the daily "PA Indicator Aggregated Metrics Table
// Refresh" job writes and Usage Insights shows: views, unique users, last viewed, average load time, and whether
// collection is on. The score cache is pa_cached_scores: one row per indicator uuid (indicator[:breakdown:element]),
// date range and limit, with when its scores last changed. The platform offers no action to clear it, so jsn only reads it.
import { errUsage } from './errors.js';
import { SYS_ID, raw, shown, read, malformed, checkLimit, checkName, resolveOne } from './pa-health.js';

const MAX_METRICS = 5000;
const MAX_CACHE = 1000;
const SORTS = { views: 'views', users: 'unique_users', load: 'load_seconds' };
const METRIC_FIELDS = 'sys_id,indicator,views,unique_users,viewed,average_load_time_in_seconds,is_above_row_count_limit,is_data_collection_enabled,indicator_fact_table,data_source,sys_updated_on';
const num = value => { const n = Number(raw(value)); return raw(value) !== '' && Number.isFinite(n) ? n : null; };
const day = value => /^\d{8}$/.test(raw(value)) ? `${raw(value).slice(0, 4)}-${raw(value).slice(4, 6)}-${raw(value).slice(6, 8)}` : raw(value) || null;

function checkPage(limit, offset) {
  checkLimit(limit);
  if (!Number.isSafeInteger(offset) || offset < 0) throw errUsage('--offset must be a nonnegative integer.');
}

const metric = row => ({ sys_id: raw(row.sys_id), indicator: { sys_id: raw(row.indicator), name: shown(row.indicator) || raw(row.indicator) },
  views: num(row.views), unique_users: num(row.unique_users), last_viewed: raw(row.viewed) || null, load_seconds: num(row.average_load_time_in_seconds),
  collecting: raw(row.is_data_collection_enabled) === '1', above_row_limit: raw(row.is_above_row_count_limit) === 'true',
  facts_table: raw(row.indicator_fact_table) || null, source: shown(row.data_source) || null, refreshed: raw(row.sys_updated_on) || null });

export async function readUsage(sdk, { unused = false, sort = 'views', limit = 20, offset = 0 } = {}) {
  checkPage(limit, offset);
  if (!SORTS[sort]) throw errUsage('--sort must be views, users or load.');
  // Filters on the number fields are refused by their field ACLs, so the table is read whole and ranked here.
  const rows = await read(sdk, 'pa_indicator_aggregated_metrics', 'ORDERBYsys_id', METRIC_FIELDS, MAX_METRICS + 1);
  if (rows.length > MAX_METRICS) throw errUsage(`More than ${MAX_METRICS} indicator usage rows; usage was not ranked.`);
  // A row whose indicator was deleted since the last refresh has an empty reference until the next refresh drops it.
  const orphaned = rows.filter(row => !raw(row.indicator)).length;
  const all = rows.filter(row => raw(row.indicator)).map(metric);
  if (all.some(item => !SYS_ID.test(item.indicator.sys_id))) throw malformed('a pa_indicator_aggregated_metrics row has an indicator that is not a sys_id');
  // The number fields can have their own read ACLs (average load time does, with admin overrides off). A hidden value
  // comes back empty; ranking or judging by it would report every indicator as zero.
  const readable = { views: all.some(item => item.views !== null), unique_users: all.some(item => item.unique_users !== null), load_seconds: all.some(item => item.load_seconds !== null) };
  const hidden = { views: 'Views', unique_users: 'Unique users', load_seconds: 'Average load time' };
  const need = [SORTS[sort], ...unused ? ['views'] : []];
  for (const field of need) if (all.length && !readable[field]) throw errUsage(`${hidden[field]} is not readable by this user (the field has its own read ACL), so usage cannot be ${field === SORTS[sort] ? 'ranked by it' : 'judged unused'}.`);
  const collecting = all.filter(item => item.collecting);
  const unviewed = collecting.filter(item => item.views === 0);
  const pool = unused ? unviewed : all;
  const key = SORTS[sort];
  const ranked = [...pool].sort((a, b) => (b[key] ?? -1) - (a[key] ?? -1) || a.indicator.name.localeCompare(b.indicator.name));
  const page = ranked.slice(offset, offset + limit);
  const refreshed = all.reduce((latest, item) => item.refreshed && item.refreshed > latest ? item.refreshed : latest, '');
  return { unused, sort, load_readable: readable.load_seconds, indicators: all.length, orphaned, collecting: collecting.length, collected_unviewed: readable.views ? unviewed.length : null, refreshed: refreshed || null,
    items: page, count: page.length, pagination: { limit, offset, has_more: ranked.length > offset + limit, next_offset: ranked.length > offset + limit ? offset + limit : null },
    ...(all.length ? {} : { visibility: 'No readable indicator usage rows. The refresh job may not have run, or ACLs hide them.' }) };
}

export async function readCache(sdk, { indicator } = {}) {
  const target = indicator === undefined ? null : await resolveOne(sdk, 'pa_indicators', checkName(indicator, '--indicator'), '--indicator', 'indicator');
  const query = [target && `uuidSTARTSWITH${raw(target.sys_id)}`, 'ORDERBYDESCsys_updated_on^ORDERBYsys_id'].filter(Boolean).join('^');
  const rows = await read(sdk, 'pa_cached_scores', query, 'sys_id,uuid,from,to,limit,scores_modified_at,sys_updated_on', MAX_CACHE + 1);
  const entries = rows.slice(0, MAX_CACHE).map(row => {
    const [ind, breakdown, element, breakdown2, element2] = raw(row.uuid).split(':');
    return { sys_id: raw(row.sys_id), uuid: raw(row.uuid), indicator: ind || null, breakdown: breakdown || null, element: element || null,
      ...(breakdown2 ? { breakdown_level2: breakdown2, element_level2: element2 || null } : {}),
      from: day(row.from), to: day(row.to), limit: num(row.limit), scores_changed: raw(row.scores_modified_at) || null, cached: raw(row.sys_updated_on) || null };
  });
  if (target && entries.some(entry => entry.indicator !== raw(target.sys_id))) throw malformed('pa_cached_scores returned an entry of another indicator');
  // An entry whose scores changed before the indicator's latest score change holds older scores than the indicator now has.
  const ids = [...new Set(entries.map(entry => entry.indicator).filter(id => SYS_ID.test(id)))];
  const indicators = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    for (const row of await read(sdk, 'pa_indicators', `sys_idIN${chunk.join(',')}`, 'sys_id,name,scores_modified_at', chunk.length + 1)) {
      if (!chunk.includes(raw(row.sys_id))) throw malformed('pa_indicators returned an indicator that was not asked for');
      indicators.set(raw(row.sys_id), { name: shown(row.name), scores_modified_at: raw(row.scores_modified_at) || null });
    }
  }
  for (const entry of entries) {
    const ind = indicators.get(entry.indicator);
    entry.indicator_name = ind?.name || null;
    // Unknown (null) when either side has no time: a deleted indicator, or a scores_modified_at that is empty or hidden.
    entry.older_than_scores = ind?.scores_modified_at && entry.scores_changed ? entry.scores_changed < ind.scores_modified_at : null;
  }
  let single = null;
  try { single = await sdk.aggregateCount('pa_dm_single_score_cache', '', { strict: true }); } catch (error) { if (![400, 403, 404].includes(error.status)) throw error; }
  return { ...(target ? { indicator: { sys_id: raw(target.sys_id), name: shown(target.name) } } : {}), entries, count: entries.length, more: rows.length > MAX_CACHE,
    older_than_scores: entries.filter(entry => entry.older_than_scores === true).length, age_unknown: entries.filter(entry => entry.older_than_scores === null).length, single_score_rows: single };
}

// --- human output ---

export function formatUsage(data) {
  if (data.visibility) return data.visibility;
  const head = `${data.indicators} indicator(s) with usage, ${data.collecting} collecting, ${data.collected_unviewed ?? 'unknown (views hidden)'} collecting but never viewed; refreshed ${data.refreshed || 'never'} UTC.${data.orphaned ? ` ${data.orphaned} row(s) name a deleted indicator and wait for the next refresh.` : ''}`;
  const title = data.unused ? 'Collecting but never viewed:' : `By ${data.sort}:`;
  return [head, ...data.load_readable || !data.indicators ? [] : ['Average load time is not readable by this user.'], '', title, ...data.items.map(i => `  ${i.indicator.name}: ${i.views ?? '?'} view(s), ${i.unique_users ?? '?'} user(s)${i.load_seconds === null ? '' : `, ${i.load_seconds}s load`}${i.last_viewed ? `, last viewed ${i.last_viewed}` : ''}${i.collecting ? '' : ' [collection off]'}${i.above_row_limit ? ' [above row limit]' : ''}`),
    ...data.pagination.has_more ? [`  ... more: --offset ${data.pagination.next_offset}`] : []].join('\n');
}

export function formatCache(data) {
  const lines = [`${data.count}${data.more ? '+' : ''} cached score set(s)${data.indicator ? ` for ${data.indicator.name}` : ''}, ${data.older_than_scores} older than their indicator's latest scores${data.age_unknown ? `, ${data.age_unknown} of unknown age (no score change time to compare)` : ''}; ${data.single_score_rows ?? '?'} single-score row(s).`];
  for (const e of data.entries) lines.push(`  ${e.indicator_name || e.indicator}${e.breakdown ? ` by ${e.breakdown}:${e.element}` : ''}: ${e.from} to ${e.to}, limit ${e.limit ?? '?'}, scores changed ${e.scores_changed || '?'} UTC${e.older_than_scores ? ' [older than the indicator\'s scores]' : e.older_than_scores === null ? ' [age unknown]' : ''}`);
  return lines.join('\n');
}
