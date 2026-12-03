// Catalog UI policy helpers shared by the `cataloguipolicies` command.
//
// A catalog UI policy is inert on its own: the behavior lives in its
// `catalog_ui_policy_action` children, and `catalog_variable` has to carry the
// `IO:<item_option_new sys_id>` form the platform resolves against the item.
// That is a lot of sys_id plumbing to expect from a person writing one field.
import { errUsage, errUsageHint } from './errors.js';

/** The action flags take true/false, or "leave alone" to leave the field untouched. */
export const LEAVE_ALONE = 'ignore';
const LEAVES = new Set(['ignore', 'leave', 'leavealone', 'leave-alone', 'leave_alone', 'leave alone']);
const BOOLEANS = new Set(['true', 'false']);

const raw = value => String(value?.value ?? value ?? '').trim();
const HEX = /^[0-9a-f]{32}$/i;

export function actionFlag(flag, value) {
  if (value === undefined) return undefined;
  const text = String(value).trim().toLowerCase();
  if (LEAVES.has(text.replace(/\s+/g, ' '))) return LEAVE_ALONE;
  if (BOOLEANS.has(text)) return text;
  throw errUsage(`--${flag} must be true, false, or "leave alone" (the platform stores that as ${LEAVE_ALONE}).`);
}

/** The `IO:<sys_id>` form a catalog UI policy action stores for its variable. */
export function catalogVariableValue(sysId) {
  if (!HEX.test(String(sysId || ''))) throw errUsage(`A variable sys_id must be 32 hex characters; got "${sysId}".`);
  return `IO:${String(sysId).toLowerCase()}`;
}

/**
 * Accepts `software_name`, `IO:<sys_id>`, or a bare sys_id.
 * A name is resolved against the policy's item, because the same variable name
 * exists on many items and only this item's sys_id is valid here.
 */
export async function resolveCatalogVariable(sdk, { catalogItem, variable }) {
  const value = String(variable ?? '').trim();
  if (!value) throw errUsage('--variable is required: the variable name (software_name), its IO:<sys_id> form, or the 32-character sys_id.');
  if (!catalogItem) {
    throw errUsageHint('This catalog UI policy has no catalog item, so its variable cannot be resolved.',
      'Pass --catalog-item <sys_id>, or set the policy\'s catalog_item first.');
  }
  const prefixed = value.match(/^IO:([0-9a-f]{32})$/i);
  const sysId = prefixed ? prefixed[1] : HEX.test(value) ? value : '';
  if (sysId) {
    const rows = await optionRows(sdk, { sysId });
    if (!rows.length) throw errUsage(`No item_option_new has sys_id ${sysId}.`);
    return checkOwner(rows[0], catalogItem);
  }
  if (value.includes('^')) throw errUsage('--variable must be a variable name, IO:<sys_id>, or a sys_id — not an encoded query.');

  const rows = await optionRows(sdk, { catalogItem, name: value });
  if (!rows.length) {
    const available = await optionRows(sdk, { catalogItem });
    const names = available.map(row => raw(row.name)).filter(Boolean).slice(0, 8);
    throw errUsageHint(`No variable named "${value}" on catalog item ${catalogItem}.`,
      names.length ? `Variables on this item: ${names.join(', ')}` : 'This item exposes no item_option_new variables.');
  }
  if (rows.length > 1) throw errUsage(`Variable name "${value}" is ambiguous on item ${catalogItem} (${rows.length} matches). Pass the variable sys_id or IO:<sys_id>.`);
  return checkOwner(rows[0], catalogItem);
}

function checkOwner(row, catalogItem) {
  const owner = raw(row.cat_item);
  const set = raw(row.variable_set);
  const name = raw(row.name) || raw(row.question_text);
  return {
    catalogVariable: catalogVariableValue(raw(row.sys_id)),
    variableName: name,
    owner,
    // A variable set's option belongs to the set, not the item; say so instead of
    // writing a link the item-level picker will not show.
    viaVariableSet: Boolean(set) && owner !== raw(catalogItem),
    ownerMismatch: Boolean(owner) && owner !== raw(catalogItem) && !set,
  };
}

async function optionRows(sdk, { sysId, catalogItem, name }) {
  const params = new URLSearchParams({ sysparm_display_value: 'false', sysparm_limit: '20',
    sysparm_fields: 'sys_id,name,question_text,cat_item,variable_set' });
  params.set('sysparm_query', sysId ? `sys_id=${sysId}` : `cat_item=${catalogItem}${name ? `^name=${name}` : ''}`);
  return sdk.list('item_option_new', params);
}

/** The action rows a policy owns. */
export function policyActions(sdk, policySysId) {
  return sdk.list('catalog_ui_policy_action', new URLSearchParams({
    sysparm_query: `ui_policy=${policySysId}`, sysparm_display_value: 'all', sysparm_limit: '100',
    sysparm_fields: 'sys_id,catalog_variable,variable,visible,mandatory,disabled,order',
  }));
}

/**
 * An active policy with no actions is a hazard rather than a no-op: the
 * service portal's catalog UI policy handling crashes evaluating it, so the
 * item stops rendering instead of simply behaving as if the policy were off.
 * The check is a warning, never a refusal — the caller may be about to add the
 * action in the very next command.
 */
export async function warnActivePolicyWithoutActions(app, record) {
  const active = raw(record?.active) === 'true';
  const sysId = raw(record?.sys_id);
  if (!active || !sysId || typeof app?.sdk?.list !== 'function') return null;
  let count;
  try {
    const actions = await policyActions(app.sdk, sysId);
    count = Array.isArray(actions) ? actions.length : NaN;
  } catch {
    return null;
  }
  if (count !== 0) return null;
  const name = raw(record.short_description) || sysId;
  const line = `catalog UI policy "${name}" is active with 0 actions; the service portal crashes evaluating an active policy with no actions. Add one with: jsn cataloguipolicies actions create "${name}" --variable <name> --yes`;
  process.stderr.write(`⚠ ${line}\n`);
  return line;
}