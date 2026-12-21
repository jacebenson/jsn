import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createYamlWorkflowMock, failure, json } from './helpers/yaml-workflow-mock.js';
import { formatWidgets } from '../src/pa-widgets.js';

const id = c => c.repeat(32 / c.length);
const [W1, W2, W3, W4, W5, GONE] = ['1', '2', '3', '4', '5', '6'].map(id);
const [I1, IX, B1, BX, P1, P2, T1, D1, DX, C1] = ['a', 'b', 'c', 'd', 'e', 'f', '7', '8', '9', '0'].map(id);
const LABELS = { score: 'Score', process: 'Workbench', list: 'List', latest: 'Latest Score', scorecard: 'Scorecard' };
const widget = (sys_id, name, type, visualization, more = {}) => ({ sys_id, name, type, visualization, indicator: '', breakdown: '', breakdown_level2: '', tag: '', is_compare_chart: 'false', related_dashboards: '0', sys_scope: 'global', ...more });
const NAMES = { [P1]: 'PA Incident', [P2]: 'My home', [I1]: 'Open incidents', [B1]: 'Priority', [D1]: 'Incident dashboard', [C1]: 'Open incidents (PAE)', [W1]: 'Open incidents', [W4]: 'Basic list', [GONE]: '' };
const TABLES = {
  pa_widgets: [widget(W1, 'Open incidents', 'score', 'latest', { indicator: I1, breakdown: B1, related_dashboards: '2' }), widget(W2, 'Process by age', 'process', 'process'),
    widget(W3, 'Broken', 'score', 'latest', { indicator: IX, breakdown: BX, related_dashboards: '1' }), widget(W4, 'Basic list', 'list', 'scorecard'), widget(W5, 'Empty list', 'list', 'scorecard')],
  pa_widget_indicators: [{ sys_id: id('12'), widget: W4, indicator: I1, breakdown: '', order: '10' }, { sys_id: id('13'), widget: W4, indicator: IX, breakdown: BX, order: '20' },
    { sys_id: id('14'), widget: GONE, indicator: I1, breakdown: '', order: '' }],
  pa_widget_elements: [], pa_indicators: [{ sys_id: I1 }], pa_breakdowns: [{ sys_id: B1 }],
  sys_portal_preferences: [{ sys_id: id('15'), name: 'sys_id', value: W1, portal_section: id('16'), 'portal_section.page': P1 }, { sys_id: id('17'), name: 'sys_id', value: W1, portal_section: id('18'), 'portal_section.page': P2 },
    { sys_id: id('19'), name: 'sys_id', value: W3, portal_section: id('1a'), 'portal_section.page': '' }],
  sys_portal_page: [{ sys_id: P1, title: 'PA Incident', view: '', user: '' }, { sys_id: P2, title: 'My home', view: 'ess', user: id('1b') }],
  pa_tabs: [{ sys_id: T1, name: 'Overview', page: P1, canvas_page: '' }],
  pa_m2m_dashboard_tabs: [{ sys_id: id('1c'), dashboard: D1, tab: T1, order: '1' }, { sys_id: id('1d'), dashboard: DX, tab: T1, order: '2' }],
  pa_dashboards: [{ sys_id: D1, name: 'Incident dashboard', active: 'true' }],
  par_coreui_migration_bridge_component: [{ sys_id: id('1e'), widget: W1, component: C1, type: 'widget', active: '', is_last: 'true', migration_type: 'list', sys_created_on: '2026-12-01 00:00:00' }],
};
const all = row => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, { value: v, display_value: NAMES[v] ?? LABELS[v] ?? v }]));
// Enough of the encoded query language for these reads: =, IN, LIKE and one dot-walk, ORDERBY ignored.
const matches = (row, query) => query.split('^').filter(t => t && !t.startsWith('ORDERBY')).every(token => {
  let m = /^([\w.]+)IN(.*)$/.exec(token);
  if (m) return m[2].split(',').includes(row[m[1]]);
  if ((m = /^(\w+)LIKE(.*)$/.exec(token))) return String(row[m[1]]).toLowerCase().includes(m[2].toLowerCase());
  if ((m = /^indicator\.name=(.*)$/.exec(token))) return NAMES[row.indicator] === m[1];
  m = /^([\w.]+)=(.*)$/.exec(token);
  if (!m) throw new Error(`unsupported token ${token}`);
  return String(row[m[1]]).toLowerCase() === m[2].toLowerCase();
});

async function world(t) {
  const s = { fail: {}, stray: {} };
  const mock = await createYamlWorkflowMock(t, {
    profiles: { fixture: { instance_url: 'https://fixture.invalid', auth_method: 'basic', username: 'fixture', read_only: true } },
    route: req => {
      const table = req.pathname.split('/').pop();
      if (!req.pathname.startsWith('/api/now/table/') || !TABLES[table]) return undefined;
      if (s.fail[table]) return s.fail[table];
      const rows = [...TABLES[table].filter(row => matches(row, req.query)), ...(s.stray[table] || [])];
      const offset = Number(req.searchParams.get('sysparm_offset') || 0), limit = Number(req.searchParams.get('sysparm_limit'));
      return json({ result: rows.slice(offset, offset + limit).map(all) });
    },
  });
  const api = () => mock.requests.filter(req => req.pathname.startsWith('/api/now/table/'));
  return { s, mock, api, run: (...args) => mock.run(['pawidgets', ...args]) };
}

test('pawidgets list, show and usage read widgets, their indicators, pages, dashboards and migration by raw sys_id', async t => {
  const { api, run } = await world(t);
  const listed = await run('list', '--type', 'score');
  assert.equal(listed.exit, 0, listed.stdout + listed.stderr);
  assert.deepEqual(listed.data.records.map(w => [w.name, w.migratable, w.dashboard_count]), [['Open incidents', true, 2], ['Broken', true, 1]]);
  const read = api().find(req => req.pathname.endsWith('/pa_widgets'));
  assert.deepEqual([read.query, read.searchParams.get('sysparm_limit'), read.searchParams.get('sysparm_display_value')], ['type=score^ORDERBYname^ORDERBYsys_id', '51', 'all']);
  const byIndicator = await run('list', '--indicator', 'Open incidents', '--name', 'open');
  assert.deepEqual([byIndicator.data.count, api().at(-1).query], [1, 'indicator.name=Open incidents^nameLIKEopen^ORDERBYname^ORDERBYsys_id']);
  const process = await run('list', '--type', 'process');
  assert.deepEqual([process.data.records[0].migratable, process.data.records[0].not_migrated_because], [false, 'the platform does not migrate Workbench (process) widgets']);

  const shown = await run('show', 'open INCIDENTS');
  assert.equal(shown.exit, 0, shown.stdout + shown.stderr);
  const [tab, home] = shown.data.placements.pages;
  assert.deepEqual([tab.kind, tab.tabs[0].tab.name, tab.tabs[0].dashboards], ['dashboard_tab', 'Overview', [{ sys_id: D1, name: 'Incident dashboard', missing: false }, { sys_id: DX, name: null, missing: true }]]);
  assert.deepEqual([home.kind, home.view, home.page.title], ['homepage', 'ess', 'My home']);
  assert.deepEqual(shown.data.migrations, [{ sys_id: id('1e'), component: { sys_id: C1, name: 'Open incidents (PAE)' }, type: 'widget', active: null, is_last: true, migration_type: 'list', created_on: '2026-12-01 00:00:00' }]);
  assert.deepEqual(api().filter(req => req.pathname.endsWith('/sys_portal_preferences')).at(-1).query, `valueIN${W1}^name=sys_id^ORDERBYsys_id`);
  const text = formatWidgets(shown.data, 'show');
  assert.match(text, /Open incidents \[1{32}\]: Score, Latest Score; indicator Open incidents \[a{32}\]; breakdown Priority \[c{32}\]/);
  assert.match(text, /PA Incident \[e{32}\], tab Overview on Incident dashboard \[8{32}\], missing dashboard 9{32}\n {4}My home \[f{32}\], homepage \(view ess\)/);
  assert.match(text, /2026-12-01 00:00:00 list to Open incidents \(PAE\) \[0{32}\], latest; active experience not activated/);

  const usage = await run('usage', '--limit', '3');
  assert.deepEqual([usage.data.placed, usage.data.count, usage.data.pagination.has_more], [1, 3, true]);
  const broken = usage.data.records.find(r => r.sys_id === W3);
  assert.deepEqual([broken.pages, broken.orphan_sections, broken.complete], [[], 1, true]);
});

test('pawidgets audit names missing indicators and breakdowns, widgets with nothing to show, unmigratable and unplaced widgets, and orphan indicator rows', async t => {
  const { s, run } = await world(t);
  const audit = await run('audit');
  assert.equal(audit.exit, 0, audit.stdout + audit.stderr);
  assert.deepEqual(audit.data.checked, { widgets: 5, widget_indicators: 3, placements_cut: 0, complete: true });
  assert.deepEqual(audit.data.findings.map(f => [f.kind, f.widget.sys_id]).sort(), [
    ['indicator_row_missing_indicator', W4], ['indicator_row_missing_breakdown', W4], ['indicator_row_missing_widget', GONE], ['missing_breakdown', W3], ['missing_indicator', W3], ['no_source', W5],
    ['not_migratable', W2], ['unplaced', W2], ['unplaced', W3], ['unplaced', W4], ['unplaced', W5]].sort());
  assert.match(formatWidgets(audit.data, 'audit'), /Indicator not on the instance: 1\n {2}Broken \[3{32}\]: indicator b{32}\n/);
  // A cut read says so, and claims nothing about widgets it did not see.
  const cut = await run('audit', '--limit', '2');
  assert.deepEqual([cut.data.checked.complete, cut.data.findings.some(f => f.kind === 'no_source')], [false, false]);
  // So does a placement read cut at its bound: those widgets are not called unplaced.
  s.stray.sys_portal_preferences = Array.from({ length: 1001 }, (_, i) => ({ sys_id: String(i).padStart(32, 'a'), name: 'sys_id', value: W5, portal_section: id('16'), 'portal_section.page': '' }));
  const crowded = await run('audit');
  assert.deepEqual([crowded.data.checked.placements_cut, crowded.data.checked.complete, crowded.data.findings.some(f => f.kind === 'unplaced')], [5, false, false]);
  assert.match(formatWidgets(crowded.data, 'audit'), /5 widget\(s\) have more portal sections than jsn reads/);
});

test('pawidgets refuses bad input before any request and never reports a malformed or denied read as success', async t => {
  const { s, api, run } = await world(t);
  for (const args of [['list', '--type', 'gauge'], ['list', '--limit', '0'], ['list', '--name', 'a^b'], ['list', '--indicator', 'a\nb'], ['list', '--visualization', 'Line'],
    ['show', 'a^b'], ['usage', '--offset', '-1'], ['audit', '--limit', '10001']]) {
    const refused = await run(...args);
    assert.equal(refused.exit, 2, args.join(' '));
  }
  assert.equal(api().length, 0);
  s.stray.par_coreui_migration_bridge_component = [{ ...TABLES.par_coreui_migration_bridge_component[0], sys_id: id('1f'), widget: W2 }];
  const stray = await run('show', W1);
  assert.notEqual(stray.exit, 0);
  assert.match(stray.stdout + stray.stderr, /belongs to another widget/);
  s.fail.pa_widgets = failure(403, 'Insufficient rights');
  const denied = await run('audit');
  assert.notEqual(denied.exit, 0);
  assert.equal(denied.ok, false);
});
