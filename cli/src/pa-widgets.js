// Legacy Performance Analytics widgets (pa_widgets), read-only: what each shows, where it sits and what the
// Core UI to Platform Analytics migration made of it. A widget sits on a Core UI page as a sys_portal section whose
// sys_id preference holds the widget's sys_id; the page is a homepage or a dashboard tab's page (pa_tabs.page).
// Every join uses raw sys_ids; display values are labels only.
import { AppError, CodeAPI, errNotFound, errUsage } from './errors.js';

export const SYS_ID = /^[0-9a-f]{32}$/;
export const TYPES = ['score', 'time', 'breakdown', 'list', 'pivot', 'process', 'text'];
const VISUALIZATION = /^[a-z][a-z_]{0,39}$/;
const CHUNK = 100;
const LINK_LIMIT = 200;
const PAGE = 500;
const raw = value => value && typeof value === 'object' ? String(value.value ?? '') : String(value ?? '');
const shown = value => value && typeof value === 'object' ? String(value.display_value ?? value.value ?? '') : String(value ?? '');
const ref = value => raw(value) ? { sys_id: raw(value), name: shown(value) || null } : null;
const malformed = detail => new AppError(CodeAPI, `Malformed widget response: ${detail}.`);
const bad = value => typeof value !== 'string' || !value.trim() || /[\^\p{Cc}]/u.test(value);
const chunks = ids => Array.from({ length: Math.ceil(ids.length / CHUNK) }, (_, i) => ids.slice(i * CHUNK, (i + 1) * CHUNK));
const unique = ids => [...new Set(ids.filter(id => SYS_ID.test(id)))];

const LIST_FIELDS = 'sys_id,name,type,visualization,indicator,breakdown,breakdown_level2,tag,is_compare_chart,related_dashboards,sys_scope';
export const WIDGET_FIELDS = { list: LIST_FIELDS, show: `${LIST_FIELDS},description,element,aggregate,period,elements_filter,no_bulk_migration,sys_updated_on` };

export async function read(sdk, table, query, fields, limit, offset = 0) {
  const rows = await sdk.listStrict(table, new URLSearchParams({ sysparm_query: query, sysparm_fields: fields, sysparm_display_value: 'all', sysparm_limit: String(limit), sysparm_offset: String(offset) }));
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row) || !SYS_ID.test(raw(row.sys_id)))) throw malformed(`expected ${table} rows with sys_ids`);
  return rows;
}

// Rows for many parents, CHUNK ids to a request, each request cut at `cap`. `cut` names the ids whose rows may be partial.
async function readFor(sdk, table, field, ids, fields, { cap = LINK_LIMIT, extra = '' } = {}) {
  const rows = [], cut = new Set();
  for (const part of chunks(ids)) {
    const got = await read(sdk, table, `${field}IN${part.join(',')}${extra}^ORDERBYsys_id`, fields, cap + 1);
    if (got.some(row => !part.includes(raw(row[field])))) throw malformed(`a ${table} row names a ${field} that was not asked for`);
    if (got.length > cap) part.forEach(id => cut.add(id));
    rows.push(...got.slice(0, cap));
  }
  return { rows, cut };
}

// The platform's own gate for its Migrate PA Widget action (MigrateDashboardAjax.paWidgetMigrationCondition).
const NOT_MIGRATED_TYPES = { process: 'Workbench (process)', text: 'text' };
const NOT_MIGRATED_VIS = ['treemap', 'funnel', 'hist', 'tbox', 'control', 'pyramid', 'spider', 'relative'];
export function notMigratedBecause(widget) {
  if (NOT_MIGRATED_TYPES[widget.type]) return `the platform does not migrate ${NOT_MIGRATED_TYPES[widget.type]} widgets`;
  if (NOT_MIGRATED_VIS.includes(widget.visualization)) return `the platform does not migrate ${widget.visualization_label || widget.visualization} widgets`;
  if (widget.type === 'time' && widget.compare_chart) return 'the platform does not migrate previous period charts';
  return null;
}

export function summary(row) {
  const count = raw(row.related_dashboards);
  const widget = { sys_id: raw(row.sys_id), name: raw(row.name), type: raw(row.type) || null, type_label: shown(row.type) || null,
    visualization: raw(row.visualization) || null, visualization_label: shown(row.visualization) || null,
    indicator: ref(row.indicator), indicator_group: ref(row.tag), breakdown: ref(row.breakdown), breakdown_level2: ref(row.breakdown_level2),
    compare_chart: raw(row.is_compare_chart) === 'true', dashboard_count: /^\d+$/.test(count) ? Number(count) : null, scope: ref(row.sys_scope) };
  const because = notMigratedBecause(widget);
  return { ...widget, migratable: !because, not_migrated_because: because };
}

function checkPage(limit, offset, max = 200) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > max) throw errUsage(`--limit must be an integer from 1 to ${max}.`);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > Number.MAX_SAFE_INTEGER - max - 1) throw errUsage('--offset must be a nonnegative safe integer.');
}

export async function listWidgets(sdk, { type, visualization, indicator, name, limit = 50, offset = 0 } = {}) {
  if (type !== undefined && !TYPES.includes(type)) throw errUsage(`--type must be one of ${TYPES.join(', ')}.`);
  if (visualization !== undefined && (typeof visualization !== 'string' || !VISUALIZATION.test(visualization))) throw errUsage('--visualization must be a visualization value such as line, column, latest or scorecard.');
  if (indicator !== undefined && bad(indicator)) throw errUsage('--indicator must be an indicator name or sys_id, with no ^ or line breaks.');
  if (name !== undefined && bad(name)) throw errUsage('--name must be text with no ^ or line breaks.');
  checkPage(limit, offset);
  const query = [type && `type=${type}`, visualization && `visualization=${visualization}`, indicator && (SYS_ID.test(indicator) ? `indicator=${indicator}` : `indicator.name=${indicator}`),
    name && `nameLIKE${name}`, 'ORDERBYname^ORDERBYsys_id'].filter(Boolean).join('^');
  const rows = await read(sdk, 'pa_widgets', query, WIDGET_FIELDS.list, limit + 1, offset);
  const records = rows.slice(0, limit).map(summary);
  const hasMore = rows.length > limit;
  return { records, count: records.length, pagination: { limit, offset, has_more: hasMore, next_offset: hasMore ? offset + limit : null } };
}

export async function findWidget(sdk, identifier, fields = WIDGET_FIELDS.show) {
  if (bad(identifier)) throw errUsage('Give a widget name or 32-character sys_id, with no ^ or line breaks.');
  const bySysId = SYS_ID.test(identifier.toLowerCase());
  const rows = await read(sdk, 'pa_widgets', bySysId ? `sys_id=${identifier.toLowerCase()}` : `name=${identifier}^ORDERBYsys_id`, fields, 6);
  if (!rows.length) throw errNotFound('PA widget', identifier);
  if (rows.length > 1) throw errUsage(`More than one widget is named ${identifier} (${rows.slice(0, 5).map(row => raw(row.sys_id)).join(', ')}${rows.length > 5 ? ', ...' : ''}). Give its sys_id.`);
  if (bySysId ? raw(rows[0].sys_id) !== identifier.toLowerCase() : raw(rows[0].name).toLowerCase() !== identifier.toLowerCase()) throw malformed(`asked for ${identifier}, got ${raw(rows[0].name) || raw(rows[0].sys_id)}`);
  return rows[0];
}

// Where widgets sit: each placement's page, whether that page is a dashboard tab or a homepage, and the dashboards
// holding the tab. A dashboard link whose dashboard is not on the instance is kept and marked missing.
export async function placements(sdk, widgetIds) {
  const ids = unique(widgetIds);
  const prefs = await readFor(sdk, 'sys_portal_preferences', 'value', ids, 'sys_id,value,portal_section,portal_section.page', { cap: 1000, extra: '^name=sys_id' });
  const pageIds = unique(prefs.rows.map(row => raw(row['portal_section.page'])));
  const pages = pageIds.length ? (await readFor(sdk, 'sys_portal_page', 'sys_id', pageIds, 'sys_id,title,view,user')).rows : [];
  const tabs = pageIds.length ? (await readFor(sdk, 'pa_tabs', 'page', pageIds, 'sys_id,name,page,canvas_page')).rows : [];
  const tabIds = unique(tabs.map(tab => raw(tab.sys_id)));
  const links = tabIds.length ? (await readFor(sdk, 'pa_m2m_dashboard_tabs', 'tab', tabIds, 'sys_id,dashboard,tab,order')).rows : [];
  const dashIds = unique(links.map(link => raw(link.dashboard)));
  const dashboards = dashIds.length ? (await readFor(sdk, 'pa_dashboards', 'sys_id', dashIds, 'sys_id,name,active')).rows : [];
  const page = id => {
    const row = pages.find(p => raw(p.sys_id) === id);
    const onTabs = tabs.filter(tab => raw(tab.page) === id).map(tab => ({ tab: { sys_id: raw(tab.sys_id), name: raw(tab.name) || null }, canvas: ref(tab.canvas_page),
      dashboards: links.filter(link => raw(link.tab) === raw(tab.sys_id)).map(link => {
        const dash = dashboards.find(d => raw(d.sys_id) === raw(link.dashboard));
        return { sys_id: raw(link.dashboard), name: dash ? raw(dash.name) || null : null, missing: !dash };
      }) }));
    return { page: { sys_id: id, title: row ? raw(row.title) || null : null, readable: !!row }, kind: onTabs.length ? 'dashboard_tab' : 'homepage', view: row ? raw(row.view) || null : null,
      user: row ? ref(row.user) : null, tabs: onTabs };
  };
  const byWidget = new Map(ids.map(id => [id, { pages: [], orphan_sections: 0, complete: !prefs.cut.has(id) }]));
  for (const row of prefs.rows) {
    const entry = byWidget.get(raw(row.value)), pageId = raw(row['portal_section.page']);
    if (!pageId) { entry.orphan_sections++; continue; }
    if (!entry.pages.some(p => p.page.sys_id === pageId)) entry.pages.push(page(pageId));
  }
  return byWidget;
}

export async function showWidget(sdk, identifier) {
  const row = await findWidget(sdk, identifier);
  const data = summary(row), id = data.sys_id;
  const extra = await read(sdk, 'pa_widget_indicators', `widget=${id}^ORDERBYorder^ORDERBYsys_id`, 'sys_id,widget,indicator,breakdown,element,breakdown_level2,label,order', LINK_LIMIT + 1);
  const elements = await read(sdk, 'pa_widget_elements', `widget=${id}^ORDERBYsys_id`, 'sys_id,widget,element', LINK_LIMIT + 1);
  const bridges = await read(sdk, 'par_coreui_migration_bridge_component', `widget=${id}^ORDERBYDESCsys_created_on^ORDERBYsys_id`, 'sys_id,widget,component,type,active,is_last,migration_type,sys_created_on', 21);
  for (const [table, rows] of [['pa_widget_indicators', extra], ['pa_widget_elements', elements], ['par_coreui_migration_bridge_component', bridges]]) {
    if (rows.some(r => raw(r.widget) !== id)) throw malformed(`a ${table} row belongs to another widget than ${id}`);
  }
  const placed = (await placements(sdk, [id])).get(id);
  return { ...data, description: shown(row.description) || null, element: raw(row.element) ? { value: raw(row.element), name: shown(row.element) } : null,
    time_series: ref(row.aggregate), period: raw(row.period) || null, elements_filter: ref(row.elements_filter), no_bulk_migration: raw(row.no_bulk_migration) === 'true',
    updated_on: raw(row.sys_updated_on) || null,
    indicators: extra.slice(0, LINK_LIMIT).map(r => ({ sys_id: raw(r.sys_id), indicator: ref(r.indicator), breakdown: ref(r.breakdown), breakdown_level2: ref(r.breakdown_level2),
      element: raw(r.element) ? { value: raw(r.element), name: shown(r.element) } : null, label: shown(r.label) || null, order: raw(r.order) || null })),
    elements: elements.slice(0, LINK_LIMIT).map(r => ({ sys_id: raw(r.sys_id), value: raw(r.element), name: shown(r.element) })),
    placements: placed, migrations: bridges.slice(0, 20).map(bridge),
    more: { indicators: extra.length > LINK_LIMIT, elements: elements.length > LINK_LIMIT, migrations: bridges.length > 20 } };
}

export const bridge = r => ({ sys_id: raw(r.sys_id), component: ref(r.component), type: raw(r.type) || null, active: raw(r.active) || null,
  is_last: raw(r.is_last) === 'true', migration_type: raw(r.migration_type) || null, created_on: raw(r.sys_created_on) || null });

export async function widgetUsage(sdk, { widget, limit = 50, offset = 0 } = {}) {
  let rows;
  if (widget !== undefined) rows = [await findWidget(sdk, widget, WIDGET_FIELDS.list)];
  else { checkPage(limit, offset); rows = await read(sdk, 'pa_widgets', 'ORDERBYname^ORDERBYsys_id', WIDGET_FIELDS.list, limit + 1, offset); }
  const kept = rows.slice(0, widget === undefined ? limit : 1).map(summary);
  const placed = await placements(sdk, kept.map(w => w.sys_id));
  const records = kept.map(w => ({ sys_id: w.sys_id, name: w.name, type: w.type, dashboard_count: w.dashboard_count, ...placed.get(w.sys_id) }));
  const hasMore = widget === undefined && rows.length > limit;
  return { records, count: records.length, placed: records.filter(r => r.pages.length).length,
    ...(widget === undefined ? { pagination: { limit, offset, has_more: hasMore, next_offset: hasMore ? offset + limit : null } } : {}) };
}

// Every row of a table, paged by sys_id, up to `cap`.
async function readAll(sdk, table, fields, cap) {
  const rows = [];
  for (;;) {
    const want = Math.min(PAGE, cap + 1 - rows.length);
    const got = await read(sdk, table, 'ORDERBYsys_id', fields, want, rows.length);
    rows.push(...got);
    if (got.length < want || rows.length > cap) break;
  }
  return { rows: rows.slice(0, cap), complete: rows.length <= cap };
}

async function existing(sdk, table, ids) {
  const found = new Set();
  for (const part of chunks(unique(ids))) {
    const rows = await read(sdk, table, `sys_idIN${part.join(',')}`, 'sys_id', CHUNK + 1);
    rows.forEach(row => found.add(raw(row.sys_id)));
  }
  return found;
}

const NEEDS_SOURCE = new Set(['score', 'time', 'breakdown', 'pivot', 'list']);
export const FINDINGS = {
  missing_indicator: 'Indicator not on the instance',
  missing_breakdown: 'Breakdown not on the instance',
  indicator_row_missing_indicator: 'Widget indicator row whose indicator is not on the instance',
  indicator_row_missing_breakdown: 'Widget indicator row whose breakdown is not on the instance',
  indicator_row_missing_widget: 'Widget indicator row whose widget is not on the instance',
  no_source: 'No indicator, indicator group or widget indicator to show',
  not_migratable: 'The platform will not migrate it',
  unplaced: 'On no page',
};

export async function auditWidgets(sdk, { limit = 2000 } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000) throw errUsage('--limit must be an integer from 1 to 10000.');
  const widgets = await readAll(sdk, 'pa_widgets', WIDGET_FIELDS.list, limit);
  const rows = await readAll(sdk, 'pa_widget_indicators', 'sys_id,widget,indicator,breakdown', limit);
  const all = widgets.rows.map(summary), known = new Set(all.map(w => w.sys_id));
  const indicatorIds = [...all.map(w => w.indicator?.sys_id), ...rows.rows.map(r => raw(r.indicator))].filter(Boolean);
  const breakdownIds = [...all.flatMap(w => [w.breakdown?.sys_id, w.breakdown_level2?.sys_id]), ...rows.rows.map(r => raw(r.breakdown))].filter(Boolean);
  const indicators = await existing(sdk, 'pa_indicators', indicatorIds);
  const breakdowns = await existing(sdk, 'pa_breakdowns', breakdownIds);
  const others = await existing(sdk, 'pa_widgets', rows.rows.map(r => raw(r.widget)).filter(id => !known.has(id)));
  const placed = await placements(sdk, all.map(w => w.sys_id));
  const listed = new Set(rows.rows.map(r => raw(r.widget)));
  const findings = [], add = (kind, widget, detail) => findings.push({ kind, widget, detail });
  const short = w => ({ sys_id: w.sys_id, name: w.name });
  for (const w of all) {
    if (w.indicator && !indicators.has(w.indicator.sys_id)) add('missing_indicator', short(w), `indicator ${w.indicator.sys_id}`);
    for (const b of [w.breakdown, w.breakdown_level2]) if (b && !breakdowns.has(b.sys_id)) add('missing_breakdown', short(w), `breakdown ${b.sys_id}`);
    if (!w.indicator && !w.indicator_group && NEEDS_SOURCE.has(w.type) && rows.complete && !listed.has(w.sys_id)) add('no_source', short(w), `${w.type_label || w.type} widget with no widget indicator rows`);
    if (!w.migratable) add('not_migratable', short(w), w.not_migrated_because);
    const p = placed.get(w.sys_id);
    if (p.complete && !p.pages.length) add('unplaced', short(w), `${p.orphan_sections ? `${p.orphan_sections} section(s) with no page; ` : ''}dashboard count field says ${w.dashboard_count ?? 'nothing'}`);
  }
  for (const r of rows.rows) {
    const widget = { sys_id: raw(r.widget), name: shown(r.widget) || null };
    if (raw(r.indicator) && !indicators.has(raw(r.indicator))) add('indicator_row_missing_indicator', widget, `row ${raw(r.sys_id)}, indicator ${raw(r.indicator)}`);
    if (raw(r.breakdown) && !breakdowns.has(raw(r.breakdown))) add('indicator_row_missing_breakdown', widget, `row ${raw(r.sys_id)}, breakdown ${raw(r.breakdown)}`);
    if (raw(r.widget) && !known.has(raw(r.widget)) && !others.has(raw(r.widget))) add('indicator_row_missing_widget', widget, `row ${raw(r.sys_id)}`);
  }
  const counts = Object.fromEntries(Object.keys(FINDINGS).map(kind => [kind, findings.filter(f => f.kind === kind).length]));
  const cut = [...placed.values()].filter(p => !p.complete).length;
  return { checked: { widgets: all.length, widget_indicators: rows.rows.length, placements_cut: cut, complete: widgets.complete && rows.complete && !cut }, counts, findings };
}

const name = r => r ? `${r.name || '(no name)'} [${r.sys_id}]` : '(none)';
const widgetLine = w => `${w.name} [${w.sys_id}]: ${w.type_label || w.type || 'no type'}, ${w.visualization_label || w.visualization || 'no visualization'}; indicator ${w.indicator ? name(w.indicator) : w.indicator_group ? `group ${name(w.indicator_group)}` : '(none)'}${w.breakdown ? `; breakdown ${name(w.breakdown)}` : ''}${w.migratable ? '' : `; not migratable: ${w.not_migrated_because}`}`;
const pageLine = p => `${p.page.title || '(page not readable)'} [${p.page.sys_id}], ${p.kind === 'homepage' ? `homepage${p.view ? ` (view ${p.view})` : ''}${p.user ? ` of ${p.user.name}` : ''}`
  : p.tabs.map(t => `tab ${t.tab.name || t.tab.sys_id}${t.dashboards.length ? ` on ${t.dashboards.map(d => d.missing ? `missing dashboard ${d.sys_id}` : name(d)).join(', ')}` : ' on no dashboard'}`).join('; ')}`;
const placedLines = (p, indent) => [...p.pages.map(pg => `${indent}${pageLine(pg)}`), ...(p.orphan_sections ? [`${indent}${p.orphan_sections} portal section(s) hold it with no page`] : []),
  ...(p.complete ? [] : [`${indent}More placements than jsn reads; the list is cut.`])];

const widgetsCut = c => c.complete ? '' : c.placements_cut ? `; ${c.placements_cut} widget(s) have more portal sections than jsn reads, so they were not checked for a page` : '; the read was cut at --limit, so this is not every widget';

export function formatWidgets(data, mode) {
  if (mode === 'show') {
    const w = data;
    return ['PA widget (read-only)', widgetLine(w),
      ...(w.description ? [`  Description: ${w.description}`] : []),
      ...(w.time_series || w.period ? [`  Time series: ${w.time_series?.name || '(none)'}; period: ${w.period || '(default)'}`] : []),
      ...(w.element ? [`  Element: ${w.element.name}`] : []),
      `  Extra indicators: ${w.indicators.length ? '' : '(none)'}`.trimEnd(),
      ...w.indicators.map(i => `    ${i.order ?? '-'} ${name(i.indicator)}${i.breakdown ? ` by ${i.breakdown.name}` : ''}${i.label ? ` as "${i.label}"` : ''}`),
      ...(w.elements.length ? [`  Elements: ${w.elements.map(e => e.name || e.value).join(', ')}`] : []),
      `  Pages (dashboard count field says ${w.dashboard_count ?? 'nothing'}): ${w.placements.pages.length ? '' : '(none)'}`.trimEnd(),
      ...placedLines(w.placements, '    '),
      `  Migration: ${w.migrations.length ? '' : w.migratable ? 'not migrated' : `not migrated; ${w.not_migrated_because}`}`.trimEnd(),
      ...w.migrations.map(m => `    ${m.created_on || '?'} ${m.migration_type || '?'} to ${name(m.component)}${m.is_last ? ', latest' : ''}; active experience ${m.active || 'not activated'}`),
      `  Updated ${w.updated_on || 'unknown'} (UTC)`].join('\n');
  }
  if (mode === 'usage') {
    const lines = ['PA widget placements (read-only)'];
    for (const r of data.records) lines.push(`  ${r.name} [${r.sys_id}]: ${r.pages.length ? `${r.pages.length} page(s)` : 'on no page'}; dashboard count field says ${r.dashboard_count ?? 'nothing'}`, ...placedLines(r, '    '));
    lines.push(`${data.placed} of ${data.count} widget(s) on a page.${data.pagination?.has_more ? ` More widgets: --offset ${data.pagination.next_offset}.` : ''}`);
    return lines.join('\n');
  }
  if (mode === 'audit') {
    const lines = [`PA widget audit (read-only): ${data.checked.widgets} widget(s) and ${data.checked.widget_indicators} widget indicator row(s) checked${widgetsCut(data.checked)}.`];
    for (const [kind, label] of Object.entries(FINDINGS)) {
      const found = data.findings.filter(f => f.kind === kind);
      if (!found.length) continue;
      lines.push(`${label}: ${found.length}`, ...found.map(f => `  ${name(f.widget)}: ${f.detail}`));
    }
    if (!data.findings.length) lines.push('No findings.');
    return lines.join('\n');
  }
  const lines = ['PA widgets (read-only)', ...data.records.map(w => `  ${widgetLine(w)}`)];
  if (!data.count) lines.push('No readable widgets on this page.');
  lines.push(`Page: ${data.count} widget(s), offset ${data.pagination.offset}${data.pagination.has_more ? `; more available, next offset ${data.pagination.next_offset}` : ''}.`);
  return lines.join('\n');
}
