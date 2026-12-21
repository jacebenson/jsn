import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createYamlWorkflowMock } from './helpers/yaml-workflow-mock.js';

const h = n => n.toString(16).padStart(32, '0');
const [CARD, BASE, PAGE, CONT, ROW, COL, IN1, IN2, IN3, DEP, PRO, NEW] = Array.from({ length: 12 }, (_, i) => h(i + 1));
const INTENT = ['--expect-scope', 'global', '--expect-update-set', 'Fixture Set'];
const SCHEMA = JSON.stringify([{ name: 'title', type: 'string' }, { name: 'max', type: 'integer', default_value: '3' }, { name: 'mode', type: 'choice', choices: [{ value: 'short' }], required: true }]);
const g = { sys_scope: 'global' };
const decoded = req => decodeURIComponent(req.bodyText.replace(/\+/g, ' '));

const tables = () => ({
  sys_db_object: [{ sys_id: h(900), name: 'sys_metadata', super_class: '' }, ...['sp_page', 'sp_portal', 'sp_widget'].map((name, i) => ({ sys_id: h(901 + i), name, super_class: h(900) }))],
  sp_widget: [{ sys_id: CARD, id: 'acme-card', name: 'Acme card', option_schema: SCHEMA, field_list: 'glyph', template: '<p>hi</p>', css: '', client_script: 'c', script: 'data.x = 1;', link: '', servicenow: 'false', ...g },
    { sys_id: BASE, id: 'base-card', name: 'Base card', option_schema: '', servicenow: 'true', ...g }, { sys_id: h(40), id: 'plain', name: 'Plain', option_schema: '', template: 'a', servicenow: 'false', ...g }],
  sp_page: [{ sys_id: PAGE, id: 'acme_home' }], sp_container: [{ sys_id: CONT, sp_page: PAGE }], sp_row: [{ sys_id: ROW, sp_container: CONT, sp_column: '' }], sp_column: [{ sys_id: COL, sp_row: ROW }],
  sp_instance: [{ sys_id: IN1, sp_widget: CARD, sp_column: COL, widget_parameters: JSON.stringify({ title: { value: 'Hi' }, mode: { value: 'short' }, bogus: { value: 1 } }) },
    { sys_id: IN2, sp_widget: CARD, sp_column: COL, widget_parameters: JSON.stringify({ max: { value: 'lots' }, mode: { value: 'long' } }) },
    { sys_id: IN3, sp_widget: CARD, sp_column: COL, widget_parameters: '{"max": 1},"x": 2' }],
  sp_dependency: [{ sys_id: DEP, name: 'acmeDep' }], sp_angular_provider: [{ sys_id: PRO, name: 'acmeStore' }],
  m2m_sp_widget_dependency: [{ sys_id: h(50), sp_widget: BASE, sp_dependency: DEP }], m2m_sp_ng_pro_sp_widget: [{ sys_id: h(51), sp_widget: BASE, sp_angular_provider: PRO }],
  sp_ng_template: [{ sys_id: h(52), sp_widget: BASE, id: 'base-card.html' }], sp_rel_widget_clone: [],
});

async function world(t, script = () => '') {
  const mock = await createYamlWorkflowMock(t, { tables: tables(), route: req => req.pathname === '/sys.scripts.do'
    ? { status: 200, headers: { 'content-type': 'text/html' }, body: req.method === 'GET' ? '<html><input name="sysparm_ck" type="hidden" value="csrf-token"></html>' : `<html><PRE>${script(decoded(req))}</PRE></html>` } : undefined });
  const scripts = () => mock.requestsTo('POST', '/sys.scripts.do');
  const refuse = async (args, reason) => {
    const [writes, posts] = [mock.writes().length, scripts().length];
    const out = await mock.run([...args, ...INTENT]);
    assert.equal(out.ok, false, args.join(' '));
    assert.match(out.stdout + out.stderr, reason, args.join(' '));
    assert.deepEqual([mock.writes().length, scripts().length], [writes, posts], `${args.join(' ')} wrote and ran nothing`);
  };
  return { mock, scripts, refuse, run: (...args) => mock.run([...args, ...INTENT]) };
}

test('spwidgets pull writes each part to its file, refuses to overwrite without --force, and update --dir pushes back only what changed', async t => {
  const { mock, refuse, run } = await world(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-sp-pull-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const into = path.join(dir, 'card');
  const pulled = await mock.run(['spwidgets', 'pull', 'acme-card', '--dir', into]);
  assert.equal(pulled.exit, 0, pulled.stdout);
  assert.deepEqual(fs.readdirSync(into).sort(), ['client_script.js', 'css.scss', 'link.js', 'option_schema.json', 'server_script.js', 'template.html']);
  assert.deepEqual([fs.readFileSync(path.join(into, 'server_script.js'), 'utf-8'), fs.readFileSync(path.join(into, 'option_schema.json'), 'utf-8')], ['data.x = 1;', SCHEMA]);
  fs.writeFileSync(path.join(into, 'template.html'), 'mine');
  const again = await mock.run(['spwidgets', 'pull', 'acme-card', '--dir', into]);
  assert.equal(again.ok, false);
  assert.match(again.stdout, /6 of the files are already in .*Nothing was written[^]*--force/);
  assert.equal(fs.readFileSync(path.join(into, 'template.html'), 'utf-8'), 'mine', 'nothing overwritten without --force');

  fs.writeFileSync(path.join(into, 'server_script.js'), 'data.x = 2;');
  const pushed = await run('spwidgets', 'update', 'acme-card', '--dir', into, '--yes');
  assert.equal(pushed.data.verified, true, pushed.stdout);
  assert.deepEqual(mock.requestsTo('PATCH', `sp_widget/${CARD}`).at(-1).json(), { template: 'mine', script: 'data.x = 2;' }, 'unchanged parts are not sent');
  await refuse(['spwidgets', 'update', 'acme-card', '--dir', into, '--server-script', path.join(into, 'link.js'), '--yes'], /--server-script and --dir both give the script part/);
  await refuse(['spwidgets', 'update', 'acme-card', '--dir', dir, '--yes'], /holds none of the widget's part files/);
  assert.equal((await mock.run(['spwidgets', 'pull', 'acme-card', '--dir', into, '--force'])).exit, 0);
  assert.equal(fs.readFileSync(path.join(into, 'template.html'), 'utf-8'), 'mine', 'the instance now holds what was pushed');
  // A widget with no option schema pulls an empty option_schema.json, which pushes back as no change.
  const plain = path.join(dir, 'plain');
  await mock.run(['spwidgets', 'pull', 'plain', '--dir', plain]);
  fs.writeFileSync(path.join(plain, 'template.html'), 'b');
  const round = await run('spwidgets', 'update', 'plain', '--dir', plain, '--yes');
  assert.equal(round.exit, 0, round.stdout);
  assert.deepEqual(mock.requestsTo('PATCH', `sp_widget/${h(40)}`).at(-1).json(), { template: 'b' });
});

test('spwidgets schema-set edits options by name and options-audit finds unknown names, wrong types, unset required options and unreadable options', async t => {
  const { mock, refuse, run } = await world(t);
  const preview = await run('spwidgets', 'schema-set', 'acme-card', '--option', '{"name":"max","type":"integer","label":"Maximum"}', '--option', '{"name":"on","type":"boolean"}', '--remove', 'title');
  assert.deepEqual([preview.data.dry_run, preview.data.changes.map(c => c.field)], [true, ['option title', 'option max', 'option on']], preview.stdout);
  assert.equal(mock.writes().length, 0);
  await run('spwidgets', 'schema-set', 'acme-card', '--option', '{"name":"max","type":"integer","label":"Maximum"}', '--option', '{"name":"on","type":"boolean"}', '--remove', 'title', '--yes');
  assert.deepEqual(JSON.parse(mock.requestsTo('PATCH', `sp_widget/${CARD}`).at(-1).json().option_schema).map(o => [o.name, o.label]),
    [['max', 'Maximum'], ['mode', undefined], ['on', undefined]], 'replaced in place, added at the end, removed');
  await refuse(['spwidgets', 'schema-set', 'acme-card', '--remove', 'nope', '--yes'], /no option nope to remove/);
  await refuse(['spwidgets', 'schema-set', 'acme-card', '--option', '{"name":"c","type":"choice"}', '--yes'], /needs choices/);
  await refuse(['spwidgets', 'schema-set', 'acme-card', '--option', '{"name":"c","type":"colour"}', '--yes'], /needs a type, one of/);
  await refuse(['spwidgets', 'schema-set', 'base-card', '--option', '{"name":"c","type":"string"}', '--yes'], /base system widget/);

  mock.table('sp_widget')[0].option_schema = SCHEMA;
  const audit = await mock.run(['spwidgets', 'options-audit', '--widget', 'acme-card']);
  assert.equal(audit.exit, 0, audit.stdout);
  const found = Object.fromEntries(Object.entries(audit.data.checks).map(([check, c]) => [check, c.sample.map(p => [p.instance, p.option ?? p.detail, p.page])]));
  assert.deepEqual(found, {
    unknown_option: [[IN1, 'bogus', 'acme_home']],
    wrong_type: [[IN2, 'max', 'acme_home'], [IN2, 'mode', 'acme_home']],
    missing_required: [],
    unreadable: [[IN3, 'widget_parameters is not a JSON object', 'acme_home']],
  });
  mock.table('sp_instance').push({ sys_id: h(60), sp_widget: CARD, sp_column: COL, widget_parameters: '' }, { sys_id: h(61), sp_widget: h(99), sp_column: COL, widget_parameters: '' });
  const all = (await mock.run(['spwidgets', 'options-audit'])).data.checks;
  assert.deepEqual(all.missing_required.sample.map(p => [p.instance, p.option]), [[h(60), 'mode']]);
  assert.deepEqual(all.unreadable.sample.map(p => [p.instance, p.detail]), [[IN3, 'widget_parameters is not a JSON object'], [h(61), 'its widget is missing or unreadable']], 'a missing widget is not counted clean');
});

test('spwidgets run sends the options with schema defaults and the input, and clone follows the platform action and reads back what it made', async t => {
  const replies = { run: () => '', clone: () => '' };
  const { mock, scripts, refuse, run } = await world(t, text => text.includes('JSN_SPW_CLONE') ? replies.clone(text) : replies.run(text));
  replies.run = () => `*** Script: working<BR/>*** Script: JSN_SPW_RUN:${JSON.stringify({ widget: CARD, data: { x: 1 }, error: null })}`;
  const ran = await run('spwidgets', 'run', 'acme-card', '--option', 'title=Hi', '--input', '{"ping":1}');
  assert.equal(ran.exit, 0, ran.stdout);
  assert.deepEqual([ran.data.data, ran.data.options, ran.data.log], [{ x: 1 }, { max: '3', title: 'Hi' }, ['working']]);
  assert.match(decoded(scripts().at(-1)), new RegExp(`"widget":"${CARD}","options":\\{"max":"3","title":"Hi"\\},"input":\\{"ping":1\\}[^]*evaluateScript\\(w, 'script'`));
  await refuse(['spwidgets', 'run', 'acme-card', '--option', 'colour=red'], /has no option colour.*Nothing was run/s);
  const reads = mock.requests.length;
  await refuse(['spwidgets', 'run', 'acme-card', '--input', '[1]'], /--input must be a JSON object/);
  assert.equal(mock.requests.filter(r => r.pathname.includes('/table/sp_widget')).length, mock.requests.slice(0, reads).filter(r => r.pathname.includes('/table/sp_widget')).length, 'bad input is refused before the widget is read');
  replies.run = () => `*** Script: JSN_SPW_RUN:${JSON.stringify({ widget: CARD, data: {}, error: 'ReferenceError: nope' })}`;
  const threw = await run('spwidgets', 'run', 'acme-card');
  assert.deepEqual([threw.exit, threw.data.errors], [1, ['ReferenceError: nope']]);
  replies.run = () => 'Script completed';
  assert.match((await run('spwidgets', 'run', 'acme-card')).stdout, /returned no result/);
  replies.run = () => `*** Script: JSN_SPW_RUN:${JSON.stringify({ widget: BASE, data: {}, error: null })}`;
  assert.match((await run('spwidgets', 'run', 'acme-card')).stdout, /returned no result/, 'a result for another widget is not this one');

  const posted = scripts().length;
  const preview = await run('spwidgets', 'clone', 'base-card', '--id', 'acme-copy');
  assert.equal(preview.exit, 0, preview.stdout);
  assert.deepEqual([preview.data.changes.map(c => c.to), preview.data.templates_not_copied, scripts().length],
    [['Copy of Base card (acme-copy)', 'acmeDep', 'acmeStore', 'records the source as the base widget it was cloned from'], ['base-card.html'], posted], 'a preview runs no script');
  let relationParent = BASE;
  replies.clone = text => {
    const spec = JSON.parse(text.match(/var spec = (\{[^\n]*\});/)[1]);
    mock.add('sp_widget', { sys_id: NEW, id: spec.id, name: spec.name, sys_scope: spec.scope, servicenow: 'false' });
    mock.add('m2m_sp_widget_dependency', { sys_id: h(70), sp_widget: NEW, sp_dependency: DEP });
    mock.add('m2m_sp_ng_pro_sp_widget', { sys_id: h(71), sp_widget: NEW, sp_angular_provider: PRO });
    if (relationParent) mock.add('sp_rel_widget_clone', { sys_id: h(72), parent: relationParent, child: NEW });
    return `*** Script: JSN_SPW_CLONE:${JSON.stringify({ widget: NEW, dependencies: 1, providers: 1 })}`;
  };
  const cloned = await run('spwidgets', 'clone', 'base-card', '--id', 'acme-copy', '--yes');
  assert.deepEqual([cloned.exit, cloned.data.clone.sys_id, cloned.data.verified], [0, NEW, true], cloned.stdout);
  assert.match(decoded(scripts().at(-1)), /"source":"0+2","scope":"global","name":"Copy of Base card","id":"acme-copy"[^]*w\.servicenow = false;[^]*m2m_sp_widget_dependency[^]*m2m_sp_ng_pro_sp_widget[^]*new global\.SPWidgetCloneUtils\(\)\.createCloneRelationship\(oldId, newId\)/);
  await refuse(['spwidgets', 'clone', 'base-card', '--id', 'acme-copy', '--yes'], /already has the id acme-copy/);
  for (const parent of [null, h(99)]) {
    for (const table of ['sp_widget', 'm2m_sp_widget_dependency', 'm2m_sp_ng_pro_sp_widget', 'sp_rel_widget_clone']) {
      const rows = mock.table(table);
      rows.splice(0, rows.length, ...rows.filter(r => ![r.sys_id, r.sp_widget, r.child].includes(NEW)));
    }
    relationParent = parent;
    const lost = await run('spwidgets', 'clone', 'base-card', '--id', 'acme-copy', '--yes');
    assert.equal(lost.ok, false);
    assert.match(lost.stdout, /was cloned to 0+c, but it reads back different clone record/, `clone record parent ${parent}`);
  }
});
