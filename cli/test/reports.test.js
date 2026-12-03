import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listReports, showReport, formatReports, REPORT_FIELDS } from '../src/reports.js';
import { isMutationCommand } from '../src/mutations.js';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';
import '../src/command-families.js';

const id = n => n.toString(16).padStart(32, '0');
const field = (value, display = value) => ({ value, display_value: display });
const BAR = id(1), PRIVATE = id(2), SHARED = id(3), ADMIN = id(20), GROUP = id(30), PAGE = id(40), SECTION = id(41), DASH = id(50), TAB = id(51);
const report = (n, title, extra = {}) => ({ sys_id: field(id(n)), title: field(title), table: field('incident', 'Incident'), type: field('bar', 'Vertical bar'), field: field('assigned_to'),
  aggregate: field('COUNT', 'Count'), sumfield: field('business_duration'), user: field('GLOBAL'), roles: field('itil,admin'), sys_scope: field('global', 'Global'), sys_created_by: field('admin'),
  filter: field('active=true^priority=1', 'Active = true .and. Priority = 1 - Critical'), trend_field: field(''), interval: field('year', 'Year'), field_list: field(''), source_type: field('table'),
  report_source: field(''), is_published: field('false'), sys_updated_on: field('2026-11-04 11:14:24'), ...extra });
const tables = {
  sys_report: [report(1, 'Open P1 by assignee'),
    report(2, 'My private trend', { type: field('line', 'Line'), field: field(''), user: field(ADMIN), roles: field(''), trend_field: field('opened_at'), interval: field('week', 'Week'), aggregate: field('AVG', 'Average'), sumfield: field('reassignment_count'), sys_created_by: field('abel.tuter') }),
    report(3, 'Team list', { type: field('list', 'List'), user: field('group'), roles: field(''), field_list: field('number,short_description'), sys_scope: field(id(60), 'Acme') }),
    report(4, 'P1 count', { type: field('single_score', 'Single Score'), field: field('category'), aggregate: field('COUNT(DISTINCT', 'Count Distinct'), sumfield: field('caller_id'), filter: field('') })],
  sys_report_users_groups: [{ sys_id: field(id(70)), report_id: field(SHARED, 'Team list'), user_id: field(ADMIN, 'System Administrator'), group_id: field('') },
    { sys_id: field(id(71)), report_id: field(SHARED, 'Team list'), user_id: field(''), group_id: field(GROUP, 'Service Desk') },
    { sys_id: field(id(72)), report_id: field(PRIVATE, 'My private trend'), user_id: field(ADMIN, 'System Administrator'), group_id: field('') }],
  sys_user: [{ sys_id: field(ADMIN), user_name: field('admin'), name: field('System Administrator') }],
  sys_portal_preferences: [{ sys_id: field(id(80)), value: field(BAR), portal_section: field(SECTION), 'portal_section.page': field(PAGE, 'Incident overview') },
    { sys_id: field(id(81)), value: field(BAR), portal_section: field(id(42)), 'portal_section.page': field(PAGE, 'Incident overview') }],
  pa_m2m_dashboard_tabs: [{ sys_id: field(id(90)), dashboard: field(DASH, 'Service desk'), tab: field(TAB, 'Incidents'), 'tab.page': field(PAGE, 'Incident overview') }],
};
function fixtureSdk(overrides = {}) {
  const calls = [];
  return { calls, listStrict: async (table, params) => {
    calls.push({ table, params });
    let rows = overrides[table] ?? tables[table] ?? [];
    for (const term of params.get('sysparm_query').split('^').filter(term => !term.startsWith('ORDERBY'))) {
      const inList = term.match(/^([\w.]+)IN(.*)$/);
      if (inList) { rows = rows.filter(row => inList[2].split(',').includes(row[inList[1]]?.value)); continue; }
      const [name, value] = term.split('=');
      rows = rows.filter(row => name === 'sys_scope.scope' ? (row.sys_scope.value === 'global' ? 'global' : 'x_acme') === value : row[name] ? row[name].value === value : true);
    }
    const fields = params.get('sysparm_fields')?.split(',');
    if (fields) rows = rows.map(row => Object.fromEntries(Object.entries(row).filter(([key]) => fields.includes(key))));
    const offset = Number(params.get('sysparm_offset') || 0);
    return rows.slice(offset, offset + Number(params.get('sysparm_limit')));
  } };
}
const query = call => call.params.get('sysparm_query');

test('list reads reports with an explicit field list, filters by table, type, owner and scope, and pages with lookahead', async () => {
  const sdk = fixtureSdk();
  const data = await listReports(sdk, { table: 'incident', type: 'bar', owner: 'admin', scope: 'global', limit: 1 });
  assert.equal(sdk.calls.length, 1);
  assert.equal(sdk.calls[0].table, 'sys_report');
  assert.equal(query(sdk.calls[0]), 'table=incident^type=bar^sys_created_by=admin^sys_scope.scope=global^ORDERBYtitle^ORDERBYsys_id');
  assert.equal(sdk.calls[0].params.get('sysparm_fields'), REPORT_FIELDS.list);
  assert.equal(sdk.calls[0].params.get('sysparm_display_value'), 'all');
  assert.equal(sdk.calls[0].params.get('sysparm_limit'), '2');
  assert.deepEqual(data.records, [{ sys_id: BAR, title: 'Open P1 by assignee', table: 'incident', type: 'bar', type_label: 'Vertical bar', group_by: 'assigned_to',
    aggregate: { function: 'COUNT', label: 'Count', field: null }, visible_to: 'everyone', roles: ['itil', 'admin'], scope: { sys_id: 'global', name: 'Global' }, created_by: 'admin' }]);
  assert.deepEqual(data.pagination, { limit: 1, offset: 0, has_more: false, next_offset: null });
  const all = await listReports(fixtureSdk(), { limit: 2 });
  assert.deepEqual(all.pagination, { limit: 2, offset: 0, has_more: true, next_offset: 2 });
  assert.deepEqual(all.records.map(row => [row.visible_to, row.aggregate]), [['everyone', { function: 'COUNT', label: 'Count', field: null }], ['owner', { function: 'AVG', label: 'Average', field: 'reassignment_count' }]]);
  assert.deepEqual((await listReports(fixtureSdk(), { scope: 'x_acme' })).records.map(row => row.title), ['Team list']);
  const human = formatReports(await listReports(fixtureSdk(), {}), 'list');
  assert.match(human, /Open P1 by assignee \[0+1\]: Vertical bar on incident, count by assigned_to; visible to everyone with a role in itil, admin; scope Global/);
  assert.match(human, /My private trend \[0+2\]: Line on incident, average of reassignment_count; visible to its owner only; scope Global/);
  assert.match(human, /P1 count \[0+4\]: Single Score on incident, count distinct of caller_id; visible to everyone/, 'a score\'s leftover field is no group-by');
  assert.match(human, /Page: 4 report\(s\), offset 0; no further readable rows\./);
  const none = await listReports(fixtureSdk({ sys_report: [] }), { table: 'problem' });
  assert.match(none.visibility, /ACLs can hide rows, so an empty page does not prove there are none/);
  assert.match(formatReports(none, 'list'), /does not prove there are none/);
});

test('show gives the filter, aggregate, sharing and the Core UI pages and dashboard tabs that hold the report', async () => {
  const sdk = fixtureSdk();
  const data = await showReport(sdk, 'Open P1 by assignee');
  assert.deepEqual(sdk.calls.map(call => [call.table, query(call), call.params.get('sysparm_fields'), call.params.get('sysparm_limit')]), [
    ['sys_report', 'title=Open P1 by assignee^ORDERBYsys_id', REPORT_FIELDS.show, '2'],
    ['sys_report_users_groups', `report_id=${BAR}^ORDERBYsys_id`, REPORT_FIELDS.shares, '101'],
    ['sys_portal_preferences', `name=sys_id^value=${BAR}^ORDERBYsys_id`, REPORT_FIELDS.placements, '101'],
    ['pa_m2m_dashboard_tabs', `tab.pageIN${PAGE}^ORDERBYsys_id`, REPORT_FIELDS.tabs, '101']]);
  assert.deepEqual(data.filter, { query: 'active=true^priority=1', text: 'Active = true .and. Priority = 1 - Critical' });
  assert.deepEqual(data.sharing, { visible_to: 'everyone', owner: null, roles: ['itil', 'admin'], users: [], groups: [], more: false });
  assert.deepEqual(data.placements, { pages: [{ page: { sys_id: PAGE, name: 'Incident overview' }, dashboards: [{ dashboard: { sys_id: DASH, name: 'Service desk' }, tab: { sys_id: TAB, name: 'Incidents' } }] }], unresolved: 0, more: false },
    'two sections on one page give one page');
  const lines = formatReports(data, 'show').split('\n');
  for (const line of ['  Filter: Active = true .and. Priority = 1 - Critical (active=true^priority=1)', `    Incident overview [${PAGE}], on dashboard Service desk [${DASH}] tab Incidents`,
    '  Created by admin; updated 2026-11-04 11:14:24 (UTC)']) assert.ok(lines.includes(line), line);

  const shared = await showReport(fixtureSdk(), SHARED);
  assert.deepEqual([shared.sharing.visible_to, shared.sharing.users, shared.sharing.groups, shared.list_fields, shared.placements.pages],
    ['groups_and_users', [{ sys_id: ADMIN, name: 'System Administrator' }], [{ sys_id: GROUP, name: 'Service Desk' }], ['number', 'short_description'], []]);
  const sharedLines = formatReports(shared, 'show').split('\n');
  for (const line of [`  Groups: Service Desk [${GROUP}]`, `  Users: System Administrator [${ADMIN}]`, '  List fields: number, short_description', '  Core UI pages: (none readable; ACLs can hide homepage sections)']) assert.ok(sharedLines.includes(line), line);
  const hidden = await showReport(fixtureSdk({ sys_portal_preferences: [{ ...tables.sys_portal_preferences[0], 'portal_section.page': field('') }] }), BAR);
  assert.deepEqual([hidden.placements.pages, hidden.placements.unresolved], [[], 1], 'a section whose page cannot be read is counted, not dropped');
  assert.ok(formatReports(hidden, 'show').split('\n').includes('  1 placement row(s) have no readable page'));

  const ownerSdk = fixtureSdk();
  const mine = await showReport(ownerSdk, 'My private trend');
  assert.deepEqual(ownerSdk.calls.map(call => [call.table, query(call)])[2], ['sys_user', `sys_id=${ADMIN}^ORDERBYsys_id`]);
  assert.deepEqual([mine.sharing.owner, mine.trend], [{ sys_id: ADMIN, user_name: 'admin', name: 'System Administrator' }, { field: 'opened_at', interval: 'week' }]);
  const mineLines = formatReports(mine, 'show').split('\n');
  for (const line of [`  Visible only to: System Administrator (admin) [${ADMIN}]`, '  Trend: opened_at per week', '  1 user or group share row(s) are kept but do not apply while it is visible to its owner only']) assert.ok(mineLines.includes(line), line);
  const byName = fixtureSdk({ sys_report: [report(2, 'Old', { user: field('maint') })], sys_user: [] });
  const unreadable = await showReport(byName, id(2));
  assert.equal(query(byName.calls[2]), 'user_name=maint^ORDERBYsys_id');
  assert.deepEqual(unreadable.sharing.owner, { value: 'maint', readable: false });
  assert.ok(formatReports(unreadable, 'show').split('\n').includes('  Visible only to: maint (no readable user)'));

  const oldReport = fixtureSdk({ sys_report: [report(2, 'Old', { user: field('maint') })] });
  const wrongUser = { listStrict: async (table, params) => table === 'sys_user' ? [{ sys_id: field(ADMIN), user_name: field('MAINT'), name: field('Other') }] : oldReport.listStrict(table, params) };
  const other = await showReport(wrongUser, id(2));
  assert.deepEqual(other.sharing.owner, { value: 'maint', readable: false }, 'a user the lookup did not ask for is never named as the owner');
  const score = await showReport(fixtureSdk(), id(4));
  assert.deepEqual([score.group_by, score.filter, score.aggregate.field], [null, null, 'caller_id']);
  assert.ok(formatReports(score, 'show').split('\n').includes('  Filter: (none: every row)'));
});

test('invalid input is refused before any request', async () => {
  const sdk = fixtureSdk();
  for (const options of [{ table: 'inc^ident' }, { table: 'Incident' }, { table: '' }, { type: 'bar^ORtype=pie' }, { type: 'Bar' }, { owner: '' }, { owner: 'a^b' }, { owner: 'a\nb' },
    { scope: 'global^ORsys_id=x' }, { scope: '' }, { limit: 0 }, { limit: 201 }, { limit: 1.5 }, { offset: -1 }]) {
    await assert.rejects(listReports(sdk, options), { code: 'usage_error' }, JSON.stringify(options));
  }
  for (const bad of ['', '  ', 'P1^ORactive=true', 'P1\nx', undefined]) await assert.rejects(showReport(sdk, bad), { code: 'usage_error' }, JSON.stringify(bad));
  assert.equal(sdk.calls.length, 0);
});

test('missing, ambiguous, denied, malformed and mismatched answers are never reported as reports', async () => {
  await assert.rejects(showReport(fixtureSdk(), 'No such report'), { code: 'not_found' });
  await assert.rejects(showReport(fixtureSdk({ sys_report: [report(1, 'Twin'), report(2, 'Twin')] }), 'Twin'), /More than one report is titled Twin/);
  await assert.rejects(showReport({ listStrict: async () => [report(2, 'Other')] }, BAR), /sys_report returned a different record/);
  const wrongShare = { listStrict: async (table, params) => table === 'sys_report_users_groups' ? [tables.sys_report_users_groups[2]] : fixtureSdk().listStrict(table, params) };
  await assert.rejects(showReport(wrongShare, BAR), /belongs to another report/);
  const wrongValue = { listStrict: async (table, params) => table === 'sys_portal_preferences' ? [{ ...tables.sys_portal_preferences[0], value: field(PRIVATE) }] : fixtureSdk().listStrict(table, params) };
  await assert.rejects(showReport(wrongValue, BAR), /names another report/);
  const wrongTab = { listStrict: async (table, params) => table === 'pa_m2m_dashboard_tabs' ? [{ ...tables.pa_m2m_dashboard_tabs[0], 'tab.page': field(id(99)) }] : fixtureSdk().listStrict(table, params) };
  await assert.rejects(showReport(wrongTab, BAR), /dashboard tab holds another page/);
  const denied = Object.assign(new Error('Forbidden'), { code: 'forbidden', status: 403 });
  for (const call of [sdk => listReports(sdk), sdk => showReport(sdk, 'Open P1 by assignee')]) {
    await assert.rejects(call({ listStrict: async () => { throw denied; } }), denied);
    for (const rows of [null, {}, [null], [[]], [{ title: field('no sys_id') }], [{ sys_id: field('not-a-sys-id') }]]) {
      await assert.rejects(call({ listStrict: async () => rows }), { code: 'malformed_response' }, JSON.stringify(rows));
    }
  }
  for (const table of ['sys_report_users_groups', 'sys_portal_preferences', 'pa_m2m_dashboard_tabs']) {
    const sdk = { listStrict: async (name, params) => { if (name === table) throw denied; return fixtureSdk().listStrict(name, params); } };
    await assert.rejects(showReport(sdk, BAR), denied, `a denied ${table} read fails the command`);
  }
  for (const verb of ['list', 'show']) assert.equal(isMutationCommand({ _: ['reports', verb] }), false, verb);
});

test('real CLI runs on a read-only profile with JSON, --get, human output and strict validation', async () => {
  const calls = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    calls.push({ method: req.method, pathname: url.pathname });
    res.setHeader('Content-Type', 'application/json');
    if (!url.pathname.startsWith('/api/now/table/')) return res.end(JSON.stringify({ result: [] }));
    Promise.resolve(fixtureSdk().listStrict(url.pathname.split('/').pop(), url.searchParams)).then(rows => res.end(JSON.stringify({ result: rows })));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-reports-'));
  fs.mkdirSync(path.join(dir, 'servicenow'));
  fs.writeFileSync(path.join(dir, 'servicenow/config.json'), JSON.stringify({ default_profile: 'fixture', profiles: { fixture: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic', read_only: true } } }));
  const env = loopbackFixtureEnv({ HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, JSN_DATA_HOME: path.join(dir, 'data'), SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1' });
  const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
  const execute = promisify(execFile);
  const run = args => execute(process.execPath, [...loopbackCredentialArgs, cli, ...args], { env, cwd: dir, timeout: 20000 });
  try {
    const listed = JSON.parse((await run(['reports', 'list', '--table', 'incident', '--type', 'bar', '--json'])).stdout);
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.data.records.map(row => row.title), ['Open P1 by assignee']);
    assert.equal(JSON.parse((await run(['reports', 'show', SHARED, '--get', 'data.sharing.groups.0.name'])).stdout), 'Service Desk');
    const shown = await run(['reports', 'show', 'Open P1 by assignee', '--format', 'styled']);
    assert.match(shown.stdout, /Report \(read-only\)[\s\S]*Incident overview \[0+28\], on dashboard Service desk/);
    const before = calls.length;
    for (const args of [['show', 'bad^name'], ['show'], ['list', '--table', 'BAD'], ['list', '--type', 'bar^x'], ['list', '--limit', '0'], ['list', '--typo'], ['run'],
      ['create', '--title', 'x', '--table', 'incident', '--type', 'bar', '--group-by', 'priority'], ['create', '--title', 'x', '--table', 'incident', '--type', 'bar', '--group-by', 'priority', '--yes']]) {
      await assert.rejects(run(['reports', ...args, '--json']), undefined, JSON.stringify(args));
    }
    assert.equal(calls.length, before);
    const help = await run(['reports', '--help']);
    for (const name of ['list', 'show']) assert.ok(help.stdout.includes(name));
    assert.ok(calls.filter(call => call.pathname.startsWith('/api/now/table/')).every(call => call.method === 'GET'));
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
