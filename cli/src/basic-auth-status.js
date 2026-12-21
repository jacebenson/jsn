// `jsn basicauth status`: the Basic Auth restriction's switches in plain words,
// the one-off enforcement job, and each setting against the value ServiceNow's
// hardening guide recommends.

import { BASIC_AUTH_PREFIX, MFA_FOR_INTEGRATIONS, EXTERNAL_ROLE, resolveDecision } from './basic-auth.js';
import { readPolicy, readChoices, raw, errorText } from './basic-auth-report.js';

export const ENFORCEMENT_JOB = 'SNCRestrictBasicAuth scheduled enforcement';
const BROAD_ROLES = ['admin', 'itil', 'snc_internal'];

async function readJob(sdk) {
  try {
    const rows = await sdk.listStrict('sys_trigger', new URLSearchParams({
      sysparm_query: `name=${ENFORCEMENT_JOB}^ORDERBYnext_action`,
      sysparm_fields: 'sys_id,name,next_action',
      sysparm_display_value: 'false',
      sysparm_limit: '2',
    }));
    const job = rows.find(row => raw(row.name) === ENFORCEMENT_JOB);
    return { readable: true, scheduled: Boolean(job), ...(job ? { sys_id: raw(job.sys_id), next_action: raw(job.next_action) || null } : {}) };
  } catch (error) {
    return { readable: false, error: errorText(error), scheduled: null };
  }
}

async function countExceptions(sdk) {
  try {
    return { readable: true, count: await sdk.aggregateCount('sys_user_basic_auth_exception', '', { strict: true }) };
  } catch (error) {
    return { readable: false, error: errorText(error), count: null };
  }
}

/** Which accounts still get through once enforcement is on, as the gate checks them. */
export function exemptions(policy) {
  const paths = [];
  if (policy.allow_wsao !== false) paths.push('is web service access only');
  if (policy.mfa_for_integrations === true) paths.push('has MFA set up and sends a one-time password');
  else if (policy.mfa_for_integrations === null) paths.push('sends an MFA one-time password');
  if (policy.allowed_users.length) paths.push(`is one of the ${policy.allowed_users.length} allowed user(s)`);
  if (policy.allowed_roles?.length) paths.push(`holds ${policy.allowed_roles.join(' or ')}`);
  if (policy.allow_snc_external !== false) paths.push(`holds ${EXTERNAL_ROLE}`);
  return paths;
}

function explain(policy) {
  if (policy.mode === 'off') return 'Off: the restriction is turned off (restriction.active is false), so Basic Auth calls are neither checked nor recorded. ServiceNow advises turning it off only in an emergency.';
  if (policy.mode === 'tracking') {
    return `Tracking: Basic Auth calls still work, and each account that makes one is recorded in sys_user_basic_auth_exception with the default decision${policy.enforcement_date ? `, until ${policy.enforcement_date} UTC` : ''}. Then the enforcement job carries out the recorded decisions and enforcement starts.`;
  }
  if (policy.mode === 'enforcing') {
    const passes = exemptions(policy);
    return `Enforcing: a Basic Auth API call is refused unless the account ${passes.slice(0, -1).join(', ')}${passes.length > 1 ? ', or ' : ''}${passes.at(-1)}. OAuth token requests and other token schemes are not affected.${policy.allow_snc_external !== false ? ` Any ${EXTERNAL_ROLE} account passes, whatever its other roles.` : ` An ${EXTERNAL_ROLE} account is refused even with an allowed role.`}${policy.enforce === false ? ' The enforcement date has passed, so the gate refuses even though restriction.enforce is false.' : ''}`;
  }
  return 'Unknown: the restriction properties are not readable or not on this instance.';
}

function hardening(policy, defaultDecision) {
  const roles = policy.allowed_roles;
  const broad = (roles || []).filter(role => BROAD_ROLES.includes(role));
  return [
    { setting: 'active', property: `${BASIC_AUTH_PREFIX}restriction.active`, value: policy.active, recommended: true, ok: policy.active === true,
      why: 'Turning it off lets every interactive account call the API with a password alone, past MFA.' },
    { setting: 'default-decision', property: `${BASIC_AUTH_PREFIX}restriction.default_decision`, value: defaultDecision?.value ?? policy.default_decision_raw, recommended: 'no_grant', ok: defaultDecision?.value === 'no_grant',
      why: 'Accounts first seen during tracking get this decision; maintain keeps password-only API access for them.' },
    { setting: 'allowed-roles', property: `${BASIC_AUTH_PREFIX}allowed_roles`, value: roles, recommended: ['snc_basic_auth_api_access'], ok: roles !== null && roles.length > 0 && !broad.length,
      why: broad.length ? `${broad.join(', ')} is held widely, so every holder skips the gate.` : 'A narrow, dedicated integration role keeps the exemption small.' },
    { setting: 'allowed-users', property: `${BASIC_AUTH_PREFIX}allowed_users`, value: policy.allowed_users, recommended: [], ok: policy.allowed_users.length === 0,
      why: 'Each listed account skips MFA for Basic Auth; keep only reviewed integration accounts.' },
    { setting: 'allow-snc-external', property: `${BASIC_AUTH_PREFIX}allow_snc_external`, value: policy.allow_snc_external, recommended: false, ok: policy.allow_snc_external === false,
      why: 'While true, every external and portal account passes the gate with a password alone, and no log line is written.' },
  ];
}

export async function basicAuthStatus(sdk, { now = Date.now() } = {}) {
  const policy = await readPolicy(sdk, now);
  const decisions = await readChoices(sdk);
  const job = await readJob(sdk);
  const exceptionRows = await countExceptions(sdk);
  const defaultDecision = policy.readable ? resolveDecision(policy.default_decision_raw, decisions.choices) : null;
  const notes = [];
  if (!policy.readable) notes.push(`The restriction properties could not be read (${policy.error}).`);
  if (policy.readable && policy.mfa_for_integrations === null) notes.push(`${MFA_FOR_INTEGRATIONS} is not readable by this session (it needs adaptive_auth_admin), so the MFA path is described from the platform default.`);
  if (policy.mode === 'tracking' && job.readable && !job.scheduled) notes.push(`No "${ENFORCEMENT_JOB}" job is scheduled: when the date passes the gate still refuses Basic Auth, but nothing carries out the recorded decisions.`);
  if (!job.readable) notes.push(`The enforcement job could not be read (${job.error}).`);
  return {
    mode: policy.mode,
    explanation: explain(policy),
    policy: {
      readable: policy.readable,
      ...(policy.error ? { error: policy.error } : {}),
      active: policy.active ?? null,
      enforce: policy.enforce ?? null,
      enforcement_date: policy.enforcement_date ?? null,
      date_passed: policy.date_passed ?? null,
      default_decision: defaultDecision,
      allowed_roles: policy.allowed_roles ?? null,
      allowed_users: policy.allowed_users ?? [],
      allow_wsao: policy.allow_wsao ?? null,
      allow_snc_external: policy.allow_snc_external ?? null,
      mfa_for_integrations: policy.mfa_for_integrations ?? null,
    },
    enforcement_job: job,
    exception_rows: exceptionRows,
    hardening: policy.readable && policy.mode !== 'unknown' ? hardening(policy, defaultDecision) : [],
    notes,
  };
}

const shown = value => (value === null || value === undefined ? 'unknown' : Array.isArray(value) ? value.join(', ') || '(empty)' : String(value));

export function formatBasicAuthStatus(data) {
  const p = data.policy;
  const lines = [data.explanation, ''];
  if (p.readable) {
    lines.push(`Feature toggle (restriction.active): ${shown(p.active)}`);
    lines.push(`Enforcement toggle (restriction.enforce): ${shown(p.enforce)}`);
    lines.push(`Enforcement date: ${p.enforcement_date ? `${p.enforcement_date} UTC${p.date_passed ? ' (passed)' : ''}` : '(none)'}`);
    const job = data.enforcement_job;
    lines.push(`Enforcement job: ${!job.readable ? `not readable (${job.error})` : job.scheduled ? `scheduled for ${job.next_action} UTC [${job.sys_id}]` : 'not scheduled (it runs once, and changing the enforcement date schedules it again)'}`);
    lines.push(`Default decision: ${p.default_decision?.value ? `${p.default_decision.value} (${p.default_decision.label})` : shown(p.default_decision?.raw)}`);
    lines.push(`Allowed roles: ${p.allowed_roles === null ? 'not configured' : shown(p.allowed_roles)}; allowed users: ${shown(p.allowed_users)}`);
    lines.push(`Web service access only accounts exempt (allow_wsao): ${shown(p.allow_wsao)}; snc_external exempt (allow_snc_external): ${shown(p.allow_snc_external)}`);
    lines.push(`MFA for integrations (${MFA_FOR_INTEGRATIONS}): ${shown(p.mfa_for_integrations)}`);
    lines.push(`Recorded accounts (sys_user_basic_auth_exception): ${data.exception_rows.readable ? data.exception_rows.count : `not readable (${data.exception_rows.error})`}`);
    lines.push('', 'Hardening (ServiceNow recommended values):');
    for (const row of data.hardening) lines.push(`  ${row.ok ? 'ok  ' : 'fix '} ${row.setting}: ${shown(row.value)}${row.ok ? '' : ` (recommended ${shown(row.recommended)}). ${row.why}`}`);
  }
  if (data.notes.length) lines.push('', ...data.notes.map(note => `note: ${note}`));
  return lines.join('\n');
}
