// Export the identification rule a class owns, and plan a change to it from the edited file. Both only read; cmdb-identifiers-apply.js
// writes. Containment and hosting rules are read for the checks; the file does not hold them.
import { boundedReads } from './bounded-reads.js';
import { shapeRule, showIdentifiers } from './cmdb-identifiers.js';
import { NAME, raw, read, readChains, readOrFail, requireFields, unique } from './cmdb-reconcile-preview.js';
import { columnChecks, compareRows, fileClass, fileRow, fileRows, refuseProblems, storedRows, toFileRow } from './cmdb-rule-plan.js';
import { AppError, CodeAmbiguous, errNotFoundHint, errUsage } from './errors.js';

const NEW = 'new';
export const RULE = { kind: 'rule', table: 'cmdb_identifier', fields: { name: 'text', description: 'text', independent: 'boolean', active: 'boolean' },
  defaults: { description: '', independent: 'false', active: 'true' }, required: ['name'], max: { name: 40, description: 1000 }, title: values => JSON.stringify(values.name) };
export const ENTRY = { kind: 'entry', table: 'cmdb_identifier_entry', parent: 'identifier', mark: 'order',
  fields: { order: 'integer', table: 'text', attributes: 'list', condition: 'condition', active: 'boolean', exact_count_match: 'boolean', allow_fallback: 'boolean', allow_null_attribute: 'boolean', main_table: 'text', main_attributes: 'list', hybrid_entry_ci_criterion_attributes: 'list' },
  defaults: { order: '100', condition: '', active: 'true', exact_count_match: 'false', allow_fallback: 'false', allow_null_attribute: 'false', main_table: '', main_attributes: '', hybrid_entry_ci_criterion_attributes: '' },
  required: ['order', 'table', 'attributes'], title: values => `${values.order}: ${values.table} ${values.attributes}` };
export const RELATED = { kind: 'related entry', table: 'cmdb_related_entry', parent: 'identifier', mark: 'order',
  fields: { order: 'integer', table: 'text', referenced_field: 'text', attributes: 'list', condition: 'condition', active: 'boolean', allow_null_attribute: 'boolean' },
  defaults: { order: '100', attributes: '', condition: '', active: 'true', allow_null_attribute: 'false' },
  required: ['order', 'table', 'referenced_field'], title: values => `${values.order}: ${values.table}.${values.referenced_field} ${values.attributes}` };
const KEYS = ['rule', 'entries', 'related_entries'];

// The class a copied file was exported from: its rule is still stored, on another class.
async function readOrigin(sdk, sys_id) {
  const [row] = /^[0-9a-f]{32}$/i.test(sys_id) ? requireFields(RULE.table, await read(sdk, RULE.table, `sys_id=${sys_id}`, ['sys_id', 'applies_to'], 1), ['applies_to']) : [];
  return row ? raw(row.applies_to) : null;
}

export async function readOwnRule(sdk, name) {
  const found = await storedRows(sdk, RULE, `applies_to=${name}`);
  if (found.length > 1) throw new AppError(CodeAmbiguous, `${name} has ${found.length} identification rules, and ServiceNow expects one: ${found.map(row => row.sys_id).join(', ')}.`, 'Remove the extra rule in CI Class Manager first.');
  if (!found.length) return null;
  const [entries, related] = await boundedReads([ENTRY, RELATED], spec => storedRows(sdk, spec, `identifier=${found[0].sys_id}`));
  const byOrder = (x, y) => Number(x.values.order) - Number(y.values.order) || x.sys_id.localeCompare(y.sys_id);
  return { ...found[0], entries: entries.sort(byOrder), related: related.sort(byOrder) };
}

export const toFile = (name, own, options) => ({ class: name, rule: toFileRow(RULE, own, options), entries: own.entries.map(row => toFileRow(ENTRY, row, options)), related_entries: own.related.map(row => toFileRow(RELATED, row, options)) });
const viewOf = (name, rule, entries, related) => shapeRule({ sys_id: rule.sys_id || NEW, applies_to: name, ...rule.values }, ...[entries, related].map(rows => rows.map(row => ({ sys_id: row.sys_id || NEW, ...row.values }))));

// Only a row that is written needs its own application selected. A new row takes the selected one.
export const scopesOf = (stored, touched = () => true) => unique([stored, ...stored.entries, ...stored.related].filter(touched).map(row => row.scope));

export function className(name) {
  if (typeof name !== 'string' || !NAME.test(name)) throw errUsage('Name one CI class by its table name, for example cmdb_ci_linux_server.');
  return name.toLowerCase();
}

// Why IRE would pass over a rule that is stored: it takes the nearest active rule with an active entry.
export const unusedReason = ({ values, entries }) => (values.active !== 'true' ? 'is inactive' : entries.some(row => row.values.active === 'true') ? null : 'has no active entry that you can read');

/** The class's own rule as a file. A class that inherits gets the inherited rule written as a new one of its own, with no sys_ids. */
export function exportIdentifiers(sdk, given) {
  const name = className(given);
  return readOrFail(async () => {
    const own = await readOwnRule(sdk, name);
    if (own) return { file: toFile(name, own), inherited_from: null, unused: unusedReason(own) };
    const from = (await showIdentifiers(sdk, name)).rule?.class;
    const inherited = from && await readOwnRule(sdk, from);
    if (!inherited) throw errNotFoundHint('Identification rule', name, 'Neither the class nor any class it extends has a rule in force that you can read.');
    // An entry on the inherited class's own table is a regular entry, so it moves to this class; a lookup table stays.
    const file = toFile(name, { ...inherited, values: { ...inherited.values, name: `${name} rule`.slice(0, RULE.max.name) }, entries: inherited.entries.map(row => ({ ...row, values: { ...row.values, table: row.values.table === from ? name : row.values.table } })) }, { ids: false });
    return { file, inherited_from: from, unused: null };
  });
}

function checkRule({ name, origin, rule, entries, related, touched, chain, problems, warnings }, sdk) {
  const active = entries.filter(row => row.values.active === 'true');
  const independent = rule.values.independent === 'true';
  // Entries are ranked across the rule, related entries only against others of the same table.
  const groups = [[active, ['order', 'active']], ...unique(related.map(row => row.values.table)).map(table => [related.filter(row => row.values.active === 'true' && row.values.table === table), ['order', 'active', 'table']])];
  for (const [rows, keys] of groups) {
    const ranked = rows.filter(row => !row.invalid.includes('order'));
    for (const order of unique(ranked.map(row => Number(row.values.order)))) {
      const tied = ranked.filter(row => Number(row.values.order) === order);
      if (tied.length > 1 && tied.some(row => keys.some(key => row.edited.includes(key)))) problems.push(`${tied.map(row => row.where).join(' and ')} have the same priority ${order}; ServiceNow tries tied entries in random order.`);
    }
  }
  for (const row of entries) if (independent && row.values.allow_fallback === 'true' && (row.changed || rule.changed)) problems.push(`${row.where}: allow_fallback needs a dependent rule, and this one is independent, so ServiceNow refuses to save it. Set allow_fallback to false.`);
  if (touched && rule.values.active === 'true' && !active.length) problems.push('An active rule needs at least one active entry.');
  const check = columnChecks(sdk, problems, warnings);
  return check.preload([...entries, ...related].filter(row => row.changed).flatMap(row => [row.values.table, row.values.main_table, row.values.hybrid_entry_ci_criterion_attributes && name]).filter(Boolean)).then(async () => {
    const list = value => value.split(',').filter(Boolean);
    for (const row of entries.filter(item => item.changed && item.values.table)) {
      const { where, values } = row, table = await check.table(where, values.table);
      if (table) {
        check.columns(where, 'attributes', table, list(values.attributes || ''));
        // Every CI class has duplicate_of, a reference to another CI, so that column does not make a class a lookup table.
        const refers = ([field, column]) => field !== 'duplicate_of' && chain.includes(column.reference);
        if (chain && values.table !== name && values.table !== origin && !Object.values(table.fields).some(columns => Object.entries(columns).some(refers))) problems.push(`${where}: ${values.table} has no reference column to ${name} or a class it extends, so ServiceNow cannot look the CI up there.`);
        await check.condition(where, values.table, values.condition);
      }
      if (values.main_attributes && !values.main_table) problems.push(`${where}: main_attributes needs main_table.`);
      const main = values.main_table && await check.table(where, values.main_table);
      if (main) check.columns(where, 'main_attributes', main, list(values.main_attributes));
      const own = values.hybrid_entry_ci_criterion_attributes && await check.table(where, name);
      if (own) check.columns(where, 'hybrid_entry_ci_criterion_attributes', own, list(values.hybrid_entry_ci_criterion_attributes));
    }
    const pointers = [];
    for (const row of related.filter(item => item.changed && item.values.table)) {
      const { where, values } = row, table = await check.table(where, values.table);
      if (!table) continue;
      check.columns(where, 'attributes', table, list(values.attributes));
      if (list(values.attributes).includes(values.referenced_field)) problems.push(`${where}: attributes may not include the referenced field ${values.referenced_field}.`);
      const target = values.referenced_field && Object.values(table.fields).map(columns => columns[values.referenced_field]).find(Boolean);
      if (values.referenced_field && !target) check.columns(where, 'referenced_field', table, [values.referenced_field]);
      else if (target && chain && !chain.includes(target.reference)) pointers.push({ reference: target.reference, points: `${where}: ${values.table}.${values.referenced_field} ${target.reference ? `points at ${target.reference}` : 'is not a reference'}` });
      await check.condition(where, values.table, values.condition);
    }
    const targets = unique(pointers.map(pointer => pointer.reference).filter(Boolean)), others = targets.length ? await readChains(sdk, targets) : new Map();
    for (const { reference, points } of pointers) {
      const other = others.get(reference);
      // A rule may hold related entries that only a class below it uses, and a class that takes over the rule keeps them unused.
      if (!other?.includes('cmdb_ci')) problems.push(`${points}; it must point at ${name} or a class it extends.`);
      else if (!other.includes(name)) warnings.push(`${points}, which no ${name} CI is, so IRE would never use this entry for the class.`);
    }
  });
}

/** Compare a file with what is stored, check all of it, and say what would be written and what the class would then use. `gone` plans as if the class's own rule were deleted. */
export async function planIdentifiers(sdk, file, { deleteMissing = false, gone = false } = {}) {
  const name = fileClass(file, KEYS), problems = [], warnings = [];
  const rule = fileRow(RULE, file.rule, '"rule"', problems);
  const wanted = { entries: fileRows(ENTRY, file.entries, 'entries', problems), related: fileRows(RELATED, file.related_entries, 'related_entries', problems) };
  return readOrFail(async () => {
    const [stored, chains] = await Promise.all([gone ? null : readOwnRule(sdk, name), readChains(sdk, [name])]);
    const chain = chains.get(name);
    if (!chain) problems.push(`${name} is not a class whose table and parents you can read.`);
    if (stored && rule.sys_id !== stored.sys_id) problems.push(`${name} already has the identification rule ${stored.sys_id}${rule.sys_id ? `, not ${rule.sys_id}` : ''}. Export it and edit that file.`);
    const origin = !stored && !gone && rule.sys_id && await readOrigin(sdk, rule.sys_id);
    if (!stored) {
      if (rule.sys_id) warnings.push(origin ? `This file was exported from the ${origin} rule, which stays as it is. A new rule would be created for ${name}, with new sys_ids.` : `No rule ${rule.sys_id} that you can read is stored, so a new one would be created, with new sys_ids. If the rule is only hidden from you, this would make a second one.`);
      if (origin) for (const row of wanted.entries) if (row.values.table === origin) problems.push(`${row.where}: table is still ${origin}, the class this file was exported from. Set it to ${name}.`);
      for (const row of [rule, ...wanted.entries, ...wanted.related]) row.sys_id = null;
    }
    const compared = compareRows(RULE, stored ? [stored] : [], [{ ...rule, sys_id: stored ? stored.sys_id : null }], { problems });
    const entries = compareRows(ENTRY, stored?.entries || [], wanted.entries, { deleteMissing: deleteMissing && file.entries !== undefined, problems });
    const related = compareRows(RELATED, stored?.related || [], wanted.related, { deleteMissing: deleteMissing && file.related_entries !== undefined, problems });
    const [after] = compared.rows;
    await checkRule({ name, origin, rule: after, entries: entries.rows, related: related.rows, touched: [compared, entries, related].some(item => item.changes.length), chain, problems, warnings }, sdk);
    const view = chain && await showIdentifiers(sdk, name, { planned: { class: name, rule: viewOf(name, after, entries.rows, related.rows) } });
    const dependent = after.values.independent !== 'true' && (!stored || stored.values.independent === 'true');
    if (dependent && view?.rule?.sys_id === (after.sys_id || NEW) && !view.parents.length) problems.push(`The rule is dependent, but no containment or hosting rule that you can read covers ${name} or a class it extends. Add one in CI Class Manager first, or make the rule independent.`);
    refuseProblems(problems);

    const rows = [...entries.changes, ...related.changes].sort((x, y) => ['insert', 'update', 'delete'].indexOf(x.op) - ['insert', 'update', 'delete'].indexOf(y.op));
    if (!unusedReason({ values: after.values, entries: entries.rows }) && (!stored || unusedReason(stored))) {
      const inherited = (await showIdentifiers(sdk, name)).rule;
      if (inherited) warnings.push(`${name} inherits the ${inherited.class} rule now. A rule of its own replaces it whole: none of those entries would apply.`);
    }
    let changes;
    if (!stored) {
      // Made inactive and switched on last, so a failure part way leaves the class on the rule it has now.
      const [create] = compared.changes, on = create.fields.active === 'true';
      changes = [{ ...create, fields: { applies_to: name, ...create.fields, active: 'false' } }, ...rows,
        ...(on ? [{ op: 'update', kind: 'rule', table: RULE.table, change: '~ rule: switched on, after its entries', fields: { active: 'true' }, from: { active: 'false' } }] : [])];
    } else {
      // Fallback entries need a dependent rule, so a rule turning dependent is written first and any other rule change last.
      const first = compared.changes[0]?.fields.independent === 'false';
      changes = first ? [...compared.changes, ...rows] : [...rows, ...compared.changes];
    }
    const count = op => rows.filter(change => change.op === op).length;
    return { class: name, action: !stored ? 'create' : changes.length ? 'update' : 'none', rule_sys_id: stored?.sys_id ?? null, scopes: stored ? scopesOf(stored, row => changes.some(change => change.sys_id === row.sys_id)) : [],
      counts: { added: count('insert'), changed: count('update'), deleted: count('delete') }, changes, kept: [...entries.kept, ...related.kept], after: view, warnings };
  });
}
