import { errAmbiguous, errNotFound, errUsage } from './errors.js';

// Platform Analytics dashboards, as stored on a Zurich-family instance (verified live):
//   par_dashboard (extends analytics_dashboard): name, description, active, experience
//   par_dashboard_tab: dashboard, name, order, active
//   par_dashboard_canvas: dashboard, dashboard_tab (empty for the widgets above the tabs), layout
//   par_dashboard_widget: canvas, component (sys_ux_macroponent), stored_component (par_component),
//     visualization, x, y, w, h, component_props (JSON: dataSources, metrics, groupBy, ...)
// canvas.layout repeats each widget's position and props as JSON; the two copies should agree.
const DASHBOARD = 'par_dashboard';
const TAB = 'par_dashboard_tab';
const CANVAS = 'par_dashboard_canvas';
const WIDGET = 'par_dashboard_widget';
const GROUP = 'par_dashboard_widget_group';
const MEMBER = 'par_dashboard_widget_group_mapping';
const COMPONENT = 'par_component';
const fields = {
  [DASHBOARD]: 'sys_id,name,description,active,experience,sys_scope,sys_updated_on',
  [TAB]: 'sys_id,dashboard,name,order,active',
  [CANVAS]: 'sys_id,dashboard,dashboard_tab,layout',
  [WIDGET]: 'sys_id,canvas,name,component,stored_component,visualization,x,y,w,h,component_props',
  [GROUP]: 'sys_id,canvas,name,x,y,w,h',
  [MEMBER]: 'sys_id,group,widget',
  [COMPONENT]: 'sys_id,name,sys_class_name,properties',
};
const MAX_TABS = 50;

export const raw = value => value && typeof value === 'object' ? String(value.value ?? '') : String(value ?? '');
export const text = value => value && typeof value === 'object' ? String(value.display_value ?? value.value ?? '') : String(value ?? '');
export const ref = value => raw(value) ? { sys_id: raw(value), name: text(value) || null } : null;
export const isSysId = value => /^[0-9a-f]{32}$/i.test(value);

function bound(name, value, max) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw errUsage(`${name} must be an integer from 1 to ${max}.`);
}

// With meta, meta.total is the instance's count of matching rows, which counts rows ACLs hide.
export async function read(sdk, table, query, limit, offset = 0, fieldList = fields[table], meta) {
  const params = new URLSearchParams({ sysparm_query: query, sysparm_fields: fieldList, sysparm_limit: String(limit), sysparm_offset: String(offset), sysparm_display_value: 'all' });
  const rows = await sdk.listStrict(table, params, meta ? { responseMetadata: meta } : {});
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row) || !isSysId(raw(row.sys_id)))) {
    throw Object.assign(new Error(`Malformed table response for ${table}`), { code: 'malformed_response' });
  }
  return rows;
}

export function mismatch(table, field, id) {
  return Object.assign(new Error(`${table} returned a row whose ${field} is not ${id}.`), { code: 'malformed_response' });
}

function summary(row) {
  return { sys_id: raw(row.sys_id), name: text(row.name), active: raw(row.active) === 'true', experience: ref(row.experience), scope: ref(row.sys_scope), updated_on: text(row.sys_updated_on) };
}

export async function listDashboards(sdk, { limit = 20, offset = 0, query = '' } = {}) {
  bound('--limit', limit, 100);
  if (!Number.isSafeInteger(offset) || offset < 0) throw errUsage('--offset must be a nonnegative integer.');
  const rows = await read(sdk, DASHBOARD, [query, 'ORDERBYname', 'ORDERBYsys_id'].filter(Boolean).join('^'), limit + 1, offset);
  const hasMore = rows.length > limit;
  const records = rows.slice(0, limit).map(summary);
  return { count: records.length, records, pagination: { limit, offset, has_more: hasMore, next_offset: hasMore ? offset + limit : null } };
}

// A sys_id, or a name: the exact name first, else the one name containing it.
export async function resolveDashboard(sdk, identifier) {
  const value = String(identifier ?? '').trim();
  if (!value) throw errUsage('Provide a dashboard name or sys_id.');
  if (isSysId(value)) {
    const rows = await read(sdk, DASHBOARD, `sys_id=${value}`, 1);
    if (!rows.length) throw errNotFound('dashboard', value);
    if (raw(rows[0].sys_id) !== value.toLowerCase()) throw mismatch(DASHBOARD, 'sys_id', value);
    return rows[0];
  }
  if (/[\^\r\n]/.test(value)) throw errUsage('A dashboard name may not contain "^" or a line break.');
  const named = (rows, more) => {
    if (rows.length === 1) return rows[0];
    if (!rows.length) throw errNotFound('dashboard', value);
    throw errAmbiguous(`dashboards (name ${more === undefined ? 'is' : 'contains'} "${value}")`, [...rows.map(row => `${raw(row.sys_id)} ${text(row.name)}`), ...(more ? ['and more'] : [])]);
  };
  const exact = await read(sdk, DASHBOARD, `name=${value}^ORDERBYsys_id`, 2);
  if (exact.length) return named(exact);
  const like = await read(sdk, DASHBOARD, `nameLIKE${value}^ORDERBYname^ORDERBYsys_id`, 21);
  return named(like.slice(0, 20), like.length > 20);
}

// What a widget reads, from its component_props. Charts and scores keep dataSources (a table
// with a filter, or an indicator), lists keep table/query/columns, filters keep their targets.
export function decodeWidgetProps(json) {
  if (!json) return { reads: [], filters: [] };
  let props;
  try { props = JSON.parse(json); } catch { return { reads: [], filters: [], props_error: 'component_props is not JSON' }; }
  if (!props || typeof props !== 'object' || Array.isArray(props)) return { reads: [], filters: [], props_error: 'component_props is not a JSON object' };
  const list = value => Array.isArray(value) ? value.filter(item => item && typeof item === 'object') : [];
  const metrics = list(props.metrics);
  const groups = list(props.groupBy).flatMap(group => list(group.groupBy));
  const reads = list(props.dataSources).map(source => {
    const id = source.id;
    const out = source.sourceType === 'indicator'
      ? { source: 'indicator', indicator: source.uuid?.indicator || null, breakdowns: list(source.uuid?.breakdowns).length ? source.uuid.breakdowns : [], filter: source.filter || '' }
      : { source: source.sourceType || 'unknown', table: source.tableOrViewName || null, filter: String(source.filterQuery ?? '').trim() };
    if (source.reportSourceSysId) out.report_source = source.reportSourceSysId;
    out.metrics = metrics.filter(metric => metric.dataSource === id).map(metric => [metric.aggregateFunction, metric.aggregateField].filter(Boolean).join(' ')).filter(Boolean);
    out.group_by = groups.filter(group => group.dataSource === id).map(group => group.groupByField).filter(Boolean);
    return out;
  });
  if (typeof props.table === 'string' && props.table) reads.push({ source: 'list', table: props.table, filter: String(props.query ?? ''), columns: String(props.columns ?? '') });
  // Filter targets come in three stored shapes: table/field objects, a payload, or a PA breakdown.
  const filters = list(props.targets).map(target => {
    const payload = target.payload && typeof target.payload === 'object' ? target.payload : {};
    const breakdown = payload.breakdown || target.breakdown?.sysId;
    return { type: target.type || null, table: target.table?.id || payload.table || payload.targetTable || target.breakdown?.targetTable || null, field: target.field?.id || payload.field || target.breakdown?.field || null, ...(breakdown ? { breakdown } : {}) };
  });
  const title = props.headerTitle || props.heading || props.listTitle || props.label || props.filterName || '';
  return { ...(title ? { title: String(title) } : {}), reads, filters };
}

const parseObject = json => { try { const value = JSON.parse(json || ''); return value && typeof value === 'object' && !Array.isArray(value) ? value : null; } catch { return null; } };

// A Filter widget's own settings: its name and kind, and the table field or PA breakdown it lists
// values from. Its targets (what it narrows) are decodeWidgetProps's filters.
export function decodeFilterProps(json) {
  let props;
  try { props = JSON.parse(json || ''); } catch { return null; }
  if (!props || typeof props !== 'object' || (!Array.isArray(props.targets) && !props.filterComponentType)) return null;
  const source = props.datasource && typeof props.datasource === 'object' ? props.datasource : {};
  const payload = source.payload && typeof source.payload === 'object' ? source.payload : {};
  const breakdown = source.breakdown?.sysId || payload.breakdown;
  return {
    name: String(props.filterName ?? ''), kind: String(props.filterComponentType ?? ''),
    source: breakdown ? { breakdown, name: source.breakdown?.breakdownSourceName || null } : { table: source.table?.id || payload.table || null, field: source.field?.id || payload.field || null },
  };
}

export async function showDashboard(sdk, identifier, { widgets: widgetLimit = 100 } = {}) {
  bound('--widgets', widgetLimit, 500);
  const row = await resolveDashboard(sdk, identifier);
  const id = raw(row.sys_id);
  const tabRows = await read(sdk, TAB, `dashboard=${id}^ORDERBYorder^ORDERBYsys_id`, MAX_TABS + 1);
  if (tabRows.length > MAX_TABS) throw errUsage(`Dashboard ${id} has more than ${MAX_TABS} tabs; this command reads at most ${MAX_TABS}.`);
  if (tabRows.some(tab => raw(tab.dashboard) !== id)) throw mismatch(TAB, 'dashboard', id);
  const canvasRows = await read(sdk, CANVAS, `dashboard=${id}^ORDERBYsys_id`, MAX_TABS + 2);
  if (canvasRows.length > MAX_TABS + 1) throw errUsage(`Dashboard ${id} has more than ${MAX_TABS + 1} canvases; this command reads at most ${MAX_TABS + 1}.`);
  if (canvasRows.some(canvas => raw(canvas.dashboard) !== id)) throw mismatch(CANVAS, 'dashboard', id);
  const canvasIds = canvasRows.map(canvas => raw(canvas.sys_id));
  const widgetRows = canvasIds.length
    ? await read(sdk, WIDGET, `canvasIN${canvasIds.join(',')}^ORDERBYy^ORDERBYx^ORDERBYsys_id`, widgetLimit + 1)
    : [];
  if (widgetRows.some(widget => !canvasIds.includes(raw(widget.canvas)))) throw mismatch(WIDGET, 'canvas', `one of this dashboard's canvases`);
  const truncated = widgetRows.length > widgetLimit;
  const kept = widgetRows.slice(0, widgetLimit);

  const tabs = tabRows.map(tab => ({ sys_id: raw(tab.sys_id), name: text(tab.name), order: Number(raw(tab.order)) || 0, active: raw(tab.active) === 'true' }));
  const tabById = new Map(tabs.map(tab => [tab.sys_id, tab]));
  const tabOf = canvas => tabById.get(raw(canvas.dashboard_tab)) || null;
  // Canvases above the tabs first, then in tab order.
  const rank = canvas => tabOf(canvas) ? tabs.indexOf(tabOf(canvas)) : raw(canvas.dashboard_tab) ? tabs.length : -1;
  const canvases = canvasRows.slice().sort((a, b) => rank(a) - rank(b)).map(canvas => {
    const canvasId = raw(canvas.sys_id);
    const own = kept.filter(widget => raw(widget.canvas) === canvasId).map(widget => raw(widget.sys_id));
    const out = { sys_id: canvasId, tab: tabOf(canvas) ? { sys_id: tabOf(canvas).sys_id, name: tabOf(canvas).name } : null, widget_count: own.length };
    if (raw(canvas.dashboard_tab) && !tabOf(canvas)) out.tab_missing = raw(canvas.dashboard_tab);
    // The layout copy can only be compared when every widget was read.
    // An empty layout (as a Fluent dashboard leaves it) means the platform lays the canvas out from its rows.
    if (!raw(canvas.layout).trim()) out.laid_out_from_rows = true;
    else if (!truncated) {
      let layout;
      try { layout = JSON.parse(raw(canvas.layout) || '[]'); } catch { /* reported below */ }
      if (!Array.isArray(layout)) out.layout_error = 'layout is not a JSON list';
      else {
        const listed = layout.map(item => String(item?.sys_id ?? ''));
        const layoutOnly = listed.filter(sysId => !own.includes(sysId));
        const rowsOnly = own.filter(sysId => !listed.includes(sysId));
        if (layoutOnly.length || rowsOnly.length) out.layout_mismatch = { layout_only: layoutOnly, rows_only: rowsOnly };
      }
    }
    return out;
  });
  // A library visualisation or filter placed on the dashboard may keep its data only in its
  // par_component row; read those rows so every widget's source is shown.
  const libraryIds = [...new Set(kept.map(widget => raw(widget.stored_component)).filter(isSysId))];
  const library = new Map();
  for (let at = 0; at < libraryIds.length; at += 100) {
    const chunk = libraryIds.slice(at, at + 100);
    for (const item of await read(sdk, COMPONENT, `sys_idIN${chunk.join(',')}`, chunk.length + 1)) library.set(raw(item.sys_id), item);
  }
  // Widget groups (off on most instances): each group sits on one of this dashboard's canvases.
  const groupRows = canvasIds.length ? await read(sdk, GROUP, `canvasIN${canvasIds.join(',')}^ORDERBYsys_id`, 501) : [];
  if (groupRows.length > 500) throw errUsage(`Dashboard ${id} has more than 500 widget groups; this command reads at most 500.`);
  if (groupRows.some(group => !canvasIds.includes(raw(group.canvas)))) throw mismatch(GROUP, 'canvas', `one of this dashboard's canvases`);
  const groupIds = groupRows.map(group => raw(group.sys_id));
  const memberRows = groupIds.length ? await read(sdk, MEMBER, `groupIN${groupIds.join(',')}^ORDERBYsys_id`, 2001) : [];
  if (memberRows.length > 2000) throw errUsage(`Dashboard ${id} has more than 2000 grouped widgets; this command reads at most 2000.`);
  const groupOf = new Map(memberRows.filter(member => groupIds.includes(raw(member.group))).map(member => [raw(member.widget), raw(member.group)]));
  const groups = groupRows.map(group => ({ sys_id: raw(group.sys_id), name: text(group.name), canvas_id: raw(group.canvas), x: Number(raw(group.x)) || 0, y: Number(raw(group.y)) || 0, w: Number(raw(group.w)) || 0, h: Number(raw(group.h)) || 0, widgets: memberRows.filter(member => raw(member.group) === raw(group.sys_id)).map(member => raw(member.widget)) }));

  const canvasById = new Map(canvases.map(canvas => [canvas.sys_id, canvas]));
  const order = new Map(canvases.map((canvas, index) => [canvas.sys_id, index]));
  const widgets = kept.slice().sort((a, b) => order.get(raw(a.canvas)) - order.get(raw(b.canvas))).map(widget => {
    const props = raw(widget.component_props);
    const out = {
      sys_id: raw(widget.sys_id),
      name: text(widget.name),
      component: ref(widget.component),
      saved_visualization: ref(widget.stored_component),
      canvas_id: raw(widget.canvas),
      tab: canvasById.get(raw(widget.canvas)).tab?.name ?? null,
      x: Number(raw(widget.x)) || 0, y: Number(raw(widget.y)) || 0, w: Number(raw(widget.w)) || 0, h: Number(raw(widget.h)) || 0,
      ...decodeWidgetProps(props),
    };
    const stored = raw(widget.stored_component);
    if (stored && !library.has(stored)) out.saved_visualization_missing = true;
    if (!out.reads.length && library.has(stored)) {
      const own = decodeWidgetProps(raw(library.get(stored).properties));
      if (own.reads.length) Object.assign(out, { reads: own.reads, reads_from: 'library' });
    }
    const filter = decodeFilterProps(props) || (library.has(stored) && !out.filters.length ? decodeFilterProps(raw(library.get(stored).properties)) : null);
    if (filter) out.filter = filter;
    if (!out.filters.length && filter && library.has(stored)) out.filters = decodeWidgetProps(raw(library.get(stored).properties)).filters;
    // The widget's own followFilters wins; a library widget without one takes its visualisation's.
    if (out.reads.length) {
      const own = parseObject(props), lib = library.has(stored) ? parseObject(raw(library.get(stored).properties)) : null;
      out.follows_filters = (own && 'followFilters' in own ? own : lib || {}).followFilters !== false;
    }
    if (groupOf.has(out.sys_id)) out.group = groupOf.get(out.sys_id);
    return out;
  });
  return {
    dashboard: { ...summary(row), description: text(row.description) },
    tabs, canvases, widgets, groups,
    widget_count: widgets.length,
    pagination: { limit: widgetLimit, has_more: truncated },
  };
}

export function formatDashboardList(data) {
  if (!data.records.length) return 'No dashboards found.';
  const lines = data.records.map(item => `${item.sys_id}  ${item.name}${item.active ? '' : ' (inactive)'}${item.scope?.name ? `  [${item.scope.name}]` : ''}`);
  if (data.pagination.has_more) lines.push(`More: --limit ${data.pagination.limit} --offset ${data.pagination.next_offset}`);
  return lines.join('\n');
}

function readLine(item) {
  const what = item.source === 'indicator' ? `indicator ${item.indicator}` : `${item.source === 'list' ? 'list of ' : ''}${item.table || `(${item.source} source with no table)`}`;
  const extra = [item.filter && `filter ${item.filter}`, item.metrics?.length && item.metrics.join(', '), item.group_by?.length && `by ${item.group_by.join(', ')}`, item.columns && `columns ${item.columns}`].filter(Boolean);
  return `${what}${extra.length ? ` (${extra.join('; ')})` : ''}`;
}

export function formatDashboard(data) {
  const d = data.dashboard;
  const lines = [`${d.name} [${d.sys_id}]${d.active ? '' : ' (inactive)'}`];
  if (d.description) lines.push(d.description);
  if (d.experience) lines.push(`Experience: ${d.experience.name || d.experience.sys_id}`);
  for (const canvas of data.canvases) {
    lines.push('', `${canvas.tab ? `Tab: ${canvas.tab.name}` : canvas.tab_missing ? `Canvas ${canvas.sys_id} (tab ${canvas.tab_missing} was not returned for this dashboard)` : 'Above the tabs'} - ${canvas.widget_count} widget(s)`);
    if (canvas.laid_out_from_rows && canvas.widget_count) lines.push('  Laid out from the widget rows (the canvas keeps no layout copy)');
    if (canvas.layout_error) lines.push(`  Canvas ${canvas.layout_error}`);
    if (canvas.layout_mismatch) lines.push(`  Layout and widget rows disagree: layout only ${canvas.layout_mismatch.layout_only.join(', ') || '-'}; rows only ${canvas.layout_mismatch.rows_only.join(', ') || '-'}`);
    for (const widget of data.widgets.filter(item => item.canvas_id === canvas.sys_id)) {
      lines.push(`  ${widget.component?.name || widget.component?.sys_id || '(no component)'}: ${widget.title || widget.name || '(untitled)'} [${widget.sys_id}] at ${widget.x},${widget.y} ${widget.w}x${widget.h}`);
      for (const item of widget.reads) lines.push(`    reads ${readLine(item)}${widget.reads_from === 'library' ? ' (from its library visualisation)' : ''}`);
      if (widget.saved_visualization_missing) lines.push(`    its library component ${widget.saved_visualization.sys_id} is missing`);
      if (widget.follows_filters === false) lines.push('    ignores dashboard filters');
      if (widget.filter) lines.push(`    filter "${widget.filter.name}" (${widget.filter.kind || 'unknown kind'}) lists ${widget.filter.source.breakdown ? `breakdown ${widget.filter.source.name || widget.filter.source.breakdown}` : `${widget.filter.source.table}.${widget.filter.source.field}`}`);
      if (widget.group) lines.push(`    in group ${data.groups.find(group => group.sys_id === widget.group)?.name || widget.group}`);
      for (const item of widget.filters) lines.push(`    filters ${item.breakdown ? `breakdown ${item.breakdown} on ` : ''}${item.table && item.field ? `${item.table}.${item.field}` : `(${item.type || 'unknown'} target)`}`);
      if (widget.props_error) lines.push(`    ${widget.props_error}`);
    }
  }
  if (data.pagination.has_more) lines.push('', `More widgets than --widgets ${data.pagination.limit}; raise it to see the rest.`);
  return lines.join('\n');
}
