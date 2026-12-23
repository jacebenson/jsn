// What an IRE preview would do to each matched CI, field by field. Reads only, and bounded: at most MAX_PREVIEW_CIS CIs, one
// request per payload class, then one each for class ancestry, static reconciliation rules and recorded sources, and one for
// column types when a sent number is written another way. A read that fails is reported as unknown; it is never shown as "no rule"
// or "no recorded source".
import { AppError, CodeAPI } from './errors.js';

export const MAX_PREVIEW_CIS = 50;
export const MAX_RULES = 500;
const MAX_SOURCES = 2000;
const CHAIN = Array.from({ length: 12 }, (_, level) => 'super_class.'.repeat(level));
const SYS_ID = /^[0-9a-f]{32}$/i;
export const NAME = /^[a-z][a-z0-9_]*$/i;

export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const raw = value => String((isObject(value) && Object.hasOwn(value, 'value') ? value.value : value) ?? '');
const shown = value => (isObject(value) && value.display_value != null ? String(value.display_value) : raw(value));
const sentText = value => (value !== null && typeof value === 'object' ? JSON.stringify(value) : String(value ?? ''));
export const unique = values => [...new Set(values)];
// Rules cannot be created for system fields or for the engine's own discovery_source.
export const canHaveRule = field => !field.startsWith('sys_') && field !== 'discovery_source';

const NUMBER = /^-?\d+(\.\d+)?$/;
const NUMBER_TYPES = ['integer', 'int', 'long', 'longint', 'decimal', 'float', 'percent_complete'];
const plainNumber = text => text.replace(/^(-?)0+(?=\d)/, '$1').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
// The engine looks a reference up by the name sent, so this is the same record only while no other one has that name.
const byName = (cell, sent) => SYS_ID.test(raw(cell)) && sent !== '' && sent !== raw(cell) && sent === shown(cell);
// A sent value that is the stored one written another way: a reference by its display value, or a date-time with zero fractions of a second.
function sameValue(cell, sent) {
  const current = raw(cell);
  if (current === sent) return true;
  if (SYS_ID.test(current)) return byName(cell, sent);
  return /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.0+$/.test(sent) && sent.replace(/\.0+$/, '') === current;
}
// 1960 and 1960.0 are one number, but only in a number column: a version "9" is not "9.0".
const sameNumber = (cell, sent) => NUMBER.test(raw(cell)) && NUMBER.test(sent) && plainNumber(raw(cell)) === plainNumber(sent);

export async function read(sdk, table, query, fields, limit, display = 'false') {
  const rows = await sdk.listStrict(table, new URLSearchParams({
    sysparm_query: query, sysparm_fields: fields.join(','), sysparm_limit: String(limit + 1), sysparm_display_value: display, sysparm_exclude_reference_link: 'true',
  }));
  if (rows.some(row => !isObject(row))) throw new Error(`Malformed table response for ${table}`);
  if (rows.length > limit) throw new Error(`${table} returned more than ${limit} rows`);
  return rows;
}

// For a command that must not answer from a partial read: the same failure, as an API error with a next step.
export async function readOrFail(work) {
  try {
    return await work();
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(CodeAPI, `CMDB rules could not be read in full: ${error?.message || error}`, 'Nothing is reported from a partial read. A hidden table or column usually means the user lacks a CMDB role (sn_cmdb_editor or itil can read the rules).');
  }
}

async function attempt(work) {
  try {
    return { value: await work() };
  } catch (error) {
    return { error: error?.message || String(error) };
  }
}

function sentValues(item, index, payloadItems) {
  const indices = (Array.isArray(item.inputIndices) ? item.inputIndices : []).filter(Number.isInteger);
  return Object.assign({}, ...(indices.length ? indices : [index]).map(i => payloadItems[i]?.values));
}

// Class to its ancestors, itself first. A class whose ancestry could not be read to the top is left out.
export async function readChains(sdk, classes) {
  const chains = new Map();
  for (const row of await read(sdk, 'sys_db_object', `nameIN${classes.join(',')}`, CHAIN.flatMap(prefix => [`${prefix}name`, `${prefix}super_class`]), classes.length)) {
    const names = [];
    let parent = 'unread';
    for (const prefix of CHAIN) {
      const name = raw(row[`${prefix}name`]);
      if (!name || !Object.hasOwn(row, `${prefix}super_class`)) break;
      names.push(name);
      parent = raw(row[`${prefix}super_class`]);
      if (!parent) break;
    }
    if (!parent) chains.set(names[0], names);
  }
  return chains;
}

const RULE_FIELDS = ['sys_id', 'applies_to', 'attributes', 'discovery_source', 'priority', 'condition'];
const SOURCE_FIELDS = ['record', 'attribute', 'discovery_source', 'updated_on'];
const SOURCE_KEY_FIELDS = ['record', 'attribute', 'discovery_source'];

// The Table API leaves out a column the caller may not read. A row missing a field we asked for
// cannot be read as if that field were empty; callers turn the thrown error into an unknown result.
export function requireFields(table, rows, fields) {
  for (const row of rows) {
    const missing = fields.filter(field => !Object.hasOwn(row, field));
    if (missing.length) throw new Error(`${table} omitted ${missing.join(', ')}`);
  }
  return rows;
}

async function readTypes(sdk, classes, fields) {
  const rows = requireFields('sys_dictionary', await read(sdk, 'sys_dictionary', `nameIN${classes.join(',')}^elementIN${fields.join(',')}`, ['name', 'element', 'internal_type'], MAX_RULES), ['name', 'element', 'internal_type']);
  return new Map(rows.map(row => [`${raw(row.name)}.${raw(row.element)}`, raw(row.internal_type)]));
}

export async function readRules(sdk, classes, extra = []) {
  const fields = [...RULE_FIELDS, ...extra];
  const rows = requireFields('cmdb_reconciliation_definition',
    await read(sdk, 'cmdb_reconciliation_definition', `active=true^applies_toIN${classes.join(',')}`, fields, MAX_RULES),
    fields);
  return rows.map(row => ({
    ...Object.fromEntries(extra.map(field => [field, raw(row[field])])),
    sys_id: raw(row.sys_id), class: raw(row.applies_to), source: raw(row.discovery_source), priority: raw(row.priority), condition: raw(row.condition) || null,
    attributes: raw(row.attributes).split(',').map(name => name.trim()).filter(Boolean),
  }));
}

export async function readSources(sdk, ids, attributes = null) {
  const rows = await read(sdk, 'cmdb_datasource_last_update', `recordIN${ids.join(',')}${attributes ? `^attributeIN${attributes.join(',')}` : ''}^ORDERBYDESCupdated_on`, SOURCE_FIELDS, MAX_SOURCES);
  // updated_on only adds a time; record, attribute and discovery_source decide the state.
  return requireFields('cmdb_datasource_last_update', rows, SOURCE_KEY_FIELDS);
}

// ServiceNow's precedence: rules that name the attribute beat rules for the whole class, then the nearest class wins. A filter
// is not evaluated, so where every rule at one level has a filter, the next level is listed too. Only sources ranked at the level
// that applies may write the field; the engine holds back every other source, recorded source or not. So a value with no recorded
// source is open to a lower-priority source only where that level ranks two or more: `ranked` is true, false, or null when a filter decides.
export function rulesFor(field, chain, rules) {
  const found = [], several = level => new Set(level.map(rule => rule.source)).size > 1;
  let ranked = false;
  if (!canHaveRule(field)) return { found, ranked };
  for (const matches of [rule => rule.attributes.includes(field), rule => !rule.attributes.length]) {
    for (const table of chain) {
      const level = rules.filter(rule => rule.class === table && matches(rule)).sort((x, y) => Number(x.priority) - Number(y.priority));
      if (several(level)) ranked = !found.length && several(level.filter(rule => !rule.condition)) ? true : null;
      found.push(...level.map(({ attributes: _attributes, ...rule }) => rule));
      if (level.some(rule => !rule.condition)) return { found, ranked };
    }
  }
  return { found, ranked };
}

/**
 * Add `fields` (or the reason in `fields_not_compared`) to each preview item, and return the preview's warnings.
 * `responseItems` are the IRE reply's items, in the same order as `items`.
 */
export async function addFieldPreview(sdk, items, responseItems, payloadItems) {
  const warnings = [];
  const targets = [];
  items.forEach((item, i) => {
    item.fields = null;
    item.fields_not_compared = null;
    const sent = sentValues(isObject(responseItems[i]) ? responseItems[i] : {}, i, payloadItems);
    if (item.hasError) item.fields_not_compared = 'the engine reported an error';
    else if (/^INSERT/i.test(item.operation)) item.fields_not_compared = 'new record';
    else if (/^UPDATE_WITH_/i.test(item.operation)) item.fields_not_compared = "this update would change the record's class";
    else if (!SYS_ID.test(item.sys_id || '') || !NAME.test(item.className)) item.fields_not_compared = 'the engine named no existing record';
    else if (targets.length >= MAX_PREVIEW_CIS) item.fields_not_compared = `only the first ${MAX_PREVIEW_CIS} matched records are compared`;
    else targets.push({ item, sent, names: unique([...Object.keys(sent), ...(item.held_back || [])]).filter(name => name !== 'sys_id') });
  });
  const skipped = items.filter(item => item.fields_not_compared?.startsWith('only the first')).length;
  if (skipped) warnings.push(`${skipped} matched record(s) were not compared: the preview compares the first ${MAX_PREVIEW_CIS}. Split the payload to see the rest.`);

  for (const table of unique(targets.map(target => target.item.className))) {
    const group = targets.filter(target => target.item.className === table);
    const fields = unique(['sys_id', 'sys_class_name', ...group.flatMap(target => target.names.filter(name => NAME.test(name)))]);
    const ids = unique(group.map(target => target.item.sys_id));
    const current = await attempt(() => read(sdk, table, `sys_idIN${ids.join(',')}`, fields, ids.length, 'all'));
    for (const target of group) {
      target.row = current.value?.find(row => raw(row.sys_id) === target.item.sys_id);
      if (!target.row) target.item.fields_not_compared = current.error ? `current values could not be read: ${current.error}` : `the record is not visible in ${table}; it may be in another class or hidden from this user`;
      else if (!Object.hasOwn(target.row, 'sys_class_name')) {
        target.item.fields_not_compared = `the record's class could not be read: ${table} omitted sys_class_name`;
        target.row = null;
      }
    }
  }
  const compared = targets.filter(target => target.row);
  if (!compared.length) return warnings;

  for (const target of compared) target.class = raw(target.row.sys_class_name) || target.item.className;
  const classes = unique(compared.map(target => target.class)).filter(name => NAME.test(name));
  const chains = await attempt(() => readChains(sdk, classes));
  const tables = unique([...(chains.value?.values() || [])].flat());
  const rules = chains.error ? chains : tables.length ? await attempt(() => readRules(sdk, tables)) : { value: [] };
  if (rules.error) warnings.push(`Reconciliation rules could not be read, so this preview does not say which fields a rule covers: ${rules.error}`);
  else {
    const unread = classes.filter(name => !chains.value.has(name));
    if (unread.length) warnings.push(`Reconciliation rules are unknown for ${unread.join(', ')}: the parent classes could not be read.`);
  }

  const sentAs = check => compared.flatMap(target => target.names.filter(name => NAME.test(name) && Object.hasOwn(target.row, name) && Object.hasOwn(target.sent, name)
    && check(target.row[name], sentText(target.sent[name]))).map(name => ({ target, name })));
  const names = found => unique(found.map(({ name }) => name));
  const rewritten = sentAs((cell, sent) => raw(cell) !== sent && sameNumber(cell, sent));
  const types = rewritten.length && tables.length ? await attempt(() => readTypes(sdk, tables, names(rewritten))) : {};
  // One field name can have another type in another class, so the type comes from the record's own class or one it extends.
  const typeOf = (target, name) => (chains.value?.get(target.class) || []).map(table => types.value?.get(`${table}.${name}`)).find(Boolean);
  const untyped = names(rewritten.filter(({ target, name }) => !typeOf(target, name)));
  if (untyped.length) warnings.push(`The column type of ${untyped.join(', ')} could not be read, so an equal number written another way, such as 1960 and 1960.0, is shown as different.`);
  const named = names(sentAs(byName));
  if (named.length) warnings.push(`Matched by display name only: ${named.join(', ')}. If another record has the same name, the engine may choose that one, and this preview does not show it.`);

  for (const target of compared) {
    const chain = rules.error ? undefined : chains.value.get(target.class);
    target.item.fields = target.names.map(field => {
      const readable = Object.hasOwn(target.row, field);
      const wasSent = Object.hasOwn(target.sent, field);
      const current = readable ? raw(target.row[field]) : null;
      const sent = wasSent ? sentText(target.sent[field]) : null;
      const { found = null, ranked = null } = chain ? rulesFor(field, chain, rules.value) : {};
      return {
        field, current, current_display: readable ? shown(target.row[field]) : null, sent,
        differs: readable && wasSent ? !sameValue(target.row[field], sent) && !(NUMBER_TYPES.includes(typeOf(target, field)) && sameNumber(target.row[field], sent)) : null,
        held_back: target.item.held_back ? target.item.held_back.includes(field) : null,
        source: null, rules: found, unprotected: ranked,
      };
    }).filter(entry => entry.differs !== false || entry.held_back || entry.rules?.length);
  }

  const attributes = unique(compared.flatMap(target => target.item.fields.map(entry => entry.field))).filter(name => NAME.test(name));
  const ids = unique(compared.map(target => target.item.sys_id));
  // The table's class column holds the base table, not the CI's class, so rows are matched on the record alone.
  const sources = attributes.length
    ? await attempt(() => readSources(sdk, ids, attributes))
    : { value: [] };
  if (sources.error) warnings.push(`Recorded sources could not be read, so this preview does not say who last wrote each field: ${sources.error}`);
  const unprotected = [];
  for (const { item } of compared) {
    for (const entry of item.fields) {
      if (sources.error) entry.source = { state: 'unknown' };
      else {
        const row = sources.value.find(candidate => raw(candidate.record) === item.sys_id && raw(candidate.attribute) === entry.field && raw(candidate.discovery_source));
        entry.source = row ? { state: 'recorded', name: raw(row.discovery_source), updated_on: raw(row.updated_on) || null } : { state: 'none_found' };
      }
      if (sources.error) entry.unprotected = null;
      else if (entry.rules && !(entry.current && !entry.held_back && entry.source.state === 'none_found')) entry.unprotected = false;
    }
    // A field that already matches matters only when a rule covers it and has nothing to go on yet.
    item.fields = item.fields.filter(entry => entry.differs !== false || entry.held_back || entry.unprotected);
    const names = item.fields.filter(entry => entry.unprotected).map(entry => entry.field);
    if (names.length) unprotected.push(`${item.label}: ${names.join(', ')}`);
  }
  if (unprotected.length) {
    warnings.push(`More than one source has a reconciliation rule for these fields, and no recorded source was found for their current values, so a lower-priority source can overwrite them: ${unprotected.slice(0, 5).join('; ')}${unprotected.length > 5 ? `; and ${unprotected.length - 5} more record(s)` : ''}. `
      + 'ServiceNow records sources only once a rule is enabled, and refuses the lower-priority source only after the highest-priority one has written the value through IRE. Rows hidden from this user look the same as none recorded, and dynamic rules are not checked.');
  }
  if (compared.some(({ item }) => !item.held_back && item.fields.some(entry => entry.differs))) {
    warnings.push('ServiceNow did not report which fields a reconciliation rule would hold back, so a field shown as different may still be left unchanged. The result of --yes lists the ones it reports as held back.');
  }
  return warnings;
}

const clip = value => {
  const text = value.replace(/\s+/g, ' ');
  return text === '' ? '(empty)' : text.length > 80 ? `${text.slice(0, 79)}…` : text;
};

/** The lines under one preview item. */
export function formatFieldPreview(item) {
  if (!item.fields) {
    const reason = item.fields_not_compared;
    const held = item.held_back?.length ? [`      Held back by a reconciliation rule: ${item.held_back.join(', ')}`] : [];
    return reason && !item.hasError && reason !== 'new record' ? [...held, `      Fields not compared: ${reason}`] : held;
  }
  const lines = item.fields.map(entry => {
    const now = entry.current === null ? '(not on this record, or hidden from you)' : clip(entry.current) + (entry.current_display && entry.current_display !== entry.current ? ` (${clip(entry.current_display)})` : '');
    const change = entry.differs === false ? `${now} (already matches)` : entry.sent === null ? `${now} (not in the payload)` : `${now} → ${clip(entry.sent)}${entry.sent === '' && entry.rules?.length ? " (by default a rule's source cannot clear a value)" : ''}`;
    const state = entry.held_back ? ['held back by a reconciliation rule'] : [];
    const source = entry.source.state === 'recorded' ? `source: ${entry.source.name}${entry.source.updated_on ? ` at ${entry.source.updated_on} UTC` : ''}`
      : entry.source.state === 'unknown' ? 'source: unknown' : 'source: none recorded';
    const rules = entry.rules === null ? 'rules: unknown' : entry.rules.length
      ? `rules: ${entry.rules.map(rule => `${rule.source} (priority ${rule.priority}${rule.condition ? ', filter not checked' : ''})`).join(', ')}` : 'no static rule found';
    return `      ${entry.field}: ${change} | ${[...state, source, rules].join(' | ')}`;
  });
  return lines.length ? lines : ['      No sent field differs from the current value'];
}
