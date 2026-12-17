import { errNotFound, errUsage, errUsageHint } from './errors.js';
import { assertSafeExactMatch } from './helpers.js';
import { isSysId, resolveRecord, unwrapSysId } from './resolve-record.js';
import { assertMutationScope } from './intended-context.js';

// An ACL's Requires role list is its sys_security_acl_role rows. A user passes the role check holding any one
// listed role, and passes it with none listed. add-role writes one row, remove-role deletes one, and
// acls create --role writes one per role.
const ACL_TABLE = 'sys_security_acl';
const TABLE = 'sys_security_acl_role';
const ADD = 'add-role';
const WRITE = 'INSERT_OR_UPDATE';
const DELETE = 'DELETE';
const raw = value => value && typeof value === 'object' ? String(value.value ?? '') : String(value ?? '');
const shown = value => value && typeof value === 'object' ? String(value.display_value ?? value.value ?? '') : String(value ?? '');
const malformed = (table, detail) => Object.assign(new Error(`Malformed ${table} response: ${detail}`), { code: 'malformed_response' });
const roleList = list => list.map(({ sys_id, name }) => ({ sys_id, name }));

// ACL names repeat across operations (incident read, incident write), so a name may need --operation.
async function resolveAcl(sdk, identifier, operation) {
  const query = isSysId(identifier) ? `sys_id=${identifier}` : `name=${identifier}${operation ? `^operation.name=${operation}` : ''}`;
  const rows = await sdk.listStrict(ACL_TABLE, new URLSearchParams({ sysparm_query: query,
    sysparm_fields: 'sys_id,name,operation,type,sys_scope', sysparm_limit: '2', sysparm_display_value: 'all' }));
  for (const row of rows) if (!row || typeof row !== 'object' || !unwrapSysId(row)) throw malformed(ACL_TABLE, 'a row has no sys_id');
  if (!rows.length) throw errNotFound('ACL', operation ? `${identifier} (${operation})` : identifier);
  if (rows.length > 1) throw errUsageHint(`More than one ACL matches ${identifier}${operation ? ` for ${operation}` : ''}. Nothing was written.`,
    operation ? 'Give the ACL sys_id instead.' : 'Give --operation (read, write, create, delete ...) or the ACL sys_id.');
  const [row] = rows;
  const found = { sys_id: unwrapSysId(row), name: shown(row.name), operation: shown(row.operation), type: shown(row.type), scope: raw(row.sys_scope) };
  if (isSysId(identifier) ? found.sys_id !== identifier : raw(row.name) !== identifier) throw malformed(ACL_TABLE, 'the reply is a different ACL');
  if (operation && found.operation !== operation) throw errUsage(`ACL ${identifier} is the ${found.operation} ACL ${found.name}, not ${operation}. Nothing was written.`);
  return found;
}

async function resolveRole(sdk, identifier) {
  const record = await resolveRecord(sdk, { table: 'sys_user_role', identifier, matchField: 'name', resource: 'Role', fields: ['name'], partial: false });
  const sysId = unwrapSysId(record);
  if (!sysId) throw malformed('sys_user_role', 'the role has no sys_id in the reply');
  return { sys_id: sysId, name: raw(record.name) };
}

// Every role row on the ACL, read before a write and again after it.
async function readLinks(sdk, acl) {
  const rows = await sdk.listStrict(TABLE, new URLSearchParams({ sysparm_query: `sys_security_acl=${acl.sys_id}`,
    sysparm_fields: 'sys_id,sys_security_acl,sys_user_role', sysparm_limit: '100', sysparm_display_value: 'all' }));
  for (const row of rows) {
    if (!row || typeof row !== 'object' || !unwrapSysId(row) || raw(row.sys_security_acl) !== acl.sys_id || !raw(row.sys_user_role)) throw malformed(TABLE, 'a row does not belong to this ACL');
  }
  return rows.map(row => ({ link: unwrapSysId(row), sys_id: raw(row.sys_user_role), name: shown(row.sys_user_role) }));
}

// The platform captures a Table API write on an application file in the session's update set, under the row's
// sys_update_name (<table>_<sys_id>): INSERT_OR_UPDATE for an insert or update, DELETE for a delete. The capture
// guard verified that set before the write; this reads the rows back from it.
async function readCapture(sdk, set, entries) {
  const update_set = set?.sys_id ? { sys_id: set.sys_id, name: set.name || set.sys_id } : null;
  if (!update_set) return { status: 'unchecked', update_set, missing: entries, error: 'no verified update set to read' };
  let rows;
  try {
    rows = await sdk.listStrict('sys_update_xml', new URLSearchParams({ sysparm_query: `update_set=${update_set.sys_id}^nameIN${entries.map(entry => entry.name)}`,
      sysparm_fields: 'name,action,update_set', sysparm_limit: String(entries.length * 2 + 1), sysparm_display_value: 'false' }));
  } catch (error) { return { status: 'unreadable', update_set, missing: entries, error: error.message || String(error) }; }
  const found = entry => rows.some(row => row && raw(row.name) === entry.name && raw(row.action) === entry.action && raw(row.update_set) === update_set.sys_id);
  const missing = entries.filter(entry => !found(entry));
  return { status: missing.length ? 'missing' : 'captured', update_set, captured: entries.filter(found), missing };
}
const captureEntry = (table, sysId, action) => ({ name: `${table}_${sysId}`, action });

export async function changeAclRole(sdk, { action, acl, role, operation, allowNoRoles = false, yes = false, context }) {
  const set = context?.update_set;
  // Every identifier is checked before the first request.
  for (const value of [acl, role]) {
    if (typeof value !== 'string' || !value.trim()) throw errUsage(`acls ${action} needs the ACL (name or sys_id) and the role (name or sys_id). Nothing was written.`);
  }
  if (acl.includes('*')) throw errUsageHint(`Wildcard ACL names such as ${acl} cannot be matched exactly. Nothing was written.`, 'Give the ACL sys_id; jsn acls list finds it.');
  for (const value of [acl, role]) assertSafeExactMatch(value);
  if (operation !== undefined) assertSafeExactMatch(operation);
  const adding = action === ADD;
  const target = await resolveAcl(sdk, acl, operation);
  // The role row lands in the session's scope, so it must be the ACL's own, as for acls update.
  assertMutationScope(context, target.scope, 'ACL');
  const wanted = await resolveRole(sdk, role);
  const before = await readLinks(sdk, target);
  const matching = before.filter(r => r.sys_id === wanted.sys_id);
  const what = `the ${target.operation} ACL ${target.name}`;
  const show = `jsn acls show ${target.sys_id} lists its roles.`;
  if (adding && matching.length) throw errUsageHint(`${what} already requires ${wanted.name}. Nothing was written.`, show);
  if (!adding && !matching.length) throw errUsageHint(`${what} does not require ${wanted.name}. Nothing was written.`, show);
  const remaining = before.filter(r => r.sys_id !== wanted.sys_id);
  if (!adding && !remaining.length && !allowNoRoles) {
    throw errUsageHint(`${wanted.name} is the last role on ${what}; with no role listed, its role check passes for every user. Nothing was written.`,
      'Add the replacement role first, or pass --allow-no-roles when the ACL\'s condition or script restricts it.');
  }
  const base = { action, acl: target, role: wanted, roles_before: roleList(before), ...(set?.name ? { update_set: { sys_id: set.sys_id, name: set.name } } : {}) };
  if (!yes) return { ...base, dry_run: true, rerun: ['acls', action, acl, role, ...(operation ? ['--operation', operation] : []), ...(allowNoRoles ? ['--allow-no-roles'] : []), '--yes'] };
  if (adding) await sdk.create(TABLE, { sys_security_acl: target.sys_id, sys_user_role: wanted.sys_id });
  else for (const row of matching) await sdk.delete(TABLE, row.link);
  // The read-back decides: a write that returned without error counts only if the rows say so.
  const after = await readLinks(sdk, target);
  const added = after.filter(r => r.sys_id === wanted.sys_id);
  const verified = adding ? added.length > 0 : !added.length;
  const entries = adding ? added.map(r => captureEntry(TABLE, r.link, WRITE)) : matching.map(r => captureEntry(TABLE, r.link, DELETE));
  const capture = verified ? await readCapture(sdk, set, entries) : { status: 'unchecked', missing: entries, error: 'the read-back does not show the change' };
  return { ...base, dry_run: false, roles_after: roleList(after), verified, capture };
}

const isFalse = value => ['false', '0'].includes(String(value).toLowerCase());

/**
 * acls create --role: every role is checked and found before the first write. The ACL is inserted inactive, given
 * its roles, cleared of any role the platform added by itself (with Explicit Roles on, a new ACL without roles gets
 * snc_internal), and made active only when its roles read back as exactly the ones asked for. A failure part way
 * leaves an inactive ACL, never an active one whose role check passes for everyone.
 */
export async function planAclRoles(sdk, roles) {
  for (const role of roles) {
    if (typeof role !== 'string' || !role.trim()) throw errUsage('--role needs a role name or sys_id. Nothing was written.');
  }
  const wanted = [];
  for (const role of roles) {
    const found = await resolveRole(sdk, role);
    if (wanted.some(other => other.sys_id === found.sys_id)) throw errUsage(`--role ${found.name} is given more than once. Nothing was written.`);
    wanted.push(found);
  }
  return wanted;
}

export async function finishAclCreate(sdk, { record, wanted, activate, set }) {
  const acl = { sys_id: unwrapSysId(record), name: raw(record.name), operation: raw(record.operation) };
  const entries = [captureEntry(ACL_TABLE, acl.sys_id, WRITE)];
  const out = { roles: roleList(wanted), roles_after: null, removed_automatic_roles: [], active: false };
  let activated = false;
  try {
    // A role the platform already gave the new ACL is kept when it was asked for; the read-back decides whether each row landed.
    const given = await readLinks(sdk, acl);
    for (const role of wanted) if (!given.some(link => link.sys_id === role.sys_id)) await sdk.create(TABLE, { sys_security_acl: acl.sys_id, sys_user_role: role.sys_id });
    let after = await readLinks(sdk, acl);
    const automatic = after.filter(link => !wanted.some(role => role.sys_id === link.sys_id));
    for (const link of automatic) {
      await sdk.delete(TABLE, link.link);
      entries.push(captureEntry(TABLE, link.link, DELETE));
    }
    if (automatic.length) after = await readLinks(sdk, acl);
    out.removed_automatic_roles = roleList(automatic);
    out.roles_after = roleList(after);
    entries.push(...after.map(link => captureEntry(TABLE, link.link, WRITE)));
    const exact = after.length === wanted.length && wanted.every(role => after.some(link => link.sys_id === role.sys_id));
    if (!exact) throw new Error(`its roles read back as ${names(after)}, not ${names(wanted)}`);
    if (activate) {
      activated = true;
      await sdk.update(ACL_TABLE, acl.sys_id, { active: 'true' });
    }
  } catch (error) { out.error = error.message || String(error); }
  // One read of the ACL, after any failure too: its state, and the operation's name (the insert reply holds only its sys_id).
  try {
    const [stored] = await sdk.listStrict(ACL_TABLE, new URLSearchParams({ sysparm_query: `sys_id=${acl.sys_id}`,
      sysparm_fields: 'sys_id,operation,active', sysparm_limit: '1', sysparm_display_value: 'all' }));
    if (!stored || unwrapSysId(stored) !== acl.sys_id) throw new Error('the ACL could not be read back');
    acl.operation = shown(stored.operation);
    out.active = raw(stored.active) === 'true';
    if (!out.error && out.active !== activate) out.error = `it reads back ${out.active ? 'active' : 'inactive'}`;
  } catch (error) {
    out.active = activated ? null : false;
    out.error ??= error.message || String(error);
  }
  out.verified = !out.error;
  out.capture = await readCapture(sdk, set, entries);
  return { acl, ...out };
}

export const createActivates = payload => !isFalse(payload.active ?? 'true');

const names = list => list.length ? list.map(r => r.name || r.sys_id).join(', ') : 'no role';
const describeAcl = acl => `the ${acl.operation} ACL ${acl.name}`;
const state = active => active === null ? 'in an unread active state' : active ? 'active' : 'inactive';
const captureLine = capture => capture.status === 'captured'
  ? `Captured in update set "${capture.update_set.name}": ${capture.captured.map(entry => `${entry.name} (${entry.action})`).join(', ')}.`
  : capture.status === 'missing'
    ? `Update set "${capture.update_set.name}" has no capture of ${capture.missing.map(entry => `${entry.name} (${entry.action})`).join(', ')}; check jsn updatesets current before moving the set.`
    : `Update set capture was not checked: ${capture.error}.`;

export function formatAclRole(data) {
  const [a, r] = [describeAcl(data.acl), data.role.name];
  const adding = data.action === ADD;
  if (!data.dry_run) {
    if (!data.verified) return `The write ran, but the read-back says ${a} ${adding ? 'still does not require' : 'still requires'} ${r}.`;
    return [`${adding ? `Added ${r} to` : `Removed ${r} from`} ${a}. It now requires ${names(data.roles_after)}.`, captureLine(data.capture)].join('\n');
  }
  const left = data.roles_before.filter(x => x.sys_id !== data.role.sys_id);
  return [adding ? `Would add ${r} to ${a}.` : `Would remove ${r} from ${a}.`,
    `It requires ${names(data.roles_before)} now; a user needs any one listed role.`,
    ...(!adding && !left.length ? ['With no role listed, its role check would pass for every user.'] : []),
    ...(data.update_set ? [`The change would be captured in update set "${data.update_set.name}".`] : []),
    '', `Run: ${data.rerun}`].join('\n');
}

export function aclRoleSummary(data) {
  const [a, r] = [describeAcl(data.acl), data.role.name];
  const adding = data.action === ADD;
  if (data.dry_run) return `Dry run: would ${adding ? `add ${r} to` : `remove ${r} from`} ${a}; nothing written`;
  if (!data.verified) return `${adding ? 'Adding' : 'Removing'} ${r} ${adding ? 'to' : 'from'} ${a} not confirmed on read-back`;
  const done = `${adding ? `Added ${r} to` : `Removed ${r} from`} ${a}`;
  return data.capture.status === 'captured' ? `${done}; captured in update set "${data.capture.update_set.name}"` : `${done}, but its update set capture is ${data.capture.status}`;
}

export function formatAclCreate(data) {
  const a = `${describeAcl(data.acl)} (${data.acl.sys_id})`;
  const removed = data.removed_automatic_roles.length ? [`Removed ${names(data.removed_automatic_roles)}, which the platform added to the new ACL before its roles were written.`] : [];
  const head = data.verified
    ? `Created ${a}, ${state(data.active)}, requiring ${names(data.roles_after)}; a user needs any one listed role.`
    : `Created ${a}, but it was left ${state(data.active)}: ${data.error}. Fix it with jsn acls add-role or remove-role, then jsn acls update ${data.acl.sys_id} -f active=true; or delete it with jsn acls delete ${data.acl.sys_id}.`;
  return [head, ...removed, captureLine(data.capture)].join('\n');
}

export function aclCreateSummary(data) {
  const a = describeAcl(data.acl);
  if (!data.verified) return `Created ${a} (${data.acl.sys_id}) but left it ${state(data.active)}: ${data.error}`;
  const done = `Created ${a} requiring ${names(data.roles_after)}`;
  return data.capture.status === 'captured' ? `${done}; captured in update set "${data.capture.update_set.name}"` : `${done}, but its update set capture is ${data.capture.status}`;
}
