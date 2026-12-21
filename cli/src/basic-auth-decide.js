// `jsn basicauth decide` and `jsn basicauth set`: the two writes the Basic Auth
// Restriction pages make. decide does what the exception row's Execute decision
// does (SNCRestrictBasicAuthApplyFix.applyDecision, then action_taken): maintain
// grants snc_basic_auth_api_access unless the account holds snc_external, wsao
// sets web_service_access_only (and identity_type machine), revoke changes no
// role, and default applies the default decision. set changes one restriction
// property. Both preview without --yes and read every write back.

import { AppError, CodeAPI, errUsage, errUsageHint, errNotFound } from './errors.js';
import { quoteShellArg } from './helpers.js';
import { BASIC_AUTH_PREFIX, EXTERNAL_ROLE, utcMillis } from './basic-auth.js';
import { readPolicy, readChoices, loadRoles, loadMfa, accountRecord, raw, asBool } from './basic-auth-report.js';

export const DECISIONS = { maintain: 'grant', revoke: 'no_grant', wsao: 'converted', default: 'global' };
const ROLE = 'snc_basic_auth_api_access';
const SYS_ID = /^[0-9a-f]{32}$/;
const USER_FIELDS = 'sys_id,user_name,name,active,web_service_access_only,identity_type';
const failed = (message, hint) => new AppError(CodeAPI, message, hint);

// The page's own reading of the default decision property.
export const pageDefault = text => (String(text || '').includes('Revoke') ? 'no_grant' : String(text || '').includes('Convert') ? 'converted' : 'grant');

async function one(sdk, table, query, fields) {
  const rows = await sdk.listStrict(table, new URLSearchParams({ sysparm_query: query, sysparm_fields: fields, sysparm_display_value: 'false', sysparm_limit: '2' }));
  if (rows.length > 1) throw failed(`More than one ${table} row matches ${query}; nothing was written.`);
  return rows[0] || null;
}

async function readUser(sdk, identifier) {
  const user = await one(sdk, 'sys_user', SYS_ID.test(identifier) ? `sys_id=${identifier}` : `user_name=${identifier}`, USER_FIELDS);
  if (!user) throw errNotFound('user', identifier);
  if (SYS_ID.test(identifier) ? raw(user.sys_id) !== identifier : raw(user.user_name) !== identifier) throw failed(`sys_user returned another user than ${identifier}; nothing was written.`);
  return user;
}

async function account(sdk, user, row, now) {
  const id = raw(user.sys_id);
  const [policy, decisions] = [await readPolicy(sdk, now), await readChoices(sdk)];
  if (!policy.readable) throw failed(`The Basic Auth restriction properties could not be read (${policy.error}); nothing was written.`);
  const roles = await loadRoles(sdk, [id], [...(policy.allowed_roles ?? []), ROLE]);
  if (!roles.readable) throw failed(`${user.user_name}'s roles could not be read (${roles.error}); nothing was written.`);
  const record = accountRecord({ userId: id, user, roles, mfa: await loadMfa(sdk, [id]), policy, choices: decisions.choices, exception: row });
  return { policy, roles: [...(roles.held.get(id) || [])], record };
}

/**
 * @param {object} sdk
 * @param {string} identifier user_name or sys_id
 * @param {string} word maintain, revoke, wsao or default
 * @param {{yes?: boolean, now?: number}} options
 */
export async function decideBasicAuth(sdk, identifier, word, { yes = false, now = Date.now() } = {}) {
  if (!Object.hasOwn(DECISIONS, word)) throw errUsage(`Decision must be one of ${Object.keys(DECISIONS).join(', ')}.`);
  if (typeof identifier !== 'string' || !identifier.trim() || identifier.length > 100 || /[\^\r\n,=]/.test(identifier)) throw errUsage('Give a user name or 32-character sys_id, with no ^, comma, = or line breaks.');
  const decision = DECISIONS[word];
  const user = await readUser(sdk, identifier);
  const id = raw(user.sys_id);
  const who = raw(user.user_name) || id;
  const me = await sdk.getCurrentUser({ touchLastSeen: false });
  if (!me?.sys_id) throw failed('The account this profile signs in as could not be read, so jsn cannot rule out changing it; nothing was written.');
  if (me.sys_id === id) throw errUsageHint(`${who} is the account this profile signs in as; jsn does not change its own Basic Auth access. Nothing was written.`, 'Decide for it from another profile, or on its row in Basic Auth User Exceptions.');
  const row = await one(sdk, 'sys_user_basic_auth_exception', `user=${id}`, 'sys_id,user,decision,action_taken');
  if (!row || raw(row.user) !== id) {
    throw errUsageHint(`${who} has no Basic Auth exception row: the platform has not recorded it using Basic Auth, and the decision lives on that row. Nothing was written.`,
      `To let it through anyway: jsn userroles add --role ${ROLE} --user ${quoteShellArg(who)} --yes, or set web_service_access_only with jsn users update.`);
  }

  if (asBool(row.action_taken) === true) {
    const instead = { maintain: `jsn userroles add --role ${ROLE} --user ${quoteShellArg(who)} --yes`, revoke: `jsn userroles remove --role ${ROLE} --user ${quoteShellArg(who)}`,
      wsao: `jsn users update ${quoteShellArg(who)} -f web_service_access_only=true`, default: 'the matching command for the default decision (jsn basicauth status shows it)' }[word];
    throw errUsageHint(`${who}'s decision ${raw(row.decision) || '(empty)'} was already carried out, and the platform locks the row after that: its write ACL needs action_taken false, even for security_admin. Nothing was written.`,
      `Change the account itself instead: ${instead}. jsn basicauth users shows what it holds now.`);
  }
  const before = await account(sdk, user, row, now);
  const effective = decision === 'global' ? pageDefault(before.policy.default_decision_raw) : decision;
  // The row goes first: its ACL needs security_admin, so a session without it stops before any other write,
  // and a later failure leaves the decision recorded but not carried out, which a rerun finishes.
  const steps = [{ action: 'record_decision', table: 'sys_user_basic_auth_exception', sys_id: raw(row.sys_id), change: { decision }, description: `record decision ${decision} on ${who}'s exception row` }];
  let roleId = null;
  if (effective === 'grant' && !before.roles.includes(EXTERNAL_ROLE)) {
    const role = await one(sdk, 'sys_user_role', `name=${ROLE}`, 'sys_id,name');
    if (!role || raw(role.name) !== ROLE) throw failed(`The role ${ROLE} is not on this instance; nothing was written.`);
    roleId = raw(role.sys_id);
    const held = await sdk.listStrict('sys_user_has_role', new URLSearchParams({ sysparm_query: `user=${id}^role=${roleId}`, sysparm_fields: 'sys_id', sysparm_display_value: 'false', sysparm_limit: '1' }));
    if (!held.length) steps.push({ action: 'grant_role', table: 'sys_user_has_role', change: { user: id, role: roleId, state: 'active' }, description: `grant ${ROLE} to ${who}` });
  }
  if (effective === 'converted' && asBool(user.web_service_access_only) !== true) {
    const change = { web_service_access_only: 'true', ...(Object.hasOwn(user, 'identity_type') ? { identity_type: 'machine' } : {}) };
    steps.push({ action: 'convert_user', table: 'sys_user', sys_id: id, change, description: `make ${who} web service access only; it can no longer sign in to the UI` });
  }
  steps.push({ action: 'mark_carried_out', table: 'sys_user_basic_auth_exception', sys_id: raw(row.sys_id), change: { action_taken: 'true' }, description: `mark the decision carried out (action_taken)` });

  const warnings = [];
  if (effective === 'grant' && before.roles.includes(EXTERNAL_ROLE)) warnings.push(`${who} holds ${EXTERNAL_ROLE}, so the page grants no role: allow_snc_external alone decides whether it passes.`);
  if (effective === 'no_grant' && before.record.verdict === 'allowed') {
    warnings.push(`Revoke changes no role, as on the page: ${who} still passes (${before.record.reason}).${before.roles.includes(ROLE) ? ` jsn userroles remove --role ${ROLE} --user ${quoteShellArg(who)} shows whether the role can be removed.` : ''}`);
  }
  const result = {
    user: { sys_id: id, user_name: who, name: raw(user.name) || null },
    decision: { word, value: decision, effective, previous: raw(row.decision) || null, previously_carried_out: asBool(row.action_taken) },
    verdict_before: { verdict: before.record.verdict, reason: before.record.reason },
    steps: steps.map(({ action, table, sys_id: sysId, change, description }) => ({ action, table, ...(sysId ? { sys_id: sysId } : {}), change, description })),
    warnings,
  };
  if (!yes) return { ...result, dry_run: true, rerun: ['basicauth', 'decide', who, word, '--yes'] };

  const done = [];
  for (const step of steps) {
    try {
      if (step.action === 'grant_role') await sdk.create(step.table, step.change);
      else await sdk.update(step.table, step.sys_id, step.change, { method: 'PATCH' });
    } catch (error) {
      throw failed(`Could not ${step.description}: ${error.message}${done.length ? ` Already done: ${done.join('; ')}.` : ' Nothing was written.'}`,
        error.status === 403 ? 'The Basic Auth restriction pages need security_admin: rerun with --elevate security_admin once your user approves it.' : undefined);
    }
    done.push(step.description);
  }

  const afterRow = await one(sdk, 'sys_user_basic_auth_exception', `sys_id=${raw(row.sys_id)}`, 'sys_id,user,decision,action_taken');
  const afterUser = await readUser(sdk, id);
  const after = await account(sdk, afterUser, afterRow, now);
  const missing = [];
  if (raw(afterRow?.decision) !== decision || asBool(afterRow?.action_taken) !== true) missing.push(`the exception row reads decision ${raw(afterRow?.decision) || 'empty'}, action_taken ${raw(afterRow?.action_taken) || 'empty'}`);
  if (roleId && !after.roles.includes(ROLE)) missing.push(`${who} does not hold ${ROLE}`);
  if (effective === 'converted' && asBool(afterUser.web_service_access_only) !== true) missing.push(`${who} is not web service access only`);
  if (missing.length) throw failed(`Wrote ${done.join('; ')}, but the read-back disagrees: ${missing.join('; ')}.`, `Run jsn basicauth users to see ${who}'s state before retrying.`);
  return { ...result, dry_run: false, done, verdict_after: { verdict: after.record.verdict, reason: after.record.reason } };
}

export function formatDecide(data) {
  const lines = [`${data.dry_run ? 'Would decide' : 'Decided'} ${data.decision.word} (${data.decision.value}${data.decision.effective !== data.decision.value ? `, which applies ${data.decision.effective}` : ''}) for ${data.user.user_name}; it was ${data.decision.previous || 'empty'}${data.decision.previously_carried_out ? ', carried out' : ''}.`];
  lines.push(`Before: ${data.verdict_before.verdict} (${data.verdict_before.reason})`);
  for (const step of data.steps) lines.push(`  ${data.dry_run ? 'would ' : ''}${step.description}`);
  if (data.verdict_after) lines.push(`After: ${data.verdict_after.verdict} (${data.verdict_after.reason})`);
  for (const warning of data.warnings) lines.push(`note: ${warning}`);
  if (data.dry_run) lines.push('', `Run: ${data.rerun}`);
  return lines.join('\n');
}

// ── set ──────────────────────────────────────────────────────────────────────

const LABELS = { maintain: 'Maintain', revoke: 'Revoke', wsao: 'Convert' };
const BROAD = ['admin', 'itil', 'snc_internal'];
const bool = value => {
  if (value === 'true' || value === 'false') return value;
  throw errUsage('This setting takes true or false.');
};
export const SETTINGS = {
  active: { property: 'restriction.active', parse: bool },
  'default-decision': { property: 'restriction.default_decision' },
  'allowed-roles': { property: 'allowed_roles' },
  'allowed-users': { property: 'allowed_users' },
  'allow-wsao': { property: 'allow_wsao', parse: bool },
  'allow-snc-external': { property: 'allow_snc_external', parse: bool },
  'enforcement-date': { property: 'restriction.enforcement_date' },
};
const names = value => [...new Set(String(value).split(',').map(item => item.trim()).filter(Boolean))];

// Every check that needs no read, so a malformed value is refused before the first request.
function checkSyntax(setting, value, now) {
  if (SETTINGS[setting].parse) return SETTINGS[setting].parse(value);
  if (setting === 'default-decision' && !LABELS[value]) throw errUsage('default-decision takes maintain, revoke or wsao.');
  if (setting === 'enforcement-date') {
    const due = utcMillis(value);
    if (Number.isNaN(due) || new Date(due).toISOString().slice(0, 19).replace('T', ' ') !== value) throw errUsage('enforcement-date takes a UTC date and time, "YYYY-MM-DD HH:mm:ss".');
    if (due <= now) throw errUsage('enforcement-date must be in the future; the platform refuses a date that has passed.');
  }
  if (setting === 'allowed-roles' && (!names(value).length || names(value).some(name => !/^[\w.-]+$/.test(name)))) throw errUsage('allowed-roles takes a comma-separated list of role names.');
  if (setting === 'allowed-users' && names(value).some(item => /[\^=]/.test(item))) throw errUsage('allowed-users takes a comma-separated list of user names or sys_ids, or "" for none.');
}

async function resolveValue(sdk, setting, value, property) {
  if (SETTINGS[setting].parse) return { value: SETTINGS[setting].parse(value), warnings: [] };
  if (setting === 'default-decision') {
    const label = LABELS[value];
    // The property is a choice list of the page's labels; the value must be one of them.
    const choice = String(property.choices || '').split(/,\s*\n?/).map(item => item.trim()).find(item => item.startsWith(label));
    if (!choice) throw failed(`The default decision property offers no "${label} ..." choice; nothing was written.`);
    return { value: choice, warnings: [] };
  }
  if (setting === 'enforcement-date') {
    return { value, warnings: ['Setting a new enforcement date turns restriction.enforce off and schedules the enforcement job for that date, as Extend tracking does: Basic Auth calls are recorded, not refused, until then.'] };
  }
  if (setting === 'allowed-roles') {
    const list = names(value);
    const found = await sdk.listStrict('sys_user_role', new URLSearchParams({ sysparm_query: `nameIN${list.join(',')}`, sysparm_fields: 'name', sysparm_display_value: 'false', sysparm_limit: String(list.length + 1) }));
    const missing = list.filter(name => !found.some(row => raw(row.name) === name));
    if (missing.length) throw errUsage(`No role is named ${missing.join(', ')}; nothing was written.`);
    const broad = list.filter(name => BROAD.includes(name));
    return { value: list.join(','), warnings: broad.length ? [`${broad.join(', ')} is held widely, so every holder would skip the gate; ServiceNow recommends ${ROLE} or another narrow integration role.`] : [] };
  }
  // allowed-users: user names or sys_ids in, sys_ids stored, as the gate compares sys_ids.
  const list = value === '' ? [] : names(value);
  const ids = [];
  for (const item of list) ids.push(raw((await readUser(sdk, item)).sys_id));
  return { value: [...new Set(ids)].join(','), warnings: ids.length ? ['Each listed account skips the gate without MFA; keep only reviewed integration accounts.'] : [] };
}

/**
 * @param {object} sdk
 * @param {string} setting one of SETTINGS
 * @param {string} value the new value
 * @param {{yes?: boolean, now?: number}} options
 */
export async function setBasicAuth(sdk, setting, value, { yes = false, now = Date.now() } = {}) {
  if (!Object.hasOwn(SETTINGS, setting)) throw errUsage(`Setting must be one of ${Object.keys(SETTINGS).join(', ')}.`);
  if (typeof value !== 'string' || /[\r\n]/.test(value)) throw errUsage('Give the value as one line.');
  checkSyntax(setting, value.trim(), now);
  const name = `${BASIC_AUTH_PREFIX}${SETTINGS[setting].property}`;
  const property = await one(sdk, 'sys_properties', `name=${name}`, 'sys_id,name,value,choices');
  if (!property || raw(property.name) !== name) throw errNotFound('property', name);
  const { value: next, warnings } = await resolveValue(sdk, setting, value.trim(), property);
  const current = raw(property.value);
  if (setting === 'active' && next === 'false') warnings.push('Turning the restriction off lets every account call the API with a password alone; ServiceNow advises it only in an emergency, turned back on as soon as it is over.');
  const result = { setting, property: name, sys_id: raw(property.sys_id), from: current, to: next, changed: current !== next, warnings };
  if (!result.changed) return { ...result, dry_run: !yes, written: false };
  if (!yes) return { ...result, dry_run: true, rerun: ['basicauth', 'set', setting, value, '--yes'] };
  try {
    await sdk.update('sys_properties', result.sys_id, { value: next }, { method: 'PATCH' });
  } catch (error) {
    throw failed(`Could not set ${name}: ${error.message} Nothing was written.`, error.status === 403 ? 'These properties need security_admin: rerun with --elevate security_admin once your user approves it.' : undefined);
  }
  const after = await one(sdk, 'sys_properties', `sys_id=${result.sys_id}`, 'sys_id,name,value');
  if (raw(after?.value) !== next) throw failed(`Wrote ${name}, but it reads back as ${JSON.stringify(raw(after?.value))}, not ${JSON.stringify(next)}.`, 'A business rule may have refused the value; jsn basicauth status shows what is set now.');
  const extra = {};
  if (setting === 'enforcement-date') {
    const policy = await readPolicy(sdk, now);
    extra.enforce = policy.enforce ?? null;
    const jobs = await sdk.listStrict('sys_trigger', new URLSearchParams({ sysparm_query: 'name=SNCRestrictBasicAuth scheduled enforcement^ORDERBYDESCnext_action', sysparm_fields: 'sys_id,name,next_action', sysparm_display_value: 'false', sysparm_limit: '2' }));
    const job = jobs.find(row => raw(row.next_action) === next) || jobs[0] || null;
    extra.enforcement_job = job ? { sys_id: raw(job.sys_id), next_action: raw(job.next_action) || null } : null;
    if (!job || raw(job.next_action) !== next) throw failed(`Set ${name} to ${next}, but the enforcement job ${job ? `is scheduled for ${raw(job.next_action)}` : 'is not scheduled'}.`, 'jsn basicauth status shows the job.');
  }
  return { ...result, dry_run: false, written: true, ...extra };
}

export function formatSet(data) {
  const lines = [`${data.property}: ${JSON.stringify(data.from)} -> ${JSON.stringify(data.to)}${data.changed ? '' : ' (already set; nothing to write)'}`];
  if (data.written) lines.push(`Written and read back.${data.enforcement_job ? ` Enforcement job scheduled for ${data.enforcement_job.next_action} UTC; restriction.enforce is ${data.enforce}.` : ''}`);
  for (const warning of data.warnings) lines.push(`note: ${warning}`);
  if (data.dry_run && data.changed) lines.push('', `Run: ${data.rerun}`);
  return lines.join('\n');
}
