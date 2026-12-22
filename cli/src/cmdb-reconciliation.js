// Which source may update each attribute of a class, and in what order. Reads only, and bounded: one read of the class ancestry,
// then one each of the static, dynamic and data refresh rules, the older source precedence table and two properties. A read that
// fails, or that comes back without a column, fails the command; it is never shown as "no rule". A property that cannot be read is unknown.
import { boundedReads } from './bounded-reads.js';
import { MAX_RULES, NAME, raw, read, readChains, readOrFail, readRules, requireFields, rulesFor, unique } from './cmdb-reconcile-preview.js';
import { errAPI, errNotFoundHint, errUsage, unknownTableHint } from './errors.js';

const MULTISOURCE = 'glide.identification_engine.multisource_enabled';
const FILL_EMPTY = 'glide.reconciliation.override.null';
const DYNAMIC_FIELDS = ['sys_id', 'applies_to', 'attributes', 'rule_type', 'condition'];
const REFRESH_FIELDS = ['sys_id', 'applies_to', 'discovery_source', 'duration'];
const DAY = 86400;

const list = value => raw(value).split(',').map(name => name.trim()).filter(Boolean);

/** A Duration column holds its length as a date counted from 1970-01-01. */
function secondsOf(value) {
  const at = Date.parse(`${raw(value).trim().replace(' ', 'T')}Z`);
  return Number.isFinite(at) && at >= 0 ? at / 1000 : null;
}

export function durationText(seconds) {
  if (seconds === null) return 'unreadable';
  const parts = [[Math.floor(seconds / DAY), 'd'], [Math.floor(seconds % DAY / 3600), 'h'], [Math.floor(seconds % 3600 / 60), 'm'], [seconds % 60, 's']].filter(([count]) => count);
  return parts.map(([count, unit]) => `${count}${unit}`).join(' ') || '0';
}

/** Nearest class first. Not found and not readable are told apart as far as the instance allows. */
export async function readClassChain(sdk, name) {
  const chain = (await readChains(sdk, [name])).get(name);
  if (chain) return chain;
  if (!(await read(sdk, 'sys_db_object', `nameIN${name}`, ['name'], 1)).length) throw errNotFoundHint('CI class', name, `${unknownTableHint(name)} A user who cannot read sys_db_object gets this answer for every class.`);
  throw errAPI(200, `The parent classes of ${name} could not be read from sys_db_object, so an inherited rule cannot be ruled out.`);
}

/** Every active rule on these classes, with the two properties that change what the rules do (null: no row this user can read). */
export async function readRuleSet(sdk, classes) {
  const rows = async (table, fields) => requireFields(table, await read(sdk, table, `active=true^applies_toIN${classes.join(',')}`, fields, MAX_RULES), fields);
  const [rules, dynamic, refresh, precedence, properties] = await boundedReads([
    () => readRules(sdk, classes, ['null_update']), () => rows('cmdb_dynamic_reconciliation_definition', DYNAMIC_FIELDS), () => rows('cmdb_datasource_staleness', REFRESH_FIELDS),
    () => rows('cmdb_datasource_precedence', ['sys_id', 'applies_to']), () => read(sdk, 'sys_properties', `nameIN${MULTISOURCE},${FILL_EMPTY}`, ['name', 'value'], 2).catch(() => []),
  ], work => work());
  const property = name => { const row = properties.find(entry => raw(entry.name) === name); return row ? raw(row.value) === 'true' : null; };
  return {
    rules: rules.map(({ null_update, ...rule }) => ({ ...rule, whole_class: !rule.attributes.length, null_update: list(null_update) })).sort((x, y) => x.source.localeCompare(y.source)),
    dynamic: dynamic.map(row => { const attributes = list(row.attributes); return { sys_id: raw(row.sys_id), class: raw(row.applies_to), dynamic: raw(row.rule_type), condition: raw(row.condition) || null, attributes, whole_class: !attributes.length }; }),
    refresh: refresh.map(row => ({ sys_id: raw(row.sys_id), class: raw(row.applies_to), source: raw(row.discovery_source), seconds: secondsOf(row.duration) })),
    precedence: precedence.length, multisource: property(MULTISOURCE), fill_empty: property(FILL_EMPTY),
  };
}

/**
 * The rules that decide one attribute, in order. rulesFor ranks each kind: a rule naming the attribute beats a rule for the whole
 * class, then the nearest class wins. Between kinds the same two tests come first, and a dynamic rule wins only a tie. Where every
 * rule at a level has a filter, the next level is listed too, because this never evaluates a filter.
 */
export function rulesInOrder(field, chain, { rules, dynamic, multisource }) {
  const place = rule => (rule.whole_class ? chain.length : 0) + chain.indexOf(rule.class) + (rule.dynamic ? 0 : 0.5);
  const found = [...(multisource === false ? [] : rulesFor(field, chain, dynamic).found), ...rulesFor(field, chain, rules).found];
  const levels = unique(found.map(place)).sort((x, y) => x - y).map(at => found.filter(rule => place(rule) === at));
  const last = levels.findIndex(level => level.some(rule => !rule.condition));
  return (last < 0 ? levels : levels.slice(0, last + 1)).flatMap(level => level.map(rule => ({ ...rule, tied: !rule.dynamic && level.some(other => other.source !== rule.source && Number(other.priority) === Number(rule.priority)) })));
}

/** The refresh rule for a source: the one on the nearest class. */
export const refreshFor = (source, chain, { refresh }) => refresh.filter(rule => rule.source === source).sort((x, y) => chain.indexOf(x.class) - chain.indexOf(y.class))[0] || null;

function rowNotes(order) {
  const ranked = order.filter(entry => entry.source), sources = unique(ranked.map(entry => entry.source)), notes = [];
  const dynamic = order.find(entry => entry.dynamic);
  if (dynamic) notes.push(`A dynamic rule picks the ${dynamic.dynamic.replaceAll('_', ' ')} value across every source${dynamic.condition ? ' on CIs that match its filter' : ''}, so source order and refresh rules do not decide it.`);
  if (sources.length === 1) notes.push(`Only ${sources[0]} may update these.`);
  for (const [i, source] of sources.entries()) {
    const { refresh } = ranked.find(entry => entry.source === source), lower = sources.slice(i + 1);
    if (!refresh || !lower.length) continue;
    notes.push(refresh.seconds === null ? `The refresh rule for ${source} has a duration that could not be read.`
      : refresh.seconds ? `${lower.join(', ')} can update these once ${source}'s last update is more than ${refresh.duration} old.` : `${lower.join(', ')} can update these at any time, because the refresh rule for ${source} is 0.`);
  }
  if (order.some(entry => entry.tied)) notes.push('Two sources share a priority here, so the rules do not say which one wins.');
  if (order.some(entry => entry.condition)) notes.push('A rule with a filter covers only the CIs that match it. The filter is shown, not evaluated.');
  return notes;
}

/** The view of one rule set for one class. Pure, so a plan can show the view its changes would lead to. */
export function viewRules(name, chain, set, { source = null, choices = [], byAttribute = false } = {}) {
  const live = set.multisource === false ? set.rules : [...set.rules, ...set.dynamic];
  const named = unique(live.flatMap(rule => rule.attributes)).sort(), warnings = [], notes = [];
  const decided = new Map([...named, ...(live.some(rule => rule.whole_class) ? [''] : [])].map(field => [field, rulesInOrder(field, chain, set)]));
  const refused = named.filter(field => !decided.get(field).length);
  if (refused.length) warnings.push(`ServiceNow does not reconcile ${refused.join(', ')}, so rules naming them do nothing there.`);

  const groups = new Map();
  for (const [field, found] of decided) {
    if (!found.length) continue;
    const order = found.map(rule => {
      const refresh = rule.dynamic ? null : refreshFor(rule.source, chain, set);
      return { ...rule, refresh: refresh && { duration: durationText(refresh.seconds), seconds: refresh.seconds, class: refresh.class, sys_id: refresh.sys_id } };
    });
    const key = JSON.stringify([byAttribute || !field ? field : null, ...order.map(rule => [rule.dynamic, rule.source, rule.class, rule.condition, rule.tied, rule.refresh?.sys_id])]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ field, order });
  }
  let rows = [...groups.values()].map(members => {
    const order = members[0].order.map((rule, i) => {
      const all = members.map(member => member.order[i]), clears = all.flatMap((entry, at) => (members[at].field ? [members[at].field] : entry.null_update || []).filter(field => entry.null_update?.includes(field)));
      return { ...(rule.dynamic ? { dynamic: rule.dynamic } : { source: rule.source, priority: unique(all.map(entry => entry.priority)).join(', ') }), class: rule.class, condition: rule.condition, ...(rule.tied ? { tied: true } : {}),
        ...(rule.dynamic ? {} : { refresh: rule.refresh }), ...(clears.length ? { may_clear: clears } : {}), rules: unique(all.map(entry => entry.sys_id)) };
    });
    return { attributes: members[0].field ? members.map(member => member.field) : 'every other attribute', order, inherited_from: unique(order.map(entry => entry.class).filter(entry => entry !== name)), notes: rowNotes(order) };
  }).sort((x, y) => (Array.isArray(y.attributes) - Array.isArray(x.attributes)) || (byAttribute ? 0 : y.attributes.length - x.attributes.length));

  const overridden = live.flatMap(rule => {
    const lost = (rule.whole_class ? [''] : rule.attributes).filter(field => decided.get(field)?.length && !decided.get(field).some(entry => entry.sys_id === rule.sys_id));
    if (!lost.length) return [];
    return [{ sys_id: rule.sys_id, ...(rule.dynamic ? { dynamic: rule.dynamic } : { source: rule.source, priority: rule.priority }), class: rule.class, attributes: rule.whole_class ? 'every other attribute' : lost, overridden_by: unique(lost.map(field => decided.get(field).at(-1).class)) }];
  });
  const refresh_rules = set.refresh.map(rule => {
    const nearest = refreshFor(rule.source, chain, set), uses = [...decided.values()].map(found => unique(found.filter(entry => entry.source).map(entry => entry.source))).filter(sources => sources.includes(rule.source));
    const unused = nearest !== rule ? `the rule on ${nearest.class} is nearer` : !uses.length ? `no static rule for ${rule.source} applies to this class` : uses.every(sources => sources.at(-1) === rule.source) ? `no source ranks below ${rule.source}` : null;
    return { source: rule.source, duration: durationText(rule.seconds), seconds: rule.seconds, class: rule.class, in_effect: !unused, ...(unused ? { why_not: unused } : {}), sys_id: rule.sys_id };
  });

  const covered = decided.has('') && decided.get('').length > 0;
  if (rows.length) notes.push(covered ? 'A rule that names an attribute beats a rule for the whole class, whatever its priority.' : 'No rule covers any other attribute, so any source can update those.');
  else notes.push(`No active reconciliation rule that you can read covers ${name}, so any source can overwrite any attribute.`);
  if (rows.some(row => row.order.filter(entry => entry.source).length > 1) && set.fill_empty !== false) notes.push(`A lower-ranked source can still fill an attribute that is empty${set.fill_empty ? '' : `, unless ${FILL_EMPTY} is false: it is not set, or you cannot read it`}.`);
  if (set.dynamic.length && set.multisource === false) warnings.push(`${set.dynamic.length} dynamic rule(s) cover ${unique(set.dynamic.flatMap(rule => (rule.whole_class ? ['every attribute'] : rule.attributes))).join(', ')}, but they do nothing while CMDB 360 is off (${MULTISOURCE} is false).`);
  if (set.dynamic.length && set.multisource === null) warnings.push(`Dynamic rules need CMDB 360, and ${MULTISOURCE} is not set or you cannot read it, so they may do nothing here.`);
  if (set.precedence) warnings.push(`${set.precedence} active cmdb_datasource_precedence row(s) also name this class or one it extends. ServiceNow does not document how they combine with reconciliation rules, so they are not in this order.`);

  let filter;
  if (source) {
    const known = unique([...set.rules.map(rule => rule.source), ...set.refresh.map(rule => rule.source), ...choices]);
    const match = known.find(entry => entry === source) || known.find(entry => entry.toLowerCase() === source.toLowerCase()) || source;
    if (choices.length && !known.includes(match)) warnings.push(`"${source}" is not a discovery source on this instance, so check the spelling.`);
    const has = row => row.order.some(entry => entry.dynamic || entry.source === match);
    const shut = rows.filter(row => !has(row)), ruled = rows.some(row => row.order.some(entry => entry.source === match));
    rows = rows.filter(has).map(row => {
      const sources = unique(row.order.filter(entry => entry.source).map(entry => entry.source)), at = sources.indexOf(match);
      return { ...row, rank: at < 0 ? null : at + 1, of: sources.length };
    });
    filter = { source: match, has_rule: ruled, cannot_update: shut.flatMap(row => row.attributes) };
    if (!ruled) notes.unshift(`${match} has no rule here: it can update only attributes no rule covers${covered ? ', and a rule covers the whole class, so it can update none' : ''}.`);
  }
  return {
    class: name, cmdb_360: set.multisource, ...(filter ? { filter } : {}), rows, overridden, refresh_rules: filter ? refresh_rules.filter(rule => rule.source === filter.source) : refresh_rules, notes, ...(warnings.length ? { warnings } : {}),
  };
}

export async function showReconciliation(sdk, name, { source, byAttribute } = {}) {
  if (typeof name !== 'string' || !NAME.test(name)) throw errUsage('Name one CI class by its table name, for example cmdb_ci_linux_server.');
  if (source !== undefined && (typeof source !== 'string' || !source.trim())) throw errUsage('--source needs one discovery source name.');
  return readOrFail(async () => {
    const className = name.toLowerCase(), chain = await readClassChain(sdk, className);
    const [set, choices] = await Promise.all([readRuleSet(sdk, chain), source ? readSourceNames(sdk) : []]);
    return viewRules(className, chain, set, { source: source?.trim(), choices, byAttribute });
  });
}

/** The discovery sources this instance offers: the choices of cmdb_ci.discovery_source. */
export async function readSourceNames(sdk) {
  return unique((await read(sdk, 'sys_choice', 'name=cmdb_ci^element=discovery_source^inactive=false', ['value'], MAX_RULES)).map(row => raw(row.value)).filter(Boolean));
}

const orderText = entry => `${entry.dynamic ? `dynamic: ${entry.dynamic}` : `${entry.source} (${entry.priority})`}${[entry.condition && `when ${entry.condition}`, entry.refresh && `stale after ${entry.refresh.duration}`, entry.may_clear && `may clear ${entry.may_clear.join(', ')}`].filter(Boolean).map(note => ` [${note}]`).join('')}`;

export function formatReconciliation(data) {
  const lines = [];
  for (const row of data.rows) {
    lines.push(`${Array.isArray(row.attributes) ? `${row.attributes.join(', ')}${row.attributes.length > 1 ? `  (${row.attributes.length})` : ''}` : row.attributes}`,
      `  ${row.order.map(orderText).join('  >  ')}${row.inherited_from.length ? `  from ${row.inherited_from.join(', ')}` : ''}`,
      ...(row.rank ? [`  ${data.filter.source} is rank ${row.rank} of ${row.of}`] : []), ...row.notes.map(note => `  ${note}`), '');
  }
  if (data.filter?.cannot_update.length) lines.push(`${data.filter.source} cannot update: ${data.filter.cannot_update.join(', ')}`, '');
  if (data.overridden.length) lines.push('Overridden here', ...data.overridden.map(rule => `  ${rule.dynamic ? `dynamic ${rule.dynamic}` : `${rule.source} (${rule.priority})`} on ${rule.class}, for ${Array.isArray(rule.attributes) ? rule.attributes.join(', ') : rule.attributes}: the rule on ${rule.overridden_by.join(', ')} applies  [${rule.sys_id}]`), '');
  if (data.refresh_rules.length) lines.push('Data refresh rules', ...data.refresh_rules.map(rule => `  ${rule.source}: stale after ${rule.duration}, on ${rule.class}${rule.in_effect ? '' : `  (no effect: ${rule.why_not})`}`), '');
  lines.push(...data.notes.map(note => `Note: ${note}`), ...(data.warnings || []).map(warning => `Warning: ${warning}`));
  return lines.join('\n');
}
