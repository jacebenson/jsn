// jsn userprefs: ServiceNow user preferences (sys_user_preference), not jsn's own `jsn preferences`. A user's row holds their
// value; a row with an empty user is the default every user without a row of their own gets (the platform reads it whatever
// its System flag says; the form marks defaults System=true). Defaults are captured in the current update set, users' rows
// are not. A signed-in user keeps the values their session loaded until they sign in again.
import { AppError, CodeAPI, CodeAmbiguous, errUsage, errUsageHint } from './errors.js';
import { resolveRecord, unwrapSysId } from './resolve-record.js';

const TABLE = 'sys_user_preference';
const FIELDS = 'sys_id,name,value,type,system,description,user,user.user_name';
const SYS_ID = /^[0-9a-f]{32}$/;
const MAX = 1000, CHUNK = 100;
export const TYPES = ['string', 'boolean', 'integer', 'reference'];
const NOTHING = 'Nothing was changed.';
export const SESSION = 'A user who is signed in keeps the value their session loaded until they sign in again.';
// Selections the platform and jsn manage (update set and application scope), and keys the docs mark do-not-modify.
const PROTECTED = [/^sys_update_set$/, /^updateSetForScope/, /^apps\.current_app$/, /^recent\.impersonations$/, /^glide\.ui\.navpage_state$/];
export const isProtected = name => PROTECTED.some(re => re.test(name));
const raw = value => String((value && typeof value === 'object' ? value.value : value) ?? '');
const malformed = detail => new AppError(CodeAPI, `Malformed ${TABLE} response: ${detail}. ${NOTHING}`);
const read = (sdk, query, limit) => sdk.listStrict(TABLE, new URLSearchParams({ sysparm_query: query, sysparm_fields: FIELDS, sysparm_limit: String(limit), sysparm_display_value: 'all' }));

function pref(row, { user, name } = {}) {
  if (!row || typeof row !== 'object' || !SYS_ID.test(raw(row.sys_id)) || !raw(row.name)) throw malformed('a row has no sys_id or name');
  const out = { sys_id: raw(row.sys_id), name: raw(row.name), value: raw(row.value), type: raw(row.type) || 'string', system: raw(row.system) === 'true',
    user: raw(row.user) || null, user_name: raw(row['user.user_name']) || null };
  if (user !== undefined && out.user !== user) throw malformed(`${out.sys_id} belongs to ${out.user || 'no user'}, not ${user || 'no user'}`);
  if (name !== undefined && out.name !== name && out.name.toLowerCase() === name.toLowerCase()) throw errUsage(`The instance matched ${name} to ${out.name}; give the name as stored. ${NOTHING}`);
  if (name !== undefined && out.name !== name) throw malformed(`asked for ${name}, got ${out.name}`);
  return out;
}

export function prefName(value, flag = '<name>') {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > 100 || /[\^,=\p{Cc}]/u.test(text)) throw errUsage(`${flag} must be a preference name of 1 to 100 characters without ^, =, commas or line breaks. ${NOTHING}`);
  return text;
}

const refuseProtected = name => {
  if (!isProtected(name)) return;
  const hint = /update_?set/i.test(name) ? 'jsn updatesets set changes the profile user\'s own update set.' : name === 'apps.current_app' ? 'jsn scopes set changes the profile user\'s own application scope.' : 'The platform sets it.';
  throw errUsageHint(`${name} is managed by the platform, so jsn does not write it. ${NOTHING}`, hint);
};

function checkValue(value, type) {
  if (typeof value !== 'string') throw errUsage(`<value> is required; give "" for an empty value. ${NOTHING}`);
  if (value.length > 65000) throw errUsage(`<value> is longer than the 65,000 characters the value field holds. ${NOTHING}`);
  if (type === 'boolean' && !['true', 'false'].includes(value)) throw errUsage(`A boolean preference takes true or false, not ${value}. ${NOTHING}`);
  if (type === 'integer' && !/^-?\d+$/.test(value)) throw errUsage(`An integer preference takes a whole number, not ${value}. ${NOTHING}`);
  if (type === 'reference' && value !== '' && !SYS_ID.test(value)) throw errUsage(`A reference preference takes a sys_id. ${NOTHING}`);
}

function checkType(type) {
  if (type === undefined) return undefined;
  if (!TYPES.includes(type)) throw errUsage(`--type must be one of ${TYPES.join(', ')}. ${NOTHING}`);
  return type;
}

function checkLimit(limit, max = MAX) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > max) throw errUsage(`--limit must be a whole number from 1 to ${max}.`);
  return limit;
}

export async function findUser(sdk, identifier, flag = '--user') {
  if (typeof identifier !== 'string' || !identifier.trim()) throw errUsage(`${flag} needs a user name or sys_id. ${NOTHING}`);
  if (/[\^,=<>~!*\p{Cc}]/u.test(identifier)) throw errUsage(`${flag} must be a user name or sys_id without query characters. ${NOTHING}`);
  const record = await resolveRecord(sdk, { table: 'sys_user', identifier: identifier.trim(), matchField: 'user_name', fieldOption: null, resource: 'User', fields: ['user_name', 'name'], partial: false });
  const sysId = unwrapSysId(record);
  if (!SYS_ID.test(sysId)) throw malformed('the user lookup returned no sys_id');
  return { sys_id: sysId, user_name: raw(record.user_name) || sysId };
}

const one = (rows, what, name) => {
  if (rows.length > 1) throw new AppError(CodeAmbiguous, `${name} has ${rows.length} rows ${what}; the platform reads only one. ${NOTHING}`, `See them all: jsn userprefs show ${name}`);
  return rows[0] ?? null;
};
const userRows = async (sdk, name, user) => (await read(sdk, `name=${name}^user=${user.sys_id}`, 2)).map(r => pref(r, { user: user.sys_id, name }));
const defaultRows = async (sdk, name) => (await read(sdk, `name=${name}^userISEMPTY`, 11)).map(r => pref(r, { user: null, name }));

async function defaultsFor(sdk, names) {
  const out = new Map();
  for (let i = 0; i < names.length; i += CHUNK) {
    const part = names.slice(i, i + CHUNK).filter(n => !/[\^,]/.test(n));
    if (!part.length) continue;
    for (const row of await read(sdk, `userISEMPTY^nameIN${part.join(',')}`, part.length * 2 + 1)) { const p = pref(row, { user: null }); if (!out.has(p.name)) out.set(p.name, p); }
  }
  return out;
}

const scan = async (sdk, user, prefix) => {
  const rows = await read(sdk, `user=${user.sys_id}${prefix ? `^nameSTARTSWITH${prefix}` : ''}^ORDERBYname`, MAX + 1);
  if (rows.length > MAX) throw errUsageHint(`${user.user_name} has more than ${MAX} preferences${prefix ? ` starting ${prefix}` : ''}. ${NOTHING}`, 'Narrow it with --name <prefix>.');
  return rows.map(r => pref(r, { user: user.sys_id }));
};

export async function listPrefs(sdk, { user: who, name, limit = 100 } = {}) {
  checkLimit(limit);
  const prefix = name === undefined ? undefined : prefName(name, '--name');
  const user = await findUser(sdk, who, '<user>');
  const rows = (await read(sdk, `user=${user.sys_id}${prefix ? `^nameSTARTSWITH${prefix}` : ''}^ORDERBYname`, limit + 1)).map(r => pref(r, { user: user.sys_id }));
  const shown = rows.slice(0, limit), defaults = await defaultsFor(sdk, [...new Set(shown.map(p => p.name))]);
  return { user, name_prefix: prefix ?? null, count: shown.length, preferences: shown.map(p => ({ ...p, default: defaults.get(p.name)?.value ?? null })), pagination: { limit, has_more: rows.length > limit } };
}

export async function showPref(sdk, { name: input, limit = 20 } = {}) {
  checkLimit(limit);
  const name = prefName(input);
  const defaults = await defaultRows(sdk, name);
  const rows = (await read(sdk, `name=${name}^userISNOTEMPTY^ORDERBYuser.user_name`, limit + 1)).map(r => pref(r, { name }));
  if (rows.some(p => !p.user)) throw malformed('a user row has no user');
  return { name, defaults, users: rows.slice(0, limit), pagination: { limit, has_more: rows.length > limit }, ...(defaults.length > 1 ? { warning: `${defaults.length} defaults; the platform reads only one and the docs say to keep one` } : {}) };
}

export async function getPref(sdk, { name: input, user: who } = {}) {
  const name = prefName(input);
  const user = await findUser(sdk, who);
  const own = one(await userRows(sdk, name, user), `for ${user.user_name}`, name), base = one(await defaultRows(sdk, name), 'with no user', name);
  const source = own ? 'user' : base ? 'default' : 'none';
  return { name, user, source, value: (own ?? base)?.value ?? null, type: (own ?? base)?.type ?? null, own, default: base };
}

// set and set-default: one insert or one update, then a read-back by sys_id.
export async function setPref(sdk, { name: input, value, user: who, type: typeInput, yes = false } = {}) {
  const name = prefName(input), type = checkType(typeInput);
  refuseProtected(name);
  const user = who === undefined ? null : await findUser(sdk, who);
  const base = one(await defaultRows(sdk, name), 'with no user', name);
  const before = user ? one(await userRows(sdk, name, user), `for ${user.user_name}`, name) : base;
  const finalType = type ?? before?.type ?? base?.type ?? 'string';
  checkValue(value, finalType);
  const action = !before ? 'create' : before.value === value && before.type === finalType ? 'none' : 'update';
  const write = action === 'create' ? { name, value, type: finalType, system: user ? 'false' : 'true', ...(user ? { user: user.sys_id } : {}) } : action === 'update' ? { value, ...(type ? { type } : {}) } : null;
  const overrides = user ? null : await sdk.aggregateCount(TABLE, `name=${name}^userISNOTEMPTY`, { strict: true });
  const plan = { name, user, target: user ? 'user' : 'default', action, before, default: user ? base : null, after: { value, type: finalType }, ...(user ? {} : { users_with_own_row: overrides }) };
  if (!yes || action === 'none') return { ...plan, dry_run: !yes, writes_performed: false, ...(action === 'none' ? { verified: true } : { write }) };
  const reply = action === 'create' ? await sdk.create(TABLE, write) : await sdk.update(TABLE, before.sys_id, write, { method: 'PATCH' });
  const sysId = action === 'create' ? raw(reply?.sys_id) : before.sys_id;
  if (!SYS_ID.test(sysId)) throw new AppError(CodeAPI, `The insert returned no sys_id, so whether ${name} was written is unknown.`, `Look for it: jsn userprefs ${user ? `get ${name} --user ${user.user_name}` : `show ${name}`}`);
  const [row] = await read(sdk, `sys_id=${sysId}`, 1);
  const now = row ? pref(row, { user: user?.sys_id ?? null, name }) : null;
  const verified = !!now && now.value === value && now.type === finalType;
  return { ...plan, dry_run: false, writes_performed: true, row: now, verified };
}

export async function unsetPref(sdk, { name: input, user: who, yes = false } = {}) {
  const name = prefName(input);
  refuseProtected(name);
  const user = await findUser(sdk, who);
  const before = one(await userRows(sdk, name, user), `for ${user.user_name}`, name), base = one(await defaultRows(sdk, name), 'with no user', name);
  const plan = { name, user, action: before ? 'delete' : 'none', before, default: base };
  if (!yes || !before) return { ...plan, dry_run: !yes, writes_performed: false, ...(before ? {} : { verified: true }) };
  await sdk.delete(TABLE, before.sys_id);
  const left = await read(sdk, `sys_id=${before.sys_id}`, 1);
  return { ...plan, dry_run: false, writes_performed: true, verified: left.length === 0 };
}

const writeEach = async (items, run) => {
  const failed = [];
  for (const item of items) { try { await run(item); } catch (error) { failed.push({ name: item.name, error: error.message || String(error) }); } }
  return failed;
};

export async function copyPrefs(sdk, { from: fromInput, to: toInput, name, yes = false } = {}) {
  const prefix = name === undefined ? undefined : prefName(name, '--name');
  const from = await findUser(sdk, fromInput, '--from'), to = await findUser(sdk, toInput, '--to');
  if (from.sys_id === to.sys_id) throw errUsage(`--from and --to are the same user, ${from.user_name}. ${NOTHING}`);
  const source = await scan(sdk, from, prefix), target = new Map((await scan(sdk, to, prefix)).map(p => [p.name, p]));
  const plan = [], skipped = [];
  for (const p of source) {
    const t = target.get(p.name);
    if (isProtected(p.name)) skipped.push({ name: p.name, reason: 'managed by the platform' });
    else if (t && t.value === p.value && t.type === p.type) skipped.push({ name: p.name, reason: 'already the same' });
    else plan.push({ name: p.name, value: p.value, type: p.type, action: t ? 'update' : 'create', ...(t ? { sys_id: t.sys_id, before: t.value } : {}) });
  }
  const base = { from, to, name_prefix: prefix ?? null, copy: plan, skipped };
  if (!yes || !plan.length) return { ...base, dry_run: !yes, writes_performed: false, ...(plan.length ? {} : { verified: true }) };
  const failed = await writeEach(plan, p => p.action === 'create' ? sdk.create(TABLE, { name: p.name, value: p.value, type: p.type, system: 'false', user: to.sys_id })
    : sdk.update(TABLE, p.sys_id, { value: p.value, type: p.type }, { method: 'PATCH' }));
  const now = new Map((await scan(sdk, to, prefix)).map(p => [p.name, p]));
  const unconfirmed = plan.filter(p => !failed.some(f => f.name === p.name) && (now.get(p.name)?.value !== p.value || now.get(p.name)?.type !== p.type)).map(p => p.name);
  return { ...base, dry_run: false, writes_performed: true, failed, unconfirmed, verified: !failed.length && !unconfirmed.length };
}

export async function resetPrefs(sdk, { user: who, name, yes = false, expectCount } = {}) {
  if (yes && (!Number.isSafeInteger(expectCount) || expectCount < 0)) throw errUsage(`reset --yes needs --expect-count <n>, the number of rows its preview listed. ${NOTHING}`);
  const prefix = name === undefined ? undefined : prefName(name, '--name');
  const user = await findUser(sdk, who, '<user>');
  const rows = await scan(sdk, user, prefix);
  const remove = rows.filter(p => !isProtected(p.name)), kept = rows.filter(p => isProtected(p.name)).map(p => p.name);
  const base = { user, name_prefix: prefix ?? null, remove: remove.map(({ sys_id, name: n, value }) => ({ sys_id, name: n, value })), kept };
  if (!yes) return { ...base, dry_run: true, writes_performed: false };
  if (remove.length !== expectCount) throw errUsage(`Count mismatch: --expect-count ${expectCount}, but ${remove.length} row(s) match now. ${NOTHING}`);
  if (!remove.length) return { ...base, dry_run: false, writes_performed: false, failed: [], remaining: [], verified: true };
  const failed = await writeEach(remove, p => sdk.delete(TABLE, p.sys_id));
  const ids = remove.map(p => p.sys_id), left = [];
  for (let i = 0; i < ids.length; i += CHUNK) left.push(...(await read(sdk, `sys_idIN${ids.slice(i, i + CHUNK).join(',')}`, CHUNK + 1)).map(r => pref(r, { user: user.sys_id }).sys_id));
  return { ...base, dry_run: false, writes_performed: true, failed, remaining: left, verified: !failed.length && !left.length };
}

const val = v => v === null || v === undefined ? '(none)' : v === '' ? '""' : v.length > 80 ? `${v.slice(0, 77)}...` : v;
const section = (title, lines) => lines.length ? [title, ...lines.map(l => `  ${l}`)] : [];

export function formatList(data) {
  if (!data.preferences.length) return `${data.user.user_name} has no preferences of their own${data.name_prefix ? ` starting ${data.name_prefix}` : ''}; every key uses its default.`;
  const width = Math.min(60, Math.max(...data.preferences.map(p => p.name.length)));
  return [...data.preferences.map(p => `${p.name.padEnd(width)}  ${val(p.value)}${p.default === null ? '' : p.default === p.value ? '  (same as the default)' : `  (default ${val(p.default)})`}`),
    ...(data.pagination.has_more ? [`More rows exist; raise --limit (now ${data.pagination.limit}) or narrow with --name.`] : [])].join('\n');
}

export function formatShow(data) {
  const lines = [data.defaults.length ? `Default: ${data.defaults.map(d => `${val(d.value)} (${d.type}${d.system ? '' : ', System=false'}) [${d.sys_id}]`).join('; ')}` : 'Default: none (no row with an empty user)'];
  if (data.warning) lines.push(`Warning: ${data.warning}.`);
  lines.push(...section(data.users.length ? 'Users with their own value:' : 'No user has their own value.', data.users.map(p => `${p.user_name || p.user}  ${val(p.value)}`)));
  if (data.pagination.has_more) lines.push(`More users have their own value; raise --limit (now ${data.pagination.limit}).`);
  return lines.join('\n');
}

export function formatGet(data) {
  const from = data.source === 'user' ? `${data.user.user_name}'s own row` : data.source === 'default' ? `the default; ${data.user.user_name} has no row of their own` : 'nowhere: no user row and no default, so the feature uses its built-in behaviour';
  return [`${data.name} = ${val(data.value)} for ${data.user.user_name}, from ${from}.`, ...(data.own && data.default ? [`The default is ${val(data.default.value)}.`] : [])].join('\n');
}

export function formatSet(data) {
  const who = data.user ? data.user.user_name : 'the default';
  const lines = [];
  if (data.action === 'none') lines.push(`${data.name} is already ${val(data.after.value)} for ${who}. ${NOTHING}`);
  else if (data.dry_run) lines.push(`Preview: would ${data.action === 'create' ? 'create' : 'change'} ${data.name} for ${who}: ${data.before ? `${val(data.before.value)} -> ` : ''}${val(data.after.value)} (${data.after.type}). ${NOTHING}`);
  else lines.push(data.verified ? `${data.name} is now ${val(data.row.value)} for ${who} [${data.row.sys_id}].` : `${data.action === 'create' ? 'Created' : 'Changed'} ${data.name} for ${who}, but it did not read back as ${val(data.after.value)} (${data.after.type}).`);
  if (data.target === 'default' && data.action !== 'none') lines.push(`The default applies to every user without a row of their own; ${data.users_with_own_row} user(s) have one and keep it. A default is captured in ${data.update_set ? `update set ${data.update_set.name}` : 'the current update set'}.`);
  if (data.user && data.default && data.action !== 'none') lines.push(`The default stays ${val(data.default.value)}.`);
  if (data.action !== 'none') lines.push(SESSION);
  if (data.rerun) lines.push(`Rerun with --yes to write it: ${data.rerun}`);
  return lines.join('\n');
}

export function formatUnset(data) {
  const after = data.default ? `the default, ${val(data.default.value)}` : 'no value: there is no default';
  if (!data.before) return `${data.user.user_name} has no row of their own for ${data.name}; they already get ${after}. ${NOTHING}`;
  if (data.dry_run) return [`Preview: would delete ${data.user.user_name}'s ${data.name} (${val(data.before.value)}) [${data.before.sys_id}]; they would then get ${after}. ${NOTHING}`, SESSION, ...(data.rerun ? [`Rerun with --yes to delete it: ${data.rerun}`] : [])].join('\n');
  return data.verified ? [`Deleted ${data.user.user_name}'s ${data.name}; they now get ${after}.`, SESSION].join('\n') : `Deleted ${data.user.user_name}'s ${data.name} [${data.before.sys_id}], but it is still there on the read-back.`;
}

export function formatCopy(data) {
  const rows = data.copy.map(p => `${p.name}  ${p.action === 'update' ? `${val(p.before)} -> ` : ''}${val(p.value)}`);
  const head = !data.copy.length ? `Nothing to copy from ${data.from.user_name} to ${data.to.user_name}.` : data.dry_run ? `Preview: would copy ${data.copy.length} preference(s) from ${data.from.user_name} to ${data.to.user_name}. ${NOTHING}`
    : data.verified ? `Copied ${data.copy.length} preference(s) from ${data.from.user_name} to ${data.to.user_name}.` : `Copied from ${data.from.user_name} to ${data.to.user_name}, but not every row is there on the read-back.`;
  return [head, ...section(data.dry_run ? 'Would write:' : 'Wrote:', data.dry_run || data.verified ? rows : []), ...section('Failed:', (data.failed || []).map(f => `${f.name}  ${f.error}`)),
    ...section('Not confirmed on the read-back:', data.unconfirmed || []), ...section('Skipped:', [...new Set(data.skipped.map(s => s.reason))].map(r => `${r}: ${data.skipped.filter(s => s.reason === r).map(s => s.name).join(', ')}`)),
    ...(data.copy.length ? [SESSION] : []), ...(data.rerun ? [`Rerun with --yes to copy: ${data.rerun}`] : [])].join('\n');
}

export function formatReset(data) {
  const rows = data.remove.map(p => `${p.name}  ${val(p.value)}`);
  const head = !data.remove.length ? `${data.user.user_name} has no preferences to reset${data.name_prefix ? ` starting ${data.name_prefix}` : ''}. ${NOTHING}` : data.dry_run ? `Preview: would delete ${data.remove.length} of ${data.user.user_name}'s preferences, so each falls back to its default. ${NOTHING}`
    : data.verified ? `Deleted ${data.remove.length} of ${data.user.user_name}'s preferences; each now uses its default.` : `Reset ${data.user.user_name}, but some rows are still there.`;
  return [head, ...section(data.dry_run ? 'Would delete:' : 'Deleted:', data.dry_run || data.verified ? rows : []), ...section('Failed:', (data.failed || []).map(f => `${f.name}  ${f.error}`)),
    ...section('Still present after the delete:', data.remaining || []), ...(data.kept.length ? [`Kept, managed by the platform: ${data.kept.join(', ')}`] : []),
    ...(data.remove.length ? [SESSION] : []), ...(data.rerun ? [`Rerun with --yes to delete them: ${data.rerun}`] : [])].join('\n');
}
