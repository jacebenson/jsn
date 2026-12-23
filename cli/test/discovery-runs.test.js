import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatRun, formatRuns } from '../src/commands/discovery/runs.js';
import { createYamlWorkflowMock, failure, json } from './helpers/yaml-workflow-mock.js';

const hex = n => n.toString(16).padStart(32, '0');
const ref = (value, display_value) => ({ value, display_value });
const [RUN, ACTIVE, EMPTY] = [hex(1), hex(2), hex(3)], IP = '192.0.2.10';
const PROFILES = { fixture: { instance_url: 'https://fixture.invalid', auth_method: 'basic', username: 'fixture', read_only: true } };
const when = utc => ref(utc, 'the user\'s own zone');
const run = (sys_id, number, state, row = {}) => ({ sys_id, number, state, source: ref('Schedule_Discovery', 'Discovery Schedule'), description: '', discover: 'CIs', dscheduler: '', started: '3', completed: '3', sys_created_on: when('2026-01-02 00:00:00'), ...row });
// The Table API gives both the UTC value and the one in the signed-in user's own zone; only UTC may be shown.
const device = (n, status, source, row = {}) => ({ sys_id: hex(n), status: ref(status, 'DIS'), source, cmdb_ci: '', classified_as: '', last_state: '', current_state: '', issues: '0', sys_created_on: when(`2026-01-02 00:00:${n}`), ...row });
const linux = { classified_as: ref('cmdb_ci_linux_server', 'Linux Server') };
const TABLES = {
  discovery_status: [run(RUN, 'DIS0012345', 'Completed', { dscheduler: ref(hex(9), 'Fixture Schedule'), description: 'Fixture range' }), run(ACTIVE, 'DIS0012346', 'Active', { completed: '1' }), run(EMPTY, 'DIS0012347', 'Completed', { started: '0', completed: '0' })],
  // One address with three rows in one run: only the first got a CI, and the last was not classified.
  discovery_device_history: [device(10, RUN, IP, { ...linux, cmdb_ci: ref(hex(20), 'fixture-lnx01'), last_state: 'Updated CI' }), device(11, RUN, IP, linux), device(12, RUN, IP, { last_state: "Active, couldn't classify", issues: '2' }),
    device(13, RUN, '192.0.2.11', linux), device(14, ACTIVE, '192.0.2.12')],
};
async function world(t, route) {
  const mock = await createYamlWorkflowMock(t, { profiles: PROFILES, tables: TABLES, route });
  return { mock, runs: (...args) => mock.run(['discovery', 'runs', ...args]) };
}

test('discovery runs list and show read runs by number and every device row of one, and never pass a refused or stray reply off as a run', async t => {
  let mode;
  const { mock, runs } = await world(t, req => {
    if (mode === 'stray' && req.pathname.endsWith('/discovery_device_history')) return json({ result: [device(14, ACTIVE, '192.0.2.12')] });
    if (mode === 'other' && req.pathname.endsWith('/discovery_status')) return json({ result: [TABLES.discovery_status[1]] });
    if (mode === 'absent' && req.pathname.endsWith('/discovery_status')) return failure(400, 'Invalid table discovery_status');
    return undefined;
  });
  const page = await runs('list', '--limit', '2');
  assert.equal(page.exit, 0, page.stdout + page.stderr);
  assert.deepEqual([page.data.records.map(r => [r.number, r.state]), page.data.pagination], [[['DIS0012345', 'Completed'], ['DIS0012346', 'Active']], { limit: 2, offset: 0, has_more: true, next_offset: 2 }]);
  assert.match(mock.requestsTo('GET', '/table/discovery_status')[0].query, /ORDERBYDESCsys_created_on/);
  assert.match(formatRuns(page.data), /^DIS0012345 \[0+1\] Completed, Discovery Schedule, 2026-01-02 00:00:00 UTC, 3 of 3 probes done, schedule Fixture Schedule\n.*1 of 3 probes done\n\(more: --offset 2\)$/);
  assert.deepEqual((await runs('list', '--state', 'Active')).data.records.map(r => r.number), ['DIS0012346']);

  const shown = await runs('show', 'DIS0012345');
  assert.equal(shown.exit, 0, shown.stdout + shown.stderr);
  assert.deepEqual([shown.data.schedule, shown.data.probes_started, shown.data.devices.map(d => [d.ip, d.classified_as, d.ci?.name ?? null, d.issues])], [{ sys_id: hex(9), name: 'Fixture Schedule' }, 3,
    [[IP, 'cmdb_ci_linux_server', 'fixture-lnx01', 0], [IP, 'cmdb_ci_linux_server', null, 0], [IP, null, null, 2], ['192.0.2.11', 'cmdb_ci_linux_server', null, 0]]]);
  assert.deepEqual([shown.data.created, shown.data.devices[0].created], ['2026-01-02 00:00:00', '2026-01-02 00:00:10']);
  assert.match(formatRun(shown.data), /, 2026-01-02 00:00:00 UTC, 3 of 3 probes done/);
  assert.match(formatRun(shown.data), /Fixture range\nDevices:\n +192\.0\.2\.10 cmdb_ci_linux_server, CI fixture-lnx01 \(Updated CI\)\n.* no CI\n +192\.0\.2\.10 not classified, no CI \(Active, couldn't classify\), 2 issue\(s\)\n/);
  const some = await runs('show', RUN, '--limit', '3', '--verbose');
  assert.deepEqual([some.data.truncated, some.envelope.breadcrumbs.map(b => b.cmd)], [['devices'], [`jsn records list --table discovery_device_history --query "status=${RUN}" --limit 1000`]]);

  for (const [want, args, code, pattern] of [
    ['none', ['show', 'DIS0099999'], 'not_found', /DIS0099999/],
    ['other', ['show', 'DIS0012345'], 'api_error', /asked for run DIS0012345, got DIS0012346/],
    ['stray', ['show', 'DIS0012345'], 'api_error', /not one that was asked for/],
    ['absent', ['list'], 'not_found', /no discovery_status table/],
    ['usage', ['list', '--limit', '101'], 'usage_error', /1 to 100/],
    ['usage', ['show', 'DIS0012345^ORnumberISNOTEMPTY'], 'usage_error', /without \^/],
  ]) {
    mode = want;
    const before = mock.requestsTo('GET', '/table/discovery_').length;
    const refused = await runs(...args);
    assert.deepEqual([refused.exit, refused.envelope.code, pattern.test(refused.envelope.error)], [code === 'usage_error' ? 2 : 1, code, true], refused.stdout + refused.stderr);
    if (code === 'usage_error') assert.equal(mock.requestsTo('GET', '/table/discovery_').length, before);
  }
  assert.deepEqual(mock.writes(), []);
});
