// One CI, attribute by attribute: the value in the CMDB, which discovery source put it there, and what each source reported.
// Reads only, and bounded: the CI, its class's rules, its recorded updates and, unless CMDB 360 is off, each source's stored data.
// A read that fails fails the command. Where the rules cannot settle who should have set a value, the answer is null with the reason.
import { boundedReads } from './bounded-reads.js';
import { canHaveRule, isObject, NAME, raw, read, readOrFail, readSources, requireFields, unique } from './cmdb-reconcile-preview.js';
import { MULTISOURCE, durationText, inheritedRefreshNote, leavesOpen, pickOf, readClassChain, readRuleSet, refreshFor, rulesInOrder, secondsOf } from './cmdb-reconciliation.js';
import { errAPI } from './errors.js';

const MAX_REPORTS = 100;
const MAX_COLUMNS = 1000;
export const COLUMNS = Array.from({ length: 55 }, (_, i) => `col${i}`);
export const REPORT_FIELDS = ['ci', 'discovery_source', 'class', 'json', 'sys_updated_on'];

const shown = value => (isObject(value) && value.display_value != null ? String(value.display_value) : raw(value));
const UNTOUCHED = 'A rule covers the whole class, but no source has a recorded update or report on this CI. Add --all to see the source order for each attribute.';
const FLAGS = { true: '1', false: '0' };
// The CMDB and a source's stored data can spell one value two ways: true or 1, 4096 or 4096.0. A version 8.1 is not 8.10.
const plain = value => (FLAGS[value] ?? value).replace(/^(-?\d+)\.0+$/, '$1');
export const same = (x, y) => plain(x) === plain(y);
// Table API date-times are UTC. The display value is in the user's own zone, so styled output shows the stored one.
const isTime = value => /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value);
const about = (table, rows, field, id) => { if (rows.some(row => raw(row[field]) !== id)) throw errAPI(200, `${table} returned a row for another record`); };

/** What one source reported: the JSON it sent, then the columns ServiceNow copies some attributes to. `partial` when the JSON is no use. */
export function reportOf(row, columns, ci) {
  let sent = null;
  try { sent = JSON.parse(raw(row.json)); } catch { /* partial */ }
  const usable = isObject(sent) && Object.keys(sent).some(name => Object.hasOwn(ci, name));
  const values = Object.fromEntries([...columns].map(([name, column]) => [name, raw(row[column])]).filter(([, value]) => value));
  for (const [name, value] of usable ? Object.entries(sent) : []) values[name] = isObject(value) && !Object.hasOwn(value, 'value') ? JSON.stringify(value) : raw(value);
  return { source: raw(row.discovery_source), class: raw(row.class), reported_at: raw(row.sys_updated_on), partial: !usable, values };
}

/** Which colN column holds which attribute for a class. The mapping on the nearest class wins, so it is written last. */
export function columnsFor(mapped, chain) {
  requireFields('cmdb_multisource_column_metadata', mapped, ['table', 'field', 'ms_table_field']);
  return new Map(mapped.map(entry => ({ table: raw(entry.table), field: raw(entry.field), column: raw(entry.ms_table_field) })).filter(entry => COLUMNS.includes(entry.column) && chain.includes(entry.table))
    .sort((x, y) => chain.indexOf(y.table) - chain.indexOf(x.table)).map(entry => [entry.field, entry.column]));
}

async function readReports(sdk, ci, chain, row) {
  const [reports, mapped] = await boundedReads([
    () => read(sdk, 'cmdb_multisource_data', `ci=${ci.sys_id}^ORDERBYDESCsys_updated_on`, [...REPORT_FIELDS, ...COLUMNS], MAX_REPORTS),
    () => read(sdk, 'cmdb_multisource_column_metadata', `tableIN${chain.join(',')}`, ['table', 'field', 'ms_table_field'], MAX_COLUMNS),
  ], work => work());
  const columns = columnsFor(mapped, chain);
  requireFields('cmdb_multisource_data', reports, [...REPORT_FIELDS, ...columns.values()]);
  about('cmdb_multisource_data', reports, 'ci', ci.sys_id);
  return reports.map(entry => reportOf(entry, columns, row));
}

/** Which sources should have set this value, going by the rules, and those ranked above them that went stale. `undecided` is why they do not settle it. */
function judge(field, order, sources, multisource) {
  if (!order.length) return { expected: [], undecided: null };
  const of = new Map(sources.map(entry => [entry.source, entry])), stale = [], undecided = reason => ({ expected: [], undecided: reason });
  // A source that has sent nothing for this attribute never wins, whatever its rank. An empty value counts only where its rule may clear.
  const sent = (rule, { updated_at, value } = of.get(rule.source)) => Boolean(updated_at || value || (value === '' && rule.null_update.includes(field)));
  const ties = (rule, other) => other === rule || (other.level === rule.level && other.rank === rule.rank && of.get(other.source).stale !== true && (sent(other) || of.get(other.source).not_readable));
  for (const rule of order) {
    if (rule.dynamic) return undecided(`A dynamic rule picks the ${pickOf(rule.dynamic)} value here, so no one source is expected.`);
    const { updated_at, stale: old, not_readable } = of.get(rule.source);
    if (not_readable && !updated_at) return undecided(`What ${rule.source} reported could not be read, so the top source is not known.`);
    if (!sent(rule)) continue;
    if (rule.condition) return undecided(`The rule for ${rule.source} has a filter, which is not evaluated, so the top source is not known.`);
    if (old === null) return undecided(`${rule.source} has a refresh rule and no recorded update here, so the top source is not known.`);
    if (old) stale.push(rule.source);
    else return { expected: unique(order.filter(other => ties(rule, other)).map(other => other.source)), stale };
  }
  if (!stale.length && leavesOpen(order, multisource)) return undecided('Every rule here has a filter, which is not evaluated, so any source may be free to update this CI.');
  return { expected: unique(stale), stale: [] };
}

function viewAttribute(field, { row, chain, set, recorded, reports, now }) {
  const order = canHaveRule(field) ? rulesInOrder(field, chain, set) : [], placeOf = source => order.find(rule => rule.source === source);
  const updates = recorded.filter(entry => raw(entry.attribute) === field && raw(entry.discovery_source));
  const reporting = (reports || []).filter(report => Object.hasOwn(report.values, field));
  const sources = unique([...order.filter(rule => rule.source).map(rule => rule.source), ...reporting.map(report => report.source), ...updates.map(entry => raw(entry.discovery_source))]).map(source => {
    const report = reporting.find(entry => entry.source === source), update = updates.find(entry => raw(entry.discovery_source) === source), place = placeOf(source), refresh = place ? refreshFor(source, chain, set) : null;
    const updated = update ? secondsOf(update.updated_on) : null;
    return {
      source, rank: place?.rank ?? null, ...(place && order.at(-1).level > 1 ? { level: place.level } : {}), value: report ? report.values[field] : null, ...(!report && reports?.some(entry => entry.source === source && entry.partial) ? { not_readable: true } : {}), reported_at: report?.reported_at || null, updated_at: update ? raw(update.updated_on) || null : null,
      stale: !refresh ? false : refresh.seconds === null || updated === null ? null : now - updated > refresh.seconds, ...(refresh ? { stale_after: durationText(refresh.seconds) } : {}),
    };
  });
  const readable = Object.hasOwn(row, field), value = readable ? raw(row[field]) : null, display = readable ? shown(row[field]) : null;
  const setBy = updates.length ? raw(updates[0].discovery_source) : null, { expected, undecided, stale = [] } = judge(field, order, sources, set.multisource), wanted = expected.join(' or ');
  const matches = source => { const sent = sources.find(entry => entry.source === source)?.value; return sent == null ? null : same(sent, value ?? '') || same(sent, display ?? ''); };

  const allowed = Boolean(placeOf(setBy)), notes = undecided ? [undecided] : [], agrees = expected.some(matches);
  let flag = null;
  if (!readable) notes.push('This attribute is not on the class, or you cannot read it.');
  else if (undecided === undefined && setBy) {
    if (expected.length) flag = !expected.includes(setBy) && !stale.includes(setBy);
    if (!allowed) notes.push(`The rules do not let ${setBy} update this attribute. ${wanted ? `They let ${wanted}.` : 'No update or report from a source they allow is recorded.'}`);
    if (stale.includes(setBy)) notes.push(`${setBy} is stale (after ${sources.find(entry => entry.source === setBy).stale_after}), so the next update from ${wanted} can replace this value.`);
    if (flag) notes.push(agrees ? `${wanted} reported the same value, so only the source is out of order.` : `${allowed ? `${wanted} ranks above ${setBy} here and is not stale, so the` : 'The'} next update from ${wanted} should replace this value.`);
  } else if (undecided === undefined && expected.length) {
    flag = agrees ? false : expected.some(source => matches(source) === null) ? null : true;
    notes.push(`No source is recorded for this value${flag === null ? '' : `, and it is ${flag ? 'not ' : ''}what ${wanted} reported`}.`);
  } else if (undecided === undefined) notes.push('No update or report from a source the rules allow is recorded.');
  if (!order.length && sources.length > 1) notes.push('No rule covers this attribute, so any source can update it.');
  if (!flag && setBy && readable && !order[0]?.dynamic && matches(setBy) === false) notes.push(`${setBy} last reported ${JSON.stringify(sources.find(entry => entry.source === setBy).value)}, which is not the CMDB value.${order.length && undecided === undefined && !allowed ? ' The rules may have refused it.' : ''}`);
  return {
    attribute: field, value, ...(display !== value ? { display_value: display } : {}), set_by: setBy, set_at: updates.length ? raw(updates[0].updated_on) || null : null,
    ...(order[0]?.dynamic ? { dynamic: order[0].dynamic } : {}), expected_sources: expected, not_from_top_source: flag, sources, notes,
  };
}

export async function showReconciliationData(sdk, ci, { all = false } = {}) {
  if (!NAME.test(ci.class) || ci.class === 'unknown') throw errAPI(200, `The class of CI ${ci.sys_id} could not be read, so its rules are not known.`);
  return readOrFail(async () => {
    const chain = await readClassChain(sdk, ci.class);
    const [set, [row], recorded] = await boundedReads([
      () => readRuleSet(sdk, chain), () => read(sdk, ci.class, `sys_id=${ci.sys_id}`, [], 1, 'all'), () => readSources(sdk, [ci.sys_id]),
    ], work => work());
    if (!row || !Object.hasOwn(row, 'sys_id')) throw errAPI(200, `CI ${ci.sys_id} could not be read from ${ci.class}.`);
    about(ci.class, [row], 'sys_id', ci.sys_id);
    requireFields('cmdb_datasource_last_update', recorded, ['record', 'updated_on']);
    about('cmdb_datasource_last_update', recorded, 'record', ci.sys_id);
    const reports = set.multisource === false ? null : await readReports(sdk, ci, chain, row);
    const now = Date.now() / 1000, context = { row, chain, set, recorded, reports, now };

    // Governed: a rule names it, or more than one source reports it, or a rule for the whole class covers it and a source has touched it.
    const live = set.multisource === false ? set.rules : [...set.rules, ...set.dynamic], named = new Set(live.flatMap(rule => rule.attributes)), whole = live.some(rule => rule.whole_class);
    const reporters = field => unique((reports || []).filter(report => Object.hasOwn(report.values, field)).map(report => report.source)).length;
    const governed = field => canHaveRule(field) && (named.has(field) || reporters(field) > 1 || (whole && (reporters(field) > 0 || recorded.some(entry => raw(entry.attribute) === field))));
    const fields = unique([...Object.keys(row), ...named]), filled = fields.filter(field => Object.hasOwn(row, field) && raw(row[field]) !== ''), picked = fields.filter(field => governed(field) || (all && filled.includes(field)));
    const attributes = picked.map(field => viewAttribute(field, context)).sort((x, y) => ((y.not_from_top_source === true) - (x.not_from_top_source === true)) || x.attribute.localeCompare(y.attribute));

    const warnings = [], partial = unique((reports || []).filter(report => report.partial).map(report => report.source));
    if (set.multisource === false) warnings.push(`CMDB 360 is off (${MULTISOURCE} is false), so what each source reported is not kept. Only the CMDB value and the recorded updates are shown.`);
    else if (!reports.length) warnings.push(`CMDB 360 has no data that you can read for this CI. ${set.multisource ? 'Its class may be excluded, or no source has reported it since CMDB 360 was turned on.' : `${MULTISOURCE} is not set or you cannot read it, so CMDB 360 may be off.`}`);
    if (partial.length) warnings.push(`What ${partial.join(', ')} reported could not be read in full: the stored JSON is not a list of this CI's attributes.`);
    const hidden = unique((reports || []).flatMap(report => Object.keys(report.values))).filter(field => !Object.hasOwn(row, field) && !named.has(field) && canHaveRule(field) && reporters(field) > 1);
    if (hidden.length) warnings.push(`More than one source reports ${hidden.sort().join(', ')}, which you cannot read on this CI or its class does not have.`);
    if (whole && !attributes.length) warnings.push(UNTOUCHED);
    if (!recorded.length || attributes.some(entry => !entry.set_by)) warnings.push('ServiceNow records who set an attribute only once a reconciliation rule is on, and your account may not be able to read every cmdb_datasource_last_update row. A value with no recorded source may still have come from one.');
    if (attributes.some(entry => entry.sources.some(source => source.stale_after && refreshFor(source.source, chain, set).class !== ci.class))) warnings.push(inheritedRefreshNote(ci.class));
    if (set.precedence) warnings.push(`${set.precedence} active cmdb_datasource_precedence row(s) also name this class or one it extends. They are not in this order.`);
    return { ci: { sys_id: ci.sys_id, name: ci.name, class: ci.class }, cmdb_360: set.multisource, attributes, flagged: attributes.filter(entry => entry.not_from_top_source === true).length, omitted: filled.filter(field => !picked.includes(field)).length, ...(warnings.length ? { warnings } : {}) };
  });
}

export function formatReconciliationData(data) {
  const lines = [`${data.ci.name || data.ci.sys_id} (${data.ci.class})`, ''];
  for (const entry of data.attributes) {
    lines.push(`${entry.attribute} = ${isTime(entry.value) ? `${entry.value} UTC` : entry.display_value ?? entry.value ?? '(not readable)'}  ${entry.set_by ? `set by ${entry.set_by}, ${entry.set_at || 'time not known'} UTC` : 'no recorded source'}${entry.not_from_top_source ? `  NOT FROM THE TOP SOURCE (${entry.expected_sources.join(' or ')})` : ''}`,
      ...entry.sources.map(source => `  ${source.rank ?? '-'}  ${source.source}  ${source.value === null ? (source.not_readable ? 'not readable' : data.cmdb_360 === false ? 'value not kept' : 'nothing reported') : source.value === '' ? '(empty)' : isTime(source.value) ? `${source.value} UTC` : source.value}${source.reported_at ? `  reported ${source.reported_at} UTC` : ''}${source.stale ? `  stale (after ${source.stale_after})` : ''}`),
      ...entry.notes.map(note => `  ${note}`), '');
  }
  if (!data.attributes.length && !data.warnings?.includes(UNTOUCHED)) lines.push('No attribute here is covered by a rule or reported by more than one source.', '');
  if (data.omitted) lines.push(`${data.omitted} other attribute(s) have a value. Add --all to see them.`);
  lines.push(...(data.warnings || []).map(warning => `Warning: ${warning}`));
  return lines.join('\n');
}
