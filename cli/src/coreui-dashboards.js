// Legacy Core UI (responsive) dashboards, read-only: pa_dashboards and the rows that hang off them. A dashboard's tabs
// are pa_m2m_dashboard_tabs rows naming pa_tabs; each tab has a sys_portal_page and, when responsive, a sys_grid_canvas.
// Permissions, breakdown sources and groups are their own tables. Platform Analytics dashboards (par_dashboard) are
// `jsn dashboards`; pa_dashboards.experience_dashboard names the one a legacy dashboard was migrated to.
// Every join uses raw sys_ids; display values are labels only.
import { AppError, CodeAPI, errNotFound, errUsage } from './errors.js';

const SYS_ID = /^[0-9a-f]{32}$/;
const CHUNK = 100;
const LINK_LIMIT = 200;
const PAGE = 500;
const raw = value => value && typeof value === 'object' ? String(value.value ?? '') : String(value ?? '');
const shown = value => value && typeof value === 'object' ? String(value.display_value ?? value.value ?? '') : String(value ?? '');
const ref = value => raw(value) ? { sys_id: raw(value), name: shown(value) || null } : null;
const flag = value => raw(value) === 'true';
const malformed = detail => new AppError(CodeAPI, `Malformed dashboard response: ${detail}.`);
const bad = value => typeof value !== 'string' || !value.trim() || /[\^\p{Cc}]/u.test(value);
const chunks = ids => Array.from({ length: Math.ceil(ids.length / CHUNK) }, (_, i) => ids.slice(i * CHUNK, (i + 1) * CHUNK));
const unique = ids => [...new Set(ids.filter(id => SYS_ID.test(id)))];

const DASHBOARD_FIELDS = 'sys_id,name,active,group,owner,ready_to_migrate,certified,experience_dashboard,base_dashboard,no_bulk_migration,sys_updated_on';
const TAB_LINK_FIELDS = 'sys_id,dashboard,tab,order,home,homepage';
const TAB_FIELDS = 'sys_id,name,page,canvas_page';

async function read(sdk, table, query, fields, limit, offset = 0) {
  const rows = await sdk.listStrict(table, new URLSearchParams({ sysparm_query: query, sysparm_fields: fields, sysparm_display_value: 'all', sysparm_limit: String(limit), sysparm_offset: String(offset) }));
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row) || !SYS_ID.test(raw(row.sys_id)))) throw malformed(`expected ${table} rows with sys_ids`);
  return rows;
}

// Rows whose `field` is one of `ids`, CHUNK ids to a request, each request cut at `cap`.
async function readFor(sdk, table, field, ids, fields, cap = LINK_LIMIT) {
  const rows = [];
  let cut = false;
  for (const part of chunks(unique(ids))) {
    const got = await read(sdk, table, `${field}IN${part.join(',')}^ORDERBYsys_id`, fields, cap + 1);
    if (got.some(row => !part.includes(raw(row[field])))) throw malformed(`a ${table} row names a ${field} that was not asked for`);
    if (got.length > cap) cut = true;
    rows.push(...got.slice(0, cap));
  }
  return { rows, cut };
}

async function existing(sdk, table, ids) {
  const found = new Set();
  for (const part of chunks(unique(ids))) {
    const rows = await read(sdk, table, `sys_idIN${part.join(',')}`, 'sys_id', CHUNK + 1);
    if (rows.some(row => !part.includes(raw(row.sys_id)))) throw malformed(`${table} returned a row that was not asked for`);
    rows.forEach(row => found.add(raw(row.sys_id)));
  }
  return found;
}

// Every row of a table, paged by sys_id, up to `cap`. A short page is not the end (row ACLs thin a page); an empty one is.
async function readAll(sdk, table, fields, cap) {
  const rows = [];
  for (let offset = 0; ;) {
    const want = Math.min(PAGE, cap + 1 - rows.length);
    const got = await read(sdk, table, 'ORDERBYsys_id', fields, want, offset);
    rows.push(...got);
    offset += want;
    if (!got.length || rows.length > cap) break;
  }
  return { rows: rows.slice(0, cap), complete: rows.length <= cap };
}

function checkPage(limit, offset) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw errUsage('--limit must be an integer from 1 to 200.');
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > Number.MAX_SAFE_INTEGER - 201) throw errUsage('--offset must be a nonnegative safe integer.');
}

const page = (limit, offset, hasMore) => ({ limit, offset, has_more: hasMore, next_offset: hasMore ? offset + limit : null });

function dashboard(row) {
  return { sys_id: raw(row.sys_id), name: shown(row.name) || null, active: flag(row.active), group: ref(row.group), owner: ref(row.owner),
    certified: flag(row.certified), ready_to_migrate: shown(row.ready_to_migrate) || null, no_bulk_migration: flag(row.no_bulk_migration),
    experience_dashboard: ref(row.experience_dashboard), base_dashboard: ref(row.base_dashboard), updated_on: raw(row.sys_updated_on) || null };
}

export async function listDashboards(sdk, { name, group, limit = 50, offset = 0 } = {}) {
  if (name !== undefined && bad(name)) throw errUsage('--name must be text with no ^ or line breaks.');
  if (group !== undefined && bad(group)) throw errUsage('--group must be a dashboard group name or sys_id, with no ^ or line breaks.');
  checkPage(limit, offset);
  const query = [name && `nameLIKE${name}`, group && (SYS_ID.test(group) ? `group=${group}` : `group.name=${group}`), 'ORDERBYname^ORDERBYsys_id'].filter(Boolean).join('^');
  const rows = await read(sdk, 'pa_dashboards', query, DASHBOARD_FIELDS, limit + 1, offset);
  const records = rows.slice(0, limit).map(dashboard);
  return { records, count: records.length, pagination: page(limit, offset, rows.length > limit) };
}

async function findDashboard(sdk, identifier) {
  if (bad(identifier)) throw errUsage('Give a dashboard name or 32-character sys_id, with no ^ or line breaks.');
  const id = identifier.toLowerCase(), bySysId = SYS_ID.test(id);
  const rows = await read(sdk, 'pa_dashboards', bySysId ? `sys_id=${id}` : `name=${identifier}^ORDERBYsys_id`, DASHBOARD_FIELDS, 6);
  if (!rows.length) throw errNotFound('Core UI dashboard', identifier);
  if (rows.length > 1) throw errUsage(`More than one Core UI dashboard is named ${identifier} (${rows.slice(0, 5).map(row => raw(row.sys_id)).join(', ')}${rows.length > 5 ? ', ...' : ''}). Give its sys_id.`);
  if (bySysId ? raw(rows[0].sys_id) !== id : raw(rows[0].name).toLowerCase() !== identifier.toLowerCase()) throw malformed(`asked for ${identifier}, got ${shown(rows[0].name) || raw(rows[0].sys_id)}`);
  return rows[0];
}

const owned = (table, rows, field, id) => {
  if (rows.some(row => raw(row[field]) !== id)) throw malformed(`a ${table} row belongs to another dashboard than ${id}`);
  return rows;
};

// A link row may name a homepage rather than a tab; only a tab sys_id that does not resolve is missing.
const tabOf = (tabs, id) => {
  const tab = id && tabs.find(t => raw(t.sys_id) === id);
  return tab ? { sys_id: id, name: shown(tab.name) || null, missing: false, page: ref(tab.page), canvas: ref(tab.canvas_page) } : { sys_id: id || null, name: null, missing: !!id, page: null, canvas: null };
};

export async function showDashboard(sdk, identifier) {
  const row = await findDashboard(sdk, identifier);
  const data = dashboard(row), id = data.sys_id;
  const links = owned('pa_m2m_dashboard_tabs', await read(sdk, 'pa_m2m_dashboard_tabs', `dashboard=${id}^ORDERBYorder^ORDERBYsys_id`, TAB_LINK_FIELDS, LINK_LIMIT + 1), 'dashboard', id);
  const tabs = (await readFor(sdk, 'pa_tabs', 'sys_id', links.slice(0, LINK_LIMIT).map(link => raw(link.tab)), TAB_FIELDS)).rows;
  const permissions = owned('pa_dashboards_permissions', await read(sdk, 'pa_dashboards_permissions', `dashboard=${id}^ORDERBYsys_id`, 'sys_id,dashboard,type,identity,user,group,role,read,write,delete', LINK_LIMIT + 1), 'dashboard', id);
  const sources = owned('pa_m2m_dashboard_sources', await read(sdk, 'pa_m2m_dashboard_sources', `dashboard=${id}^ORDERBYorder^ORDERBYsys_id`, 'sys_id,dashboard,breakdown_source,publisher,order', LINK_LIMIT + 1), 'dashboard', id);
  const bridges = owned('par_coreui_migration_bridge_dashboard', await read(sdk, 'par_coreui_migration_bridge_dashboard', `pa_dashboard=${id}^ORDERBYDESCsys_created_on^ORDERBYsys_id`, 'sys_id,pa_dashboard,par_dashboard,compatibility_mode,migration_type,active,is_last,sys_created_on', 21), 'pa_dashboard', id);
  const experience = data.experience_dashboard ? await existing(sdk, 'par_dashboard', [data.experience_dashboard.sys_id]) : new Set();
  return { ...data, experience_dashboard: data.experience_dashboard && { ...data.experience_dashboard, missing: !experience.has(data.experience_dashboard.sys_id) },
    tabs: links.slice(0, LINK_LIMIT).map(link => ({ link: raw(link.sys_id), order: raw(link.order) || null, home: flag(link.home), homepage: ref(link.homepage), ...tabOf(tabs, raw(link.tab)) })),
    permissions: permissions.slice(0, LINK_LIMIT).map(p => ({ sys_id: raw(p.sys_id), type: shown(p.type) || null, identity: shown(p.identity) || null,
      user: ref(p.user), group: ref(p.group), role: ref(p.role), read: flag(p.read), write: flag(p.write), delete: flag(p.delete) })),
    breakdown_sources: sources.slice(0, LINK_LIMIT).map(s => ({ sys_id: raw(s.sys_id), breakdown_source: ref(s.breakdown_source), publisher: ref(s.publisher), order: raw(s.order) || null })),
    migrations: bridges.slice(0, 20).map(b => ({ sys_id: raw(b.sys_id), par_dashboard: ref(b.par_dashboard), compatibility_mode: shown(b.compatibility_mode) || null,
      migration_type: shown(b.migration_type) || null, active: shown(b.active) || null, is_last: flag(b.is_last), created_on: raw(b.sys_created_on) || null })),
    more: { tabs: links.length > LINK_LIMIT, permissions: permissions.length > LINK_LIMIT, breakdown_sources: sources.length > LINK_LIMIT, migrations: bridges.length > 20 } };
}

// Dashboards holding each tab, by raw sys_id; a link to a dashboard not on the instance is kept and marked missing.
async function holders(sdk, tabIds) {
  const links = await readFor(sdk, 'pa_m2m_dashboard_tabs', 'tab', tabIds, TAB_LINK_FIELDS);
  const dashboards = links.rows.length ? (await readFor(sdk, 'pa_dashboards', 'sys_id', links.rows.map(link => raw(link.dashboard)), 'sys_id,name,active')).rows : [];
  const byTab = new Map(tabIds.map(id => [id, []]));
  for (const link of links.rows) {
    const dash = dashboards.find(d => raw(d.sys_id) === raw(link.dashboard));
    byTab.get(raw(link.tab))?.push({ sys_id: raw(link.dashboard) || null, name: dash ? shown(dash.name) || null : null, missing: !dash, order: raw(link.order) || null, home: flag(link.home) });
  }
  return { byTab, cut: links.cut };
}

export async function listTabs(sdk, { name, limit = 50, offset = 0 } = {}) {
  if (name !== undefined && bad(name)) throw errUsage('--name must be text with no ^ or line breaks.');
  checkPage(limit, offset);
  const rows = await read(sdk, 'pa_tabs', [name && `nameLIKE${name}`, 'ORDERBYname^ORDERBYsys_id'].filter(Boolean).join('^'), TAB_FIELDS, limit + 1, offset);
  const kept = rows.slice(0, limit);
  const held = await holders(sdk, kept.map(tab => raw(tab.sys_id)));
  const records = kept.map(tab => ({ sys_id: raw(tab.sys_id), name: shown(tab.name) || null, page: ref(tab.page), canvas: ref(tab.canvas_page), dashboards: held.byTab.get(raw(tab.sys_id)) }));
  return { records, count: records.length, held: records.filter(r => r.dashboards.some(d => !d.missing)).length, links_cut: held.cut, pagination: page(limit, offset, rows.length > limit) };
}

export const FINDINGS = {
  tab_link_missing_dashboard: 'Tab link row naming a dashboard not on the instance',
  tab_link_missing_tab: 'Tab link row naming a tab not on the instance',
  tab_link_missing_homepage: 'Tab link row naming a homepage not on the instance',
  source_missing_dashboard: 'Breakdown source row naming a dashboard not on the instance',
  permission_missing_dashboard: 'Permission row naming a dashboard not on the instance',
  tab_missing_page: 'Tab whose page is not on the instance',
  tab_missing_canvas: 'Tab whose canvas is not on the instance',
  unheld_tab: 'Tab no dashboard on the instance holds',
  missing_experience_dashboard: 'Dashboard naming a Platform Analytics dashboard not on the instance',
};

export async function auditDashboards(sdk, { limit = 2000 } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000) throw errUsage('--limit must be an integer from 1 to 10000.');
  const dashboards = await readAll(sdk, 'pa_dashboards', 'sys_id,name,experience_dashboard', limit);
  const tabs = await readAll(sdk, 'pa_tabs', TAB_FIELDS, limit);
  const links = await readAll(sdk, 'pa_m2m_dashboard_tabs', TAB_LINK_FIELDS, limit);
  const sources = await readAll(sdk, 'pa_m2m_dashboard_sources', 'sys_id,dashboard,breakdown_source', limit);
  const permissions = await readAll(sdk, 'pa_dashboards_permissions', 'sys_id,dashboard,identity', limit);
  const linked = rows => rows.map(r => raw(r.dashboard)).filter(Boolean);
  const dashIds = new Set(dashboards.rows.map(d => raw(d.sys_id))), tabIds = new Set(tabs.rows.map(t => raw(t.sys_id)));
  // A link may name a row past the --limit cut, so anything not read is looked up by sys_id before it is called missing.
  const lookUp = async (table, ids, known) => { const more = await existing(sdk, table, ids.filter(id => !known.has(id))); return id => known.has(id) || more.has(id); };
  const hasDashboard = await lookUp('pa_dashboards', [...linked(links.rows), ...linked(sources.rows), ...linked(permissions.rows)], dashIds);
  const hasTab = await lookUp('pa_tabs', links.rows.map(l => raw(l.tab)).filter(Boolean), tabIds);
  const hasPage = await lookUp('sys_portal_page', [...tabs.rows.map(t => raw(t.page)), ...links.rows.map(l => raw(l.homepage))].filter(Boolean), new Set());
  const hasCanvas = await lookUp('sys_grid_canvas', tabs.rows.map(t => raw(t.canvas_page)).filter(Boolean), new Set());
  const hasExperience = await lookUp('par_dashboard', dashboards.rows.map(d => raw(d.experience_dashboard)).filter(Boolean), new Set());
  const findings = [], add = (kind, row, detail) => findings.push({ kind, row, detail });
  const named = (r, field = 'name') => ({ sys_id: raw(r.sys_id), name: shown(r[field]) || null });
  for (const l of links.rows) {
    if (raw(l.dashboard) && !hasDashboard(raw(l.dashboard))) add('tab_link_missing_dashboard', named(l, 'tab'), `dashboard ${raw(l.dashboard)}`);
    if (raw(l.tab) && !hasTab(raw(l.tab))) add('tab_link_missing_tab', named(l, 'dashboard'), `tab ${raw(l.tab)}`);
    if (raw(l.homepage) && !hasPage(raw(l.homepage))) add('tab_link_missing_homepage', named(l, 'dashboard'), `homepage ${raw(l.homepage)}`);
  }
  for (const s of sources.rows) if (raw(s.dashboard) && !hasDashboard(raw(s.dashboard))) add('source_missing_dashboard', named(s, 'breakdown_source'), `dashboard ${raw(s.dashboard)}`);
  for (const p of permissions.rows) if (raw(p.dashboard) && !hasDashboard(raw(p.dashboard))) add('permission_missing_dashboard', named(p, 'identity'), `dashboard ${raw(p.dashboard)}`);
  for (const t of tabs.rows) {
    if (raw(t.page) && !hasPage(raw(t.page))) add('tab_missing_page', named(t), `page ${raw(t.page)}`);
    if (raw(t.canvas_page) && !hasCanvas(raw(t.canvas_page))) add('tab_missing_canvas', named(t), `canvas ${raw(t.canvas_page)}`);
    if (links.complete) {
      const mine = links.rows.filter(l => raw(l.tab) === raw(t.sys_id));
      if (!mine.some(l => hasDashboard(raw(l.dashboard)))) add('unheld_tab', named(t), mine.length ? `${mine.length} link row(s), every one naming a dashboard not on the instance` : 'no link row');
    }
  }
  for (const d of dashboards.rows) if (raw(d.experience_dashboard) && !hasExperience(raw(d.experience_dashboard))) add('missing_experience_dashboard', named(d), `Platform Analytics dashboard ${raw(d.experience_dashboard)}`);
  const counts = Object.fromEntries(Object.keys(FINDINGS).map(kind => [kind, findings.filter(f => f.kind === kind).length]));
  const all = [dashboards, tabs, links, sources, permissions];
  return { checked: { dashboards: dashboards.rows.length, tabs: tabs.rows.length, tab_links: links.rows.length, breakdown_sources: sources.rows.length, permissions: permissions.rows.length,
    complete: all.every(t => t.complete), tabs_checked_for_dashboard: links.complete }, counts, findings };
}

const label = r => r ? `${r.name || '(no name)'} [${r.sys_id}]` : '(none)';
const dashLine = d => `${label(d)}: ${d.active ? 'active' : 'inactive'}${d.group ? `, group ${d.group.name || d.group.sys_id}` : ''}${d.experience_dashboard ? `; migrated to ${label(d.experience_dashboard)}` : ''}`;
const holderList = ds => ds.length ? ds.map(d => d.missing ? `missing dashboard ${d.sys_id}` : label(d)).join(', ') : 'no dashboard';
const rights = p => ['read', 'write', 'delete'].filter(k => p[k]).join('/') || 'no rights';

export function formatDashboards(data, mode) {
  if (mode === 'show') {
    const d = data;
    return ['Core UI dashboard (read-only)', dashLine(d),
      ...(d.experience_dashboard?.missing ? ['  The Platform Analytics dashboard it names is not on the instance.'] : []),
      `  Tabs: ${d.tabs.length ? '' : '(none)'}`.trimEnd(),
      ...d.tabs.map(t => `    ${t.order ?? '-'} ${t.missing ? `missing tab ${t.sys_id}` : t.sys_id ? `${label(t)}, page ${label(t.page)}${t.canvas ? `, canvas ${label(t.canvas)}` : ''}` : 'no tab'}${t.homepage ? `, homepage ${label(t.homepage)}` : ''}${t.home ? ', home' : ''}`),
      `  Permissions: ${d.permissions.length ? '' : '(none)'}`.trimEnd(),
      ...d.permissions.map(p => `    ${p.identity || label(p.user || p.group || p.role)} (${p.type || 'no type'}): ${rights(p)}`),
      `  Breakdown sources: ${d.breakdown_sources.length ? '' : '(none)'}`.trimEnd(),
      ...d.breakdown_sources.map(s => `    ${s.order ?? '-'} ${label(s.breakdown_source)}${s.publisher ? ` via ${label(s.publisher)}` : ''}`),
      `  Migration: ${d.migrations.length ? '' : 'no bridge row'}`.trimEnd(),
      ...d.migrations.map(m => `    ${m.created_on || '?'} ${m.migration_type || '?'} to ${label(m.par_dashboard)}${m.is_last ? ', latest' : ''}${m.compatibility_mode ? `; compatibility mode ${m.compatibility_mode}` : ''}; active experience ${m.active || 'not activated'}`),
      `  Updated ${d.updated_on || 'unknown'} (UTC)`].join('\n');
  }
  if (mode === 'tabs') {
    const lines = ['Core UI dashboard tabs (read-only)', ...data.records.map(t => `  ${label(t)}: page ${label(t.page)}${t.canvas ? `, canvas ${label(t.canvas)}` : ''}; on ${holderList(t.dashboards)}`)];
    if (!data.count) lines.push('No tabs on this page.');
    lines.push(`${data.held} of ${data.count} tab(s) held by a dashboard on the instance${data.links_cut ? '; more link rows than jsn reads, so the list is cut' : ''}.${data.pagination.has_more ? ` More tabs: --offset ${data.pagination.next_offset}.` : ''}`);
    return lines.join('\n');
  }
  if (mode === 'audit') {
    const c = data.checked;
    const lines = [`Core UI dashboard audit (read-only): ${c.dashboards} dashboard(s), ${c.tabs} tab(s), ${c.tab_links} tab link(s), ${c.breakdown_sources} breakdown source(s) and ${c.permissions} permission(s) checked${c.complete ? '' : `; a read was cut at --limit, so this is not every row${c.tabs_checked_for_dashboard ? '' : ' and tabs were not checked for a dashboard'}`}.`];
    for (const [kind, text] of Object.entries(FINDINGS)) {
      const found = data.findings.filter(f => f.kind === kind);
      if (found.length) lines.push(`${text}: ${found.length}`, ...found.map(f => `  ${label(f.row)}: ${f.detail}`));
    }
    if (!data.findings.length) lines.push('No findings.');
    return lines.join('\n');
  }
  const lines = ['Core UI dashboards (read-only)', ...data.records.map(d => `  ${dashLine(d)}`)];
  if (!data.count) lines.push(data.pagination.offset ? 'No dashboards on this page.' : 'No Core UI dashboards on this instance.');
  lines.push(`Page: ${data.count} dashboard(s), offset ${data.pagination.offset}${data.pagination.has_more ? `; more available, next offset ${data.pagination.next_offset}` : ''}.`);
  return lines.join('\n');
}
