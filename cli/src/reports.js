// Reports (sys_report), read-only: what a report counts, who can see it, and the pages it sits on.
// Display labels are presentation only; every lookup and join uses raw sys_ids.
import { errNotFound, errUsage } from './errors.js';

export const SYS_ID = /^[0-9a-f]{32}$/;
const TABLE = /^[a-z][a-z0-9_]{0,79}$/;
const TYPE = /^[a-z][a-z0-9_]{0,39}$/;
const SCOPE = /^[a-z][a-z0-9_]{0,99}$/;
const LINK_LIMIT = 100;
const EMPTY_LIST = 'No readable reports on this page. ACLs can hide rows, so an empty page does not prove there are none.';
const LIST_FIELDS = 'sys_id,title,table,type,field,aggregate,sumfield,user,roles,sys_scope,sys_created_by';
export const REPORT_FIELDS = {
  list: LIST_FIELDS,
  show: `${LIST_FIELDS},filter,trend_field,interval,field_list,source_type,report_source,is_published,sys_updated_on`,
  shares: 'sys_id,report_id,user_id,group_id',
  owner: 'sys_id,user_name,name',
  placements: 'sys_id,value,portal_section,portal_section.page',
  tabs: 'sys_id,dashboard,tab,tab.page',
};
const raw = value => value && typeof value === 'object' ? String(value.value ?? '') : String(value ?? '');
const shown = value => value && typeof value === 'object' ? String(value.display_value ?? value.value ?? '') : String(value ?? '');
const ref = value => raw(value) ? { sys_id: raw(value), name: shown(value) || null } : null;
const malformed = detail => Object.assign(new Error(`Malformed report response: ${detail}`), { code: 'malformed_response' });
const bad = value => typeof value !== 'string' || !value.trim() || /[\^\r\n]/.test(value);
export const checkReport = identifier => { if (bad(identifier)) throw errUsage('Provide a report title or 32-character sys_id, with no ^ or line breaks.'); };

async function read(sdk, table, query, fields, limit, offset = 0) {
  const rows = await sdk.listStrict(table, new URLSearchParams({ sysparm_query: query, sysparm_fields: fields, sysparm_display_value: 'all', sysparm_limit: String(limit), sysparm_offset: String(offset) }));
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row) || !SYS_ID.test(raw(row.sys_id)))) throw malformed(`expected ${table} rows with sys_ids`);
  return rows;
}

// sys_report.user is a string: GLOBAL for Everyone, "group" for Groups and Users, else the one user (a sys_id or user name) for Me.
const visibleTo = user => user === 'GLOBAL' ? 'everyone' : user === 'group' ? 'groups_and_users' : user ? 'owner' : null;
// sumfield keeps a stale value after the aggregate goes back to Count, so it only counts for other aggregates.
const aggregate = row => { const fn = raw(row.aggregate) || 'COUNT'; return { function: fn, label: shown(row.aggregate) || fn, field: fn === 'COUNT' ? null : raw(row.sumfield) || null }; };
// Scores and gauges show one number, so a field left from an earlier type is not a group-by.
const UNGROUPED = new Set(['single_score', 'angular_gauge', 'solid_gauge']);
const roles = row => raw(row.roles).split(',').map(role => role.trim()).filter(Boolean);

function summary(row) {
  return { sys_id: raw(row.sys_id), title: raw(row.title), table: raw(row.table) || null, type: raw(row.type) || null, type_label: shown(row.type) || null,
    group_by: UNGROUPED.has(raw(row.type)) ? null : raw(row.field) || null, aggregate: aggregate(row), visible_to: visibleTo(raw(row.user)), roles: roles(row),
    scope: ref(row.sys_scope), created_by: raw(row.sys_created_by) || null };
}

export async function listReports(sdk, { table, type, owner, scope, limit = 50, offset = 0 } = {}) {
  if (table !== undefined && (typeof table !== 'string' || !TABLE.test(table))) throw errUsage('--table must be a table name such as incident.');
  if (type !== undefined && (typeof type !== 'string' || !TYPE.test(type))) throw errUsage('--type must be a report type value such as bar, pie, list or single_score.');
  if (owner !== undefined && bad(owner)) throw errUsage('--owner must be a user name (sys_created_by), with no ^ or line breaks.');
  if (scope !== undefined && (typeof scope !== 'string' || !SCOPE.test(scope))) throw errUsage('--scope must be an application scope name such as global or x_acme_app.');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw errUsage('--limit must be an integer from 1 to 200.');
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > Number.MAX_SAFE_INTEGER - 201) throw errUsage('--offset must be a nonnegative safe integer.');
  const query = [table && `table=${table}`, type && `type=${type}`, owner && `sys_created_by=${owner}`, scope && `sys_scope.scope=${scope}`, 'ORDERBYtitle^ORDERBYsys_id'].filter(Boolean).join('^');
  const rows = await read(sdk, 'sys_report', query, REPORT_FIELDS.list, limit + 1, offset);
  const records = rows.slice(0, limit).map(summary);
  const hasMore = rows.length > limit;
  return { records, count: records.length, pagination: { limit, offset, has_more: hasMore, next_offset: hasMore ? offset + limit : null }, ...(records.length ? {} : { visibility: EMPTY_LIST }) };
}

export async function findReport(sdk, identifier, fields = REPORT_FIELDS.show) {
  checkReport(identifier);
  const bySysId = SYS_ID.test(identifier);
  const rows = await read(sdk, 'sys_report', bySysId ? `sys_id=${identifier}` : `title=${identifier}^ORDERBYsys_id`, fields, 2);
  if (!rows.length) throw errNotFound('report', identifier);
  if (rows.length > 1) throw errUsage(`More than one report is titled ${identifier} (${rows.map(row => raw(row.sys_id)).join(', ')}). Pass a sys_id.`);
  if (bySysId && raw(rows[0].sys_id) !== identifier) throw malformed(`sys_report returned a different record than ${identifier}`);
  return rows[0];
}

async function sharing(sdk, row) {
  const id = raw(row.sys_id), user = raw(row.user);
  const rows = await read(sdk, 'sys_report_users_groups', `report_id=${id}^ORDERBYsys_id`, REPORT_FIELDS.shares, LINK_LIMIT + 1);
  if (rows.some(share => raw(share.report_id) !== id)) throw malformed(`a sys_report_users_groups row belongs to another report than ${id}`);
  const kept = rows.slice(0, LINK_LIMIT);
  let owner = null;
  if (visibleTo(user) === 'owner') {
    const users = await read(sdk, 'sys_user', `${SYS_ID.test(user) ? 'sys_id' : 'user_name'}=${user}^ORDERBYsys_id`, REPORT_FIELDS.owner, 2);
    const match = users.length === 1 && (SYS_ID.test(user) ? raw(users[0].sys_id) === user : raw(users[0].user_name) === user);
    owner = match ? { sys_id: raw(users[0].sys_id), user_name: raw(users[0].user_name) || null, name: raw(users[0].name) || null } : { value: user, readable: false };
  }
  return { visible_to: visibleTo(user), owner, roles: roles(row),
    users: kept.map(share => ref(share.user_id)).filter(Boolean), groups: kept.map(share => ref(share.group_id)).filter(Boolean), more: rows.length > LINK_LIMIT };
}

// A Core UI homepage or dashboard tab holds a report as a portal section whose sys_id preference is the report's sys_id.
async function placements(sdk, id) {
  const rows = await read(sdk, 'sys_portal_preferences', `name=sys_id^value=${id}^ORDERBYsys_id`, REPORT_FIELDS.placements, LINK_LIMIT + 1);
  if (rows.some(row => raw(row.value) !== id)) throw malformed(`a sys_portal_preferences row names another report than ${id}`);
  const kept = rows.slice(0, LINK_LIMIT).map(row => ref(row['portal_section.page']));
  const pages = [...new Map(kept.filter(Boolean).map(page => [page.sys_id, page])).values()];
  const tabs = pages.length ? await read(sdk, 'pa_m2m_dashboard_tabs', `tab.pageIN${pages.map(page => page.sys_id).join(',')}^ORDERBYsys_id`, REPORT_FIELDS.tabs, LINK_LIMIT + 1) : [];
  if (tabs.some(tab => !pages.some(page => page.sys_id === raw(tab['tab.page'])))) throw malformed('a dashboard tab holds another page than the report\'s');
  return { pages: pages.map(page => ({ page, dashboards: tabs.slice(0, LINK_LIMIT).filter(tab => raw(tab['tab.page']) === page.sys_id).map(tab => ({ dashboard: ref(tab.dashboard), tab: ref(tab.tab) })) })),
    unresolved: kept.filter(page => !page).length, more: rows.length > LINK_LIMIT || tabs.length > LINK_LIMIT };
}

export async function showReport(sdk, identifier) {
  const row = await findReport(sdk, identifier);
  const data = summary(row);
  return { ...data, filter: raw(row.filter) ? { query: raw(row.filter), text: shown(row.filter) } : null,
    trend: raw(row.trend_field) ? { field: raw(row.trend_field), interval: raw(row.interval) || null } : null,
    list_fields: raw(row.field_list) ? raw(row.field_list).split(',') : null,
    source: raw(row.source_type) === 'report_source' ? { report_source: ref(row.report_source) } : null,
    published: raw(row.is_published) === 'true', updated_on: raw(row.sys_updated_on) || null,
    sharing: await sharing(sdk, row), placements: await placements(sdk, data.sys_id) };
}

const name = r => r ? `${r.name || '(not readable)'} [${r.sys_id}]` : '(none)';
const aggregateText = a => a.function === 'COUNT' ? 'count' : `${a.label.toLowerCase()} of ${a.field || '(no field)'}`;
const VISIBLE = { everyone: 'everyone', groups_and_users: 'the groups and users below', owner: 'its owner only' };
const reportLine = r => `${r.title} [${r.sys_id}]: ${r.type_label || r.type || 'no type'} on ${r.table || '(no table)'}, ${aggregateText(r.aggregate)}${r.group_by ? ` by ${r.group_by}` : ''}; visible to ${VISIBLE[r.visible_to] || 'unknown'}${r.roles.length ? ` with a role in ${r.roles.join(', ')}` : ''}; scope ${r.scope?.name || r.scope?.sys_id || 'unknown'}`;

function showLines(r) {
  const s = r.sharing, p = r.placements;
  const owner = s.owner && (s.owner.readable === false ? `${s.owner.value} (no readable user)` : `${s.owner.name || s.owner.user_name} (${s.owner.user_name}) [${s.owner.sys_id}]`);
  return [reportLine(r),
    `  Filter: ${!r.filter ? '(none: every row)' : r.filter.text && r.filter.text !== r.filter.query ? `${r.filter.text} (${r.filter.query})` : r.filter.query}`,
    ...(r.trend ? [`  Trend: ${r.trend.field} per ${r.trend.interval || '(no interval)'}`] : []),
    ...(r.list_fields ? [`  List fields: ${r.list_fields.join(', ')}`] : []),
    ...(r.source ? [`  Report source: ${name(r.source.report_source)}`] : []),
    ...(owner ? [`  Visible only to: ${owner}`] : []),
    ...(s.visible_to === 'groups_and_users' ? [`  Groups: ${s.groups.map(name).join(', ') || '(none readable)'}`, `  Users: ${s.users.map(name).join(', ') || '(none readable)'}`]
      : s.users.length + s.groups.length ? [`  ${s.users.length + s.groups.length} user or group share row(s) are kept but do not apply while it is visible to ${VISIBLE[s.visible_to] || 'unknown'}`] : []),
    ...(s.more ? [`  More than ${LINK_LIMIT} share rows; only the first ${LINK_LIMIT} are shown.`] : []),
    `  Core UI pages: ${p.pages.length ? '' : '(none readable; ACLs can hide homepage sections)'}`.trimEnd(),
    ...(p.unresolved ? [`  ${p.unresolved} placement row(s) have no readable page`] : []),
    ...p.pages.map(({ page, dashboards }) => `    ${name(page)}${dashboards.length ? `, on dashboard ${dashboards.map(d => `${name(d.dashboard)} tab ${d.tab?.name || d.tab?.sys_id || '(none)'}`).join('; ')}` : ''}`),
    ...(p.more ? [`  More than ${LINK_LIMIT} placements; only the first ${LINK_LIMIT} are shown.`] : []),
    `  Created by ${r.created_by || 'unknown'}; updated ${r.updated_on || 'unknown'} (UTC)${r.published ? '; published' : ''}`];
}

export function formatReports(data, mode) {
  if (mode === 'show') return ['Report (read-only)', ...showLines(data)].join('\n');
  const lines = ['Reports (read-only)', ...data.records.map(r => `  ${reportLine(r)}`)];
  if (!data.count) lines.push(EMPTY_LIST);
  lines.push(`Page: ${data.count} report(s), offset ${data.pagination.offset}${data.pagination.has_more ? `; more available, next offset ${data.pagination.next_offset}` : '; no further readable rows'}.`);
  return lines.join('\n');
}
