// jsn pa signals: KPI Signals, which applies process behaviour charts to indicator scores. A signal configuration
// (pa_xmr_processes) is an indicator, or one element of one of its breakdowns, that KPI Signals watches; detection writes
// pa_xmr_signals rows against a pa_xmr_baselines row, and each dismissal or baseline reset is a pa_xmr_signal_actions row.
// Reads use the Table API. Writes use the KPI Signals REST API (/api/now/pa/predictive) that KPI Details calls, so the
// platform's own rules run. pa_xmr_processes keys indicators and breakdowns by their integer id, so jsn reads and joins
// through indicator.sys_id and breakdown.sys_id, never the stored value or a display value.
import { errNotFoundHint, errUsage } from './errors.js';
import { SYS_ID, raw, shown, malformed, read, resolve, pageArgs, dateArg, params } from './pa-core.js';

export const SIGNAL_TYPES = { 1: 'short run', 2: 'long run', 3: 'outlier', 4: 'manual reset', 5: 'anti-signal' };
const ACTIONS = { 1: 'baseline reset', 2: 'dismissed' };
const TRENDS = { 1: 'linear', 0: 'none' };
const API_TRENDS = { SIMPLE_REGRESSION: 'linear', NONE: 'none' };
const MAX_CONFIGS = 1000;
const PROCESS_FIELDS = 'sys_id,indicator,indicator.sys_id,breakdown,breakdown.sys_id,element,breakdown_level2,aggregate,active,start_at,baseline_points,trend_method,responsible_users,reminder_interval,reminder_count,stability_factor,sys_updated_on';
const SIGNAL_FIELDS = 'sys_id,process,process.indicator,process.indicator.sys_id,process.breakdown,process.breakdown.sys_id,process.element,signal_type,start_at,end_at,length,score,active,baseline,sys_created_on';
const api = (sdk, path) => `${sdk.baseURL}/api/now/pa/predictive/${path}`;
const num = value => raw(value) === '' ? null : Number(raw(value));
const day = value => { const v = raw(value); return /^\d{8}$/.test(v) ? `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}` : v || null; };
const today = () => new Date().toISOString().slice(0, 10);

const processRecord = row => ({
  sys_id: raw(row.sys_id), indicator: { sys_id: raw(row['indicator.sys_id']) || null, name: shown(row.indicator) || null },
  breakdown: raw(row['breakdown.sys_id']) ? { sys_id: raw(row['breakdown.sys_id']), name: shown(row.breakdown) } : null, element: raw(row.element) || null, element_name: raw(row.element) ? shown(row.element) : null,
  // jsn acts only on an indicator or a first-level element, the KPIs KPI Details can watch; others are listed, not changed.
  other_level: Boolean(raw(row.breakdown_level2) || raw(row.aggregate)),
  active: raw(row.active) === 'true', baseline_start: raw(row.start_at) || null, baseline_points: num(row.baseline_points), trend: TRENDS[raw(row.trend_method)] ?? (raw(row.trend_method) || null),
  responsible_users: raw(row.responsible_users) ? raw(row.responsible_users).split(',') : [], responsible_names: shown(row.responsible_users) || null,
  reminder_interval: shown(row.reminder_interval) || null, reminder_count: num(row.reminder_count), anti_signal_factor: num(row.stability_factor), updated: raw(row.sys_updated_on) || null,
});
const uuidOf = p => p.other_level || !p.indicator.sys_id ? null : [p.indicator.sys_id, ...(p.breakdown ? [p.breakdown.sys_id, p.element] : [])].join(':');

const signalRecord = row => ({
  sys_id: raw(row.sys_id), type: SIGNAL_TYPES[raw(row.signal_type)] ?? (raw(row.signal_type) || null), open: raw(row.active) === 'true',
  start: day(row.start_at), end: day(row.end_at), length: num(row.length), score: num(row.score), configuration: raw(row.process) || null,
  indicator: { sys_id: raw(row['process.indicator.sys_id']) || null, name: shown(row['process.indicator']) || null },
  breakdown: raw(row['process.breakdown.sys_id']) ? { sys_id: raw(row['process.breakdown.sys_id']), name: shown(row['process.breakdown']) } : null,
  element: raw(row['process.element']) || null, element_name: raw(row['process.element']) ? shown(row['process.element']) : null, baseline: raw(row.baseline) || null, detected: raw(row.sys_created_on) || null,
});

// The process KPI Details shows: the saved one, or the defaults it would start from when none is saved.
function settingsOf(body) {
  const p = body?.result;
  if (!p || typeof p !== 'object' || Array.isArray(p) || typeof p.active !== 'boolean' || !Array.isArray(p.responsibleUsers)) throw malformed('the KPI Signals API returned no process');
  return {
    active: p.active, baseline_start: p.baselineStart ?? null, baseline_points: typeof p.baselinePoints === 'number' ? p.baselinePoints : null,
    trend: API_TRENDS[p.trendMethod] ?? p.trendMethod ?? null, current_baseline_start: p.currentBaselineStart ?? null, current_baseline_points: typeof p.currentBaselinePoints === 'number' ? p.currentBaselinePoints : null,
    scores_from: p.startOfScores ?? null, scores_to: p.endOfScores ?? null, incomplete: p.incomplete === true,
    responsible_users: p.responsibleUsers.map(u => ({ sys_id: String(u?.sysId ?? u?.sys_id ?? ''), name: String(u?.name ?? '') })),
    reminder_interval: p.reminderInterval ?? null, reminder_count: p.reminderCount ?? null, anti_signal_factor: p.stabilityFactor ?? null,
  };
}
const getSettings = async (sdk, uuid) => settingsOf(await sdk.request(api(sdk, `${uuid}/process`), { method: 'GET', readOnly: true }));

// The KPI to act on: an indicator, or one element of a breakdown assigned to it. An element is checked to exist in its
// breakdown source's table, so a mistyped sys_id never starts a configuration.
function elementArg({ breakdown, element }) {
  if ((breakdown === undefined) !== (element === undefined)) throw errUsage('--breakdown and --element go together: KPI Signals watches an indicator, or one element of one of its breakdowns.');
  const el = element === undefined ? null : String(element).trim();
  if (el !== null && !SYS_ID.test(el)) throw errUsage('--element must be the sys_id of a breakdown element; jsn pa scores <indicator> --breakdown <breakdown> lists them.');
  return el;
}

async function kpi(sdk, { indicator, breakdown, element }) {
  const el = elementArg({ breakdown, element });
  const ind = await resolve(sdk, 'indicators', indicator, 'type');
  const id = raw(ind.sys_id);
  let bd = null;
  if (breakdown !== undefined) {
    bd = await resolve(sdk, 'breakdowns', breakdown, 'dimension');
    const [link] = await read(sdk, 'pa_indicator_breakdowns', `indicator=${id}^breakdown=${raw(bd.sys_id)}`, 'sys_id,indicator,breakdown', 1);
    if (!link && raw(ind.type) !== '2') throw errUsage(`Breakdown "${shown(bd.name)}" is not assigned to indicator "${shown(ind.name)}".`);
    const [source] = raw(bd.dimension) ? await read(sdk, 'pa_dimensions', `sys_id=${raw(bd.dimension)}`, 'sys_id,facts_table', 1) : [];
    const table = raw(source?.facts_table);
    if (!table) throw errUsage(`Breakdown "${shown(bd.name)}" has no breakdown source table, so its elements cannot be checked.`);
    const rows = await sdk.listStrict(table, params(`sys_id=${el}`, 'sys_id', 1));
    if (raw(rows[0]?.sys_id) !== el) throw errUsage(`No ${table} record ${el}: --element must be an element of breakdown "${shown(bd.name)}".`);
  }
  const target = { indicator: { sys_id: id, name: shown(ind.name) }, breakdown: bd && { sys_id: raw(bd.sys_id), name: shown(bd.name) }, element: el };
  return { ...target, uuid: [id, ...(bd ? [raw(bd.sys_id), el] : [])].join(':') };
}

async function configOf(sdk, k) {
  const query = `indicator.sys_id=${k.indicator.sys_id}^${k.breakdown ? `breakdown.sys_id=${k.breakdown.sys_id}^element=${k.element}` : 'breakdownISEMPTY'}^breakdown_level2ISEMPTY^aggregateISEMPTY`;
  const rows = (await read(sdk, 'pa_xmr_processes', query, PROCESS_FIELDS, 2)).map(processRecord);
  if (rows.some(p => uuidOf(p) !== k.uuid)) throw malformed(`pa_xmr_processes returned a configuration for another KPI than ${k.uuid}`);
  if (rows.length > 1) throw malformed(`two KPI Signals configurations for ${k.uuid}: ${rows.map(p => p.sys_id).join(', ')}`);
  return rows[0] ?? null;
}

async function signalsOf(sdk, configId, query = 'active=true', limit = 50) {
  const rows = await read(sdk, 'pa_xmr_signals', `process=${configId}^${query}^ORDERBYDESCstart_at^ORDERBYsys_id`, SIGNAL_FIELDS, limit + 1);
  if (rows.some(row => raw(row.process) !== configId)) throw malformed(`pa_xmr_signals returned a signal of another configuration than ${configId}`);
  return { signals: rows.slice(0, limit).map(signalRecord), more: rows.length > limit };
}

// ---- Reads ----

export async function listSignals(sdk, { indicator, type, state = 'open', from, to, ...page } = {}) {
  const bounds = pageArgs(page, 200);
  if (!['open', 'closed', 'all'].includes(state)) throw errUsage('--state must be open, closed or all.');
  const typeValue = type === undefined ? null : Object.entries(SIGNAL_TYPES).find(([, name]) => name === String(type).trim().toLowerCase().replace(/-/g, ' ').replace('anti signal', 'anti-signal'))?.[0];
  if (type !== undefined && !typeValue) throw errUsage(`--type must be one of: ${Object.values(SIGNAL_TYPES).map(t => t.replace(' ', '-')).join(', ')}.`);
  const start = dateArg(from, '--from'), end = dateArg(to, '--to');
  if (start && end && start > end) throw errUsage('--from must be on or before --to.');
  const ind = indicator === undefined ? null : await resolve(sdk, 'indicators', indicator, 'type');
  const query = [state === 'all' ? null : `active=${state === 'open'}`, typeValue && `signal_type=${typeValue}`, ind && `process.indicator.sys_id=${raw(ind.sys_id)}`,
    start && `start_at>=${start.replaceAll('-', '')}`, end && `start_at<=${end.replaceAll('-', '')}`, 'ORDERBYDESCstart_at^ORDERBYsys_id'].filter(Boolean).join('^');
  const rows = await read(sdk, 'pa_xmr_signals', query, SIGNAL_FIELDS, bounds.limit + 1, bounds.offset);
  const signals = rows.slice(0, bounds.limit).map(signalRecord);
  if (ind && signals.some(s => s.indicator.sys_id !== raw(ind.sys_id))) throw malformed(`pa_xmr_signals returned a signal of another indicator than ${raw(ind.sys_id)}`);
  return { state, ...(ind ? { indicator: { sys_id: raw(ind.sys_id), name: shown(ind.name) } } : {}), count: signals.length, signals,
    pagination: { limit: bounds.limit, offset: bounds.offset, has_more: rows.length > bounds.limit, ...(rows.length > bounds.limit ? { next_offset: bounds.offset + bounds.limit } : {}) } };
}

async function readSignal(sdk, input) {
  const id = String(input ?? '').trim();
  if (!SYS_ID.test(id)) throw errUsage('The signal must be a pa_xmr_signals sys_id, from jsn pa signals list.');
  const [row] = await read(sdk, 'pa_xmr_signals', `sys_id=${id}`, SIGNAL_FIELDS, 1);
  if (!row) throw errNotFoundHint('KPI signal', id, 'List them: jsn pa signals list --state all');
  if (raw(row.sys_id) !== id) throw malformed(`asked for signal ${id}, got ${raw(row.sys_id)}`);
  return signalRecord(row);
}

export async function showSignal(sdk, input) {
  const signal = await readSignal(sdk, input);
  const [config] = signal.configuration ? await read(sdk, 'pa_xmr_processes', `sys_id=${signal.configuration}`, PROCESS_FIELDS, 1) : [];
  if (signal.configuration && raw(config?.sys_id) !== signal.configuration) throw malformed(`configuration ${signal.configuration} did not read back`);
  const [base] = signal.baseline ? await read(sdk, 'pa_xmr_baselines', `sys_id=${signal.baseline}`, 'sys_id,start_at,point_count,x_bar,r_bar,trend,reset_type', 1) : [];
  if (signal.baseline && raw(base?.sys_id) !== signal.baseline) throw malformed(`baseline ${signal.baseline} did not read back`);
  const actions = await read(sdk, 'pa_xmr_signal_actions', `signal=${signal.sys_id}^ORDERBYsys_created_on`, 'sys_id,signal,action_type,note,sys_created_by,sys_created_on', 51);
  if (actions.some(row => raw(row.signal) !== signal.sys_id)) throw malformed(`pa_xmr_signal_actions returned an action on another signal than ${signal.sys_id}`);
  return { ...signal, configuration: config ? processRecord(config) : null,
    baseline: base ? { sys_id: raw(base.sys_id), start: day(base.start_at), points: num(base.point_count), average: num(base.x_bar), moving_range: num(base.r_bar), trend: raw(base.trend) || null, reset: shown(base.reset_type) || null } : null,
    actions: actions.slice(0, 50).map(row => ({ sys_id: raw(row.sys_id), action: ACTIONS[raw(row.action_type)] ?? (raw(row.action_type) || null), note: raw(row.note) || null, by: raw(row.sys_created_by) || null, on: raw(row.sys_created_on) || null })) };
}

export async function signalsSummary(sdk) {
  const rows = await read(sdk, 'pa_xmr_processes', 'ORDERBYindicator^ORDERBYsys_id', PROCESS_FIELDS, MAX_CONFIGS + 1);
  const configs = rows.slice(0, MAX_CONFIGS).map(processRecord);
  const stats = await sdk.aggregate('pa_xmr_signals', { query: 'active=true', groupBy: ['process'], maximumFields: ['start_at'] });
  const groups = Array.isArray(stats) ? stats : stats?.groups;
  if (!Array.isArray(groups)) throw malformed('pa_xmr_signals stats had no groups');
  const open = new Map(groups.map(g => [String(g?.groupby_fields?.[0]?.value ?? ''), { count: Number(g?.stats?.count ?? 0), latest: day(g?.stats?.max?.start_at) }]));
  const props = await read(sdk, 'sys_properties', 'nameINcom.snc.pa.activate_kpi_signals,pa.xmr.processes.limit', 'sys_id,name,value', 3);
  const prop = name => props.find(row => raw(row.name) === name);
  const byIndicator = new Map();
  for (const p of configs) {
    const key = p.indicator.sys_id || p.sys_id;
    const item = byIndicator.get(key) || byIndicator.set(key, { indicator: p.indicator, active: 0, inactive: 0, open_signals: 0, latest_signal: null, configurations: [] }).get(key);
    const o = open.get(p.sys_id) || { count: 0, latest: null };
    item[p.active ? 'active' : 'inactive']++;
    item.open_signals += o.count;
    if (o.latest && (!item.latest_signal || o.latest > item.latest_signal)) item.latest_signal = o.latest;
    item.configurations.push({ sys_id: p.sys_id, breakdown: p.breakdown, element: p.element, element_name: p.element_name, other_level: p.other_level, active: p.active, open_signals: o.count, responsible_users: p.responsible_users.length });
  }
  const indicators = [...byIndicator.values()].sort((a, b) => b.open_signals - a.open_signals || String(a.indicator.name).localeCompare(String(b.indicator.name)));
  // Both properties are optional (the switch is absent unless an admin adds it), so an empty read proves nothing unless
  // sys_properties is readable at all: then absence means on, and an unreadable table leaves both unknown.
  const readable = props.length > 0 || (await read(sdk, 'sys_properties', 'name=glide.product.description', 'sys_id,name', 1)).length > 0;
  const limit = prop('pa.xmr.processes.limit') ? Number(raw(prop('pa.xmr.processes.limit').value)) : null;
  return { feature_enabled: readable ? raw(prop('com.snc.pa.activate_kpi_signals')?.value) !== 'false' : null, configuration_limit: limit, ...(readable ? {} : { properties_unread: true }), configurations: configs.length, truncated: rows.length > MAX_CONFIGS,
    active: configs.filter(p => p.active).length, open_signals: [...open.values()].reduce((sum, o) => sum + o.count, 0), indicators };
}

export async function showConfig(sdk, args) {
  const k = await kpi(sdk, args);
  const config = await configOf(sdk, k);
  const settings = await getSettings(sdk, k.uuid);
  const open = config ? await signalsOf(sdk, config.sys_id) : { signals: [], more: false };
  return { ...k, configured: Boolean(config), configuration: config, settings, open_signals: open.signals, open_signals_more: open.more };
}

// ---- Writes: each plans first (reads only), and applies only the plan ----

async function users(sdk, inputs, flag) {
  const out = [];
  for (const input of inputs || []) {
    const text = String(input ?? '').trim();
    if (!text || text.length > 100 || /[\^,\p{Cc}]/u.test(text)) throw errUsage(`${flag} takes a user name or sys_id, without ^, commas or line breaks.`);
    const [row] = await read(sdk, 'sys_user', SYS_ID.test(text) ? `sys_id=${text}` : `user_name=${text}`, 'sys_id,user_name,name,active', 1);
    if (!row || (SYS_ID.test(text) ? raw(row.sys_id) !== text : raw(row.user_name).toLowerCase() !== text.toLowerCase())) throw errUsage(`${flag}: no user "${text}".`);
    if (raw(row.active) === 'false') throw errUsage(`${flag}: user "${text}" is inactive.`);
    if (!out.some(u => u.sys_id === raw(row.sys_id))) out.push({ sys_id: raw(row.sys_id), name: shown(row.name) || raw(row.user_name) });
  }
  return out;
}

export async function planEnable(sdk, { indicator, breakdown, element, baselineStart, points, trend, addResponsible, removeResponsible }) {
  if (points !== undefined && (!Number.isSafeInteger(points) || points < 5 || points > 1000)) throw errUsage('--points must be a whole number of scores from 5 to 1000; KPI Signals needs at least 5.');
  const start = dateArg(baselineStart, '--baseline-start');
  if (start && start > today()) throw errUsage('--baseline-start cannot be in the future.');
  const trendMethod = trend === undefined ? undefined : Object.entries(API_TRENDS).find(([, name]) => name === String(trend).trim().toLowerCase())?.[0];
  if (trend !== undefined && !trendMethod) throw errUsage('--trend must be linear or none.');
  elementArg({ breakdown, element });
  const add = await users(sdk, addResponsible, '--add-responsible'), remove = await users(sdk, removeResponsible, '--remove-responsible');
  if (add.some(u => remove.some(r => r.sys_id === u.sys_id))) throw errUsage('A user cannot be both added and removed.');
  const k = await kpi(sdk, { indicator, breakdown, element });
  const config = await configOf(sdk, k);
  const before = await getSettings(sdk, k.uuid);
  const kept = before.responsible_users.filter(u => !remove.some(r => r.sys_id === u.sys_id));
  const adding = add.filter(u => !kept.some(k2 => k2.sys_id === u.sys_id));
  // KPI Details will not watch a KPI with nobody responsible; activating it there makes the signed-in user responsible.
  if (!kept.length && !adding.length) {
    const me = await sdk.getCurrentUser({ touchLastSeen: false });
    if (!me?.sys_id) throw errUsage('KPI Signals needs a responsible user and the signed-in user could not be read; pass --add-responsible.');
    if (remove.some(r => r.sys_id === me.sys_id)) throw errUsage('KPI Signals needs a responsible user: pass --add-responsible <someone else> to hand it over.');
    adding.push({ sys_id: me.sys_id, name: me.name || me.user_name, default: true });
  }
  const removing = remove.filter(r => before.responsible_users.some(u => u.sys_id === r.sys_id));
  const changes = [];
  if (!config || !before.active) changes.push({ field: 'active', from: config ? before.active : null, to: true });
  if (start && start !== before.baseline_start) changes.push({ field: 'baseline_start', from: before.baseline_start, to: start });
  if (points !== undefined && points !== before.baseline_points) changes.push({ field: 'baseline_points', from: before.baseline_points, to: points });
  if (trendMethod && API_TRENDS[trendMethod] !== before.trend) changes.push({ field: 'trend', from: before.trend, to: API_TRENDS[trendMethod] });
  if (adding.length) changes.push({ field: 'responsible_users', add: adding });
  if (removing.length) changes.push({ field: 'responsible_users', remove: removing });
  const body = { active: true, ...(start ? { baselineStart: start } : {}), ...(points !== undefined ? { baselinePoints: points } : {}), ...(trendMethod ? { trendMethod } : {}),
    responsibleUsers: { add: adding.map(u => ({ name: u.name, sysId: u.sys_id })), remove: removing.map(u => ({ name: u.name, sysId: u.sys_id })) } };
  return { action: 'enable', ...k, configured: Boolean(config), configuration: config, before, changes, body };
}

export async function planDisable(sdk, args) {
  const k = await kpi(sdk, args);
  const config = await configOf(sdk, k);
  if (!config) throw errUsage(`KPI Signals is not configured for ${k.indicator.name}${k.breakdown ? ` (${k.breakdown.name} ${k.element})` : ''}, so there is nothing to disable.`);
  const before = await getSettings(sdk, k.uuid);
  const changes = config.active ? [{ field: 'active', from: true, to: false }] : [];
  return { action: 'disable', ...k, configured: true, configuration: config, before, changes, body: { active: false } };
}

export async function applyConfig(sdk, plan) {
  await sdk.request(api(sdk, `${plan.uuid}/process`), { method: 'PATCH', body: JSON.stringify(plan.body) });
  const after = await getSettings(sdk, plan.uuid);
  const config = await configOf(sdk, plan);
  const ids = after.responsible_users.map(u => u.sys_id);
  const mismatches = [
    ...(!config ? ['no configuration row was saved'] : []), ...(config && config.active !== plan.body.active ? [`the configuration reads back ${config.active ? 'active' : 'inactive'}`] : []),
    ...(after.active !== plan.body.active ? [`KPI Signals reads back ${after.active ? 'active' : 'inactive'}`] : []),
    ...(plan.body.baselineStart && after.baseline_start !== plan.body.baselineStart ? [`baseline start reads back ${after.baseline_start}`] : []),
    ...(plan.body.baselinePoints !== undefined && after.baseline_points !== plan.body.baselinePoints ? [`baseline points read back ${after.baseline_points}`] : []),
    ...(plan.body.trendMethod && after.trend !== API_TRENDS[plan.body.trendMethod] ? [`trend reads back ${after.trend}`] : []),
    ...(plan.body.responsibleUsers?.add || []).filter(u => !ids.includes(u.sysId)).map(u => `${u.name} is not responsible`),
    ...(plan.body.responsibleUsers?.remove || []).filter(u => ids.includes(u.sysId)).map(u => `${u.name} is still responsible`),
  ];
  return { ...plan, dry_run: false, after, configuration: config, ok: mismatches.length === 0, mismatches };
}

export async function planDetect(sdk, args) {
  const k = await kpi(sdk, args);
  const config = await configOf(sdk, k);
  if (!config?.active) throw errUsage(`KPI Signals is not active for ${k.indicator.name}${k.breakdown ? ` (${k.breakdown.name} ${k.element})` : ''}; enable it first: jsn pa signals enable.`);
  const open = await signalsOf(sdk, config.sys_id);
  return { action: 'detect', ...k, configuration: config, open_signals: open.signals };
}

// Detection is a GET that saves what it finds, as opening KPI Signals in KPI Details does.
export async function applyDetect(sdk, plan) {
  const body = await sdk.request(api(sdk, `${plan.uuid}/signals`), { method: 'GET' });
  if (!body || !Array.isArray(body.result) || body.result.some(s => !s || !SYS_ID.test(String(s.sysId ?? '')))) throw malformed('the KPI Signals API returned no signal list');
  const found = await signalsOf(sdk, plan.configuration.sys_id, 'active=true', 200);
  const saved = new Set(found.signals.map(s => s.sys_id));
  const missing = body.result.filter(s => s.active !== false && !saved.has(String(s.sysId))).map(s => String(s.sysId));
  const before = new Set(plan.open_signals.map(s => s.sys_id));
  return { ...plan, dry_run: false, open_signals: found.signals, new_signals: found.signals.filter(s => !before.has(s.sys_id)), explanations: body.result.map(s => ({ sys_id: String(s.sysId), text: s.text ?? null })),
    ok: missing.length === 0, mismatches: missing.map(id => `signal ${id} was reported but is not saved as open`) };
}

export async function planAction(sdk, input, { action, note, from, points }) {
  const text = typeof note === 'string' ? note.trim() : '';
  if (!text || text.length > 255 || /\p{Cc}/u.test(text)) throw errUsage('--note must say what has changed, in 1 to 255 characters; KPI Signals keeps it with the signal.');
  if (action === 'dismiss' && (from !== undefined || points !== undefined)) throw errUsage('--from and --points belong to reset-baseline.');
  if (points !== undefined && (!Number.isSafeInteger(points) || points < 5 || points > 1000)) throw errUsage('--points must be a whole number of scores from 5 to 1000; KPI Signals needs at least 5.');
  const start = dateArg(from, '--from');
  if (start && start > today()) throw errUsage('--from cannot be in the future.');
  const signal = await readSignal(sdk, input);
  if (!signal.open) throw errUsage(`Signal ${signal.sys_id} is already closed; jsn pa signals show ${signal.sys_id} says how.`);
  const [row] = signal.configuration ? await read(sdk, 'pa_xmr_processes', `sys_id=${signal.configuration}`, PROCESS_FIELDS, 1) : [];
  if (!row || raw(row.sys_id) !== signal.configuration) throw malformed(`the configuration of signal ${signal.sys_id} did not read back`);
  const config = processRecord(row);
  const uuid = uuidOf(config);
  if (!uuid) throw errUsage(`Signal ${signal.sys_id} belongs to a second-level breakdown or time series KPI; handle it in KPI Details.`);
  const body = action === 'dismiss' ? { action: 'dismiss', note: text }
    : { action: 'ACCEPT', note: text, baselineStart: start ?? signal.start, baselinePoints: points ?? config.baseline_points ?? 5 };
  return { action, signal, configuration: config, uuid, body };
}

export async function applyAction(sdk, plan) {
  await sdk.request(api(sdk, `${plan.uuid}/signals/${plan.signal.sys_id}/actions`), { method: 'POST', body: JSON.stringify(plan.body) });
  const after = await showSignal(sdk, plan.signal.sys_id);
  const want = plan.action === 'dismiss' ? 'dismissed' : 'baseline reset';
  const recorded = after.actions.find(a => a.action === want && a.note === plan.body.note);
  const mismatches = [...(recorded ? [] : [`no ${want} action with this note was saved`]), ...(after.open ? ['the signal is still open'] : [])];
  return { ...plan, dry_run: false, after, ok: mismatches.length === 0, mismatches };
}

// ---- Human output ----

const kpiName = k => `${k.indicator?.name ?? '?'}${k.breakdown ? ` / ${k.breakdown.name} = ${k.element_name ?? k.configuration?.element_name ?? k.element}` : ''}`;
const signalLine = s => `${s.start ?? '?'}  ${(s.type ?? '?').padEnd(12)} ${s.open ? 'open  ' : 'closed'} ${kpiName(s)}, ${s.length ?? '?'} score(s) to ${s.end ?? '?'}, score ${s.score ?? '-'}  [${s.sys_id}]`;
const more = data => data.pagination?.has_more ? `\n(more: --offset ${data.pagination.next_offset})` : '';

export const formatSignals = data => data.signals.length ? data.signals.map(signalLine).join('\n') + more(data) : `No ${data.state === 'all' ? '' : `${data.state} `}KPI signals.`;

export function formatSignal(s) {
  const lines = [`${s.type ?? 'Signal'} on ${kpiName(s)}: ${s.open ? 'open' : 'closed'} [${s.sys_id}]`, `  ${s.length ?? '?'} score(s) from ${s.start ?? '?'} to ${s.end ?? '?'}; score ${s.score ?? '-'}; detected ${s.detected ?? '?'} UTC`];
  if (s.baseline) lines.push(`  Baseline: from ${s.baseline.start ?? '?'}, ${s.baseline.points ?? '?'} score(s)${s.baseline.trend ? `, trend ${s.baseline.trend}` : `, average ${s.baseline.average ?? '?'}`}, moving range ${s.baseline.moving_range ?? '?'} (${s.baseline.reset ?? '?'})`);
  if (s.configuration) lines.push(`  Configuration: ${s.configuration.active ? 'active' : 'inactive'}, ${s.configuration.baseline_points ?? '?'} baseline score(s), trend ${s.configuration.trend ?? '?'}; responsible: ${s.configuration.responsible_names || 'nobody'}`);
  lines.push(`  Actions: ${s.actions.length ? '' : 'none'}`, ...s.actions.map(a => `    ${a.on ?? '?'} UTC ${a.action} by ${a.by ?? '?'}: ${a.note ?? ''}`));
  return lines.join('\n');
}

export function formatSummary(d) {
  const lines = [`KPI Signals ${d.feature_enabled === null ? 'may be on or off (sys_properties is not readable by this user)' : d.feature_enabled ? 'is on' : 'is switched off (com.snc.pa.activate_kpi_signals is false)'}: ${d.configurations} configuration(s)${d.configuration_limit !== null ? ` of ${d.configuration_limit} allowed` : ''}, ${d.active} active, ${d.open_signals} open signal(s).`];
  if (d.truncated) lines.push(`Only the first ${MAX_CONFIGS} configurations were read.`);
  if (!d.indicators.length) lines.push('No indicator has KPI Signals switched on. Start with: jsn pa signals enable <indicator>');
  for (const i of d.indicators) {
    lines.push(`${i.indicator.name ?? i.indicator.sys_id}: ${i.active} active, ${i.inactive} inactive, ${i.open_signals} open signal(s)${i.latest_signal ? `, latest ${i.latest_signal}` : ''}`);
    for (const c of i.configurations) lines.push(`  ${c.breakdown ? `${c.breakdown.name} = ${c.element_name ?? c.element}` : 'indicator total'}${c.other_level ? ' (second level or time series)' : ''}: ${c.active ? 'active' : 'inactive'}, ${c.open_signals} open, ${c.responsible_users} responsible  [${c.sys_id}]`);
  }
  return lines.join('\n');
}

const settingsLines = s => [`  Active: ${s.active}; baseline from ${s.baseline_start ?? 'default'}, ${s.baseline_points ?? '?'} score(s), trend ${s.trend ?? '?'}`,
  ...(s.current_baseline_start || s.current_baseline_points ? [`  Current baseline: from ${s.current_baseline_start ?? '?'}, ${s.current_baseline_points ?? '?'} score(s); scores ${s.scores_from ?? '?'} to ${s.scores_to ?? '?'}`] : []),
  `  Responsible: ${s.responsible_users.map(u => u.name || u.sys_id).join(', ') || 'nobody'}; reminders every ${s.reminder_interval ?? '?'}, ${s.reminder_count ?? '?'} time(s); anti-signal factor ${s.anti_signal_factor ?? '?'}`];

export function formatConfig(d) {
  return [`${kpiName(d)}: ${d.configured ? `configured [${d.configuration.sys_id}]` : 'not configured; these are the defaults KPI Details would start from'}`, ...settingsLines(d.settings),
    `  Open signals: ${d.open_signals.length}${d.open_signals_more ? '+' : ''}`, ...d.open_signals.map(s => `    ${signalLine(s)}`)].join('\n');
}

const changeLine = c => c.add ? `  add responsible: ${c.add.map(u => `${u.name}${u.default ? ' (signed-in user, as KPI Details does)' : ''}`).join(', ')}` : c.remove ? `  remove responsible: ${c.remove.map(u => u.name).join(', ')}` : `  ${c.field}: ${c.from ?? '(none)'} -> ${c.to}`;

export function formatConfigWrite(d) {
  const head = d.dry_run ? `Dry run: ${d.action} KPI Signals for ${kpiName(d)}; nothing written.` : `${d.ok ? 'Done' : 'Saved, but it did not read back as asked'}: ${d.action} KPI Signals for ${kpiName(d)}.`;
  const lines = [head, ...(d.changes.length ? d.changes.map(changeLine) : ['  No change: it is already as asked.'])];
  if (!d.dry_run) lines.push('  Now:', ...settingsLines(d.after), ...d.mismatches.map(m => `  Mismatch: ${m}`));
  return lines.join('\n');
}

export function formatDetect(d) {
  const lines = [d.dry_run ? `Dry run: detect signals for ${kpiName(d)}, as opening it in KPI Details does; nothing written.` : `Detected signals for ${kpiName(d)}: ${d.open_signals.length} open, ${d.new_signals.length} new.`];
  lines.push(...d.open_signals.map(s => `  ${signalLine(s)}${d.explanations?.find(e => e.sys_id === s.sys_id)?.text ? `\n    ${d.explanations.find(e => e.sys_id === s.sys_id).text}` : ''}`), ...(d.mismatches || []).map(m => `  Mismatch: ${m}`));
  return lines.join('\n');
}

export function formatAction(d) {
  const what = d.action === 'dismiss' ? 'dismiss' : `reset the baseline from ${d.body.baselineStart} over ${d.body.baselinePoints} score(s) for`;
  if (d.dry_run) return `Dry run: ${what} signal ${d.signal.sys_id} (${d.signal.type}, ${kpiName(d.signal)}) with note "${d.body.note}"; nothing written.`;
  return [`${d.ok ? 'Done' : 'Sent, but it did not read back as asked'}: ${what} signal ${d.signal.sys_id}.`, formatSignal(d.after), ...d.mismatches.map(m => `Mismatch: ${m}`)].join('\n');
}
