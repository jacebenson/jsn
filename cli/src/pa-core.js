// jsn pa: Performance Analytics indicators, indicator sources, breakdowns, breakdown sources, data collection jobs and
// their logs, scores, targets and thresholds. Configuration is read through the Table API; scores through the PA
// Scorecards API (/api/now/pa/scorecards), which applies the indicator's frequency, aggregates and formulas as the
// platform's own widgets do. pa_scores_l1 and pa_scores_l2 key rows by integer ids, so only the audit reads them, and
// only through the Stats API. Joins use raw sys_ids; every list is bounded and says when a bound cut it.
import { AppError, CodeAPI, CodeAmbiguous, errNotFoundHint, errUsage } from './errors.js';

export const SYS_ID = /^[0-9a-f]{32}$/;
export const raw = value => String((value && typeof value === 'object' ? value.value : value) ?? '');
export const shown = value => String((value && typeof value === 'object' ? value.display_value ?? value.value : value) ?? '');
export const malformed = detail => new AppError(CodeAPI, `Malformed Performance Analytics response: ${detail}.`);
const ref = value => raw(value) ? { sys_id: raw(value), name: shown(value) } : null;
const bool = value => raw(value) === 'true';
const num = value => raw(value) === '' ? null : Number(raw(value));
// Integer Date fields (target_at, score_fixed_start) hold yyyymmdd.
const isoDay = value => /^\d{8}$/.test(raw(value)) ? `${raw(value).slice(0, 4)}-${raw(value).slice(4, 6)}-${raw(value).slice(6, 8)}` : raw(value) || null;

// Stored choice values, from sys_choice on pa_indicators, pa_breakdowns, pa_job_indicators, pa_job_logs, sysauto and sysauto_pa.
export const CHOICES = {
  type: { 1: 'automated', 2: 'formula', 3: 'manual', 4: 'external' },
  frequency: { 10: 'daily', 20: 'weekly', 30: 'bi-weekly', 35: '4-weeks', 40: 'monthly', 50: 'bi-monthly', 60: 'quarterly', 65: 'fiscal quarterly', 70: '6-months', 80: 'yearly', 85: 'fiscal yearly' },
  aggregate: { 1: 'count', 2: 'sum', 3: 'average', 4: 'minimum', 5: 'maximum', 6: 'count distinct' },
  direction: { 1: 'none', 2: 'minimize', 3: 'maximize' },
  breakdown_type: { 1: 'automated', 2: 'manual', 3: 'external' },
  job_collect: { 1: 'all breakdowns', 2: 'exclude these breakdowns', 3: 'no breakdowns' },
  log_state: { collecting: 'collecting', collected_ok: 'collected', collected_warning: 'collected with warnings', collected_error: 'collected with errors' },
  run_type: { daily: 'daily', weekly: 'weekly', monthly: 'monthly', periodically: 'periodically', once: 'once', on_demand: 'on demand', business_calendar_start: 'business calendar entry start', business_calendar_end: 'business calendar entry end', week_in_month: 'week in month', day_and_month_in_year: 'day and month in year', day_week_month_year: 'day in week in month in year' },
  log_level: { 0: 'info', 1: 'warning', 2: 'error' },
};
export const choice = (map, value) => map[raw(value)] ?? (raw(value) || null);
export const choiceValue = (map, label, flag) => {
  const want = String(label ?? '').trim().toLowerCase();
  const hit = Object.entries(map).find(([value, name]) => name === want || value === want);
  if (!hit) throw errUsage(`${flag} must be one of: ${Object.values(map).join(', ')}.`);
  return hit[0];
};

export const params = (query, fields, limit, offset = 0) => new URLSearchParams({ sysparm_query: query, sysparm_fields: fields, sysparm_limit: String(limit), ...(offset ? { sysparm_offset: String(offset) } : {}), sysparm_display_value: 'all' });

export async function read(sdk, table, query, fields, limit, offset = 0) {
  const rows = await sdk.listStrict(table, params(query, fields, limit, offset));
  if (rows.some(row => !row || typeof row !== 'object' || !SYS_ID.test(raw(row.sys_id)))) throw malformed(`a ${table} row has no sys_id`);
  return rows;
}

// Child rows of the records asked for, bounded; a row pointing anywhere else is malformed, not dropped.
export async function children(sdk, table, field, ids, fields, limit = 1000, extra = '') {
  if (!ids.length) return { rows: [], partial: false };
  const rows = await read(sdk, table, `${field}IN${ids.join(',')}${extra}`, `sys_id,${field},${fields}`, limit + 1);
  if (rows.some(row => !ids.includes(raw(row[field])))) throw malformed(`a ${table} row points at a record that was not asked for`);
  return { rows: rows.slice(0, limit), partial: rows.length > limit };
}

export function nameArg(value, what) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > 200 || /[\^\p{Cc}]/u.test(text)) throw errUsage(`${what} must be a name or sys_id of at most 200 characters, without ^ or line breaks.`);
  return text;
}

export function pageArgs({ limit = 20, offset = 0 } = {}, max = 100) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > max) throw errUsage(`--limit must be an integer from 1 to ${max}.`);
  if (!Number.isSafeInteger(offset) || offset < 0) throw errUsage('--offset must be a whole number.');
  return { limit, offset };
}

// What each noun reads: its table, the field that names it, and how the CLI refers to it.
export const KINDS = {
  indicators: { table: 'pa_indicators', what: 'Indicator', name: 'name' },
  sources: { table: 'pa_cubes', what: 'Indicator source', name: 'name' },
  breakdowns: { table: 'pa_breakdowns', what: 'Breakdown', name: 'name' },
  'breakdown-sources': { table: 'pa_dimensions', what: 'Breakdown source', name: 'name' },
  jobs: { table: 'sysauto_pa', what: 'Data collection job', name: 'name' },
};

/** One record by sys_id or exact name; several with the name is ambiguous, never a guess. */
export async function resolve(sdk, kind, input, fields) {
  const spec = KINDS[kind];
  const text = nameArg(input, `The ${spec.what.toLowerCase()}`);
  const bySysId = SYS_ID.test(text);
  const rows = await read(sdk, spec.table, bySysId ? `sys_id=${text}` : `${spec.name}=${text}`, `sys_id,${spec.name},${fields}`, 6);
  if (!rows.length) throw errNotFoundHint(spec.what, text, `Find it: jsn pa ${kind} list --name "<part of the name>"`);
  if (rows.length > 1) throw new AppError(CodeAmbiguous, `${rows.length > 5 ? 'More than 5' : rows.length} ${spec.what.toLowerCase()} records are named "${text}": ${rows.slice(0, 5).map(row => raw(row.sys_id)).join(', ')}.`, 'Give the sys_id.');
  const row = rows[0];
  if (bySysId ? raw(row.sys_id) !== text : shown(row[spec.name]).trim().toLowerCase() !== text.toLowerCase()) throw malformed(`asked for ${spec.what.toLowerCase()} ${text}, got ${shown(row[spec.name]) || raw(row.sys_id)}`);
  return row;
}

function listQuery(base, { name, query }) {
  const parts = [base];
  if (name !== undefined) parts.push(`nameLIKE${nameArg(name, '--name')}`);
  if (query !== undefined) {
    if (typeof query !== 'string' || /[\r\n]/.test(query)) throw errUsage('--query must be an encoded query on one line.');
    if (query.trim()) parts.push(query.trim());
  }
  return parts.filter(Boolean).join('^');
}

async function listed(sdk, table, query, fields, page) {
  const rows = await read(sdk, table, `${query}${query ? '^' : ''}ORDERBYname`, fields, page.limit + 1, page.offset);
  return { rows: rows.slice(0, page.limit), pagination: { limit: page.limit, offset: page.offset, has_more: rows.length > page.limit, ...(rows.length > page.limit ? { next_offset: page.offset + page.limit } : {}) } };
}

// A mapping on a table covers the tables that extend it (Assigned To on task maps incident), so a facts table's
// mappings are looked up along its ancestry. Database views have no parent.
export async function ancestry(sdk, tables) {
  const names = [...new Set(tables.filter(Boolean))];
  const chains = new Map(names.map(name => [name, [name]]));
  if (!names.length) return chains;
  const rows = await read(sdk, 'sys_db_object', `nameIN${names.join(',')}`, 'sys_id,name,super_class', names.length + 1);
  const byId = new Map(), parentOf = new Map();
  const note = row => { byId.set(raw(row.sys_id), raw(row.name)); parentOf.set(raw(row.name), raw(row.super_class)); };
  rows.forEach(note);
  for (let depth = 0; depth < 12; depth++) {
    const wanted = [...new Set([...parentOf.values()].filter(id => id && !byId.has(id)))];
    if (!wanted.length) break;
    (await read(sdk, 'sys_db_object', `sys_idIN${wanted.join(',')}`, 'sys_id,name,super_class', wanted.length)).forEach(note);
  }
  for (const [name, chain] of chains) {
    for (let at = name, depth = 0; depth < 12; depth++) {
      const up = byId.get(parentOf.get(at));
      if (!up || chain.includes(up)) break;
      chain.push(up); at = up;
    }
  }
  return chains;
}

// ---- Scores, through the Scorecards API ----

const DATE = /^\d{4}-\d{2}-\d{2}$/;
export function dateArg(value, flag) {
  if (value === undefined) return undefined;
  const text = String(value).trim();
  if (!DATE.test(text) || Number.isNaN(Date.parse(`${text}T00:00:00Z`)) || new Date(`${text}T00:00:00Z`).toISOString().slice(0, 10) !== text) throw errUsage(`${flag} must be a date as YYYY-MM-DD.`);
  return text;
}

function card(row, indicatorId) {
  if (!row || typeof row !== 'object' || raw(row.indicator) !== indicatorId) throw malformed(`a scorecard is not for indicator ${indicatorId}`);
  if (row.scores !== undefined && (!Array.isArray(row.scores) || row.scores.some(score => !score || !DATE.test(String(score.start_at)) || (score.value !== null && typeof score.value !== 'number')))) throw malformed('a scorecard has malformed scores');
  const scores = (row.scores || []).filter(score => score.value !== null).map(score => ({ date: score.start_at, value: score.value })).sort((a, b) => a.date.localeCompare(b.date));
  return {
    uuid: String(row.uuid ?? ''), element: row.element ? ref(row.element) : null, breakdown: row.breakdown ? ref(row.breakdown) : null,
    value: typeof row.value === 'number' ? row.value : null, period: row.period ?? null, change: typeof row.change === 'number' ? row.change : null,
    change_percent: typeof row.changeperc === 'number' ? row.changeperc : null, unit: shown(row.unit) || null, frequency: row.frequency_label ?? null,
    direction: row.direction_label ?? null, target: typeof row.target === 'number' ? row.target : null, gap: typeof row.gap === 'number' ? row.gap : null, scores,
  };
}

/** Scorecards for one indicator: its total, one element (uuid indicator:breakdown:element), or every element of a breakdown. */
export async function scorecards(sdk, indicatorId, { breakdown, element, from, to, history = true, perPage = 100 } = {}) {
  const uuid = [indicatorId, ...(element ? [breakdown, element] : [])].join(':');
  const query = new URLSearchParams({ sysparm_uuid: uuid, sysparm_display: 'all', sysparm_include_scores: String(history) });
  if (from) query.set('sysparm_from', `${from}T00:00:00`);
  if (to) query.set('sysparm_to', `${to}T23:59:59`);
  if (breakdown && !element) { query.set('sysparm_breakdown', breakdown); query.set('sysparm_per_page', String(perPage)); }
  const body = await sdk.request(`${sdk.baseURL}/api/now/pa/scorecards?${query}`, { method: 'GET', readOnly: true });
  if (!body || typeof body !== 'object' || !Array.isArray(body.result)) throw malformed('the Scorecards API returned no result list');
  const cards = body.result.map(row => card(row, indicatorId));
  // The API returns at most sysparm_per_page elements; a full page means more may exist.
  if (breakdown && !element && cards.length >= perPage) cards.cut = true;
  return cards;
}

export async function readScores(sdk, { indicator, breakdown, element, from, to }) {
  const start = dateArg(from, '--from'), end = dateArg(to, '--to');
  if (start && end && start > end) throw errUsage('--from must be on or before --to.');
  if (element !== undefined && breakdown === undefined) throw errUsage('--element needs --breakdown.');
  if (element !== undefined && !SYS_ID.test(String(element).trim()) && String(element).trim() !== 'unmatched') throw errUsage('--element must be the sys_id of a breakdown element, or unmatched; jsn pa scores <indicator> --breakdown <breakdown> lists them.');
  const ind = await resolve(sdk, 'indicators', indicator, 'type,frequency');
  const id = raw(ind.sys_id);
  let bd = null;
  if (breakdown !== undefined) {
    bd = await resolve(sdk, 'breakdowns', breakdown, 'type');
    const [link] = await read(sdk, 'pa_indicator_breakdowns', `indicator=${id}^breakdown=${raw(bd.sys_id)}`, 'sys_id,indicator,breakdown', 1);
    if (!link && raw(ind.type) !== '2') throw errUsage(`Breakdown "${shown(bd.name)}" is not assigned to indicator "${shown(ind.name)}", so it has no scores by element.`);
  }
  const cards = await scorecards(sdk, id, { breakdown: bd && raw(bd.sys_id), element: element && String(element).trim(), from: start, to: end });
  return {
    indicator: { sys_id: id, name: shown(ind.name), type: choice(CHOICES.type, ind.type), frequency: choice(CHOICES.frequency, ind.frequency) },
    breakdown: bd && { sys_id: raw(bd.sys_id), name: shown(bd.name) }, element: element ? String(element).trim() : null, from: start ?? null, to: end ?? null,
    scorecards: cards,
    ...(cards.cut ? { pagination: { limit: 100, has_more: true }, warnings: ['The Scorecards API returns at most 100 elements of a breakdown; more may exist. Read one with --element.'] } : {}),
  };
}

// ---- Indicators ----

const IND_FIELDS = 'name,type,frequency,cube,aggregate,field,unit,direction';
const IND_SHOW = `${IND_FIELDS},conditions,formula,precision,collect_records,scripted,script,description,key,value_when_nil,calendar,sys_scope,id`;

async function jobsFor(sdk, indicatorIds) {
  const links = await children(sdk, 'pa_job_indicators', 'indicator', indicatorIds, 'job,collect,collect_indicator,active', 2000);
  const jobIds = [...new Set(links.rows.map(row => raw(row.job)).filter(Boolean))];
  const jobs = jobIds.length ? await read(sdk, 'sysauto_pa', `sys_idIN${jobIds.join(',')}`, 'sys_id,name,active,run_type', jobIds.length) : [];
  const byId = new Map(jobs.map(job => [raw(job.sys_id), job]));
  const of = indicatorId => links.rows.filter(row => raw(row.indicator) === indicatorId).map(row => {
    const job = byId.get(raw(row.job));
    return { sys_id: raw(row.job), name: job ? shown(job.name) : shown(row.job), job_active: job ? bool(job.active) : null, run_type: job ? choice(CHOICES.run_type, job.run_type) : null,
      link: raw(row.sys_id), active: raw(row.active) !== 'false', collect_indicator: raw(row.collect_indicator) !== 'false', collect: choice(CHOICES.job_collect, row.collect) };
  });
  return { of, partial: links.partial };
}

const indicatorRecord = (row, source) => ({
  sys_id: raw(row.sys_id), name: shown(row.name), type: choice(CHOICES.type, row.type), frequency: choice(CHOICES.frequency, row.frequency),
  source: source ? { sys_id: raw(source.sys_id), name: shown(source.name), facts_table: raw(source.facts_table) } : ref(row.cube),
  aggregate: raw(row.type) === '1' ? choice(CHOICES.aggregate, row.aggregate) : null, field: raw(row.type) === '1' && raw(row.aggregate) !== '1' && raw(row.field) || null, unit: shown(row.unit) || null, direction: choice(CHOICES.direction, row.direction),
});

export async function listIndicators(sdk, { type, source, name, query, scores = false, ...page } = {}) {
  const bounds = pageArgs(page, scores ? 50 : 100);
  const extra = listQuery('', { name, query });
  const filters = [];
  if (type !== undefined) filters.push(`type=${choiceValue(CHOICES.type, type, '--type')}`);
  if (source !== undefined) filters.push(`cube=${raw((await resolve(sdk, 'sources', source, 'facts_table')).sys_id)}`);
  const { rows, pagination } = await listed(sdk, 'pa_indicators', [...filters, extra].filter(Boolean).join('^'), `sys_id,${IND_FIELDS}`, bounds);
  const ids = rows.map(row => raw(row.sys_id));
  const cubeIds = [...new Set(rows.map(row => raw(row.cube)).filter(Boolean))];
  const cubes = new Map((cubeIds.length ? await read(sdk, 'pa_cubes', `sys_idIN${cubeIds.join(',')}`, 'sys_id,name,facts_table', cubeIds.length) : []).map(cube => [raw(cube.sys_id), cube]));
  const jobs = await jobsFor(sdk, ids);
  const links = await children(sdk, 'pa_indicator_breakdowns', 'indicator', ids, 'breakdown', 2000);
  const records = rows.map(row => ({ ...indicatorRecord(row, cubes.get(raw(row.cube))), breakdowns: links.rows.filter(link => raw(link.indicator) === raw(row.sys_id)).map(link => shown(link.breakdown)),
    jobs: jobs.of(raw(row.sys_id)).map(job => ({ sys_id: job.sys_id, name: job.name, active: job.job_active && job.active })) }));
  const failed = [];
  if (scores) {
    for (let i = 0; i < records.length; i += 5) {
      await Promise.all(records.slice(i, i + 5).map(async record => {
        try {
          const [latest] = await scorecards(sdk, record.sys_id, { history: false });
          record.latest = latest ? { value: latest.value, period: latest.period, change: latest.change, change_percent: latest.change_percent } : null;
        } catch (error) { record.latest = null; failed.push(`${record.name}: ${error.message}`); }
      }));
    }
  }
  const warnings = [...(jobs.partial ? ['More than 2000 job links; some jobs are not listed.'] : []), ...(links.partial ? ['More than 2000 breakdown links; some breakdowns are not listed.'] : []),
    ...failed.map(why => `Latest score not read for ${why}`)];
  return { count: records.length, records, pagination, ...(warnings.length ? { warnings } : {}) };
}

// The formula field stores each contributing indicator as [[sys_id]] or {{sys_id}}, with " / breakdown / element" or
// " / time series" after it when it names one; the form shows names, and a name may follow "> breakdown = element".
export function formulaRefs(formula) {
  return [...String(formula || '').matchAll(/(?:\[\[|\{\{)([^\]}]*)(?:\]\]|\}\})/g)].map(match => match[1].split(/[/>]/)[0].trim());
}

async function latestLogs(sdk, jobIds) {
  const out = new Map();
  for (let i = 0; i < jobIds.length; i += 5) {
    await Promise.all(jobIds.slice(i, i + 5).map(async id => {
      const [log] = await read(sdk, 'pa_job_logs', `job=${id}^ORDERBYDESCsys_created_on`, 'sys_id,job,state,sys_created_on,completed,inserts,updates,deletes,errors,warnings', 1);
      if (log && raw(log.job) !== id) throw malformed(`a job log is not for job ${id}`);
      out.set(id, log ? logRecord(log) : null);
    }));
  }
  return out;
}

const logRecord = log => ({ sys_id: raw(log.sys_id), state: choice(CHOICES.log_state, log.state), started: raw(log.sys_created_on) || null, completed: raw(log.completed) || null,
  inserts: num(log.inserts), updates: num(log.updates), deletes: num(log.deletes), errors: num(log.errors), warnings: num(log.warnings) });

export async function showIndicator(sdk, input) {
  const row = await resolve(sdk, 'indicators', input, IND_SHOW);
  const id = raw(row.sys_id);
  const [source] = raw(row.cube) ? await read(sdk, 'pa_cubes', `sys_id=${raw(row.cube)}`, 'sys_id,name,facts_table,conditions,frequency', 1) : [];
  if (raw(row.cube) && raw(source?.sys_id) !== raw(row.cube)) throw malformed(`indicator source ${raw(row.cube)} did not read back`);
  const table = source ? raw(source.facts_table) : '';
  const links = await children(sdk, 'pa_indicator_breakdowns', 'indicator', [id], 'breakdown,display,order', 200);
  const bdIds = links.rows.map(link => raw(link.breakdown));
  const bds = new Map((bdIds.length ? await read(sdk, 'pa_breakdowns', `sys_idIN${bdIds.join(',')}`, 'sys_id,name,type,dimension', bdIds.length) : []).map(bd => [raw(bd.sys_id), bd]));
  const chain = table ? (await ancestry(sdk, [table])).get(table) : [];
  const maps = table && bdIds.length ? (await children(sdk, 'pa_breakdown_mappings', 'breakdown', bdIds, 'facts_table,field,scripted', 500, `^facts_tableIN${chain.join(',')}`)).rows : [];
  const jobs = (await jobsFor(sdk, [id])).of(id);
  const logs = await latestLogs(sdk, [...new Set(jobs.map(job => job.sys_id))]);
  const refs = raw(row.type) === '2' ? [...new Set(formulaRefs(raw(row.formula)))] : [];
  const known = refs.filter(r => SYS_ID.test(r));
  const found = new Map((known.length ? await read(sdk, 'pa_indicators', `sys_idIN${known.join(',')}`, 'sys_id,name,type', known.length) : []).map(ind => [raw(ind.sys_id), ind]));
  const targets = await read(sdk, 'pa_targets', `indicator=${id}`, 'sys_id,indicator,display_name,breakdown,element,active', 51);
  const thresholds = await read(sdk, 'pa_thresholds', `indicator=${id}`, 'sys_id,indicator,condition,value,breakdown,element,active', 51);
  let latest = null, scoreError = null;
  try { [latest] = await scorecards(sdk, id); } catch (error) { scoreError = error.message; }
  return {
    indicator: { ...indicatorRecord(row, source), conditions: raw(row.conditions) || null, formula: raw(row.formula) || null, precision: num(row.precision), collect_records: bool(row.collect_records),
      scripted: bool(row.scripted), script: ref(row.script), key: bool(row.key), description: shown(row.description) || null, scope: ref(row.sys_scope) },
    source: source ? { sys_id: raw(source.sys_id), name: shown(source.name), facts_table: table, conditions: raw(source.conditions) || null, frequency: choice(CHOICES.frequency, source.frequency) } : null,
    breakdowns: links.rows.map(link => {
      const bd = bds.get(raw(link.breakdown));
      const type = bd ? choice(CHOICES.breakdown_type, bd.type) : null;
      return { sys_id: raw(link.breakdown), name: shown(link.breakdown), type, display: raw(link.display) !== 'false',
        mapped: !table || type === 'external' ? null : maps.some(map => raw(map.breakdown) === raw(link.breakdown)),
        mapped_on: maps.filter(map => raw(map.breakdown) === raw(link.breakdown)).map(map => raw(map.facts_table))[0] ?? null };
    }),
    jobs: jobs.map(job => ({ ...job, last_log: logs.get(job.sys_id) ?? null })),
    formula_indicators: refs.map(r => ({ ref: r, sys_id: SYS_ID.test(r) ? r : null, name: found.has(r) ? shown(found.get(r).name) : null, missing: !found.has(r) })),
    targets: targets.slice(0, 50).map(t => ({ sys_id: raw(t.sys_id), name: shown(t.display_name) || null, breakdown: ref(t.breakdown), element: raw(t.element) || null, active: raw(t.active) !== 'false' })),
    thresholds: thresholds.slice(0, 50).map(t => ({ sys_id: raw(t.sys_id), condition: raw(t.condition), value: num(t.value), breakdown: ref(t.breakdown), element: raw(t.element) || null, active: raw(t.active) !== 'false' })),
    latest: latest ? { value: latest.value, period: latest.period, change: latest.change, change_percent: latest.change_percent, target: latest.target, recent: latest.scores.slice(-7) } : null,
    ...(scoreError || targets.length > 50 || thresholds.length > 50 ? { warnings: [...(scoreError ? [`Scores could not be read: ${scoreError}`] : []),
      ...(targets.length > 50 || thresholds.length > 50 ? ['Only the first 50 targets and thresholds are listed; jsn pa targets list --indicator lists them all.'] : [])] } : {}),
  };
}

// ---- Indicator sources, breakdowns, breakdown sources ----

export async function listSources(sdk, { table, name, query, ...page } = {}) {
  const filters = table === undefined ? '' : `facts_table=${nameArg(table, '--table')}`;
  const { rows, pagination } = await listed(sdk, 'pa_cubes', listQuery(filters, { name, query }), 'sys_id,name,facts_table,frequency,conditions', pageArgs(page));
  const used = await children(sdk, 'pa_indicators', 'cube', rows.map(row => raw(row.sys_id)), 'name', 2000);
  const records = rows.map(row => ({ sys_id: raw(row.sys_id), name: shown(row.name), facts_table: raw(row.facts_table), frequency: choice(CHOICES.frequency, row.frequency), conditions: raw(row.conditions) || null,
    indicators: used.rows.filter(ind => raw(ind.cube) === raw(row.sys_id)).length }));
  return { count: records.length, records, pagination, ...(used.partial ? { warnings: ['More than 2000 indicators use these sources; the counts are low.'] } : {}) };
}

export async function showSource(sdk, input) {
  const row = await resolve(sdk, 'sources', input, 'facts_table,frequency,conditions,description,sys_scope');
  const id = raw(row.sys_id), table = raw(row.facts_table);
  const indicators = await read(sdk, 'pa_indicators', `cube=${id}^ORDERBYname`, `sys_id,${IND_FIELDS}`, 201);
  const chain = (await ancestry(sdk, [table])).get(table);
  const maps = await read(sdk, 'pa_breakdown_mappings', `facts_tableIN${chain.join(',')}`, 'sys_id,breakdown,facts_table,field,scripted', 201);
  return {
    source: { sys_id: id, name: shown(row.name), facts_table: table, frequency: choice(CHOICES.frequency, row.frequency), conditions: raw(row.conditions) || null, description: shown(row.description) || null, scope: ref(row.sys_scope) },
    indicators: indicators.slice(0, 200).map(ind => indicatorRecord(ind, row)),
    mapped_breakdowns: maps.slice(0, 200).map(map => ({ sys_id: raw(map.breakdown), name: shown(map.breakdown), facts_table: raw(map.facts_table), field: raw(map.field) || null, scripted: bool(map.scripted) })),
    ...(indicators.length > 200 || maps.length > 200 ? { warnings: ['Only the first 200 indicators and mapped breakdowns are listed.'] } : {}),
  };
}

const bdRecord = (row, maps = []) => ({ sys_id: raw(row.sys_id), name: shown(row.name), type: choice(CHOICES.breakdown_type, row.type), source: ref(row.dimension),
  mappings: maps.filter(map => raw(map.breakdown) === raw(row.sys_id)).map(map => ({ sys_id: raw(map.sys_id), facts_table: raw(map.facts_table), field: raw(map.field) || null, scripted: bool(map.scripted) })) });

export async function listBreakdowns(sdk, { source, name, query, ...page } = {}) {
  const bounds = pageArgs(page), extra = listQuery('', { name, query });
  const filters = source === undefined ? '' : `dimension=${raw((await resolve(sdk, 'breakdown-sources', source, 'facts_table')).sys_id)}`;
  const { rows, pagination } = await listed(sdk, 'pa_breakdowns', [filters, extra].filter(Boolean).join('^'), 'sys_id,name,type,dimension', bounds);
  const maps = await children(sdk, 'pa_breakdown_mappings', 'breakdown', rows.map(row => raw(row.sys_id)), 'facts_table,field,scripted', 2000);
  const records = rows.map(row => bdRecord(row, maps.rows));
  return { count: records.length, records, pagination, ...(maps.partial ? { warnings: ['More than 2000 mappings; some are not listed.'] } : {}) };
}

export async function showBreakdown(sdk, input) {
  const row = await resolve(sdk, 'breakdowns', input, 'type,dimension,default_filter,description,sys_scope');
  const id = raw(row.sys_id);
  const maps = (await children(sdk, 'pa_breakdown_mappings', 'breakdown', [id], 'facts_table,field,scripted', 200)).rows;
  const [source] = raw(row.dimension) ? await read(sdk, 'pa_dimensions', `sys_id=${raw(row.dimension)}`, 'sys_id,name,facts_table,field,conditions', 1) : [];
  const links = await read(sdk, 'pa_indicator_breakdowns', `breakdown=${id}`, 'sys_id,indicator,breakdown,display', 201);
  const indIds = links.slice(0, 200).map(link => raw(link.indicator));
  const inds = indIds.length ? await read(sdk, 'pa_indicators', `sys_idIN${indIds.join(',')}`, 'sys_id,name,type,cube', indIds.length) : [];
  const cubeIds = [...new Set(inds.map(ind => raw(ind.cube)).filter(Boolean))];
  const cubes = new Map((cubeIds.length ? await read(sdk, 'pa_cubes', `sys_idIN${cubeIds.join(',')}`, 'sys_id,facts_table', cubeIds.length) : []).map(cube => [raw(cube.sys_id), raw(cube.facts_table)]));
  const chains = await ancestry(sdk, [...cubes.values()]);
  const record = bdRecord(row, maps);
  return {
    breakdown: { ...record, default_filter: ref(row.default_filter), description: shown(row.description) || null, scope: ref(row.sys_scope) },
    source: source ? { sys_id: raw(source.sys_id), name: shown(source.name), facts_table: raw(source.facts_table), field: raw(source.field), conditions: raw(source.conditions) || null } : null,
    indicators: inds.map(ind => {
      const table = cubes.get(raw(ind.cube)) || null;
      return { sys_id: raw(ind.sys_id), name: shown(ind.name), type: choice(CHOICES.type, ind.type), facts_table: table, mapped: table && record.type !== 'external' ? record.mappings.some(map => chains.get(table).includes(map.facts_table)) : null };
    }).sort((a, b) => a.name.localeCompare(b.name)),
    ...(links.length > 200 ? { warnings: ['Only the first 200 indicators are listed.'] } : {}),
  };
}

export async function listBreakdownSources(sdk, { table, name, query, ...page } = {}) {
  const filters = table === undefined ? '' : `facts_table=${nameArg(table, '--table')}`;
  const { rows, pagination } = await listed(sdk, 'pa_dimensions', listQuery(filters, { name, query }), 'sys_id,name,facts_table,field,conditions', pageArgs(page));
  const used = await children(sdk, 'pa_breakdowns', 'dimension', rows.map(row => raw(row.sys_id)), 'name', 2000);
  const records = rows.map(row => ({ sys_id: raw(row.sys_id), name: shown(row.name), facts_table: raw(row.facts_table), field: raw(row.field), conditions: raw(row.conditions) || null,
    breakdowns: used.rows.filter(bd => raw(bd.dimension) === raw(row.sys_id)).map(bd => shown(bd.name)) }));
  return { count: records.length, records, pagination, ...(used.partial ? { warnings: ['More than 2000 breakdowns use these sources; some are not listed.'] } : {}) };
}

export async function showBreakdownSource(sdk, input) {
  const row = await resolve(sdk, 'breakdown-sources', input, 'facts_table,field,conditions,empty_value,description,sys_scope');
  const bds = await read(sdk, 'pa_breakdowns', `dimension=${raw(row.sys_id)}^ORDERBYname`, 'sys_id,name,type,dimension', 101);
  return {
    source: { sys_id: raw(row.sys_id), name: shown(row.name), facts_table: raw(row.facts_table), field: raw(row.field), conditions: raw(row.conditions) || null, unmatched_label: shown(row.empty_value) || null, scope: ref(row.sys_scope) },
    breakdowns: bds.slice(0, 100).map(bd => ({ sys_id: raw(bd.sys_id), name: shown(bd.name), type: choice(CHOICES.breakdown_type, bd.type) })),
  };
}

// ---- Jobs and logs ----

const JOB_FIELDS = 'name,active,run_type,run_time,run_dayofweek,run_dayofmonth,run_period,run_start,run_as,collect,score_operator,score_relative_start,score_relative_start_interval,score_relative_end,score_relative_end_interval,score_fixed_start,score_fixed_end,sys_scope';
export function rangeOf(job) {
  if (raw(job.score_operator) === 'fixed') return { operator: 'fixed', start: isoDay(job.score_fixed_start), end: isoDay(job.score_fixed_end) };
  return { operator: 'relative', start: num(job.score_relative_start), start_unit: raw(job.score_relative_start_interval) || null, end: num(job.score_relative_end), end_unit: raw(job.score_relative_end_interval) || null };
}
export const rangeText = range => range.operator === 'fixed' ? `${range.start ?? '?'} to ${range.end ?? '?'}` : `${range.start ?? '?'} ${range.start_unit ?? ''} ago to ${range.end ?? '?'} ${range.end_unit ?? ''} ago`.replace(/ +/g, ' ');

const jobRecord = row => ({ sys_id: raw(row.sys_id), name: shown(row.name), active: bool(row.active), run_type: choice(CHOICES.run_type, row.run_type), run_time: shown(row.run_time) || null,
  run_as: ref(row.run_as), collect: shown(row.collect) || null, range: rangeOf(row) });

async function nextRuns(sdk, ids) {
  const out = new Map();
  if (!ids.length) return out;
  const rows = await read(sdk, 'sys_trigger', `document=sysauto_pa^document_keyIN${ids.join(',')}`, 'sys_id,document_key,next_action,state', ids.length * 3 + 1);
  for (const row of rows) if (!out.has(raw(row.document_key))) out.set(raw(row.document_key), { next_run: raw(row.next_action) || null, trigger_state: shown(row.state) || null });
  return out;
}

export async function listJobs(sdk, { active, name, query, ...page } = {}) {
  const filters = active === undefined ? '' : `active=${active ? 'true' : 'false'}`;
  const { rows, pagination } = await listed(sdk, 'sysauto_pa', listQuery(filters, { name, query }), `sys_id,${JOB_FIELDS}`, pageArgs(page, 50));
  const ids = rows.map(row => raw(row.sys_id));
  const counts = await children(sdk, 'pa_job_indicators', 'job', ids, 'active', 5000);
  const logs = await latestLogs(sdk, ids);
  const next = await nextRuns(sdk, ids);
  const records = rows.map(row => ({ ...jobRecord(row), indicators: counts.rows.filter(link => raw(link.job) === raw(row.sys_id)).length, ...(next.get(raw(row.sys_id)) || { next_run: null }), last_log: logs.get(raw(row.sys_id)) ?? null }));
  return { count: records.length, records, pagination, ...(counts.partial ? { warnings: ['More than 5000 job indicators; the indicator counts are low.'] } : {}) };
}

export async function showJob(sdk, input) {
  const row = await resolve(sdk, 'jobs', input, JOB_FIELDS.replace(/^name,/, ''));
  const id = raw(row.sys_id);
  const links = (await children(sdk, 'pa_job_indicators', 'job', [id], 'indicator,collect,collect_indicator,active', 500));
  const logs = await read(sdk, 'pa_job_logs', `job=${id}^ORDERBYDESCsys_created_on`, 'sys_id,job,state,sys_created_on,completed,inserts,updates,deletes,errors,warnings', 5);
  const next = (await nextRuns(sdk, [id])).get(id) || { next_run: null };
  return {
    job: { ...jobRecord(row), ...next, scope: ref(row.sys_scope) },
    indicators: links.rows.map(link => ({ link: raw(link.sys_id), sys_id: raw(link.indicator), name: shown(link.indicator), active: raw(link.active) !== 'false', collect_indicator: raw(link.collect_indicator) !== 'false', collect: choice(CHOICES.job_collect, link.collect) }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    logs: logs.map(logRecord),
    ...(links.partial ? { warnings: ['Only the first 500 indicators are listed.'] } : {}),
  };
}

/** A job's latest log (or one named by sys_id), with its warnings and errors, or every row with all. */
export async function jobLog(sdk, input, { log, all = false, limit = 200 } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 2000) throw errUsage('--limit must be an integer from 1 to 2000.');
  if (log !== undefined && !SYS_ID.test(String(log))) throw errUsage('--log must be a job log sys_id.');
  const job = await resolve(sdk, 'jobs', input, 'active');
  const id = raw(job.sys_id);
  const [entry] = await read(sdk, 'pa_job_logs', log ? `sys_id=${log}` : `job=${id}^ORDERBYDESCsys_created_on`, 'sys_id,job,state,sys_created_on,completed,inserts,updates,deletes,errors,warnings', 1);
  if (!entry) return { job: { sys_id: id, name: shown(job.name) }, log: null, rows: [] };
  if (raw(entry.job) !== id) throw malformed(`log ${raw(entry.sys_id)} is not for job ${id}`);
  const rows = await read(sdk, 'pa_job_log_rows', `joblog=${raw(entry.sys_id)}${all ? '' : '^level>=1'}^ORDERBYinsert_sequence`, 'sys_id,joblog,level,message,insert_sequence,sys_created_on', limit + 1);
  if (rows.some(row => raw(row.joblog) !== raw(entry.sys_id))) throw malformed('a log row is not for the log asked for');
  return {
    job: { sys_id: id, name: shown(job.name) }, log: logRecord(entry),
    rows: rows.slice(0, limit).map(row => ({ level: choice(CHOICES.log_level, row.level), message: shown(row.message), at: raw(row.sys_created_on) || null })),
    ...(rows.length > limit ? { pagination: { limit, has_more: true }, warnings: [`Only the first ${limit} rows are listed; raise --limit for the rest.`] } : {}),
  };
}

// ---- Targets and thresholds ----

export async function listTargets(sdk, { indicator, query, ...page } = {}) {
  const bounds = { ...pageArgs(page), query: listQuery('', { query }) };
  const ind = indicator === undefined ? null : await resolve(sdk, 'indicators', indicator, 'type');
  const { rows, pagination } = await listedBy(sdk, 'pa_targets', ind ? `indicator=${raw(ind.sys_id)}` : '', 'sys_id,indicator,display_name,breakdown,element,breakdown_level2,element_level2,aggregate,active,owner', bounds);
  const values = await children(sdk, 'pa_target_values', 'target', rows.map(row => raw(row.sys_id)), 'value,target_at,target_review,target_name', 2000);
  const records = rows.map(row => ({ sys_id: raw(row.sys_id), name: shown(row.display_name) || null, indicator: ref(row.indicator), breakdown: ref(row.breakdown), element: raw(row.element) || null,
    active: raw(row.active) !== 'false', owner: ref(row.owner), values: values.rows.filter(v => raw(v.target) === raw(row.sys_id)).map(v => ({ sys_id: raw(v.sys_id), value: num(v.value), from: isoDay(v.target_at), review: isoDay(v.target_review) }))
      .sort((a, b) => String(a.from).localeCompare(String(b.from))) }));
  return { count: records.length, records, pagination, ...(values.partial ? { warnings: ['More than 2000 target values; some are not listed.'] } : {}) };
}

export async function listThresholds(sdk, { indicator, query, ...page } = {}) {
  const bounds = { ...pageArgs(page), query: listQuery('', { query }) };
  const ind = indicator === undefined ? null : await resolve(sdk, 'indicators', indicator, 'type');
  const { rows, pagination } = await listedBy(sdk, 'pa_thresholds', ind ? `indicator=${raw(ind.sys_id)}` : '', 'sys_id,indicator,condition,value,all_time_amount,breakdown,element,aggregate,active,owner,last_check,create_score_notes', bounds);
  const records = rows.map(row => ({ sys_id: raw(row.sys_id), indicator: ref(row.indicator), condition: raw(row.condition), value: num(row.value), breakdown: ref(row.breakdown), element: raw(row.element) || null,
    active: raw(row.active) !== 'false', owner: ref(row.owner), last_check: isoDay(row.last_check), comment: bool(row.create_score_notes) }));
  return { count: records.length, records, pagination };
}

async function listedBy(sdk, table, query, fields, page) {
  query = [query, page.query].filter(Boolean).join('^');
  const rows = await read(sdk, table, `${query}${query ? '^' : ''}ORDERBYindicator`, fields, page.limit + 1, page.offset);
  return { rows: rows.slice(0, page.limit), pagination: { limit: page.limit, offset: page.offset, has_more: rows.length > page.limit, ...(rows.length > page.limit ? { next_offset: page.offset + page.limit } : {}) } };
}
