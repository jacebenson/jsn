import { resolveRecord } from './resolve-record.js';
import { TYPE_NAMES, LAYOUT_CODES } from './commands/catalog/enrich.js';
import { ITEM_OPTION_TYPE_NAMES } from './helpers.js';
import { CodeEmptyResult, errUsage } from './errors.js';

const fields = {
  item_option_new: 'sys_id,name,question_text,type,order,mandatory,active,reference,use_reference_qualifier,reference_qual,reference_qual_condition,dynamic_ref_qual,list_table,lookup_table,choice_table,choice_field,cat_item,variable_set',
  io_set_item: 'sys_id,sc_cat_item,variable_set,variable_set.title,variable_set.internal_name,variable_set.type,order',
  question_choice: 'sys_id,question,value,text,order,inactive',
  sys_db_object: 'sys_id,name',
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

const NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
const TABLE = /^[a-z][a-z0-9_]*$/;
// The field that names the table a variable points at, by type: reference and list collector.
const TABLE_FIELD = { 8: 'reference', 21: 'list_table' };
const norm = value => String(value).toLowerCase().replace(/[\s_-]/g, '');
const TYPE_CODES = new Map([...Object.entries(ITEM_OPTION_TYPE_NAMES), ...Object.entries(TYPE_NAMES).map(([code, name]) => [norm(name), Number(code)])]);

function typeCode(type) {
  const code = /^\d+$/.test(String(type)) ? Number(type) : TYPE_CODES.get(norm(type));
  if (!TYPE_NAMES[code]) throw errUsage(`Unknown --type ${type}. Use one of: ${Object.entries(TYPE_NAMES).filter(([c]) => !LAYOUT_CODES.has(Number(c)) && Number(c) !== 18).map(([, name]) => name).join(', ')}.`);
  if (code === 18) throw errUsage('--type lookup_select_box needs a lookup table and value field, which add does not set; add it on the catalog item form. Nothing written.');
  if (LAYOUT_CODES.has(code)) throw errUsage(`--type ${type} is a layout entry, not a question; add containers, labels and macros on the catalog item form. Nothing written.`);
  return code;
}

function parseChoices(list, code) {
  if (list.length && !CHOICE_TYPES.has(code)) throw errUsage('--choice applies only to select_box and multiple_choice variables. Nothing written.');
  const seen = new Set();
  return list.map((entry, index) => {
    const at = String(entry).indexOf('=');
    const value = at > 0 ? String(entry).slice(0, at).trim() : '', text = at > 0 ? String(entry).slice(at + 1).trim() : '';
    if (!value || !text) throw errUsage(`--choice ${entry}: expected value=label. Nothing written.`);
    if (seen.has(value)) throw errUsage(`--choice ${value} is given twice. Nothing written.`);
    seen.add(value);
    return { value, text, order: String((index + 1) * 100), inactive: 'false' };
  });
}

/**
 * Add one variable to a catalog item, or to a variable set attached to it, with its choices.
 * Every spec is checked and the item, set and table resolved before the first write; without
 * yes it returns the plan. After writing it reads the variable and its choices back.
 */
export async function addCatalogVariable(sdk, { item, name, type, label, mandatory = false, choice = [], reference, order, set, yes = false }) {
  if (!NAME.test(name || '')) throw errUsage('--name must start with a letter and hold only letters, digits and _; it is the variable name scripts and orders use. Nothing written.');
  if (!String(label ?? '').trim()) throw errUsage('--label is required: the question the requester sees. Nothing written.');
  const code = typeCode(type);
  const choices = parseChoices(choice || [], code);
  if (TABLE_FIELD[code] && !reference) throw errUsage('--reference <table> is required for a reference or list_collector variable. Nothing written.');
  if (reference && !TABLE_FIELD[code]) throw errUsage('--reference applies only to reference and list_collector variables. Nothing written.');
  if (reference && !TABLE.test(reference)) throw errUsage(`--reference ${reference} is not a table name. Nothing written.`);
  if (order !== undefined && !(Number.isSafeInteger(order) && order >= 0)) throw errUsage('--order must be a whole number, 0 or more. Nothing written.');

  const data = await readCatalogVariables(sdk, item);
  if (data.variables.has_more || data.variable_sets.has_more || data.set_variables.has_more) throw errUsage('This item has more variables than one read returns, so a duplicate name cannot be ruled out. Nothing written.');
  const sets = data.variable_sets.records;
  let target = { table: 'sc_cat_item', sys_id: data.item.sys_id, name: data.item.name }, siblings = data.variables.records, parent = { cat_item: data.item.sys_id };
  if (set !== undefined) {
    const found = sets.filter(s => s.sys_id === String(set).toLowerCase() || s.internal_name === set || s.title === set);
    const named = list => list.map(s => `${s.title} (${s.internal_name || s.sys_id})`).join(', ');
    if (!found.length) throw errUsage(`Variable set ${set} is not attached to ${data.item.name}. Attached: ${named(sets) || 'none'}. Nothing written.`);
    if (found.length > 1) throw errUsage(`More than one variable set on ${data.item.name} matches ${set}: ${named(found)}. Name it by sys_id. Nothing written.`);
    target = { table: 'item_option_new_set', sys_id: found[0].sys_id, name: found[0].title };
    siblings = found[0].variables;
    parent = { variable_set: found[0].sys_id };
  }
  // Variable names share one namespace in an order's payload, across the item and every set on it.
  const all = [...data.variables.records.map(v => [v, null]), ...sets.flatMap(s => s.variables.map(v => [v, s]))];
  const twin = all.find(([v]) => v.name.toLowerCase() === name.toLowerCase());
  if (twin) throw errUsage(`${data.item.name} already has a variable named ${twin[0].name}${twin[1] ? ` in set ${twin[1].title}` : ''}. Nothing written.`);
  if (reference) {
    const tables = await read(sdk, 'sys_db_object', `name=${reference}`, 2);
    if (!tables.some(row => raw(row.name) === reference)) throw errUsage(`No table named ${reference} on this instance. Nothing written.`);
  }
  const orders = siblings.map(v => v.order).filter(Number.isFinite);
  const record = { ...parent, name, question_text: String(label).trim(), type: String(code), order: String(order ?? (orders.length ? Math.max(...orders) + 100 : 100)), mandatory: String(Boolean(mandatory)), active: 'true',
    ...(TABLE_FIELD[code] ? { [TABLE_FIELD[code]]: reference } : {}) };
  const base = { item: data.item, target };
  if (!yes) return { ...base, dry_run: true, variable: record, choices };

  const failed = [];
  let reply;
  try { reply = await sdk.create('item_option_new', record); } catch (error) { failed.push({ variable: name, error: error.message || String(error) }); }
  const id = raw(reply?.sys_id);
  if (!SYS_ID.test(id)) {
    if (!failed.length) failed.push({ variable: name, error: 'The insert returned no sys_id.' });
    return { ...base, dry_run: false, variable: null, failed, mismatches: [], verified: false };
  }
  for (const entry of choices) {
    // A choice that came back empty is judged by the read-back below.
    try { await sdk.create('question_choice', { question: id, ...entry }); } catch (error) { if (error.code !== CodeEmptyResult) failed.push({ choice: entry.value, error: error.message || String(error) }); }
  }
  let row, choiceRows;
  try {
    row = (await read(sdk, 'item_option_new', `sys_id=${id}`, 2)).find(r => raw(r.sys_id) === id);
    choiceRows = await read(sdk, 'question_choice', `question=${id}^ORDERBYorder`, CHOICE_LIMIT + 1);
  } catch (error) {
    return { ...base, dry_run: false, variable: null, sys_id: id, failed, mismatches: [`read-back failed: ${error.message || String(error)}`], verified: false };
  }
  const mismatches = [];
  if (!row) mismatches.push('the variable did not read back');
  else for (const [key, value] of Object.entries(record)) if (raw(row[key]) !== value) mismatches.push(`${key}: wrote ${value}, read ${raw(row[key])}`);
  if (choiceRows.some(r => raw(r.question) !== id)) mismatches.push('question_choice returned choices of another question');
  for (const entry of choices) {
    const back = choiceRows.find(r => raw(r.value) === entry.value);
    if (!back && !failed.some(f => f.choice === entry.value)) mismatches.push(`choice ${entry.value} did not read back`);
    else if (back && (text(back.text) !== entry.text || raw(back.order) !== entry.order || raw(back.inactive) !== entry.inactive)) {
      mismatches.push(`choice ${entry.value}: wrote ${entry.text}, order ${entry.order}, inactive ${entry.inactive}; read ${text(back.text)}, order ${raw(back.order)}, inactive ${raw(back.inactive)}`);
    }
  }
  const variable = row ? { ...variableRecord(row), choices: choiceRows.filter(r => raw(r.question) === id).map(r => ({ value: raw(r.value), label: text(r.text), order: number(r.order), inactive: raw(r.inactive) === 'true' })) } : null;
  return { ...base, dry_run: false, variable: variable && { ...variable, sys_id: id }, failed, mismatches, verified: !failed.length && !mismatches.length };
}

export function formatCatalogVariableAdd(data) {
  const where = data.target.table === 'sc_cat_item' ? data.item.name : `set ${data.target.name} on ${data.item.name}`;
  if (data.dry_run) {
    const v = data.variable;
    const lines = [`Would add ${v.name} (${[TYPE_NAMES[v.type], v.mandatory === 'true' && 'mandatory'].filter(Boolean).join(', ')}) to ${where} at order ${v.order}`];
    if (v.reference || v.list_table) lines.push(`  reference: ${v.reference || v.list_table}`);
    if (data.choices.length) lines.push(`  choices: ${data.choices.map(c => `${c.value} (${c.text})`).join(', ')}`);
    return lines.join('\n');
  }
  const v = data.variable;
  if (!v) return `Add incomplete: the variable was not confirmed on ${where} (${[...data.failed.map(f => f.error), ...data.mismatches].join('; ')}). ${data.sys_id ? `It was written as item_option_new ${data.sys_id}` : 'It may have landed'}; check with: jsn catalogitems variables ${data.item.sys_id}`;
  const head = `${data.verified ? 'Added' : 'Add incomplete: added'} ${v.name} (${[v.friendly_type, v.mandatory && 'mandatory'].filter(Boolean).join(', ')}) to ${where} at order ${v.order}: item_option_new ${v.sys_id}`;
  const lines = [data.verified ? head : `${head}, but:`];
  if (v.reference || v.list_table) lines.push(`  reference: ${v.reference || v.list_table}`);
  if (v.choices.length) lines.push(`  choices: ${v.choices.map(c => `${c.value} (${c.label})`).join(', ')}`);
  for (const f of data.failed) lines.push(`  choice ${f.choice} failed: ${f.error}`);
  for (const m of data.mismatches) lines.push(`  ${m}`);
  return lines.join('\n');
}
