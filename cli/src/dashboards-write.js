import { errAPI, errUsage, errUsageHint } from './errors.js';
import { showDashboard, decodeWidgetProps } from './dashboards.js';
import { readTableMetadata, resolveField } from './query-metadata.js';
import { assertWriteQuery } from './query-validate.js';
import { assertMutationScope } from './intended-context.js';

// Writes for `jsn dashboards`. Everything is read and checked before the first write; a write
// that cannot be confirmed afterwards exits nonzero and names what was written.
const NOTHING = 'Nothing was written.';
const isSysId = value => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);

// Names go into later encoded queries (show, add-widget), so ^ and line breaks are refused.
function name(flag, value, max = 100) {
  const v = typeof value === 'string' ? value.trim() : '';
  if (!v || v.length > max || /[\^\r\n]/.test(v)) throw errUsage(`${flag} must be 1 to ${max} characters, without ^ or a line break. ${NOTHING}`);
  return v;
}

export async function planDashboard(sdk, argv) {
  const plan = { name: name('The dashboard name', argv.name), tab: name('--tab', argv.tab ?? 'Overview') };
  if (argv.description !== undefined) {
    if (typeof argv.description !== 'string' || argv.description.length > 4000) throw errUsage(`--description must be at most 4000 characters. ${NOTHING}`);
    plan.description = argv.description;
  }
  const taken = await sdk.listStrict('par_dashboard', new URLSearchParams({ sysparm_query: `name=${plan.name}`, sysparm_fields: 'sys_id,name', sysparm_limit: '1' }));
  if (!Array.isArray(taken)) throw errAPI(200, `Malformed par_dashboard response. ${NOTHING}`);
  if (taken.length) throw errUsageHint(`Dashboard ${taken[0]?.sys_id} is already named "${plan.name}". ${NOTHING}`, `See it: jsn dashboards show ${taken[0]?.sys_id}`);
  return plan;
}

// The dashboard, the canvas above its tabs, one tab and that tab's canvas, as the
// Platform Analytics editor and the Fluent Dashboard API lay them out.
export async function createDashboard(sdk, plan) {
  const written = [];
  const step = async (table, body) => {
    const row = await sdk.create(table, body);
    if (!isSysId(row?.sys_id)) throw new Error(`creating ${table} returned no sys_id`);
    written.push(`${table} ${row.sys_id}`);
    return row.sys_id;
  };
  let id;
  try {
    id = await step('par_dashboard', { name: plan.name, active: 'true', grid: '48', ...(plan.description !== undefined ? { description: plan.description } : {}) });
    await step('par_dashboard_canvas', { dashboard: id, layout: '[]' });
    const tab = await step('par_dashboard_tab', { dashboard: id, name: plan.tab, order: '0', active: 'true' });
    await step('par_dashboard_canvas', { dashboard: id, dashboard_tab: tab, layout: '[]' });
  } catch (error) {
    if (!written.length) throw error;
    throw errAPI(200, `Dashboard "${plan.name}" is only partly created (${error.message}). Written: ${written.join(', ')}. Delete them with jsn records delete before trying again.`);
  }
  const where = `Dashboard "${plan.name}" (${id}) was created`;
  const back = await showDashboard(sdk, id).catch(error => { throw errAPI(200, `${where} but did not read back: ${error.message}`); });
  const d = back.dashboard;
  const tabCanvas = back.canvases.find(canvas => canvas.tab);
  const ok = d.name === plan.name && d.active && (plan.description === undefined || d.description === plan.description)
    && back.tabs.length === 1 && back.tabs[0].name === plan.tab && back.canvases.length === 2
    && back.canvases.some(canvas => !canvas.tab && !canvas.tab_missing) && tabCanvas?.tab.sys_id === back.tabs[0].sys_id && back.widget_count === 0;
  if (!ok) throw errAPI(200, `${where} but reads back differently: ${back.tabs.length} tab(s), ${back.canvases.length} canvas(es), name "${d.name}".`);
  return back;
}

// add-widget kinds: the platform macroponent each one is (the same sys_id on every instance),
// its default size on the 48-column grid, and whether it groups.
export const KINDS = {
  score: { component: 'd24d53f60350de7a652caf3188a46ed2', label: 'Single score', w: 12, h: 14 },
  bar: { component: '23051643b7e03010097cb81cde11a910', label: 'Vertical bar', w: 24, h: 16, groups: true },
  donut: { component: 'a2b0596cec6b9d49dd1ff9bf76b5084b', label: 'Donut', w: 24, h: 16, groups: true },
  list: { component: '2b1c080881e05dc63b917044290b233f', label: 'List - Simple', w: 48, h: 16 },
};
export const WIDGET_KINDS = Object.keys(KINDS);
const METRICS = ['COUNT', 'SUM', 'AVG', 'MIN', 'MAX'];
const NUMERIC = new Set(['integer', 'longint', 'decimal', 'float', 'currency', 'price']);

function size(flag, value, fallback, max) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw errUsage(`${flag} must be an integer from 1 to ${max}. ${NOTHING}`);
  return value;
}

// The props the Fluent Dashboard API writes for these components (score, bar, donut), and the
// List - Simple props every list widget on a stock instance carries.
export function widgetProps(kind, { table, filter, title, metric, field, groupBy, columns }) {
  if (kind === 'list') return { table, listTitle: title, columns, query: filter, fixedQuery: '', groupByField: '', limit: 20 };
  const props = {
    headerTitle: title,
    dataSources: [{ id: 'data_source_1', label: title, sourceType: 'table', tableOrViewName: table, filterQuery: filter }],
    metrics: [{ id: 'metric_1', dataSource: 'data_source_1', aggregateFunction: metric, ...(field ? { aggregateField: field } : {}), axisId: 'primary' }],
  };
  if (groupBy) Object.assign(props, { groupBy: [{ groupBy: [{ dataSource: 'data_source_1', groupByField: groupBy }], maxNumberOfGroups: 10, showOthers: false }], sortBy: 'value' });
  return props;
}

// The data a score, bar, donut or list reads: the type's flags, the table, its fields and the
// filter, all checked as the caller sees them. With filterOnly, just the table and filter.
export async function checkSource(app, argv) {
  const sdk = app.sdk;
  const table = typeof argv.table === 'string' ? argv.table.trim() : '';
  if (!/^[a-z0-9_]{1,80}$/.test(table)) throw errUsage(`--table must be a table name such as incident. ${NOTHING}`);
  const filter = argv.filter === undefined ? '' : String(argv.filter).trim();
  const metric = String(argv.metric ?? 'COUNT').toUpperCase();
  const kind = KINDS[argv.type];
  if (argv.filterOnly) {
    /* only the table and filter */
  } else if (argv.type === 'list') {
    if (argv.metric !== undefined || argv.field !== undefined || argv.groupBy !== undefined) throw errUsage(`A list takes --columns, not --metric, --field or --group-by. ${NOTHING}`);
  } else {
    if (argv.columns !== undefined) throw errUsage(`--columns is for --type list. ${NOTHING}`);
    if (!METRICS.includes(metric)) throw errUsage(`--metric must be one of ${METRICS.join(', ')}. ${NOTHING}`);
    if ((metric === 'COUNT') !== (argv.field === undefined)) throw errUsage(`--field names the number to ${metric === 'COUNT' ? 'aggregate; COUNT takes none' : `${metric}; it is required`}. ${NOTHING}`);
    if (Boolean(kind.groups) !== (argv.groupBy !== undefined)) throw errUsage(`${kind.groups ? `A ${argv.type} needs --group-by` : 'A score takes no --group-by'}. ${NOTHING}`);
  }
  const columns = argv.type === 'list' && !argv.filterOnly ? String(argv.columns ?? '').split(',').map(item => item.trim()).filter(Boolean) : [];
  if (argv.type === 'list' && !argv.filterOnly && !columns.length) throw errUsage(`A list needs --columns, such as number,short_description. ${NOTHING}`);
  return { table, filter, metric, field: argv.field, groupBy: argv.groupBy, columns: columns.join(','), verify: async () => {
    const metadata = await readTableMetadata(sdk, table);
    if (metadata.state !== 'observed') throw errUsage(`Table ${table} could not be checked: ${metadata.reason || metadata.state}. ${NOTHING}`);
    const fieldOf = (flag, element) => {
      const found = /^[a-z0-9_]+$/.test(element) ? resolveField(metadata, table, element) : null;
      if (!found) throw errUsage(`${flag} ${element} is not a field of ${table}. ${NOTHING}`);
      return found;
    };
    if (argv.field !== undefined && !NUMERIC.has(fieldOf('--field', String(argv.field)).type)) throw errUsage(`--field ${argv.field} is not a number field, so it cannot be ${metric}. ${NOTHING}`);
    if (argv.groupBy !== undefined) fieldOf('--group-by', String(argv.groupBy));
    for (const column of columns) fieldOf('--columns', column);
    // A widget keeps its filter, so it must verify fully, as a write's would: an unknown field is refused.
    if (filter) await assertWriteQuery(app, { table, query: filter, action: 'Widget filter' });
  } };
}

// The library visualisation an add-widget --visualization places: its component, and its props as the widget's own.
async function libraryWidget(app, identifier) {
  const value = String(identifier).trim();
  if (!value || /[\^\r\n]/.test(value)) throw errUsage(`--visualization must be a sys_id or exact name. ${NOTHING}`);
  const rows = await app.sdk.listStrict('par_visualization', new URLSearchParams({ sysparm_query: isSysId(value) ? `sys_id=${value}` : `name=${value}`, sysparm_fields: 'sys_id,name,macroponent,properties,active', sysparm_limit: '2' }));
  if (rows.length !== 1 || (isSysId(value) && rows[0].sys_id !== value)) throw errUsage(`${rows.length ? `${rows.length} visualisations are named "${value}"` : `No visualisation "${value}"`}. ${NOTHING}`);
  const [viz] = rows;
  if (viz.active !== 'true') throw errUsage(`Visualisation "${viz.name}" is inactive. ${NOTHING}`);
  let props;
  try { props = JSON.parse(viz.properties || '{}'); } catch { /* refused below */ }
  if (!props || typeof props !== 'object' || Array.isArray(props) || !isSysId(viz.macroponent)) throw errUsage(`Visualisation "${viz.name}" has no component or readable properties. ${NOTHING}`);
  return { sys_id: viz.sys_id, name: viz.name, component: viz.macroponent, props };
}

export async function planWidget(app, argv) {
  const sdk = app.sdk;
  const library = argv.visualization !== undefined;
  if (library && [argv.type, argv.table, argv.title, argv.filter, argv.metric, argv.field, argv.groupBy, argv.columns].some(value => value !== undefined)) throw errUsage(`--visualization places a library visualisation as it is, under its own name; it takes no --type, --table, --title, --filter, --metric, --field, --group-by or --columns. ${NOTHING}`);
  const kind = library ? null : KINDS[argv.type];
  if (!library && !kind) throw errUsage(`--type must be one of ${WIDGET_KINDS.join(', ')}, or give --visualization. ${NOTHING}`);
  const source = library ? null : await checkSource(app, argv);
  const title = library ? null : name('--title', argv.title);
  const w = size('--width', argv.width, kind?.w ?? 24, 48);
  const h = size('--height', argv.height, kind?.h ?? 16, 100);
  const widgetLimit = 500;

  // The dashboard, its tab and the canvas the widget goes on; every widget is read to place it.
  const board = await showDashboard(sdk, argv.dashboard, { widgets: widgetLimit });
  // show falls back to the one name containing the text; a write takes only the exact name or sys_id.
  if (!isSysId(argv.dashboard) && board.dashboard.name.toLowerCase() !== String(argv.dashboard).trim().toLowerCase()) throw errUsageHint(`No dashboard is named "${argv.dashboard}"; the nearest is "${board.dashboard.name}". ${NOTHING}`, `Use its name or sys_id: jsn dashboards add-widget ${board.dashboard.sys_id} ...`);
  // The layout update lands in the dashboard's scope, so it must be the verified one.
  assertMutationScope(app.mutationContext, board.dashboard.scope?.sys_id, 'Dashboard');
  if (board.pagination.has_more) throw errUsage(`Dashboard ${board.dashboard.sys_id} has more than ${widgetLimit} widgets; add-widget cannot place one. ${NOTHING}`);
  const named = argv.tab === undefined ? board.tabs : board.tabs.filter(tab => tab.name.toLowerCase() === String(argv.tab).trim().toLowerCase());
  if (named.length !== 1) {
    const tabs = board.tabs.map(tab => `"${tab.name}"`).join(', ') || 'none';
    throw errUsage(`${argv.tab === undefined ? 'Name the tab with --tab' : named.length ? `${named.length} tabs are named "${argv.tab}"` : `No tab "${argv.tab}"`}; the dashboard's tabs: ${tabs}. ${NOTHING}`);
  }
  const tab = named[0];
  const canvasIds = board.canvases.filter(canvas => canvas.tab?.sys_id === tab.sys_id).map(canvas => canvas.sys_id);
  if (canvasIds.length !== 1) throw errUsage(`Tab "${tab.name}" has ${canvasIds.length} canvases, not one. ${NOTHING}`);
  const [canvas] = await sdk.listStrict('par_dashboard_canvas', new URLSearchParams({ sysparm_query: `sys_id=${canvasIds[0]}`, sysparm_fields: 'sys_id,dashboard,layout', sysparm_limit: '1' }));
  if (canvas?.sys_id !== canvasIds[0] || canvas.dashboard !== board.dashboard.sys_id) throw errAPI(200, `Malformed par_dashboard_canvas response for ${canvasIds[0]}. ${NOTHING}`);
  let layout;
  try { layout = JSON.parse(canvas.layout || '[]'); } catch { /* refused below */ }
  if (!Array.isArray(layout)) throw errUsage(`The layout of tab "${tab.name}" is not a JSON list, so a widget cannot be added to it. ${NOTHING}`);

  let component, props, stored = null, widgetTitle = title;
  if (library) {
    const viz = await libraryWidget(app, argv.visualization);
    ({ component, props } = viz);
    stored = viz.sys_id;
    widgetTitle = viz.name;
  } else {
    await source.verify();
    component = kind.component;
    props = widgetProps(argv.type, { ...source, title });
  }
  const [macroponent] = await sdk.listStrict('sys_ux_macroponent', new URLSearchParams({ sysparm_query: `sys_id=${component}`, sysparm_fields: 'sys_id', sysparm_limit: '1' }));
  if (macroponent?.sys_id !== component) throw errUsage(`This instance has no ${kind?.label ?? 'such'} component (${component}). ${NOTHING}`);

  const own = board.widgets.filter(widget => widget.canvas_id === canvas.sys_id);
  const y = Math.max(0, ...own.map(widget => widget.y + widget.h), ...layout.map(item => (Number(item?.y) || 0) + (Number(item?.h) || 0)));
  // A canvas with widgets and an empty layout (a Fluent dashboard) is laid out from its rows; keep it so.
  const rowsOnly = !String(canvas.layout ?? '').trim() && own.length > 0;
  return { dashboard: board.dashboard, tab, canvas: canvas.sys_id, layout, rowsOnly, kind: library ? 'visualization' : argv.type, component, stored, title: widgetTitle, props, x: 0, y, w, h };
}

export async function addWidget(sdk, plan) {
  const json = JSON.stringify(plan.props);
  const row = await sdk.create('par_dashboard_widget', { canvas: plan.canvas, name: plan.title, component: plan.component, ...(plan.stored ? { stored_component: plan.stored } : {}), component_props: json, x: String(plan.x), y: String(plan.y), w: String(plan.w), h: String(plan.h) });
  if (!isSysId(row?.sys_id)) throw errAPI(200, `Adding widget "${plan.title}" returned no sys_id; check jsn dashboards show ${plan.dashboard.sys_id} before trying again.`);
  const where = `Widget "${plan.title}" (${row.sys_id}) was added to tab "${plan.tab.name}"`;
  const entry = { sys_id: row.sys_id, x: plan.x, y: plan.y, w: plan.w, h: plan.h, name: plan.title, component_id: plan.component, component_props: json };
  let currentLayout = plan.layout;
  if (!plan.rowsOnly) try {
    const [freshCanvas] = await sdk.listStrict('par_dashboard_canvas', new URLSearchParams({ sysparm_query: `sys_id=${plan.canvas}`, sysparm_fields: 'sys_id,layout', sysparm_limit: '1' }));
    if (freshCanvas?.layout) {
      const parsed = JSON.parse(freshCanvas.layout);
      if (Array.isArray(parsed)) currentLayout = parsed;
    }
  } catch { /* fall back to planned layout if fresh read is unavailable */ }
  const nextLayout = currentLayout.some(item => item?.sys_id === row.sys_id) ? currentLayout : [...currentLayout, entry];
  if (!plan.rowsOnly) try { await sdk.update('par_dashboard_canvas', plan.canvas, { layout: JSON.stringify(nextLayout) }); }
  catch (error) { throw errAPI(200, `${where}, but the tab's layout was not updated (${error.message}), so the dashboard may not show it. Delete it with jsn records delete --table par_dashboard_widget --sys-id ${row.sys_id}, or add it to canvas ${plan.canvas}'s layout.`); }
  const back = await showDashboard(sdk, plan.dashboard.sys_id, { widgets: 500 }).catch(error => { throw errAPI(200, `${where} but did not read back: ${error.message}`); });
  const widget = back.widgets.find(item => item.sys_id === row.sys_id);
  const canvas = back.canvases.find(item => item.sys_id === plan.canvas);
  const expected = JSON.stringify(decodeWidgetProps(json));
  const ok = widget && widget.canvas_id === plan.canvas && widget.component?.sys_id === plan.component && [widget.x, widget.y, widget.w, widget.h].join() === [plan.x, plan.y, plan.w, plan.h].join()
    && JSON.stringify({ ...(widget.title ? { title: widget.title } : {}), reads: widget.reads, filters: widget.filters }) === expected
    && (widget.saved_visualization?.sys_id ?? null) === plan.stored
    && !canvas?.layout_error && !canvas?.layout_mismatch?.rows_only.includes(row.sys_id);
  if (!ok) throw errAPI(200, `${where} but reads back differently${widget ? '' : ': it is not on the dashboard'}.`);
  return { widget, dashboard: back.dashboard };
}
