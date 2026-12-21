// Shared rules for ServiceNow's Basic Auth restriction.
//
// The same properties and decision values drive `midservers add`'s single-account
// diagnosis (src/midserver-setup.js), `jsn users basic-auth` and `jsn basicauth`.
// The verdict follows the platform's gate script include
// (SNCRestrictBasicAuthUserAuthenticationGate), in its order: a web service access
// only account passes while allow_wsao is on; an account with MFA set up passes
// with a one-time password while MFA for integrations is on; an allowed_users
// sys_id passes; an snc_external holder gets allow_snc_external and nothing else;
// an allowed_roles holder passes. The gate never reads the exception row: a
// decision matters through what carrying it out does (the enforcement job, or
// Execute decision on the row, grants snc_basic_auth_api_access or sets web service
// access only). A verdict is what enforcement does; whether it is on is the mode.

export const BASIC_AUTH_PREFIX = 'glide.authenticate.basic_auth.';
export const MFA_FOR_INTEGRATIONS = 'glide.authenticate.multifactor.for_integrations';
export const EXTERNAL_ROLE = 'snc_external';

const raw = value => (value && typeof value === 'object' ? String(value.value ?? '') : String(value ?? ''));
const bool = value => {
  const text = raw(value);
  if (text === 'true' || text === '1') return true;
  if (text === 'false' || text === '0') return false;
  return null;
};
const list = value => (value === undefined || value === null ? null : String(value).split(',').map(item => item.trim()).filter(Boolean));
// The enforcement date is stored as UTC "YYYY-MM-DD HH:mm:ss".
export const utcMillis = text => (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text || '') ? Date.parse(`${text.replace(' ', 'T')}Z`) : NaN);

/**
 * Read `glide.authenticate.basic_auth.*` properties into switches.
 * Missing properties stay null (unknown) instead of becoming false.
 * `now` (ms) places the enforcement date: the gate blocks once enforce is true or
 * the date has passed, and only records accounts before then.
 */
export function basicAuthPolicy(properties, now = Date.now()) {
  const byName = new Map(properties.map(property => [raw(property.name), raw(property.value)]));
  const value = name => (byName.has(name) ? byName.get(name) : undefined);
  const allowedRoles = value(`${BASIC_AUTH_PREFIX}allowed_roles`);
  const allowedUsers = value(`${BASIC_AUTH_PREFIX}allowed_users`);
  const policy = {
    properties: properties.filter(property => raw(property.name).startsWith(BASIC_AUTH_PREFIX)).map(property => ({ name: raw(property.name), value: raw(property.value) })),
    active: bool(value(`${BASIC_AUTH_PREFIX}restriction.active`)),
    enforce: bool(value(`${BASIC_AUTH_PREFIX}restriction.enforce`)),
    enforcement_date: value(`${BASIC_AUTH_PREFIX}restriction.enforcement_date`) || null,
    default_decision_raw: value(`${BASIC_AUTH_PREFIX}restriction.default_decision`) ?? null,
    // A missing allowed_roles property means the exemption cannot be verified.
    allowed_roles: list(allowedRoles),
    allowed_users: list(allowedUsers) ?? [],
    allow_wsao: bool(value(`${BASIC_AUTH_PREFIX}allow_wsao`)),
    allow_snc_external: bool(value(`${BASIC_AUTH_PREFIX}allow_snc_external`)),
    mfa_for_integrations: bool(value(MFA_FOR_INTEGRATIONS)),
  };
  const due = utcMillis(policy.enforcement_date);
  policy.date_passed = Number.isNaN(due) ? null : now >= due;
  policy.mode = policy.active === null || policy.enforce === null ? 'unknown'
    : !policy.active ? 'off'
      : policy.enforce || policy.date_passed ? 'enforcing' : 'tracking';
  return policy;
}

/**
 * Resolve a decision value or label to its choice value.
 * The default_decision property can hold either form; the verified dev instance
 * stores the label. Unknown values stay unknown.
 */
export function resolveDecision(valueOrLabel, choices = []) {
  if (valueOrLabel === undefined || valueOrLabel === null || valueOrLabel === '') return { value: null, label: null, raw: valueOrLabel ?? null };
  const text = String(valueOrLabel);
  const byValue = choices.find(choice => raw(choice.value) === text);
  const byLabel = byValue || choices.find(choice => raw(choice.label) === text);
  if (!byValue && !byLabel) return { value: null, label: null, raw: text };
  return { value: raw(byLabel.value), label: raw(byLabel.label), raw: text };
}

/**
 * Verdict for one account at enforcement time, in the gate's order.
 *
 * @param {object} input
 * @param {{sys_id?: string, user_name?: string, name?: string, active?: boolean|null, web_service_access_only?: boolean|null}|null} input.user
 * @param {string[]} input.roleNames role names the account holds, inherited ones included
 * @param {object} input.policy result of basicAuthPolicy()
 * @param {{decision?: string, action_taken?: string}|null} input.exception the account's Basic Auth exception row, if any
 * @param {Array} input.choices sys_choice rows for sys_user_basic_auth_exception.decision
 * @param {boolean|null} input.mfaEnrolled whether the account has a sys_user_multi_factor_setup row; null when unread
 * @returns {{verdict: 'allowed'|'blocked'|'unknown', reason: string, decision: object|null}}
 */
export function evaluateBasicAuthAccount({ user, roleNames = [], policy, exception = null, choices = [], mfaEnrolled = null }) {
  const unknown = reason => ({ verdict: 'unknown', reason, decision: null });
  if (!user) return unknown('the account record was not readable');
  if (!policy || policy.active === null || policy.enforce === null) return unknown('the Basic Auth restriction switches are not readable');
  if (policy.allowed_roles === null) return unknown('glide.authenticate.basic_auth.allowed_roles is not configured, so the role exemption cannot be verified');

  const decision = exception ? resolveDecision(raw(exception.decision), choices) : null;
  const allowed = reason => ({ verdict: 'allowed', reason, decision });
  const blocked = reason => ({ verdict: 'blocked', reason, decision });
  if (user.web_service_access_only === true && policy.allow_wsao !== false) return allowed('web service access only account');
  if (policy.mfa_for_integrations === true && mfaEnrolled === true) return allowed('has MFA set up and MFA for integrations is on, so it passes with a one-time password');
  if (user.sys_id && policy.allowed_users.includes(user.sys_id)) return allowed('listed in glide.authenticate.basic_auth.allowed_users');
  if (roleNames.includes(EXTERNAL_ROLE)) {
    return policy.allow_snc_external === false
      ? blocked('holds snc_external and allow_snc_external is false; allowed roles do not apply to external users')
      : allowed('holds snc_external, which allow_snc_external lets through');
  }
  const heldAllowedRole = policy.allowed_roles.find(role => roleNames.includes(role));
  if (heldAllowedRole) return allowed(`holds allowed role ${heldAllowedRole}`);
  const wsaoNote = user.web_service_access_only === true ? '; web service access only, but allow_wsao is false' : '';
  if (!exception) return blocked(`no exemption: no allowed role, not an allowed user, no MFA set up${wsaoNote}`);
  if (!decision?.value) return unknown(`exception decision ${JSON.stringify(decision?.raw ?? raw(exception.decision))} is not a known choice`);

  let effective = decision.value;
  if (effective === 'global') {
    const fallback = resolveDecision(policy.default_decision_raw, choices);
    if (!fallback.value || fallback.value === 'global') return unknown('exception applies the system default, but the default decision is not a known choice');
    decision.effective = fallback;
    effective = fallback.value;
  }
  if (effective === 'no_grant') return blocked(`decision no_grant: Basic Auth API login revoked${wsaoNote}`);
  if (effective !== 'grant' && effective !== 'converted') return unknown(`exception decision ${JSON.stringify(effective)} is not a known choice`);
  // The enforcement job carries out each decision not yet taken, once, when it runs.
  const pending = bool(exception.action_taken) !== true;
  if (pending && policy.mode !== 'enforcing') {
    if (effective === 'grant') return allowed('decision grant: the enforcement job grants snc_basic_auth_api_access');
    return policy.allow_wsao === false ? blocked('decision converted, but allow_wsao is false') : allowed('decision converted: the enforcement job makes the account web service access only');
  }
  return blocked(pending
    ? `decision ${effective} is recorded but not carried out, and the enforcement job has run; Execute decision on the exception row carries it out`
    : `decision ${effective} was carried out, but the account no longer holds an allowed role or web service access only${wsaoNote}`);
}
