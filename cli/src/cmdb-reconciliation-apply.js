// Export, plan, apply and remove the reconciliation rules a class owns: static, dynamic and data refresh rules. Inherited rules are
// read for the view and never written. A plan checks the whole file and only reads; apply plans again from what is stored now.
import { boundedReads } from './bounded-reads.js';
import { NAME, raw, read, readOrFail, unique } from './cmdb-reconcile-preview.js';
import { durationText, readClassChain, readRuleSet, readSourceNames, secondsOf, viewRules } from './cmdb-reconciliation.js';
import { columnChecks, compareRows, fileClass, fileRows, names, refuseProblems, storedRows, toFileRow } from './cmdb-rule-plan.js';
import { readSubclasses, warnOfSaved, writeChanges } from './cmdb-rule-write.js';
import { errNotFoundHint, errUsage } from './errors.js';
import { readWriteContext } from './intended-context.js';

const RULE_TYPES = ['last_reported', 'first_reported', 'most_reported', 'largest_value', 'smallest_value'];
const when = ({ condition: filter }) => (filter ? ` when ${filter.replace(/(\^EQ)+$/, '')}` : '');
// None of the three lists `name`: the platform calculates it from the class and the source or rule type, and drops one that is sent.
const STATIC = { kind: 'static rule', table: 'cmdb_reconciliation_definition', parent: 'applies_to', mark: 'discovery_source',
  fields: { discovery_source: 'text', priority: 'integer', attributes: 'list', null_update: 'list', condition: 'condition', active: 'boolean' },
  defaults: { priority: '100', attributes: '', null_update: '', condition: '', active: 'true' }, required: ['discovery_source', 'priority'], max: { discovery_source: 40 },
  title: values => `${values.discovery_source} (${values.priority}) for ${values.attributes || 'every attribute'}${when(values)}` };
const DYNAMIC = { kind: 'dynamic rule', table: 'cmdb_dynamic_reconciliation_definition', parent: 'applies_to', mark: 'rule_type',
  fields: { rule_type: 'text', attributes: 'list', condition: 'condition', active: 'boolean' },
  defaults: { condition: '', active: 'true' }, required: ['rule_type', 'attributes'], max: { attributes: 5000 }, title: values => `${values.rule_type} for ${values.attributes}${when(values)}` };
const REFRESH = { kind: 'refresh rule', table: 'cmdb_datasource_staleness', parent: 'applies_to', mark: 'discovery_source',
  fields: { discovery_source: 'text', duration: 'duration', active: 'boolean' },
  defaults: { active: 'true' }, required: ['discovery_source', 'duration'], max: { discovery_source: 40 }, title: values => `${values.discovery_source} (${durationText(secondsOf(values.duration))})` };
const SPECS = { rules: STATIC, dynamic_rules: DYNAMIC, refresh_rules: REFRESH };
const KEYS = Object.keys(SPECS);
const each = work => Object.fromEntries(KEYS.map(key => [key, work(SPECS[key], key)]));
const on = row => row.values.active === 'true';
const has = (row, column) => names(row.values[column]);
const condition = row => row.values.condition.replace(/(\^EQ)+$/, '');

async function readOwn(sdk, name) {
  const found = await boundedReads(KEYS, key => storedRows(sdk, SPECS[key], `applies_to=${name}`));
  const label = ({ values }) => `${values.discovery_source || values.rule_type} ${values.attributes}`;
  return each((_, key) => found[KEYS.indexOf(key)].sort((x, y) => Number(x.values.priority || 0) - Number(y.values.priority || 0) || label(x).localeCompare(label(y))));
}
const toFile = (name, own, options) => ({ class: name, ...each((spec, key) => own[key].map(row => toFileRow(spec, row, options))) });
const total = own => KEYS.reduce((sum, key) => sum + own[key].length, 0);

function className(name) {
  if (typeof name !== 'string' || !NAME.test(name)) throw errUsage('Name one CI class by its table name, for example cmdb_ci_linux_server.');
  return name.toLowerCase();
}
const inheritedBy = (name, set) => unique([...set.rules, ...set.dynamic, ...set.refresh].map(rule => rule.class).filter(item => item !== name));

export function exportReconciliation(sdk, given) {
  const name = className(given);
  return readOrFail(async () => {
    const chain = await readClassChain(sdk, name), [own, set] = await Promise.all([readOwn(sdk, name), readRuleSet(sdk, chain)]);
    return { file: toFile(name, own), inherited_from: inheritedBy(name, set) };
  });
}

/** The rule set this class would work from, with the file's rows in place of the stored ones. */
function plannedSet(name, set, rows) {
  const row = item => ({ sys_id: item.sys_id || `new ${item.where}`, class: name });
  const covers = item => ({ condition: item.values.condition || null, attributes: has(item, 'attributes'), whole_class: !has(item, 'attributes').length });
  const swap = (key, stored, shape) => [...stored.filter(rule => rule.class !== name), ...rows[key].filter(on).map(item => ({ ...row(item), ...shape(item) }))];
  return { ...set, rules: swap('rules', set.rules, item => ({ ...covers(item), source: item.values.discovery_source, priority: item.values.priority, null_update: has(item, 'null_update') })).sort((x, y) => x.source.localeCompare(y.source)),
    dynamic: swap('dynamic_rules', set.dynamic, item => ({ ...covers(item), dynamic: item.values.rule_type })),
    refresh: swap('refresh_rules', set.refresh, item => ({ source: item.values.discovery_source, seconds: secondsOf(item.values.duration) })) };
}

// ServiceNow drops these from a rule when it saves it.
const unreconciled = field => field.startsWith('sys_') || ['first_discovered', 'last_discovered', 'discovery_source', 'duplicate_of'].includes(field);
const NOT_NUMERIC = /^(string|reference|boolean|choice|glide_date|glide_date_time|due_date|glide_duration|ip_addr|ip_address|GUID|html|url|email|glide_list|document_id)$/;

/** Two changed or stored rows that claim the same thing, reported once for each pair that the file has a part in. */
function clashes(rows, problems, shared, say) {
  rows.filter(row => !row.invalid.length && (row.values.discovery_source || row.values.rule_type)).forEach((row, i, sound) => sound.slice(i + 1).forEach(other => {
    const both = (row.changed || other.changed) && shared(row, other);
    if (both?.length) problems.push(say(row, other, both.join(', ')));
  }));
}

// ServiceNow takes a refresh rule only from the application that owns the class's table, Global included. The other rule tables have no such limit.
async function foreignRefresh(sdk, name) {
  const [table] = await read(sdk, 'sys_db_object', `name=${name}`, ['sys_scope', 'sys_scope.scope', 'sys_scope.name'], 1), owner = raw(table?.sys_scope);
  if (!owner) return null;
  const selected = await readWriteContext(sdk).catch(() => null); // unread, the plan already warns
  return selected && selected.application_id !== owner ? `ServiceNow takes a new refresh rule for ${name} only while the application its table belongs to is selected: ${raw(table['sys_scope.name'])} (${raw(table['sys_scope.scope'])}). The selected scope is ${selected.scope}.` : null;
}

async function checkRows(sdk, { name, rows, sources, set, refused }, problems, warnings) {
  const { rules, dynamic_rules: dynamic, refresh_rules: refresh } = rows, changed = list => list.filter(row => row.changed);
  if (!sources?.length) warnings.push(`The discovery source list ${sources ? 'is empty' : 'could not be read'}, so source names were not checked.`);
  else for (const row of changed([...rules, ...refresh])) {
    const source = row.values.discovery_source;
    if (!source || sources.includes(source)) continue;
    const near = sources.find(item => item.toLowerCase() === source.toLowerCase());
    problems.push(`${row.where}: "${source}" is not a discovery source on this instance.${near ? ` Did you mean "${near}"?` : ''}`);
  }
  const overlap = (x, y) => has(x, 'attributes').filter(field => has(y, 'attributes').includes(field));
  clashes(rules.filter(on), problems, (x, y) => (x.values.discovery_source !== y.values.discovery_source || condition(x) !== condition(y) ? [] : has(x, 'attributes').length || has(y, 'attributes').length ? overlap(x, y) : ['every other attribute']),
    (x, y, both) => `${x.where} and ${y.where} both rank ${x.values.discovery_source} for ${both}. Keep one.`);
  clashes(refresh.filter(on), problems, (x, y) => (x.values.discovery_source === y.values.discovery_source ? [x.values.discovery_source] : []), (x, y, source) => `${x.where} and ${y.where} both set a refresh period for ${source}. Keep one.`);
  clashes(dynamic, problems, overlap, (x, y, both) => `${x.where} and ${y.where} are dynamic rules that both name ${both}. ServiceNow takes an attribute in one dynamic rule of a class only, active or not.`);
  problems.push(...refused);
  if (set.multisource === false && dynamic.some(row => row.added)) problems.push('A dynamic rule needs CMDB 360, and it is off here (glide.identification_engine.multisource_enabled is false).');

  const added = refresh.filter(row => row.added), foreign = added.length ? await foreignRefresh(sdk, name) : null;
  if (foreign) problems.push(`${added.map(row => row.where).join(', ')}: ${foreign}`);

  const check = columnChecks(sdk, problems, warnings), wanted = changed([...rules, ...dynamic]);
  const table = wanted.length ? await check.table(name, name) : null;
  for (const row of wanted) {
    const { where, values } = row, fields = has(row, 'attributes'), dropped = fields.filter(unreconciled);
    if (dropped.length) problems.push(`${where}: ServiceNow does not reconcile ${dropped.join(', ')}, and drops ${dropped.length === 1 ? 'it' : 'them'} from a rule.`);
    if (values.rule_type && !RULE_TYPES.includes(values.rule_type)) problems.push(`${where}: rule_type must be one of ${RULE_TYPES.join(', ')}, not "${values.rule_type}".`);
    const idle = has(row, 'null_update').filter(field => fields.length && !fields.includes(field));
    if (idle.length) warnings.push(`${where}: null_update names ${idle.join(', ')}, which the rule's attributes leave out, so ServiceNow ignores ${idle.length === 1 ? 'it' : 'them'} there.`);
    if (!table) continue;
    check.columns(where, 'attributes', table, fields.filter(field => !unreconciled(field)));
    check.columns(where, 'null_update', table, has(row, 'null_update'));
    const words = /^(largest|smallest)_value$/.test(values.rule_type) ? fields.filter(field => NOT_NUMERIC.test(Object.values(table.fields).map(columns => columns[field]).find(Boolean)?.type)) : [];
    if (words.length) problems.push(`${where}: ${values.rule_type} takes numeric columns only, and drops ${words.join(', ')}.`);
    await check.condition(where, name, values.condition);
  }
}

const ruleName = rule => `${rule.source ? `${rule.source} (${rule.priority})` : `dynamic ${rule.dynamic}`} on ${rule.class}`;

/** What the new view means for others: inherited rules that lose, sources that tie, classes that inherit the change. */
async function effects(sdk, name, before, after, warnings) {
  const lost = after.overridden.filter(rule => rule.class !== name && rule.overridden_by.includes(name) && !before.overridden.some(old => old.sys_id === rule.sys_id && String(old.attributes) === String(rule.attributes)));
  if (lost.length) warnings.push(`These rules override what ${name} inherits: ${lost.map(rule => `${ruleName(rule)}, for ${Array.isArray(rule.attributes) ? rule.attributes.join(', ') : rule.attributes}`).join('; ')}.`);
  for (const row of after.rows) {
    const tied = row.order.filter(entry => entry.tied);
    if (tied.length) warnings.push(`${unique(tied.map(entry => entry.source)).join(' and ')} share a priority for ${Array.isArray(row.attributes) ? row.attributes.join(', ') : row.attributes}, so the rules do not say which one wins.`);
  }
  try {
    const count = (await readSubclasses(sdk, name)).length;
    if (count) warnings.push(`${count} class(es) extend ${name} and inherit its rules, so this changes them too.`);
  } catch (error) { warnings.push(`The classes that extend ${name} and inherit its rules could not be counted: ${error.message}`); }
}

const byOp = (changes, order) => [...changes].sort((x, y) => order.indexOf(x.op) - order.indexOf(y.op));

// On every save ServiceNow looks for each attribute as text in the class's other dynamic rules, so a name clashes with itself and with any longer name.
const pairs = (mine, theirs) => names(mine).flatMap(field => names(theirs).filter(item => item.toLowerCase().includes(field.toLowerCase())).map(item => [field, item]));
const list = (found, side) => unique(found.map(pair => pair[side])).join(', ');

/** The dynamic rule writes in an order ServiceNow accepts: a rule gives a name up before another takes it, and a short name goes in before a longer one.
 * `refused` names each save that no order gets through, because the writes before it would stay. */
function dynamicTurns(stored, { rows, changes }) {
  const held = new Map(stored.map(row => [row.sys_id, row.values.attributes])), written = rows.filter(row => row.changed), order = [], refused = [], warned = [];
  const left = byOp(changes.map((change, i) => ({ change, op: change.op, row: written[i], was: held.get(change.sys_id), then: change.op === 'delete' ? '' : written[i].values.attributes })), ['delete', 'update', 'insert']);
  const first = (y, x) => pairs(x.then, y.was).length || pairs(y.then, x.then).length;
  while (left.length) {
    const { change, row, was, then } = left.splice(Math.max(0, left.findIndex(x => !left.some(y => y !== x && first(y, x)))), 1)[0];
    order.push(change);
    held.delete(change.sys_id);
    if (change.op === 'delete') continue; // these go first, so every rule still held below is in the plan
    for (const [key, theirs] of held) {
      const other = rows.find(item => (item.sys_id || item.where) === key), stays = item => names(other.values.attributes).includes(item);
      const found = pairs(then, theirs).filter(([field, item]) => field !== item || !stays(item)); // both rules naming one attribute is refused on its own
      const taken = found.filter(([field]) => !names(was).includes(field)), why = `the attributes of ${other.where} hold`;
      if (taken.length) refused.push(`${row.where}: ServiceNow refuses ${list(taken, 0)} here while ${why} ${list(taken, 1)}, because it looks for the text of the name.${taken.some(([, item]) => stays(item)) ? '' : ` Take ${list(taken, 1)} out there with one apply, then add ${list(taken, 0)} here with the next.`}`);
      else if (found.length) warned.push(`${row.where}: ServiceNow may refuse this change, because ${why} ${list(found, 1)} and it looks for the text of ${list(found, 0)}.`);
    }
    held.set(row.sys_id || row.where, then);
  }
  return { order, refused, warned };
}

/** Compare a file with what is stored, check all of it, and say what would be written and which sources would then win. `gone` plans as if the class's own rules were deleted. */
export async function planReconciliation(sdk, file, { deleteMissing = false, gone = false } = {}) {
  const name = fileClass(file, KEYS), problems = [], warnings = [];
  const wanted = each((spec, key) => fileRows(spec, file[key], key, problems));
  return readOrFail(async () => {
    const chain = await readClassChain(sdk, name);
    const [own, set, sources] = await Promise.all([gone ? each(() => []) : readOwn(sdk, name), readRuleSet(sdk, chain), readSourceNames(sdk).catch(() => null)]);
    const compared = each((spec, key) => compareRows(spec, own[key], wanted[key], { deleteMissing: deleteMissing && file[key] !== undefined, problems })), rows = each((_, key) => compared[key].rows), turns = dynamicTurns(own.dynamic_rules, compared.dynamic_rules);
    warnings.push(...turns.warned);
    await checkRows(sdk, { name, rows, sources, set, refused: turns.refused }, problems, warnings);
    refuseProblems(problems);
    const changes = KEYS.flatMap(key => (SPECS[key] === DYNAMIC ? turns.order : byOp(compared[key].changes, ['insert', 'update', 'delete']))), count = op => changes.filter(change => change.op === op).length;
    const before = viewRules(name, chain, set), after = viewRules(name, chain, plannedSet(name, set, rows));
    if (changes.length) await effects(sdk, name, before, after, warnings);
    return { class: name, action: changes.length ? 'update' : 'none', scopes: unique(KEYS.flatMap(key => own[key]).filter(row => changes.some(change => change.sys_id === row.sys_id)).map(row => row.scope)),
      counts: { added: count('insert'), changed: count('update'), deleted: count('delete') }, changes, kept: KEYS.flatMap(key => compared[key].kept), after, warnings };
  });
}

export function planReconciliationRemoval(sdk, given) {
  const name = className(given);
  return readOrFail(async () => {
    const own = await readOwn(sdk, name), plan = await planReconciliation(sdk, { class: name, ...each(() => []) }, { deleteMissing: true });
    const from = unique([...plan.after.rows.flatMap(row => row.inherited_from), ...plan.after.refresh_rules.map(rule => rule.class)]);
    if (!total(own)) throw errNotFoundHint('Own reconciliation rules', name, from.length ? `${name} inherits its rules from ${from.join(', ')}. Removing those would change every class that uses them.` : 'The class has no rule that you can read, own or inherited.');
    const removed = toFile(name, own, { ids: false });
    await warnOfSaved(planReconciliation(sdk, removed, { gone: true }), plan.warnings);
    return { ...plan, action: 'remove', falls_back_to: from, removed };
  });
}

export const writeReconciliation = (sdk, plan, suffix) => writeChanges(sdk, Object.values(SPECS), plan.changes, { parent: plan.class, suffix });
