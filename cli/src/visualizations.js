import { errAPI, errUsage, errUsageHint, errNotFound, errAmbiguous } from './errors.js';
import { read, raw, text, ref, isSysId, mismatch, decodeWidgetProps } from './dashboards.js';
import { bounded, userArg, resolveUser, membership, verdict, subjectLine, rights } from './dashboards-access.js';
import { readAll } from './dashboards-manage.js';
import { widgetProps, WIDGET_KINDS, KINDS, checkSource } from './dashboards-write.js';
import { assertMutationScope } from './intended-context.js';

// `jsn visualizations`: the Platform Analytics visualisation library (par_visualization, which
// extends analytics_visualization and par_component). A visualisation keeps its data sources in
// `properties` (the same JSON a dashboard widget keeps in component_props), and is shared through
// par_visualization_permission rows (one user, group or role; write and can_share; one owner).
const VIZ = 'par_visualization';
const PERMISSION = 'par_visualization_permission';
const VIZ_FIELDS = 'sys_id,name,description,active,certified,type,macroponent,properties,sys_scope,sys_created_by,sys_updated_on';
const PERMISSION_FIELDS = 'sys_id,component,user,group,role,owner,write,can_share';
// A visualisation is never refused to these roles, whatever its rows say.
const ADMIN_ROLES = ['admin', 'viz_admin'];
const NOTHING = 'Nothing was written.';

const yes = value => raw(value) === 'true';
const vizPermission = row => {
  const owner = yes(row.owner), write = owner || yes(row.write);
  const subject = ['user', 'group', 'role'].filter(key => raw(row[key])).map(type => ({ type, sys_id: raw(row[type]), name: text(row[type]) && text(row[type]) !== raw(row[type]) ? text(row[type]) : null }));
  return { sys_id: raw(row.sys_id), subject: subject.length === 1 ? subject[0] : null, owner, read: true, write, share: owner || yes(row.can_share) };
};

function page(limit, offset) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw errUsage('--limit must be an integer from 1 to 100.');
  if (!Number.isSafeInteger(offset) || offset < 0) throw errUsage('--offset must be a nonnegative integer.');
}

const summary = row => ({ sys_id: raw(row.sys_id), name: text(row.name), type: text(row.type) || null, component: ref(row.macroponent), active: yes(row.active), certified: yes(row.certified), scope: ref(row.sys_scope) });

export async function listVisualizations(sdk, { limit = 20, offset = 0, query = '' } = {}) {
  page(limit, offset);
  const rows = await read(sdk, VIZ, [query, 'ORDERBYname', 'ORDERBYsys_id'].filter(Boolean).join('^'), limit + 1, offset, VIZ_FIELDS);
  const hasMore = rows.length > limit;
  const records = rows.slice(0, limit).map(summary);
  return { count: records.length, records, pagination: { limit, offset, has_more: hasMore, next_offset: hasMore ? offset + limit : null } };
}

// A sys_id or exact name; else the one name containing it (reads), never for a write.
export async function resolveVisualization(sdk, identifier, { exact = false } = {}) {
  const value = String(identifier ?? '').trim();
  if (!value || /[\^\r\n]/.test(value)) throw errUsage('Name the visualisation by sys_id or name, without ^ or a line break.');
  if (isSysId(value)) {
    const [row] = await read(sdk, VIZ, `sys_id=${value}`, 1, 0, VIZ_FIELDS);
    if (!row) throw errNotFound('visualization', value);
    if (raw(row.sys_id) !== value.toLowerCase()) throw mismatch(VIZ, 'sys_id', value);
    return row;
  }
  const named = await read(sdk, VIZ, `name=${value}`, 2, 0, VIZ_FIELDS);
  if (named.length === 1) return named[0];
  if (named.length > 1) throw errAmbiguous(`visualizations named "${value}"`, named.map(row => raw(row.sys_id)));
  if (exact) throw errUsageHint(`No visualisation is named "${value}". ${NOTHING}`, `Find it: jsn visualizations list --query "nameLIKE${value}"`);
  const like = await read(sdk, VIZ, `nameLIKE${value}^ORDERBYname`, 6, 0, VIZ_FIELDS);
  if (like.length === 1) return like[0];
  if (!like.length) throw errNotFound('visualization', value);
  throw errAmbiguous(`visualizations whose name contains "${value}"`, like.slice(0, 5).map(row => `${raw(row.sys_id)} ${text(row.name)}`));
}

// Where a visualisation is placed: dashboard widgets that store it, and scheduled exports that send it.
async function usage(sdk, id) {
  // A business rule moves `visualization` into `stored_component`; older rows may still hold either.
  const stored = await bounded(sdk, 'par_dashboard_widget', `stored_component=${id}`, 500, 'sys_id,canvas,stored_component,visualization');
  const direct = await bounded(sdk, 'par_dashboard_widget', `visualization=${id}^stored_component!=${id}`, 500, 'sys_id,canvas,stored_component,visualization');
  const widgets = Object.assign([...stored, ...direct], { hidden: stored.hidden + direct.hidden });
  if (widgets.some(w => raw(w.stored_component) !== id && raw(w.visualization) !== id)) throw mismatch('par_dashboard_widget', 'stored_component', id);
  const canvasIds = [...new Set(widgets.map(row => raw(row.canvas)))];
  const canvases = canvasIds.length ? await bounded(sdk, 'par_dashboard_canvas', `sys_idIN${canvasIds.join(',')}`, canvasIds.length, 'sys_id,dashboard,dashboard_tab') : Object.assign([], { hidden: 0 });
  const byCanvas = new Map(canvases.map(row => [raw(row.sys_id), row]));
  const dashboards = new Map();
  for (const widget of widgets) {
    const canvas = byCanvas.get(raw(widget.canvas));
    const key = canvas ? raw(canvas.dashboard) : '';
    if (!dashboards.has(key)) dashboards.set(key, { dashboard: canvas ? ref(canvas.dashboard) : null, widgets: [] });
    dashboards.get(key).widgets.push({ sys_id: raw(widget.sys_id), tab: canvas ? text(canvas.dashboard_tab) || null : null });
  }
  // An export names its visualisations in a list field, and a schedule (sysauto_par) its exports in
  // another; both tables are small, so they are read whole and matched by raw sys_id here.
  const exportRows = await bounded(sdk, 'par_export_visualization', 'ORDERBYsys_id', 5000, 'sys_id,visualizations,file_type');
  const mine = exportRows.filter(row => raw(row.visualizations).split(',').includes(id));
  const schedules = mine.length ? await bounded(sdk, 'sysauto_par', 'ORDERBYsys_id', 5000, 'sys_id,name,to_export,active') : Object.assign([], { hidden: 0 });
  const exports = mine.map(row => {
    const schedule = schedules.find(item => raw(item.to_export).split(',').includes(raw(row.sys_id)));
    return { sys_id: raw(row.sys_id), schedule: schedule ? { sys_id: raw(schedule.sys_id), name: text(schedule.name), active: yes(schedule.active) } : null, file_type: raw(row.file_type) || null };
  });
  return {
    dashboards: [...dashboards.values()], widget_count: widgets.length, exports,
    hidden_rows: widgets.hidden + canvases.hidden + exportRows.hidden + schedules.hidden,
  };
}

// withUsage false skips the dashboard and export scan, for a write's readback.
export async function showVisualization(sdk, identifier, { user, withUsage = true } = {}) {
  const who = user === undefined ? undefined : userArg(user);
  const row = await resolveVisualization(sdk, identifier);
  const id = raw(row.sys_id);
  const permissionRows = await bounded(sdk, PERMISSION, `component=${id}^ORDERBYsys_id`, 500, PERMISSION_FIELDS);
  if (permissionRows.some(item => raw(item.component) !== id)) throw mismatch(PERMISSION, 'component', id);
  const data = {
    visualization: { ...summary(row), description: text(row.description) || null, created_by: text(row.sys_created_by) || null, updated: text(row.sys_updated_on) || null },
    ...decodeWidgetProps(raw(row.properties)),
    permissions: permissionRows.map(vizPermission), hidden_permissions: permissionRows.hidden,
    ...(withUsage ? { usage: await usage(sdk, id) } : {}),
  };
  if (who !== undefined) {
    const found = await resolveUser(sdk, who);
    const member = await membership(sdk, found, ADMIN_ROLES);
    data.user = { sys_id: raw(found.sys_id), user_name: text(found.user_name), active: yes(found.active), ...verdict(data.permissions, { ...member, userId: raw(found.sys_id) }) };
  }
  return data;
}

export function formatVisualization(data) {
  const v = data.visualization;
  const lines = [`${v.name} [${v.sys_id}]${v.active ? '' : ' (inactive)'}${v.certified ? ' (certified)' : ''}`, `Type: ${v.type || v.component?.name || 'unknown'}; scope ${v.scope?.name || v.scope?.sys_id || 'unknown'}`];
  if (v.description) lines.push(v.description);
  for (const source of data.reads) lines.push(source.indicator ? `Reads indicator ${source.indicator}` : `Reads ${source.table}${source.filter ? ` where ${source.filter}` : ''}`);
  if (!data.reads.length) lines.push('Reads no data source of its own.');
  lines.push('', `Shared with (${data.permissions.length} row(s)):`);
  for (const row of data.permissions) lines.push(`  ${subjectLine(row.subject)}: ${row.owner ? 'owner (read, write, share)' : rights(row)} [${row.sys_id}]`);
  if (data.hidden_permissions) lines.push(`  ${data.hidden_permissions} more row(s) are hidden from this profile by ACLs.`);
  lines.push(`admin and viz_admin can also open, edit and share it.`);
  const u = data.usage;
  lines.push('', `Placed on ${u.dashboards.length} dashboard(s) in ${u.widget_count} widget(s); in ${u.exports.length} scheduled export(s).`);
  for (const item of u.dashboards) lines.push(`  ${item.dashboard ? `${item.dashboard.name} [${item.dashboard.sys_id}]` : 'a canvas this profile cannot read or that no longer exists'}: ${item.widgets.map(widget => widget.sys_id).join(', ')}`);
  for (const item of u.exports) lines.push(`  export ${item.sys_id} (${item.file_type || 'unknown type'}) in schedule ${item.schedule?.name || item.schedule?.sys_id || 'none'}`);
  if (u.hidden_rows) lines.push(`  ${u.hidden_rows} more usage row(s) are hidden from this profile by ACLs.`);
  if (data.user) {
    const user = data.user;
    lines.push('', `${user.user_name}${user.active ? '' : ' (inactive)'}:`);
    for (const key of ['read', 'write', 'share']) lines.push(`  ${key}: ${user[key] ? `yes, by ${user.why[key]}` : data.hidden_permissions ? 'not by any row this profile can read' : 'no'}`);
  }
  return lines.join('\n');
}

export function formatVisualizationList(data) {
  if (!data.records.length) return 'No visualisations match.';
  return [...data.records.map(row => `${row.name} [${row.sys_id}] ${row.type || row.component?.name || ''}${row.active ? '' : ' (inactive)'}`), ...(data.pagination.has_more ? [`More: --offset ${data.pagination.next_offset}`] : [])].join('\n');
}

// ---- writes ----

async function me(sdk) {
  const rows = await read(sdk, 'sys_user', 'user_name=javascript:gs.getUserName()', 2, 0, 'sys_id,user_name');
  if (rows.length !== 1) throw errAPI(200, `The profile's own sys_user row could not be read. ${NOTHING}`);
  return { sys_id: raw(rows[0].sys_id), user_name: text(rows[0].user_name) };
}

function nameArg(flag, value) {
  const v = typeof value === 'string' ? value.trim() : '';
  if (!v || v.length > 100 || /[\^\r\n]/.test(v)) throw errUsage(`${flag} must be 1 to 100 characters, without ^ or a line break. ${NOTHING}`);
  return v;
}

async function nameFree(sdk, value, except) {
  const other = (await readAll(sdk, VIZ, `name=${value}`, 2, 'sys_id,name')).find(row => raw(row.sys_id) !== except);
  if (other) throw errUsageHint(`Visualisation ${raw(other.sys_id)} is already named "${value}". ${NOTHING}`, `See it: jsn visualizations show ${raw(other.sys_id)}`);
}

export async function planCreate(app, argv) {
  const name = nameArg('--name', argv.name);
  const kind = KINDS[argv.type];
  if (!kind) throw errUsage(`--type must be one of ${WIDGET_KINDS.join(', ')}. ${NOTHING}`);
  const source = await checkSource(app, argv);
  await source.verify();
  await nameFree(app.sdk, name);
  const owner = await me(app.sdk);
  const props = widgetProps(argv.type, { ...source, title: name });
  return { name, type: argv.type, component: kind.component, label: kind.label, description: argv.description === undefined ? '' : String(argv.description), props, owner, reads: decodeWidgetProps(JSON.stringify(props)).reads };
}

export async function applyCreate(sdk, plan) {
  const made = await sdk.create(VIZ, { name: plan.name, macroponent: plan.component, properties: JSON.stringify(plan.props), active: 'true', ...(plan.description ? { description: plan.description } : {}) });
  if (!isSysId(made?.sys_id)) throw errAPI(200, `Creating visualisation "${plan.name}" returned no sys_id; check jsn visualizations list --query "name=${plan.name}".`);
  const where = `Visualisation "${plan.name}" (${made.sys_id}) was created`;
  // The library's create screen writes the owner row itself; jsn does the same unless a rule did.
  const owners = await readAll(sdk, PERMISSION, `component=${made.sys_id}^owner=true`, 2, PERMISSION_FIELDS)
    .catch(error => { throw errAPI(200, `${where} but its owner row could not be checked (${error.message}). Check: jsn visualizations show ${made.sys_id}`); });
  if (!owners.length) {
    try { await sdk.create(PERMISSION, { component: made.sys_id, user: plan.owner.sys_id, owner: 'true', write: 'true', can_share: 'true' }); }
    catch (error) { throw errAPI(200, `${where} but its owner row was not (${error.message}), so only admins can open it. Delete it with: jsn visualizations delete ${made.sys_id} --yes`); }
  }
  const back = await showVisualization(sdk, made.sys_id, { withUsage: false }).catch(error => { throw errAPI(200, `${where} but did not read back: ${error.message}`); });
  const ok = back.visualization.name === plan.name && back.visualization.component?.sys_id === plan.component && JSON.stringify(back.reads) === JSON.stringify(plan.reads)
    && back.permissions.filter(row => row.owner).length === 1 && back.permissions.find(row => row.owner).subject?.sys_id === plan.owner.sys_id;
  if (!ok) throw errAPI(200, `${where} but reads back differently. Check: jsn visualizations show ${made.sys_id}`);
  return back;
}

async function target(app, identifier) {
  const row = await resolveVisualization(app.sdk, identifier, { exact: true });
  assertMutationScope(app.mutationContext, raw(row.sys_scope), 'Visualization');
  return row;
}

export async function planUpdate(app, argv) {
  const changes = {};
  if (argv.name !== undefined) changes.name = nameArg('--name', argv.name);
  if (argv.description !== undefined) changes.description = String(argv.description);
  if (argv.active !== undefined) {
    if (!['true', 'false'].includes(String(argv.active))) throw errUsage(`--active must be true or false. ${NOTHING}`);
    changes.active = String(argv.active);
  }
  if (argv.filter !== undefined && typeof argv.filter !== 'string') throw errUsage(`--filter must be an encoded query. ${NOTHING}`);
  if (!Object.keys(changes).length && argv.filter === undefined) throw errUsage(`Give --name, --description, --active or --filter. ${NOTHING}`);
  const row = await target(app, argv.visualization, 'update');
  const id = raw(row.sys_id);
  const before = { name: text(row.name), description: text(row.description), active: raw(row.active) };
  if (argv.filter !== undefined) {
    let props;
    try { props = JSON.parse(raw(row.properties)); } catch { /* refused below */ }
    const sources = Array.isArray(props?.dataSources) ? props.dataSources : [];
    // A list keeps its table and query at the top of its props; the others in one data source.
    const list = typeof props?.table === 'string' && !sources.length;
    if (list) {
      await (await checkSource(app, { table: props.table, filter: argv.filter, filterOnly: true })).verify();
      if ((props.query ?? '') !== argv.filter) { before.filter = props.query ?? ''; props.query = argv.filter; changes.properties = JSON.stringify(props); }
    } else if (sources.length !== 1 || sources[0].sourceType !== 'table') throw errUsage(`--filter changes a visualisation with one table data source; this one has ${sources.length ? `${sources.length} source(s) of type ${[...new Set(sources.map(item => item.sourceType))].join(', ')}` : 'none'}. ${NOTHING}`);
    else {
      await (await checkSource(app, { table: sources[0].tableOrViewName, filter: argv.filter, filterOnly: true })).verify();
      if ((sources[0].filterQuery ?? '') !== argv.filter) {
        before.filter = sources[0].filterQuery ?? '';
        sources[0] = { ...sources[0], filterQuery: argv.filter };
        changes.properties = JSON.stringify(props);
      }
    }
  }
  for (const key of ['name', 'description', 'active']) if (key in changes && changes[key] === before[key]) delete changes[key];
  if (!Object.keys(changes).length) throw errUsage(`Visualisation "${before.name}" already has those values. ${NOTHING}`);
  if (changes.name) await nameFree(app.sdk, changes.name, id);
  return { sys_id: id, name: before.name, before, changes, filter: argv.filter };
}

export async function applyUpdate(sdk, plan) {
  await sdk.update(VIZ, plan.sys_id, plan.changes);
  const back = await showVisualization(sdk, plan.sys_id, { withUsage: false }).catch(error => { throw errAPI(200, `Visualisation ${plan.sys_id} was updated but did not read back: ${error.message}`); });
  const v = back.visualization;
  const ok = (!plan.changes.name || v.name === plan.changes.name) && (!('description' in plan.changes) || (v.description || '') === plan.changes.description)
    && (!plan.changes.active || String(v.active) === plan.changes.active) && (!plan.changes.properties || back.reads[0]?.filter === plan.filter);
  if (!ok) throw errAPI(200, `Visualisation ${plan.sys_id} was updated but reads back differently. Check: jsn visualizations show ${plan.sys_id}`);
  return back;
}

const SUBJECTS = { user: ['sys_user', 'user_name'], group: ['sys_user_group', 'name'], role: ['sys_user_role', 'name'] };

export async function planShare(app, argv, verb) {
  const given = Object.keys(SUBJECTS).filter(key => argv[key] !== undefined);
  if (given.length !== 1) throw errUsage(`Give exactly one of --user, --group or --role. ${NOTHING}`);
  const value = String(argv[given[0]]).trim();
  if (!value || /[\^\r\n,]/.test(value)) throw errUsage(`--${given[0]} must be a name or sys_id, without ^, a comma or a line break. ${NOTHING}`);
  if (verb === 'unshare' && (argv.write !== undefined || argv.share !== undefined)) throw errUsage(`unshare takes no --write or --share. ${NOTHING}`);
  const row = await target(app, argv.visualization, verb);
  const id = raw(row.sys_id);
  const [table, field] = SUBJECTS[given[0]];
  const found = await read(app.sdk, table, isSysId(value) ? `sys_id=${value}` : `${field}=${value}`, 2, 0, `sys_id,${field}`);
  if (!found.length) throw errNotFound(given[0], value);
  if (found.length > 1) throw errAmbiguous(`${given[0]}s named "${value}"`, found.map(item => raw(item.sys_id)));
  const subject = { type: given[0], sys_id: raw(found[0].sys_id), name: text(found[0][field]) };
  const rows = (await readAll(app.sdk, PERMISSION, `component=${id}^${subject.type}=${subject.sys_id}`, 6, PERMISSION_FIELDS));
  if (rows.some(item => raw(item.component) !== id || raw(item[subject.type]) !== subject.sys_id)) throw mismatch(PERMISSION, 'component', id);
  const existing = rows.map(vizPermission);
  if (existing.some(item => item.owner)) throw errUsage(`${subject.type} ${subject.name} owns "${text(row.name)}"; jsn does not change or remove an owner row. ${NOTHING}`);
  if (existing.length > 1) throw errUsage(`${subject.type} ${subject.name} has ${existing.length} rows on "${text(row.name)}"; remove the extras first. ${NOTHING}`);
  const current = existing[0] || null;
  if (verb === 'unshare' && !current) throw errUsage(`"${text(row.name)}" is not shared with ${subject.type} ${subject.name}. ${NOTHING}`);
  const wanted = { write: String(Boolean(argv.write)), can_share: String(Boolean(argv.share)) };
  if (verb === 'share' && current && current.write === Boolean(argv.write) && current.share === Boolean(argv.share)) throw errUsage(`"${text(row.name)}" is already shared with ${subject.type} ${subject.name} with those rights. ${NOTHING}`);
  return { visualization: { sys_id: id, name: text(row.name) }, subject, row: current, wanted, action: verb === 'unshare' ? 'delete' : current ? 'update' : 'insert' };
}

export async function applyShare(sdk, plan) {
  const { visualization, subject } = plan;
  let id = plan.row?.sys_id;
  if (plan.action === 'insert') {
    const made = await sdk.create(PERMISSION, { component: visualization.sys_id, [subject.type]: subject.sys_id, owner: 'false', ...plan.wanted });
    if (!isSysId(made?.sys_id)) throw errAPI(200, `Sharing "${visualization.name}" returned no sys_id; check jsn visualizations show ${visualization.sys_id}.`);
    id = made.sys_id;
  } else if (plan.action === 'update') await sdk.update(PERMISSION, id, plan.wanted);
  else await sdk.delete(PERMISSION, id);
  const back = (await read(sdk, PERMISSION, `sys_id=${id}`, 1, 0, PERMISSION_FIELDS)).map(vizPermission)[0];
  if (plan.action === 'delete') {
    if (back) throw errAPI(200, `Permission ${id} was deleted but still reads back.`);
    return null;
  }
  const ok = back && back.subject?.sys_id === subject.sys_id && back.write === (plan.wanted.write === 'true') && back.share === (plan.wanted.can_share === 'true') && !back.owner;
  if (!ok) throw errAPI(200, `Permission ${id} was written but reads back differently (the platform refuses write sharing by a user who cannot write the visualisation); check jsn visualizations show ${visualization.sys_id}.`);
  return back;
}

export async function planDelete(app, argv) {
  const row = await target(app, argv.visualization, 'delete');
  const id = raw(row.sys_id);
  const used = await usage(app.sdk, id);
  if (used.hidden_rows) throw errUsage(`${used.hidden_rows} usage row(s) of "${text(row.name)}" are hidden from this profile by ACLs, so jsn cannot tell whether it is in use. ${NOTHING}`);
  if (used.widget_count || used.exports.length) throw errUsage(`"${text(row.name)}" is placed in ${used.widget_count} dashboard widget(s) and ${used.exports.length} scheduled export(s); remove those first (jsn visualizations show ${id}). ${NOTHING}`);
  const permissions = await readAll(app.sdk, PERMISSION, `component=${id}`, 501, 'sys_id');
  return { visualization: { sys_id: id, name: text(row.name) }, permissions: permissions.length };
}

export async function applyDelete(sdk, plan) {
  const id = plan.visualization.sys_id;
  await sdk.delete(VIZ, id);
  const left = [...await read(sdk, VIZ, `sys_id=${id}`, 1, 0, 'sys_id'), ...await read(sdk, PERMISSION, `component=${id}`, 5, 0, 'sys_id')];
  if (left.length) throw errAPI(200, `Visualisation ${id} was deleted but rows remain (${left.map(item => raw(item.sys_id)).join(', ')}).`);
}
