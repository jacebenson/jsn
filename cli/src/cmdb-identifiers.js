// How IRE identifies a class: the rule that applies, its entries, and the parents a dependent class needs. Reads only, and
// bounded: each level of the walk is one class ancestry read, then one read of each rule table for that level's classes. A read
// that fails, or that comes back without a column, fails the command; it is never shown as "no rule".
import { boundedReads } from './bounded-reads.js';
import { NAME, raw, read, readChains, readOrFail, requireFields, unique } from './cmdb-reconcile-preview.js';
import { errAPI, errNotFoundHint, errUsage, unknownTableHint } from './errors.js';

const MAX_ROWS = 2000;
const MAX_LEVELS = 8;
const MAX_EXPLAINED = 5;
// A condition on a regular entry counts only while this property is true. ServiceNow ships it off, usually with no row.
const CONDITIONS = 'glide.identification_engine.enable_identifier_optional_condition';
// Dynamic IRE identifies hardware classes with its own algorithms and leaves their rules unused, except in a class an admin excludes.
const DYNAMIC = 'glide.identification_engine.dynamic_ire_enabled';
const EXCLUDED = 'cmdb_dynamic_ire_skip_class';
const TABLES = {
  cmdb_identifier: { by: 'applies_to', fields: ['sys_id', 'name', 'applies_to', 'independent', 'active'] },
  cmdb_identifier_entry: { by: 'identifier.applies_to', fields: ['sys_id', 'identifier', 'attributes', 'order', 'table', 'condition', 'active', 'exact_count_match', 'allow_fallback', 'allow_null_attribute', 'hybrid_entry_ci_criterion_attributes'] },
  cmdb_related_entry: { by: 'identifier.applies_to', fields: ['sys_id', 'identifier', 'attributes', 'order', 'table', 'condition', 'active', 'referenced_field', 'allow_null_attribute'] },
  cmdb_metadata_containment: { by: 'ci_type', fields: ['sys_id', 'ci_type', 'parent_id', 'parent_id.ci_type', 'rel_type.name', 'is_reverse'] },
  cmdb_metadata_hosting: { by: 'parent_type', fields: ['sys_id', 'parent_type', 'child_type', 'rel_type.name', 'is_reverse'] },
};

const isTrue = value => raw(value) === 'true';
const list = value => raw(value).split(',').map(name => name.trim()).filter(Boolean);
const byOrder = (x, y) => x.order - y.order || x.sys_id.localeCompare(y.sys_id);
const VERB = { containment: 'contained by', hosting: 'hosted on' };

function shapeEntry(row, applies) {
  const ciAttributes = list(row.hybrid_entry_ci_criterion_attributes), table = raw(row.table);
  return { order: Number(raw(row.order)), type: table === applies ? 'regular' : ciAttributes.length ? 'hybrid' : 'lookup', table, attributes: list(row.attributes), ...(ciAttributes.length ? { ci_attributes: ciAttributes } : {}),
    condition: raw(row.condition) || null, allow_null: isTrue(row.allow_null_attribute), allow_fallback: isTrue(row.allow_fallback), exact_count: isTrue(row.exact_count_match), active: isTrue(row.active), sys_id: raw(row.sys_id) };
}

/** One rule as the walk holds it, from rows in the Table API's form. */
export function shapeRule(row, entries, related) {
  const applies = raw(row.applies_to);
  return { class: applies, name: raw(row.name), sys_id: raw(row.sys_id), independent: isTrue(row.independent), active: isTrue(row.active),
    entries: entries.map(entry => shapeEntry(entry, applies)).sort(byOrder), related: related.map(shapeRelated).sort(byOrder) };
}

const shapeRelated = row => ({ order: Number(raw(row.order)), table: raw(row.table), referenced_field: raw(row.referenced_field), attributes: list(row.attributes),
  condition: raw(row.condition) || null, allow_null: isTrue(row.allow_null_attribute), active: isTrue(row.active), sys_id: raw(row.sys_id) });

/** Read the five rule tables for these classes and file each row under the class it is defined on. */
async function readRuleTables(sdk, classes, store) {
  const fresh = classes.filter(name => !store.read.has(name));
  if (!fresh.length) return;
  fresh.forEach(name => store.read.add(name));
  const names = Object.keys(TABLES);
  const rows = Object.fromEntries((await boundedReads(names, async table => requireFields(table,
    await read(sdk, table, `${TABLES[table].by}IN${fresh.join(',')}`, TABLES[table].fields, MAX_ROWS), TABLES[table].fields))).map((found, i) => [names[i], found]));
  const of = (table, id) => rows[table].filter(row => raw(row.identifier) === id);
  for (const row of rows.cmdb_identifier) store.rules.push(shapeRule(row, of('cmdb_identifier_entry', raw(row.sys_id)), of('cmdb_related_entry', raw(row.sys_id))));
  // A containment row with no parent row only names the top of a containment group, so it asks nothing of its class.
  const dependency = (kind, row, defined_on, parent) => {
    const type = raw(row['rel_type.name']), reverse = isTrue(row.is_reverse);
    // A containment rule reads parent-to-class and a hosting rule class-to-parent; is_reverse turns either round.
    const parentFirst = (kind === 'containment') !== reverse;
    return { kind, parent, defined_on, type: type || null, parentFirst, sys_id: raw(row.sys_id) };
  };
  store.dependencies.push(
    ...rows.cmdb_metadata_containment.filter(row => raw(row.parent_id)).map(row => dependency('containment', row, raw(row.ci_type), raw(row['parent_id.ci_type']))),
    ...rows.cmdb_metadata_hosting.map(row => dependency('hosting', row, raw(row.parent_type), raw(row.child_type))));
}

/** The rule in force for a class (nearest active rule with an active entry), then each parent rule its entries may fall back to. */
function rulesInForce(chain, store) {
  const inForce = [], passedOver = [];
  for (const name of chain) {
    const own = store.rules.filter(rule => rule.class === name).sort((x, y) => x.sys_id.localeCompare(y.sys_id));
    const usable = own.filter(rule => rule.active && rule.entries.some(entry => entry.active));
    if (!inForce.length) passedOver.push(...own.filter(rule => !usable.includes(rule)));
    if (!usable.length) continue;
    inForce.push({ ...usable[0], duplicates: usable.length - 1 });
    // ServiceNow documents fallback for dependent rules only.
    if (usable[0].independent || !usable[0].entries.some(entry => entry.active && entry.allow_fallback)) break;
  }
  return { rule: inForce[0] || null, fallback: inForce.slice(1), passedOver };
}

function findCycles(start, nodes) {
  const cycles = [], done = new Set();
  const visit = (name, path) => {
    if (path.includes(name)) { cycles.push([...path.slice(path.indexOf(name)), name]); return; }
    if (done.has(name)) return;
    for (const step of nodes.get(name)?.steps || []) visit(step.parent, [...path, name]);
    done.add(name);
  };
  visit(start, []);
  return cycles;
}

function describeStep(step, nodes, path = []) {
  const next = nodes.get(step.parent)?.steps || [];
  const text = `${VERB[step.kind]} ${step.parent}`;
  if (step.parent_independent) return `${text} (independent)`;
  return next.length === 1 && !path.includes(step.parent) ? `${text}, which is ${describeStep(next[0], nodes, [...path, step.parent])}` : `${text}${next.length > 1 ? ', which has its own choice of parents' : ''}`;
}

/** A true or false property, or null when it has no row this user can read. */
async function flag(sdk, name) {
  const [row] = await read(sdk, 'sys_properties', `name=${name}`, ['name', 'value'], 1).catch(() => []);
  return row ? isTrue(row.value) : null;
}

/** Which of these classes Dynamic IRE identifies. `on` is null when the property has no row this user can read, as on a release without it. */
async function dynamicIre(sdk, chains) {
  const hardware = [...chains].filter(([, chain]) => chain.includes('cmdb_ci_hardware'));
  if (!hardware.length) return { on: false, classes: [], hardware: false };
  const on = await flag(sdk, DYNAMIC);
  if (!on) return { on, classes: [], hardware: true };
  const rows = await read(sdk, EXCLUDED, `classIN${unique(hardware.flatMap(([, chain]) => chain)).join(',')}^active=true`, ['class'], MAX_ROWS).catch(() => null);
  const excluded = (rows || []).map(row => raw(row.class));
  return { on, hardware: true, unread: !rows, classes: hardware.filter(([, chain]) => !chain.some(name => excluded.includes(name))).map(([name]) => name) };
}

export async function showIdentifiers(sdk, name, options) {
  if (typeof name !== 'string' || !NAME.test(name)) throw errUsage('Name one CI class by its table name, for example cmdb_ci_linux_server.');
  return readOrFail(() => walk(sdk, name.toLowerCase(), options));
}

/** `planned` shows the answer as it would be with one class's rule replaced, or with no rule when its `rule` is null. */
async function walk(sdk, name, { all = false, planned = null } = {}) {
  const store = { read: new Set(), rules: [], dependencies: [] }, nodes = new Map(), chains = new Map(), warnings = [];
  let level = [name], cut = false;
  for (let depth = 1; level.length; depth++) {
    if (depth > MAX_LEVELS) { cut = true; warnings.push(`The parent chain goes deeper than ${MAX_LEVELS} levels, so ${level.join(', ')} and anything above were not read.`); break; }
    for (const [key, chain] of await readChains(sdk, level)) chains.set(key, chain);
    if (depth === 1 && !chains.has(name)) {
      if (!(await read(sdk, 'sys_db_object', `nameIN${name}`, ['name'], 1)).length) throw errNotFoundHint('CI class', name, `${unknownTableHint(name)} A user who cannot read sys_db_object gets this answer for every class.`);
      throw errAPI(200, `The parent classes of ${name} could not be read from sys_db_object, so an inherited rule cannot be ruled out.`);
    }
    const readable = level.filter(key => chains.has(key));
    if (readable.length) await readRuleTables(sdk, unique(readable.flatMap(key => chains.get(key))), store);
    if (planned) store.rules = [...store.rules.filter(rule => rule.class !== planned.class), ...(planned.rule ? [planned.rule] : [])];
    for (const key of readable) {
      const node = rulesInForce(chains.get(key), store);
      node.steps = !node.rule || node.rule.independent ? [] : chains.get(key).flatMap(defined => store.dependencies.filter(step => step.defined_on === defined)).map(step => ({ level: depth, class: key, ...step }));
      const unseen = node.steps.filter(step => !step.parent);
      if (unseen.length) warnings.push(`${unseen.length} containment rule(s) for ${key} name a parent that no longer exists or is hidden from this user, so they are left out.`);
      // A class and the class it extends can both name the same parent; the nearer rule says it once.
      const same = step => [step.kind, step.parent, step.type, step.parentFirst].join();
      node.steps = node.steps.filter((step, i, found) => step.parent && found.findIndex(other => same(other) === same(step)) === i);
      nodes.set(key, node);
    }
    for (const key of level.filter(entry => !chains.has(entry))) nodes.set(key, { rule: null, fallback: [], passedOver: [], steps: [], unreadable: true });
    level = unique([...nodes.values()].flatMap(node => node.steps.map(step => step.parent))).filter(key => !nodes.has(key));
  }

  const steps = [...nodes.values()].flatMap(node => node.steps);
  for (const step of steps) step.parent_independent = nodes.get(step.parent)?.rule?.independent ?? null;
  const { rule, fallback } = nodes.get(name);
  // Null when nothing independent was found but part of the chain was not read.
  const reaches = Boolean(rule?.independent || steps.some(step => step.parent_independent)) || (cut || [...nodes.values()].some(node => node.unreadable) ? null : false);

  for (const [key, node] of nodes) {
    for (const passed of node.passedOver) warnings.push(`The ${passed.class} rule ${!passed.active ? 'is inactive' : passed.entries.length ? 'has no active entry' : 'has no entries that you can read'}, so it was passed over for ${key}.`);
    if (node.unreadable) warnings.push(`${key} is named as a parent, but the class could not be read, so its rule is unknown.`);
    else if (!node.rule) warnings.push(`No identification rule that you can read covers ${key}: neither the class nor any class it extends has an active one.`);
    else if (!node.rule.independent && !node.steps.length) warnings.push(`${key} is dependent, but no containment or hosting rule that you can read covers it. Without one, IRE cannot identify it from a payload.`);
    for (const step of node.steps) if (!step.type) warnings.push(`The relationship type of the ${step.kind} rule between ${key} and ${step.parent} could not be read.`);
  }
  for (const cycle of findCycles(name, nodes)) warnings.push(`The parent rules form a cycle: ${cycle.join(', ')}.`);
  if (rule && reaches === false && steps.length) warnings.push(`No parent of ${name} leads to an independent class.`);

  const ofParents = pick => unique(steps.map(step => step.parent)).flatMap(key => pick(nodes.get(key) || { fallback: [] })).filter(Boolean);
  const parentRules = ofParents(node => [node.rule]), parentFallbacks = ofParents(node => node.fallback);
  const listed = [...new Map([rule, ...fallback, ...parentRules, ...parentFallbacks].filter(Boolean).map(item => [item.sys_id, item])).values()];
  for (const item of listed) {
    if (item.duplicates) warnings.push(`${item.class} has ${item.duplicates + 1} active rules, and ServiceNow expects one; the first by sys_id is shown.`);
    const orders = item.entries.filter(entry => entry.active).map(entry => entry.order);
    for (const order of unique(orders.filter((value, i) => orders.indexOf(value) !== i))) warnings.push(`More than one ${item.class} entry has priority ${order}; ServiceNow tries those in random order.`);
  }
  const conditional = listed.flatMap(item => item.entries).filter(entry => entry.condition);
  const regular = conditional.filter(entry => entry.type === 'regular' && (all || entry.active));
  const applies = regular.length ? await flag(sdk, CONDITIONS) : null;
  const engine = await dynamicIre(sdk, chains), dynamic = engine.classes.includes(name);
  for (const entry of conditional) entry.condition_applies = entry.type === 'regular' ? applies : true;
  if (regular.length && !applies) warnings.push(`${applies === false ? `${CONDITIONS} is false, so IRE ignores` : `${CONDITIONS} is not set, or you cannot read it. ServiceNow's default is false, which makes IRE ignore`} the condition on a regular entry.`);
  const visible = rows => (all ? rows : rows.filter(row => row.active));
  const shape = ({ duplicates: _duplicates, active: _active, ...item }) => ({ ...item, entries: visible(item.entries), related: visible(item.related) });
  const hiddenRows = key => (all ? 0 : listed.reduce((count, item) => count + item[key].filter(row => !row.active).length, 0));
  const passedOver = [...new Map([...nodes.values()].flatMap(node => node.passedOver).map(item => [item.sys_id, item])).values()];

  const ref = item => ({ class: item.class, sys_id: item.sys_id });
  const above = [rule, ...fallback].filter(Boolean).map(item => item.sys_id);
  const others = rows => [...new Map(rows.filter(item => !above.includes(item.sys_id)).map(item => [item.sys_id, item])).values()];
  const main = others(parentRules);
  const own = rule?.class === name;
  const direct = nodes.get(name).steps;
  const byEngine = parentRules.length ? unique(steps.map(step => step.parent)).filter(key => engine.classes.includes(key) && key !== name) : [];
  if (engine.unread) warnings.push(`${EXCLUDED} could not be read, so a class excluded from Dynamic IRE would look the same here.`);
  if (engine.on === null) warnings.push(`${DYNAMIC} is not set, or you cannot read it. Where it is true, IRE identifies hardware classes without these rules.`);
  if (byEngine.length) warnings.push(`Dynamic IRE is on, so IRE identifies ${byEngine.slice(0, MAX_EXPLAINED).join(', ')}${byEngine.length > MAX_EXPLAINED ? ` and ${byEngine.length - MAX_EXPLAINED} more parent class(es)` : ''} without the rule shown for the parent.`);
  const explanation = [];
  if (dynamic) explanation.push(`Dynamic IRE is on and identifies ${name} with its own algorithms${rule ? `, so the ${own ? 'rule' : `inherited ${rule.class} rule`} below is not used. It applies only where Dynamic IRE is off, or where ${EXCLUDED} excludes the class` : ''}.`);
  else if (rule) {
    explanation.push(`${name} ${own ? 'has its own rule' : `inherits the ${rule.class} rule`}, which is ${rule.independent ? 'independent: IRE needs only the attributes below' : 'dependent: IRE must identify a parent CI first'}.`);
    if (fallback.length) explanation.push(`If no entry matches, IRE may fall back to the ${fallback.map(item => item.class).join(', then ')} rule.`);
  }
  if (direct.length === 1) explanation.push(`${name} is ${describeStep(direct[0], nodes, [name])}.`);
  if (direct.length > 1) explanation.push(`A payload needs one of these parents: ${direct.slice(0, MAX_EXPLAINED).map(step => describeStep(step, nodes, [name])).join('; ')}${direct.length > MAX_EXPLAINED ? `; or one of ${direct.length - MAX_EXPLAINED} more under "parents"` : ''}.`);

  return {
    class: name,
    dynamic_ire: engine.hardware && !engine.on ? engine.on : dynamic,
    rule: rule ? { ...shape(rule), inherited: !own } : null,
    fallback_rules: fallback.map(shape),
    parents: steps.map(({ level: at, class: key, kind, parent, parent_independent, defined_on, type, parentFirst, sys_id }) => ({ level: at, class: key, kind, parent, parent_independent, defined_on,
      relationship: { type, parent: parentFirst ? parent : key, child: parentFirst ? key : parent },
      parent_rule: nodes.get(parent)?.rule ? ref(nodes.get(parent).rule) : null, parent_fallback_rules: (nodes.get(parent)?.fallback || []).map(ref), sys_id })),
    parent_rules: main.map(shape),
    parent_fallback_rules: others(parentFallbacks).filter(item => !main.includes(item)).map(shape),
    reaches_independent: reaches,
    hidden: { rules: all ? 0 : passedOver.length, entries: hiddenRows('entries'), related: hiddenRows('related') },
    ...(all && passedOver.length ? { inactive_rules: passedOver } : {}),
    explanation,
    ...(warnings.length ? { warnings } : {}),
  };
}

const entryLine = entry => `  ${String(entry.order).padStart(5)}  ${entry.attributes.join(', ')}${entry.ci_attributes ? ` + ${entry.ci_attributes.join(', ')} on the CI` : ''}${entry.type === 'regular' ? '' : `  in ${entry.table}`}${[
  entry.condition && `${entry.condition_applies ? 'when' : entry.condition_applies === false ? 'condition ignored:' : 'condition off by default:'} ${entry.condition}`, entry.allow_null && 'nulls allowed', entry.allow_fallback && 'may fall back', entry.exact_count && 'exact count', !entry.active && 'inactive'].filter(Boolean).map(note => `  [${note}]`).join('')}`;
const relatedLine = entry => `  ${String(entry.order).padStart(5)}  ${entry.table}.${entry.referenced_field}: ${entry.attributes.join(', ')}${[entry.condition && `when ${entry.condition}`, entry.allow_null && 'nulls allowed', !entry.active && 'inactive'].filter(Boolean).map(note => `  [${note}]`).join('')}`;

function ruleLines(title, rule) {
  return [`${title}: ${rule.class} (${rule.independent ? 'independent' : 'dependent'})  ${rule.name}  [${rule.sys_id}]`, ...rule.entries.map(entryLine),
    ...(rule.related.length ? ['  Related items (never used to identify the CI)', ...rule.related.map(relatedLine)] : [])];
}

export function formatIdentifiers(data, { planned = false } = {}) {
  const lines = [...data.explanation];
  if (data.rule) lines.push('', ...ruleLines(data.rule.inherited ? 'Rule, inherited' : 'Rule', data.rule));
  for (const rule of data.fallback_rules) lines.push('', ...ruleLines('Fallback rule', rule));
  if (data.parents.length) lines.push('', 'Parents, by level', ...data.parents.map(step => `  ${step.level}  ${step.class} ${VERB[step.kind]} ${step.parent}${step.parent_independent ? ' (independent)' : ''}  relationship: ${step.relationship.parent} "${step.relationship.type || 'unknown type'}" ${step.relationship.child}${step.defined_on === step.class ? '' : `  [rule on ${step.defined_on}]`}`));
  for (const rule of data.parent_rules) lines.push('', ...ruleLines('Parent rule', rule));
  for (const rule of data.parent_fallback_rules) lines.push('', ...ruleLines('Fallback rule of a parent', rule));
  for (const rule of data.inactive_rules || []) lines.push('', ...ruleLines('Inactive rule', rule));
  const hidden = Object.entries(data.hidden).filter(([, count]) => count).map(([kind, count]) => `${count} ${kind === 'rules' ? 'rule(s)' : kind === 'entries' ? 'entry(ies)' : 'related entry(ies)'}`);
  if (hidden.length) lines.push('', `Inactive and not shown: ${hidden.join(', ')}.${planned ? '' : ' Add --all to see them.'}`);
  if (data.warnings) lines.push('', ...data.warnings.map(warning => `Warning: ${warning}`));
  return lines.join('\n').replace(/^\n+/, '');
}
