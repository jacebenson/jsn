import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createYamlWorkflowMock, failure, json } from './helpers/yaml-workflow-mock.js';
import { isMutationCommand } from '../src/mutations.js';

const h = n => n.toString(16).padStart(32, '0');
const [PORTAL, HOME, OTHER_PAGE, THEME, CARD, BASE, MENU, OTHER_MENU, C1, R1, COL1, C2, R2, COL2, IN1, IN2, I1, I2, PROVIDER, FOREIGN] = Array.from({ length: 20 }, (_, i) => h(i + 1));
const INTENT = ['--expect-scope', 'global', '--expect-update-set', 'Fixture Set'];
const SCHEMA = JSON.stringify([{ name: 'title', type: 'string' }, { name: 'max', type: 'integer' }]);
const g = { sys_scope: 'global' };

const tables = () => ({
  sys_db_object: [{ sys_id: h(900), name: 'sys_metadata', super_class: '' }, ...['sp_page', 'sp_portal', 'sp_widget'].map((name, i) => ({ sys_id: h(901 + i), name, super_class: h(900) }))],
  sp_portal: [{ sys_id: PORTAL, title: 'Acme', url_suffix: 'acme', homepage: HOME, theme: THEME, sp_rectangle_menu: MENU, css_variables: '// brand\n$brand-primary: #111;\n$gap: 1px !default;', ...g }],
  sp_page: [{ sys_id: HOME, id: 'acme_home', title: 'Home', roles: '', public: 'false', ...g }, { sys_id: OTHER_PAGE, id: 'acme_other', title: 'Other', ...g }, { sys_id: FOREIGN, id: 'foreign', title: 'Theirs', sys_scope: h(77) }],
  sys_user_role: [{ sys_id: h(800), name: 'itil' }],
  sp_theme: [{ sys_id: THEME, name: 'Acme theme', css_variables: '$navbar-bg: #000;', ...g }],
  sp_widget: [{ sys_id: CARD, id: 'acme-card', name: 'Acme card', option_schema: SCHEMA, field_list: 'glyph', template: '<p>old</p>', css: '', servicenow: 'false', ...g },
    { sys_id: BASE, id: 'base-card', name: 'Base card', servicenow: 'true', ...g }, { sys_id: h(30), name: 'Header Menu', data_table: 'sp_instance_menu', ...g }],
  sp_angular_provider: [{ sys_id: PROVIDER, name: 'acmeStore' }], m2m_sp_ng_pro_sp_widget: [],
  sp_container: [{ sys_id: C1, sp_page: HOME, order: '1' }, { sys_id: C2, sp_page: OTHER_PAGE, order: '1' }],
  sp_row: [{ sys_id: R1, sp_container: C1, sp_column: '', order: '1' }, { sys_id: R2, sp_container: C2, sp_column: '', order: '1' }],
  sp_column: [{ sys_id: COL1, sp_row: R1, order: '1' }, { sys_id: COL2, sp_row: R2, order: '1' }],
  sp_instance: [{ sys_id: IN1, sp_column: COL1, sp_widget: CARD, order: '1', sys_class_name: 'sp_instance', widget_parameters: JSON.stringify({ title: { value: 'Hi', displayValue: 'Hi' } }), glyph: '', ...g },
    { sys_id: IN2, sp_column: COL1, sp_widget: CARD, order: '2', sys_class_name: 'sp_instance', widget_parameters: '', sys_scope: h(77) }],
  sp_instance_menu: [{ sys_id: MENU, title: 'Acme menu', sp_widget: h(30), ...g }, { sys_id: OTHER_MENU, title: 'Other menu', ...g }],
  sp_rectangle_menu_item: [{ sys_id: I1, sp_rectangle_menu: MENU, label: 'Home', type: 'page', sp_page: HOME, url: '', order: '100', active: 'true', ...g },
    { sys_id: I2, sp_rectangle_menu: OTHER_MENU, label: 'Elsewhere', type: 'url', url: '?id=x', order: '100', active: 'true', ...g }],
});

async function world(t, route) {
  const mock = await createYamlWorkflowMock(t, { tables: tables(), route });
  const run = (...args) => mock.run([...args, ...INTENT]);
  const refuse = async (args, reason) => {
    const before = mock.writes().length;
    const out = await run(...args);
    assert.equal(out.ok, false, args.join(' '));
    assert.match(out.stdout + out.stderr, reason, args.join(' '));
    assert.equal(mock.writes().length, before, `${args.join(' ')} wrote nothing`);
  };
  return { mock, run, refuse, writes: () => mock.writes().map(r => [r.method, r.pathname.split('/').slice(-2).join('/'), r.json()]) };
}

test('spwidgets update, sppages update and set-options preview, write only what differs, read back, and refuse base widgets, unknown options and other scopes', async t => {
  const { mock, run, refuse, writes } = await world(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-sp-write-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = (name, text) => { fs.writeFileSync(path.join(dir, name), text); return path.join(dir, name); };
  const template = file('t.html', '<p>new</p>'), css = file('c.scss', ''), schema = file('s.json', '{"not":"array"}');

  const preview = await run('spwidgets', 'update', 'acme-card', '--template', template, '--css', css, '--provider', 'acmeStore');
  assert.equal(preview.exit, 0, preview.stdout);
  assert.deepEqual([preview.data.dry_run, preview.data.changes.map(c => c.field)], [true, ['template', 'angular provider']], 'an unchanged part is not a change');
  assert.match(preview.data.rerun, /--yes$/);
  assert.equal(mock.writes().length, 0);
  const done = await run('spwidgets', 'update', 'acme-card', '--template', template, '--css', css, '--provider', 'acmeStore', '--yes');
  assert.equal(done.data.verified, true, done.stdout);
  assert.deepEqual(writes(), [['PATCH', `sp_widget/${CARD}`, { template: '<p>new</p>' }], ['POST', 'table/m2m_sp_ng_pro_sp_widget', { sp_widget: CARD, sp_angular_provider: PROVIDER }]]);
  assert.equal((await run('spwidgets', 'update', 'acme-card', '--template', template, '--provider', 'acmeStore', '--yes')).data.unchanged, true, 'a rerun has nothing to write');
  await refuse(['spwidgets', 'update', 'base-card', '--template', template, '--yes'], /base system widget.*jsn spwidgets clone base-card --id/s);
  await refuse(['spwidgets', 'update', 'acme-card', '--option-schema', schema, '--yes'], /must be a JSON array of option objects/);
  await refuse(['spwidgets', 'update', 'acme-card', '--template', path.join(dir, 'gone.html'), '--yes'], /could not be read/);
  await refuse(['spwidgets', 'update', 'acme-card', '--yes'], /Give at least one part/);

  const page = await run('sppages', 'update', 'acme_home', '--title', 'Acme home', '--roles', 'itil', '--public', '--yes');
  assert.equal(page.exit, 0, page.stdout);
  assert.deepEqual(mock.requestsTo('PATCH', `sp_page/${HOME}`).at(-1).json(), { title: 'Acme home', roles: 'itil', public: 'true' });
  await refuse(['sppages', 'update', 'acme_home', '--roles', 'itil,nobody', '--yes'], /No role named nobody/);
  await refuse(['sppages', 'update', 'foreign', '--title', 'Mine', '--yes'], /scope is unknown or differs from verified intended scope/);

  assert.equal((await run('sppages', 'set-options', IN1, '--option', 'title=Hi', '--yes')).data.unchanged, true, 'options compare as JSON, not as text');
  const options = await run('sppages', 'set-options', IN1, '--option', 'max=5', '--option', 'glyph=star', '--unset', 'title', '--yes');
  assert.equal(options.exit, 0, options.stdout);
  const sent = mock.requestsTo('PATCH', `sp_instance/${IN1}`).at(-1).json();
  assert.deepEqual([JSON.parse(sent.widget_parameters), sent.glyph], [{ max: { value: '5', displayValue: '5' } }, 'star'], 'schema options merge into widget_parameters; field_list options are columns');
  await refuse(['sppages', 'set-options', IN1, '--option', 'colour=red', '--yes'], /has no option colour.*Its options: title, max, glyph/s);
  await refuse(['sppages', 'set-options', IN2, '--option', 'max=1', '--yes'], /scope is unknown or differs/);
  await refuse(['sppages', 'set-options', 'not-a-sys-id', '--option', 'max=1'], /<instance-id> must be a sys_id/);
  assert.ok(['update', 'add-widget', 'move-widget', 'remove-widget', 'set-options'].every(verb => isMutationCommand({ _: ['sppages', verb] })) && isMutationCommand({ _: ['spwidgets', 'update'] }) && isMutationCommand({ _: ['portals', 'item-add'] }));
});

test('sppages add-widget, move-widget and remove-widget place, move and delete instances, check the column is on the page, and name what a failed step left', async t => {
  let fail = null;
  const { mock, run, refuse } = await world(t, req => fail && req.method === 'POST' && req.pathname.endsWith(`/${fail}`) ? failure(403, 'ACL says no') : undefined);
  const into = await run('sppages', 'add-widget', 'acme_home', '--widget', 'acme-card', '--column', COL1, '--option', 'title=Hello', '--yes');
  assert.equal(into.exit, 0, into.stdout);
  const placed = mock.table('sp_instance').at(-1);
  assert.deepEqual([placed.sp_column, placed.order, JSON.parse(placed.widget_parameters).title.value], [COL1, '3', 'Hello'], 'after the last instance in the column');
  await refuse(['sppages', 'add-widget', 'acme_home', '--widget', 'acme-card', '--column', COL2, '--yes'], /is not on page acme_home/);
  await refuse(['sppages', 'add-widget', 'acme_home', '--widget', 'acme-card', '--option', 'nope=1'], /has no option nope/);

  const fresh = await run('sppages', 'add-widget', 'acme_home', '--widget', 'acme-card', '--yes');
  assert.equal(fresh.exit, 0, fresh.stdout);
  assert.deepEqual([mock.table('sp_container').at(-1).order, mock.table('sp_column').at(-1).size], ['2', '12'], 'a new full-width container at the bottom');
  fail = 'sp_column';
  const partial = await run('sppages', 'add-widget', 'acme_home', '--widget', 'acme-card', '--yes');
  assert.equal(partial.ok, false);
  assert.match(partial.stdout, /Already created: sp_container \w+, sp_row \w+; deleting the container deletes the rest/);
  fail = null;

  const moved = await run('sppages', 'move-widget', IN1, '--column', COL2, '--yes');
  assert.equal(moved.exit, 0, moved.stdout);
  assert.deepEqual([moved.data.from_page, moved.data.to_page, mock.requestsTo('PATCH', `sp_instance/${IN1}`).at(-1).json()], ['acme_home', 'acme_other', { sp_column: COL2, order: '1' }]);
  const preview = await run('sppages', 'remove-widget', IN1);
  assert.equal(preview.data.dry_run, true);
  assert.equal(mock.requestsTo('DELETE', IN1).length, 0);
  const removed = await run('sppages', 'remove-widget', IN1, '--yes');
  assert.equal(removed.data.deleted, IN1, removed.stdout);
  assert.equal(mock.table('sp_instance').some(i => i.sys_id === IN1), false);
});

test('portals update, theme-set, menu-create, item-add and item-update edit only what was named and refuse unknown targets', async t => {
  const { mock, run, refuse } = await world(t);
  const portal = await run('portals', 'update', 'acme', '--homepage', 'acme_other', '--css-var', '$brand-primary=#0b5394', '--css-var', 'accent=#f00', '--unset-css-var', '$gap', '--yes');
  assert.equal(portal.exit, 0, portal.stdout);
  assert.deepEqual(mock.requestsTo('PATCH', `sp_portal/${PORTAL}`).at(-1).json(), { homepage: OTHER_PAGE, css_variables: '// brand\n$brand-primary: #0b5394;\n$accent: #f00;' });
  await refuse(['portals', 'update', 'acme', '--theme', 'Nope'], /theme not found: Nope/);
  await refuse(['portals', 'update', 'acme', '--css-var', '$x=a;b'], /no ; or line break/);
  await refuse(['portals', 'update', 'acme', '--unset-css-var', '$absent'], /\$absent is not set here/);

  const theme = await run('portals', 'theme-set', 'Acme theme', '--css-var', '$navbar-bg=#fff');
  assert.deepEqual([theme.data.dry_run, theme.data.changes], [true, [{ field: '$navbar-bg', from: '#000', to: '#fff' }]]);

  await refuse(['portals', 'menu-create', '--title', 'Acme menu', '--yes'], /already titled Acme menu/);
  const menu = await run('portals', 'menu-create', '--title', 'New menu', '--yes');
  assert.deepEqual(mock.table('sp_instance_menu').at(-1), { title: 'New menu', sp_widget: h(30), sys_id: menu.data.menu.sys_id }, 'drawn by the base Header Menu');

  const item = await run('portals', 'item-add', 'Acme menu', '--label', 'Other', '--page', 'acme_other', '--parent', I1, '--yes');
  assert.equal(item.exit, 0, item.stdout);
  assert.deepEqual(mock.table('sp_rectangle_menu_item').at(-1), { sp_rectangle_menu: MENU, active: 'true', label: 'Other', type: 'page', sp_page: OTHER_PAGE, url: '', sp_rectangle_menu_item: I1, order: '200', sys_id: item.data.item });
  await refuse(['portals', 'item-add', 'Acme menu', '--label', 'X', '--url', '?id=x', '--parent', I2], /is not an item of this menu/);
  await refuse(['portals', 'item-add', 'Acme menu', '--label', 'X'], /Give --page <page> or --url/);
  const update = await run('portals', 'item-update', I1, '--url', '?id=acme_other', '--no-active', '--yes');
  assert.deepEqual(mock.requestsTo('PATCH', `sp_rectangle_menu_item/${I1}`).at(-1).json(), { active: 'false', type: 'url', url: '?id=acme_other', sp_page: '' }, update.stdout);

  // A write the platform drops reads back different, exits nonzero and names the record.
  const dropped = await world(t, req => req.method === 'PATCH' ? json({ result: {} }) : undefined);
  const out = await dropped.run('sppages', 'update', 'acme_home', '--title', 'Changed', '--yes');
  assert.equal(out.ok, false);
  assert.match(out.stdout, /Page acme_home was written but reads back different title/);
});
