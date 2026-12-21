import { randomUUID } from 'node:crypto';
import { errAPI, errUsage, errUsageHint, errNotFound, errAmbiguous } from './errors.js';
import { read, raw, text, isSysId, showDashboard } from './dashboards.js';
import { permissionRow } from './dashboards-access.js';
import { assertMutationScope } from './intended-context.js';

// Dashboard-level writes for `jsn dashboards`: update (and rename), clone, delete, share and
// unshare. Every input and every row a write depends on is read and checked before the first
// write; each write is read back, and a write that fails part way names what it left behind.
const NOTHING = 'Nothing was written.';
const newId = () => randomUUID().replaceAll('-', '');

function name(flag, value, max = 100) {
  const v = typeof value === 'string' ? value.trim() : '';
  if (!v || v.length > max || /[\^\r\n]/.test(v)) throw errUsage(`${flag} must be 1 to ${max} characters, without ^ or a line break. ${NOTHING}`);
  return v;
}

// Every matching row, or a refusal: a write never treats rows ACLs keep from the profile as absent.
export async function readAll(sdk, table, query, limit, fieldList) {
  const meta = {};
  const rows = await read(sdk, table, query, limit, 0, fieldList, meta);
  if (Number.isSafeInteger(meta.total) && meta.total > rows.length && rows.length < limit) throw errUsage(`${meta.total - rows.length} ${table} row(s) matching ${query.split('^')[0]} are hidden from this profile by ACLs, so jsn cannot check them. ${NOTHING}`);
  return rows;
}

async function nameFree(sdk, value, except) {
  const taken = await readAll(sdk, 'par_dashboard', `name=${value}`, 2, 'sys_id,name');
  const other = taken.find(row => raw(row.sys_id) !== except);
  if (other) throw errUsageHint(`Dashboard ${raw(other.sys_id)} is already named "${value}". ${NOTHING}`, `See it: jsn dashboards show ${raw(other.sys_id)}`);
}

// The dashboard a write names: its sys_id or exact name (show's partial match is refused), with
// every widget read, and its scope checked against the verified capture context.
// checkScope false is for a dashboard only read (clone's source); the copy lands in the selected scope.
export async function targetDashboard(app, identifier, verb, { checkScope = true } = {}) {
  const board = await showDashboard(app.sdk, identifier, { widgets: 500 });
  if (!isSysId(String(identifier)) && board.dashboard.name.toLowerCase() !== String(identifier).trim().toLowerCase()) {
    throw errUsageHint(`No dashboard is named "${identifier}"; the nearest is "${board.dashboard.name}". ${NOTHING}`, `Use its name or sys_id: jsn dashboards ${verb} ${board.dashboard.sys_id} ...`);
  }
  if (board.pagination.has_more) throw errUsage(`Dashboard ${board.dashboard.sys_id} has more than 500 widgets; ${verb} reads every widget first. ${NOTHING}`);
  if (checkScope) assertMutationScope(app.mutationContext, board.dashboard.scope?.sys_id, 'Dashboard');
  return board;
}

// ---- update ----

export async function planUpdate(app, argv) {
  const changes = {};
  if (argv.name !== undefined) changes.name = name('--name', argv.name);
  if (argv.description !== undefined) {
    if (typeof argv.description !== 'string' || argv.description.length > 4000) throw errUsage(`--description must be at most 4000 characters. ${NOTHING}`);
    changes.description = argv.description;
  }
  if (argv.active !== undefined) {
    if (!['true', 'false'].includes(String(argv.active))) throw errUsage(`--active must be true or false. ${NOTHING}`);
    changes.active = String(argv.active);
  }
  if (!Object.keys(changes).length) throw errUsage(`Give --name, --description or --active. ${NOTHING}`);
  const board = await targetDashboard(app, argv.dashboard, 'update');
  const d = board.dashboard;
  const before = { name: d.name, description: d.description, active: String(d.active) };
  for (const key of Object.keys(changes)) if (changes[key] === before[key]) delete changes[key];
  if (!Object.keys(changes).length) throw errUsage(`Dashboard "${d.name}" already has those values. ${NOTHING}`);
  if (changes.name) await nameFree(app.sdk, changes.name, d.sys_id);
  return { dashboard: d, before: Object.fromEntries(Object.keys(changes).map(key => [key, before[key]])), changes };
}

export async function applyUpdate(sdk, plan) {
  await sdk.update('par_dashboard', plan.dashboard.sys_id, plan.changes);
  const back = await showDashboard(sdk, plan.dashboard.sys_id).catch(error => { throw errAPI(200, `Dashboard ${plan.dashboard.sys_id} was updated but did not read back: ${error.message}`); });
  const now = { name: back.dashboard.name, description: back.dashboard.description, active: String(back.dashboard.active) };
  const wrong = Object.keys(plan.changes).filter(key => now[key] !== plan.changes[key]);
  if (wrong.length) throw errAPI(200, `Dashboard ${plan.dashboard.sys_id} was updated but reads back differently for ${wrong.join(', ')}.`);
  return back.dashboard;
}

// ---- clone ----

const ROWS = {
  par_dashboard_tab: 'sys_id,dashboard,name,order,active,background_color',
  par_dashboard_canvas: 'sys_id,dashboard,dashboard_tab,layout',
  par_dashboard_widget: 'sys_id,canvas,name,component,stored_component,visualization,x,y,w,h,component_props,widget_props,required_translations',
  par_dashboard_widget_group: 'sys_id,canvas,name,x,y,w,h,properties',
  par_dashboard_widget_group_mapping: 'sys_id,group,widget',
  par_dashboard_filter: 'sys_id,dashboard,name,description,filters',
};

// Every sys_id of the source that appears in a copied value is replaced by its copy's, so layout
// copies, filter links (filtersFollowing, cascadeScope) and group members point at the clone.
const remap = (value, ids) => String(value ?? '').replace(/[0-9a-f]{32}/g, id => ids.get(id) ?? id);

export async function planClone(app, argv) {
  const cloneName = name('--name', argv.name);
  const board = await targetDashboard(app, argv.dashboard, 'clone', { checkScope: false });
  const d = board.dashboard;
  if (d.experience) throw errUsage(`Dashboard "${d.name}" belongs to the ${d.experience.name || d.experience.sys_id} experience, a technical dashboard, which the platform does not duplicate. ${NOTHING}`);
  await nameFree(app.sdk, cloneName);
  const sdk = app.sdk, id = d.sys_id;
  const tabs = await read(sdk, 'par_dashboard_tab', `dashboard=${id}^ORDERBYorder`, 51, 0, ROWS.par_dashboard_tab);
  const canvases = await read(sdk, 'par_dashboard_canvas', `dashboard=${id}`, 52, 0, ROWS.par_dashboard_canvas);
  const canvasIds = canvases.map(row => raw(row.sys_id));
  const widgets = canvasIds.length ? await read(sdk, 'par_dashboard_widget', `canvasIN${canvasIds.join(',')}^ORDERBYsys_id`, 501, 0, ROWS.par_dashboard_widget) : [];
  const groups = canvasIds.length ? await read(sdk, 'par_dashboard_widget_group', `canvasIN${canvasIds.join(',')}`, 501, 0, ROWS.par_dashboard_widget_group) : [];
  const members = groups.length ? await read(sdk, 'par_dashboard_widget_group_mapping', `groupIN${groups.map(row => raw(row.sys_id)).join(',')}`, 2001, 0, ROWS.par_dashboard_widget_group_mapping) : [];
  const filters = await read(sdk, 'par_dashboard_filter', `dashboard=${id}`, 101, 0, ROWS.par_dashboard_filter);
  // The rows must be the ones show read: same tabs, canvases and widgets, all of this dashboard.
  if (tabs.length !== board.tabs.length || canvases.length !== board.canvases.length || widgets.length !== board.widget_count || groups.length > 500 || members.length > 2000 || filters.length > 100
    || tabs.some(row => raw(row.dashboard) !== id) || canvases.some(row => raw(row.dashboard) !== id) || filters.some(row => raw(row.dashboard) !== id)
    || widgets.some(row => !canvasIds.includes(raw(row.canvas))) || groups.some(row => !canvasIds.includes(raw(row.canvas)))) {
    throw errAPI(200, `Dashboard ${id} changed while it was read, or returned rows of another dashboard. ${NOTHING}`);
  }
  const [source] = await read(sdk, 'par_dashboard', `sys_id=${id}`, 1, 0, 'sys_id,grid');
  if (raw(source?.sys_id) !== id) throw errAPI(200, `Dashboard ${id} did not read back. ${NOTHING}`);
  const me = await read(sdk, 'sys_user', 'user_name=javascript:gs.getUserName()', 2, 0, 'sys_id,user_name');
  if (me.length !== 1) throw errAPI(200, `The profile's own sys_user row could not be read, so the copy could not be given an owner. ${NOTHING}`);
  const ids = new Map([[id, newId()], ...[...tabs, ...canvases, ...widgets, ...groups, ...members, ...filters].map(row => [raw(row.sys_id), newId()])]);
  const copy = (table, row) => {
    const out = { sys_id: ids.get(raw(row.sys_id)) };
    for (const field of ROWS[table].split(',').slice(1)) if (raw(row[field]) !== '') out[field] = remap(raw(row[field]), ids);
    return { table, body: out };
  };
  // Parents before children, as the editor saves them; layouts are written with their final ids.
  const rows = [
    { table: 'par_dashboard', body: { sys_id: ids.get(id), name: cloneName, active: String(d.active), grid: raw(source.grid) || '48', ...(d.description ? { description: d.description } : {}) } },
    ...tabs.map(row => copy('par_dashboard_tab', row)),
    ...canvases.map(row => copy('par_dashboard_canvas', row)),
    ...widgets.map(row => copy('par_dashboard_widget', row)),
    ...groups.map(row => copy('par_dashboard_widget_group', row)),
    ...members.map(row => copy('par_dashboard_widget_group_mapping', row)),
    ...filters.map(row => copy('par_dashboard_filter', row)),
    { table: 'par_dashboard_permission', body: { sys_id: newId(), dashboard: ids.get(id), user: raw(me[0].sys_id), owner: 'true', can_read: 'true', can_write: 'true', can_share: 'true' } },
  ];
  return { source: board, name: cloneName, sys_id: ids.get(id), owner: text(me[0].user_name), rows, counts: { tabs: tabs.length, canvases: canvases.length, widgets: widgets.length, groups: groups.length, saved_filters: filters.length } };
}

export async function applyClone(sdk, plan) {
  const written = [];
  try {
    for (const { table, body } of plan.rows) {
      const row = await sdk.create(table, body);
      if (row?.sys_id !== body.sys_id) throw new Error(`creating ${table} returned ${row?.sys_id ? `sys_id ${row.sys_id}, not ${body.sys_id}` : 'no sys_id'}`);
      written.push(`${table} ${body.sys_id}`);
    }
  } catch (error) {
    if (!written.length) throw error;
    throw errAPI(200, `The clone "${plan.name}" is only partly written (${error.message}): ${written.length} of ${plan.rows.length} rows. Delete it with: jsn dashboards delete ${plan.sys_id} --yes`);
  }
  const where = `Dashboard "${plan.name}" (${plan.sys_id}) was cloned`;
  const back = await showDashboard(sdk, plan.sys_id, { widgets: 500 }).catch(error => { throw errAPI(200, `${where} but did not read back: ${error.message}`); });
  const shape = board => board.widgets.map(widget => JSON.stringify([widget.tab, widget.component?.sys_id, widget.saved_visualization?.sys_id ?? null, widget.x, widget.y, widget.w, widget.h, widget.reads, widget.filters])).sort();
  const layoutOk = board => board.canvases.every(canvas => !canvas.layout_error && !canvas.layout_mismatch);
  const ok = back.dashboard.name === plan.name && JSON.stringify(back.tabs.map(tab => [tab.name, tab.order])) === JSON.stringify(plan.source.tabs.map(tab => [tab.name, tab.order]))
    && JSON.stringify(shape(back)) === JSON.stringify(shape(plan.source)) && (layoutOk(back) || !layoutOk(plan.source));
  if (!ok) throw errAPI(200, `${where} but reads back differently from the source. Compare: jsn dashboards show ${plan.sys_id}`);
  return back;
}

// ---- delete ----

export async function planDelete(app, argv) {
  const board = await targetDashboard(app, argv.dashboard, 'delete');
  const d = board.dashboard, id = d.sys_id, sdk = app.sdk;
  if (d.experience) throw errUsage(`Dashboard "${d.name}" is a technical dashboard of the ${d.experience.name || d.experience.sys_id} experience; deleting it also deletes its UI Builder page, so jsn leaves it to UI Builder. ${NOTHING}`);
  const exports = await readAll(sdk, 'par_export_dashboard', `dashboard=${id}`, 21, 'sys_id,dashboard');
  if (exports.length) throw errUsage(`Dashboard "${d.name}" is exported by ${exports.length > 20 ? 'more than 20' : exports.length} scheduled export row(s) (${exports.slice(0, 5).map(row => raw(row.sys_id)).join(', ')}); delete or change those schedules first. ${NOTHING}`);
  const count = async (table, query) => (await readAll(sdk, table, query, 1001, 'sys_id')).length;
  const cascade = {
    tabs: board.tabs.length, canvases: board.canvases.length, widgets: board.widget_count, groups: board.groups.length,
    permissions: await count('par_dashboard_permission', `dashboard=${id}`), experiences: await count('par_dashboard_visibility', `dashboard=${id}`),
    saved_filters: await count('par_dashboard_filter', `dashboard=${id}`), user_settings: await count('par_dashboard_user_metadata', `dashboard=${id}`),
  };
  return { dashboard: d, cascade };
}

export async function applyDelete(sdk, plan) {
  const id = plan.dashboard.sys_id;
  await sdk.delete('par_dashboard', id);
  // The platform cascades the delete to tabs, canvases, widgets, permissions and the rest; check both.
  const left = [...await read(sdk, 'par_dashboard', `sys_id=${id}`, 1, 0, 'sys_id'), ...await read(sdk, 'par_dashboard_tab', `dashboard=${id}`, 1, 0, 'sys_id'), ...await read(sdk, 'par_dashboard_permission', `dashboard=${id}`, 1, 0, 'sys_id')];
  if (left.length) throw errAPI(200, `Dashboard ${id} was deleted but rows remain (${left.map(row => raw(row.sys_id)).join(', ')}).`);
}

// ---- share and unshare ----

const SUBJECTS = { user: ['sys_user', 'user_name'], group: ['sys_user_group', 'name'], role: ['sys_user_role', 'name'] };
const PERMISSION_FIELDS = 'sys_id,dashboard,user,group,role,can_read,can_write,can_share,owner';

function subjectArg(argv) {
  const given = Object.keys(SUBJECTS).filter(key => argv[key] !== undefined);
  if (given.length !== 1) throw errUsage(`Give exactly one of --user, --group or --role. ${NOTHING}`);
  const value = String(argv[given[0]]).trim();
  if (!value || /[\^\r\n,]/.test(value)) throw errUsage(`--${given[0]} must be a name or sys_id, without ^, a comma or a line break. ${NOTHING}`);
  return { type: given[0], value };
}

async function resolveSubject(sdk, { type, value }) {
  const [table, field] = SUBJECTS[type];
  const rows = await read(sdk, table, isSysId(value) ? `sys_id=${value}` : `${field}=${value}`, 2, 0, `sys_id,${field}`);
  if (!rows.length) throw errNotFound(type, value);
  if (rows.length > 1) throw errAmbiguous(`${type}s named "${value}"`, rows.map(row => raw(row.sys_id)));
  if (isSysId(value) && raw(rows[0].sys_id) !== value.toLowerCase()) throw errAPI(200, `${table} returned another row than ${value}. ${NOTHING}`);
  return { type, sys_id: raw(rows[0].sys_id), name: text(rows[0][field]) };
}

export async function planShare(app, argv, verb) {
  const given = subjectArg(argv);
  if (verb === 'unshare' && (argv.write !== undefined || argv.share !== undefined)) throw errUsage(`unshare takes no --write or --share. ${NOTHING}`);
  const board = await targetDashboard(app, argv.dashboard, verb);
  const subject = await resolveSubject(app.sdk, given);
  const rows = await readAll(app.sdk, 'par_dashboard_permission', `dashboard=${board.dashboard.sys_id}^${subject.type}=${subject.sys_id}`, 6, PERMISSION_FIELDS);
  if (rows.some(row => raw(row.dashboard) !== board.dashboard.sys_id || raw(row[subject.type]) !== subject.sys_id)) throw errAPI(200, `par_dashboard_permission returned a row of another dashboard or ${subject.type}. ${NOTHING}`);
  const existing = rows.map(permissionRow);
  if (existing.some(row => row.owner)) throw errUsage(`${subject.type} ${subject.name} owns "${board.dashboard.name}"; jsn does not change or remove an owner row. ${NOTHING}`);
  if (existing.length > 1) throw errUsage(`${subject.type} ${subject.name} has ${existing.length} permission rows on "${board.dashboard.name}" (${existing.map(row => row.sys_id).join(', ')}); remove the extras first. ${NOTHING}`);
  const row = existing[0] || null;
  if (verb === 'unshare' && !row) throw errUsage(`"${board.dashboard.name}" is not shared with ${subject.type} ${subject.name}. ${NOTHING}`);
  const wanted = { can_read: 'true', can_write: String(Boolean(argv.write)), can_share: String(Boolean(argv.share)) };
  if (verb === 'share' && row && row.read && row.write === Boolean(argv.write) && row.share === Boolean(argv.share)) throw errUsage(`"${board.dashboard.name}" is already shared with ${subject.type} ${subject.name} with those rights. ${NOTHING}`);
  return { dashboard: board.dashboard, subject, row, wanted, action: verb === 'unshare' ? 'delete' : row ? 'update' : 'insert' };
}

export async function applyShare(sdk, plan) {
  const { dashboard, subject } = plan;
  let id = plan.row?.sys_id;
  if (plan.action === 'insert') {
    const made = await sdk.create('par_dashboard_permission', { dashboard: dashboard.sys_id, [subject.type]: subject.sys_id, owner: 'false', ...plan.wanted });
    if (!isSysId(made?.sys_id)) throw errAPI(200, `Sharing "${dashboard.name}" returned no sys_id; check jsn dashboards access ${dashboard.sys_id}.`);
    id = made.sys_id;
  } else if (plan.action === 'update') await sdk.update('par_dashboard_permission', id, plan.wanted);
  else await sdk.delete('par_dashboard_permission', id);
  const back = (await read(sdk, 'par_dashboard_permission', `sys_id=${id}`, 1, 0, PERMISSION_FIELDS)).map(permissionRow)[0];
  if (plan.action === 'delete') {
    if (back) throw errAPI(200, `Permission ${id} was deleted but still reads back.`);
    return null;
  }
  const ok = back && back.subject?.sys_id === subject.sys_id && back.read && back.write === (plan.wanted.can_write === 'true') && back.share === (plan.wanted.can_share === 'true') && !back.owner;
  if (!ok) throw errAPI(200, `Permission ${id} was written but reads back differently; check jsn dashboards access ${dashboard.sys_id}.`);
  return back;
}
