import { errAPI, errUsageHint } from './errors.js';
import { assertMutationScope } from './intended-context.js';
import { isSysId, resolveRecord, unwrapSysId } from './resolve-record.js';

// `catalogitems access`: the two user criteria lists on a catalog item. Each entry is one link row. Not available for
// beats Available for, an inactive criterion counts in neither, and an item with no active Available for criterion is
// open to everyone, so taking the last one off widens access.
const LISTS = {
  available: { key: 'available_for', table: 'sc_cat_item_user_criteria_mtom', label: 'Available for' },
  not_available: { key: 'not_available_for', table: 'sc_cat_item_user_criteria_no_mtom', label: 'Not available for' },
};
const LIMIT = 100;
const NOTHING = 'Nothing was written.';
const raw = value => String((value && typeof value === 'object' ? value.value : value) ?? '');
const shown = value => String((value && typeof value === 'object' ? value.display_value || value.value : value) ?? '');
// null when the field did not come back, so it is never taken for inactive.
const flag = value => ({ true: true, 1: true, false: false, 0: false })[raw(value).toLowerCase()] ?? null;
const malformed = detail => Object.assign(new Error(`Malformed user criteria response: ${detail}`), { code: 'malformed_response' });

async function resolveItem(sdk, identifier, partial) {
  const row = await resolveRecord(sdk, { table: 'sc_cat_item', identifier, matchField: 'name', resource: 'Catalog item', fields: ['name', 'active', 'sys_scope'], partial, fieldOption: null });
  if (!isSysId(unwrapSysId(row))) throw malformed('the catalog item has no sys_id');
  return { sys_id: unwrapSysId(row), name: raw(row.name), active: flag(row.active), scope: raw(row.sys_scope) };
}

async function readList(sdk, list, item) {
  const rows = await sdk.listStrict(list.table, new URLSearchParams({ sysparm_query: `sc_cat_item=${item.sys_id}^user_criteriaISNOTEMPTY^ORDERBYuser_criteria`,
    sysparm_fields: 'sys_id,sc_cat_item,user_criteria,user_criteria.active,sys_scope', sysparm_limit: String(LIMIT + 1), sysparm_display_value: 'all' }));
  if (rows.some(row => !isSysId(unwrapSysId(row)) || raw(row.sc_cat_item) !== item.sys_id || !isSysId(raw(row.user_criteria)))) throw malformed(`${list.table} returned a row that does not belong to this item`);
  return { has_more: rows.length > LIMIT, rows: rows.slice(0, LIMIT).map(row => ({ sys_id: raw(row.user_criteria), name: shown(row.user_criteria), active: flag(row['user_criteria.active']), link: unwrapSysId(row), scope: raw(row.sys_scope) })) };
}

const entries = rows => rows.map(({ scope: _scope, ...entry }) => entry);
const people = ({ scope: _scope, ...item }) => item;

async function readBoth(sdk, item) {
  const available = await readList(sdk, LISTS.available, item), not_available = await readList(sdk, LISTS.not_available, item);
  return { available, not_available, has_more: available.has_more || not_available.has_more };
}

export async function readCatalogAccess(sdk, identifier) {
  const item = await resolveItem(sdk, identifier, true);
  const lists = await readBoth(sdk, item);
  return { item: people(item), available_for: entries(lists.available.rows), not_available_for: entries(lists.not_available.rows), has_more: lists.has_more };
}

const restricts = rows => rows.some(row => row.active === true);
// False as well when an entry's active state did not come back.
const open = rows => rows.every(row => row.active === false);
const audience = notAvailable => notAvailable.some(row => row.active !== false) ? 'everyone except people who match Not available for' : 'everyone';
const HIDDEN = 'unless ACLs hide some from you';

/** What the change does to who can see the item, beyond the list edit itself. */
function effects({ adding, list, criterion, lists }) {
  const out = [];
  if (criterion.active === false) out.push(`${criterion.name} is inactive, so it has no effect until it is active.`);
  else if (list === LISTS.available) {
    const rest = lists.available.rows.filter(row => row.sys_id !== criterion.sys_id), who = audience(lists.not_available.rows);
    if (open(rest)) out.push(adding ? `No other Available for criteria is active${rest.length ? '' : `, ${HIDDEN}`}, so the item is open to ${who} now; after this it needs a match with ${criterion.name}.` : `With no active Available for criteria left, the item is open to ${who}.`);
    else if (!restricts(rest)) out.push('Whether the other Available for criteria are active could not be read, so this may change who can see the item more than it looks.');
  } else if (!adding) out.push(`${criterion.name} no longer keeps anyone out; the rest of both lists still applies.`);
  if (adding && list === LISTS.available && lists.not_available.rows.some(row => row.sys_id === criterion.sys_id)) out.push(`${criterion.name} is also in Not available for, which wins, so those people still cannot see the item.`);
  return out;
}

export async function changeCatalogAccess(sdk, { action, item: itemName, criteria, notAvailable = false, allowEveryone = false, yes = false, context }) {
  const adding = action === 'add', list = notAvailable ? LISTS.not_available : LISTS.available;
  const item = await resolveItem(sdk, itemName, false);
  const found = await resolveRecord(sdk, { table: 'user_criteria', identifier: criteria, matchField: 'name', resource: 'User criteria', fields: ['name', 'active'], partial: false, fieldOption: null });
  const criterion = { sys_id: unwrapSysId(found), name: raw(found.name), active: flag(found.active) };
  if (!isSysId(criterion.sys_id)) throw malformed('the user criteria has no sys_id');
  const lists = await readBoth(sdk, item);
  const show = `See both lists: jsn catalogitems access ${item.sys_id}`;
  const current = lists[notAvailable ? 'not_available' : 'available'];
  if (lists.has_more) throw errUsageHint(`${item.name} has more than ${LIMIT} user criteria in a list, so this change cannot be checked. ${NOTHING}`, show);
  const matching = current.rows.filter(row => row.sys_id === criterion.sys_id);
  if (adding && matching.length) throw errUsageHint(`${criterion.name} is already in ${list.label} on ${item.name}. ${NOTHING}`, show);
  if (!adding && !matching.length) throw errUsageHint(`${criterion.name} is not in ${list.label} on ${item.name}. ${NOTHING}`, show);
  // A new link lands in the session's scope, so it must be the item's own; a removed one is captured where it lives.
  if (adding) assertMutationScope(context, item.scope, 'Catalog item');
  else for (const row of matching) assertMutationScope(context, row.scope, `${list.label} entry`);
  const opens = !adding && !notAvailable && criterion.active !== false && !restricts(current.rows.filter(row => row.sys_id !== criterion.sys_id));
  if (opens && !allowEveryone) throw errUsageHint(`${criterion.name} is the last active Available for criteria on ${item.name}; without it the item is open to ${audience(lists.not_available.rows)}. ${NOTHING}`,
    'Add its replacement first, or pass --allow-everyone to open the item.');
  const base = { action, list: list.key, item: people(item), criteria: criterion, effects: effects({ adding, list, criterion, lists }) };
  if (!yes) return { ...base, dry_run: true, available_for: entries(lists.available.rows), not_available_for: entries(lists.not_available.rows) };

  const what = `${criterion.name} ${adding ? 'to' : 'from'} ${list.label} on ${item.name}`;
  if (adding) await sdk.create(list.table, { sc_cat_item: item.sys_id, user_criteria: criterion.sys_id });
  else for (const row of matching) await sdk.delete(list.table, row.link);
  // The read-back decides: a write that returned without error counts only if the rows say so.
  const after = await readBoth(sdk, item).catch(error => { throw errAPI(200, `${adding ? 'Adding' : 'Removing'} ${what} was sent, but the lists could not be read back: ${error.message}. ${show}`); });
  const present = after[notAvailable ? 'not_available' : 'available'].rows.some(row => row.sys_id === criterion.sys_id);
  if (present !== adding) throw errAPI(200, `${adding ? 'Adding' : 'Removing'} ${what} was accepted, but the list reads back ${present ? 'with it still there' : 'without it'}. ${show}`);
  return { ...base, dry_run: false, available_for: entries(after.available.rows), not_available_for: entries(after.not_available.rows), verified: true };
}

const listLines = (label, rows, empty) => [`${label}:${rows.length ? '' : ` ${empty}`}`, ...rows.map(row => `  ${row.name} [${row.sys_id}]${row.active === false ? ' (inactive, no effect)' : ''}`)];

export function formatCatalogAccess(data) {
  const lists = [...listLines('Available for', data.available_for, 'none'), ...listLines('Not available for', data.not_available_for, 'none')];
  if (!data.action) {
    return [`${data.item.name} [${data.item.sys_id}]${data.item.active === false ? ' (inactive)' : ''}`, ...lists,
      ...(data.has_more ? [`Only the first ${LIMIT} of each list are shown.`] : []),
      ...(open(data.available_for) ? [`No Available for criteria is active${data.available_for.length ? '' : `, ${HIDDEN}`}, so the item is open to ${audience(data.not_available_for)}.`]
        : restricts(data.available_for) ? [] : ['Whether these Available for criteria are active could not be read.']),
      ...(data.not_available_for.length ? ['Not available for wins over Available for.'] : []),
      '', 'Whether one user can see it, and why: jsn usercriteria check <user> <item>'].join('\n');
  }
  const label = data.list === LISTS.available.key ? LISTS.available.label : LISTS.not_available.label;
  const verb = data.dry_run ? `Would ${data.action}` : data.action === 'add' ? 'Added' : 'Removed';
  return [`${verb} ${data.criteria.name} ${data.action === 'add' ? 'to' : 'from'} ${label} on ${data.item.name}.`, ...data.effects,
    '', data.dry_run ? 'Now:' : 'It now has:', ...lists, ...(data.rerun ? ['', `Run: ${data.rerun}`] : [])].join('\n');
}

export function catalogAccessSummary(data) {
  if (!data.action) return `${data.item.name}: ${data.available_for.length} Available for, ${data.not_available_for.length} Not available for${data.has_more ? ' (more exist)' : ''}`;
  const adding = data.action === 'add', label = data.list === LISTS.available.key ? LISTS.available.label : LISTS.not_available.label;
  const rest = `${data.criteria.name} ${adding ? 'to' : 'from'} ${label} on ${data.item.name}`;
  return data.dry_run ? `Dry run: would ${data.action} ${rest}; nothing written` : `${adding ? 'Added' : 'Removed'} ${rest}; read back`;
}
