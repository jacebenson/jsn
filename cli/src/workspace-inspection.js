import { errAmbiguous, errNotFound, errUsage } from './errors.js';
import { boundedReads } from './bounded-reads.js';

/**
 * Read-only inspection of a configurable Next Experience workspace.
 *
 * Reading one workspace means joining six platform tables. Field names below
 * were verified against a live instance (`jsn columns`/`jsn records`); two
 * differ from the issue's sketch and the difference is load-bearing:
 *
 *   sys_ux_page_registry   sys_id, title, path, page (sys_ux_page app shell UI),
 *                          root_macroponent (the "root app shell" macroponent,
 *                          not a sys_ux_app_shell row), admin_panel +
 *                          admin_panel_table (a Document ID pair; for a
 *                          workspace admin_panel_table is sys_ux_app_config and
 *                          admin_panel.value is the app config sys_id),
 *                          parent_app, active, sys_scope
 *   sys_ux_app_config      sys_id, name, landing_path, default_route_type, active
 *   sys_ux_app_route       sys_id, name, route_type, order, app_config,
 *                          screen_type (sys_ux_screen_type), parent_macroponent
 *   sys_ux_screen          sys_id, name, app_config, screen_type, macroponent,
 *                          active, order
 *   sys_ux_macroponent     sys_id, name, category, extends, description
 *   sys_ux_page_property   sys_id, name, type, value, page, route, suffix,
 *                          unique_name
 *   par_dashboard          sys_id, name, experience (sys_ux_page_registry),
 *                          sys_ux_app_route, sys_ux_screen
 *   par_dashboard_canvas   sys_id, dashboard, dashboard_tab
 *   par_dashboard_widget   sys_id, name, canvas, component, visualization,
 *                          x, y, w, h
 *
 * A route does not point at a screen. `sys_ux_app_route.screen_type` names a
 * sys_ux_screen_type and the screens of that route are the sys_ux_screen rows
 * with the same app_config and screen_type. Page properties hang off the
 * workspace (`page`) and optionally one route (`route`). Dashboards hang off
 * the workspace (`experience`) and reach widgets through their canvases.
 *
 * Every read is bounded and reports its own state. A table that is missing,
 * forbidden or malformed is reported as a partial workspace with the table and
 * the reason, never as an empty one.
 */

const REGISTRY = 'sys_ux_page_registry';
const APP_CONFIG = 'sys_ux_app_config';
const ROUTE = 'sys_ux_app_route';
const SCREEN = 'sys_ux_screen';
const MACROPONENT = 'sys_ux_macroponent';
const PAGE_PROPERTY = 'sys_ux_page_property';
const DASHBOARD = 'par_dashboard';
const CANVAS = 'par_dashboard_canvas';
const WIDGET = 'par_dashboard_widget';

const REGISTRY_FIELDS = [
  'sys_id', 'title', 'path', 'page', 'root_macroponent', 'admin_panel',
  'admin_panel_table', 'parent_app', 'active', 'sys_scope',
].join(',');
const APP_CONFIG_FIELDS = 'sys_id,name,landing_path,default_route_type,active';
const ROUTE_FIELDS = 'sys_id,name,route_type,order,app_config,screen_type,parent_macroponent,description';
const SCREEN_FIELDS = 'sys_id,name,app_config,screen_type,macroponent,active,order';
const MACROPONENT_FIELDS = 'sys_id,name,category,extends,description';
const PAGE_PROPERTY_FIELDS = 'sys_id,name,type,value,page,route,suffix,unique_name';
const DASHBOARD_FIELDS = 'sys_id,name,experience,sys_ux_app_route,sys_ux_screen';
const CANVAS_FIELDS = 'sys_id,dashboard,dashboard_tab';
const WIDGET_FIELDS = 'sys_id,name,canvas,component,visualization,x,y,w,h';

export const WORKSPACE_BOUNDS = Object.freeze({
  list: Object.freeze({ defaultLimit: 20, maxLimit: 100 }),
  routes: Object.freeze({ defaultLimit: 25, maxLimit: 200 }),
  screensPerRoute: Object.freeze({ defaultLimit: 5, maxLimit: 20 }),
  pageProperties: Object.freeze({ defaultLimit: 100, maxLimit: 500 }),
  dashboards: Object.freeze({ defaultLimit: 10, maxLimit: 50 }),
  widgetsPerDashboard: Object.freeze({ defaultLimit: 10, maxLimit: 50 }),
  propertyValueBytes: 2000,
});

export function isSysId(value) {
  return /^[0-9a-f]{32}$/i.test(String(value ?? ''));
}

function raw(value) {
  if (value && typeof value === 'object') {
    if (value.value != null) return String(value.value);
    if (value.display_value != null) return String(value.display_value);
    return '';
  }
  return value == null ? '' : String(value);
}

function text(value) {
  if (value && typeof value === 'object') {
    if (value.display_value != null) return String(value.display_value);
    if (value.value != null) return String(value.value);
    return '';
  }
  return value == null ? '' : String(value);
}

function truthy(value) {
  return raw(value) === 'true';
}

function integer(value, fallback) {
  const n = Number(raw(value));
  return Number.isFinite(n) ? n : fallback;
}

function reference(name, sysId) {
  if (!sysId) return null;
  return { sys_id: sysId, name: name || null };
}

function tableParams({ query, fields, limit }) {
  const params = new URLSearchParams();
  params.set('sysparm_query', query);
  params.set('sysparm_fields', fields);
  params.set('sysparm_limit', String(limit));
  params.set('sysparm_display_value', 'all');
  return params;
}

function assertRows(rows, table) {
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
    throw Object.assign(new Error(`Malformed table response for ${table}: expected a list of records`), { code: 'malformed_response' });
  }
  return rows;
}

/**
 * Read one table as an explicit state. Authentication/authorization, missing
 * table and malformed-body outcomes become states the caller reports; network
 * and unexpected failures still abort so a broken read is never mistaken for
 * an empty result.
 */
async function readTable(sdk, reads, table, { query, fields, limit }) {
  reads.push({ table, query, limit });
  try {
    const rows = assertRows(await sdk.listStrict(table, tableParams({ query, fields, limit })), table);
    return { state: 'ok', rows };
  } catch (error) {
    const status = Number(error?.status) || 0;
    const code = error?.code || 'api_error';
    if (status === 401 || status === 403) return { state: 'inaccessible', http_status: status, code };
    if (status === 400 || status === 404) return { state: 'unavailable', http_status: status, code };
    if (code === 'malformed_response') return { state: 'malformed', code };
    // Anything else still aborts, but the caller must be able to name what
    // failed: keep the code/status and prefix the table.
    error.message = `${table}: ${error.message}`;
    error.table = table;
    throw error;
  }
}

function describeState(read) {
  if (read.state === 'ok') return '';
  const status = read.http_status ? ` HTTP ${read.http_status}` : '';
  return `${read.state}${status}${read.code && read.code !== 'api_error' ? ` (${read.code})` : ''}`;
}

function note(notes, table, read) {
  if (read.state === 'ok' || read.state === 'skipped') return;
  const entry = { table, state: read.state, reason: describeState(read) };
  // The same failure repeats once per route; report it once per table and state.
  if (notes.some(item => item.table === entry.table && item.state === entry.state && item.reason === entry.reason)) return;
  notes.push(entry);
}

function assertBound(name, value, { defaultLimit, maxLimit }) {
  if (value === undefined || value === null) return defaultLimit;
  if (!Number.isInteger(value) || value < 1 || value > maxLimit) {
    throw errUsage(`${name} must be from 1 to ${maxLimit}.`);
  }
  return value;
}

function normalizeWorkspace(row) {
  return {
    sys_id: raw(row.sys_id),
    title: text(row.title),
    path: text(row.path),
    active: truthy(row.active),
    scope: reference(text(row.sys_scope), raw(row.sys_scope)),
    root_app_shell: reference(text(row.root_macroponent), raw(row.root_macroponent)),
    parent_app: reference(text(row.parent_app), raw(row.parent_app)),
    app_shell_page: reference(text(row.page), raw(row.page)),
    admin_panel_table: text(row.admin_panel_table) || null,
    admin_panel_id: raw(row.admin_panel) || null,
  };
}

function truncateValue(value) {
  const string = String(value ?? '');
  const bytes = Buffer.byteLength(string);
  if (bytes <= WORKSPACE_BOUNDS.propertyValueBytes) return { value: string, value_bytes: bytes, value_truncated: false };
  // Cut on a character boundary, not a byte offset, and say the value is a prefix.
  let cut = string;
  while (Buffer.byteLength(cut) > WORKSPACE_BOUNDS.propertyValueBytes) cut = cut.slice(0, -1);
  return { value: cut, value_bytes: bytes, value_truncated: true };
}

function normalizeProperty(row) {
  const value = truncateValue(text(row.value));
  return {
    sys_id: raw(row.sys_id),
    name: text(row.name),
    type: text(row.type),
    route: reference(text(row.route), raw(row.route)),
    page_id: raw(row.page),
    suffix: text(row.suffix),
    unique_name: text(row.unique_name),
    ...value,
  };
}

/**
 * List workspaces (sys_ux_page_registry) with their root app shell and scope.
 * One row of lookahead gives honest pagination without a count request.
 */
export async function listWorkspaces(sdk, { limit, offset = 0, query = '' } = {}) {
  const pageSize = assertBound('--limit', limit, WORKSPACE_BOUNDS.list);
  if (!Number.isInteger(offset) || offset < 0) throw errUsage('--offset must be a nonnegative integer.');
  const parts = [];
  if (query) parts.push(query);
  parts.push('ORDERBYtitle', 'ORDERBYsys_id');
  const reads = [];
  // One page plus one row of lookahead; the offset is skipped client-side so a
  // deep page stays a single bounded read instead of a second round trip.
  const read = await readTable(sdk, reads, REGISTRY, {
    query: parts.join('^'), fields: REGISTRY_FIELDS, limit: offset + pageSize + 1,
  });
  if (read.state !== 'ok') {
    // A page that could not be read is not an empty page.
    throw Object.assign(new Error(`${REGISTRY} could not be read: ${describeState(read)}`), {
      code: read.code === 'malformed_response' ? 'malformed_response' : 'api_error',
      status: read.http_status,
      table: REGISTRY,
    });
  }
  const rows = read.rows;
  const pageRows = rows.slice(offset, offset + pageSize);
  const hasMore = rows.length > offset + pageSize;
  const records = pageRows.map(normalizeWorkspace);
  return {
    table: REGISTRY,
    count: records.length,
    records,
    pagination: { limit: pageSize, offset, has_more: hasMore },
    bounds: { limit: pageSize, offset, lookahead: 1 },
    reads: { count: reads.length, tables: [...new Set(reads.map(item => item.table))] },
    coverage: { complete: true, components: { workspaces: 'ok' } },
  };
}

function routeSortKey(route) {
  return [integer(route.order, Number.MAX_SAFE_INTEGER), String(raw(route.name)).toLowerCase(), raw(route.sys_id)];
}

function compareRoutes(a, b) {
  const [ao, an, ai] = routeSortKey(a);
  const [bo, bn, bi] = routeSortKey(b);
  if (ao !== bo) return ao - bo;
  if (an !== bn) return an < bn ? -1 : 1;
  return ai < bi ? -1 : ai > bi ? 1 : 0;
}

function normalizeRoute(row) {
  return {
    sys_id: raw(row.sys_id),
    name: text(row.name),
    route_type: text(row.route_type),
    order: raw(row.order),
    description: text(row.description),
    app_config_id: raw(row.app_config),
    screen_type: reference(text(row.screen_type), raw(row.screen_type)),
    parent_macroponent: reference(text(row.parent_macroponent), raw(row.parent_macroponent)),
  };
}

async function resolveWorkspace(sdk, reads, identifier) {
  const value = String(identifier ?? '').trim();
  if (!value) throw errUsage('A workspace path or sys_id is required.');
  if (isSysId(value)) {
    const read = await readTable(sdk, reads, REGISTRY, {
      query: `sys_id=${value}`, fields: REGISTRY_FIELDS, limit: 1,
    });
    if (read.state !== 'ok') {
      throw Object.assign(new Error(`${REGISTRY} could not be read: ${describeState(read)}`), {
        code: 'api_error', status: read.http_status, table: REGISTRY,
      });
    }
    if (read.rows.length === 0) throw errNotFound('workspace', value);
    return { row: read.rows[0], matched_by: 'sys_id' };
  }
  // A path is an encoded-query value: reject anything that could change the query.
  if (!/^[A-Za-z0-9_./-]+$/.test(value)) {
    throw errUsage('A workspace path may contain only letters, digits, "_", ".", "/" and "-".');
  }
  const read = await readTable(sdk, reads, REGISTRY, {
    query: `path=${value}`, fields: REGISTRY_FIELDS, limit: 2,
  });
  if (read.state !== 'ok') {
    throw Object.assign(new Error(`${REGISTRY} could not be read: ${describeState(read)}`), {
      code: 'api_error', status: read.http_status, table: REGISTRY,
    });
  }
  if (read.rows.length === 0) throw errNotFound('workspace path', value);
  if (read.rows.length > 1) {
    throw errAmbiguous(`workspaces with path "${value}"`, read.rows.map(row => raw(row.sys_id)));
  }
  return { row: read.rows[0], matched_by: 'path' };
}

async function readAppConfig(sdk, reads, workspace) {
  if (!workspace.admin_panel_id) return { state: 'unlinked', rows: [] };
  if (workspace.admin_panel_table !== APP_CONFIG) {
    return { state: 'unlinked', rows: [], other_table: workspace.admin_panel_table };
  }
  const read = await readTable(sdk, reads, APP_CONFIG, {
    query: `sys_id=${workspace.admin_panel_id}`, fields: APP_CONFIG_FIELDS, limit: 1,
  });
  if (read.state === 'ok' && read.rows.length === 0) return { state: 'missing', rows: [] };
  return read;
}

export async function inspectWorkspace(sdk, identifier, options = {}) {
  const routeLimit = assertBound('--routes', options.routes, WORKSPACE_BOUNDS.routes);
  const screensPerRoute = assertBound('--screens', options.screens, WORKSPACE_BOUNDS.screensPerRoute);
  const propertyLimit = assertBound('--properties', options.properties, WORKSPACE_BOUNDS.pageProperties);
  const dashboardLimit = assertBound('--dashboards', options.dashboards, WORKSPACE_BOUNDS.dashboards);
  const widgetLimit = assertBound('--widgets', options.widgets, WORKSPACE_BOUNDS.widgetsPerDashboard);

  const reads = [];
  const notes = [];
  const resolved = await resolveWorkspace(sdk, reads, identifier);
  const workspace = normalizeWorkspace(resolved.row);

  const appConfigRead = await readAppConfig(sdk, reads, workspace);
  note(notes, APP_CONFIG, appConfigRead);
  // A failed app config read carries no rows: report the state and keep the
  // reads that do not depend on it instead of crashing on the missing row.
  const appConfigRow = (appConfigRead.rows || [])[0];
  const appConfig = appConfigRow ? {
    sys_id: raw(appConfigRow.sys_id),
    name: text(appConfigRow.name),
    landing_path: text(appConfigRow.landing_path),
    default_route_type: text(appConfigRow.default_route_type),
    active: truthy(appConfigRow.active),
  } : null;

  // Routes: one bounded read, one row of lookahead.
  let routes = [];
  let routesTruncated = false;
  let routesState;
  if (appConfig) {
    const read = await readTable(sdk, reads, ROUTE, {
      query: `app_config=${appConfig.sys_id}`, fields: ROUTE_FIELDS, limit: routeLimit + 1,
    });
    routesState = read.state;
    note(notes, ROUTE, read);
    if (read.state === 'ok') {
      const sorted = [...read.rows].sort(compareRoutes);
      routesTruncated = sorted.length > routeLimit;
      routes = sorted.slice(0, routeLimit).map(normalizeRoute);
    }
  } else if (appConfigRead.state === 'ok' || appConfigRead.state === 'unlinked' || appConfigRead.state === 'missing') {
    // Nothing to follow routes through. Say so instead of implying zero routes.
    routesState = 'unlinked';
  } else {
    // The app config itself was not readable, so its routes were never read.
    routesState = appConfigRead.state;
  }

  // Screens: one bounded read per route, four in flight. A route with no screen
  // row is an explicit empty route, not a missing read.
  const screenReads = routes.map(route => () => (route.screen_type?.sys_id
    ? readTable(sdk, reads, SCREEN, {
      query: `app_config=${appConfig.sys_id}^screen_type=${route.screen_type.sys_id}`,
      fields: SCREEN_FIELDS,
      limit: screensPerRoute + 1,
    })
    : Promise.resolve({ state: 'unlinked', rows: [] })));
  const screenResults = await boundedReads(screenReads, task => task());
  routes.forEach((route, index) => {
    if (!route.screen_type?.sys_id) {
      notes.push({
        table: ROUTE,
        state: 'unlinked',
        reason: `route ${route.sys_id} has no screen_type, so its screens cannot be resolved`,
      });
      return;
    }
    note(notes, SCREEN, screenResults[index]);
  });

  // Page properties: one bounded read for workspace-level and route-level rows.
  const propertyRead = await readTable(sdk, reads, PAGE_PROPERTY, {
    query: `page=${workspace.sys_id}`, fields: PAGE_PROPERTY_FIELDS, limit: propertyLimit + 1,
  });
  note(notes, PAGE_PROPERTY, propertyRead);
  const propertyRows = (propertyRead.rows || []).slice().sort((a, b) => (
    String(text(a.name)).localeCompare(String(text(b.name))) || String(raw(a.sys_id)).localeCompare(String(raw(b.sys_id)))
  ));
  const propertiesTruncated = propertyRows.length > propertyLimit;
  const pageProperties = propertyRows.slice(0, propertyLimit).map(normalizeProperty);

  // Dashboards attached to the experience, then widgets through their canvases.
  const dashboardRead = await readTable(sdk, reads, DASHBOARD, {
    query: `experience=${workspace.sys_id}`, fields: DASHBOARD_FIELDS, limit: dashboardLimit + 1,
  });
  note(notes, DASHBOARD, dashboardRead);
  const dashboardRows = (dashboardRead.rows || []).slice().sort((a, b) => (
    String(text(a.name)).localeCompare(String(text(b.name))) || String(raw(a.sys_id)).localeCompare(String(raw(b.sys_id)))
  ));
  const dashboardsTruncated = dashboardRows.length > dashboardLimit;
  const dashboards = dashboardRows.slice(0, dashboardLimit);

  const canvasRead = dashboards.length
    ? await readTable(sdk, reads, CANVAS, {
      query: `dashboardIN${dashboards.map(row => raw(row.sys_id)).join(',')}`,
      fields: CANVAS_FIELDS,
      limit: dashboards.length * 8 + 1,
    })
    : { state: 'skipped', rows: [] };
  note(notes, CANVAS, canvasRead);
  const canvasesTruncated = (canvasRead.rows || []).length >= dashboards.length * 8 + 1;
  const canvases = canvasRead.rows || [];
  const canvasById = new Map(canvases.map(row => [raw(row.sys_id), raw(row.dashboard)]));

  const widgetRead = canvases.length
    ? await readTable(sdk, reads, WIDGET, {
      query: `canvasIN${canvases.map(row => raw(row.sys_id)).join(',')}`,
      fields: WIDGET_FIELDS,
      limit: dashboards.length * widgetLimit + 1,
    })
    : { state: 'skipped', rows: [] };
  note(notes, WIDGET, widgetRead);
  const widgetRows = widgetRead.rows || [];

  // Every macroponent the workspace references gets one bounded lookup:
  // root app shell, route parent macroponents, screen macroponents and the
  // component behind each dashboard widget.
  const macroponentIds = new Set();
  if (workspace.root_app_shell?.sys_id) macroponentIds.add(workspace.root_app_shell.sys_id);
  for (const route of routes) {
    if (route.parent_macroponent?.sys_id) macroponentIds.add(route.parent_macroponent.sys_id);
  }
  for (const result of screenResults) {
    for (const row of result.rows || []) {
      const id = raw(row.macroponent);
      if (id) macroponentIds.add(id);
    }
  }
  for (const widget of widgetRows) {
    const id = raw(widget.component);
    if (id) macroponentIds.add(id);
  }

  const macroponentRead = macroponentIds.size
    ? await readTable(sdk, reads, MACROPONENT, {
      query: `sys_idIN${[...macroponentIds].join(',')}`,
      fields: MACROPONENT_FIELDS,
      limit: macroponentIds.size + 1,
    })
    : { state: 'skipped', rows: [] };
  note(notes, MACROPONENT, macroponentRead);
  const macroponents = new Map((macroponentRead.rows || []).map(row => [raw(row.sys_id), {
    sys_id: raw(row.sys_id),
    name: text(row.name),
    category: text(row.category),
    extends_id: raw(row.extends) || null,
    description: text(row.description),
  }]));

  const routesOut = routes.map((route, index) => {
    const result = screenResults[index] || { state: 'skipped', rows: [] };
    const rows = (result.rows || []).slice().sort((a, b) => (
      integer(a.order, 0) - integer(b.order, 0) || String(text(a.name)).localeCompare(text(b.name))
    ));
    const screensTruncated = rows.length > screensPerRoute;
    const screens = rows.slice(0, screensPerRoute).map(row => {
      const macroponentId = raw(row.macroponent);
      const macroponent = macroponentId ? macroponents.get(macroponentId) || null : null;
      const screen = {
        sys_id: raw(row.sys_id),
        name: text(row.name),
        active: truthy(row.active),
        order: raw(row.order),
        macroponent: reference(macroponent?.name, macroponentId),
        // A reference that resolves to nothing is reported, not rendered blank.
        missing_macroponent: Boolean(macroponentId) && !macroponent,
      };
      if (screen.missing_macroponent) {
        notes.push({
          table: SCREEN,
          state: 'dangling_reference',
          reason: `screen ${screen.sys_id} references ${MACROPONENT} ${macroponentId}, which was not returned`,
        });
      }
      return screen;
    });
    return {
      ...route,
      screens_state: result.state,
      screens,
      screen_count: screens.length,
      screens_truncated: screensTruncated,
    };
  });

  const dashboardsOut = dashboards.map(row => {
    const dashboardId = raw(row.sys_id);
    const own = widgetRows.filter(widget => canvasById.get(raw(widget.canvas)) === dashboardId);
    const sorted = own.slice().sort((a, b) => (
      integer(raw(a.y), Number.MAX_SAFE_INTEGER) - integer(raw(b.y), Number.MAX_SAFE_INTEGER)
      || integer(raw(a.x), Number.MAX_SAFE_INTEGER) - integer(raw(b.x), Number.MAX_SAFE_INTEGER)
      || String(raw(a.sys_id)).localeCompare(String(raw(b.sys_id)))
    ));
    return {
      sys_id: dashboardId,
      name: text(row.name),
      route: reference('', raw(row.sys_ux_app_route)),
      screen: reference('', raw(row.sys_ux_screen)),
      widget_count: sorted.length,
      widgets_truncated: sorted.length > widgetLimit,
      widgets: sorted.slice(0, widgetLimit).map(widget => {
        const componentId = raw(widget.component);
        return {
          sys_id: raw(widget.sys_id),
          name: text(widget.name) || null,
          component: reference(macroponents.get(componentId)?.name, componentId),
          visualization: reference('', raw(widget.visualization)),
          canvas_id: raw(widget.canvas),
          x: raw(widget.x),
          y: raw(widget.y),
          w: raw(widget.w),
          h: raw(widget.h),
        };
      }),
      // A dashboard with no canvas has no widgets; that is an empty widget set,
      // not an unreadable one.
      widgets_state: canvases.length ? widgetRead.state : canvasRead.state,
    };
  });

  const components = {
    workspace: 'ok',
    app_config: appConfigRead.state,
    routes: routesState,
    screens: screenResults.length ? (screenResults.every(read => read.state === 'ok') ? 'ok' : 'partial') : 'skipped',
    macroponents: macroponentRead.state,
    page_properties: propertyRead.state,
    dashboards: dashboardRead.state,
    dashboard_canvases: canvasRead.state,
    dashboard_widgets: widgetRead.state,
  };
  const complete = components.workspace === 'ok'
    && components.app_config === 'ok'
    && components.routes === 'ok'
    && (components.screens === 'ok' || components.screens === 'skipped')
    && components.macroponents === 'ok'
    && components.page_properties === 'ok'
    && components.dashboards === 'ok'
    && canReadCanvases(components.dashboard_canvases)
    && canReadCanvases(components.dashboard_widgets)
    && notes.every(item => item.state !== 'dangling_reference')
    && !routesTruncated && !propertiesTruncated && !dashboardsTruncated
    && !canvasesTruncated && !dashboardsOut.some(item => item.widgets_truncated)
    && !routesOut.some(route => route.screens_truncated);

  return {
    table: REGISTRY,
    matched_by: resolved.matched_by,
    workspace,
    app_config: appConfig,
    app_config_state: appConfigRead.state,
    routes: routesOut,
    routes_truncated: routesTruncated,
    page_properties: pageProperties,
    page_properties_truncated: propertiesTruncated,
    dashboards: dashboardsOut,
    dashboards_truncated: dashboardsTruncated,
    bounds: {
      routes: { limit: routeLimit, returned: routesOut.length, truncated: routesTruncated },
      screens_per_route: { limit: screensPerRoute, truncated: routesOut.some(route => route.screens_truncated) },
      page_properties: { limit: propertyLimit, returned: pageProperties.length, truncated: propertiesTruncated, value_bytes: WORKSPACE_BOUNDS.propertyValueBytes },
      dashboards: { limit: dashboardLimit, returned: dashboardsOut.length, truncated: dashboardsTruncated },
      widgets_per_dashboard: {
        limit: widgetLimit,
        canvases_per_dashboard: 8,
        truncated: canvasesTruncated || dashboardsOut.some(item => item.widgets_truncated),
      },
    },
    reads: { count: reads.length, tables: [...new Set(reads.map(item => item.table))] },
    coverage: { complete, components, notes },
  };
}

// A skipped dashboard/canvas/widget read is expected when the workspace has no
// dashboards; any other non-ok state means the read failed.
function canReadCanvases(state) {
  return state === 'ok' || state === 'skipped';
}

function referenceLabel(entry) {
  if (!entry) return '—';
  return entry.name ? `${entry.name} (${entry.sys_id})` : entry.sys_id;
}

export function formatWorkspaceList(data) {
  const lines = ['', 'Next Experience workspaces (sys_ux_page_registry) — read-only', ''];
  lines.push('TITLE | PATH | ROOT APP SHELL | SCOPE | SYS_ID');
  lines.push('--- | --- | --- | --- | ---');
  for (const record of data.records) {
    lines.push([
      record.title || '—',
      record.path || '—',
      referenceLabel(record.root_app_shell),
      referenceLabel(record.scope),
      record.sys_id,
    ].join(' | '));
  }
  if (data.records.length === 0) lines.push('(no workspaces on this page)');
  lines.push('');
  lines.push(`Page: limit ${data.pagination.limit}, offset ${data.pagination.offset}, more: ${data.pagination.has_more ? 'yes' : 'no'}`);
  lines.push(`Bounds: ${data.bounds.limit} rows + ${data.bounds.lookahead} lookahead per page`);
  lines.push('');
  return `${lines.join('\n')}\n`;
}

export function formatWorkspace(data) {
  const lines = ['', `Workspace: ${data.workspace.title || '(untitled)'}  (path: ${data.workspace.path || '—'})`];
  lines.push('');
  lines.push(`  sys_id: ${data.workspace.sys_id}`);
  lines.push(`  scope: ${referenceLabel(data.workspace.scope)}`);
  lines.push(`  root app shell: ${referenceLabel(data.workspace.root_app_shell)}`);
  if (data.workspace.parent_app) lines.push(`  parent app: ${referenceLabel(data.workspace.parent_app)}`);
  if (data.workspace.app_shell_page) lines.push(`  app shell page: ${referenceLabel(data.workspace.app_shell_page)}`);
  if (data.app_config) {
    lines.push(`  app config: ${data.app_config.name} (${data.app_config.sys_id})${data.app_config.landing_path ? ` — landing path ${data.app_config.landing_path}` : ''}`);
  } else {
    lines.push(`  app config: not readable (${data.app_config_state}) — routes cannot be followed`);
  }

  const bounds = data.bounds;
  lines.push('');
  lines.push(`▶ ROUTES (${data.routes.length} shown, limit ${bounds.routes.limit}${data.routes_truncated ? ', truncated' : ''}; ${bounds.screens_per_route.limit} screens per route)`);
  lines.push('─'.repeat(50));
  if (data.routes.length === 0) {
    lines.push(`  (${data.coverage.components.routes === 'ok' ? 'no routes configured for this app config' : `routes not readable: ${data.coverage.components.routes}`})`);
  }
  for (const route of data.routes) {
    lines.push(`  ${route.name || '(unnamed route)'} [${route.route_type || 'no route type'}] order ${route.order || '—'} — ${route.sys_id}`);
    lines.push(`    screen type: ${referenceLabel(route.screen_type)} | parent macroponent: ${referenceLabel(route.parent_macroponent)}`);
    if (route.screens_state !== 'ok') {
      lines.push(`    screens: not readable (${route.screens_state})`);
      continue;
    }
    if (route.screens.length === 0) {
      lines.push('    screens: none — no sys_ux_screen row has this app config and screen type');
      continue;
    }
    for (const screen of route.screens) {
      const mark = screen.missing_macroponent ? ' ⚠ macroponent reference unresolved' : '';
      lines.push(`    - ${screen.name || '(unnamed screen)'} [${screen.sys_id}] → macroponent ${referenceLabel(screen.macroponent)}${mark}`);
    }
    if (route.screens_truncated) lines.push(`    … more than ${bounds.screens_per_route.limit} screens; raise --screens`);
  }

  lines.push('');
  lines.push(`▶ PAGE PROPERTIES (${data.page_properties.length} shown, limit ${bounds.page_properties.limit}${data.page_properties_truncated ? ', truncated' : ''})`);
  lines.push('─'.repeat(50));
  if (data.page_properties.length === 0) {
    lines.push(`  (${data.coverage.components.page_properties === 'ok' ? 'no page properties on this workspace' : `not readable: ${data.coverage.components.page_properties}`})`);
  }
  for (const property of data.page_properties) {
    const scope = property.route?.sys_id ? `route ${property.route.sys_id}` : 'workspace';
    const value = property.value_truncated ? `${property.value}… [${property.value_bytes} bytes, truncated]` : property.value;
    lines.push(`  ${property.name} [${property.type || 'no type'}] (${scope}) ${property.sys_id}`);
    if (value) lines.push(`    ${value.replace(/\r?\n/g, '\n    ')}`);
  }

  lines.push('');
  lines.push(`▶ DASHBOARDS (${data.dashboards.length} shown, limit ${bounds.dashboards.limit}${data.dashboards_truncated ? ', truncated' : ''}; ${bounds.widgets_per_dashboard.limit} widgets each)`);
  lines.push('─'.repeat(50));
  if (data.dashboards.length === 0) {
    lines.push(`  (${data.coverage.components.dashboards === 'ok' ? 'no dashboard is attached to this experience' : `not readable: ${data.coverage.components.dashboards}`})`);
  }
  for (const dashboard of data.dashboards) {
    lines.push(`  ${dashboard.name} [${dashboard.sys_id}] — ${dashboard.widget_count} widget(s)${dashboard.widgets_truncated ? '+' : ''}`);
    if (dashboard.widgets_state !== 'ok') lines.push(`    widgets: not readable (${dashboard.widgets_state})`);
    for (const widget of dashboard.widgets) {
      const component = widget.component?.sys_id
        ? ` → ${widget.component.name || widget.component.sys_id} (${widget.component.sys_id})`
        : '';
      // A widget may reference a visualization only; say what it has instead
      // of dereferencing a missing component.
      const visualization = component
        ? ''
        : widget.visualization?.sys_id
          ? ` → no component reference (visualization ${widget.visualization.sys_id})`
          : ' → no component reference';
      lines.push(`    - ${widget.name || '(unnamed widget)'} [${widget.sys_id}]${component}${visualization}`);
    }
  }

  lines.push('');
  lines.push(`Bounds: routes ≤ ${bounds.routes.limit}, screens per route ≤ ${bounds.screens_per_route.limit}, page properties ≤ ${bounds.page_properties.limit}, dashboards ≤ ${bounds.dashboards.limit}, widgets per dashboard ≤ ${bounds.widgets_per_dashboard.limit}, property value ≤ ${bounds.page_properties.value_bytes} bytes.`);
  lines.push(`Reads: ${data.reads.count} table read(s) — ${data.reads.tables.join(', ')}`);
  if (data.coverage.notes.length > 0) {
    lines.push('⚠ Partial workspace — a join is unresolved or a table was not readable:');
    for (const item of data.coverage.notes) {
      lines.push(`  ${item.table}: ${item.state} — ${item.reason}`);
    }
  } else if (!data.coverage.complete) {
    lines.push('⚠ Partial workspace — at least one section is truncated; raise the matching bound to read it.');
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
}
