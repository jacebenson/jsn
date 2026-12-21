import { randomUUID } from 'node:crypto';
import { errAPI, errUsage } from './errors.js';
import { read, raw, text, isSysId, showDashboard } from './dashboards.js';
import { targetDashboard, readAll } from './dashboards-manage.js';
import { readTableMetadata, resolveField } from './query-metadata.js';

// Tab, widget and filter writes for `jsn dashboards`. A canvas keeps a JSON copy of its widgets
// in `layout`; a dashboard built in Fluent leaves it empty and the platform lays the canvas out
// from the widget rows. Each write keeps that copy in step, and leaves an empty one empty.
const NOTHING = 'Nothing was written.';
const FILTER_COMPONENT = '226449101138d0dff1abe0e1566c8b2a';

function name(flag, value, max = 100) {
  const v = typeof value === 'string' ? value.trim() : '';
  if (!v || v.length > max || /[\^\r\n]/.test(v)) throw errUsage(`${flag} must be 1 to ${max} characters, without ^ or a line break. ${NOTHING}`);
  return v;
}

function whole(flag, value, min, max) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw errUsage(`${flag} must be a whole number from ${min} to ${max}. ${NOTHING}`);
  return n;
}

function oneTab(board, wanted, flag = 'tab') {
  const named = board.tabs.filter(tab => tab.sys_id === wanted || tab.name.toLowerCase() === String(wanted).trim().toLowerCase());
  if (named.length !== 1) throw errUsage(`${named.length ? `${named.length} tabs are named "${wanted}"` : `No ${flag} "${wanted}"`}; the dashboard's tabs: ${board.tabs.map(tab => `"${tab.name}"`).join(', ') || 'none'}. ${NOTHING}`);
  return named[0];
}

function canvasOf(board, tab) {
  const canvases = board.canvases.filter(canvas => (canvas.tab?.sys_id ?? null) === (tab?.sys_id ?? null));
  if (canvases.length !== 1) throw errUsage(`${tab ? `Tab "${tab.name}"` : 'The area above the tabs'} has ${canvases.length} canvases, not one. ${NOTHING}`);
  return canvases[0];
}

// The canvas's stored layout: null when empty (laid out from rows), else the parsed list.
async function storedLayout(sdk, canvasId, dashboardId) {
  const [row] = await read(sdk, 'par_dashboard_canvas', `sys_id=${canvasId}`, 1, 0, 'sys_id,dashboard,layout');
  if (raw(row?.sys_id) !== canvasId || raw(row.dashboard) !== dashboardId) throw errAPI(200, `Malformed par_dashboard_canvas response for ${canvasId}. ${NOTHING}`);
  const json = raw(row.layout);
  if (!json.trim()) return null;
  let list;
  try { list = JSON.parse(json); } catch { /* refused below */ }
  if (!Array.isArray(list)) throw errUsage(`The layout of canvas ${canvasId} is not a JSON list, so jsn cannot keep it in step. ${NOTHING}`);
  return list;
}

const entryOf = (widget, at) => ({ sys_id: widget.sys_id, x: at.x, y: at.y, w: at.w, h: at.h, name: widget.name ?? '', component_id: widget.component_id, component_props: widget.component_props });

// ---- tabs ----

export async function planTab(app, argv, verb) {
  const given = {};
  if (verb !== 'remove' && argv.name !== undefined) given.name = name('--name', argv.name);
  if (verb === 'add' && !given.name) throw errUsage(`Give the new tab's --name. ${NOTHING}`);
  // The platform ignores a change to a tab's order through the Table API, so only the name changes.
  if (verb === 'update' && !Object.keys(given).length) throw errUsage(`Give the tab's new --name. ${NOTHING}`);
  const board = await targetDashboard(app, argv.dashboard, `tabs ${verb}`);
  const tab = verb === 'add' ? null : oneTab(board, argv.tab);
  if (given.name && board.tabs.some(other => other.sys_id !== tab?.sys_id && other.name.toLowerCase() === given.name.toLowerCase())) throw errUsage(`The dashboard already has a tab "${given.name}". ${NOTHING}`);
  if (verb === 'add') return { verb, dashboard: board.dashboard, name: given.name, order: Math.max(-1, ...board.tabs.map(other => Number(other.order) || 0)) + 1 };
  if (verb === 'update') {
    const changes = Object.fromEntries(Object.entries(given).filter(([key, value]) => String(value) !== String(tab[key])));
    if (!Object.keys(changes).length) throw errUsage(`Tab "${tab.name}" already has those values. ${NOTHING}`);
    return { verb, dashboard: board.dashboard, tab, changes };
  }
  if (board.tabs.length < 2) throw errUsage(`"${tab.name}" is the dashboard's only tab; a dashboard keeps at least one. ${NOTHING}`);
  const canvas = canvasOf(board, tab);
  return { verb, dashboard: board.dashboard, tab, canvas: canvas.sys_id, widgets: board.widgets.filter(widget => widget.canvas_id === canvas.sys_id).map(widget => ({ sys_id: widget.sys_id, title: widget.title ?? null })) };
}

export async function applyTab(sdk, plan) {
  const id = plan.dashboard.sys_id;
  if (plan.verb === 'add') {
    const tabId = randomUUID().replaceAll('-', '');
    await sdk.create('par_dashboard_tab', { sys_id: tabId, dashboard: id, name: plan.name, order: String(plan.order), active: 'true' });
    try { await sdk.create('par_dashboard_canvas', { dashboard: id, dashboard_tab: tabId, layout: '[]' }); }
    catch (error) { throw errAPI(200, `Tab "${plan.name}" (${tabId}) was added but its canvas was not (${error.message}), so it holds no widgets. Remove it with: jsn dashboards tabs remove ${id} ${tabId} --yes`); }
  } else if (plan.verb === 'update') await sdk.update('par_dashboard_tab', plan.tab.sys_id, Object.fromEntries(Object.entries(plan.changes).map(([key, value]) => [key, String(value)])));
  // par_dashboard_canvas.dashboard_tab and par_dashboard_widget.canvas cascade on delete; the readback checks it.
  else await sdk.delete('par_dashboard_tab', plan.tab.sys_id);
  const back = await showDashboard(sdk, id, { widgets: 500 }).catch(error => { throw errAPI(200, `Tab ${plan.verb} on dashboard ${id} was written but did not read back: ${error.message}`); });
  const tab = plan.verb === 'add' ? back.tabs.filter(item => item.name === plan.name) : back.tabs.filter(item => item.sys_id === plan.tab.sys_id);
  const ok = plan.verb === 'remove' ? !tab.length && !back.canvases.some(canvas => canvas.sys_id === plan.canvas) && !back.widgets.some(widget => plan.widgets.some(gone => gone.sys_id === widget.sys_id))
    : tab.length === 1 && back.canvases.filter(canvas => canvas.tab?.sys_id === tab[0].sys_id).length === 1
      && (plan.verb === 'add' || Object.entries(plan.changes).every(([key, value]) => String(tab[0][key]) === String(value)));
  if (!ok) throw errAPI(200, `Tab ${plan.verb} on dashboard ${id} was written but reads back differently. Check: jsn dashboards show ${id}`);
  return { dashboard: back.dashboard, tab: tab[0] ?? null, tabs: back.tabs };
}

// ---- widgets move and remove ----

async function widgetRow(sdk, widgetId) {
  const [row] = await read(sdk, 'par_dashboard_widget', `sys_id=${widgetId}`, 1, 0, 'sys_id,canvas,name,component,component_props');
  if (raw(row?.sys_id) !== widgetId) throw errAPI(200, `Widget ${widgetId} did not read back. ${NOTHING}`);
  return { sys_id: widgetId, name: text(row.name), component_id: raw(row.component), component_props: raw(row.component_props) };
}

export async function planWidget(app, argv, verb) {
  if (!isSysId(String(argv.widget))) throw errUsage(`Name the widget by its sys_id, as jsn dashboards show lists it. ${NOTHING}`);
  const at = {};
  if (verb === 'move') {
    for (const [key, flag, min, max] of [['x', '--x', 0, 47], ['y', '--y', 0, 10000], ['w', '--width', 1, 48], ['h', '--height', 1, 100]]) {
      const value = argv[key === 'w' ? 'width' : key === 'h' ? 'height' : key];
      if (value !== undefined) at[key] = whole(flag, value, min, max);
    }
    // The platform keeps a widget on the canvas it was made on (an update to its canvas is ignored), so there is no --tab.
    if (!Object.keys(at).length) throw errUsage(`Give --x, --y, --width or --height. ${NOTHING}`);
  }
  const board = await targetDashboard(app, argv.dashboard, `widgets ${verb}`);
  const widget = board.widgets.find(item => item.sys_id === argv.widget);
  if (!widget) throw errUsage(`Widget ${argv.widget} is not on dashboard "${board.dashboard.name}". ${NOTHING}`);
  const from = board.canvases.find(canvas => canvas.sys_id === widget.canvas_id);
  const to = verb === 'move' && argv.tab !== undefined ? canvasOf(board, oneTab(board, argv.tab)) : from;
  const place = { x: widget.x, y: widget.y, w: widget.w, h: widget.h, ...at };
  if (to !== from && at.y === undefined) place.y = Math.max(0, ...board.widgets.filter(item => item.canvas_id === to.sys_id).map(item => item.y + item.h));
  if (place.x + place.w > 48) throw errUsage(`--x ${place.x} and --width ${place.w} run past the 48-column grid. ${NOTHING}`);
  if (verb === 'move' && to === from && ['x', 'y', 'w', 'h'].every(key => place[key] === widget[key])) throw errUsage(`Widget ${widget.sys_id} is already there. ${NOTHING}`);
  const count = canvas => board.widgets.filter(item => item.canvas_id === canvas.sys_id).length;
  // A canvas whose layout copy already disagreed is not held to agreeing afterwards.
  const unclean = [from, to].filter(canvas => canvas.layout_error || canvas.layout_mismatch).map(canvas => canvas.sys_id);
  return { verb, unclean, dashboard: board.dashboard, widget: { sys_id: widget.sys_id, title: widget.title ?? null, tab: widget.tab, x: widget.x, y: widget.y, w: widget.w, h: widget.h }, from: { sys_id: from.sys_id, tab: from.tab, widgets: count(from) }, to: { sys_id: to.sys_id, tab: to.tab, widgets: count(to) }, place };
}

export async function applyWidget(sdk, plan) {
  const id = plan.dashboard.sys_id, w = plan.widget.sys_id;
  const fromLayout = await storedLayout(sdk, plan.from.sys_id, id);
  const toLayout = plan.to.sys_id === plan.from.sys_id ? fromLayout : await storedLayout(sdk, plan.to.sys_id, id);
  const row = await widgetRow(sdk, w);
  const where = `Widget ${w} on dashboard ${id}`;
  if (plan.verb === 'remove') await sdk.delete('par_dashboard_widget', w);
  else {
    await sdk.update('par_dashboard_widget', w, { x: String(plan.place.x), y: String(plan.place.y), w: String(plan.place.w), h: String(plan.place.h) });
    // The row is checked before any layout copy is touched, so a refused move leaves the layout alone.
    const [moved] = await read(sdk, 'par_dashboard_widget', `sys_id=${w}`, 1, 0, 'sys_id,canvas,x,y,w,h');
    if (raw(moved?.canvas) !== plan.to.sys_id || ['x', 'y', 'w', 'h'].some(key => Number(raw(moved[key])) !== plan.place[key])) throw errAPI(200, `${where} was updated but reads back at another place; no layout copy was changed. Check: jsn dashboards show ${id}`);
  }
  // An empty layout stays empty while its canvas has other widgets: the platform lays those out from rows.
  const writes = [];
  if (fromLayout) writes.push([plan.from.sys_id, fromLayout.filter(item => item?.sys_id !== w).map(item => item)]);
  if (plan.verb === 'move') {
    const entry = entryOf(row, plan.place);
    const base = plan.to.sys_id === plan.from.sys_id ? writes.pop()?.[1] : toLayout;
    const rowsOnly = !base && plan.to.widgets - (plan.to.sys_id === plan.from.sys_id ? 1 : 0) > 0;
    if (base) {
      const old = (plan.to.sys_id === plan.from.sys_id ? fromLayout : toLayout).find(item => item?.sys_id === w);
      writes.push([plan.to.sys_id, [...base, old ? { ...old, ...plan.place } : entry]]);
    } else if (!rowsOnly) writes.push([plan.to.sys_id, [entry]]);
  }
  for (const [canvas, layout] of writes) {
    try { await sdk.update('par_dashboard_canvas', canvas, { layout: JSON.stringify(layout) }); }
    catch (error) { throw errAPI(200, `${where} was ${plan.verb === 'remove' ? 'removed' : 'moved'}, but canvas ${canvas}'s layout was not updated (${error.message}). Check: jsn dashboards show ${id}`); }
  }
  const back = await showDashboard(sdk, id, { widgets: 500 }).catch(error => { throw errAPI(200, `${where} was written but did not read back: ${error.message}`); });
  const now = back.widgets.find(item => item.sys_id === w);
  const clean = back.canvases.filter(canvas => [plan.from.sys_id, plan.to.sys_id].includes(canvas.sys_id) && !plan.unclean.includes(canvas.sys_id)).every(canvas => !canvas.layout_error && !canvas.layout_mismatch);
  const ok = plan.verb === 'remove' ? !now : now && now.canvas_id === plan.to.sys_id && ['x', 'y', 'w', 'h'].every(key => now[key] === plan.place[key]);
  if (!ok || !clean) throw errAPI(200, `${where} was written but reads back differently${clean ? '' : ': its canvas layout and widget rows disagree'}. Check: jsn dashboards show ${id}`);
  return { dashboard: back.dashboard, widget: now ?? null };
}

// ---- add-filter ----

// A filter widget on the area above the tabs, choosing values of one choice or reference field
// and narrowing every widget that reads a --target table.field. The props follow what the
// dashboard editor saves for a table filter.
export async function planFilter(app, argv) {
  const title = name('--name', argv.name);
  const [table, field] = String(argv.field ?? '').split('.');
  if (!/^[a-z0-9_]{1,80}$/.test(table ?? '') || !/^[a-z0-9_]{1,80}$/.test(field ?? '')) throw errUsage(`--field must be table.field, such as incident.priority. ${NOTHING}`);
  const targets = (Array.isArray(argv.target) ? argv.target : argv.target === undefined ? [] : [argv.target]).map(String);
  for (const target of targets) if (!/^[a-z0-9_]{1,80}\.[a-z0-9_.]{1,160}$/.test(target)) throw errUsage(`--target must be table.field, such as incident.priority. ${NOTHING}`);
  const multi = argv.single ? false : true;
  const board = await targetDashboard(app, argv.dashboard, 'add-filter');
  const sdk = app.sdk;
  const describe = async (t, f, flag) => {
    const metadata = await readTableMetadata(sdk, t);
    if (metadata.state !== 'observed') throw errUsage(`Table ${t} could not be checked: ${metadata.reason || metadata.state}. ${NOTHING}`);
    const found = !f.includes('.') ? resolveField(metadata, t, f) : { type: 'reference', dotwalk: true };
    if (!found) throw errUsage(`${flag} ${t}.${f}: ${f} is not a field of ${t}. ${NOTHING}`);
    return { ...found, tables: (metadata.hierarchy || [t]).map(item => item.name ?? item) };
  };
  const source = await describe(table, field, '--field');
  const type = source.type;
  // Values come from the field's choice list, or from the referenced table's rows.
  if (!['choice', 'reference', 'string', 'integer'].includes(type)) throw errUsage(`--field ${table}.${field} is a ${type} field; add-filter makes choice-list and reference filters only. ${NOTHING}`);
  const reference = type === 'reference' ? source.reference : null;
  // Choices can sit on a parent table (incident.priority's are on task).
  if (!reference && !(await readAll(sdk, 'sys_choice', `nameIN${source.tables.join(',')}^element=${field}^inactive=false`, 1, 'sys_id')).length) throw errUsage(`--field ${table}.${field} has no choice list, so the filter would offer no values. ${NOTHING}`);
  if (type === 'reference' && !reference) throw errUsage(`--field ${table}.${field} names no referenced table. ${NOTHING}`);
  const pairs = targets.length ? targets.map(target => target.split(/\.(.+)/).slice(0, 2)) : [[table, field]];
  for (const [t, f] of pairs) await describe(t, f, '--target');
  const top = canvasOf(board, null);
  const datasource = reference ? { type: 'table', payload: { table: reference, primaryKey: 'sys_id' }, encodedQuery: null }
    : { type: 'table', payload: { table, field, primaryKey: null, fieldType: 'choice' }, encodedQuery: null };
  const props = {
    filterId: randomUUID().replaceAll('-', '').slice(0, 20), filterName: title, filterComponentType: multi ? 'multiselect' : 'singleselect', isShowSelectedValueInPill: true,
    datasource, targets: pairs.map(([t, f]) => ({ type: 'table', payload: { table: t, field: f, primaryKey: reference ? 'sys_id' : null } })),
    defaultSelectedItems: [], sort: 'ASC', filterElementType: 'pill', filterElementLayout: 'vertical', enableClearFilter: true, maxElements: 500, cascadeScope: top.sys_id,
  };
  const own = board.widgets.filter(widget => widget.canvas_id === top.sys_id);
  const place = { x: Math.min(42, Math.max(0, ...own.filter(widget => widget.y === 0).map(widget => widget.x + widget.w))), y: 0, w: 6, h: 3 };
  if (place.x + place.w > 48) place.x = 42;
  return { dashboard: board.dashboard, canvas: top.sys_id, canvas_widgets: own.length, title, field: `${table}.${field}`, targets: pairs.map(pair => pair.join('.')), props, place };
}

export async function applyFilter(sdk, plan) {
  const id = plan.dashboard.sys_id;
  const layout = await storedLayout(sdk, plan.canvas, id);
  const json = JSON.stringify(plan.props);
  const row = await sdk.create('par_dashboard_widget', { canvas: plan.canvas, name: '', component: FILTER_COMPONENT, component_props: json, x: String(plan.place.x), y: String(plan.place.y), w: String(plan.place.w), h: String(plan.place.h) });
  if (!isSysId(row?.sys_id)) throw errAPI(200, `Adding filter "${plan.title}" returned no sys_id; check jsn dashboards show ${id} before trying again.`);
  const where = `Filter "${plan.title}" (${row.sys_id}) was added`;
  if (layout || !plan.canvas_widgets) {
    try { await sdk.update('par_dashboard_canvas', plan.canvas, { layout: JSON.stringify([...(layout ?? []), entryOf({ sys_id: row.sys_id, name: '', component_id: FILTER_COMPONENT, component_props: json }, plan.place)]) }); }
    catch (error) { throw errAPI(200, `${where}, but the layout was not updated (${error.message}). Remove it with: jsn dashboards widgets remove ${id} ${row.sys_id} --yes`); }
  }
  const back = await showDashboard(sdk, id, { widgets: 500 }).catch(error => { throw errAPI(200, `${where} but did not read back: ${error.message}`); });
  const widget = back.widgets.find(item => item.sys_id === row.sys_id);
  if (!widget?.filter || widget.filter.name !== plan.title) throw errAPI(200, `${where} but does not read back as a filter. Remove it with: jsn dashboards widgets remove ${id} ${row.sys_id} --yes`);
  return { dashboard: back.dashboard, widget };
}
