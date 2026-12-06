// A field's sys_choice rows: which set supplies the effective list, and what a
// change to one row captures. `columns show` (#588) and the `choices` family
// share this resolver and these reads so there is exactly one rule for
// inheritance and one shape for the rows.
//
// ServiceNow keys a choice row by name (table), element, value and language.
// A table inherits its parent's rows until it has an active set of its own; the
// most specific table with an active choice supplies the whole list and parent
// rows are not merged (proved on a PDI, #588). Choice rows carry no update name
// of their own: a change is captured through the set, whose update name is
// sys_choice_<table>_<element>.
import { CodeUsage, errNotFoundHint, errUsage } from './errors.js';
import { loadHierarchy } from './table-behavior.js';

export const CHOICE_LIMIT = 100;
// The exact fields `columns show` has always read. A caller that needs row
// identity for a write adds sys_id; keeping the default fixed means the column
// card's request shape does not change under it.
export const CHOICE_FIELDS = 'name,element,value,label,sequence,dependent_value,inactive';
export const CHOICE_FIELDS_WITH_ID = `sys_id,${CHOICE_FIELDS}`;

const NAME = /^[a-zA-Z0-9_]+$/;

/** A Table API cell, raw side only ('' when absent). */
export const rawChoiceValue = (value) => String((value && typeof value === 'object' ? value.value : value) ?? '');

const read = (sdk, table, query, fields, limit) => sdk.listStrict(table, new URLSearchParams({
  sysparm_query: query, sysparm_fields: fields, sysparm_limit: String(limit), sysparm_display_value: 'false',
}));

export function choiceQuery(table, element) {
  return `name=${table}^element=${element}^language=en^ORDERBYdependent_value^ORDERBYsequence`;
}

export function choiceSetUpdateName(table, element) {
  return `sys_choice_${table}_${element}`;
}

/** Validate the two names a choices command takes, before any request. */
export function assertChoiceTarget(table, element) {
  if (!NAME.test(String(table ?? ''))) throw errUsage(`table must be a table name, for example incident or task; got ${JSON.stringify(table)}. No request was sent.`);
  if (!NAME.test(String(element ?? ''))) throw errUsage(`field must be a dictionary element name, for example priority; got ${JSON.stringify(element)}. No request was sent.`);
}

/**
 * Resolve `<table>.<element>` to the sys_dictionary row that defines it,
 * walking the table hierarchy so an inherited column resolves to its parent's
 * row. `identifier` only appears in the error text. `collections` reads every
 * field of the column's rows and of each table's collection row, display
 * values 'all', and returns them as `rows`, so `columns show` reads the
 * dictionary once for its record, its choices and its audit verdict.
 */
export async function resolveChoiceColumn(sdk, { table, element, identifier, collections = false }) {
  const target = { table: String(table ?? '').toLowerCase(), element: String(element ?? '').toLowerCase() };
  assertChoiceTarget(target.table, target.element);
  const hierarchy = await loadHierarchy(sdk, target.table).then(
    (nodes) => nodes.map((node) => node.name),
    (err) => { throw err.code === CodeUsage ? errNotFoundHint('column', identifier, err.message) : err; });
  const rows = collections
    ? await sdk.listStrict('sys_dictionary', new URLSearchParams({ sysparm_query: `nameIN${hierarchy.join(',')}^elementISEMPTY^ORelement=${target.element}`,
      sysparm_limit: String(2 * hierarchy.length + 1), sysparm_display_value: 'all' }))
    : await read(sdk, 'sys_dictionary', `nameIN${hierarchy.join(',')}^element=${target.element}`,
      'sys_id,name,element,choice,choice_table,choice_field,sys_scope', hierarchy.length + 1);
  const row = hierarchy
    .map((name) => rows.find((r) => rawChoiceValue(r?.name) === name && rawChoiceValue(r?.element).toLowerCase() === target.element))
    .find(Boolean);
  if (!row) {
    throw errNotFoundHint('column', identifier,
      `No accessible sys_dictionary entry for ${target.element} on ${hierarchy.join(', ')}. List columns with: jsn columns list --query "nameIN${hierarchy.join(',')}"`);
  }
  return { ...target, columnTable: rawChoiceValue(row.name), dictionary: row, hierarchy, ...(collections ? { rows } : {}) };
}

/**
 * Read each table's choice set for one element, most specific first.
 *
 * `all: false` stops at the first table with an active choice, which is the
 * read `columns show` performs. `all: true` reads every level so a caller can
 * tell an inherited set from an owned one and see a value defined twice.
 *
 * A denied or malformed read is reported as `error`, never as "no choices":
 * a hidden row and an absent row look the same through the Table API.
 */
export async function readChoiceSets(sdk, { table, element, hierarchy, limit = CHOICE_LIMIT, all = false, fields = CHOICE_FIELDS }) {
  const block = { table, element, source: null, searched: [], limit, truncated: false, choices: [], sets: [] };
  try {
    for (const name of hierarchy) {
      block.searched.push(name);
      // The entry exists before the read, so a failure is attributed to the set
      // that could not be read instead of vanishing from the report.
      const set = { name, owned: name === table, inherited: name !== table,
        update_name: choiceSetUpdateName(name, element), active: false, truncated: false, choices: [] };
      block.sets.push(set);
      const rows = await read(sdk, 'sys_choice', choiceQuery(name, element), fields, limit + 1);
      if (rows.some((r) => rawChoiceValue(r?.name) !== name || rawChoiceValue(r?.element) !== element)) {
        throw new Error(`Malformed sys_choice rows for ${name}.${element}`);
      }
      const choices = rows.slice(0, limit).map((r) => ({
        value: rawChoiceValue(r.value), label: rawChoiceValue(r.label), sequence: rawChoiceValue(r.sequence),
        dependent_value: rawChoiceValue(r.dependent_value), inactive: rawChoiceValue(r.inactive) === 'true',
        ...(fields.includes('sys_id') ? { sys_id: rawChoiceValue(r.sys_id) } : {}),
      }));
      Object.assign(set, { active: choices.some((choice) => !choice.inactive), truncated: rows.length > limit, choices });
      if (!set.active) continue;
      // The hierarchy is most specific first, so the first active set is the
      // effective one; a parent's active set must never replace it.
      if (block.source === null) {
        block.source = name;
        block.truncated = set.truncated;
        block.choices = choices;
      }
      if (!all) break;
    }
  } catch (err) {
    block.error = err.message;
    if (block.sets.length) block.sets.at(-1).error = err.message;
  }
  return block;
}
