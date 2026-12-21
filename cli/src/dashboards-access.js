import { errUsage, errNotFound, errAmbiguous } from './errors.js';
import { read, raw, text, ref, isSysId, mismatch, resolveDashboard, showDashboard, decodeWidgetProps, decodeFilterProps } from './dashboards.js';

// Who can open a Platform Analytics dashboard, what its filters narrow, and what is broken across
// dashboards. Access follows the platform's model (pa-dashboard-roles): par_dashboard_permission
// rows, one user, group or role each, grant read, write and share, an owner row grants all three,
// and admin or dashboard_admin can open, edit and share any dashboard.
const PERMISSION = 'par_dashboard_permission';
const PERMISSION_FIELDS = 'sys_id,dashboard,user,group,role,can_read,can_write,can_share,owner';
const ADMIN_ROLES = ['admin', 'dashboard_admin'];
const MAX_ROWS = 500;
const yes = value => raw(value) === 'true';

const subjectOf = row => {
  for (const type of ['user', 'group', 'role']) if (raw(row[type])) return { type, sys_id: raw(row[type]), name: text(row[type]) === raw(row[type]) ? null : text(row[type]) || null };
  return null;
};

export function permissionRow(row) {
  const owner = yes(row.owner);
  return { sys_id: raw(row.sys_id), subject: subjectOf(row), owner, read: owner || yes(row.can_read) || yes(row.can_write), write: owner || yes(row.can_write), share: owner || yes(row.can_share) };
}

// Reads every matching row or refuses. rows.hidden counts matching rows that ACLs kept from this
// profile: the Table API drops them from the page without an error, so absence is not proof.
export async function bounded(sdk, table, query, limit, fieldList) {
  const meta = {};
  const rows = await read(sdk, table, query, limit + 1, 0, fieldList, meta);
  if (rows.length > limit) throw errUsage(`More than ${limit} ${table} rows match ${query.split('^')[0]}; this command reads at most ${limit}.`);
  rows.hidden = Number.isSafeInteger(meta.total) && meta.total > rows.length ? meta.total - rows.length : 0;
  return rows;
}

export function userArg(identifier) {
  const value = String(identifier ?? '').trim();
  if (!value || /[\^\r\n,]/.test(value)) throw errUsage('--user must be a user name or sys_id, without ^, a comma or a line break.');
  return value;
}

export async function resolveUser(sdk, value) {
  const rows = await read(sdk, 'sys_user', isSysId(value) ? `sys_id=${value}` : `user_name=${value}`, 2, 0, 'sys_id,user_name,name,active');
  if (!rows.length) throw errNotFound('user', value);
  if (rows.length > 1) throw errAmbiguous(`users named "${value}"`, rows.map(row => `${raw(row.sys_id)} ${text(row.user_name)}`));
  if (isSysId(value) && raw(rows[0].sys_id) !== value.toLowerCase()) throw mismatch('sys_user', 'sys_id', value);
  return rows[0];
}

// The user's roles (inherited ones included, as sys_user_has_role lists them) and groups, by raw sys_id.
export async function membership(sdk, user, adminRoles = ADMIN_ROLES) {
  const id = raw(user.sys_id);
  const roles = await bounded(sdk, 'sys_user_has_role', `user=${id}^state=active`, 2000, 'sys_id,user,role');
  const groups = await bounded(sdk, 'sys_user_grmember', `user=${id}`, 1000, 'sys_id,user,group');
  if ([...roles, ...groups].some(row => raw(row.user) !== id)) throw mismatch('sys_user_has_role or sys_user_grmember', 'user', id);
  const admins = await read(sdk, 'sys_user_role', `nameIN${adminRoles.join(',')}`, adminRoles.length + 1, 0, 'sys_id,name');
  const roleIds = new Set(roles.map(row => raw(row.role)));
  return { roleIds, groupIds: new Set(groups.map(row => raw(row.group))), admin: admins.filter(row => roleIds.has(raw(row.sys_id))).map(row => text(row.name)).sort()[0] || null };
}

export function verdict(rows, member) {
  const matched = rows.filter(row => row.subject && (row.subject.type === 'user' ? row.subject.sys_id === member.userId : row.subject.type === 'group' ? member.groupIds.has(row.subject.sys_id) : member.roleIds.has(row.subject.sys_id)));
  const right = key => member.admin ? `role ${member.admin}` : matched.find(row => row[key]) ? `row ${matched.find(row => row[key]).sys_id}` : null;
  return { admin_role: member.admin, matched: matched.map(row => row.sys_id), read: Boolean(right('read')), write: Boolean(right('write')), share: Boolean(right('share')), owner: matched.some(row => row.owner), why: { read: right('read'), write: right('write'), share: right('share') } };
}

export async function dashboardAccess(sdk, identifier, { user } = {}) {
  const who = user === undefined ? undefined : userArg(user);
  const dashboard = await resolveDashboard(sdk, identifier);
  const id = raw(dashboard.sys_id);
  const permissionRows = await bounded(sdk, PERMISSION, `dashboard=${id}^ORDERBYsys_id`, MAX_ROWS, PERMISSION_FIELDS);
  if (permissionRows.some(row => raw(row.dashboard) !== id)) throw mismatch(PERMISSION, 'dashboard', id);
  const visibility = await bounded(sdk, 'par_dashboard_visibility', `dashboard=${id}^ORDERBYsys_id`, 100, 'sys_id,dashboard,experience');
  if (visibility.some(row => raw(row.dashboard) !== id)) throw mismatch('par_dashboard_visibility', 'dashboard', id);
  const rows = permissionRows.map(permissionRow);
  const data = {
    dashboard: { sys_id: id, name: text(dashboard.name), active: yes(dashboard.active), scope: ref(dashboard.sys_scope) },
    rows, experiences: visibility.map(row => ref(row.experience)).filter(Boolean),
    hidden_rows: permissionRows.hidden,
    // Unknown (null) when ACLs hide rows from this profile and none it can read grants read.
    admins_only: rows.some(row => row.subject && row.read) ? false : permissionRows.hidden ? null : true,
  };
  if (who !== undefined) {
    const found = await resolveUser(sdk, who);
    const member = await membership(sdk, found);
    data.user = { sys_id: raw(found.sys_id), user_name: text(found.user_name), active: yes(found.active), ...verdict(rows, { ...member, userId: raw(found.sys_id) }) };
  }
  return data;
}

export const subjectLine = subject => subject ? `${subject.type} ${subject.name ?? `${subject.sys_id} (not found)`}` : 'no user, group or role';
export const rights = row => ['read', 'write', 'share'].filter(key => row[key]).join(', ') || 'nothing';

export function formatAccess(data) {
  const d = data.dashboard;
  const lines = [`${d.name} [${d.sys_id}]${d.active ? '' : ' (inactive)'}`];
  lines.push(data.rows.length ? 'Permission rows:' : 'No permission rows.');
  for (const row of data.rows) lines.push(`  ${subjectLine(row.subject)}: ${row.owner ? 'owner (read, write, share)' : rights(row)} [${row.sys_id}]`);
  if (data.hidden_rows) lines.push(`${data.hidden_rows} more permission row(s) are hidden from this profile by ACLs, so this list is incomplete.`);
  if (data.admins_only) lines.push('No row grants read, so only admin and dashboard_admin can open it.');
  else if (data.admins_only === false) lines.push('admin and dashboard_admin can also open, edit and share it.');
  lines.push(data.experiences.length ? `Shown in: ${data.experiences.map(item => item.name || item.sys_id).join(', ')}` : 'Not added to any experience; it is reached from the dashboard library.');
  if (data.user) {
    const u = data.user;
    lines.push('', `${u.user_name}${u.active ? '' : ' (inactive)'}:`);
    for (const key of ['read', 'write', 'share']) lines.push(`  ${key}: ${u[key] ? `yes, by ${u.why[key]}` : data.hidden_rows ? 'not by any row this profile can read' : 'no'}`);
    if (!u.matched.length && !u.admin_role) lines.push('  No permission row names this user, their groups or their roles.');
  }
  return lines.join('\n');
}

// Breakdowns of the indicators a dashboard reads, so a breakdown filter can be matched to them.
async function indicatorBreakdowns(sdk, indicators) {
  const map = new Map();
  for (let at = 0; at < indicators.length; at += 100) {
    const chunk = indicators.slice(at, at + 100);
    for (const row of await bounded(sdk, 'pa_indicator_breakdowns', `indicatorIN${chunk.join(',')}`, 5000, 'sys_id,indicator,breakdown')) {
      if (!map.has(raw(row.indicator))) map.set(raw(row.indicator), new Set());
      map.get(raw(row.indicator)).add(raw(row.breakdown));
    }
  }
  return map;
}

// Which widgets a filter target narrows: table widgets reading the target's table, indicator
// widgets whose indicator has the target's breakdown; a widget that ignores filters is never one.
export function appliesTo(target, widgets, breakdowns) {
  return widgets.filter(widget => widget.follows_filters !== false && widget.reads.some(item => target.breakdown
    ? item.source === 'indicator' && breakdowns.get(item.indicator)?.has(target.breakdown)
    : item.source !== 'indicator' && target.table && item.table === target.table));
}

export function filterReport(board, breakdowns) {
  const readers = board.widgets.filter(widget => !widget.filter && widget.reads.length);
  const label = widget => ({ sys_id: widget.sys_id, title: widget.title || widget.name || null, tab: widget.tab });
  return board.widgets.filter(widget => widget.filter || widget.filters.length).map(widget => {
    const targets = widget.filters.map(target => ({ ...target, applies_to: appliesTo(target, readers, breakdowns).map(label) }));
    return { widget: label(widget), name: widget.filter?.name || widget.title || '', kind: widget.filter?.kind || '', source: widget.filter?.source || null, library_filter: widget.saved_visualization, targets, applies_to_nothing: !targets.some(target => target.applies_to.length) };
  });
}

export async function dashboardFilters(sdk, identifier) {
  const board = await showDashboard(sdk, identifier, { widgets: 500 });
  if (board.pagination.has_more) throw errUsage(`Dashboard ${board.dashboard.sys_id} has more than 500 widgets; filters cannot be matched to all of them.`);
  const indicators = [...new Set(board.widgets.flatMap(widget => widget.reads.filter(item => item.source === 'indicator' && isSysId(String(item.indicator))).map(item => item.indicator)))];
  const filters = filterReport(board, await indicatorBreakdowns(sdk, indicators));
  const saved = await bounded(sdk, 'par_dashboard_filter', `dashboard=${board.dashboard.sys_id}^ORDERBYname`, 100, 'sys_id,dashboard,name,description,filters');
  return { dashboard: board.dashboard, filters, saved_filters: saved.map(row => ({ sys_id: raw(row.sys_id), name: text(row.name), description: text(row.description), filters: raw(row.filters) })) };
}

export function formatFilters(data) {
  const lines = [`${data.dashboard.name} [${data.dashboard.sys_id}]: ${data.filters.length} filter(s)`];
  for (const filter of data.filters) {
    const source = filter.source?.breakdown ? `breakdown ${filter.source.name || filter.source.breakdown}` : filter.source?.table ? `${filter.source.table}.${filter.source.field}` : 'unknown source';
    lines.push('', `${filter.name || '(unnamed)'} [${filter.widget.sys_id}]${filter.widget.tab ? ` on tab ${filter.widget.tab}` : ''}: ${filter.kind || 'filter'} of ${source}${filter.library_filter ? ` (library filter ${filter.library_filter.name || filter.library_filter.sys_id})` : ''}`);
    for (const target of filter.targets) {
      const where = target.breakdown ? `breakdown ${target.breakdown}` : `${target.table}.${target.field}`;
      lines.push(`  ${where}: ${target.applies_to.length ? target.applies_to.map(item => item.title || item.sys_id).join(', ') : 'no widget'}`);
    }
    if (filter.applies_to_nothing) lines.push('  Applies to no widget on this dashboard.');
  }
  for (const saved of data.saved_filters) lines.push('', `Saved filter "${saved.name}" [${saved.sys_id}]`);
  return lines.join('\n');
}

// ---- audit ----

// The rows that exist among values, keyed by field. found.hidden counts rows ACLs kept back, in
// which case a value missing from the map may exist and is not reported as missing.
async function existing(sdk, table, field, values, fieldList = `sys_id,${field}`) {
  const found = new Map();
  found.hidden = 0;
  const list = [...new Set(values)].filter(Boolean);
  for (let at = 0; at < list.length; at += 100) {
    const chunk = list.slice(at, at + 100), meta = {};
    const rows = await read(sdk, table, `${field}IN${chunk.join(',')}`, chunk.length + 1, 0, fieldList, meta);
    for (const row of rows) found.set(raw(row[field]), row);
    if (Number.isSafeInteger(meta.total) && meta.total > rows.length) found.hidden += meta.total - rows.length;
  }
  return found;
}
const parseJson = json => { try { const value = JSON.parse(json || ''); return value && typeof value === 'object' && !Array.isArray(value) ? value : null; } catch { return null; } };
const absent = (map, key) => !map.hidden && !map.has(key);

// A canvas with no layout copy at all (as the Fluent Dashboard API leaves it) is laid out from its
// widget rows; only a copy that exists and disagrees with the rows is a finding.
function layoutFinding(canvas, own) {
  if (!raw(canvas.layout).trim()) return null;
  let layout;
  try { layout = JSON.parse(raw(canvas.layout)); } catch { /* reported */ }
  if (!Array.isArray(layout)) return 'layout is not a JSON list';
  const listed = layout.map(item => String(item?.sys_id ?? ''));
  const layoutOnly = listed.filter(id => !own.includes(id)), rowsOnly = own.filter(id => !listed.includes(id));
  return layoutOnly.length || rowsOnly.length ? `layout copy and widget rows disagree: layout only ${layoutOnly.join(', ') || '-'}; rows only ${rowsOnly.join(', ') || '-'}` : null;
}

export async function auditDashboards(sdk, { query = '', limit = 50, offset = 0 } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw errUsage('--limit must be an integer from 1 to 100.');
  if (!Number.isSafeInteger(offset) || offset < 0) throw errUsage('--offset must be a nonnegative integer.');
  const page = await read(sdk, 'par_dashboard', [query, 'ORDERBYname', 'ORDERBYsys_id'].filter(Boolean).join('^'), limit + 1, offset, 'sys_id,name,active');
  const dashboards = page.slice(0, limit);
  const ids = dashboards.map(row => raw(row.sys_id));
  const findings = [], hidden = {};
  const add = (dashboard, kind, detail, extra = {}) => findings.push({ dashboard: { sys_id: raw(dashboard.sys_id), name: text(dashboard.name) }, kind, detail, ...extra });
  if (ids.length) {
    const tabs = await bounded(sdk, 'par_dashboard_tab', `dashboardIN${ids.join(',')}`, 2000, 'sys_id,dashboard,name');
    const canvases = await bounded(sdk, 'par_dashboard_canvas', `dashboardIN${ids.join(',')}`, 2000, 'sys_id,dashboard,dashboard_tab,layout');
    if (canvases.some(row => !ids.includes(raw(row.dashboard)))) throw mismatch('par_dashboard_canvas', 'dashboard', 'one of the dashboards read');
    const widgetRows = [];
    const canvasIds = canvases.map(row => raw(row.sys_id));
    for (let at = 0; at < canvasIds.length; at += 100) widgetRows.push(...await bounded(sdk, 'par_dashboard_widget', `canvasIN${canvasIds.slice(at, at + 100).join(',')}`, 5000, 'sys_id,canvas,name,component,stored_component,component_props'));
    if (widgetRows.some(row => !canvasIds.includes(raw(row.canvas)))) throw mismatch('par_dashboard_widget', 'canvas', 'one of the canvases read');
    const permissionRows = await bounded(sdk, PERMISSION, `dashboardIN${ids.join(',')}`, 5000, PERMISSION_FIELDS);
    const permissions = permissionRows.map(row => ({ ...permissionRow(row), dashboard: raw(row.dashboard) }));
    permissions.hidden = permissionRows.hidden;

    const library = await existing(sdk, 'par_component', 'sys_id', widgetRows.map(row => raw(row.stored_component)), 'sys_id,properties');
    const components = await existing(sdk, 'sys_ux_macroponent', 'sys_id', widgetRows.map(row => raw(row.component)));
    const canvasOf = new Map(canvases.map(row => [raw(row.sys_id), row]));
    const tabName = new Map(tabs.map(row => [raw(row.sys_id), text(row.name)]));
    const widgets = widgetRows.map(row => {
      const decoded = decodeWidgetProps(raw(row.component_props));
      const stored = library.get(raw(row.stored_component));
      const fromLibrary = !decoded.reads.length && stored ? decodeWidgetProps(raw(stored.properties)) : null;
      const filter = decodeFilterProps(raw(row.component_props)) || (stored ? decodeFilterProps(raw(stored.properties)) : null);
      const own = parseJson(raw(row.component_props));
      const canvas = canvasOf.get(raw(row.canvas));
      return { row, sys_id: raw(row.sys_id), title: decoded.title || text(row.name) || null, dashboard: raw(canvas.dashboard), tab: tabName.get(raw(canvas.dashboard_tab)) ?? null, filter,
        reads: fromLibrary?.reads.length ? fromLibrary.reads : decoded.reads, filters: decoded.filters.length || !stored ? decoded.filters : decodeWidgetProps(raw(stored.properties)).filters,
        follows_filters: (own && 'followFilters' in own ? own : stored ? parseJson(raw(stored.properties)) || {} : {}).followFilters !== false };
    });
    const tables = await existing(sdk, 'sys_db_object', 'name', widgets.flatMap(widget => widget.reads.filter(item => item.source !== 'indicator').map(item => item.table)).filter(name => /^[a-z0-9_$]+$/i.test(name || '')));
    const indicatorIds = widgets.flatMap(widget => widget.reads.filter(item => item.source === 'indicator').map(item => String(item.indicator))).filter(isSysId);
    const indicators = await existing(sdk, 'pa_indicators', 'sys_id', indicatorIds);
    const breakdowns = await indicatorBreakdowns(sdk, [...indicators.keys()]);
    const subjects = {};
    for (const type of ['user', 'group', 'role']) {
      subjects[type] = await existing(sdk, { user: 'sys_user', group: 'sys_user_group', role: 'sys_user_role' }[type], 'sys_id', permissions.filter(row => row.subject?.type === type).map(row => row.subject.sys_id), type === 'role' ? 'sys_id' : 'sys_id,active');
    }

    // Lookups ACLs trimmed: their absences are not reported, and the count says how many rows were kept back.
    for (const [table, map] of [[PERMISSION, permissions], ['par_component', library], ['sys_ux_macroponent', components], ['sys_db_object', tables], ['pa_indicators', indicators], ['sys_user', subjects.user], ['sys_user_group', subjects.group], ['sys_user_role', subjects.role]]) if (map.hidden) hidden[table] = map.hidden;
    for (const dashboard of dashboards) {
      const id = raw(dashboard.sys_id);
      const mine = widgets.filter(widget => widget.dashboard === id);
      const where = widget => ({ widget: { sys_id: widget.sys_id, title: widget.title, tab: widget.tab } });
      for (const widget of mine) {
        const stored = raw(widget.row.stored_component), component = raw(widget.row.component);
        if (stored && absent(library, stored)) add(dashboard, 'missing_visualization', `library component ${stored} does not exist`, where(widget));
        if (component && absent(components, component)) add(dashboard, 'missing_component', `component ${component} does not exist`, where(widget));
        for (const item of widget.reads) {
          if (item.source === 'indicator' && !item.indicator) add(dashboard, 'missing_indicator', 'an indicator source names no indicator', where(widget));
          else if (item.source === 'indicator' && absent(indicators, String(item.indicator))) add(dashboard, 'missing_indicator', `indicator ${item.indicator} does not exist`, where(widget));
          if (item.source !== 'indicator' && item.table && absent(tables, item.table)) add(dashboard, 'missing_table', `table ${item.table} does not exist`, where(widget));
        }
        if (widget.filter || widget.filters.length) {
          const readers = mine.filter(other => !other.filter && other.reads.length);
          if (widget.filters.length && !widget.filters.some(target => appliesTo(target, readers, breakdowns).length)) add(dashboard, 'filter_applies_to_nothing', `filter "${widget.filter?.name || widget.title || ''}" narrows ${widget.filters.length} target(s), none read by a widget that follows filters`, where(widget));
        }
      }
      for (const canvas of canvases.filter(row => raw(row.dashboard) === id)) {
        const problem = layoutFinding(canvas, mine.filter(widget => raw(widget.row.canvas) === raw(canvas.sys_id)).map(widget => widget.sys_id));
        if (problem) add(dashboard, 'layout_mismatch', problem, { canvas: raw(canvas.sys_id) });
      }
      const rows = permissions.filter(row => row.dashboard === id);
      if (yes(dashboard.active) && !permissions.hidden && !rows.some(row => row.subject && row.read)) add(dashboard, 'admins_only', 'no permission row grants read, so only admin and dashboard_admin can open it');
      for (const row of rows) {
        const subject = row.subject && subjects[row.subject.type].get(row.subject.sys_id);
        if (!row.subject) add(dashboard, 'permission_without_subject', `permission ${row.sys_id} names no user, group or role`, { permission: row.sys_id });
        else if (absent(subjects[row.subject.type], row.subject.sys_id)) add(dashboard, 'permission_subject_missing', `permission ${row.sys_id} names ${row.subject.type} ${row.subject.sys_id}, which does not exist`, { permission: row.sys_id });
        else if (subject && row.subject.type !== 'role' && !yes(subject.active)) add(dashboard, 'permission_subject_inactive', `permission ${row.sys_id} names inactive ${row.subject.type} ${row.subject.name || row.subject.sys_id}`, { permission: row.sys_id });
      }
    }
  }
  const hasMore = page.length > limit;
  const counts = findings.reduce((acc, item) => ({ ...acc, [item.kind]: (acc[item.kind] || 0) + 1 }), {});
  return { checked: dashboards.length, finding_count: findings.length, counts, findings, hidden_rows: hidden, pagination: { limit, offset, has_more: hasMore, next_offset: hasMore ? offset + limit : null } };
}

export function formatAudit(data) {
  const lines = [`Checked ${data.checked} dashboard(s): ${data.finding_count} finding(s).`];
  const kept = Object.entries(data.hidden_rows || {});
  if (kept.length) lines.push(`ACLs hid rows from this profile (${kept.map(([table, n]) => `${table} ${n}`).join(', ')}), so nothing is reported missing from those tables and admin-only dashboards are not judged.`);
  let last = null;
  for (const item of data.findings) {
    if (item.dashboard.sys_id !== last) { lines.push('', `${item.dashboard.name} [${item.dashboard.sys_id}]`); last = item.dashboard.sys_id; }
    lines.push(`  ${item.kind}: ${item.detail}${item.widget ? ` (widget ${item.widget.title || item.widget.sys_id}${item.widget.tab ? `, tab ${item.widget.tab}` : ''})` : ''}`);
  }
  if (data.pagination.has_more) lines.push('', `More dashboards: --offset ${data.pagination.next_offset}`);
  return lines.join('\n');
}
