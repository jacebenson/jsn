import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createYamlWorkflowMock, failure, json } from './helpers/yaml-workflow-mock.js';
import { formatStatus } from '../src/pa-migration.js';

const id = c => c.repeat(32 / c.length);
const DASH = 'par_coreui_migration_bridge_dashboard', COMP = 'par_coreui_migration_bridge_component';
// What the Stats API answers, by table and exact query; anything not listed counts 0.
const COUNTS = {
  [DASH]: { '': 3, 'is_last=true^par_dashboardISNOTEMPTY^compatibility_modeISEMPTY': 2, 'is_last=true^par_dashboardISNOTEMPTY^compatibility_modeISNOTEMPTY': 1, 'compatibility_modeLIKEwidget^is_last=true': 1 },
  [COMP]: { '': 4 }, par_coreui_migration_deactivated_acl: { '': 1 },
  pa_dashboards: { '': 5, 'RLQUERYpar_coreui_migration_bridge_dashboard.pa_dashboard,=0^ENDRLQUERY': 3, 'RLQUERYpar_coreui_migration_bridge_dashboard.pa_dashboard,>=1^ENDRLQUERY': 2 },
  pa_widgets: { '': 204, 'RLQUERYpar_coreui_migration_bridge_component.widget,=0^ENDRLQUERY': 201, 'RLQUERYpar_coreui_migration_bridge_component.widget,>=1^ENDRLQUERY': 3 },
};
const GROUPS = [{ stats: { count: '3' }, groupby_fields: [{ field: 'type', value: 'widget' }] }, { stats: { count: '1' }, groupby_fields: [{ field: 'type', value: 'report' }] }];
const row = (n, more) => Object.fromEntries(Object.entries({ sys_id: id(n), migration_type: 'single', active: 'next', is_last: 'true', sys_created_on: '2026-12-0' + n + ' 00:00:00', ...more }).map(([k, v]) => [k, { value: v, display_value: v }]));
const TABLES = {
  sys_properties: [{ sys_id: id('0'), name: 'glide.war', value: 'fixture.zip', type: 'string' }, { sys_id: id('a'), name: 'com.glide.par.unified_analytics.enabled', value: 'true', type: 'boolean' }, { sys_id: id('b'), name: 'com.glide.par.bulk_migration.invoked', value: 'false', type: 'boolean' }],
  [DASH]: [row('1', { pa_dashboard: id('c'), par_dashboard: id('d'), compatibility_mode: 'widget' }), row('2', { pa_dashboard: id('e'), par_dashboard: id('f'), compatibility_mode: '' }), row('3', { pa_dashboard: id('c'), par_dashboard: id('d'), compatibility_mode: '' })],
  [COMP]: [row('4', { type: 'widget', widget: id('5'), component: id('6') })],
  par_coreui_migration_deactivated_acl: [row('7', { acl: id('8') })],
};

async function world(t) {
  const s = { fail: {}, counts: {}, groups: GROUPS, props: [] };
  const mock = await createYamlWorkflowMock(t, {
    profiles: { fixture: { instance_url: 'https://fixture.invalid', auth_method: 'basic', username: 'fixture', read_only: true } },
    route: req => {
      const [, , , kind, table] = req.pathname.split('/');
      if (s.fail[table]) return s.fail[table];
      if (kind === 'stats') {
        if (req.searchParams.get('sysparm_group_by')) return json({ result: s.groups });
        const count = s.counts[table] ?? COUNTS[table]?.[req.searchParams.get('sysparm_query') || ''] ?? 0;
        return json({ result: { stats: { count: String(count) } } });
      }
      if (kind !== 'table' || !TABLES[table]) return undefined;
      const rows = table === 'sys_properties' ? [...TABLES[table], ...s.props] : TABLES[table];
      return json({ result: rows.slice(0, Number(req.searchParams.get('sysparm_limit'))) });
    },
  });
  const stats = () => mock.requests.filter(req => req.pathname.startsWith('/api/now/stats/'));
  return { s, api: () => mock.requests.filter(req => req.pathname.startsWith('/api/now/')), stats, run: (...args) => mock.run(['pamigration', 'status', ...args]) };
}

test('pamigration status reads the properties, counts what is migrated as MigrationStats does, lists bridge rows to --limit and counts what no bridge row names', async t => {
  const { stats, run } = await world(t);
  const out = await run('--limit', '2');
  assert.equal(out.exit, 0, out.stdout + out.stderr);
  const d = out.data;
  assert.deepEqual(d.properties.filter(p => p.present).map(p => [p.name, p.value]), [['com.glide.par.unified_analytics.enabled', 'true'], ['com.glide.par.bulk_migration.invoked', 'false']]);
  assert.deepEqual(d.properties.find(p => p.name === 'com.snc.par.coreui.dashboard_create.enabled'), { name: 'com.snc.par.coreui.dashboard_create.enabled', present: false, value: null, type: null });
  assert.deepEqual(d.summary, { fully_migrated: { widget: 3, report: 1, dashboard: 2 }, partially_migrated: { dashboard: 1, widget: 1, report: 0, content_block: 0, other: 0 }, dashboard_total: 3 });
  const grouped = stats().find(req => req.searchParams.get('sysparm_group_by'));
  assert.deepEqual([grouped.pathname, grouped.searchParams.get('sysparm_group_by'), grouped.searchParams.get('sysparm_query')], [`/api/now/stats/${COMP}`, 'type', 'is_last=true^componentISNOTEMPTY^component!=unknown']);
  assert.deepEqual([d.bridges.dashboards.total, d.bridges.dashboards.rows.length, d.bridges.dashboards.more], [3, 2, true]);
  assert.deepEqual(d.bridges.dashboards.rows[0], { sys_id: id('1'), pa_dashboard: { sys_id: id('c'), name: id('c') }, par_dashboard: { sys_id: id('d'), name: id('d') }, compatibility_mode: 'widget', migration_type: 'single', active: 'next', is_last: true, created_on: '2026-12-01 00:00:00' });
  assert.deepEqual([d.bridges.dashboard_elements.total, d.bridges.dashboard_elements.rows], [0, []]);
  assert.deepEqual([d.deactivated_acls.total, d.deactivated_acls.rows[0].acl.sys_id], [1, id('8')]);
  assert.deepEqual(d.not_migrated, { dashboards: { table: 'pa_dashboards', total: 5, without_bridge_row: 3 }, widgets: { table: 'pa_widgets', total: 204, without_bridge_row: 201 } });
  const text = formatStatus(d);
  assert.match(text, /com\.snc\.par\.coreui\.dashboard_create\.enabled: absent \(reads as false\)/);
  assert.match(text, /Fully migrated: widget 3, report 1, dashboard 2\n {2}Partially migrated: dashboard 1, widget 1, report 0, content block 0, other 0/);
  assert.match(text, /dashboards \(par_coreui_migration_bridge_dashboard\): 3\n {4}2026-12-01 00:00:00 c{32} \[c{32}\] to d{32} \[d{32}\]; compatibility mode widget, latest; active experience next\n.*\n {4}1 more; raise --limit/);
  assert.match(text, /widgets: 201 of 204 pa_widgets row\(s\) have no bridge row/);
});

test('pamigration status refuses a bad --limit before any request and never reports a malformed or denied read as success', async t => {
  const { s, api, run } = await world(t);
  const saved = TABLES.sys_properties;
  t.after(() => { TABLES.sys_properties = saved; });
  for (const limit of ['0', '201', '1.5']) assert.equal((await run('--limit', limit)).exit, 2, limit);
  assert.equal(api().length, 0);
  const failed = async (pattern) => {
    const out = await run();
    assert.deepEqual([out.exit !== 0, out.ok], [true, false]);
    if (pattern) assert.match(out.stdout + out.stderr, pattern);
  };
  s.props = [{ sys_id: id('9'), name: 'glide.other', value: 'x', type: 'string' }];
  await failed(/not asked for/);
  s.props = [];
  // Properties the profile cannot read are not reported absent.
  TABLES.sys_properties = [];
  await failed(/cannot read the migration properties/);
  TABLES.sys_properties = saved;
  // An RLQUERY the instance drops answers the total for both counts.
  s.counts.pa_dashboards = 5;
  await failed(/do not add up/);
  delete s.counts.pa_dashboards;
  s.groups = { stats: { count: '1' } };
  await failed(/grouped by type/);
  s.groups = GROUPS;
  s.counts.pa_widgets = 'lots';
  await failed(/pa_widgets count was not a number/);
  delete s.counts.pa_widgets;
  s.fail[DASH] = failure(403, 'Insufficient rights');
  await failed();
});
