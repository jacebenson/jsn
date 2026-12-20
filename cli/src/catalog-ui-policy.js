// `jsn cataloguipolicies create` with --item or --variable-set: a catalog UI policy, its
// condition and its actions, named by variable. Conditions and actions store variables as
// IO:<item_option_new sys_id>. The Table API cannot write the actions: it drops ui_policy
// (sys_ui_policy_action create and write ACLs allow no role) and catalog_variable, so the
// policy and its actions go in through one background script, and are then read back over
// the Table API.

import { errUsage, errUsageHint } from './errors.js';
import { assertSafeExactMatch, quoteShellArg } from './helpers.js';
import { resolveRecord, unwrapSysId } from './resolve-record.js';
import { assertMutationScope } from './intended-context.js';
import { constrainQuery } from './constrained-query.js';

export const POLICY_RESULT_MARKER = 'JSN_CATALOG_UI_POLICY_RESULT:';
const NOTHING = 'Nothing was written.';
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const VARIABLE_LIMIT = 500;
const raw = value => value && typeof value === 'object' ? String(value.value ?? '') : String(value ?? '');
// Each word sets one of the action's fields; a field no word names stays 'ignore' (Leave alone).
const WORDS = { visible: ['visible', 'true'], hidden: ['visible', 'false'], mandatory: ['mandatory', 'true'], optional: ['mandatory', 'false'],
  readonly: ['disabled', 'true'], editable: ['disabled', 'false'], clear: ['cleared', 'true'] };
const SETTINGS = Object.keys(WORDS).join(', ');

/** `name=value` or `name!=value`, several joined by ^, all of which must hold. Reads nothing. */
export function parseWhen(text) {
  if (text === undefined) return [];
  if (typeof text !== 'string' || !text.trim()) throw errUsage(`--when needs a condition such as request_type=hardware. ${NOTHING}`);
  return text.split('^').map(part => {
    const match = part.match(/^([A-Za-z_][A-Za-z0-9_]*)(!=|=)([^\r\n=]+)$/);
    // ^OR and ^NQ would start the next part, so a part that starts so is the OR this grammar leaves out.
    if (!match || match[3] !== match[3].trim() || /^(OR|NQ)/.test(part)) throw errUsageHint(`--when part "${part}" is not variable=value or variable!=value. ${NOTHING}`, 'Join conditions that must all hold with ^, as in request_type=hardware^urgency!=low; OR is not supported.');
    return { variable: match[1], operator: match[2], value: match[3] };
  });
}

/** Comma-separated words: visible|hidden, mandatory|optional, readonly|editable, clear. Reads nothing. */
export function parseSettings(text, where) {
  const words = typeof text === 'string' ? text.split(',').map(word => word.trim()).filter(Boolean) : [];
  if (!words.length) throw errUsage(`${where} needs at least one of ${SETTINGS}. ${NOTHING}`);
  const set = {};
  for (const word of words) {
    const pair = WORDS[word.toLowerCase()];
    if (!pair) throw errUsage(`${where}: "${word}" is not one of ${SETTINGS}. ${NOTHING}`);
    if (set[pair[0]] !== undefined) throw errUsage(`${where} sets ${pair[0] === 'disabled' ? 'read-only' : pair[0]} twice. ${NOTHING}`);
    set[pair[0]] = pair[1];
  }
  return { visible: 'ignore', mandatory: 'ignore', disabled: 'ignore', cleared: 'false', ...set };
}

/** `variable:word,word`, repeatable, one per variable. Reads nothing. */
export function parseActions(list) {
  const seen = new Set();
  return (list ?? []).map(text => {
    const [variable, words, extra] = String(text).split(':');
    if (!NAME.test(variable || '') || extra !== undefined) throw errUsageHint(`--action "${text}" is not variable:settings. ${NOTHING}`, `For example --action asset_tag:visible,mandatory. Settings: ${SETTINGS}.`);
    if (seen.has(variable)) throw errUsage(`--action names ${variable} twice; give each variable one --action. ${NOTHING}`);
    seen.add(variable);
    return { variable, ...parseSettings(words, `--action ${variable}`) };
  });
}

// Variables a policy on this item or set can name: the item's own and those of the sets attached to it.
export async function readVariables(sdk, target) {
  let query = `variable_set=${target.sys_id}`;
  if (target.applies_to === 'item') {
    const sets = await sdk.listStrict('io_set_item', new URLSearchParams({ sysparm_query: `sc_cat_item=${target.sys_id}`, sysparm_fields: 'variable_set', sysparm_limit: '100', sysparm_display_value: 'false' }));
    const ids = sets.map(row => raw(row.variable_set)).filter(Boolean);
    query = `cat_item=${target.sys_id}${ids.length ? `^ORvariable_setIN${ids.join(',')}` : ''}`;
  }
  return sdk.listStrict('item_option_new', new URLSearchParams({ sysparm_query: query, sysparm_fields: 'sys_id,name,cat_item,variable_set', sysparm_limit: String(VARIABLE_LIMIT), sysparm_display_value: 'false' }));
}

export function variableId(variables, name, where) {
  const found = variables.filter(row => raw(row.name) === name);
  if (found.length > 1) throw errUsage(`${where}: ${found.length} variables are named ${name} on this item and its variable sets. ${NOTHING}`);
  if (!found.length) throw errUsageHint(`${where}: no variable named ${name} on this item or its variable sets. ${NOTHING}`, `Its variables: ${[...new Set(variables.map(row => raw(row.name)))].sort().join(', ') || 'none'}.`);
  return unwrapSysId(found[0]);
}

export async function resolveTarget(sdk, { item, variableSet }) {
  if (variableSet !== undefined) {
    const set = await resolveRecord(sdk, { table: 'item_option_new_set', identifier: variableSet, matchField: 'title', resource: 'Variable set', fields: ['title'], displayValue: 'false', partial: false });
    return { applies_to: 'set', field: 'variable_set', sys_id: unwrapSysId(set), name: raw(set.title) };
  }
  const found = await resolveRecord(sdk, { table: 'sc_cat_item', identifier: item, matchField: 'name', resource: 'Catalog item', fields: ['name'], displayValue: 'false', partial: false });
  return { applies_to: 'item', field: 'catalog_item', sys_id: unwrapSysId(found), name: raw(found.name) };
}

const actionRow = (target, action, variables) => ({ catalog_variable: `IO:${variableId(variables, action.variable, `--action ${action.variable}`)}`, [target.field]: target.sys_id,
  visible: action.visible, mandatory: action.mandatory, disabled: action.disabled, cleared: action.cleared });

/** The name, and no field the flags own; returns the name. */
export function checkPolicyPayload(payload) {
  const name = raw(payload.short_description);
  if (!name.trim() || /[\^\r\n]/.test(name)) throw errUsage(`Name the policy with --name (its short description, no ^). ${NOTHING}`);
  for (const field of ['applies_to', 'catalog_item', 'variable_set', 'catalog_conditions', 'on_load', 'reverse_if_false']) {
    if (payload[field] !== undefined) throw errUsage(`${field} comes from --item, --variable-set, --when, --no-on-load and --no-reverse here; leave it out of -f and --data. ${NOTHING}`);
  }
  // The script sets every field it is given, past the Table API's scope guard, so system fields are refused.
  const system = Object.keys(payload).filter(field => field.startsWith('sys_'));
  if (system.length) throw errUsage(`${system.join(', ')} cannot be set here; the policy takes your selected scope. ${NOTHING}`);
  return name;
}

/** Grammar first, then the item or set, its variables and the name, all before any write. */
export async function planPolicyCreate(sdk, { payload, item, variableSet, when, actions, onLoad = true, reverse = true }) {
  if ((item === undefined) === (variableSet === undefined)) throw errUsage(`Give exactly one of --item or --variable-set. ${NOTHING}`);
  for (const [flag, value] of [['--item', item], ['--variable-set', variableSet]]) {
    if (value !== undefined && (typeof value !== 'string' || !value.trim() || /[\^\r\n]/.test(value))) throw errUsage(`${flag} must be a sys_id or exact name (no ^). ${NOTHING}`);
  }
  const conditions = parseWhen(when);
  const wanted = parseActions(actions);
  const name = checkPolicyPayload(payload);
  const target = await resolveTarget(sdk, { item, variableSet });
  const variables = await readVariables(sdk, target);
  const same = await sdk.listStrict('catalog_ui_policy', new URLSearchParams({ sysparm_query: `${target.field}=${target.sys_id}^short_description=${name}`, sysparm_fields: 'sys_id', sysparm_limit: '1' }));
  if (same.length) throw errUsageHint(`${target.name} already has a catalog UI policy named "${name}". ${NOTHING}`, `jsn cataloguipolicies show ${unwrapSysId(same[0])} shows it.`);
  const condition = conditions.map(c => `IO:${variableId(variables, c.variable, `--when ${c.variable}`)}${c.operator}${c.value}`).join('^');
  return {
    target, conditions, actions: wanted,
    policy: { active: 'true', ...payload, applies_to: target.applies_to, [target.field]: target.sys_id, catalog_conditions: condition ? `${condition}^EQ` : '',
      on_load: String(onLoad !== false), reverse_if_false: String(reverse !== false) },
    rows: wanted.map(action => actionRow(target, action, variables)),
  };
}

// `list --item`: a variable set's policies have no catalog_item, yet apply on every item that includes the set.
const SYS_ID = /^[0-9a-f]{32}$/i;
const SET_LIMIT = 50;
const LEFT_OUT_LIMIT = 100;
const text = value => value && typeof value === 'object' ? String(value.display_value ?? value.value ?? '') : String(value ?? '');
const setNames = sets => `the variable set${sets.length > 1 ? 's' : ''} ${sets.map(set => `"${set.title}"`).join(', ')}`;

// The sets an item includes, joined on raw sys_ids, as catalogitems variables reads them.
async function itemSets(sdk, itemId) {
  const rows = await sdk.listStrict('io_set_item', new URLSearchParams({ sysparm_query: `sc_cat_item=${itemId}^variable_setISNOTEMPTY^ORDERBYorder`,
    sysparm_fields: 'sys_id,sc_cat_item,variable_set,variable_set.title', sysparm_limit: String(SET_LIMIT + 1), sysparm_display_value: 'all' }));
  if (rows.some(row => raw(row?.sc_cat_item) !== itemId)) throw new Error('io_set_item returned variable sets of another item.');
  if (rows.some(row => !SYS_ID.test(raw(row.variable_set)))) throw new Error('io_set_item returned a link with no variable set.');
  const sets = [...new Map(rows.slice(0, SET_LIMIT).map(row => [raw(row.variable_set), { sys_id: raw(row.variable_set), title: text(row['variable_set.title']) || text(row.variable_set) }])).values()];
  return { sets, more: rows.length > SET_LIMIT };
}

// What a --query pinned on one item leaves out, under the same filter. Unreadable means unknown, so the fallback claims nothing.
async function setPoliciesLeftOut(sdk, itemId, query) {
  let listable = true;
  try { constrainQuery(query, 'catalog_item=x'); } catch { listable = false; }
  const remedy = `List both with jsn cataloguipolicies list --item ${itemId}, leaving catalog_item=${itemId}${listable ? '' : ' and clauses that are not field, operator and literal value'} out of --query.`;
  try {
    const { sets } = await itemSets(sdk, itemId);
    if (!sets.length) return [];
    const rest = query.split('^').filter(clause => clause && clause !== `catalog_item=${itemId}`);
    const rows = await sdk.listStrict('catalog_ui_policy', new URLSearchParams({ sysparm_query: [`variable_setIN${sets.map(set => set.sys_id).join(',')}`, ...rest].join('^'),
      sysparm_fields: 'sys_id,variable_set', sysparm_limit: String(LEFT_OUT_LIMIT), sysparm_display_value: 'false' }));
    if (!rows.length) return [];
    if (rows.some(row => !sets.some(set => set.sys_id === raw(row?.variable_set)))) throw new Error('a policy on another set');
    // A full page need not reach every set, so it names them all.
    const on = rows.length === LEFT_OUT_LIMIT ? sets : sets.filter(set => rows.some(row => raw(row.variable_set) === set.sys_id));
    const count = rows.length === LEFT_OUT_LIMIT ? `${LEFT_OUT_LIMIT} or more catalog UI policies` : `${rows.length} catalog UI polic${rows.length === 1 ? 'y' : 'ies'}`;
    return [`Left out: ${count} on ${setNames(on)}, which this item includes, so ${rows.length === 1 ? 'it applies' : 'they apply'} on the item too. ${remedy}`];
  } catch {
    return [`Only policies on the item itself are listed. If it includes variable sets, their policies are left out. ${remedy}`];
  }
}

export const itemPolicyList = {
  help: 'A variable set\'s policies have no catalog_item, yet apply on every item that includes the set: jsn cataloguipolicies list --item "Standard Laptop" lists them with the item\'s own.\napplies_catalog, applies_req_item and applies_sc_task say where a policy runs: the item\'s order form, the requested item form and the catalog task form. show has every field, with the setting for records made by a record producer.',
  listOptions: y => y.option('item', { type: 'string', describe: 'Catalog item (exact name or sys_id): its policies and those on its variable sets' }),
  listFilter: async (argv, app) => {
    const query = String(argv.query || '');
    if (argv.item === undefined) {
      const pinned = /(?:^|\^)catalog_item=([0-9a-f]{32})(?=\^|$)/i.exec(query)?.[1];
      if (!pinned || /\^(?:OR(?!DERBY)|NQ)/.test(query)) return '';
      return { warnings: setPoliciesLeftOut(app.sdk, pinned, query) };
    }
    if (typeof argv.item !== 'string' || !argv.item.trim() || /[\^\r\n]/.test(argv.item)) throw errUsage('--item takes a catalog item\'s exact name or sys_id (no ^).');
    if (/(?:^|\^)catalog_item(?![a-z0-9_])/.test(query)) throw errUsage('--item already picks the item; leave catalog_item out of --query, which would drop the policies on its variable sets.');
    constrainQuery(query, 'catalog_item=x');
    const item = await resolveTarget(app.sdk, { item: argv.item });
    const { sets, more } = await itemSets(app.sdk, item.sys_id);
    return {
      query: `catalog_item=${item.sys_id}${sets.length ? `^ORvariable_setIN${sets.map(set => set.sys_id).join(',')}` : ''}`,
      data: { item: { sys_id: item.sys_id, name: item.name }, variable_sets: sets,
        ...(sets.length ? { note: `Policies on ${sets.length > 3 ? `the ${sets.length} variable sets in variable_sets` : setNames(sets)} are listed too: ${item.name} includes ${sets.length > 1 ? 'them' : 'it'}, so they apply on the item as well.` } : {}) },
      ...(more ? { warnings: [`${item.name} includes more than ${SET_LIMIT} variable sets; policies on those past the first ${SET_LIMIT} are not listed.`] } : {}),
    };
  },
};

/** Every value reaches the script as a JSON literal, never as code. Inserts the policy unless given one, then each action. */
export function buildPolicyScript({ policyId = '', policy = null, rows }) {
  const data = JSON.stringify({ policy_id: policyId, policy, rows }).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return `(function() {
var plan = ${data};
var out = { policy: plan.policy_id, actions: [], failed: null }, i = -1, f;
function fail(stage, index, error) { out.failed = { stage: stage, index: index, error: String(error || '') }; }
try {
if (!out.policy) {
  var p = new GlideRecord('catalog_ui_policy');
  p.initialize();
  for (f in plan.policy) p.setValue(f, plan.policy[f]);
  out.policy = String(p.insert() || '');
  if (!out.policy) fail('policy', -1, p.getLastErrorMessage());
}
for (i = 0; out.policy && !out.failed && i < plan.rows.length; i++) {
  var a = new GlideRecord('catalog_ui_policy_action');
  a.initialize();
  a.setValue('ui_policy', out.policy);
  for (f in plan.rows[i]) a.setValue(f, plan.rows[i][f]);
  var id = String(a.insert() || '');
  if (!id) { fail('action', i, a.getLastErrorMessage()); break; }
  out.actions.push(id);
}
} catch (e) { fail(out.policy ? 'action' : 'policy', i, e); }
gs.print('${POLICY_RESULT_MARKER}' + JSON.stringify(out));
})();`;
}

export function parsePolicyOutput(output) {
  const line = String(output ?? '').split(/\r?\n/).find(item => item.includes(POLICY_RESULT_MARKER));
  let parsed;
  try { parsed = line && JSON.parse(line.slice(line.indexOf(POLICY_RESULT_MARKER) + POLICY_RESULT_MARKER.length)); } catch { parsed = null; }
  if (!parsed || typeof parsed.policy !== 'string' || !Array.isArray(parsed.actions)) throw new Error(`The background script returned no readable ${POLICY_RESULT_MARKER} line, so the outcome is unknown; run jsn cataloguipolicies list before running this again.`);
  return parsed;
}

const ACTION_FIELDS = ['catalog_variable', 'visible', 'mandatory', 'disabled', 'cleared'];

/** Compares the stored actions on the policy with the rows sent; returns what differs. */
export async function readBackActions(sdk, policyId, rows) {
  const stored = await sdk.listStrict('catalog_ui_policy_action', new URLSearchParams({ sysparm_query: `ui_policy=${policyId}`, sysparm_fields: `sys_id,${ACTION_FIELDS.join(',')}`, sysparm_limit: '200', sysparm_display_value: 'false' }));
  const mismatches = [];
  for (const row of rows) {
    const got = stored.filter(item => raw(item.catalog_variable) === row.catalog_variable);
    if (got.length !== 1) { mismatches.push(`${got.length} action(s) on ${row.catalog_variable}, expected 1`); continue; }
    for (const field of ACTION_FIELDS) if (raw(got[0][field]) !== row[field]) mismatches.push(`${row.catalog_variable} ${field} reads back ${JSON.stringify(raw(got[0][field]))}, sent ${JSON.stringify(row[field])}`);
  }
  return { stored, mismatches };
}

/** Sends the script, then reads the policy and its actions back. */
export async function executePolicyCreate(sdk, plan, { scope } = {}) {
  const made = parsePolicyOutput(await sdk.executeScript(buildPolicyScript({ policy: plan.policy, rows: plan.rows }), scope || 'global'));
  const mismatches = [];
  let actions = [];
  if (made.policy) {
    try {
      const [policy] = await sdk.listStrict('catalog_ui_policy', new URLSearchParams({ sysparm_query: `sys_id=${made.policy}`, sysparm_fields: `sys_id,${Object.keys(plan.policy).join(',')}`, sysparm_limit: '1', sysparm_display_value: 'false' }));
      if (!policy) mismatches.push(`policy ${made.policy} is not readable`);
      else for (const [field, sent] of Object.entries(plan.policy)) if (raw(policy[field]) !== String(sent)) mismatches.push(`policy ${field} reads back ${JSON.stringify(raw(policy[field]))}, sent ${JSON.stringify(String(sent))}`);
      const back = await readBackActions(sdk, made.policy, made.failed ? [] : plan.rows);
      actions = back.stored;
      mismatches.push(...back.mismatches);
    } catch (error) { mismatches.push(`the readback failed: ${error.message}`); }
  }
  return { policy: { sys_id: made.policy, short_description: plan.policy.short_description }, actions: { count: actions.length, planned: plan.rows.length, records: actions },
    failure: made.failed, mismatches, writes_performed: Boolean(made.policy), verified: Boolean(made.policy) && !made.failed && !mismatches.length };
}

const describe = action => Object.entries(WORDS).filter(([, [field, value]]) => action[field] === value).map(([word]) => word).join(', ');

export function formatPolicyPlan(plan, rerun) {
  const when = plan.conditions.map(c => `${c.variable} ${c.operator === '=' ? 'is' : 'is not'} ${c.value}`).join(' and ') || 'always';
  return [`Would create catalog UI policy "${plan.policy.short_description}" on ${plan.target.applies_to === 'item' ? 'item' : 'variable set'} ${plan.target.name}`,
    `When: ${when}${plan.policy.on_load === 'true' ? ', checked on load' : ''}${plan.policy.reverse_if_false === 'true' ? ', reversed when false' : ''}`,
    `Actions (${plan.actions.length}):`, ...plan.actions.map(action => `  ${action.variable}: ${describe(action)}`),
    ...(rerun ? ['', `Run: ${rerun}`] : [])].join('\n');
}

export function policyCreateSummary(plan, result) {
  const id = result.policy.sys_id;
  if (result.verified) return `Created and read back catalog UI policy ${plan.policy.short_description} (${id}) with ${result.actions.count} action(s)`;
  if (result.failure && id) return `Created ${id}, then the ${result.failure.stage} insert failed: ${result.failure.error || 'no sys_id returned'}`;
  if (result.failure) return `Nothing was created: the policy insert failed: ${result.failure.error || 'no sys_id returned'}`;
  return `Created ${id}, but the readback differs: ${result.mismatches.join('; ')}`;
}

export const showCommand = id => `jsn cataloguipolicies show ${quoteShellArg(id)}`;

// add-action and remove-action: one action on an existing policy, named by its variable.

/** The policy, the item or set it applies to, the variable's IO:<sys_id> and its actions on that policy. */
async function planActionChange(sdk, { policy, variable, context }) {
  if (typeof policy !== 'string' || !policy.trim()) throw errUsage(`Name the policy by its short description or sys_id. ${NOTHING}`);
  assertSafeExactMatch(policy);
  if (!NAME.test(variable || '')) throw errUsage(`"${variable ?? ''}" is not a variable name. ${NOTHING}`);
  const record = await resolveRecord(sdk, { table: 'catalog_ui_policy', identifier: policy, matchField: 'short_description', resource: 'Catalog UI policy',
    fields: ['short_description', 'applies_to', 'catalog_item', 'variable_set', 'sys_scope'], displayValue: 'false', partial: false });
  // The action is written or deleted in the selected scope, so it must be the policy's own.
  assertMutationScope(context, record.sys_scope, 'Catalog UI policy');
  const set = raw(record.applies_to) === 'set';
  const target = { applies_to: set ? 'set' : 'item', field: set ? 'variable_set' : 'catalog_item', sys_id: raw(set ? record.variable_set : record.catalog_item), name: raw(record.short_description) };
  if (!target.sys_id) throw errUsage(`The policy names no ${set ? 'variable set' : 'catalog item'}, so its variables cannot be found. ${NOTHING}`);
  const io = `IO:${variableId(await readVariables(sdk, target), variable, variable)}`;
  const policyId = unwrapSysId(record);
  const existing = await sdk.listStrict('catalog_ui_policy_action', new URLSearchParams({ sysparm_query: `ui_policy=${policyId}^catalog_variable=${io}`, sysparm_fields: 'sys_id,catalog_variable', sysparm_limit: '10', sysparm_display_value: 'false' }));
  return { policy: { sys_id: policyId, short_description: target.name }, target, variable, catalog_variable: io, existing };
}

export async function addPolicyAction(sdk, { policy, variable, settings, yes = false, scope, context }) {
  const action = parseSettings(settings, '--set');
  const plan = await planActionChange(sdk, { policy, variable, context });
  if (plan.existing.length) throw errUsageHint(`${plan.policy.short_description} already has an action on ${variable}. ${NOTHING}`, `jsn cataloguipolicies remove-action ${quoteShellArg(policy)} ${variable} removes it first.`);
  const row = { catalog_variable: plan.catalog_variable, [plan.target.field]: plan.target.sys_id, visible: action.visible, mandatory: action.mandatory, disabled: action.disabled, cleared: action.cleared };
  const base = { action: 'add-action', policy: plan.policy, variable, settings: describe(action), row };
  if (!yes) return { ...base, dry_run: true, rerun: ['cataloguipolicies', 'add-action', policy, variable, '--set', settings, '--yes'] };
  const made = parsePolicyOutput(await sdk.executeScript(buildPolicyScript({ policyId: plan.policy.sys_id, rows: [row] }), scope || 'global'));
  let mismatches;
  try { ({ mismatches } = await readBackActions(sdk, plan.policy.sys_id, [row])); } catch (error) { mismatches = [`the readback failed: ${error.message}`]; }
  return { ...base, dry_run: false, sys_id: made.actions[0] ?? null, failure: made.failed, mismatches, verified: !made.failed && made.actions.length === 1 && !mismatches.length };
}

export async function removePolicyAction(sdk, { policy, variable, yes = false, scope, context }) {
  const plan = await planActionChange(sdk, { policy, variable, context });
  if (!plan.existing.length) throw errUsageHint(`${plan.policy.short_description} has no action on ${variable}. ${NOTHING}`, `${showCommand(plan.policy.sys_id)} lists its actions.`);
  const ids = plan.existing.map(row => unwrapSysId(row));
  const base = { action: 'remove-action', policy: plan.policy, variable, actions: ids };
  if (!yes) return { ...base, dry_run: true, rerun: ['cataloguipolicies', 'remove-action', policy, variable, '--yes'] };
  // The Table API delete goes first; the ACLs that block writing an action's ui_policy may also refuse a delete, so a row still there goes server side.
  let deletedBy = 'table_api';
  for (const id of ids) { try { await sdk.delete('catalog_ui_policy_action', id); } catch { deletedBy = 'background_script'; } }
  const left = () => sdk.listStrict('catalog_ui_policy_action', new URLSearchParams({ sysparm_query: `sys_idIN${ids.join(',')}`, sysparm_fields: 'sys_id', sysparm_limit: String(ids.length), sysparm_display_value: 'false' }));
  let remaining = await left();
  if (remaining.length) {
    deletedBy = 'background_script';
    const data = JSON.stringify({ policy: plan.policy.sys_id, ids: remaining.map(row => unwrapSysId(row)) });
    // The read-back below decides, so the script prints nothing.
    await sdk.executeScript(`(function() {
var plan = ${data};
for (var i = 0; i < plan.ids.length; i++) {
  var a = new GlideRecord('catalog_ui_policy_action');
  if (a.get(plan.ids[i]) && a.getValue('ui_policy') == plan.policy) a.deleteRecord();
}
})();`, scope || 'global');
    remaining = await left();
  }
  return { ...base, dry_run: false, deleted_by: deletedBy, remaining: remaining.map(row => unwrapSysId(row)), verified: !remaining.length };
}

export function formatActionChange(data) {
  const adding = data.action === 'add-action';
  if (data.dry_run) return [adding ? `Would add an action on ${data.variable} to ${data.policy.short_description}: ${data.settings}.` : `Would remove the action on ${data.variable} from ${data.policy.short_description}.`, '', `Run: ${data.rerun}`].join('\n');
  if (data.verified) return adding ? `${data.policy.short_description} now makes ${data.variable} ${data.settings}.` : `${data.policy.short_description} no longer has an action on ${data.variable}.`;
  return adding ? `The action on ${data.variable} did not read back as sent: ${data.failure ? `${data.failure.stage} failed: ${data.failure.error}` : data.mismatches.join('; ')}`
    : `The action on ${data.variable} is still there after the delete: ${data.remaining.join(', ')}`;
}

export function actionChangeSummary(data) {
  const adding = data.action === 'add-action';
  if (data.dry_run) return `Dry run: would ${adding ? 'add' : 'remove'} the action on ${data.variable} ${adding ? 'to' : 'from'} ${data.policy.short_description}; nothing written`;
  if (!data.verified) return `${adding ? 'Adding' : 'Removing'} the action on ${data.variable} not confirmed on read-back`;
  return adding ? `Added the action on ${data.variable} to ${data.policy.short_description}` : `Removed the action on ${data.variable} from ${data.policy.short_description}`;
}
