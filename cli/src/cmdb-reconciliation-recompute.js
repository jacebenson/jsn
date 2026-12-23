// Recompute: ServiceNow rebuilds a class's CI values from the reports it stored for each source (CMDB 360), by the rules as they are now.
// The endpoint is the one the CI Class Manager page uses. Its preview writes nothing; one POST starts the task. ServiceNow takes no filter,
// so a query picks only the CIs the dry run samples. The sample is this file's own comparison, and says so where the rules do not settle a value.
import { boundedReads } from './bounded-reads.js';
import { canHaveRule, isObject, NAME, raw, read, readChains, readOrFail, requireFields, unique } from './cmdb-reconcile-preview.js';
import { COLUMNS, REPORT_FIELDS, columnsFor, reportOf, same } from './cmdb-reconciliation-data.js';
import { MULTISOURCE, pickOf, readRuleSet, rulesInOrder } from './cmdb-reconciliation.js';
import { AppError, CodeAPI, errAPI, errUsage, errUsageHint } from './errors.js';

const API = '/api/now/multisource_recompute', TASKS = 'cmdb_multisource_recomp_task', REPORTS = 'cmdb_multisource_data', NOTHING = 'Nothing was started.';
const SYS_ID = /^[0-9a-f]{32}$/i;
export const MAX_SAMPLE = 50;
export const DEFAULT_LIMIT = 1000;

/** ServiceNow gives its reason in `result.error`, which a plain API error leaves inside the quoted body. */
async function send(sdk, path, options) {
  let response;
  try {
    response = await sdk.request(`${sdk.baseURL}${API}/${path}`, options);
  } catch (error) {
    let reason;
    try { reason = JSON.parse(error.message.replace(/^API error \(status \d+\): /, '')).result.error; } catch { /* some other failure */ }
    throw typeof reason === 'string' && reason ? new AppError(CodeAPI, `ServiceNow refused the recompute: ${reason} ${NOTHING}`, '', error.status) : error;
  }
  return isObject(response) ? response.result : undefined;
}
const ask = (sdk, path) => send(sdk, path, { method: 'GET', readOnly: true });

/** The task ServiceNow is asked for, in the shape the CI Class Manager sends. Every bad option pair is refused here, before any request. */
export function recomputeRequest(name, { childClasses = false, related = [], excluded = '', deleteCis = false, values = {} } = {}) {
  if (typeof name !== 'string' || !NAME.test(name)) throw errUsage('Name one CI class by its table name, for example cmdb_ci_linux_server.');
  const set = Object.keys(values).length > 0;
  if (related.length && !childClasses) throw errUsage('--related needs --child-classes: ServiceNow recomputes related items only together with the child classes.');
  if (!excluded && (deleteCis || set)) throw errUsage(`${deleteCis ? '--delete-cis' : '--set'} needs --exclude-source: it applies to the CIs known only from that source.`);
  if (deleteCis && set) throw errUsage('Choose --delete-cis or --set, not both.');
  if (excluded && !deleteCis && !set) throw errUsageHint(`Say what happens to the CIs known only from ${excluded}: add --delete-cis or --set name=value.`, 'For example, --set operational_status=6 keeps them and marks them retired.');
  return {
    class_to_recompute: name, include_derived_classes: childClasses, ...(related.length ? { related_items: related } : {}), ...(excluded ? { source_to_ignore: excluded } : {}),
    hard_delete: deleteCis, soft_delete_custom_value: Object.entries(values).map(([attribute, value]) => ({ attribute, value })),
  };
}

function countsOf(answer) {
  if (isObject(answer) && answer.error) throw new AppError(CodeAPI, `ServiceNow refused the recompute: ${answer.error} ${NOTHING}`);
  const count = field => { if (!Number.isSafeInteger(answer?.[field]) || answer[field] < 0) throw errAPI(200, `ServiceNow's count of what it would recompute could not be read (${field}). ${NOTHING}`); return answer[field]; };
  return { items: count('total_items'), cis: count('cmdb_items'), related_items: count('related_items'), only: count('cmdb_items_to_delete'), full: answer.max_limit_reached !== false, max: answer.max_limit };
}

const scopeOf = info => `class${info.include_derived_classes ? 'INSTANCEOF' : '='}${info.class_to_recompute}`;

/** What ServiceNow would recompute, from its own preview, with the sources behind it and any task already running for the class. */
export async function planRecompute(sdk, info) {
  const name = info.class_to_recompute, excluded = info.source_to_ignore, enabled = await ask(sdk, 'multisource_enabled');
  if (enabled === false) throw errUsageHint(`CMDB 360 (Multisource CMDB) is off on this instance, so there are no stored reports to recompute from. ${NOTHING}`, `${MULTISOURCE} turns it on. ServiceNow keeps what each source reports only from then on.`);
  if (enabled !== true) throw errAPI(200, `ServiceNow did not say whether CMDB 360 is on. ${NOTHING}`);
  if (info.related_items) {
    const known = (await ask(sdk, `${name}/related-classes`))?.related_items, tables = Array.isArray(known) ? known.map(entry => raw(entry?.value)).filter(Boolean) : null, wrong = tables && info.related_items.filter(table => !tables.includes(table));
    if (!tables) throw errAPI(200, `The related items of ${name} could not be read. ${NOTHING}`);
    if (wrong.length) throw errUsage(`${wrong.join(', ')} is not a related item of ${name}. ${tables.length ? `It has ${tables.join(', ')}` : 'It has none'}. ${NOTHING}`);
  }
  const [task, preview, grouped] = await boundedReads([
    () => ask(sdk, `${name}/task`), () => ask(sdk, `preview?recompute_task_info=${encodeURIComponent(JSON.stringify(info))}`), () => sdk.aggregate(REPORTS, { groupBy: ['discovery_source'], query: scopeOf(info) }),
  ], work => work());
  if (!isObject(task) || typeof task.task_id !== 'string') throw errAPI(200, `ServiceNow did not say whether a recompute is already running for ${name}. ${NOTHING}`);
  const counts = countsOf(preview), groups = Array.isArray(grouped) ? grouped : grouped?.groups || [];
  const sources = groups.map(group => ({ source: raw(group?.groupby_fields?.[0]), reports: Number(group?.stats?.count) })).filter(entry => entry.source).sort((x, y) => x.source.localeCompare(y.source));
  // ServiceNow takes any text as a source to leave out and answers 0, so a wrong name has to be caught here.
  if (excluded && sources.length && !sources.some(entry => entry.source === excluded)) throw errUsage(`No CI of ${name} has a stored report from "${excluded}". The sources there are ${sources.map(entry => entry.source).join(', ')}. ${NOTHING}`);
  return { ...counts, sources, active: task.task_id || null };
}

/** Why a real run is refused, or null. */
export function refusal(info, plan, limit) {
  const name = info.class_to_recompute;
  if (plan.active) return `A recompute is already running for ${name} (${TASKS} ${plan.active}), and ServiceNow allows one at a time for a class.`;
  if (plan.full) return `This is above ServiceNow's own limit of ${plan.max} item(s) for one recompute (glide.identification_engine.multisource.recompute.max.ci.limit).`;
  if (!plan.items) return `No CI of ${name} has a stored report${info.source_to_ignore ? ` from ${info.source_to_ignore}` : ''}, so there is nothing to recompute.${info.include_derived_classes ? '' : ' Add --child-classes to take in the CIs of its child classes.'}`;
  if (plan.items > limit) return `This would recompute ${plan.items} item(s), which is above --limit ${limit}. Raise --limit to go ahead.`;
  return null;
}

/** One attribute after a recompute, from the reports that name it (newest first). `reason` is why the rules do not settle it. */
function settle(order, sent) {
  const agree = sent.every(entry => same(entry.value, sent[0].value)), filtered = order.find(rule => rule.condition);
  if (!order.length) return sent[0];
  // A level after the first is reached only by a CI that the filters before it leave out.
  const open = rule => (rule.condition || rule.level > 1) && { reason: `The ${filtered.dynamic ? 'dynamic rule' : `rule for ${filtered.source}`} has a filter, which is not evaluated.` };
  for (const rule of order) {
    if (rule.dynamic) return open(rule) || (agree ? sent[0] : { reason: `A dynamic rule picks the ${pickOf(rule.dynamic)} value.` });
    const own = sent.find(entry => entry.source === rule.source);
    if (!own) continue;
    if (open(rule)) return open(rule);
    const tie = order.find(other => other !== rule && other.level === rule.level && other.rank === rule.rank && sent.some(entry => entry.source === other.source && !same(entry.value, own.value)));
    return tie ? { reason: `${rule.source} and ${tie.source} share a priority.` } : own;
  }
  return (order.every(rule => rule.condition) && open(filtered)) || { reason: 'No source that the rules allow has reported it.' };
}

/** One CI after a recompute. A refresh rule plays no part: ServiceNow recomputes from the top source even when it is stale. It leaves last_discovered alone. */
function compareCi(row, reports, { chain, set, info }) {
  const kept = reports.filter(entry => entry.source !== info.source_to_ignore), changes = [], undecided = [], hidden = [];
  if (!kept.length && info.hard_delete) return { deleted: true, changes, undecided, hidden };
  const change = (attribute, to, source) => {
    const from = raw(row[attribute]), display = isObject(row[attribute]) ? raw({ value: row[attribute].display_value }) : from;
    if (same(from, to) || same(display, to)) return;
    const reported = reports.some(entry => Object.hasOwn(entry.values, attribute) && [from, display].some(value => same(value, entry.values[attribute])));
    changes.push({ attribute, from, ...(display !== from ? { from_display: display } : {}), to, source, ...(source && from && !reported ? { reported_by_none: true } : {}) });
  };
  const fields = kept.length ? unique(kept.flatMap(entry => Object.keys(entry.values))).filter(field => canHaveRule(field) && field !== 'last_discovered') : info.soft_delete_custom_value.map(entry => entry.attribute);
  for (const field of fields.sort()) {
    if (!Object.hasOwn(row, field)) { hidden.push(field); continue; }
    if (!kept.length) { change(field, info.soft_delete_custom_value.find(entry => entry.attribute === field).value, null); continue; }
    const sent = kept.filter(entry => Object.hasOwn(entry.values, field)).map(entry => ({ source: entry.source, value: entry.values[field] }));
    const { reason: open, source, value } = settle(rulesInOrder(field, chain, set), sent), reason = open || (value === '' && `${source} reported it empty, which a recompute may pass over.`);
    if (!reason) change(field, value, source);
    else if (!sent.every(entry => same(entry.value, raw(row[field])))) undecided.push({ attribute: field, reason, reported: sent });
  }
  return { changes, undecided, hidden };
}

const first = async (sdk, table, query, field, limit) => {
  const rows = await sdk.listStrict(table, new URLSearchParams({ sysparm_query: query, sysparm_fields: field, sysparm_limit: String(limit), sysparm_display_value: 'false', sysparm_exclude_reference_link: 'true' }));
  requireFields(table, rows, [field]);
  return unique(rows.map(row => raw(row[field])).filter(id => SYS_ID.test(id)));
};

/** The first CIs with stored reports, or the first that match `query`, each held against what a recompute would leave on it. */
export async function sampleRecompute(sdk, info, { query = '', size = 20 } = {}) {
  const name = info.class_to_recompute, own = info.include_derived_classes ? '' : `sys_class_name=${name}^`;
  return readOrFail(async () => {
    const ids = query ? await first(sdk, name, `${query.replace(/\^$/, '').split('^NQ').map(branch => `${own}${branch}`).join('^NQ')}^ORDERBYsys_id`, 'sys_id', size)
      : (await first(sdk, REPORTS, `${scopeOf(info)}${info.source_to_ignore ? `^discovery_source=${info.source_to_ignore}` : ''}^ORDERBYci`, 'ci', size * 10)).slice(0, size);
    const rows = ids.length ? await read(sdk, REPORTS, `ciIN${ids.join(',')}^ORDERBYDESCsys_updated_on`, [...REPORT_FIELDS, ...COLUMNS], ids.length * 20) : [];
    requireFields(REPORTS, rows, REPORT_FIELDS);
    const of = id => rows.filter(row => raw(row.ci) === id), picked = ids.filter(id => of(id).length && (!info.source_to_ignore || of(id).some(row => raw(row.discovery_source) === info.source_to_ignore)));
    const classOf = id => raw(of(id)[0].class), classes = unique(picked.map(classOf)).filter(entry => NAME.test(entry));
    const chains = classes.length ? await readChains(sdk, classes) : new Map(), tables = unique([...chains.values()].flat());
    const [set, mapped, ...records] = classes.length ? await boundedReads([
      () => readRuleSet(sdk, tables), () => read(sdk, 'cmdb_multisource_column_metadata', `tableIN${tables.join(',')}`, ['table', 'field', 'ms_table_field'], 2000),
      ...classes.map(entry => () => read(sdk, entry, `sys_idIN${picked.filter(id => classOf(id) === entry).join(',')}`, [], picked.length, 'all')),
    ], work => work()) : [null, []];
    const found = new Map(records.flat().map(row => [raw(row.sys_id), row])), cis = [], not_compared = [], hidden = new Set();
    let compared = 0;
    for (const id of picked) {
      const row = found.get(id), names = unique(of(id).map(entry => raw(entry.class))), chain = chains.get(classOf(id)), label = { sys_id: id, name: row ? raw(row.name) : null };
      const skip = reason => not_compared.push({ ...label, reason });
      if (names.length > 1) { skip(`Its sources reported it under more than one class (${names.sort().join(', ')}), and ServiceNow skips such a CI.`); continue; }
      if (!row) { skip(`${names[0]} has no record of it: it was deleted, or you cannot read it.`); continue; }
      if (!chain) { skip(`The parent classes of ${names[0]} could not be read, so its rules are not known.`); continue; }
      const columns = columnsFor(mapped, chain);
      requireFields(REPORTS, of(id), [...columns.values()]);
      const reports = of(id).map(entry => reportOf(entry, columns, row)).sort((x, y) => y.reported_at.localeCompare(x.reported_at)), partial = reports.filter(entry => entry.partial).map(entry => entry.source);
      if (partial.length) { skip(`What ${partial.join(', ')} reported could not be read in full.`); continue; }
      const { deleted, changes, undecided, hidden: unread } = compareCi(row, reports, { chain, set: { ...set, multisource: true }, info });
      compared++;
      unread.forEach(field => hidden.add(field));
      if (deleted || changes.length || undecided.length) cis.push({ ...label, class: names[0], ...(deleted ? { deleted } : {}), changes, ...(undecided.length ? { undecided } : {}) });
    }
    const changed = cis.filter(entry => entry.deleted || entry.changes.length), attributes = unique(changed.flatMap(entry => entry.changes.map(change => change.attribute)));
    return {
      sample: { ...(query ? { query, picked: ids.length, without_reports: ids.length - picked.length } : {}), compared, would_change: changed.length, not_settled: cis.length - changed.length,
        attributes: attributes.map(attribute => ({ attribute, cis: changed.filter(entry => entry.changes.some(change => change.attribute === attribute)).length })).sort((x, y) => y.cis - x.cis || x.attribute.localeCompare(y.attribute)),
        cis, ...(not_compared.length ? { not_compared } : {}) },
      hidden: [...hidden].sort(), precedence: set?.precedence || 0,
    };
  });
}

/** The dry run: ServiceNow's own counts, and the sample. */
export async function previewRecompute(sdk, info, { limit, query, size }) {
  const plan = await planRecompute(sdk, info), { sample, hidden, precedence } = await sampleRecompute(sdk, info, { query, size }), blocked = refusal(info, plan, limit), warnings = [];
  const typed = sample.cis.flatMap(entry => entry.changes).filter(change => change.reported_by_none).length;
  if (blocked) warnings.push(`A real run would be refused. ${blocked}`);
  if (typed) warnings.push(`${typed} of the values to be replaced match no source's report, so they may have been typed by hand. A recompute replaces them all the same.`);
  if (plan.items && (!plan.sources.length || (!query && !sample.compared && !sample.not_compared))) warnings.push('What each source reported (cmdb_multisource_data) could not be read, so the sample is empty.');
  if (plan.related_items) warnings.push(`${plan.related_items} related item(s) would be recomputed too. The sample does not cover them.`);
  if (hidden.length) warnings.push(`Not compared, because you cannot read them on the CI or its class does not have them: ${hidden.join(', ')}.`);
  if (precedence) warnings.push(`${precedence} active cmdb_datasource_precedence row(s) also name these classes. The sample does not take them into account.`);
  return { ...describe(info, plan), dry_run: true, limit, over_limit: plan.items > limit, active_task: plan.active, sample, ...(warnings.length ? { warnings } : {}) };
}

const customValues = info => Object.fromEntries(info.soft_delete_custom_value.map(({ attribute, value }) => [attribute, value]));

export function describe(info, plan) {
  return {
    class: info.class_to_recompute, child_classes: info.include_derived_classes, cis: plan.cis, ...(info.related_items ? { related_tables: info.related_items, related_items: plan.related_items } : {}), sources: plan.sources,
    ...(info.source_to_ignore ? { excluded_source: info.source_to_ignore, known_only_from_excluded_source: { cis: plan.only, action: info.hard_delete ? 'delete' : { set: customValues(info) } } } : {}),
  };
}

/** Starts the task. ServiceNow begins at once, so an answer that names no task is reported as one that may have started. */
export async function startRecompute(sdk, info) {
  const id = (await send(sdk, 'task', { method: 'POST', body: JSON.stringify(info) }))?.task_id;
  if (typeof id !== 'string' || !SYS_ID.test(id)) throw errAPI(200, `ServiceNow named no task, so the recompute may have started. Look at ${TASKS} for ${info.class_to_recompute} before you try again.`);
  const number = await read(sdk, TASKS, `sys_id=${id}`, ['sys_id', 'number'], 1).then(rows => raw(rows[0]?.number) || null, () => null);
  return { table: TASKS, sys_id: id, number };
}

/** What is overwritten, for the confirmation and the summary. */
export const itemsText = (info, plan) => `${plan.cis} CI(s) of ${info.class_to_recompute}${info.include_derived_classes ? ' and its child classes' : ''}${plan.related_items ? ` and ${plan.related_items} related item(s)${info.related_items ? ` in ${info.related_items.join(', ')}` : ''}` : ''}`;
export const sampleText = sample => `${sample.would_change} of ${sample.compared} CI(s) would change${sample.not_settled ? `; ${sample.not_settled} more not settled by the rules` : ''}`;
export const knownOnly = (info, plan) => (info.hard_delete ? `delete ${plan.only} CI(s) known only from ${info.source_to_ignore}` : `set ${Object.entries(customValues(info)).map(([name, value]) => `${name}=${value}`).join(', ')} on ${plan.only} CI(s) known only from ${info.source_to_ignore}`);

export function formatRecompute(data) {
  const { sample } = data, only = data.known_only_from_excluded_source, text = value => (value === '' ? '(empty)' : value), plural = data.child_classes ? ' and its child classes' : '';
  const lines = [`Dry run for ${data.class}${plural}: nothing was changed.`, `${data.cis} CI(s) would be recomputed.${data.sources.length ? ` Reports stored for the class: ${data.sources.map(entry => `${entry.source} ${entry.reports}${entry.source === data.excluded_source ? ' (left out)' : ''}`).join(', ')}` : ''}`];
  if (only) lines.push(`Without ${data.excluded_source}, ${only.cis} CI(s) known only from it would ${only.action === 'delete' ? 'be deleted' : `get ${Object.entries(only.action.set).map(([name, value]) => `${name}=${value}`).join(', ')}`}.`);
  lines.push(`Sample${sample.query ? ` (${sample.query})` : ''}: ${sampleText(sample)}${sample.without_reports ? `; ${sample.without_reports} more matched but have no stored report${only ? ` from ${data.excluded_source}` : ''}` : ''}`, '');
  for (const entry of sample.cis) {
    lines.push(`${entry.name || entry.sys_id}${entry.deleted ? '  DELETED' : ''}`, ...entry.changes.map(change => `  ${change.attribute}: ${text(change.from_display ?? change.from)} → ${text(change.to)}${change.source ? `  (${change.source})` : ''}${change.reported_by_none ? '  no source reports the old value' : ''}`),
      ...(entry.undecided || []).map(open => `  ${open.attribute}: not settled. ${open.reason} Reported: ${open.reported.map(({ source, value }) => `${source} ${text(value)}`).join(', ')}`), '');
  }
  lines.push(...(sample.not_compared || []).map(entry => `Not compared: ${entry.name || entry.sys_id}. ${entry.reason}`), ...(data.warnings || []).map(warning => `Warning: ${warning}`));
  return lines.join('\n').trimEnd();
}
