import { resolveRecord } from './resolve-record.js';
import { TYPE_NAMES } from './commands/catalog/enrich.js';

const fields = {
  item_option_new: 'sys_id,name,question_text,type,order,mandatory,active,reference,use_reference_qualifier,reference_qual,reference_qual_condition,dynamic_ref_qual,list_table,lookup_table,choice_table,choice_field,cat_item,variable_set',
  io_set_item: 'sys_id,sc_cat_item,variable_set,variable_set.title,variable_set.internal_name,variable_set.type,order',
  question_choice: 'sys_id,question,value,text,order,inactive',
};
const VARIABLE_LIMIT = 500;
const SET_LIMIT = 50;
const SET_VARIABLE_LIMIT = 1000;
const CHOICE_LIMIT = 1000;
// Multiple choice and select box answer from question_choice; other types read a table or take free text.
const CHOICE_TYPES = new Set([3, 5]);
const SYS_ID = /^[0-9a-f]{32}$/i;
// Display labels are presentation only. Never use them as join keys.
const raw = value => value && typeof value === 'object' ? String(value.value ?? '') : String(value ?? '');
const text = value => value && typeof value === 'object' ? String(value.display_value ?? value.value ?? '') : String(value ?? '');
const number = value => raw(value) === '' ? null : Number(raw(value));

async function read(sdk, table, query, limit) {
  const rows = await sdk.listStrict(table, new URLSearchParams({ sysparm_query: query, sysparm_fields: fields[table], sysparm_limit: String(limit), sysparm_display_value: 'all' }));
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) throw Object.assign(new Error(`Malformed table response for ${table}`), { code: 'malformed_response' });
  if (rows.some(row => !SYS_ID.test(raw(row.sys_id)))) throw Object.assign(new Error(`${table} returned a row with no sys_id; check field ACLs.`), { code: 'malformed_response' });
  return rows;
}

function variableRecord(row) {
  const type = number(row.type), reference = raw(row.reference), listTable = raw(row.list_table), lookupTable = raw(row.lookup_table);
  // Only a reference variable chooses simple, dynamic or advanced; list collectors and lookups keep theirs in reference_qual.
  const kind = type === 8 ? raw(row.use_reference_qualifier) || 'simple' : '';
  const qualifier = kind === 'advanced' ? raw(row.reference_qual) : kind === 'dynamic' ? text(row.dynamic_ref_qual) : kind ? raw(row.reference_qual_condition) : listTable || lookupTable ? raw(row.reference_qual) : '';
  return {
    sys_id: raw(row.sys_id), name: raw(row.name), question: text(row.question_text), type, friendly_type: TYPE_NAMES[type] ?? null,
    order: number(row.order), mandatory: raw(row.mandatory) === 'true', active: raw(row.active) === 'true',
    ...(reference ? { reference } : {}), ...(listTable ? { list_table: listTable } : {}), ...(lookupTable ? { lookup_table: lookupTable } : {}),
    ...(qualifier ? { reference_qualifier: qualifier, ...(kind ? { reference_qualifier_type: kind } : {}) } : {}),
    // A select box can take its choices from a table field's sys_choice rows instead of question_choice.
    ...(raw(row.choice_table) ? { choice_table: raw(row.choice_table), choice_field: raw(row.choice_field) } : {}),
  };
}

/**
 * Every variable on a catalog item as the definition holds it: the item's own item_option_new
 * rows, then each variable set attached through io_set_item, with question_choice choices.
 */
export async function readCatalogVariables(sdk, identifier) {
  const item = await resolveRecord(sdk, { table: 'sc_cat_item', identifier, matchField: 'name', resource: 'Catalog item', fields: ['sys_id', 'name'] });
  const itemId = raw(item?.sys_id);
  if (!SYS_ID.test(itemId)) throw Object.assign(new Error('The matched catalog item has no readable sys_id; check field ACLs.'), { code: 'malformed_response' });
  const ownRows = await read(sdk, 'item_option_new', `cat_item=${itemId}^ORDERBYorder`, VARIABLE_LIMIT + 1);
  if (ownRows.some(row => raw(row.cat_item) !== itemId)) throw new Error('item_option_new returned variables of another item.');
  const linkRows = await read(sdk, 'io_set_item', `sc_cat_item=${itemId}^variable_setISNOTEMPTY^ORDERBYorder`, SET_LIMIT + 1);
  if (linkRows.some(row => raw(row.sc_cat_item) !== itemId)) throw new Error('io_set_item returned variable sets of another item.');
  if (linkRows.some(row => !SYS_ID.test(raw(row.variable_set)))) throw new Error('io_set_item returned a link with no variable set.');
  const links = linkRows.slice(0, SET_LIMIT), setIds = links.map(row => raw(row.variable_set));
  const setRows = setIds.length ? await read(sdk, 'item_option_new', `variable_setIN${setIds.join(',')}^ORDERBYorder`, SET_VARIABLE_LIMIT + 1) : [];
  if (setRows.some(row => !setIds.includes(raw(row.variable_set)))) throw new Error('item_option_new returned variables of another variable set.');
  const own = ownRows.slice(0, VARIABLE_LIMIT).map(variableRecord);
  const inSets = setRows.slice(0, SET_VARIABLE_LIMIT).map(row => ({ set: raw(row.variable_set), variable: variableRecord(row) }));
  const variables = [...own, ...inSets.map(entry => entry.variable)];
  const choiceIds = variables.filter(v => CHOICE_TYPES.has(v.type)).map(v => v.sys_id);
  // shortcut: one IN list of choice questions; an item with hundreds of choice questions could pass the URL limit, chunk then.
  const choiceRows = choiceIds.length ? await read(sdk, 'question_choice', `questionIN${choiceIds.join(',')}^ORDERBYorder`, CHOICE_LIMIT + 1) : [];
  if (choiceRows.some(row => !choiceIds.includes(raw(row.question)))) throw new Error('question_choice returned choices of another question.');
  const choices = choiceRows.slice(0, CHOICE_LIMIT);
  for (const v of variables) {
    if (CHOICE_TYPES.has(v.type)) v.choices = choices.filter(row => raw(row.question) === v.sys_id).map(row => ({ value: raw(row.value), label: text(row.text), order: number(row.order), inactive: raw(row.inactive) === 'true' }));
  }
  return {
    item: { table: 'sc_cat_item', sys_id: itemId, name: raw(item.name) },
    count: variables.length,
    variables: { table: 'item_option_new', count: own.length, has_more: ownRows.length > VARIABLE_LIMIT, records: own },
    variable_sets: { table: 'io_set_item', count: links.length, has_more: linkRows.length > SET_LIMIT, records: links.map(row => ({
      sys_id: raw(row.variable_set), title: text(row['variable_set.title']) || text(row.variable_set), internal_name: raw(row['variable_set.internal_name']),
      type: raw(row['variable_set.type']), multi_row: raw(row['variable_set.type']) === 'one_to_many', order: number(row.order),
      variables: inSets.filter(entry => entry.set === raw(row.variable_set)).map(entry => entry.variable),
    })) },
    set_variables: { table: 'item_option_new', count: inSets.length, has_more: setRows.length > SET_VARIABLE_LIMIT },
    choices: { table: 'question_choice', count: choices.length, has_more: choiceRows.length > CHOICE_LIMIT },
  };
}

function variableLines(v) {
  const flags = [v.friendly_type || String(v.type ?? '?'), v.mandatory ? 'mandatory' : '', v.active ? '' : 'inactive'].filter(Boolean).join(', ');
  const lines = [`  ${String(v.order ?? '').padStart(5)}  ${v.name}  ${flags}  ${v.question}`];
  const table = v.reference || v.list_table || v.lookup_table;
  if (table) lines.push(`           reference: ${table}${v.reference_qualifier ? ` where ${v.reference_qualifier}${!v.reference_qualifier_type || v.reference_qualifier_type === 'simple' ? '' : ` (${v.reference_qualifier_type})`}` : ''}`);
  if (v.choice_table) lines.push(`           choices from: ${v.choice_table}.${v.choice_field}`);
  if (v.choices?.length) lines.push(`           choices: ${v.choices.map(c => `${c.value} (${c.label}${c.inactive ? ', inactive' : ''})`).join(', ')}`);
  return lines;
}

export function formatCatalogVariables(data) {
  const lines = [data.item.name, `sc_cat_item ${data.item.sys_id}`, ''];
  if (!data.count && !data.variable_sets.count) {
    lines.push('No variables were readable: the item has none, or ACLs hide them.');
    return lines.join('\n');
  }
  if (data.variables.count) lines.push(`Variables (${data.variables.count}):`, ...data.variables.records.flatMap(variableLines));
  for (const set of data.variable_sets.records) {
    if (lines.at(-1) !== '') lines.push('');
    lines.push(`Variable set ${set.title} (${set.internal_name || set.sys_id}, ${set.multi_row ? 'multi-row' : 'single-row'}${set.order === null ? '' : `, order ${set.order}`}):`);
    lines.push(...(set.variables.length ? set.variables.flatMap(variableLines) : ['  No variables were readable in this set.']));
  }
  const more = [
    data.variables.has_more && `More variables exist on the item than the ${data.variables.count} read.`,
    data.variable_sets.has_more && `More variable sets are attached than the ${data.variable_sets.count} read.`,
    data.set_variables.has_more && `More set variables exist than the ${data.set_variables.count} read; any set may show fewer.`,
    data.choices.has_more && `More choices exist than the ${data.choices.count} read; any question may show fewer.`,
  ].filter(Boolean);
  if (more.length) lines.push('', ...more);
  return lines.join('\n');
}
