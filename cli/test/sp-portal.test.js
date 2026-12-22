import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createYamlWorkflowMock, failure, json } from './helpers/yaml-workflow-mock.js';
import { auditPortals, formatAudit, formatMenu, formatPortal, formatTree, formatWhere } from '../src/sp-portal.js';

const h = n => n.toString(16).padStart(32, '0');
const [PORTAL, HOME, LIST, ORPHAN, OPT, GONE_PAGE, THEME, HEADER, CARD, WRAP, NEAR, COPY, OLD_COPY, MENU, CAT] = Array.from({ length: 15 }, (_, i) => h(i + 1));
const [C1, R1, COL1, R2, COL2, C2, R3, COL3, IN1, IN2, IN3, IN4, I1, I2, I3, I4] = Array.from({ length: 16 }, (_, i) => h(i + 100));
const VIEW = h(16), MISSING = h(999), opts = o => JSON.stringify(Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { value: v, displayValue: v }])));
const instance = (sys_id, sp_column, sp_widget, order, more = {}) => ({ sys_id, sp_column, sp_widget, order, title: '', sys_class_name: 'sp_instance', widget_parameters: '', active: 'true', ...more });

const tables = () => ({
  sp_portal: [{ sys_id: PORTAL, title: 'Acme', url_suffix: 'acme', homepage: HOME, login_page: GONE_PAGE, theme: THEME, dark_theme: MISSING, sp_rectangle_menu: MENU, sc_catalog: CAT,
    css_variables: '$brand-primary: #123;\r\n// a comment\n$gap: 1px !default;', default: 'false', inactive: 'false' }],
  sp_page: [{ sys_id: HOME, id: 'acme_home', title: 'Home' }, { sys_id: LIST, id: 'acme_list', title: 'List' }, { sys_id: ORPHAN, id: 'acme_orphan', title: 'Orphan' }, { sys_id: OPT, id: 'acme_opt', title: 'Opt' }, { sys_id: VIEW, id: 'acme_view', title: 'View' }],
  sp_theme: [{ sys_id: THEME, name: 'Acme theme', header: HEADER, footer: '' }],
  sp_header_footer: [{ sys_id: HEADER, id: 'acme-header', name: 'Acme header' }],
  sp_widget: [{ sys_id: CARD, id: 'acme-card', name: 'Acme card', data_table: 'sp_instance_link', field_list: 'sp_page,glyph' },
    { sys_id: HEADER, id: 'acme-header', name: 'Acme header', sys_class_name: 'sp_header_footer' },
    { sys_id: WRAP, id: 'acme-wrap', name: 'Wrap', template: '<div><widget id="acme-card"></widget></div>' },
    { sys_id: NEAR, id: 'acme-near', name: 'Near', template: '<p>acme-card-two</p>' },
    { sys_id: COPY, id: 'acme-copy', name: 'Copy', sys_updated_on: '2026-12-01 00:00:30' }, { sys_id: OLD_COPY, id: 'acme-edited', name: 'Edited', sys_updated_on: '2026-12-02 00:00:00' }],
  sp_rel_widget_clone: [{ sys_id: h(500), parent: CARD, child: COPY, cloned: '2026-12-01 00:00:00' }, { sys_id: h(501), parent: CARD, child: OLD_COPY, cloned: '2026-12-01 00:00:00' }],
  m2m_sp_portal_catalog: [{ sys_id: h(600), sp_portal: PORTAL, sc_catalog: CAT, order: '1', active: 'true' }], m2m_sp_portal_knowledge_base: [],
  sp_instance_menu: [{ sys_id: MENU, title: 'Acme menu', sp_widget: '' }],
  sp_rectangle_menu_item: [{ sys_id: I1, label: 'Home', type: 'page', sp_page: HOME, order: '100', active: 'true', sp_rectangle_menu: MENU, sp_rectangle_menu_item: '' },
    { sys_id: I2, label: 'Child', type: 'url', url: '?id=nope', order: '110', active: 'true', sp_rectangle_menu: MENU, sp_rectangle_menu_item: I1 },
    { sys_id: I3, label: 'Gone', type: 'page', sp_page: MISSING, order: '200', active: 'true', sp_rectangle_menu: MENU, sp_rectangle_menu_item: '' },
    { sys_id: I4, label: 'List', type: 'url', url: '?id=acme_list&x=1', order: '300', active: 'false', sp_rectangle_menu: MENU, sp_rectangle_menu_item: '' }],
  m2m_sp_theme_css_include: [{ sys_id: h(700), sp_theme: THEME, sp_css_include: h(710), order: '200' }, { sys_id: h(701), sp_theme: THEME, sp_css_include: h(711), order: '100' }],
  sp_css_include: [{ sys_id: h(710), name: 'second', source: 'url', url: '/b.css' }, { sys_id: h(711), name: 'first', source: 'sp_css', sp_css: h(712) }],
  m2m_sp_theme_js_include: [{ sys_id: h(702), sp_theme: THEME, sp_js_include: MISSING, order: '1' }], sp_js_include: [],
  sp_container: [{ sys_id: C1, sp_page: HOME, order: '1', name: 'Top' }, { sys_id: C2, sp_page: LIST, order: '1' }],
  sp_row: [{ sys_id: R1, sp_container: C1, sp_column: '', order: '1' }, { sys_id: R2, sp_container: '', sp_column: COL1, order: '1' }, { sys_id: R3, sp_container: C2, sp_column: '', order: '1' }],
  sp_column: [{ sys_id: COL1, sp_row: R1, order: '1', size: '12' }, { sys_id: COL2, sp_row: R2, order: '1', size: '6' }, { sys_id: COL3, sp_row: R3, order: '1', size: '12' }],
  sp_instance: [instance(IN1, COL1, CARD, '1', { sys_class_name: 'sp_instance_link', widget_parameters: opts({ title: 'Hi', more: 'acme_opt' }) }),
    instance(IN2, COL2, MISSING, '1'), instance(IN3, COL1, CARD, '2', { widget_parameters: 'not json' }), instance(IN4, COL3, CARD, '1', { widget_parameters: opts({ view_all_page: VIEW }) })],
  sp_instance_link: [{ sys_id: IN1, sp_page: LIST, glyph: 'star' }], sp_instance_table: [], sp_page_route_map: [],
});

// The offline mock has no LIKE, so the embed search, the one LIKE read, is answered here.
const embedSearch = (mock, req) => {
  const query = req.urlObject.searchParams.get('sysparm_query') || '';
  if (!req.pathname.endsWith('/sp_widget') || !query.includes('LIKE')) return undefined;
  const text = query.match(/templateLIKE([^^]+)/)[1];
  return json({ result: mock.table('sp_widget').filter(w => ['template', 'script', 'client_script'].some(f => String(w[f] || '').includes(text))) });
};

async function world(t, route) {
  let mock;
  mock = await createYamlWorkflowMock(t, { tables: tables(), route: req => route?.(req) ?? embedSearch(mock, req) });
  return { mock, run: (...args) => mock.run(args) };
}

test('portals show, menu, theme and list name every linked record, flag the missing ones, and refuse bad names or responses', async t => {
  let deny = null;
  const { mock, run } = await world(t, req => deny && req.pathname.endsWith(`/${deny.table}`) ? deny.response : undefined);
  const show = await run('portals', 'show', 'acme');
  assert.equal(show.exit, 0, show.stdout);
  const d = show.data;
  assert.deepEqual([d.portal.sys_id, d.pages.home, d.pages.login, d.pages.catalog], [PORTAL, { sys_id: HOME, id: 'acme_home', title: 'Home' }, { sys_id: GONE_PAGE, missing: true }, null]);
  assert.deepEqual(d.missing, [`login page ${GONE_PAGE}`, `dark theme ${MISSING}`]);
  assert.deepEqual([d.theme.name, d.menu, d.catalogs.map(c => c.sys_id)], ['Acme theme', { sys_id: MENU, title: 'Acme menu', items: 4 }, [CAT]]);
  assert.deepEqual(d.css_variables, [{ name: '$brand-primary', value: '#123' }, { name: '$gap', value: '1px !default' }]);
  assert.match(formatPortal(d), /login +.*\(missing\)[\s\S]*Main menu: Acme menu \(4 items\)[\s\S]*Missing: login page/);
  for (const name of [PORTAL, 'Acme']) assert.equal((await run('portals', 'show', name)).data.portal.url_suffix, 'acme');

  const menu = (await run('portals', 'menu', 'Acme menu')).data;
  assert.deepEqual(menu.items.map(i => [i.label, i.children.map(c => c.label)]), [['Home', ['Child']], ['Gone', []], ['List', []]]);
  assert.deepEqual(menu.problems, ['Child: no page has the id nope', `Gone: page ${MISSING} is missing`]);
  assert.deepEqual(menu.portals, ['Acme (/acme)']);
  assert.match(formatMenu(menu), /100 Home \[page\] -> acme_home "Home"\n {5}110 Child \[url\] -> \?id=nope {2}! no page has the id nope/);

  const theme = (await run('portals', 'theme', THEME)).data;
  assert.deepEqual(theme.css_includes.map(i => i.name), ['first', 'second'], 'includes come in load order');
  assert.deepEqual([theme.header.id, theme.js_includes[0].missing, theme.portals, theme.missing], ['acme-header', true, ['Acme (/acme)'], [`include ${MISSING}`]]);
  assert.deepEqual((await run('portals', 'list')).data.portals.map(p => p.url_suffix), ['acme']);
  assert.deepEqual((await run('portals', 'theme')).data.themes[0].portals, ['Acme (/acme)']);

  const before = mock.requests.length;
  for (const args of [['show', 'a^ORtitle=b'], ['menu', ' '], ['audit', '--limit', '0']]) {
    const bad = await run('portals', ...args);
    assert.equal(bad.ok, false, args.join(' '));
    assert.equal(bad.envelope?.code, 'usage_error', args.join(' '));
  }
  assert.equal(mock.requests.length, before, 'a rejected name reads nothing');
  assert.equal((await run('portals', 'show', 'nope')).envelope.code, 'not_found');
  deny = { table: 'sp_page', response: failure(403, 'ACL says no') };
  assert.equal((await run('portals', 'show', 'acme')).ok, false, 'a denied page read is not shown as missing pages');
  deny = { table: 'sp_rectangle_menu_item', response: json({ result: [{ sys_id: I1, sp_rectangle_menu: h(77), label: 'Elsewhere' }] }) };
  assert.match((await run('portals', 'menu', MENU)).stdout, /Malformed sp_rectangle_menu_item response: a row's sp_rectangle_menu is not/, 'another menu\'s items are never shown as this one\'s');
  deny = { table: 'sp_theme', response: json({ result: [{ name: 'no sys_id' }] }) };
  const bad = await run('portals', 'theme');
  assert.equal(bad.ok, false);
  assert.match(bad.stdout, /Malformed sp_theme response/);
});

test('sppages tree nests rows in columns with each instance\'s options, spwidgets show takes an id, name or sys_id, and spwidgets where walks instances up to pages, portals, menus, themes and embeds', async t => {
  let deny = null;
  const { mock, run } = await world(t, req => !req.pathname.endsWith('/sp_widget') ? undefined : deny || (/ENDSWITH/.test(req.urlObject.searchParams.get('sysparm_query')) ? json({ result: [] }) : undefined));
  const tree = await run('sppages', 'tree', 'acme_home');
  assert.equal(tree.exit, 0, tree.stdout);
  const column = tree.data.containers[0].rows[0].columns[0];
  assert.deepEqual(column.instances.map(i => [i.sys_id, i.options]), [[IN1, { title: 'Hi', more: 'acme_opt', sp_page: LIST, glyph: 'star' }], [IN3, {}]]);
  assert.deepEqual(column.rows[0].columns[0].instances[0].widget, { sys_id: MISSING, missing: true });
  assert.deepEqual(tree.data.counts, { containers: 1, rows: 2, columns: 2, instances: 3 });
  assert.deepEqual(tree.data.problems, [`instance ${IN2} points at widget ${MISSING}, which is missing`, `instance ${IN3}: widget_parameters is not a JSON object`]);
  assert.match(formatTree(tree.data), /container 1 "Top"[\s\S]*options: title=Hi, more=acme_opt, sp_page=[\s\S]*\n {6}row 1 .*\n {8}column 1 \(md 6\)/);
  assert.equal((await run('sppages', 'tree', 'missing_page')).envelope.code, 'not_found');

  const where = await run('spwidgets', 'where', 'acme-card');
  assert.equal(where.exit, 0, where.stdout);
  assert.deepEqual(where.data.pages.map(p => [p.id, p.instances]), [['acme_home', [IN1, IN3]], ['acme_list', [IN4]]]);
  assert.deepEqual(where.data.pages[0].reached_from, ['home page of Acme (/acme)', 'menu item "Home" in Acme (/acme)']);
  assert.deepEqual(where.data.embedded, [{ sys_id: WRAP, id: 'acme-wrap', name: 'Wrap', in: ['template'] }], 'a near miss in another widget is not an embed');
  assert.match(formatWhere(where.data), /acme_list "List" \(1\): menu item "List" in Acme \(\/acme\)/, 'a ?id= URL item reaches the page too');
  const header = (await run('spwidgets', 'where', 'Acme header')).data;
  assert.deepEqual([header.instances, header.themes], [0, [{ sys_id: THEME, name: 'Acme theme', as: 'header', portals: ['Acme (/acme)'] }]]);

  // show takes the id that list and where print, before the name, as the other widget commands do.
  const shownId = async (...args) => { const out = await run('spwidgets', 'show', ...args); assert.equal(out.exit, 0, out.stdout); return out.data.sys_id.value ?? out.data.sys_id; };
  mock.table('sp_widget').push({ sys_id: h(800), id: 'other', name: 'acme-card' }, { sys_id: h(801), id: 'twice', name: 'One' }, { sys_id: h(802), id: 'twice', name: 'Two' }, { sys_id: h(803), id: 'three', name: 'twice' });
  assert.deepEqual([await shownId('acme-card'), await shownId('Acme card'), await shownId('acme-card', '--identifier-field', 'name')], [CARD, CARD, h(800)]);
  const queries = () => mock.requests.filter(req => req.pathname.endsWith('/sp_widget')).map(req => req.urlObject.searchParams.get('sysparm_query'));
  let before = queries().length;
  await shownId(CARD);
  assert.deepEqual(queries().slice(before), [`sys_id=${CARD}`], 'a sys_id is read once, with no id lookup');
  before = queries().length;
  assert.equal((await run('spwidgets', 'show', 'twice')).envelope.code, 'ambiguous');
  assert.deepEqual(queries().slice(before), ['id=twice'], 'two widgets with one id are never settled by a name');
  before = queries().length;
  assert.equal((await run('spwidgets', 'show', 'KB, Search')).exit, 1);
  assert.equal((await run('spwidgets', 'show', '')).envelope.error, 'An identifier is required.');
  assert.deepEqual(queries().slice(before), [], 'an unsafe or empty value is refused before any read');
  const missing = (await run('spwidgets', 'show', 'nope')).envelope;
  assert.deepEqual([missing.code, /jsn spwidgets list --columns id,name,sys_id/.test(missing.hint)], ['not_found', true]);
  deny = failure(403, 'ACL says no');
  before = queries().length;
  assert.equal((await run('spwidgets', 'show', 'acme-card')).ok, false);
  assert.deepEqual(queries().slice(before), ['id=acme-card'], 'a denied id lookup is reported, not read as no such id');
});

test('portals audit finds instances with no widget, pages nothing names, broken menu items, broken portal links and untouched clones', async t => {
  const { run } = await world(t);
  const audit = await run('portals', 'audit', '--limit', '1');
  assert.equal(audit.exit, 0, audit.stdout);
  const check = name => audit.data.checks.find(c => c.check === name);
  assert.deepEqual(Object.fromEntries(audit.data.checks.map(c => [c.check, c.count])), { missing_widget: 1, unlinked_page: 1, broken_menu_item: 2, portal_missing_link: 2, untouched_clone: 1 });
  assert.equal(check('missing_widget').rows[0].sys_id, IN2);
  assert.equal(check('unlinked_page').rows[0].id, 'acme_orphan', 'pages named by a portal, a menu URL, a link instance or an option (id or sys_id) are linked');
  assert.deepEqual([check('broken_menu_item').rows.length, check('broken_menu_item').has_more], [1, true]);
  assert.deepEqual(check('untouched_clone').rows, [{ sys_id: COPY, id: 'acme-copy', name: 'Copy', cloned: '2026-12-01 00:00:00', from: 'acme-card' }]);
  assert.match(formatAudit(audit.data), /Menu items linking to a page that does not exist \(showing 1 of 2\)/);

  // A table read cut short: no page counts as unlinked, and referenced pages are looked up exactly, not in the part read.
  const data = tables();
  data.sp_page.reverse();
  const sdk = { listStrict: async (table, params) => {
    const [query, limit, offset] = ['sysparm_query', 'sysparm_limit', 'sysparm_offset'].map(k => params.get(k) || '');
    return (data[table] || []).filter(row => query.split('^').every(token => {
      const [, field, op, value] = token.match(/^(\w+?)(IN|ISNOTEMPTY|=)(.*)$/) || [];
      if (!token || token.startsWith('ORDERBY')) return true;
      return op === 'IN' ? value.split(',').includes(String(row[field] ?? '')) : op === 'ISNOTEMPTY' ? Boolean(row[field]) : String(row[field] ?? '') === value;
    })).slice(Number(offset), Number(offset) + Number(limit));
  } };
  const short = await auditPortals(sdk, { cap: 1 });
  const counts = Object.fromEntries(short.checks.map(c => [c.check, c.count]));
  assert.deepEqual([counts.unlinked_page, counts.broken_menu_item, counts.portal_missing_link], [null, 0, 2]);
  assert.match(short.checks[1].not_checked, /more than 1 rows of sp_instance, sp_page/);
});
