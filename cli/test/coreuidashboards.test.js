import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createYamlWorkflowMock, failure, json } from './helpers/yaml-workflow-mock.js';
import { formatDashboards } from '../src/coreui-dashboards.js';

const id = c => c.repeat(32 / c.length);
const [D1, D2, DX, T1, T2, T3, TX, P1, P2, PX, C1, CX, G1, E1, EX, R1] = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'a', 'b', 'c', 'd', 'e', 'f', '0'].map(id);
const NAMES = { [D1]: 'Incidents', [D2]: 'Changes', [T1]: 'Overview', [T2]: 'Backlog', [T3]: 'Stray', [P1]: 'PA Overview', [P2]: 'PA Backlog', [C1]: 'Overview canvas', [G1]: 'Service desk', [E1]: 'Incidents (PAR)', [R1]: 'itil', Changes: 'Changements' };
const TABLES = {
  pa_dashboards: [{ sys_id: D1, name: 'Incidents', active: 'true', group: G1, owner: '', ready_to_migrate: '', certified: 'false', experience_dashboard: E1, base_dashboard: '', no_bulk_migration: 'false', sys_updated_on: '2026-12-01 00:00:00' },
    { sys_id: D2, name: 'Changes', active: 'false', group: '', owner: '', ready_to_migrate: '', certified: 'false', experience_dashboard: EX, base_dashboard: '', no_bulk_migration: 'false', sys_updated_on: '' }],
  pa_tabs: [{ sys_id: T1, name: 'Overview', page: P1, canvas_page: C1 }, { sys_id: T2, name: 'Backlog', page: P2, canvas_page: CX }, { sys_id: T3, name: 'Stray', page: PX, canvas_page: '' }],
  pa_m2m_dashboard_tabs: [{ sys_id: id('11'), dashboard: D1, tab: T1, order: '1', home: 'true', homepage: '' }, { sys_id: id('12'), dashboard: D1, tab: TX, order: '2', home: 'false', homepage: '' },
    { sys_id: id('13'), dashboard: DX, tab: T2, order: '1', home: 'false', homepage: PX }, { sys_id: id('19'), dashboard: D1, tab: '', order: '3', home: 'false', homepage: P2 }],
  pa_dashboards_permissions: [{ sys_id: id('14'), dashboard: D1, type: '1', identity: 'itil', user: '', group: '', role: R1, read: 'true', write: 'false', delete: 'false' },
    { sys_id: id('15'), dashboard: DX, type: '1', identity: 'admin', user: '', group: '', role: '', read: 'true', write: 'true', delete: 'false' }],
  pa_m2m_dashboard_sources: [{ sys_id: id('16'), dashboard: DX, breakdown_source: '', publisher: '', order: '100' }],
  par_coreui_migration_bridge_dashboard: [{ sys_id: id('17'), pa_dashboard: D1, par_dashboard: E1, compatibility_mode: 'widget', migration_type: 'single', active: 'next', is_last: 'true', sys_created_on: '2026-12-02 00:00:00' }],
  sys_portal_page: [{ sys_id: P1 }, { sys_id: P2 }], sys_grid_canvas: [{ sys_id: C1 }], par_dashboard: [{ sys_id: E1 }],
};
const all = row => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, { value: v, display_value: NAMES[v] ?? v }]));
// Enough of the encoded query language for these reads: = and IN, ORDERBY ignored.
const matches = (row, query) => query.split('^').filter(t => t && !t.startsWith('ORDERBY')).every(token => {
  let m = /^(\w+)IN(.*)$/.exec(token);
  if (m) return m[2].split(',').includes(row[m[1]]);
  if ((m = /^(\w+)LIKE(.*)$/.exec(token))) return String(row[m[1]]).toLowerCase().includes(m[2].toLowerCase());
  if ((m = /^group\.name=(.*)$/.exec(token))) return NAMES[row.group] === m[1];
  m = /^(\w+)=(.*)$/.exec(token);
  if (!m) throw new Error(`unsupported token ${token}`);
  return String(row[m[1]]).toLowerCase() === m[2].toLowerCase();
});

async function world(t) {
  const s = { fail: {}, stray: {}, empty: new Set(), hidden: new Set() };
  const mock = await createYamlWorkflowMock(t, {
    profiles: { fixture: { instance_url: 'https://fixture.invalid', auth_method: 'basic', username: 'fixture', read_only: true } },
    route: req => {
      const table = req.pathname.split('/').pop();
      if (!req.pathname.startsWith('/api/now/table/') || !TABLES[table]) return undefined;
      if (s.fail[table]) return s.fail[table];
      const rows = s.empty.has(table) ? [] : [...TABLES[table].filter(row => matches(row, req.query)), ...(s.stray[table] || [])];
      const offset = Number(req.searchParams.get('sysparm_offset') || 0), limit = Number(req.searchParams.get('sysparm_limit'));
      return json({ result: rows.slice(offset, offset + limit).filter(row => !s.hidden?.has(row.sys_id)).map(all) });
    },
  });
  const api = () => mock.requests.filter(req => req.pathname.startsWith('/api/now/table/'));
  return { s, api, run: (...args) => mock.run(['coreuidashboards', ...args]) };
}

test('coreuidashboards list, show and tabs read dashboards, their tabs, permissions, sources and migration by raw sys_id, and report an empty table as empty', async t => {
  const { s, api, run } = await world(t);
  const listed = await run('list', '--group', 'Service desk');
  assert.equal(listed.exit, 0, listed.stdout + listed.stderr);
  assert.deepEqual(listed.data.records.map(d => [d.name, d.active, d.experience_dashboard.sys_id]), [['Incidents', true, E1]]);
  assert.deepEqual(api().at(-1).query, 'group.name=Service desk^ORDERBYname^ORDERBYsys_id');

  const shown = await run('show', 'incidents');
  assert.equal(shown.exit, 0, shown.stdout + shown.stderr);
  assert.deepEqual(shown.data.tabs.map(tab => [tab.sys_id, tab.missing, tab.page?.sys_id ?? null, tab.home]), [[T1, false, P1, true], [TX, true, null, false], [null, false, null, false]]);
  assert.equal(shown.data.tabs[2].homepage.sys_id, P2);
  assert.deepEqual(shown.data.permissions.map(p => [p.identity, p.role.sys_id, p.read, p.write]), [['itil', R1, true, false]]);
  assert.deepEqual([shown.data.breakdown_sources, shown.data.experience_dashboard.missing, shown.data.migrations[0].compatibility_mode], [[], false, 'widget']);
  const text = formatDashboards(shown.data, 'show');
  assert.match(text, /1 Overview \[4{32}\], page PA Overview \[8{32}\], canvas Overview canvas \[b{32}\], home\n {4}2 missing tab 7{32}\n {4}3 no tab, homepage PA Backlog \[9{32}\]/);
  assert.match(text, /2026-12-02 00:00:00 single to Incidents \(PAR\) \[e{32}\], latest; compatibility mode widget; active experience next/);
  // The name is matched on its stored value; a translated display value is only a label.
  const changes = await run('show', 'Changes');
  assert.equal(changes.exit, 0, changes.stdout + changes.stderr);
  assert.equal(changes.data.experience_dashboard.missing, true);

  const tabs = await run('tabs');
  assert.equal(tabs.exit, 0, tabs.stdout + tabs.stderr);
  assert.deepEqual(tabs.data.records.map(tab => [tab.name, tab.dashboards.map(d => [d.sys_id, d.missing])]), [['Overview', [[D1, false]]], ['Backlog', [[DX, true]]], ['Stray', []]]);
  assert.equal(tabs.data.held, 1);
  assert.match(formatDashboards(tabs.data, 'tabs'), /Backlog \[5{32}\]: page PA Backlog \[9{32}\], canvas .*; on missing dashboard 3{32}/);

  s.empty.add('pa_dashboards');
  const none = await run('list');
  assert.deepEqual([none.exit, none.data.count], [0, 0]);
  assert.match(formatDashboards(none.data, 'list'), /No Core UI dashboards on this instance\./);
});

test('coreuidashboards audit names link rows to missing dashboards, tabs and pages, missing canvases and migrated dashboards, and tabs no dashboard holds', async t => {
  const { s, run } = await world(t);
  const audit = await run('audit');
  assert.equal(audit.exit, 0, audit.stdout + audit.stderr);
  assert.deepEqual(audit.data.checked, { dashboards: 2, tabs: 3, tab_links: 4, breakdown_sources: 1, permissions: 2, complete: true, tabs_checked_for_dashboard: true });
  assert.deepEqual(audit.data.findings.map(f => [f.kind, f.row.sys_id]).sort(), [
    ['missing_experience_dashboard', D2], ['permission_missing_dashboard', id('15')], ['source_missing_dashboard', id('16')], ['tab_link_missing_dashboard', id('13')],
    ['tab_link_missing_homepage', id('13')], ['tab_link_missing_tab', id('12')], ['tab_missing_canvas', T2], ['tab_missing_page', T3], ['unheld_tab', T2], ['unheld_tab', T3]].sort());
  assert.match(formatDashboards(audit.data, 'audit'), /Tab no dashboard on the instance holds: 2\n {2}Backlog \[5{32}\]: 1 link row\(s\), every one naming a dashboard not on the instance\n {2}Stray \[6{32}\]: no link row/);
  // A cut read says so, and a tab is not called unheld when its links were not all read.
  const cut = await run('audit', '--limit', '2');
  assert.deepEqual([cut.data.checked.complete, cut.data.findings.some(f => f.kind === 'unheld_tab')], [false, false]);
  // A page thinned by row ACLs is not the end of the table: the read goes on, so rows past it still count.
  s.hidden.add(id('11'));
  s.stray.pa_m2m_dashboard_tabs = [{ sys_id: id('1a'), dashboard: D1, tab: T3, order: '4', home: 'false', homepage: '' }, { sys_id: id('1b'), dashboard: D1, tab: T2, order: '5', home: 'false', homepage: '' }];
  const thinned = await run('audit', '--limit', '4');
  assert.deepEqual([thinned.data.checked.tab_links, thinned.data.checked.complete, thinned.data.findings.some(f => f.kind === 'unheld_tab')], [4, false, false]);
});

test('coreuidashboards refuses bad input before any request and never reports a malformed or denied read as success', async t => {
  const { s, api, run } = await world(t);
  for (const args of [['list', '--limit', '0'], ['list', '--name', 'a^b'], ['list', '--group', 'a\nb'], ['show', 'a^b'], ['tabs', '--offset', '-1'], ['audit', '--limit', '10001']]) {
    const refused = await run(...args);
    assert.equal(refused.exit, 2, args.join(' '));
  }
  assert.equal(api().length, 0);
  s.stray.pa_dashboards_permissions = [{ ...TABLES.pa_dashboards_permissions[0], sys_id: id('18'), dashboard: D2 }];
  const stray = await run('show', D1);
  assert.notEqual(stray.exit, 0);
  assert.match(stray.stdout + stray.stderr, /belongs to another dashboard/);
  s.fail.pa_tabs = failure(403, 'Insufficient rights');
  const denied = await run('audit');
  assert.deepEqual([denied.exit !== 0, denied.ok], [true, false]);
});
