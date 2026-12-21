// Instance-wide Basic Auth restriction report: read the switches, then every
// recorded Basic Auth exception row, join it to sys_user, its roles and its MFA
// setup, and give each account the gate's verdict at enforcement time.

import { errUsage } from './errors.js';
import { basicAuthPolicy, evaluateBasicAuthAccount, resolveDecision, BASIC_AUTH_PREFIX, EXTERNAL_ROLE, MFA_FOR_INTEGRATIONS } from './basic-auth.js';

const TABLE = 'sys_user_basic_auth_exception';
const ROW_FIELDS = 'sys_id,user,decision,source,action_taken,usage_count,last_seen';
const USER_FIELDS = 'sys_id,user_name,name,active,web_service_access_only';
const MAX_LIMIT = 1000;
const DEFAULT_LIMIT = 200;
const SCAN_CAP = 1000;
const PAGE_SIZE = 1000;
const CHUNK = 100;
const ROLE_ROWS = 2000;

export const raw = value => (value && typeof value === 'object' ? String(value.value ?? '') : String(value ?? ''));
export const text = value => (value && typeof value === 'object' ? String(value.display_value ?? value.value ?? '') : String(value ?? ''));
export const asBool = value => raw(value) === 'true' || raw(value) === '1' ? true : raw(value) === 'false' || raw(value) === '0' ? false : null;
const asInt = value => /^\d+$/.test(raw(value)) ? Number(raw(value)) : null;
export const errorText = error => {
  const message = error?.message || String(error);
  return error?.status && !message.includes(`HTTP ${error.status}`) ? `${message} (HTTP ${error.status})` : message;
};
const chunks = ids => Array.from({ length: Math.ceil(ids.length / CHUNK) }, (_, index) => ids.slice(index * CHUNK, (index + 1) * CHUNK));

export async function readPolicy(sdk, now = Date.now()) {
  try {
    const properties = await sdk.listStrict('sys_properties', new URLSearchParams({
      sysparm_query: `nameSTARTSWITH${BASIC_AUTH_PREFIX}^ORname=${MFA_FOR_INTEGRATIONS}`,
      sysparm_fields: 'sys_id,name,value',
      sysparm_display_value: 'false',
      sysparm_limit: '200',
    }));
    return { readable: true, ...basicAuthPolicy(properties, now), rows: properties };
  } catch (error) {
    return { readable: false, error: errorText(error), active: null, enforce: null, mode: 'unknown', allowed_roles: null, allowed_users: [], properties: [], rows: [] };
  }
}

export async function readChoices(sdk) {
  try {
    const rows = await sdk.listStrict('sys_choice', new URLSearchParams({
      sysparm_query: `name=${TABLE}^element=decision^language=en^inactive=false`,
      sysparm_fields: 'value,label',
      sysparm_display_value: 'false',
      sysparm_limit: '100',
    }));
    return { readable: true, choices: rows.map(row => ({ value: raw(row.value), label: text(row.label) })) };
  } catch (error) {
    return { readable: false, error: errorText(error), choices: [] };
  }
}

async function readExceptions(sdk) {
  const rows = [];
  try {
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const page = await sdk.listStrict(TABLE, new URLSearchParams({
        sysparm_query: `ORDERBYDESClast_seen^ORDERBYsys_id`,
        sysparm_fields: ROW_FIELDS,
        sysparm_display_value: 'false',
        sysparm_limit: String(PAGE_SIZE),
        ...(offset ? { sysparm_offset: String(offset) } : {}),
      }));
      rows.push(...page);
      if (page.length < PAGE_SIZE || rows.length >= SCAN_CAP) break;
    }
    return { readable: true, rows, truncated: rows.length >= SCAN_CAP && rows.length % PAGE_SIZE === 0 };
  } catch (error) {
    return { readable: false, error: errorText(error), rows: [], truncated: false };
  }
}

export async function loadUsers(sdk, ids) {
  const found = new Map();
  for (const chunk of chunks([...new Set(ids.filter(Boolean))])) {
    const rows = await sdk.listStrict('sys_user', new URLSearchParams({
      sysparm_query: `sys_idIN${chunk.join(',')}`,
      sysparm_fields: USER_FIELDS,
      sysparm_display_value: 'false',
      sysparm_limit: String(chunk.length),
    }));
    for (const row of rows) if (chunk.includes(raw(row.sys_id))) found.set(raw(row.sys_id), row);
  }
  return found;
}

/**
 * Each account's directly assigned roles, plus every role the verdict needs
 * (allowed roles, snc_external, admin) whether direct or inherited.
 */
export async function loadRoles(sdk, userIds, allowedRoles) {
  const relevant = [...new Set([...allowedRoles, EXTERNAL_ROLE, 'admin'])];
  const held = new Map();
  const direct = new Map();
  if (relevant.some(name => /[\^,=]/.test(name))) return { readable: false, held, direct, error: 'allowed role names contain query characters' };
  let truncated = false;
  for (const chunk of chunks([...new Set(userIds)])) {
    try {
      const rows = await sdk.listStrict('sys_user_has_role', new URLSearchParams({
        sysparm_query: `userIN${chunk.join(',')}^inherited=false^ORrole.nameIN${relevant.join(',')}^ORDERBYrole.name`,
        sysparm_fields: 'user,role.name,inherited',
        sysparm_display_value: 'false',
        sysparm_limit: String(ROLE_ROWS + 1),
      }));
      if (rows.length > ROLE_ROWS) truncated = true;
      for (const row of rows.slice(0, ROLE_ROWS)) {
        const userId = raw(row.user);
        const name = raw(row['role.name']);
        if (!name) continue;
        if (relevant.includes(name)) held.set(userId, new Set([...(held.get(userId) || []), name]));
        if (asBool(row.inherited) !== true && !(direct.get(userId) || []).includes(name)) direct.set(userId, [...(direct.get(userId) || []), name]);
      }
    } catch (error) {
      return { readable: false, held, direct, error: errorText(error) };
    }
  }
  return { readable: true, held, direct, truncated };
}

export async function loadMfa(sdk, userIds) {
  const enrolled = new Set();
  for (const chunk of chunks([...new Set(userIds)])) {
    try {
      const rows = await sdk.listStrict('sys_user_multi_factor_setup', new URLSearchParams({
        sysparm_query: `userIN${chunk.join(',')}`,
        sysparm_fields: 'user',
        sysparm_display_value: 'false',
        sysparm_limit: String(chunk.length * 10),
      }));
      for (const row of rows) enrolled.add(raw(row.user));
    } catch (error) {
      return { readable: false, enrolled, error: errorText(error) };
    }
  }
  return { readable: true, enrolled };
}

/** One account as the reports show it, with the gate's verdict. */
export function accountRecord({ userId, user, roles, mfa, policy, choices, exception }) {
  const held = [...(roles.held.get(userId) || [])];
  const evaluation = evaluateBasicAuthAccount({
    user: user ? { sys_id: userId, user_name: raw(user.user_name), name: text(user.name), active: asBool(user.active), web_service_access_only: asBool(user.web_service_access_only) } : null,
    roleNames: held, policy, exception, choices, mfaEnrolled: mfa.readable ? mfa.enrolled.has(userId) : null,
  });
  const active = user ? asBool(user.active) : null;
  const wsao = user ? asBool(user.web_service_access_only) : null;
  return {
    user: userId,
    user_name: user ? raw(user.user_name) || null : null,
    name: user ? text(user.name) || null : null,
    active,
    web_service_access_only: wsao,
    ui_login: active === null || wsao === null ? null : active && !wsao,
    roles: roles.readable ? roles.direct.get(userId) || [] : null,
    admin: roles.readable ? held.includes('admin') : null,
    external: roles.readable ? held.includes(EXTERNAL_ROLE) : null,
    mfa_enrolled: mfa.readable ? mfa.enrolled.has(userId) : null,
    verdict: evaluation.verdict,
    reason: evaluation.reason,
    user_readable: Boolean(user),
  };
}

/**
 * @param {object} sdk
 * @param {{blocked?: boolean, limit?: number, now?: number}} options
 */
export async function basicAuthReport(sdk, { blocked = false, limit = DEFAULT_LIMIT, now = Date.now() } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw errUsage(`--limit must be an integer from 1 to ${MAX_LIMIT}.`);

  const policy = await readPolicy(sdk, now);
  const decisions = await readChoices(sdk);
  const exceptions = await readExceptions(sdk);
  const defaultDecision = policy.readable ? resolveDecision(policy.default_decision_raw, decisions.choices) : null;

  let records = [];
  const counts = { scanned: exceptions.rows.length, total: exceptions.rows.length, allowed: 0, blocked: 0, unknown: 0, returned: 0 };
  const notes = [];
  if (exceptions.readable) {
    const userIds = exceptions.rows.map(row => raw(row.user)).filter(Boolean);
    const users = await loadUsers(sdk, userIds);
    const roles = await loadRoles(sdk, userIds, policy.allowed_roles ?? []);
    const mfa = await loadMfa(sdk, userIds);
    if (!roles.readable) notes.push(`Role membership could not be read (${roles.error}); affected verdicts may be wrong.`);
    if (roles.truncated) notes.push(`Role membership was cut at ${ROLE_ROWS} rows per 100 accounts; some roles are not shown.`);
    if (!mfa.readable) notes.push(`MFA setup could not be read (${mfa.error}), so the MFA exemption is not counted.`);
    records = exceptions.rows.map(row => {
      const userId = raw(row.user);
      const decision = row.decision === undefined || row.decision === null || raw(row.decision) === ''
        ? null
        : (() => { const resolved = resolveDecision(raw(row.decision), decisions.choices); return { raw: raw(row.decision), value: resolved.value, label: resolved.label }; })();
      const account = accountRecord({ userId, user: users.get(userId) || null, roles, mfa, policy, choices: decisions.choices, exception: row });
      counts[account.verdict] += 1;
      return {
        sys_id: raw(row.sys_id),
        ...account,
        decision,
        source: raw(row.source) || null,
        action_taken: asBool(row.action_taken),
        usage_count: asInt(row.usage_count),
        last_seen: raw(row.last_seen) || null,
      };
    });
    if (!users.size && userIds.length) notes.push('Exception rows reference users that this session cannot read; their verdicts are unknown.');
  }

  const filtered = blocked ? records.filter(record => record.verdict === 'blocked') : records;
  const page = filtered.slice(0, limit);
  counts.returned = page.length;

  if (!policy.readable) notes.push(`The Basic Auth restriction policy could not be read (${policy.error}); verdicts are unknown.`);
  if (policy.readable && policy.active === null) notes.push(`The ${BASIC_AUTH_PREFIX}restriction.active/enforce properties were not found; verdicts are unknown.`);
  if (policy.readable && policy.active !== null && policy.mode !== 'enforcing') {
    notes.push('The Basic Auth restriction is not in effect, so these verdicts show what enforcement would do, not what is blocked now.');
  }
  if (policy.readable && policy.mfa_for_integrations === null) notes.push(`${MFA_FOR_INTEGRATIONS} is not readable, so the MFA exemption is not counted.`);
  if (!decisions.readable) notes.push(`Decision labels could not be read (${decisions.error}); decisions are shown by raw value.`);
  if (exceptions.readable && counts.total > page.length && !blocked) notes.push(`Showing ${page.length} of ${counts.total} exception row(s); raise --limit (max ${MAX_LIMIT}).`);

  return {
    table: TABLE,
    policy: {
      readable: policy.readable,
      ...(policy.error ? { error: policy.error } : {}),
      active: policy.active ?? null,
      enforce: policy.enforce ?? null,
      mode: policy.mode,
      in_effect: policy.mode === 'enforcing',
      enforcement_date: policy.enforcement_date ?? null,
      allowed_roles: policy.allowed_roles,
      allowed_users: policy.allowed_users ?? [],
      allow_wsao: policy.allow_wsao ?? null,
      allow_snc_external: policy.allow_snc_external ?? null,
      mfa_for_integrations: policy.mfa_for_integrations ?? null,
      default_decision: defaultDecision,
      properties: policy.properties ?? [],
    },
    decisions: { readable: decisions.readable, ...(decisions.error ? { error: decisions.error } : {}), choices: decisions.choices },
    exception_table: { readable: exceptions.readable, ...(exceptions.error ? { error: exceptions.error } : {}), truncated: exceptions.truncated },
    counts,
    filters: { blocked: Boolean(blocked) },
    columns: ['user_name', 'ui_login', 'mfa_enrolled', 'admin', 'usage_count', 'last_seen', 'decision', 'verdict'],
    records: page,
    notes,
    coverage: 'Exception rows are what the platform recorded after Basic Auth calls before enforcement; accounts that never used Basic Auth have no row. Table and user ACLs can hide rows, so an empty read does not prove no account uses Basic Auth.',
  };
}

const pad = (value, width) => String(value ?? '').padEnd(width);
const yesNo = value => (value === null || value === undefined ? '?' : value ? 'yes' : 'no');

export function formatBasicAuthReport(data) {
  const policy = data.policy;
  const lines = [];
  if (!policy.readable) {
    lines.push(`Basic Auth restriction: policy not readable (${policy.error}).`);
  } else {
    const switchText = policy.active === null || policy.enforce === null
      ? 'unknown (restriction properties not found)'
      : `active=${policy.active}, enforce=${policy.enforce}${policy.in_effect ? ', in effect' : ', not in effect'}`;
    lines.push(`Basic Auth restriction: ${switchText}${policy.enforcement_date ? `; enforcement date ${policy.enforcement_date} UTC` : ''}`);
    lines.push(`Allowed roles: ${policy.allowed_roles === null ? 'not configured' : policy.allowed_roles.join(', ') || '(none)'}; allowed users: ${policy.allowed_users.join(', ') || '(none)'}; WSAO exempt: ${policy.allow_wsao === false ? 'no (property false)' : 'yes'}`);
    lines.push(`Default decision: ${policy.default_decision?.value ? `${policy.default_decision.value} (${policy.default_decision.label})` : 'unknown'}`);
  }
  lines.push('');
  if (!data.exception_table.readable) {
    lines.push(`Exception table not readable by this session (${data.exception_table.error}). Per-account verdicts are unknown.`);
  } else {
    lines.push(`Exception rows: ${data.counts.total} read${data.exception_table.truncated ? ' (scan capped)' : ''}: ${data.counts.blocked} blocked, ${data.counts.allowed} allowed, ${data.counts.unknown} unknown; showing ${data.counts.returned}`);
    if (data.records.length) {
      const width = Math.max(4, ...data.records.map(record => (record.user_name || record.user || '').length));
      lines.push(`${pad('USER', width)}  UI   MFA  ADMIN  ${pad('USES', 5)}  ${pad('LAST SEEN (UTC)', 19)}  ${pad('DECISION', 9)}  ${pad('VERDICT', 7)}  REASON`);
      for (const record of data.records) {
        lines.push(`${pad(record.user_name || record.user || '(unreadable)', width)}  ${pad(yesNo(record.ui_login), 3)}  ${pad(yesNo(record.mfa_enrolled), 3)}  ${pad(yesNo(record.admin), 5)}  ${pad(record.usage_count ?? '', 5)}  ${pad(record.last_seen || '', 19)}  ${pad(record.decision?.value || '(none)', 9)}  ${pad(record.verdict, 7)}  ${record.reason}`);
        if (record.roles?.length) lines.push(`${pad('', width)}  roles: ${record.roles.slice(0, 8).join(', ')}${record.roles.length > 8 ? `, +${record.roles.length - 8} more` : ''}`);
      }
    } else {
      lines.push(data.filters.blocked ? 'No exception row has a blocked verdict.' : 'No Basic Auth exception rows the session can read.');
    }
  }
  if (data.notes.length) lines.push('', ...data.notes.map(note => `note: ${note}`));
  return lines.join('\n');
}

export function basicAuthReportSummary(data) {
  const policy = data.policy;
  const switches = policy.readable ? `active=${policy.active}, enforce=${policy.enforce}` : 'policy not readable';
  return !data.exception_table.readable
    ? `Basic Auth restriction ${switches}; exception table not readable (${data.exception_table.error}), so per-account verdicts are unknown`
    : `Basic Auth restriction ${switches}; ${data.counts.total} exception row(s): ${data.counts.blocked} blocked, ${data.counts.allowed} allowed, ${data.counts.unknown} unknown`;
}
