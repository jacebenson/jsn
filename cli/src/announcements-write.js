// jsn announcements portal|banner create, update and expire. Table API writes to the announcement and its mappings,
// previewed unless --yes. Every flag is checked, and every name resolved, before the first write; the platform's own
// before rules (From before To, End after Start, a role or group for specified users) would
// otherwise abort the insert, so jsn refuses those first. Each write is read back and compared.
import { AppError, CodeAPI, CodeAmbiguous, errUsage, errUsageHint } from './errors.js';
import { KIND, SYS_ID, raw, read, shown, showAnnouncement, stamp, utcMs } from './announcements.js';

const NOTHING = 'Nothing was changed.';
const refuse = message => errUsage(`${message} ${NOTHING}`);
const refuseHint = (message, hint) => errUsageHint(`${message} ${NOTHING}`, hint);
const STEP = { m: 6e4, h: 36e5, d: 864e5 };

// now, +<n>m|h|d, YYYY-MM-DD HH:MM[:SS] in UTC, or ISO 8601 with Z or an offset. Seconds are kept, milliseconds dropped.
export function parseWhen(value, flag, now) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text === 'now') return stamp(now);
  const rel = /^\+(\d{1,4})([mhd])$/.exec(text);
  if (rel) return stamp(now + Number(rel[1]) * STEP[rel[2]]);
  let ms = null;
  const plain = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (plain) {
    ms = Date.UTC(+plain[1], plain[2] - 1, +plain[3], +plain[4], +plain[5], +(plain[6] || 0));
    if (stamp(ms) !== `${plain[1]}-${plain[2]}-${plain[3]} ${plain[4]}:${plain[5]}:${plain[6] || '00'}`) ms = null;
  } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2})$/.test(text)) ms = Date.parse(text);
  if (ms === null || Number.isNaN(ms)) throw refuse(`${flag} must be now, +<n>m, +<n>h, +<n>d, "YYYY-MM-DD HH:MM" in UTC, or ISO 8601 with Z or an offset (2026-12-24T09:00+11:00); got ${JSON.stringify(value)}.`);
  return stamp(Math.floor(ms / 1000) * 1000);
}

function text(value, flag, max, { lines = false } = {}) {
  if (value === undefined) return undefined;
  const out = typeof value === 'string' ? value.trim() : '';
  if (!out) throw refuse(`${flag} must not be empty.`);
  if (/(?![\t\r\n])\p{Cc}/u.test(out) || (!lines && /[\r\n]/.test(out))) throw refuse(`${flag} must not hold control characters${lines ? '' : ' or line breaks'}.`);
  if (out.length > max) throw refuse(`${flag} is ${out.length} characters; the field holds ${max}.`);
  return out;
}

function list(value, flag) {
  if (value === undefined) return undefined;
  const items = String(value).split(',').map(item => item.trim());
  if (!items.length || items.some(item => !item || /[\^\p{Cc}]/u.test(item))) throw refuse(`${flag} must be a comma-separated list of names or sys_ids without ^ or empty items.`);
  return [...new Set(items)];
}

function url(value, flag, max) {
  const out = text(value, flag, max);
  if (out === undefined || out === 'none') return out;
  if (/\s/.test(out) || !/^(https?:\/\/|\/)/i.test(out)) throw refuse(`${flag} must be an http(s) URL or a path starting with /, or none.`);
  return out;
}

const pick = (value, flag, allowed) => {
  if (value === undefined) return undefined;
  if (!allowed.includes(value)) throw refuse(`${flag} must be ${allowed.join(', ').replace(/, ([^,]*)$/, ' or $1')}.`);
  return value;
};
const bool = (value, flag) => value === undefined ? undefined : typeof value === 'boolean' ? value : (() => { throw refuse(`${flag} must be true or false.`); })();

// Checks every flag before any request. `input` holds what the command was given; undefined means not given.
export function checkInput(kind, verb, input, now) {
  const portal = kind === 'portal';
  const v = {
    title: text(input.title, '--title', portal ? 255 : 100), summary: text(input.summary, '--summary', portal ? 8000 : 200, { lines: portal }),
    start: input.start === undefined ? undefined : parseWhen(input.start, '--start', now),
    end: input.end === undefined ? undefined : input.end === 'none' ? '' : parseWhen(input.end, '--end', now),
    audience: pick(input.audience, '--audience', portal ? ['everyone', 'signed-in', 'signed-out'] : ['everyone', 'signed-in']),
    roles: list(input.roles, '--roles'), dismiss: pick(input.dismiss, '--dismiss', portal ? ['permanent', 'session', 'never'] : ['session', 'never']),
    linkUrl: url(input.linkUrl, '--link-url', portal ? 2000 : 1024), linkText: text(input.linkText, '--link-text', portal ? 255 : 50), linkTarget: pick(input.linkTarget, '--link-target', ['same', 'new']),
  };
  if (portal) Object.assign(v, { name: text(input.name, '--name', 255), details: text(input.details, '--details', 8000, { lines: true }), style: list(input.style, '--style'),
    showIn: list(input.showIn, '--show-in'), portals: list(input.portals, '--portals'), linkPage: list(input.linkPage, '--link-page'), first: bool(input.first, '--first'), active: bool(input.active, '--active') });
  else Object.assign(v, { color: pick(input.color, '--color', ['info', 'critical', 'high', 'warning', 'moderate', 'positive', 'low']), groups: list(input.groups, '--groups'), apps: list(input.apps, '--apps') });
  if (v.style?.length > 1 || v.linkPage?.length > 1) throw refuse(`${v.style?.length > 1 ? '--style' : '--link-page'} takes one name or sys_id.`);
  if (v.portals?.includes('all') && v.portals.length > 1) throw refuse('--portals all cannot be combined with portal names.');
  if (v.apps?.length === 0) throw refuse('--apps needs at least one UX app.');
  if (v.audience && (v.roles || v.groups)) throw refuse(`--audience ${v.audience} cannot be combined with --roles or --groups, which show it only to those roles${portal ? '' : ' and groups'}.`);
  if (v.linkUrl !== undefined && v.linkPage) throw refuse('Give --link-url or --link-page, not both.');
  if (v.linkUrl === 'none' && (v.linkText || v.linkTarget)) throw refuse('--link-url none removes the link, so --link-text and --link-target do not apply.');
  if (v.linkPage && v.linkTarget) throw refuse('--link-target applies to --link-url; a portal page opens in the same tab.');
  if (v.start && v.end && utcMs(v.end) <= utcMs(v.start) && (!portal || utcMs(v.end) < utcMs(v.start))) throw refuse(`--end ${v.end} UTC must be after --start ${v.start} UTC.`);
  if (verb === 'create') {
    if (v.title === undefined) throw refuse('--title is required.');
    if (!portal && !v.apps) throw refuseHint('--apps is required: a banner shows only in the UX apps it is mapped to.', 'List them: jsn records list --table sys_ux_banner_announcement_config --query active=true --columns name');
    if (v.linkUrl === 'none') throw refuse('--link-url none applies to update only.');
    if (v.portals?.includes('all')) v.portals = undefined;
  }
  if (!Object.values(v).some(value => value !== undefined)) throw refuse('Give at least one field to change.');
  return v;
}

// One read per name; a name must match exactly one row, and the row must be the one asked for.
async function resolve(sdk, table, field, values, what, extra = '') {
  const out = [];
  for (const value of values) {
    const byId = SYS_ID.test(value);
    const rows = await read(sdk, table, `${byId ? 'sys_id' : field}=${value}${extra}`, `sys_id,${field}`, 2);
    if (rows.some(row => !row || !SYS_ID.test(raw(row.sys_id)))) throw new AppError(CodeAPI, `Malformed ${table} response: a row has no sys_id. ${NOTHING}`);
    if (!rows.length) throw refuseHint(`No ${what} ${value} was found.`, `List them: jsn records list --table ${table} --columns ${field}${extra ? ` --query "${extra.slice(1)}"` : ''}`);
    if (rows.length > 1) throw new AppError(CodeAmbiguous, `More than one ${what} is named ${value}. ${NOTHING}`, 'Give its sys_id.');
    if (byId ? raw(rows[0].sys_id) !== value : shown(rows[0][field]).toLowerCase() !== value.toLowerCase()) throw new AppError(CodeAPI, `Asked for ${what} ${value}, the instance returned ${shown(rows[0][field])}. ${NOTHING}`);
    out.push({ sys_id: raw(rows[0].sys_id), name: shown(rows[0][field]) });
  }
  return out;
}

const PORTAL_AUDIENCE = { everyone: ['true', 'false'], 'signed-out': ['true', 'true'], 'signed-in': ['false', 'false'] };
const BANNER_AUDIENCE = { everyone: 'logged_in_users_and_anonymous', 'signed-in': 'logged_in_users' };
const DISMISS_OPTION = { permanent: 'dismissible', session: 'session_dismissible', never: 'not_dismissible' };

// The body to send and, for display, each field's new value by name. `current` is the raw row an update starts from.
async function buildBody(sdk, kind, verb, v, current) {
  const body = {}, label = {}, cur = field => raw(current?.[field]);
  const set = (field, value, name = value) => { body[field] = value; label[field] = name; };
  if (kind === 'portal') {
    if (v.title !== undefined) set('title', v.title);
    if (v.name !== undefined || verb === 'create') set('name', v.name ?? v.title);
    if (v.summary !== undefined) set('summary', v.summary);
    if (v.details !== undefined) set('details', v.details, `${v.details.length} characters of HTML`);
    if (v.start !== undefined || verb === 'create') set('from', v.start ?? v.now);
    if (v.end !== undefined) set('to', v.end, v.end || 'none');
    if (v.style) { const [style] = await resolve(sdk, 'announcement_style', 'name', v.style, 'display style'); set('display_style', style.sys_id, style.name); }
    if (v.showIn) { const types = await resolve(sdk, 'announcement_consumer_type', 'name', v.showIn, 'announcement type'); set('type', types.map(t => t.sys_id).join(','), types.map(t => t.name).join(', ')); }
    if (v.audience) { const [pub, out] = PORTAL_AUDIENCE[v.audience]; set('public', pub); set('show_for_unauthenticated_users_only', out); set('roles', '', 'none'); }
    if (v.roles) { const roles = await resolve(sdk, 'sys_user_role', 'name', v.roles, 'role'); set('public', 'false'); set('show_for_unauthenticated_users_only', 'false'); set('roles', roles.map(r => r.name).join(',')); }
    if (v.dismiss) set('dismiss_options', DISMISS_OPTION[v.dismiss], v.dismiss);
    if (v.first !== undefined) set('display_first', String(v.first));
    if (v.active !== undefined || verb === 'create') set('active', String(v.active ?? true));
    if (v.linkUrl === 'none') { set('click_target', '', 'none'); set('details_url', ''); set('details_page', ''); set('details_link_text', ''); }
    else if (v.linkUrl) { set('click_target', (v.linkTarget ?? (cur('click_target') === 'urlNew' ? 'new' : 'same')) === 'new' ? 'urlNew' : 'urlCurrent', v.linkTarget ?? 'same'); set('details_url', v.linkUrl); if (cur('details_page')) set('details_page', ''); }
    else if (v.linkPage) { const [page] = await resolve(sdk, 'sp_page', 'id', v.linkPage, 'portal page'); set('click_target', 'page'); set('details_page', page.sys_id, page.name); if (cur('details_url')) set('details_url', ''); }
    else if (v.linkTarget) {
      if (!['urlCurrent', 'urlNew'].includes(cur('click_target'))) throw refuse('--link-target needs a link URL; give --link-url.');
      set('click_target', v.linkTarget === 'new' ? 'urlNew' : 'urlCurrent', v.linkTarget);
    }
    if (v.linkText !== undefined) {
      if (!body.click_target && !cur('click_target')) throw refuse('--link-text needs a link; give --link-url or --link-page.');
      set('details_link_text', v.linkText);
    }
    if (v.portals) v.portalRows = v.portals.includes('all') ? [] : await resolve(sdk, 'sp_portal', 'url_suffix', v.portals, 'portal (by URL suffix)');
    const from = body.from ?? cur('from'), to = body.to ?? cur('to');
    if (from && to && utcMs(from) > utcMs(to)) throw refuse(`The start, ${from} UTC, would be after the end, ${to} UTC; the platform refuses that.`);
  } else {
    if (v.title !== undefined) set('heading', v.title);
    if (v.summary !== undefined) set('summary', v.summary);
    if (v.start !== undefined || verb === 'create') set('start', v.start ?? v.now);
    if (v.end !== undefined) set('end', v.end, v.end || 'none');
    if (v.color) set('color', v.color);
    if (v.audience) { set('show_for', BANNER_AUDIENCE[v.audience], v.audience); set('roles', '', 'none'); set('group', '', 'none'); }
    if (v.roles) { const roles = await resolve(sdk, 'sys_user_role', 'name', v.roles, 'role'); set('show_for', 'specified_users', 'roles and groups'); set('roles', roles.map(r => r.sys_id).join(','), roles.map(r => r.name).join(', ')); }
    if (v.groups) { const groups = await resolve(sdk, 'sys_user_group', 'name', v.groups, 'group'); set('show_for', 'specified_users', 'roles and groups'); set('group', groups.map(g => g.sys_id).join(','), groups.map(g => g.name).join(', ')); }
    if (v.dismiss) set('non_dismissible', String(v.dismiss === 'never'), v.dismiss);
    if (v.linkUrl === 'none') { set('add_link', 'false'); set('link_url', ''); set('link_label', ''); }
    else if (v.linkUrl) {
      if (!v.linkText && !cur('link_label')) throw refuse('A banner link needs --link-text, the words users click (50 characters at most).');
      set('add_link', 'true'); set('link_url', v.linkUrl); set('link_click_behavior', v.linkTarget ?? (cur('link_click_behavior') || 'same'));
    } else if ((v.linkText || v.linkTarget) && cur('add_link') !== 'true') throw refuse('--link-text and --link-target need a link; give --link-url.');
    if (v.linkText !== undefined) set('link_label', v.linkText);
    if (v.linkTarget && !body.link_click_behavior) set('link_click_behavior', v.linkTarget);
    if (v.apps) v.appRows = await resolve(sdk, 'sys_ux_banner_announcement_config', 'name', v.apps, 'active UX app banner config', '^active=true');
    const start = body.start ?? cur('start'), end = body.end ?? cur('end');
    if (start && end && utcMs(end) <= utcMs(start)) throw refuse(`The end, ${end} UTC, would not be after the start, ${start} UTC; the platform refuses that.`);
    const showFor = body.show_for ?? cur('show_for'), roles = body.roles ?? cur('roles'), groups = body.group ?? cur('group');
    if (showFor === 'specified_users' && !roles && !groups) throw refuse('Specified users needs at least one role or group; give --roles or --groups, or --audience.');
  }
  return { body, label };
}

// Every field a write can set is read, so a change is judged against what the record holds.
async function readCurrent(sdk, kind, id) {
  const text = typeof id === 'string' ? id.trim() : '';
  if (!SYS_ID.test(text)) throw refuseHint('<announcement> must be a sys_id.', 'Find it: jsn announcements list');
  const rows = await read(sdk, KIND[kind].table, `sys_id=${text}`, KIND[kind].fields, 1);
  if (!rows.length) throw refuseHint(`No ${KIND[kind].label} ${text} was found.`, `jsn announcements show ${text} says which kind it is.`);
  if (raw(rows[0]?.sys_id) !== text) throw new AppError(CodeAPI, `Malformed announcement response: asked for ${text}. ${NOTHING}`);
  return rows[0];
}

// Mapping rows as they are, and what to add and remove to reach the wanted targets.
async function mappingPlan(sdk, kind, id, wanted) {
  const { table, target } = KIND[kind].map;
  const rows = id ? await read(sdk, table, `announcement=${id}`, `sys_id,announcement,${target}`, 101) : [];
  if (rows.some(row => raw(row?.announcement) !== id)) throw new AppError(CodeAPI, `Malformed ${table} response: a row for another announcement. ${NOTHING}`);
  const have = new Set(rows.map(row => raw(row[target])));
  return { add: wanted.filter(w => !have.has(w.sys_id)), remove: rows.filter(row => !wanted.some(w => w.sys_id === raw(row[target]))).map(row => ({ mapping: raw(row.sys_id), sys_id: raw(row[target]), name: shown(row[target]) })) };
}

const same = (field, sent, got) => ['type', 'roles', 'group'].includes(field)
  ? [...new Set(sent.split(',').filter(Boolean))].sort().join(',') === [...new Set(got.split(',').map(s => s.trim()).filter(Boolean))].sort().join(',') : sent === got;

async function apply(sdk, kind, id, body, plan) {
  const spec = KIND[kind], failed = [];
  let sysId = id;
  if (!id) {
    let made;
    try { made = await sdk.create(spec.table, body); } catch (error) {
      if (![400, 403].includes(error?.status)) throw error;
      throw new AppError(error.code || CodeAPI, `The instance refused the announcement: ${error.message}`, 'A before rule or an ACL refused it; nothing was created.', error.status, error);
    }
    sysId = raw(made?.sys_id);
    if (!SYS_ID.test(sysId)) throw new AppError(CodeAPI, 'The insert returned no sys_id, so whether the announcement was created is unknown.', `Look for it: jsn announcements list --type ${kind}`);
  } else if (Object.keys(body).length) await sdk.update(spec.table, id, body, { method: 'PATCH' });
  // A change to the mappings only still checks the announcement's scope against the intended one first.
  else await sdk._guardTableMutation(spec.table, id);
  for (const row of plan?.remove || []) {
    try { await sdk.delete(spec.map.table, row.mapping); } catch (error) { failed.push(`remove ${row.name}: ${error.message}`); }
  }
  for (const target of plan?.add || []) {
    try { await sdk.create(spec.map.table, { announcement: sysId, [spec.map.target]: target.sys_id }); } catch (error) { failed.push(`add ${target.name}: ${error.message}`); }
  }
  const [row] = Object.keys(body).length ? await read(sdk, spec.table, `sys_id=${sysId}`, `sys_id,${Object.keys(body).join(',')}`, 1) : [{ sys_id: sysId }];
  const mismatches = !row || raw(row.sys_id) !== sysId ? ['the announcement could not be read back'] : Object.entries(body).filter(([field, value]) => !same(field, value, raw(row[field]))).map(([field]) => field);
  if (plan) {
    const after = await mappingPlan(sdk, kind, sysId, plan.wanted);
    if (after.add.length || after.remove.length) mismatches.push(spec.map.table);
  }
  return { sys_id: sysId, failed, mismatches };
}

// The write happened, so a failed read after it says so and names the record.
async function readAfter(sdk, sysId, now) {
  try { return await showAnnouncement(sdk, sysId, { now }); }
  catch (error) { throw new AppError(error.code || CodeAPI, `Wrote announcement ${sysId}, but reading it back failed: ${error.message}`, `Check it: jsn announcements show ${sysId}`, error.status, error); }
}

// create and update. Without --yes, every check and read runs and nothing is written.
export async function writeAnnouncement(sdk, kind, verb, { id, input = {}, yes = false, now = Date.now() } = {}) {
  const v = { ...checkInput(kind, verb, input, now), now: stamp(now) };
  const current = verb === 'update' ? await readCurrent(sdk, kind, id) : null;
  const { body, label } = await buildBody(sdk, kind, verb, v, current);
  const wanted = kind === 'portal' ? v.portalRows : v.appRows;
  const plan = wanted ? { ...await mappingPlan(sdk, kind, current ? raw(current.sys_id) : null, wanted), wanted } : null;
  const changes = Object.entries(body).filter(([field, value]) => !current || !same(field, value, raw(current[field]) ?? '')).map(([field]) => ({ field, value: body[field], shown: label[field] }));
  if (current && !changes.length && !plan?.add.length && !plan?.remove.length) throw refuse(`${KIND[kind].label} ${raw(current.sys_id)} already has those values.`);
  const target = current ? { sys_id: raw(current.sys_id), title: shown(current.title ?? current.heading) } : null;
  const base = { kind, action: verb, table: KIND[kind].table, target, changes, mappings: plan && { add: plan.add.map(({ sys_id, name }) => ({ sys_id, name })), remove: plan.remove } };
  if (!yes) return { ...base, dry_run: true, writes_performed: false };
  const send = current ? Object.fromEntries(changes.map(c => [c.field, c.value])) : body;
  const done = await apply(sdk, kind, current ? raw(current.sys_id) : null, send, plan);
  const after = await readAfter(sdk, done.sys_id, now);
  return { ...base, dry_run: false, writes_performed: true, sys_id: done.sys_id, verified: !done.failed.length && !done.mismatches.length,
    ...(done.failed.length ? { failed: done.failed } : {}), ...(done.mismatches.length ? { mismatches: done.mismatches } : {}), after };
}

// expire: ends the window now, as the platform's own fixes do (SNCRestrictBasicAuthApplyFix sets to or end to now).
// --off (portal only) clears Active and keeps the dates. A banner has no Active field.
export async function expireAnnouncement(sdk, kind, id, { off = false, yes = false, now = Date.now() } = {}) {
  if (off && kind !== 'portal') throw refuse('--off applies to portal announcements; a banner has no Active field, so expire ends it now.');
  const current = await readCurrent(sdk, kind, id), at = stamp(Math.floor(now / 1000) * 1000);
  const [startField, endField] = kind === 'portal' ? ['from', 'to'] : ['start', 'end'];
  const start = utcMs(raw(current[startField])), end = utcMs(raw(current[endField]));
  const title = shown(current.title ?? current.heading), sysId = raw(current.sys_id);
  if (kind === 'portal' && raw(current.active) !== 'true') throw refuse(`${title} is already off (Active is false).`);
  let body;
  if (off) body = { active: 'false' };
  else {
    if (end !== null && end <= now) throw refuse(`${title} already ended at ${raw(current[endField])} UTC.`);
    body = { [endField]: at };
    // Not started yet: the platform needs the start before the end (a banner's strictly before), so the start moves too.
    if (start !== null && start >= utcMs(at)) body[startField] = kind === 'portal' ? at : stamp(utcMs(at) - 1000);
  }
  const changes = Object.entries(body).map(([field, value]) => ({ field, value, shown: value }));
  const base = { kind, action: off ? 'off' : 'expire', table: KIND[kind].table, target: { sys_id: sysId, title }, changes };
  if (!yes) return { ...base, dry_run: true, writes_performed: false };
  const done = await apply(sdk, kind, sysId, body, null);
  const after = await readAfter(sdk, sysId, now);
  return { ...base, dry_run: false, writes_performed: true, sys_id: sysId, verified: !done.mismatches.length && ['expired', 'off'].includes(after.status),
    ...(done.mismatches.length ? { mismatches: done.mismatches } : {}), after };
}

const FIELD = { from: 'start', to: 'end', start: 'start', end: 'end', heading: 'title', type: 'shows in', display_style: 'style', details_url: 'link URL', details_page: 'link page',
  details_link_text: 'link text', click_target: 'link target', show_for_unauthenticated_users_only: 'signed-out only', dismiss_options: 'dismiss', non_dismissible: 'non-dismissible',
  show_for: 'show for', group: 'groups', display_first: 'display first', add_link: 'link', link_url: 'link URL', link_label: 'link text', link_click_behavior: 'link target' };
const fieldName = field => FIELD[field] || field;
const valueText = c => /^(from|to|start|end)$/.test(c.field) && c.value ? `${c.value} UTC` : c.shown === '' ? '(empty)' : c.shown;

export function formatWrite(data) {
  const what = `${KIND[data.kind].label}${data.target ? ` ${data.target.title} [${data.target.sys_id}]` : ''}`;
  const lines = [];
  if (data.dry_run) {
    lines.push(`Preview: would ${data.action === 'off' ? 'turn off' : data.action} ${data.action === 'create' ? `a ${KIND[data.kind].label}` : what}. ${NOTHING}`);
    for (const c of data.changes) lines.push(`  ${fieldName(c.field)}: ${valueText(c)}`);
    for (const m of data.mappings?.add || []) lines.push(`  add ${data.kind === 'portal' ? 'portal' : 'UX app'} ${m.name} [${m.sys_id}]`);
    for (const m of data.mappings?.remove || []) lines.push(`  remove ${data.kind === 'portal' ? 'portal' : 'UX app'} ${m.name} [${m.sys_id}]`);
    if (data.action === 'create') lines.push('Fields not named take the table\'s defaults.');
    if (data.rerun) lines.push(`Rerun with --yes to write it: ${data.rerun}`);
    return lines.join('\n');
  }
  const a = data.after;
  lines.push(data.verified ? `${data.action === 'create' ? 'Created' : data.action === 'off' ? 'Turned off' : data.action === 'expire' ? 'Expired' : 'Updated'} ${KIND[data.kind].label} ${a.title} [${a.sys_id}]: ${a.status}, ${a.start ? `${a.start} UTC` : 'no start'} to ${a.end ? `${a.end} UTC` : 'no end'}.`
    : `Wrote ${KIND[data.kind].label} [${data.sys_id}], but ${[...(data.failed || []), ...(data.mismatches || []).map(m => `${fieldName(m)} did not read back as sent`), ...(['expire', 'off'].includes(data.action) && !['expired', 'off'].includes(a.status) ? [`it reads back ${a.status}`] : [])].join('; ')}.`);
  if (data.verified && !a.shows && ['live', 'scheduled'].includes(a.status)) lines.push(`It shows nowhere: ${data.kind === 'portal' ? 'it has no display type (--show-in)' : 'it is mapped to no active UX app (--apps)'}.`);
  return lines.join('\n');
}
