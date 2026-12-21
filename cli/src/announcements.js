// jsn announcements list, show and audit: Service Portal announcements (announcement, shown in portals by type and by
// m2m_announcement_portal) and Next Experience banner announcements (sys_ux_banner_announcement, shown in the UX apps
// whose banner config sys_ux_m2m_banner_announcement maps it to). Table API reads; times are compared in UTC.
import { AppError, CodeAPI, errNotFound, errUsage, errUsageHint } from './errors.js';

export const SYS_ID = /^[0-9a-f]{32}$/;
export const LIST_LIMIT = 200;
export const AUDIT_LIMIT = 500;
const MAP_LIMIT = 2000;
export const raw = value => String((value && typeof value === 'object' ? value.value : value) ?? '');
export const shown = value => String((value && typeof value === 'object' ? value.display_value ?? value.value : value) ?? '').trim();
export const malformed = detail => new AppError(CodeAPI, `Malformed announcement response: ${detail}.`);
export const read = (sdk, table, query, fields, limit) => sdk.listStrict(table, new URLSearchParams({ sysparm_query: query, sysparm_fields: fields, sysparm_limit: String(limit), sysparm_display_value: 'all' }));
const csv = value => raw(value).split(',').map(item => item.trim()).filter(Boolean);
const names = value => shown(value).split(',').map(item => item.trim()).filter(Boolean);

// Stored date-times are UTC, YYYY-MM-DD HH:MM:SS.
const STORED = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;
export const utcMs = value => { const m = STORED.exec(value || ''); return m ? Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null; };
export const stamp = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

export const PORTAL_FIELDS = 'sys_id,name,title,summary,details,active,from,to,type,display_style,public,show_for_unauthenticated_users_only,roles,dismiss_options,click_target,details_url,details_page,details_link_text,display_first,sys_scope';
export const BANNER_FIELDS = 'sys_id,heading,summary,start,end,color,show_for,roles,group,non_dismissible,add_link,link_url,link_label,link_click_behavior';
export const DISMISS = { dismissible: 'permanent', session_dismissible: 'session', not_dismissible: 'never' };
const CLICK = { page: 'page', urlCurrent: 'same', urlNew: 'new' };
export const KIND = {
  portal: { table: 'announcement', label: 'Service Portal announcement', fields: PORTAL_FIELDS, order: 'ORDERBYDESCfrom', map: { table: 'm2m_announcement_portal', target: 'sp_portal' } },
  banner: { table: 'sys_ux_banner_announcement', label: 'Next Experience banner announcement', fields: BANNER_FIELDS, order: 'ORDERBYDESCstart', map: { table: 'sys_ux_m2m_banner_announcement', target: 'announcement_config' } },
};

function statusOf(active, start, end, now) {
  if (!active) return 'off';
  if (start !== null && start > now) return 'scheduled';
  if (end !== null && end <= now) return 'expired';
  return 'live';
}

function checkRows(rows, what) {
  if (rows.some(row => !row || typeof row !== 'object' || !SYS_ID.test(raw(row.sys_id)))) throw malformed(`a ${what} row has no sys_id`);
  return rows;
}

// Mapping rows for these announcements, read 100 sys_ids at a time; each must point at one of them by raw sys_id.
async function mappings(sdk, kind, ids) {
  const { table, target } = KIND[kind].map, out = [];
  for (let i = 0; i < ids.length; i += 100) {
    const part = ids.slice(i, i + 100);
    const rows = checkRows(await read(sdk, table, `announcementIN${part.join(',')}^ORDERBYorder`, `sys_id,announcement,${target},order`, MAP_LIMIT + 1), table);
    if (rows.length > MAP_LIMIT) throw errUsageHint(`${table} has more than ${MAP_LIMIT} rows for these announcements, so where they show cannot be read.`, 'Lower --limit.');
    if (rows.some(row => !part.includes(raw(row.announcement)))) throw malformed(`${table} returned a row for another announcement`);
    out.push(...rows);
  }
  return out;
}

const audiencePortal = row => raw(row.public) === 'true'
  ? { who: raw(row.show_for_unauthenticated_users_only) === 'true' ? 'signed-out' : 'everyone', roles: [], groups: [] }
  : { who: csv(row.roles).length ? 'roles' : 'signed-in', roles: csv(row.roles), groups: [] };
const SHOW_FOR = { logged_in_users: 'signed-in', logged_in_users_and_anonymous: 'everyone', specified_users: 'roles' };
const audienceBanner = row => ({ who: SHOW_FOR[raw(row.show_for)] || raw(row.show_for) || 'signed-in', roles: names(row.roles), groups: names(row.group) });

export function portalView(row, maps, types, now) {
  const id = raw(row.sys_id), from = utcMs(raw(row.from)), to = utcMs(raw(row.to));
  const showIn = csv(row.type).map(type => ({ sys_id: type, name: types.get(type) || type }));
  const portals = maps.filter(m => raw(m.announcement) === id).map(m => ({ sys_id: raw(m.sp_portal), name: shown(m.sp_portal), mapping: raw(m.sys_id) }));
  const status = statusOf(raw(row.active) === 'true', from, to, now);
  const click = CLICK[raw(row.click_target)];
  return { kind: 'portal', sys_id: id, title: shown(row.title), name: shown(row.name), summary: shown(row.summary), status, active: raw(row.active) === 'true',
    start: raw(row.from) || null, end: raw(row.to) || null, show_in: showIn, portals, all_portals: !portals.length, shows: showIn.length > 0,
    audience: audiencePortal(row), dismiss: DISMISS[raw(row.dismiss_options)] || raw(row.dismiss_options) || null,
    style: raw(row.display_style) ? { sys_id: raw(row.display_style), name: shown(row.display_style) } : null, display_first: raw(row.display_first) === 'true',
    link: click ? { target: click, url: raw(row.details_url) || null, page: raw(row.details_page) ? shown(row.details_page) : null, text: shown(row.details_link_text) || null } : null,
    scope: shown(row.sys_scope) || null };
}

export function bannerView(row, maps, configs, now) {
  const id = raw(row.sys_id), start = utcMs(raw(row.start)), end = utcMs(raw(row.end));
  const apps = maps.filter(m => raw(m.announcement) === id).map(m => {
    const config = configs.get(raw(m.announcement_config));
    return { sys_id: raw(m.announcement_config), name: config?.name || shown(m.announcement_config), active: config ? config.active : null, order: raw(m.order) || null, mapping: raw(m.sys_id) };
  });
  return { kind: 'banner', sys_id: id, title: shown(row.heading), summary: shown(row.summary), status: statusOf(true, start, end, now),
    start: raw(row.start) || null, end: raw(row.end) || null, apps, shows: apps.some(app => app.active), audience: audienceBanner(row),
    dismiss: raw(row.non_dismissible) === 'true' ? 'never' : 'session', color: raw(row.color) || null,
    link: raw(row.add_link) === 'true' ? { target: raw(row.link_click_behavior) === 'new' ? 'new' : 'same', url: raw(row.link_url) || null, text: shown(row.link_label) || null } : null };
}

async function portalTypes(sdk) {
  const rows = checkRows(await read(sdk, 'announcement_consumer_type', 'ORDERBYname', 'sys_id,name', 101), 'announcement type');
  return new Map(rows.map(row => [raw(row.sys_id), shown(row.name)]));
}

async function bannerConfigs(sdk, ids) {
  const out = new Map();
  if (!ids.length) return out;
  const rows = checkRows(await read(sdk, 'sys_ux_banner_announcement_config', `sys_idIN${[...new Set(ids)].join(',')}`, 'sys_id,name,active', ids.length + 1), 'banner config');
  for (const row of rows) out.set(raw(row.sys_id), { name: shown(row.name), active: raw(row.active) === 'true' });
  return out;
}

// Reads up to `limit` announcements of one kind (one more to know there are more), with their mappings.
async function readKind(sdk, kind, { query = '', limit, now }) {
  const spec = KIND[kind];
  const rows = checkRows(await read(sdk, spec.table, `${query ? `${query}^` : ''}${spec.order}`, spec.fields, limit + 1), spec.table);
  const page = rows.slice(0, limit), ids = page.map(row => raw(row.sys_id));
  if (!ids.length) return { items: [], more: false };
  const maps = await mappings(sdk, kind, ids);
  const items = kind === 'portal'
    ? (types => page.map(row => portalView(row, maps, types, now)))(await portalTypes(sdk))
    : (configs => page.map(row => bannerView(row, maps, configs, now)))(await bannerConfigs(sdk, maps.map(m => raw(m.announcement_config))));
  return { items, more: rows.length > limit };
}

export function kindsOf(type) {
  if (type === undefined || type === 'all') return ['portal', 'banner'];
  if (!Object.hasOwn(KIND, type)) throw errUsage('--type must be portal, banner or all.');
  return [type];
}

export async function listAnnouncements(sdk, { type, live = false, limit = 50, now = Date.now() } = {}) {
  const kinds = kindsOf(type);
  if (!Number.isInteger(limit) || limit < 1 || limit > LIST_LIMIT) throw errUsage(`--limit must be from 1 to ${LIST_LIMIT}.`);
  const out = { now: stamp(now), announcements: [], more: {} };
  for (const kind of kinds) {
    const { items, more } = await readKind(sdk, kind, { query: kind === 'portal' && live ? 'active=true' : '', limit, now });
    out.announcements.push(...items.filter(item => !live || item.status === 'live'));
    out.more[kind] = more;
  }
  out.count = out.announcements.length;
  return out;
}

export async function showAnnouncement(sdk, id, { now = Date.now() } = {}) {
  const text = typeof id === 'string' ? id.trim() : '';
  if (!SYS_ID.test(text)) throw errUsageHint('<announcement> must be a sys_id.', 'Find it: jsn announcements list');
  for (const kind of ['portal', 'banner']) {
    const { items } = await readKind(sdk, kind, { query: `sys_id=${text}`, limit: 1, now });
    if (!items.length) continue;
    const [item] = items;
    if (item.sys_id !== text) throw malformed(`asked for ${text}, got ${item.sys_id}`);
    if (kind === 'portal') item.dismissals = await sdk.aggregateCount('m2m_dismissed_announcement', `announcement=${text}`, { strict: true });
    return item;
  }
  throw errNotFound('Announcement', text);
}

const CHECKS = {
  expired_active: 'still active after its end, so it stays on the list though no portal shows it',
  shows_nowhere: 'live or scheduled but mapped to nothing that shows it',
  no_end: 'live with no end date, so it shows until someone turns it off',
};
function findings(item) {
  const out = [];
  if (item.kind === 'portal' && item.active && item.status === 'expired') out.push('expired_active');
  if (['live', 'scheduled'].includes(item.status) && !item.shows) out.push('shows_nowhere');
  if (item.status === 'live' && !item.end) out.push('no_end');
  return out;
}

export async function auditAnnouncements(sdk, { type, now = Date.now() } = {}) {
  const kinds = kindsOf(type), out = { now: stamp(now), checked: {}, complete: true, findings: [] };
  for (const kind of kinds) {
    const { items, more } = await readKind(sdk, kind, { query: kind === 'portal' ? 'active=true' : '', limit: AUDIT_LIMIT, now });
    out.checked[kind] = items.length;
    if (more) out.complete = false;
    for (const item of items) for (const check of findings(item)) out.findings.push({ check, kind, sys_id: item.sys_id, title: item.title, start: item.start, end: item.end, problem: CHECKS[check] });
  }
  out.counts = Object.fromEntries(Object.keys(CHECKS).map(check => [check, out.findings.filter(f => f.check === check).length]));
  return out;
}

const when = value => value ? `${value} UTC` : 'no end';
export const audienceText = a => a.who === 'everyone' ? 'everyone, signed in or not' : a.who === 'signed-out' ? 'signed-out users only' : a.who === 'signed-in' ? 'all signed-in users'
  : [a.roles.length && `roles ${a.roles.join(', ')}`, a.groups.length && `groups ${a.groups.join(', ')}`].filter(Boolean).join('; ') || 'specified users, none named';
export const whereText = item => item.kind === 'portal'
  ? `${item.show_in.length ? item.show_in.map(t => t.name).join(' and ') : 'no display type'} in ${item.all_portals ? 'every portal' : item.portals.map(p => p.name).join(', ')}`
  : item.apps.length ? item.apps.map(app => `${app.name}${app.active === false ? ' (inactive)' : ''}`).join(', ') : 'no UX app';

function line(item) {
  return [`${item.kind.padEnd(6)} ${item.status.padEnd(9)} ${item.title} [${item.sys_id}]`,
    `                 ${item.start ? `${item.start} UTC` : 'no start'} to ${when(item.end)}; ${item.shows ? '' : 'shows nowhere: '}${whereText(item)}; ${audienceText(item.audience)}; dismiss ${item.dismiss || 'unset'}`].join('\n');
}

export function formatList(data) {
  if (!data.announcements.length) return `No announcements${Object.values(data.more).some(Boolean) ? ' in the rows read' : ''}.`;
  const more = Object.entries(data.more).filter(([, more]) => more).map(([kind]) => kind);
  return [...data.announcements.map(line), ...(more.length ? [`More ${more.join(' and ')} announcements than --limit; raise it to see them.`] : []), `Times are UTC; now is ${data.now}.`].join('\n');
}

export function formatShow(item) {
  const lines = [`${KIND[item.kind].label}: ${item.title} [${item.sys_id}]`, `Status: ${item.status} (now ${stamp(Date.now())} UTC)`,
    `Window: ${item.start ? `${item.start} UTC` : 'no start'} to ${when(item.end)}`];
  if (item.kind === 'portal') {
    lines.push(`Name: ${item.name}`, `Shows in: ${item.show_in.map(t => t.name).join(', ') || 'nothing (no type)'}`,
      `Portals: ${item.all_portals ? 'every portal (none mapped)' : item.portals.map(p => `${p.name} [${p.sys_id}]`).join(', ')}`,
      `Style: ${item.style ? item.style.name : 'none'}${item.display_first ? '; display first' : ''}`, `Scope: ${item.scope || 'unknown'}`);
  } else {
    lines.push(`UX apps: ${item.apps.length ? item.apps.map(app => `${app.name} [${app.sys_id}]${app.active === false ? ' (inactive)' : ''}${app.order ? ` order ${app.order}` : ''}`).join(', ') : 'none, so it shows nowhere'}`,
      `Color: ${item.color || 'unset'}`);
  }
  lines.push(`Audience: ${audienceText(item.audience)}`, `Dismiss: ${item.dismiss || 'unset'}`);
  if (item.summary) lines.push(`Summary: ${item.summary}`);
  if (item.link) lines.push(`Link: ${item.link.text || '(no text)'} -> ${item.link.url || item.link.page || '(none)'} (${item.link.target === 'new' ? 'new tab' : item.link.target === 'page' ? 'portal page' : 'same tab'})`);
  lines.push(item.kind === 'portal' ? `Dismissed by ${item.dismissals} user(s) (m2m_dismissed_announcement)` : 'Dismissals are kept in the user\'s session, not in a table; a dismissed banner shows again at the next login.');
  return lines.join('\n');
}

export function formatAudit(data) {
  const lines = [`Checked ${Object.entries(data.checked).map(([kind, n]) => `${n} ${kind === 'portal' ? 'active portal' : 'banner'}`).join(' and ')} announcement(s) at ${data.now} UTC${data.complete ? '' : `; more than ${AUDIT_LIMIT} of a kind, so not all were read`}.`];
  if (!data.findings.length) return [...lines, 'Nothing found.'].join('\n');
  for (const f of data.findings) lines.push(`${f.check.padEnd(14)} ${f.kind.padEnd(6)} ${f.title} [${f.sys_id}]: ${f.problem}${f.end ? ` (ended ${f.end} UTC)` : ''}`);
  return lines.join('\n');
}
