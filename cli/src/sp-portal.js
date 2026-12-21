// Service Portal reads: portals with every record they link to, a page's layout as a tree, where a widget is used, menus,
// themes and an audit. A page's layout is sp_page > sp_container > sp_row > sp_column > sp_instance, and a row can sit in a
// column; widget options live in sp_instance.widget_parameters (the option schema) and in columns of the widget's
// data_table (its field_list). Every read is bounded, joins use raw sys_ids, and a record that is referenced but not
// returned is reported as missing, which is also what a record the profile's user cannot read looks like.
import { AppError, CodeAmbiguous, errAPI, errNotFoundHint, errUsage } from './errors.js';

export const SYS_ID = /^[0-9a-f]{32}$/;
export const CAP = 2000;
const PAGE = 500, CHUNK = 100;
export const raw = value => String((value && typeof value === 'object' ? value.value : value) ?? '');
export const shown = value => String((value && typeof value === 'object' ? value.display_value ?? value.value : value) ?? '');
const malformed = (table, detail) => errAPI(200, `Malformed ${table} response: ${detail}.`);
const bool = value => raw(value) === 'true';
const byOrder = (a, b) => (Number(raw(a.order)) || 0) - (Number(raw(b.order)) || 0) || raw(a.sys_id).localeCompare(raw(b.sys_id));

export const PORTAL_PAGES = [['homepage', 'home'], ['login_page', 'login'], ['notfound_page', '404'], ['kb_knowledge_page', 'knowledge'], ['sc_catalog_page', 'catalog'], ['sc_category_page', 'category']];
const PORTAL_FIELDS = ['title', 'url_suffix', 'default', 'inactive', ...PORTAL_PAGES.map(([field]) => field), 'theme', 'dark_theme', 'sp_rectangle_menu',
  'sc_catalog', 'kb_knowledge_base', 'alternate_portal', 'css_variables', 'hide_portal_name', 'enable_favorites', 'enable_ais', 'rtl_enabled', 'search_application', 'sys_scope'];

function checked(table, rows) {
  if (rows.some(row => !row || typeof row !== 'object' || !SYS_ID.test(raw(row.sys_id)))) throw malformed(table, 'a row has no sys_id');
  return rows;
}

export async function read(sdk, table, query, fields, limit, display = 'false') {
  return checked(table, await sdk.listStrict(table, new URLSearchParams({ sysparm_query: query, sysparm_fields: ['sys_id', ...fields].join(','), sysparm_limit: String(limit), sysparm_display_value: display })));
}

// Every matching row, a page at a time, up to cap; truncated says rows were left unread.
export async function readAll(sdk, table, query, fields, cap = CAP, display = 'false') {
  const rows = [];
  for (let offset = 0; ; offset += PAGE) {
    const size = Math.min(PAGE, cap + 1 - rows.length);
    const page = checked(table, await sdk.listStrict(table, new URLSearchParams({ sysparm_query: `${query ? `${query}^` : ''}ORDERBYsys_id`,
      sysparm_fields: ['sys_id', ...fields].join(','), sysparm_limit: String(size), sysparm_offset: String(offset), sysparm_display_value: display })));
    rows.push(...page);
    if (page.length < size || rows.length > cap) break;
  }
  return { rows: rows.slice(0, cap), truncated: rows.length > cap };
}

// Rows whose field holds one of the sys_ids, a chunk at a time; a row pointing elsewhere is a malformed response.
export async function readIn(sdk, table, field, ids, fields, display = 'false') {
  const wanted = [...new Set(ids.filter(id => SYS_ID.test(id)))];
  const rows = [];
  for (let i = 0; i < wanted.length; i += CHUNK) {
    const chunk = wanted.slice(i, i + CHUNK);
    const got = await readAll(sdk, table, `${field}IN${chunk.join(',')}`, field === 'sys_id' ? fields : [field, ...fields], CAP, display);
    if (got.truncated) throw errAPI(200, `More than ${CAP} ${table} rows point at ${chunk.length} records; jsn stops there rather than show part of them.`);
    if (got.rows.some(row => !chunk.includes(raw(row[field])))) throw malformed(table, `a row's ${field} is not one asked for`);
    rows.push(...got.rows);
  }
  return rows;
}

// Rows under one parent, each checked to point at it; more than limit refuses rather than show part of them.
export async function readChildren(sdk, table, field, id, fields, limit, { display = 'false', order = false } = {}) {
  const rows = await read(sdk, table, `${field}=${id}${order ? '^ORDERBYorder' : ''}`, [field, ...fields], limit + 1, display);
  if (rows.some(row => raw(row[field]) !== id)) throw malformed(table, `a row's ${field} is not ${id}`);
  if (rows.length > limit) throw errAPI(200, `More than ${limit} ${table} rows belong to ${id}; jsn stops there rather than show part of them.`);
  return rows;
}

// Pages by id (the ?id= value), exactly, a chunk at a time.
export async function pagesById(sdk, ids) {
  const wanted = [...new Set(ids.filter(id => /^[\w.-]+$/.test(id)))], found = new Set();
  for (let i = 0; i < wanted.length; i += CHUNK) {
    const chunk = wanted.slice(i, i + CHUNK);
    for (const row of await read(sdk, 'sp_page', `idIN${chunk.join(',')}`, ['id'], chunk.length * 2 + 1)) if (chunk.includes(raw(row.id))) found.add(raw(row.id));
  }
  return found;
}

export const byId = rows => new Map(rows.map(row => [raw(row.sys_id), row]));

// One record by sys_id or by the first of `by` that matches exactly; two matches are ambiguous.
export async function findOne(sdk, table, value, { by, fields, what, hint }) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > 100 || /[\^\p{Cc}]/u.test(text)) throw errUsage(`Name the ${what} by ${by.join(', ')} or sys_id, without ^ or line breaks.`);
  for (const field of SYS_ID.test(text) ? ['sys_id'] : by) {
    const rows = await read(sdk, table, `${field}=${text}`, [...new Set([...by, ...fields])], 2);
    if (rows.length > 1) throw new AppError(CodeAmbiguous, `More than one ${what} has the ${field} "${text}".`, 'Give its sys_id.');
    if (!rows.length) continue;
    if (raw(rows[0][field]).trim().toLowerCase() !== text.toLowerCase()) throw malformed(table, `asked for ${field} ${text}, got ${raw(rows[0][field]) || 'another'}`);
    return rows[0];
  }
  throw errNotFoundHint(what, text, hint || `Check the ${what} exists and you can read it.`);
}

const pageRef = (row, sysId) => row ? { sys_id: sysId, id: raw(row.id), title: raw(row.title) } : { sys_id: sysId, missing: true };

// ── Portals ─────────────────────────────────────────────────────────────────

export async function listPortals(sdk) {
  const rows = await read(sdk, 'sp_portal', 'ORDERBYtitle', ['title', 'url_suffix', 'default', 'inactive', 'homepage', 'theme'], 201, 'all');
  return { portals: rows.slice(0, 200).map(row => ({ sys_id: raw(row.sys_id), title: shown(row.title).trim(), url_suffix: raw(row.url_suffix), default: bool(row.default),
    inactive: bool(row.inactive), homepage: shown(row.homepage) || null, theme: shown(row.theme) || null })), has_more: rows.length > 200 };
}

export async function findPortal(sdk, value, fields = PORTAL_FIELDS) {
  return findOne(sdk, 'sp_portal', value, { by: ['url_suffix', 'title'], fields, what: 'portal', hint: 'List them: jsn portals list' });
}

export async function showPortal(sdk, value) {
  const found = await findPortal(sdk, value);
  const id = raw(found.sys_id), missing = [];
  // Names of the catalog, base, search application and alternate portal come from a second read with display values.
  const [names] = await read(sdk, 'sp_portal', `sys_id=${id}`, ['sc_catalog', 'kb_knowledge_base', 'search_application', 'alternate_portal'], 1, 'all');
  if (raw(names?.sys_id) !== id) throw malformed('sp_portal', `portal ${id} did not read back`);
  const row = { ...found, ...names };
  const pageIds = PORTAL_PAGES.map(([field]) => raw(row[field])).filter(Boolean);
  const pages = byId(await readIn(sdk, 'sp_page', 'sys_id', pageIds, ['id', 'title', 'roles', 'public']));
  const themes = byId(await readIn(sdk, 'sp_theme', 'sys_id', [raw(row.theme), raw(row.dark_theme)], ['name', 'header', 'footer'], 'all'));
  const menuId = raw(row.sp_rectangle_menu);
  const [menu] = menuId ? await readIn(sdk, 'sp_instance_menu', 'sys_id', [menuId], ['title']) : [];
  const items = menu ? await readChildren(sdk, 'sp_rectangle_menu_item', 'sp_rectangle_menu', menuId, ['active'], 500) : [];
  const linked = {};
  for (const [field, name] of PORTAL_PAGES) {
    const ref = raw(row[field]);
    linked[name] = ref ? pageRef(pages.get(ref), ref) : null;
    if (linked[name]?.missing) missing.push(`${name} page ${ref}`);
  }
  const theme = field => {
    const ref = raw(row[field]);
    if (!ref) return null;
    const t = themes.get(ref);
    if (!t) { missing.push(`${field.replace('_', ' ')} ${ref}`); return { sys_id: ref, missing: true }; }
    return { sys_id: ref, name: shown(t.name), header: shown(t.header) || null, footer: shown(t.footer) || null };
  };
  if (menuId && !menu) missing.push(`main menu ${menuId}`);
  const links = async (table, field, label) => (await readChildren(sdk, table, 'sp_portal', id, [field, 'order', 'active'], 100, { display: 'all', order: true }))
    .map(link => ({ sys_id: raw(link[field]), [label]: shown(link[field]), order: raw(link.order), active: bool(link.active) }));
  return {
    portal: { sys_id: id, title: shown(row.title).trim(), url_suffix: raw(row.url_suffix), default: bool(row.default), inactive: bool(row.inactive), scope: raw(row.sys_scope) },
    pages: linked, theme: theme('theme'), dark_theme: theme('dark_theme'),
    menu: menuId ? (menu ? { sys_id: menuId, title: raw(menu.title), items: items.length } : { sys_id: menuId, missing: true }) : null,
    catalog: raw(row.sc_catalog) ? { sys_id: raw(row.sc_catalog), title: shown(row.sc_catalog) } : null,
    knowledge_base: raw(row.kb_knowledge_base) ? { sys_id: raw(row.kb_knowledge_base), title: shown(row.kb_knowledge_base) } : null,
    catalogs: await links('m2m_sp_portal_catalog', 'sc_catalog', 'title'), knowledge_bases: await links('m2m_sp_portal_knowledge_base', 'kb_knowledge_base', 'title'),
    settings: Object.fromEntries(['hide_portal_name', 'enable_favorites', 'enable_ais', 'rtl_enabled'].map(field => [field, bool(row[field])])),
    search_application: shown(row.search_application) || null, alternate_portal: shown(row.alternate_portal) || null,
    css_variables: cssVariables(raw(row.css_variables)), missing,
  };
}

// SCSS variables as the theme and portal Properties fields hold them: one `$name: value;` a line.
export function cssVariables(text) {
  return String(text || '').split(/\r?\n/).flatMap(line => {
    const match = line.match(/^\s*(\$[\w-]+)\s*:\s*(.*?)\s*;\s*(?:\/\/.*)?$/);
    return match ? [{ name: match[1], value: match[2] }] : [];
  });
}

// ── Menus and themes ────────────────────────────────────────────────────────

const usedBy = (portals, fields, id) => portals.filter(p => fields.some(field => raw(p[field]) === id)).map(p => `${shown(p.title).trim()} (/${raw(p.url_suffix)})`);
const readPortals = async sdk => {
  const got = await readAll(sdk, 'sp_portal', '', ['title', 'url_suffix', ...PORTAL_PAGES.map(([field]) => field), 'theme', 'dark_theme', 'sp_rectangle_menu'], 500);
  if (got.truncated) throw errAPI(200, 'More than 500 portals; jsn stops there rather than say which of them use a record.');
  return got.rows;
};

export async function listMenus(sdk) {
  const [menus, portals] = [await read(sdk, 'sp_instance_menu', 'ORDERBYtitle', ['title', 'sp_widget', 'sys_scope'], 201, 'all'), await readPortals(sdk)];
  return { menus: menus.slice(0, 200).map(m => ({ sys_id: raw(m.sys_id), title: shown(m.title), widget: shown(m.sp_widget) || null, scope: shown(m.sys_scope), portals: usedBy(portals, ['sp_rectangle_menu'], raw(m.sys_id)) })), has_more: menus.length > 200 };
}

const ITEM_FIELDS = ['label', 'type', 'sp_page', 'url', 'url_target', 'order', 'active', 'sp_rectangle_menu_item', 'condition', 'sc_category', 'sc_cat_item', 'kb_category', 'kb_article', 'kb_topic', 'table'];
export const urlPageId = url => /^(?:\/?[\w-]*)?\?(?:[^#]*&)?id=([\w.-]+)/.exec(String(url || '').trim())?.[1] || null;

export async function showMenu(sdk, value) {
  const menu = await findOne(sdk, 'sp_instance_menu', value, { by: ['title'], fields: ['sp_widget', 'sys_scope'], what: 'menu', hint: 'List them: jsn portals menu' });
  const id = raw(menu.sys_id);
  const items = await readChildren(sdk, 'sp_rectangle_menu_item', 'sp_rectangle_menu', id, ITEM_FIELDS, 500, { display: 'all', order: true });
  const pages = byId(await readIn(sdk, 'sp_page', 'sys_id', items.map(i => raw(i.sp_page)), ['id', 'title']));
  const ids = [...new Set(items.map(i => urlPageId(raw(i.url))).filter(Boolean))];
  const byPageId = await pagesById(sdk, ids);
  const flat = items.map(item => {
    const ref = raw(item.sp_page), urlId = urlPageId(raw(item.url));
    const page = ref ? pageRef(pages.get(ref), ref) : null;
    const problem = page?.missing ? `page ${ref} is missing` : raw(item.type) === 'page' && !ref ? 'type page with no page' : urlId && !byPageId.has(urlId) ? `no page has the id ${urlId}` : null;
    return { sys_id: raw(item.sys_id), parent: raw(item.sp_rectangle_menu_item) || null, label: shown(item.label), type: raw(item.type), order: raw(item.order), active: bool(item.active),
      page, url: raw(item.url) || null, url_target: raw(item.url_target) || null, condition: raw(item.condition) || null,
      target: ['sc_category', 'sc_cat_item', 'kb_category', 'kb_article', 'kb_topic', 'table'].map(f => shown(item[f])).find(Boolean) || null, problem };
  });
  const known = new Set(flat.map(i => i.sys_id));
  const tree = parent => flat.filter(i => parent ? i.parent === parent : !i.parent || !known.has(i.parent)).map(i => ({ ...i, children: tree(i.sys_id) }));
  return { menu: { sys_id: id, title: shown(menu.title), widget: raw(menu.sp_widget) || null, scope: raw(menu.sys_scope) }, portals: usedBy(await readPortals(sdk), ['sp_rectangle_menu'], id),
    items: tree(null), count: flat.length, problems: flat.filter(i => i.problem).map(i => `${i.label}: ${i.problem}`) };
}

export async function listThemes(sdk) {
  const [themes, portals] = [await read(sdk, 'sp_theme', 'ORDERBYname', ['name', 'header', 'footer', 'sys_scope'], 201, 'all'), await readPortals(sdk)];
  return { themes: themes.slice(0, 200).map(t => ({ sys_id: raw(t.sys_id), name: shown(t.name), header: shown(t.header) || null, footer: shown(t.footer) || null, scope: shown(t.sys_scope),
    portals: usedBy(portals, ['theme', 'dark_theme'], raw(t.sys_id)) })), has_more: themes.length > 200 };
}

export async function showTheme(sdk, value) {
  const theme = await findOne(sdk, 'sp_theme', value, { by: ['name'], fields: ['header', 'footer', 'css_variables', 'navbar_fixed', 'footer_fixed', 'turn_off_scss_compilation', 'sys_scope'], what: 'theme', hint: 'List them: jsn portals theme' });
  const id = raw(theme.sys_id);
  const parts = byId(await readIn(sdk, 'sp_header_footer', 'sys_id', [raw(theme.header), raw(theme.footer)], ['id', 'name']));
  const part = field => raw(theme[field]) ? (parts.get(raw(theme[field])) ? { sys_id: raw(theme[field]), id: raw(parts.get(raw(theme[field])).id), name: raw(parts.get(raw(theme[field])).name) } : { sys_id: raw(theme[field]), missing: true }) : null;
  const css = (await readChildren(sdk, 'm2m_sp_theme_css_include', 'sp_theme', id, ['sp_css_include', 'order'], 200, { order: true })).sort(byOrder);
  const js = (await readChildren(sdk, 'm2m_sp_theme_js_include', 'sp_theme', id, ['sp_js_include', 'order'], 200, { order: true })).sort(byOrder);
  const cssRows = byId(await readIn(sdk, 'sp_css_include', 'sys_id', css.map(l => raw(l.sp_css_include)), ['name', 'source', 'url', 'sp_css', 'lazy_load'], 'all'));
  const jsRows = byId(await readIn(sdk, 'sp_js_include', 'sys_id', js.map(l => raw(l.sp_js_include)), ['display_name', 'source', 'url', 'sys_ui_script'], 'all'));
  const include = (link, field, rows, name, from) => {
    const ref = raw(link[field]), row = rows.get(ref);
    return row ? { sys_id: ref, order: raw(link.order), name: shown(row[name]), source: shown(row.source), from: shown(row[from]) || raw(row.url) || null } : { sys_id: ref, order: raw(link.order), missing: true };
  };
  const cssIncludes = css.map(l => include(l, 'sp_css_include', cssRows, 'name', 'sp_css')), jsIncludes = js.map(l => include(l, 'sp_js_include', jsRows, 'display_name', 'sys_ui_script'));
  return { theme: { sys_id: id, name: raw(theme.name), scope: raw(theme.sys_scope), navbar_fixed: bool(theme.navbar_fixed), footer_fixed: bool(theme.footer_fixed), scss_off: bool(theme.turn_off_scss_compilation) },
    header: part('header'), footer: part('footer'), css_variables: cssVariables(raw(theme.css_variables)), css_includes: cssIncludes, js_includes: jsIncludes,
    portals: usedBy(await readPortals(sdk), ['theme', 'dark_theme'], id),
    missing: [...['header', 'footer'].filter(f => part(f)?.missing).map(f => `${f} ${raw(theme[f])}`), ...[...cssIncludes, ...jsIncludes].filter(i => i.missing).map(i => `include ${i.sys_id}`)] };
}

// ── Pages and widgets ───────────────────────────────────────────────────────

export async function findPage(sdk, value, fields = []) {
  return findOne(sdk, 'sp_page', value, { by: ['id'], fields: ['title', 'roles', 'public', 'internal', 'draft', 'sys_scope', ...fields], what: 'Service Portal page', hint: 'Find it: jsn sppages list --columns id,title,sys_id' });
}

export async function findWidget(sdk, value, fields = []) {
  return findOne(sdk, 'sp_widget', value, { by: ['id', 'name'], fields: ['data_table', 'field_list', 'option_schema', 'sys_class_name', 'sys_scope', ...fields], what: 'Service Portal widget', hint: 'Find it: jsn spwidgets list --columns id,name,sys_id' });
}

// Options as the instance shows them: the option schema's values from widget_parameters, then the widget's field_list columns.
export function instanceOptions(row, fieldValues = {}) {
  const text = raw(row.widget_parameters).trim();
  let options = {}, error = null;
  if (text) {
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      options = Object.fromEntries(Object.entries(parsed).map(([key, value]) => [key, value && typeof value === 'object' && 'value' in value ? value.value : value]));
    } catch { error = 'widget_parameters is not a JSON object'; }
  }
  for (const [field, value] of Object.entries(fieldValues)) if (value !== '') options[field] = value;
  return { options, error };
}

const INSTANCE_FIELDS = ['sp_column', 'sp_widget', 'order', 'title', 'sys_class_name', 'widget_parameters', 'class_name', 'css', 'roles', 'active', 'id'];

// Every container, row, column and instance of one page. Rows inside columns are followed five levels down.
export async function pageLayout(sdk, pageId) {
  const containers = (await readAll(sdk, 'sp_container', `sp_page=${pageId}`, ['name', 'title', 'order', 'width', 'class_name', 'sp_page'], 200));
  if (containers.truncated) throw errAPI(200, 'This page has more than 200 containers; jsn stops there rather than show part of it.');
  if (containers.rows.some(c => raw(c.sp_page) !== pageId)) throw malformed('sp_container', 'a container is on another page');
  const rows = await readIn(sdk, 'sp_row', 'sp_container', containers.rows.map(c => raw(c.sys_id)), ['order', 'class_name', 'sp_column']);
  const columns = [];
  for (let level = 0, parents = rows; parents.length && level < 6; level++) {
    const found = await readIn(sdk, 'sp_column', 'sp_row', parents.map(r => raw(r.sys_id)), ['order', 'size', 'size_xs', 'size_sm', 'size_lg', 'class_name']);
    columns.push(...found);
    parents = level < 5 ? await readIn(sdk, 'sp_row', 'sp_column', found.map(c => raw(c.sys_id)), ['order', 'class_name', 'sp_container']) : [];
    rows.push(...parents);
  }
  const instances = await readIn(sdk, 'sp_instance', 'sp_column', columns.map(c => raw(c.sys_id)), INSTANCE_FIELDS.filter(f => f !== 'sp_column'));
  return { containers: containers.rows, rows, columns, instances };
}

async function widgetsFor(sdk, instances) {
  const widgets = byId(await readIn(sdk, 'sp_widget', 'sys_id', instances.map(i => raw(i.sp_widget)), ['id', 'name', 'data_table', 'field_list']));
  // field_list options are columns of the instance's own table; read them a class at a time.
  const extra = new Map();
  const classes = new Map();
  for (const instance of instances) {
    const widget = widgets.get(raw(instance.sp_widget)), table = raw(instance.sys_class_name) || 'sp_instance';
    const fields = raw(widget?.field_list).split(',').map(f => f.trim()).filter(f => /^[a-z0-9_]+$/.test(f) && !INSTANCE_FIELDS.includes(f));
    if (!fields.length || !/^[a-z0-9_]+$/.test(table)) continue;
    const entry = classes.get(table) || { ids: [], fields: new Set() };
    entry.ids.push(raw(instance.sys_id)); fields.forEach(f => entry.fields.add(f));
    classes.set(table, entry);
  }
  for (const [table, { ids, fields }] of classes) for (const row of await readIn(sdk, table, 'sys_id', ids, [...fields])) extra.set(raw(row.sys_id), Object.fromEntries([...fields].map(f => [f, raw(row[f])])));
  return { widgets, extra };
}

export async function pageTree(sdk, value) {
  const page = await findPage(sdk, value);
  const pageId = raw(page.sys_id);
  const layout = await pageLayout(sdk, pageId);
  const { widgets, extra } = await widgetsFor(sdk, layout.instances);
  const instance = row => {
    const ref = raw(row.sp_widget), widget = widgets.get(ref);
    const { options, error } = instanceOptions(row, widget ? Object.fromEntries(Object.entries(extra.get(raw(row.sys_id)) || {}).filter(([f]) => raw(widget.field_list).split(',').map(s => s.trim()).includes(f))) : {});
    return { sys_id: raw(row.sys_id), order: raw(row.order), title: raw(row.title) || null, class: raw(row.sys_class_name) || 'sp_instance', active: raw(row.active) !== 'false',
      widget: ref ? (widget ? { sys_id: ref, id: raw(widget.id), name: raw(widget.name) } : { sys_id: ref, missing: true }) : null,
      roles: raw(row.roles) || null, class_name: raw(row.class_name) || null, options, ...(error ? { options_error: error } : {}) };
  };
  const column = col => ({ sys_id: raw(col.sys_id), order: raw(col.order), size: raw(col.size), sizes: Object.fromEntries(['size_xs', 'size_sm', 'size_lg'].filter(f => raw(col[f])).map(f => [f.slice(5), raw(col[f])])),
    rows: layout.rows.filter(r => raw(r.sp_column) === raw(col.sys_id)).sort(byOrder).map(row),
    instances: layout.instances.filter(i => raw(i.sp_column) === raw(col.sys_id)).sort(byOrder).map(instance) });
  const row = r => ({ sys_id: raw(r.sys_id), order: raw(r.order), class_name: raw(r.class_name) || null, columns: layout.columns.filter(c => raw(c.sp_row) === raw(r.sys_id)).sort(byOrder).map(column) });
  const containers = layout.containers.sort(byOrder).map(c => ({ sys_id: raw(c.sys_id), order: raw(c.order), name: raw(c.name) || null, title: raw(c.title) || null, width: raw(c.width) || null, class_name: raw(c.class_name) || null,
    rows: layout.rows.filter(r => raw(r.sp_container) === raw(c.sys_id) && !raw(r.sp_column)).sort(byOrder).map(row) }));
  const instances = layout.instances.map(instance);
  return { page: { sys_id: pageId, id: raw(page.id), title: raw(page.title), roles: raw(page.roles) || null, public: bool(page.public), internal: bool(page.internal), draft: bool(page.draft), scope: raw(page.sys_scope) },
    containers, counts: { containers: layout.containers.length, rows: layout.rows.length, columns: layout.columns.length, instances: layout.instances.length },
    problems: instances.flatMap(i => [...(i.widget?.missing ? [`instance ${i.sys_id} points at widget ${i.widget.sys_id}, which is missing`] : !i.widget ? [`instance ${i.sys_id} names no widget`] : []), ...(i.options_error ? [`instance ${i.sys_id}: ${i.options_error}`] : [])]) };
}

// Walk columns up to their pages: column > row > (container | column > row ...) > page.
export async function pagesOfColumns(sdk, columnIds) {
  const page = new Map();
  let pending = [...new Set(columnIds)].map(id => ({ start: id, column: id }));
  for (let level = 0; pending.length && level < 6; level++) {
    const columns = byId(await readIn(sdk, 'sp_column', 'sys_id', pending.map(p => p.column), ['sp_row']));
    const rows = byId(await readIn(sdk, 'sp_row', 'sys_id', [...columns.values()].map(c => raw(c.sp_row)), ['sp_container', 'sp_column']));
    const containers = byId(await readIn(sdk, 'sp_container', 'sys_id', [...rows.values()].map(r => raw(r.sp_container)).filter(Boolean), ['sp_page']));
    const next = [];
    for (const p of pending) {
      const r = rows.get(raw(columns.get(p.column)?.sp_row));
      if (!r) continue;
      if (raw(r.sp_column)) next.push({ start: p.start, column: raw(r.sp_column) });
      else if (containers.get(raw(r.sp_container))) page.set(p.start, raw(containers.get(raw(r.sp_container)).sp_page));
    }
    pending = next;
  }
  return page;
}

const quoted = id => new RegExp(`(['"])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\1`);

export async function widgetWhere(sdk, value) {
  const widget = await findWidget(sdk, value, ['id', 'name']);
  const wid = raw(widget.sys_id), widgetId = raw(widget.id);
  const instances = await readAll(sdk, 'sp_instance', `sp_widget=${wid}`, ['sp_widget', 'sp_column', 'title', 'sys_class_name'], 1000);
  if (instances.rows.some(i => raw(i.sp_widget) !== wid)) throw malformed('sp_instance', `an instance's widget is not ${wid}`);
  const columnPage = await pagesOfColumns(sdk, instances.rows.map(i => raw(i.sp_column)).filter(Boolean));
  const pages = byId(await readIn(sdk, 'sp_page', 'sys_id', [...columnPage.values()], ['id', 'title']));
  const portals = await readPortals(sdk);
  // Items of the portals' main menus that link to those pages, by page or by a ?id= URL.
  const items = await readIn(sdk, 'sp_rectangle_menu_item', 'sp_rectangle_menu', portals.map(p => raw(p.sp_rectangle_menu)), ['sp_page', 'url', 'label']);
  const onPages = [...pages.values()].map(p => {
    const pid = raw(p.sys_id);
    const reach = [...PORTAL_PAGES.flatMap(([field, name]) => portals.filter(portal => raw(portal[field]) === pid).map(portal => `${name} page of ${shown(portal.title).trim()} (/${raw(portal.url_suffix)})`)),
      ...items.filter(i => raw(i.sp_page) === pid || urlPageId(raw(i.url)) === raw(p.id)).flatMap(i => usedBy(portals, ['sp_rectangle_menu'], raw(i.sp_rectangle_menu)).map(name => `menu item "${raw(i.label)}" in ${name}`))];
    return { sys_id: pid, id: raw(p.id), title: raw(p.title), instances: instances.rows.filter(i => columnPage.get(raw(i.sp_column)) === pid).map(i => raw(i.sys_id)), reached_from: [...new Set(reach)] };
  }).sort((a, b) => a.id.localeCompare(b.id));
  const placed = new Set(onPages.flatMap(p => p.instances));
  // An instance in no column is a menu or one another record points at: a portal's main menu is the common case.
  const unplaced = instances.rows.filter(i => !placed.has(raw(i.sys_id))).map(i => ({ sys_id: raw(i.sys_id), title: raw(i.title) || null, class: raw(i.sys_class_name),
    portals: usedBy(portals, ['sp_rectangle_menu'], raw(i.sys_id)), orphan: !!raw(i.sp_column) }));
  const themeRows = raw(widget.sys_class_name) === 'sp_header_footer' ? (await readAll(sdk, 'sp_theme', `header=${wid}^NQfooter=${wid}`, ['name', 'header', 'footer'], 200)).rows : [];
  if (themeRows.some(t => raw(t.header) !== wid && raw(t.footer) !== wid)) throw malformed('sp_theme', `a theme has neither header nor footer ${wid}`);
  const themes = themeRows.map(t => ({ sys_id: raw(t.sys_id), name: raw(t.name), as: raw(t.header) === wid ? 'header' : 'footer', portals: usedBy(portals, ['theme', 'dark_theme'], raw(t.sys_id)) }));
  let embedded = [], embeddedMore = false;
  if (widgetId) {
    const found = await read(sdk, 'sp_widget', `templateLIKE${widgetId}^NQscriptLIKE${widgetId}^NQclient_scriptLIKE${widgetId}`, ['id', 'name', 'template', 'script', 'client_script'], 101);
    embeddedMore = found.length > 100;
    embedded = found.slice(0, 100).filter(w => raw(w.sys_id) !== wid && ['template', 'script', 'client_script'].some(f => quoted(widgetId).test(raw(w[f]))))
      .map(w => ({ sys_id: raw(w.sys_id), id: raw(w.id), name: raw(w.name), in: ['template', 'script', 'client_script'].filter(f => quoted(widgetId).test(raw(w[f]))) }));
  }
  return { widget: { sys_id: wid, id: widgetId, name: raw(widget.name) }, instances: instances.rows.length, truncated: instances.truncated, pages: onPages, unplaced, themes, embedded, embedded_has_more: embeddedMore };
}

// ── Audit ───────────────────────────────────────────────────────────────────

export const AUDIT_CHECKS = {
  missing_widget: 'Widget instances on a page whose widget is missing or blank',
  unlinked_page: 'Pages no portal, menu item, link or list instance, route map or instance option names',
  broken_menu_item: 'Menu items linking to a page that does not exist',
  portal_missing_link: 'Portals pointing at a page, theme or menu that does not exist',
  untouched_clone: 'Cloned widgets not updated since they were cloned',
};

// Tables whose rows name pages: when one is cut short, a page could be named by a row not read, so unlinked_page is not checked.
const NAMING = ['sp_page', 'sp_instance', 'sp_rectangle_menu_item', 'sp_portal', 'sp_page_route_map', 'sp_instance_link', 'sp_instance_table'];

export async function auditPortals(sdk, { limit = 10, cap = CAP } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw errUsage('--limit must be a whole number from 1 to 1000.');
  const truncated = [];
  const take = async (table, query, fields, display) => { const got = await readAll(sdk, table, query, fields, cap, display); if (got.truncated) truncated.push(table); return got.rows; };
  const instances = await take('sp_instance', '', ['sp_column', 'sp_widget', 'title', 'sys_class_name', 'widget_parameters']);
  const widgets = new Set((await readIn(sdk, 'sp_widget', 'sys_id', instances.map(i => raw(i.sp_widget)), [])).map(w => raw(w.sys_id)));
  const pages = await take('sp_page', '', ['id', 'title']);
  const pageIds = new Set(pages.map(p => raw(p.sys_id))), pageById = new Set(pages.map(p => raw(p.id)));
  const items = await take('sp_rectangle_menu_item', '', ['label', 'type', 'sp_page', 'url', 'sp_rectangle_menu']);
  const portals = await take('sp_portal', '', ['title', 'url_suffix', ...PORTAL_PAGES.map(([f]) => f), 'theme', 'dark_theme', 'sp_rectangle_menu']);
  const themes = new Set((await readIn(sdk, 'sp_theme', 'sys_id', portals.flatMap(p => [raw(p.theme), raw(p.dark_theme)]), [])).map(t => raw(t.sys_id)));
  const menus = new Set((await readIn(sdk, 'sp_instance_menu', 'sys_id', portals.map(p => raw(p.sp_rectangle_menu)), [])).map(m => raw(m.sys_id)));
  const routes = await take('sp_page_route_map', 'active=true', ['route_to_page']);
  const linkTargets = [...await take('sp_instance_link', 'sp_pageISNOTEMPTY', ['sp_page']), ...await take('sp_instance_table', 'sp_pageISNOTEMPTY', ['sp_page'])];

  const named = new Set([...portals.flatMap(p => PORTAL_PAGES.map(([f]) => raw(p[f]))), ...items.map(i => raw(i.sp_page)), ...routes.map(r => raw(r.route_to_page)), ...linkTargets.map(l => raw(l.sp_page))]);
  const namedIds = new Set(items.map(i => urlPageId(raw(i.url))).filter(Boolean));
  for (const instance of instances) for (const value of Object.values(instanceOptions(instance).options)) {
    const text = String(value ?? '');
    if (pageById.has(text)) namedIds.add(text);
    if (pageIds.has(text)) named.add(text);
    const fromUrl = urlPageId(text);
    if (fromUrl) namedIds.add(fromUrl);
  }
  const clones = await take('sp_rel_widget_clone', '', ['parent', 'child', 'cloned']);
  const children = byId(await readIn(sdk, 'sp_widget', 'sys_id', clones.map(c => raw(c.child)), ['id', 'name', 'sys_updated_on']));
  const parents = byId(await readIn(sdk, 'sp_widget', 'sys_id', clones.map(c => raw(c.parent)), ['id', 'name']));
  const time = value => Date.parse(`${raw(value).replace(' ', 'T')}Z`);
  // Referenced pages are looked up exactly, so a page list cut short cannot make one look missing.
  const pageExists = new Set((await readIn(sdk, 'sp_page', 'sys_id', [...items.map(i => raw(i.sp_page)), ...portals.flatMap(p => PORTAL_PAGES.map(([f]) => raw(p[f])))], [])).map(p => raw(p.sys_id)));
  const idExists = await pagesById(sdk, items.map(i => urlPageId(raw(i.url))).filter(Boolean));
  const unchecked = truncated.filter(table => NAMING.includes(table));

  const found = {
    missing_widget: instances.filter(i => raw(i.sp_column) && (!raw(i.sp_widget) || !widgets.has(raw(i.sp_widget))))
      .map(i => ({ sys_id: raw(i.sys_id), title: raw(i.title) || null, class: raw(i.sys_class_name), widget: raw(i.sp_widget) || null })),
    unlinked_page: unchecked.length ? null : pages.filter(p => !named.has(raw(p.sys_id)) && !namedIds.has(raw(p.id))).map(p => ({ sys_id: raw(p.sys_id), id: raw(p.id), title: raw(p.title) })).sort((a, b) => a.id.localeCompare(b.id)),
    broken_menu_item: items.flatMap(i => {
      const ref = raw(i.sp_page), urlId = urlPageId(raw(i.url));
      const problem = ref && !pageExists.has(ref) ? `page ${ref} is missing` : raw(i.type) === 'page' && !ref ? 'type page with no page' : urlId && !idExists.has(urlId) ? `no page has the id ${urlId}` : null;
      return problem ? [{ sys_id: raw(i.sys_id), label: raw(i.label), menu: raw(i.sp_rectangle_menu), problem }] : [];
    }),
    portal_missing_link: portals.flatMap(p => [...PORTAL_PAGES.filter(([f]) => raw(p[f]) && !pageExists.has(raw(p[f]))).map(([f, name]) => `${name} page ${raw(p[f])}`),
      ...['theme', 'dark_theme'].filter(f => raw(p[f]) && !themes.has(raw(p[f]))).map(f => `${f.replace('_', ' ')} ${raw(p[f])}`),
      ...(raw(p.sp_rectangle_menu) && !menus.has(raw(p.sp_rectangle_menu)) ? [`main menu ${raw(p.sp_rectangle_menu)}`] : [])]
      .map(problem => ({ sys_id: raw(p.sys_id), portal: `${raw(p.title).trim()} (/${raw(p.url_suffix)})`, problem }))),
    untouched_clone: clones.flatMap(c => {
      const child = children.get(raw(c.child));
      if (!child || !raw(c.cloned)) return [];
      // The clone action writes the copy and this row together; a minute's grace covers the gap between them.
      if (time(child.sys_updated_on) > time(c.cloned) + 60000) return [];
      const parent = parents.get(raw(c.parent));
      return [{ sys_id: raw(child.sys_id), id: raw(child.id), name: raw(child.name), cloned: raw(c.cloned), from: parent ? (raw(parent.id) || raw(parent.name)) : `${raw(c.parent)} (missing)` }];
    }),
  };
  return { checks: Object.entries(AUDIT_CHECKS).map(([check, label]) => found[check] === null
    ? { check, label, count: null, rows: [], has_more: false, not_checked: `not checked: more than ${cap} rows of ${unchecked.join(', ')}` }
    : { check, label, count: found[check].length, rows: found[check].slice(0, limit), has_more: found[check].length > limit }),
    read: { instances: instances.length, pages: pages.length, menu_items: items.length, portals: portals.length, clones: clones.length }, truncated };
}

// ── Human output ────────────────────────────────────────────────────────────

const yn = value => value ? 'yes' : 'no';
const pageText = p => !p ? 'none' : p.missing ? `${p.sys_id} (missing)` : `${p.id}${p.title ? ` "${p.title}"` : ''}`;

export function formatPortals(data) {
  if (!data.portals.length) return 'No portals.';
  return [...data.portals.map(p => `/${p.url_suffix}  ${p.title}${p.default ? ' (default)' : ''}${p.inactive ? ' (inactive)' : ''}  home ${p.homepage || 'none'}, theme ${p.theme || 'none'}  ${p.sys_id}`),
    ...(data.has_more ? ['More than 200 portals; showing the first 200 by title.'] : [])].join('\n');
}

export function formatPortal(d) {
  const theme = t => !t ? 'none' : t.missing ? `${t.sys_id} (missing)` : `${t.name} (header ${t.header || 'none'}, footer ${t.footer || 'none'})`;
  const list = (rows, name) => rows.length ? rows.map(r => `${r[name] || r.sys_id}${r.active ? '' : ' (inactive)'}`).join(', ') : 'none';
  return [`${d.portal.title} (/${d.portal.url_suffix})  ${d.portal.sys_id}${d.portal.default ? '  default portal' : ''}${d.portal.inactive ? '  inactive' : ''}`,
    'Pages:', ...PORTAL_PAGES.map(([, name]) => `  ${name.padEnd(10)}${pageText(d.pages[name])}`),
    `Theme: ${theme(d.theme)}`, `Dark theme: ${theme(d.dark_theme)}`,
    `Main menu: ${!d.menu ? 'none' : d.menu.missing ? `${d.menu.sys_id} (missing)` : `${d.menu.title} (${d.menu.items} items)`}`,
    `Catalog: ${d.catalog?.title || 'none'}; catalogs: ${list(d.catalogs, 'title')}`,
    `Knowledge base: ${d.knowledge_base?.title || 'none'}; knowledge bases: ${list(d.knowledge_bases, 'title')}`,
    `Settings: ${Object.entries(d.settings).map(([k, v]) => `${k} ${yn(v)}`).join(', ')}; search application ${d.search_application || 'none'}; alternate portal ${d.alternate_portal || 'none'}`,
    `CSS variables: ${d.css_variables.length ? d.css_variables.map(v => `${v.name}: ${v.value}`).join('; ') : 'none'}`,
    ...(d.missing.length ? [`Missing: ${d.missing.join('; ')}`] : [])].join('\n');
}

export function formatMenus(data) {
  return data.menus.length ? data.menus.map(m => `${m.title}  ${m.sys_id}  widget ${m.widget || 'none'}, ${m.scope}${m.portals.length ? `; main menu of ${m.portals.join(', ')}` : ''}`).join('\n') : 'No menus.';
}

export function formatMenu(d) {
  const line = (item, depth) => [`${'  '.repeat(depth + 1)}${item.order.padStart(4)} ${item.label} [${item.type}]${item.page ? ` -> ${pageText(item.page)}` : item.url ? ` -> ${item.url}` : item.target ? ` -> ${item.target}` : ''}${item.active ? '' : ' (inactive)'}${item.problem ? `  ! ${item.problem}` : ''}`,
    ...item.children.flatMap(child => line(child, depth + 1))];
  return [`${d.menu.title}  ${d.menu.sys_id}${d.portals.length ? `  main menu of ${d.portals.join(', ')}` : ''}`, `${d.count} items:`, ...d.items.flatMap(item => line(item, 0)),
    ...(d.problems.length ? ['', `${d.problems.length} items link to no page.`] : [])].join('\n');
}

export function formatThemes(data) {
  return data.themes.length ? data.themes.map(t => `${t.name}  ${t.sys_id}  header ${t.header || 'none'}, footer ${t.footer || 'none'}, ${t.scope}${t.portals.length ? `; used by ${t.portals.join(', ')}` : ''}`).join('\n') : 'No themes.';
}

export function formatTheme(d) {
  const part = p => !p ? 'none' : p.missing ? `${p.sys_id} (missing)` : `${p.name}${p.id ? ` (${p.id})` : ''}`;
  const inc = i => i.missing ? `  ${i.order || '-'} ${i.sys_id} (missing)` : `  ${(i.order || '-').padStart(4)} ${i.name} [${i.source}]${i.from && i.from !== i.name ? ` ${i.from}` : ''}`;
  return [`${d.theme.name}  ${d.theme.sys_id}  ${d.portals.length ? `used by ${d.portals.join(', ')}` : 'no portal uses it'}`,
    `Header: ${part(d.header)}; footer: ${part(d.footer)}; navbar fixed ${yn(d.theme.navbar_fixed)}, footer fixed ${yn(d.theme.footer_fixed)}${d.theme.scss_off ? '; SCSS compilation off' : ''}`,
    `CSS variables (${d.css_variables.length}):`, ...d.css_variables.map(v => `  ${v.name}: ${v.value}`),
    `CSS includes (${d.css_includes.length}):`, ...d.css_includes.map(inc), `JS includes (${d.js_includes.length}):`, ...d.js_includes.map(inc),
    ...(d.missing.length ? [`Missing: ${d.missing.join('; ')}`] : [])].join('\n');
}

export function formatTree(d) {
  const p = d.page;
  const out = [`${p.id} "${p.title}"  ${p.sys_id}  ${p.public ? 'public' : p.roles ? `roles ${p.roles}` : 'any signed-in user'}${p.draft ? ', draft' : ''}${p.internal ? ', internal' : ''}`];
  const opts = o => Object.entries(o).filter(([, v]) => v !== '' && v !== null).map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`).join(', ');
  const instance = (i, pad) => {
    out.push(`${pad}${i.order.padStart(3)} ${!i.widget ? '(no widget)' : i.widget.missing ? `${i.widget.sys_id} (missing widget)` : `${i.widget.name}${i.widget.id ? ` [${i.widget.id}]` : ''}`}${i.title ? ` "${i.title}"` : ''}${i.active ? '' : ' (inactive)'}${i.roles ? ` roles ${i.roles}` : ''}  ${i.sys_id}`);
    const o = opts(i.options);
    if (o) out.push(`${pad}      options: ${o}`);
    if (i.options_error) out.push(`${pad}      ! ${i.options_error}`);
  };
  const row = (r, pad) => {
    out.push(`${pad}row ${r.order}${r.class_name ? ` .${r.class_name}` : ''}  ${r.sys_id}`);
    for (const c of r.columns) {
      out.push(`${pad}  column ${c.order} (${[`md ${c.size || '-'}`, ...Object.entries(c.sizes).map(([k, v]) => `${k} ${v}`)].join(', ')})  ${c.sys_id}`);
      c.instances.forEach(i => instance(i, `${pad}    `));
      c.rows.forEach(nested => row(nested, `${pad}    `));
    }
  };
  for (const c of d.containers) {
    out.push(`container ${c.order}${c.name ? ` "${c.name}"` : ''} (${c.width || 'container'}${c.class_name ? ` .${c.class_name}` : ''})  ${c.sys_id}`);
    c.rows.forEach(r => row(r, '  '));
  }
  if (!d.containers.length) out.push('No containers: the page is empty.');
  if (d.problems.length) out.push('', ...d.problems.map(problem => `! ${problem}`));
  return out.join('\n');
}

export function formatWhere(d) {
  const w = d.widget;
  const out = [`${w.name}${w.id ? ` [${w.id}]` : ''}  ${w.sys_id}: ${d.instances}${d.truncated ? '+' : ''} instances on ${d.pages.length} pages`];
  for (const p of d.pages) out.push(`  ${p.id} "${p.title}" (${p.instances.length})${p.reached_from.length ? `: ${p.reached_from.join('; ')}` : ': no portal page or main menu item links to it'}`);
  for (const u of d.unplaced) out.push(`  ${u.title || u.sys_id} [${u.class}], on no page${u.portals.length ? `; main menu of ${u.portals.join(', ')}` : u.orphan ? '; its column is missing' : ''}`);
  for (const t of d.themes) out.push(`  ${t.as} of theme ${t.name}${t.portals.length ? `, used by ${t.portals.join(', ')}` : ''}`);
  for (const e of d.embedded) out.push(`  embedded by widget ${e.name}${e.id ? ` [${e.id}]` : ''} in its ${e.in.join(', ')}`);
  if (d.embedded_has_more) out.push('  More than 100 widgets mention its id; only the first 100 were checked for embedding.');
  else if (!d.instances && !d.themes.length && !d.embedded.length) out.push('  Not used: no instance, theme or other widget names it.');
  return out.join('\n');
}

export function formatAudit(data) {
  const line = (check, r) => check === 'missing_widget' ? `  ${r.sys_id} ${r.title ? `"${r.title}" ` : ''}[${r.class}] widget ${r.widget || 'blank'}`
    : check === 'unlinked_page' ? `  ${r.id} "${r.title}"  ${r.sys_id}`
      : check === 'broken_menu_item' ? `  ${r.label}  ${r.sys_id}: ${r.problem}`
        : check === 'portal_missing_link' ? `  ${r.portal}: ${r.problem}` : `  ${r.name}${r.id ? ` [${r.id}]` : ''} from ${r.from}, cloned ${r.cloned}`;
  return ['Service Portal audit', ...data.checks.map(c => `  ${c.label}: ${c.count === null ? c.not_checked : c.count}`),
    ...data.checks.filter(c => c.rows.length).flatMap(c => ['', `${c.label} (showing ${c.rows.length} of ${c.count}):`, ...c.rows.map(r => line(c.check, r))]),
    '', 'A page that nothing names can still be opened by URL or linked from widget code, which this audit does not read. A record the profile\'s user cannot read counts as missing.',
    ...(data.truncated.length ? [`Stopped at ${CAP} rows of ${data.truncated.join(', ')}; the other counts cover the rows read.`] : [])].join('\n');
}

export const auditSummary = data => `Service Portal audit: ${data.checks.map(c => `${c.count ?? 'not checked'} ${c.check.replaceAll('_', ' ')}`).join(', ')}`;
