// Service Portal writes: widget fields from files, page settings, widget instances placed, moved, removed and given
// options, portal settings, theme and portal CSS variables, and menus with their items. Each plan reads and checks
// everything first and returns the changes; nothing is written until --yes, and every write is read back. These are
// application files: the record changed must be in the scope the capture context names.
import fs from 'node:fs';
import path from 'node:path';
import { errAPI, errUsage, errUsageHint } from './errors.js';
import { assertMutationScope } from './intended-context.js';
import { PORTAL_PAGES, SYS_ID, byId, cssVariables, findOne, findPage, findPortal, findWidget, instanceOptions, pagesOfColumns, raw, read, readChildren, readIn } from './sp-portal.js';

export const NOTHING = 'Nothing was written.';
const str = value => value === undefined || value === null ? '' : String(value);

export function sysId(value, flag) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!SYS_ID.test(text)) throw errUsage(`${flag} must be a sys_id. ${NOTHING}`);
  return text;
}

// The changes a body makes to a record, field by field.
export const changesOf = (before, body) => Object.entries(body).filter(([field, value]) => !same(field, raw(before[field]), value))
  .map(([field, value]) => ({ field, from: raw(before[field]), to: str(value) }));

const same = (field, stored, sent) => field === 'widget_parameters' ? sameJson(stored, sent) : stored === str(sent);
function sameJson(a, b) {
  try { return JSON.stringify(JSON.parse(a || '{}')) === JSON.stringify(JSON.parse(b || '{}')); } catch { return a === b; }
}

async function readBack(sdk, table, id, body, what) {
  const [row] = await read(sdk, table, `sys_id=${id}`, Object.keys(body), 1);
  if (!row || raw(row.sys_id) !== id) throw errAPI(200, `${what} was written but did not read back.`);
  const differ = Object.keys(body).filter(field => !same(field, raw(row[field]), body[field]));
  if (differ.length) throw errAPI(200, `${what} was written but reads back different ${differ.join(', ')}.`);
}

export async function patchVerified(sdk, table, id, body, what) {
  await sdk.update(table, id, body, { method: 'PATCH' });
  await readBack(sdk, table, id, body, what);
}

export async function insertVerified(sdk, table, body, what) {
  const id = raw((await sdk.create(table, body))?.sys_id);
  if (!SYS_ID.test(id)) throw errAPI(200, `Creating the ${what} returned no sys_id; check before trying again.`);
  await readBack(sdk, table, id, body, `The ${what} (${table} ${id})`);
  return id;
}

export const inScope = (context, row, what) => assertMutationScope(context, row.sys_scope, what);

// ── CSS variables ───────────────────────────────────────────────────────────

const VAR = /^\$?[A-Za-z][\w-]*$/;
export function parseVarFlags(sets = [], unsets = []) {
  const set = [].concat(sets).map(pair => {
    const at = String(pair).indexOf('=');
    const name = at > 0 ? String(pair).slice(0, at).trim() : '', value = at > 0 ? String(pair).slice(at + 1).trim() : '';
    if (!VAR.test(name) || !value || /[;\r\n]/.test(value)) throw errUsage(`--css-var takes name=value, such as '$brand-primary=#0b5394', with no ; or line break in the value. ${NOTHING}`);
    return [name.startsWith('$') ? name : `$${name}`, value];
  });
  const unset = [].concat(unsets).map(name => {
    if (!VAR.test(String(name))) throw errUsage(`--unset-css-var takes a variable name, such as '$brand-primary'. ${NOTHING}`);
    return String(name).startsWith('$') ? String(name) : `$${name}`;
  });
  return { set, unset };
}

// Replace each named variable's line, or add it at the end; remove each unset one. Other lines stay as they are.
export function editVariables(text, { set, unset }) {
  const eol = String(text || '').includes('\r\n') ? '\r\n' : '\n';
  let lines = String(text || '') ? String(text).split(/\r?\n/) : [];
  const at = name => lines.findIndex(line => cssVariables(line)[0]?.name === name);
  for (const name of unset) {
    if (at(name) < 0) throw errUsage(`${name} is not set here, so --unset-css-var has nothing to remove. ${NOTHING}`);
    lines = lines.filter(line => cssVariables(line)[0]?.name !== name);
  }
  for (const [name, value] of set) {
    const index = at(name);
    if (index >= 0) lines[index] = `${lines[index].match(/^\s*/)[0]}${name}: ${value};`;
    else lines.push(`${name}: ${value};`);
  }
  return lines.join(eol);
}

// ── Widgets ─────────────────────────────────────────────────────────────────

export const WIDGET_PARTS = [['template', 'template', 'template', 'HTML template'], ['css', 'css', 'css', 'CSS or SCSS'],
  ['client-script', 'clientScript', 'client_script', 'client controller'], ['server-script', 'serverScript', 'script', 'server script'],
  ['link', 'link', 'link', 'link function'], ['option-schema', 'optionSchema', 'option_schema', 'option schema, a JSON array']];

// One file a part: the layout `spwidgets pull` writes and `spwidgets update --dir` reads.
export const WIDGET_FILES = [['template', 'template.html'], ['css', 'css.scss'], ['client_script', 'client_script.js'],
  ['script', 'server_script.js'], ['link', 'link.js'], ['option_schema', 'option_schema.json']];

// The part files a folder holds, by widget field; at least one must be there.
export function dirParts(dir) {
  const resolved = path.resolve(String(dir));
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) throw errUsage(`--dir ${dir} is not a folder. ${NOTHING}`);
  const parts = Object.fromEntries(WIDGET_FILES.map(([field, name]) => [field, path.join(resolved, name)]).filter(([, file]) => fs.existsSync(file)));
  if (!Object.keys(parts).length) throw errUsageHint(`--dir ${dir} holds none of the widget's part files. ${NOTHING}`, `Expected any of: ${WIDGET_FILES.map(([, name]) => name).join(', ')} (as jsn spwidgets pull writes them)`);
  return parts;
}

export function readPart(flag, file) {
  const resolved = path.resolve(String(file));
  try { return fs.readFileSync(resolved, 'utf-8'); } catch (error) { throw errUsageHint(`--${flag} file could not be read: ${file} (${error.code || error.message}). ${NOTHING}`, `Checked: ${resolved}`); }
}

export function checkSchema(text, flag = '--option-schema') {
  let parsed;
  try { parsed = JSON.parse(text); } catch (error) { throw errUsage(`${flag} is not valid JSON: ${error.message}. ${NOTHING}`); }
  if (!Array.isArray(parsed) || !parsed.every(o => o && typeof o === 'object' && !Array.isArray(o) && typeof o.name === 'string' && o.name))
    throw errUsage(`${flag} must be a JSON array of option objects, each with a name, as the widget's Option schema field holds. ${NOTHING}`);
  return parsed;
}

// A base widget is read-only in the platform's editor; changing it stops it taking upgrades, so jsn asks for a clone.
export function refuseBase(widget) {
  if (raw(widget.servicenow) === 'true') throw errUsageHint(`Widget ${raw(widget.id) || raw(widget.name)} is a base system widget, which the platform keeps read-only so it takes upgrades. ${NOTHING}`, `Clone it and change the clone: jsn spwidgets clone ${raw(widget.id) || raw(widget.sys_id)} --id <new-id>`);
}

export async function planWidgetUpdate(sdk, argv, context) {
  const widget = await findWidget(sdk, argv.widget, ['id', 'name', 'servicenow', ...WIDGET_PARTS.map(([, , field]) => field)]);
  refuseBase(widget);
  inScope(context, widget, `Widget ${raw(widget.id) || raw(widget.name)}`);
  const body = {};
  if (argv.name !== undefined) {
    const name = String(argv.name).trim();
    if (!name || name.length > 40) throw errUsage(`--name must be 1 to 40 characters. ${NOTHING}`);
    body.name = name;
  }
  const fromDir = argv.dir === undefined ? {} : dirParts(argv.dir);
  for (const [flag, key, field] of WIDGET_PARTS) {
    if (argv[key] !== undefined && fromDir[field]) throw errUsage(`--${flag} and --dir both give the ${field} part; give one. ${NOTHING}`);
    const file = argv[key] ?? fromDir[field];
    if (file === undefined) continue;
    const text = readPart(flag, file);
    if (field === 'option_schema' && text.trim()) checkSchema(text);
    body[field] = text;
  }
  const providers = [];
  for (const value of [].concat(argv.provider ?? [])) {
    const p = await findOne(sdk, 'sp_angular_provider', String(value), { by: ['name'], fields: [], what: 'Angular provider', hint: 'List them: jsn records list --table sp_angular_provider --columns name,type' });
    if (!providers.some(q => q.sys_id === raw(p.sys_id))) providers.push({ sys_id: raw(p.sys_id), name: raw(p.name) });
  }
  if (!Object.keys(body).length && !providers.length) throw errUsage(`Give at least one part to change: --dir, ${WIDGET_PARTS.map(([flag]) => `--${flag}`).join(', ')}, --name or --provider. ${NOTHING}`);
  const id = raw(widget.sys_id);
  const linked = new Set((await readChildren(sdk, 'm2m_sp_ng_pro_sp_widget', 'sp_widget', id, ['sp_angular_provider'], 500)).map(l => raw(l.sp_angular_provider)));
  const adding = providers.filter(p => !linked.has(p.sys_id));
  const changes = [...changesOf(widget, body).map(c => ({ ...c, ...(c.field === 'name' ? {} : { from: `${c.from.length} characters`, to: `${c.to.length} characters` }) })),
    ...adding.map(p => ({ field: 'angular provider', from: '', to: p.name }))];
  const label = raw(widget.id) || raw(widget.name);
  return { target: `widget ${label}`, data: { widget: { sys_id: id, id: raw(widget.id), name: raw(widget.name) } }, changes,
    write: async () => {
      const changed = Object.fromEntries(changesOf(widget, body).map(c => [c.field, body[c.field]]));
      if (Object.keys(changed).length) await patchVerified(sdk, 'sp_widget', id, changed, `Widget ${label}`);
      for (const p of adding) await insertVerified(sdk, 'm2m_sp_ng_pro_sp_widget', { sp_widget: id, sp_angular_provider: p.sys_id }, `link to ${p.name}`);
      return {};
    } };
}

// ── Pages ───────────────────────────────────────────────────────────────────

async function checkRoles(sdk, value) {
  const names = [...new Set(String(value).split(',').map(name => name.trim()).filter(Boolean))];
  if (names.some(name => !/^[\w.: -]+$/.test(name))) throw errUsage(`--roles needs role names separated by commas. ${NOTHING}`);
  if (names.join(',').length > 100) throw errUsage(`--roles is ${names.join(',').length} characters; a page holds 100. ${NOTHING}`);
  if (!names.length) return '';
  const rows = await read(sdk, 'sys_user_role', `nameIN${names.join(',')}`, ['name'], names.length + 1);
  const missing = names.filter(name => !rows.some(row => raw(row.name) === name));
  if (missing.length) throw errUsageHint(`No role named ${missing.join(', ')}. ${NOTHING}`, 'List roles: jsn roles list --query "nameLIKE<text>" --columns name');
  return names.join(',');
}

export async function planPageUpdate(sdk, argv, context) {
  const page = await findPage(sdk, argv.page, ['short_description']);
  inScope(context, page, `Page ${raw(page.id)}`);
  const body = {};
  if (argv.title !== undefined) {
    const title = String(argv.title).trim();
    if (!title || title.length > 100) throw errUsage(`--title must be 1 to 100 characters. ${NOTHING}`);
    body.title = title;
  }
  if (argv.shortDescription !== undefined) body.short_description = String(argv.shortDescription);
  for (const flag of ['public', 'draft', 'internal']) if (argv[flag] !== undefined) body[flag] = argv[flag] ? 'true' : 'false';
  if (argv.roles !== undefined) body.roles = await checkRoles(sdk, argv.roles);
  if (!Object.keys(body).length) throw errUsage(`Give something to change: --title, --short-description, --roles, --public, --draft or --internal. ${NOTHING}`);
  const id = raw(page.sys_id);
  return { target: `page ${raw(page.id)}`, data: { page: { sys_id: id, id: raw(page.id) } }, changes: changesOf(page, body),
    write: async () => { await patchVerified(sdk, 'sp_page', id, Object.fromEntries(changesOf(page, body).map(c => [c.field, body[c.field]])), `Page ${raw(page.id)}`); return {}; } };
}

// Options as --option name=value pairs, checked against the widget: field_list names are columns of the instance's
// table, option_schema names go into widget_parameters as { value, displayValue }.
export function planOptions(widget, current, { option = [], unset = [] }) {
  let schema;
  try { schema = raw(widget.option_schema).trim() ? checkSchema(raw(widget.option_schema), 'The widget\'s option schema') : []; }
  catch { throw errUsage(`Widget ${raw(widget.id) || raw(widget.name)} has an option schema that is not a JSON array of named options, so its options cannot be checked. ${NOTHING}`); }
  const names = new Set(schema.map(o => o.name)), fields = new Set(raw(widget.field_list).split(',').map(f => f.trim()).filter(f => /^[a-z0-9_]+$/.test(f)));
  const known = [...names, ...fields];
  const pairs = [].concat(option).map(pair => {
    const at = String(pair).indexOf('=');
    if (at < 1) throw errUsage(`--option takes name=value. ${NOTHING}`);
    return [String(pair).slice(0, at).trim(), String(pair).slice(at + 1)];
  });
  for (const name of [...pairs.map(([name]) => name), ...[].concat(unset).map(String)]) {
    if (!names.has(name) && !fields.has(name)) throw errUsageHint(`Widget ${raw(widget.id) || raw(widget.name)} has no option ${name}. ${NOTHING}`, known.length ? `Its options: ${known.join(', ')}` : 'It declares no options.');
  }
  let params = {};
  const text = raw(current.widget_parameters).trim();
  if (text) {
    try { params = JSON.parse(text); } catch { params = null; }
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw errUsage(`The instance's widget_parameters is not a JSON object, so jsn will not merge into it. ${NOTHING}`);
  }
  const body = {};
  let touched = false;
  for (const [name, value] of pairs) {
    if (fields.has(name)) body[name] = value;
    else { params[name] = { value, displayValue: value }; touched = true; }
  }
  for (const name of [].concat(unset).map(String)) {
    if (fields.has(name)) body[name] = '';
    else if (name in params) { delete params[name]; touched = true; }
  }
  if (touched) body.widget_parameters = JSON.stringify(params, null, 2);
  return body;
}

async function findInstance(sdk, value, flag = '<instance-id>') {
  const id = sysId(value, flag);
  const [row] = await read(sdk, 'sp_instance', `sys_id=${id}`, ['sp_column', 'sp_widget', 'order', 'title', 'sys_class_name', 'widget_parameters', 'sys_scope'], 1);
  if (!row) throw errUsageHint(`No widget instance ${id}. ${NOTHING}`, 'See a page\'s instances: jsn sppages tree <page>');
  if (raw(row.sys_id) !== id) throw errAPI(200, `Malformed sp_instance response for ${id}. ${NOTHING}`);
  const table = raw(row.sys_class_name) || 'sp_instance';
  if (!/^[a-z0-9_]+$/.test(table)) throw errAPI(200, `Malformed sp_instance response: class ${table}. ${NOTHING}`);
  return { row, table };
}

const optionChanges = (before, body) => changesOf(before, body).map(c => c.field === 'widget_parameters'
  ? { field: 'options', from: JSON.stringify(instanceOptions({ widget_parameters: c.from }).options), to: JSON.stringify(instanceOptions({ widget_parameters: c.to }).options) } : c);

export async function planSetOptions(sdk, argv, context) {
  if (!argv.option?.length && !argv.unset?.length && argv.title === undefined) throw errUsage(`Give --option name=value, --unset name or --title. ${NOTHING}`);
  const { row, table } = await findInstance(sdk, argv['instance-id']);
  inScope(context, row, `Instance ${raw(row.sys_id)}`);
  const widget = await findWidget(sdk, raw(row.sp_widget) || '-', ['id', 'name']);
  const body = planOptions(widget, row, { option: argv.option, unset: argv.unset });
  if (argv.title !== undefined) body.title = String(argv.title);
  const fields = Object.keys(body).filter(f => f !== 'widget_parameters' && f !== 'title');
  const [current] = fields.length ? await read(sdk, table, `sys_id=${raw(row.sys_id)}`, fields, 1) : [{}];
  const before = { ...row, ...current };
  const id = raw(row.sys_id);
  return { target: `instance ${id} of ${raw(widget.id) || raw(widget.name)}`, data: { instance: { sys_id: id, table, widget: raw(widget.id) || raw(widget.name) } }, changes: optionChanges(before, body),
    write: async () => { await patchVerified(sdk, table, id, Object.fromEntries(changesOf(before, body).map(c => [c.field, body[c.field]])), `Instance ${id}`); return {}; } };
}

const nextOrder = rows => String(rows.reduce((max, row) => Math.max(max, Number(raw(row.order)) || 0), 0) + 1);

// Place a widget: into a column already on the page, or in a new full-width container at the bottom.
export async function planAddWidget(sdk, argv, context) {
  if (argv.order !== undefined && (!Number.isInteger(argv.order) || argv.order < 0)) throw errUsage(`--order must be a whole number. ${NOTHING}`);
  const page = await findPage(sdk, argv.page);
  const pageId = raw(page.sys_id);
  inScope(context, page, `Page ${raw(page.id)}`);
  const widget = await findWidget(sdk, argv.widget, ['id', 'name']);
  const table = raw(widget.data_table) || 'sp_instance';
  if (!/^[a-z0-9_]+$/.test(table)) throw errAPI(200, `Malformed sp_widget response: data_table ${table}. ${NOTHING}`);
  const body = planOptions(widget, {}, { option: argv.option });
  if (argv.title !== undefined) body.title = String(argv.title);
  let column = null, order = argv.order;
  if (argv.column !== undefined) {
    column = sysId(argv.column, '--column');
    if ((await pagesOfColumns(sdk, [column])).get(column) !== pageId) throw errUsageHint(`Column ${column} is not on page ${raw(page.id)}. ${NOTHING}`, `See its columns: jsn sppages tree ${raw(page.id)}`);
    if (order === undefined) order = nextOrder(await readChildren(sdk, 'sp_instance', 'sp_column', column, ['order'], 500));
  }
  const containers = column ? [] : await readChildren(sdk, 'sp_container', 'sp_page', pageId, ['order'], 200);
  const label = raw(widget.id) || raw(widget.name);
  const instance = { ...body, sp_widget: raw(widget.sys_id), order: String(order ?? 1) };
  const changes = [{ field: 'instance', from: '', to: `${label}${column ? ` in column ${column}` : ` in a new container ${nextOrder(containers)} at the bottom`}, order ${instance.order}` },
    ...optionChanges({}, body).filter(c => c.field !== 'sp_widget')];
  return { target: `page ${raw(page.id)}`, data: { page: { sys_id: pageId, id: raw(page.id) }, widget: { sys_id: raw(widget.sys_id), id: raw(widget.id), name: raw(widget.name) }, table }, changes,
    write: async () => {
      const made = [];
      try {
        if (!column) {
          made.push(['sp_container', await insertVerified(sdk, 'sp_container', { sp_page: pageId, order: nextOrder(containers), width: 'container' }, 'container')]);
          made.push(['sp_row', await insertVerified(sdk, 'sp_row', { sp_container: made[0][1], order: '1' }, 'row')]);
          made.push(['sp_column', await insertVerified(sdk, 'sp_column', { sp_row: made[1][1], order: '1', size: '12' }, 'column')]);
          column = made[2][1];
        }
        const id = await insertVerified(sdk, table, { ...instance, sp_column: column }, 'widget instance');
        return { instance: id, column, created: made.map(([t, i]) => `${t} ${i}`) };
      } catch (error) {
        if (!made.length) throw error;
        throw errAPI(200, `${error.message} Already created: ${made.map(([t, i]) => `${t} ${i}`).join(', ')}; deleting the container deletes the rest: jsn records delete --table sp_container --sys-id ${made[0][1]}`);
      }
    } };
}

export async function planMoveWidget(sdk, argv, context) {
  if (argv.order !== undefined && (!Number.isInteger(argv.order) || argv.order < 0)) throw errUsage(`--order must be a whole number. ${NOTHING}`);
  const { row, table } = await findInstance(sdk, argv['instance-id']);
  inScope(context, row, `Instance ${raw(row.sys_id)}`);
  const column = argv.column === undefined ? raw(row.sp_column) : sysId(argv.column, '--column');
  if (!column) throw errUsage(`Instance ${raw(row.sys_id)} is in no column; give --column. ${NOTHING}`);
  const pages = await pagesOfColumns(sdk, [column, raw(row.sp_column)].filter(Boolean));
  if (!pages.get(column)) throw errUsageHint(`Column ${column} is on no page. ${NOTHING}`, 'See a page\'s columns: jsn sppages tree <page>');
  const order = argv.order !== undefined ? String(argv.order) : column === raw(row.sp_column) ? raw(row.order) : nextOrder(await readChildren(sdk, 'sp_instance', 'sp_column', column, ['order'], 500));
  const body = { sp_column: column, order };
  const named = byId(await readIn(sdk, 'sp_page', 'sys_id', [...pages.values()], ['id']));
  const id = raw(row.sys_id);
  return { target: `instance ${id}`, data: { instance: { sys_id: id, table }, from_page: raw(named.get(pages.get(raw(row.sp_column)))?.id) || null, to_page: raw(named.get(pages.get(column))?.id) },
    changes: changesOf(row, body), write: async () => { await patchVerified(sdk, table, id, body, `Instance ${id}`); return {}; } };
}

export async function planRemoveWidget(sdk, argv, context) {
  const { row, table } = await findInstance(sdk, argv['instance-id']);
  inScope(context, row, `Instance ${raw(row.sys_id)}`);
  const id = raw(row.sys_id);
  const [widget] = raw(row.sp_widget) ? await readIn(sdk, 'sp_widget', 'sys_id', [raw(row.sp_widget)], ['id', 'name']) : [];
  const page = raw(row.sp_column) ? (await pagesOfColumns(sdk, [raw(row.sp_column)])).get(raw(row.sp_column)) : null;
  return { target: `instance ${id}`, data: { instance: { sys_id: id, table, widget: widget ? raw(widget.id) || raw(widget.name) : null, title: raw(row.title) || null, page } },
    changes: [{ field: 'instance', from: `${widget ? raw(widget.id) || raw(widget.name) : 'no widget'}${raw(row.title) ? ` "${raw(row.title)}"` : ''}`, to: 'deleted' }],
    write: async () => {
      await sdk.delete(table, id);
      if ((await read(sdk, table, `sys_id=${id}`, [], 1)).length) throw errAPI(200, `Instance ${id} still reads back after the delete.`);
      return { deleted: id };
    } };
}

// ── Portals, themes and menus ───────────────────────────────────────────────

const PAGE_FLAGS = [['homepage', 'homepage'], ['login-page', 'login_page'], ['notfound-page', 'notfound_page'], ['kb-page', 'kb_knowledge_page'], ['catalog-page', 'sc_catalog_page'], ['category-page', 'sc_category_page']];
export const PORTAL_PAGE_FLAGS = PAGE_FLAGS;
const camel = flag => flag.replace(/-(\w)/g, (_, c) => c.toUpperCase());
const none = value => String(value).trim().toLowerCase() === 'none';

export async function planPortalUpdate(sdk, argv, context) {
  const vars = parseVarFlags(argv.cssVar, argv.unsetCssVar);
  const portal = await findPortal(sdk, argv.portal);
  inScope(context, portal, `Portal ${raw(portal.url_suffix)}`);
  const body = {};
  if (argv.title !== undefined) {
    if (!String(argv.title).trim()) throw errUsage(`--title cannot be empty. ${NOTHING}`);
    body.title = String(argv.title).trim();
  }
  for (const [flag, field] of PAGE_FLAGS) {
    const value = argv[camel(flag)];
    if (value !== undefined) body[field] = none(value) ? '' : raw((await findPage(sdk, String(value))).sys_id);
  }
  for (const [flag, field] of [['theme', 'theme'], ['dark-theme', 'dark_theme']]) {
    const value = argv[camel(flag)];
    if (value !== undefined) body[field] = none(value) ? '' : raw((await findOne(sdk, 'sp_theme', String(value), { by: ['name'], fields: [], what: 'theme', hint: 'List them: jsn portals theme' })).sys_id);
  }
  if (argv.menu !== undefined) body.sp_rectangle_menu = none(argv.menu) ? '' : raw((await findOne(sdk, 'sp_instance_menu', String(argv.menu), { by: ['title'], fields: [], what: 'menu', hint: 'List them: jsn portals menu' })).sys_id);
  if (vars.set.length || vars.unset.length) body.css_variables = editVariables(raw(portal.css_variables), vars);
  if (!Object.keys(body).length) throw errUsage(`Give something to change: --title, a page flag, --theme, --dark-theme, --menu, --css-var or --unset-css-var. ${NOTHING}`);
  const id = raw(portal.sys_id), changes = changesOf(portal, body);
  return { target: `portal /${raw(portal.url_suffix)}`, data: { portal: { sys_id: id, url_suffix: raw(portal.url_suffix) } }, changes,
    write: async () => { await patchVerified(sdk, 'sp_portal', id, Object.fromEntries(changes.map(c => [c.field, body[c.field]])), `Portal /${raw(portal.url_suffix)}`); return {}; } };
}

export async function planThemeVariables(sdk, argv, context) {
  const vars = parseVarFlags(argv.cssVar, argv.unsetCssVar);
  if (!vars.set.length && !vars.unset.length) throw errUsage(`Give --css-var name=value or --unset-css-var name. ${NOTHING}`);
  const theme = await findOne(sdk, 'sp_theme', argv.theme, { by: ['name'], fields: ['css_variables', 'sys_scope'], what: 'theme', hint: 'List them: jsn portals theme' });
  inScope(context, theme, `Theme ${raw(theme.name)}`);
  const before = cssVariables(raw(theme.css_variables));
  const body = { css_variables: editVariables(raw(theme.css_variables), vars) };
  const after = cssVariables(body.css_variables);
  const changes = [...new Set([...before, ...after].map(v => v.name))].flatMap(name => {
    const from = before.find(v => v.name === name)?.value ?? '', to = after.find(v => v.name === name)?.value ?? '';
    return from === to ? [] : [{ field: name, from, to }];
  });
  const id = raw(theme.sys_id);
  return { target: `theme ${raw(theme.name)}`, data: { theme: { sys_id: id, name: raw(theme.name) } }, changes,
    write: async () => { await patchVerified(sdk, 'sp_theme', id, body, `Theme ${raw(theme.name)}`); return {}; } };
}

async function menuWidget(sdk, value) {
  if (value !== undefined) return findWidget(sdk, String(value), ['id', 'name']);
  const rows = await read(sdk, 'sp_widget', 'data_table=sp_instance_menu^name=Header Menu', ['id', 'name'], 2);
  if (rows.length !== 1) throw errUsageHint(`No single base Header Menu widget was found to draw the menu. ${NOTHING}`, 'Name the widget: --widget <id, name or sys_id>');
  return rows[0];
}

export async function planMenuCreate(sdk, argv) {
  const title = String(argv.title ?? '').trim();
  if (!title || title.length > 100 || /[\^\r\n]/.test(title)) throw errUsage(`--title must be 1 to 100 characters, without ^ or line breaks. ${NOTHING}`);
  if ((await read(sdk, 'sp_instance_menu', `title=${title}`, ['title'], 1)).length) throw errUsageHint(`A menu is already titled ${title}. ${NOTHING}`, `See it: jsn portals menu "${title}"`);
  const widget = await menuWidget(sdk, argv.widget);
  const body = { title, sp_widget: raw(widget.sys_id) };
  return { target: `menu ${title}`, data: { menu: { title }, widget: { sys_id: raw(widget.sys_id), name: raw(widget.name) } }, changes: [{ field: 'menu', from: '', to: `${title}, drawn by ${raw(widget.name)}` }],
    write: async () => ({ menu: { title, sys_id: await insertVerified(sdk, 'sp_instance_menu', body, `menu ${title}`) } }) };
}

const findMenu = (sdk, value) => findOne(sdk, 'sp_instance_menu', value, { by: ['title'], fields: ['sys_scope', 'sp_widget'], what: 'menu', hint: 'List them: jsn portals menu' });

export async function planMenuUpdate(sdk, argv, context) {
  const menu = await findMenu(sdk, argv.menu);
  inScope(context, menu, `Menu ${raw(menu.title)}`);
  const body = {};
  if (argv.title !== undefined) {
    const title = String(argv.title).trim();
    if (!title || title.length > 100) throw errUsage(`--title must be 1 to 100 characters. ${NOTHING}`);
    body.title = title;
  }
  if (argv.widget !== undefined) body.sp_widget = raw((await menuWidget(sdk, argv.widget)).sys_id);
  if (!Object.keys(body).length) throw errUsage(`Give --title or --widget. ${NOTHING}`);
  const id = raw(menu.sys_id), changes = changesOf(menu, body);
  return { target: `menu ${raw(menu.title)}`, data: { menu: { sys_id: id, title: raw(menu.title) } }, changes,
    write: async () => { await patchVerified(sdk, 'sp_instance_menu', id, Object.fromEntries(changes.map(c => [c.field, body[c.field]])), `Menu ${raw(menu.title)}`); return {}; } };
}

const ITEM = ['label', 'type', 'sp_page', 'url', 'url_target', 'order', 'active', 'condition', 'sp_rectangle_menu', 'sp_rectangle_menu_item', 'sys_scope'];

async function itemTarget(sdk, argv, body) {
  if (argv.page !== undefined && argv.url !== undefined) throw errUsage(`Give --page or --url, not both. ${NOTHING}`);
  if (argv.page !== undefined) Object.assign(body, { type: 'page', sp_page: raw((await findPage(sdk, String(argv.page))).sys_id), url: '' });
  if (argv.url !== undefined) {
    const url = String(argv.url).trim();
    if (!url || /[\r\n]/.test(url)) throw errUsage(`--url cannot be empty or hold a line break. ${NOTHING}`);
    Object.assign(body, { type: 'url', url, sp_page: '' });
  }
}

function itemFields(argv, body) {
  if (argv.label !== undefined) {
    if (!String(argv.label).trim()) throw errUsage(`--label cannot be empty. ${NOTHING}`);
    body.label = String(argv.label).trim();
  }
  if (argv.order !== undefined) {
    if (!Number.isInteger(argv.order) || argv.order < 0) throw errUsage(`--order must be a whole number. ${NOTHING}`);
    body.order = String(argv.order);
  }
  if (argv.condition !== undefined) body.condition = String(argv.condition);
  if (argv.urlTarget !== undefined) body.url_target = String(argv.urlTarget);
  if (argv.active !== undefined) body.active = argv.active ? 'true' : 'false';
}

async function parentItem(sdk, value, menuId, self) {
  if (none(value)) return '';
  const id = sysId(value, '--parent');
  if (id === self) throw errUsage(`An item cannot be its own parent. ${NOTHING}`);
  const [row] = await read(sdk, 'sp_rectangle_menu_item', `sys_id=${id}`, ['sp_rectangle_menu'], 1);
  if (!row || raw(row.sys_id) !== id || raw(row.sp_rectangle_menu) !== menuId) throw errUsage(`--parent ${id} is not an item of this menu. ${NOTHING}`);
  return id;
}

export async function planItemAdd(sdk, argv) {
  const menu = await findMenu(sdk, argv.menu);
  const menuId = raw(menu.sys_id);
  if (argv.page === undefined && argv.url === undefined) throw errUsage(`Give --page <page> or --url <url> for the item to open. ${NOTHING}`);
  const body = { sp_rectangle_menu: menuId, active: 'true' };
  itemFields(argv, body);
  if (!body.label) throw errUsage(`--label is required. ${NOTHING}`);
  await itemTarget(sdk, argv, body);
  if (argv.parent !== undefined) body.sp_rectangle_menu_item = await parentItem(sdk, argv.parent, menuId);
  if (body.order === undefined) {
    const items = await readChildren(sdk, 'sp_rectangle_menu_item', 'sp_rectangle_menu', menuId, ['order'], 500);
    body.order = String((items.reduce((max, i) => Math.max(max, Number(raw(i.order)) || 0), 0) || 0) + 100);
  }
  return { target: `menu item ${body.label} in menu ${raw(menu.title)}`, data: { menu: { sys_id: menuId, title: raw(menu.title) } },
    changes: changesOf({}, body).filter(c => c.to !== '' && c.field !== 'sp_rectangle_menu'),
    write: async () => ({ item: await insertVerified(sdk, 'sp_rectangle_menu_item', body, `menu item ${body.label}`) }) };
}

export async function planItemUpdate(sdk, argv, context) {
  const id = sysId(argv.item, '<item>');
  const [item] = await read(sdk, 'sp_rectangle_menu_item', `sys_id=${id}`, ITEM, 1);
  if (!item) throw errUsageHint(`No menu item ${id}. ${NOTHING}`, 'See a menu\'s items: jsn portals menu <menu>');
  if (raw(item.sys_id) !== id) throw errAPI(200, `Malformed sp_rectangle_menu_item response for ${id}. ${NOTHING}`);
  inScope(context, item, `Menu item ${raw(item.label)}`);
  const body = {};
  itemFields(argv, body);
  await itemTarget(sdk, argv, body);
  if (argv.parent !== undefined) body.sp_rectangle_menu_item = await parentItem(sdk, argv.parent, raw(item.sp_rectangle_menu), id);
  if (!Object.keys(body).length) throw errUsage(`Give something to change: --label, --page, --url, --order, --condition, --url-target, --parent or --active. ${NOTHING}`);
  const changes = changesOf(item, body);
  return { target: `menu item ${raw(item.label)}`, data: { item: { sys_id: id, label: raw(item.label) } }, changes,
    write: async () => { await patchVerified(sdk, 'sp_rectangle_menu_item', id, Object.fromEntries(changes.map(c => [c.field, body[c.field]])), `Menu item ${raw(item.label)}`); return {}; } };
}

export { PORTAL_PAGES };
