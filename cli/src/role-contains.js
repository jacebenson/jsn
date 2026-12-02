import { errUsage, errUsageHint } from './errors.js';
import { assertSafeExactMatch, quoteShellArg } from './helpers.js';
import { resolveRecord, unwrapSysId } from './resolve-record.js';
import { countRoleHolders } from './role-holders.js';

// add-contained writes one sys_user_role_contains row (role contains contained) and remove-contained
// deletes it, so every holder of the role gains or loses the contained role through it.
const TABLE = 'sys_user_role_contains';
const ADD = 'add-contained';
const raw = value => value && typeof value === 'object' ? String(value.value ?? '') : String(value ?? '');
const malformed = detail => Object.assign(new Error(`Malformed ${TABLE} response: ${detail}`), { code: 'malformed_response' });

async function resolveRole(sdk, identifier) {
  const record = await resolveRecord(sdk, { table: 'sys_user_role', identifier, matchField: 'name', resource: 'Role', fields: ['name', 'elevated_privilege'], partial: false });
  const sysId = unwrapSysId(record);
  if (!sysId) throw malformed('the role has no sys_id in the reply');
  return { sys_id: sysId, name: raw(record.name), elevated: raw(record.elevated_privilege) === 'true' };
}

// The rows joining these two roles, read before the write and again after it.
async function readLinks(sdk, role, contained) {
  const rows = await sdk.listStrict(TABLE, new URLSearchParams({ sysparm_query: `role=${role.sys_id}^contains=${contained.sys_id}`,
    sysparm_fields: 'sys_id,role,contains', sysparm_limit: '10', sysparm_display_value: 'false' }));
  for (const row of rows) {
    if (!row || typeof row !== 'object' || !unwrapSysId(row) || raw(row.role) !== role.sys_id || raw(row.contains) !== contained.sys_id) throw malformed('a row does not join these two roles');
  }
  return rows;
}

export async function changeContainedRole(sdk, { action, role, contained, yes = false }) {
  // Both identifiers are checked before the first request.
  for (const value of [role, contained]) {
    if (typeof value !== 'string' || !value.trim()) throw errUsage(`roles ${action} needs the role and the role it contains, each a name or sys_id. Nothing was written.`);
    assertSafeExactMatch(value);
  }
  const adding = action === ADD;
  const parent = await resolveRole(sdk, role);
  const child = await resolveRole(sdk, contained);
  if (parent.sys_id === child.sys_id) throw errUsage(`A role cannot contain itself. Nothing was written.`);
  const links = await readLinks(sdk, parent, child);
  const show = `jsn roles show ${quoteShellArg(parent.name || parent.sys_id)} lists the roles it contains.`;
  if (adding && links.length) throw errUsageHint(`${parent.name} already contains ${child.name}. Nothing was written.`, show);
  if (!adding && !links.length) throw errUsageHint(`${parent.name} does not directly contain ${child.name}. Nothing was written.`, show);
  const base = { action, role: parent, contained: child };
  if (!yes) return { ...base, dry_run: true, holders: await countRoleHolders(sdk, parent.sys_id), rerun: ['roles', action, role, contained, '--yes'] };
  if (adding) await sdk.create(TABLE, { role: parent.sys_id, contains: child.sys_id });
  else for (const link of links) await sdk.delete(TABLE, unwrapSysId(link));
  // The read-back decides: a write that returned without error counts only if the rows say so.
  const after = await readLinks(sdk, parent, child);
  return { ...base, dry_run: false, verified: adding ? after.length > 0 : after.length === 0 };
}

const label = role => role.name || role.sys_id;
const reach = holders => holders.distinct_users === null ? `an unknown number of users (${holders.error})` : `${holders.distinct_users} user(s)`;

export function formatContainedRole(data) {
  const [p, c] = [label(data.role), label(data.contained)];
  const adding = data.action === ADD;
  if (!data.dry_run) {
    if (data.verified) return adding ? `${p} now contains ${c}.` : `${p} no longer contains ${c}.`;
    return `The write ran, but the read-back says ${p} ${adding ? 'still does not contain' : 'still contains'} ${c}.`;
  }
  return [adding ? `Would make ${p} contain ${c}${data.contained.elevated ? ', an elevated role' : ''}.` : `Would stop ${p} containing ${c}.`,
    adding ? `${reach(data.holders)} hold ${p} and would get ${c} through it.`
      : `${reach(data.holders)} hold ${p} and would lose ${c} unless they hold it another way.`,
    '', `Run: ${data.rerun}`].join('\n');
}

export function containedRoleSummary(data) {
  const [p, c] = [label(data.role), label(data.contained)];
  const adding = data.action === ADD;
  if (data.dry_run) return `Dry run: would ${adding ? `make ${p} contain` : `stop ${p} containing`} ${c}, affecting ${reach(data.holders)}; nothing written`;
  if (!data.verified) return `${adding ? 'Adding' : 'Removing'} ${c} ${adding ? 'to' : 'from'} ${p} not confirmed on read-back`;
  return adding ? `${p} now contains ${c}` : `${p} no longer contains ${c}`;
}
