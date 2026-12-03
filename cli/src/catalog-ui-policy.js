// `jsn cataloguipolicies create` with --item or --variable-set: a catalog UI policy, its
// condition and its actions, named by variable. Conditions and actions store variables as
// IO:<item_option_new sys_id>. The Table API cannot write the actions: it drops ui_policy
// (sys_ui_policy_action create and write ACLs allow no role) and catalog_variable, so the
// policy and its actions go in through one background script, and are then read back over
// the Table API.

import { errUsage, errUsageHint } from './errors.js';
import { quoteShellArg } from './helpers.js';
import { resolveRecord, unwrapSysId } from './resolve-record.js';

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
