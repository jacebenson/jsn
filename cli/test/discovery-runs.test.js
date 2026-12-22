import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatRun, formatRuns, formatWhy } from '../src/commands/discovery/runs.js';
import { PATTERN_NAME, answer, answerRow, log, requestRow, result, step } from './helpers/discovery-fixtures.js';
import { createYamlWorkflowMock, failure, json } from './helpers/yaml-workflow-mock.js';

const hex = n => n.toString(16).padStart(32, '0');
const ref = (value, display_value) => ({ value, display_value });
const [RUN, ACTIVE, EMPTY, STOPPED] = [hex(1), hex(2), hex(3), hex(4)], IP = '192.0.2.10';
const PROFILES = { fixture: { instance_url: 'https://fixture.invalid', auth_method: 'basic', username: 'fixture', read_only: true } };
const when = utc => ref(utc, 'the user\'s own zone');
const run = (sys_id, number, state, row = {}) => ({ sys_id, number, state, source: ref('Schedule_Discovery', 'Discovery Schedule'), description: '', discover: 'CIs', dscheduler: '', started: '3', completed: '3', sys_created_on: when('2026-01-02 00:00:00'), ...row });
// The Table API gives both the UTC value and the one in the signed-in user's own zone; only UTC may be shown.
const device = (n, status, source, row = {}) => ({ sys_id: hex(n), status: ref(status, 'DIS'), source, cmdb_ci: '', classified_as: '', last_state: '', current_state: '', issues: '0', sys_created_on: when(`2026-01-02 00:00:${n}`), ...row });
const linux = { classified_as: ref('cmdb_ci_linux_server', 'Linux Server') };
const TABLES = {
  discovery_status: [run(RUN, 'DIS0012345', 'Completed', { dscheduler: ref(hex(9), 'Fixture Schedule'), description: 'Fixture range' }), run(ACTIVE, 'DIS0012346', 'Active', { completed: '1', sys_created_on: '2026-01-01 00:00:00' }), run(EMPTY, 'DIS0012347', 'Completed', { started: '0', completed: '0', sys_created_on: '2025-12-31 00:00:00' }),
    run(STOPPED, 'DIS0012348', 'Canceled', { discover: 'IPs', sys_created_on: '2025-12-30 00:00:00' })],
  // One address with three rows in one run: only the first got a CI, and the last was not classified.
  discovery_device_history: [device(10, RUN, IP, { ...linux, cmdb_ci: ref(hex(20), 'fixture-lnx01'), last_state: 'Updated CI' }), device(11, RUN, IP, linux), device(12, RUN, IP, { last_state: "Active, couldn't classify", issues: '2' }),
    device(13, RUN, '192.0.2.11', linux), device(14, ACTIVE, '192.0.2.12'), device(15, ACTIVE, IP, { sys_created_on: '2026-01-01 00:00:15' }), device(16, STOPPED, '192.0.2.13')],
};
async function world(t, route) {
  const mock = await createYamlWorkflowMock(t, { profiles: PROFILES, tables: TABLES, route });
  return { mock, runs: (...args) => mock.run(['discovery', 'runs', ...args]) };
}

const correlator = { agent_correlator: RUN };
const failed = step('Call API', 'FAILURE', [['Pattern exit because the API returned 401', 'ERROR']]);
const patternRun = (n, output, row = {}) => [requestRow({ sys_id: hex(n), ...correlator, sys_created_on: when(`2026-01-02 00:01:${n}`), ...row }),
  answerRow(answer(output), { sys_id: hex(n + 1), ...correlator, response_to: ref(hex(n), hex(n)), sys_created_on: when(`2026-01-02 00:01:${n + 1}`), ...row })];
// A port scan as the MID Server answers it: a line for an open or refusing port, and none at all for one that sent nothing back.
const scanned = (port, service, state) => `<scanner name="X" port="${port}" portprobe="${service}" protocol="tcp" result="${state}" service="${service}"><banner_text>x</banner_text></scanner>`;
const wantedPort = (port, service, conditional = false) => `<portprobe><name>${service}</name><conditional>${conditional}</conditional><service><name>${service}</name><port>${port}</port><type>TCP</type></service></portprobe>`;
const escaped = xml => xml.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const portScan = [{ sys_id: hex(80), ...correlator, queue: 'output', topic: 'Shazzam', source: '192.0.2.1-192.0.2.99', state: 'processed', sys_created_on: when('2026-01-02 00:00:01'),
  payload: `<?xml version="1.0" encoding="UTF-8"?><parameters><parameter name="port_probe_spec" value="${escaped(`<portprobes>${wantedPort(80, 'http')}${wantedPort(22, 'ssh')}${wantedPort(443, 'https')}${wantedPort(53, 'dns', true)}</portprobes>`)}"/><textnode_parameter name="range">{}</textnode_parameter></parameters>` },
{ sys_id: hex(81), ...correlator, queue: 'input', topic: 'Shazzam', source: '192.0.2.1-192.0.2.99', state: 'processed', response_to: ref(hex(80), 'Shazzam'), sys_created_on: when('2026-01-02 00:00:02'),
  payload: `<results total="2"><result active="true" ip_address="192.0.2.11">${scanned(22, 'ssh', 'open')}</result><result active="true" ip_address="${IP}">${scanned(443, 'https', 'refused')}${scanned(80, 'http', 'open')}</result></results>` }];
const entry = (n, level, message, row = {}) => ({ sys_id: hex(n), status: ref(RUN, 'DIS'), device_history: '', 'device_history.source': '', level: ref(String(level), 'x'), message, short_message: '', sensor: '', sys_created_on: when(`2026-01-02 00:02:${String(n).padStart(4, '0')}`), ...row });
const about = n => ({ device_history: ref(hex(n), IP), 'device_history.source': IP });
const evidence = {
  ecc_queue: [...patternRun(30, result(log([step('Connect')]))), ...patternRun(40, result(log([failed], 'FAILURE'), { items: [] })),
    { sys_id: hex(50), ...correlator, queue: 'input', topic: 'SSHCommand', name: 'uname', source: IP, state: 'error', error_string: 'Timed out', sys_created_on: when('2026-01-02 00:01:50') }],
  discovery_log: [entry(60, 0, 'Pattern started', { ...about(10), sensor: ref(hex(31), 'x') }), entry(61, 0, 'Pattern started', { ...about(11), sensor: ref(hex(41), 'x') }), entry(62, 1, 'No classifier matched', about(12)),
    entry(63, 2, 'Fixture range error')],
};
// The shared mock ignores ORDERBY and sysparm_fields and has no ^OR or >, which these reads rest on.
const text = value => String(value?.value ?? value ?? '');
function select(rows, url) {
  const parts = url.searchParams.get('sysparm_query').split(/\^(?!OR(?!DERBY))/), order = parts.filter(part => part.startsWith('ORDERBY')).map(part => part.match(/^ORDERBY(DESC)?(.+)$/));
  const holds = (row, term) => { const [, field, op, value] = term.match(/^([a-z_.]+)(ISEMPTY|ISNOTEMPTY|LIKE|IN|=|>)(.*)$/), got = text(row[field]);
    return op === 'ISEMPTY' ? !got : op === 'ISNOTEMPTY' ? !!got : op === 'LIKE' ? got.includes(value) : op === 'IN' ? value.split(',').includes(got) : op === '>' ? Number(got) > Number(value) : got === value; };
  return rows.filter(row => parts.filter(part => !part.startsWith('ORDERBY')).every(part => part.split('^OR').some(term => holds(row, term))))
    .sort((a, b) => order.reduce((sum, [, desc, field]) => sum || (desc ? -1 : 1) * text(a[field]).localeCompare(text(b[field]), 'en', { numeric: true }), 0)).slice(0, Number(url.searchParams.get('sysparm_limit')))
    .map(row => Object.fromEntries(url.searchParams.get('sysparm_fields').split(',').filter(field => field in row).map(field => [field, row[field]])));
}

test('discovery runs list, show and why read every device row of a run, and never pass a refused, stray or unread reply off as an answer', async t => {
  let mode, tables = TABLES;
  const { mock, runs } = await world(t, req => {
    if (mode === 'stray' && req.pathname.endsWith('/discovery_device_history')) return json({ result: [device(14, ACTIVE, '192.0.2.12')] });
    if (mode === 'other' && req.pathname.endsWith('/discovery_status')) return json({ result: [TABLES.discovery_status[1]] });
    if (mode === 'absent' && req.pathname.endsWith('/discovery_status')) return failure(400, 'Invalid table discovery_status');
    if (mode === 'denied' && /\/(ecc_queue|discovery_log)$/.test(req.pathname)) return failure(403, 'User Not Authorized');
    if (mode === 'slow' && req.pathname.endsWith('/ecc_queue')) return failure(500, 'Transaction cancelled');
    if (req.pathname === '/api/now/attachment') return json({ result: [] });
    const rows = mode !== 'usage' && req.method === 'GET' && tables[req.pathname.split('/api/now/table/')[1]];
    return rows ? json({ result: select(rows, req.urlObject) }) : undefined;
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

  // why: by address every row of the newest run that scanned it, by run every address that got no CI.
  mode = undefined;
  tables = { ...TABLES, ...evidence };
  const why = await runs('why', IP);
  assert.equal(why.exit, 0, why.stdout + why.stderr);
  assert.equal(formatWhy(why.data).split('\nPattern did')[0], `run DIS0012345 (Completed): 3 history rows for ${IP}
row 1: classified cmdb_ci_linux_server; CI fixture-lnx01 (Updated CI)
row 2: classified cmdb_ci_linux_server; no CI (pattern_not_success: "Call API": Pattern exit because the API returned 401)
row 3: not classified; no CI (log_warning: "No classifier matched")
summary: CI fixture-lnx01 from row 1; 2 rows ended without a CI
Port scan: no ECC Queue row left names this address.
Not classified: row 3 got no class. Another row of this address has a CI.
  row 3, ${IP}, Active, couldn't classify
No CI: row 2 got a class but no CI. Another row of this address has a CI.
  row 2, ${IP}, cmdb_ci_linux_server
Issues recorded: 2 on row 3.
  row 3, ${IP}, Active, couldn't classify, 2 issue(s)`);
  assert.deepEqual([why.data.findings.map(f => [f.code, f.evidence.length]), why.data.patterns.map(p => [p.row, p.pattern, p.status, p.failed_steps.map(s => s.name)]), why.data.ecc.length],
    [[['not_classified', 1], ['no_ci', 1], ['issues_recorded', 1], ['pattern_not_success', 1], ['log_warning', 1], ['ecc_error', 1]], [[2, PATTERN_NAME, 'FAILURE', ['Call API']], [1, PATTERN_NAME, 'SUCCESS', []]], 5]);
  assert.match(formatWhy(why.data), /\nECC Queue:\n[^]*\n {2}2026-01-02 00:01:50 UTC input SSHCommand uname, error: Timed out \[0+32\]$/);
  assert.doesNotMatch(why.stdout, /H4sI/);
  // The port scan's answer leaves out a port that sent nothing back, so only its request shows that SSH was tried. The scan is of a range, so no row of it carries the address as its source.
  assert.equal(why.data.ports, false);
  tables = { ...tables, ecc_queue: [...evidence.ecc_queue, ...portScan] };
  const ports = await runs('why', IP);
  assert.deepEqual(ports.data.ports, { answer: hex(81), open: ['80 http'], no_answer: ['22 ssh'], refused: ['443 https'] }, ports.stdout);
  assert.match(formatWhy(ports.data), /\nPort scan: open 80 http; no answer from 22 ssh; refused 443 https\nNot classified: /);
  tables = { ...tables, ecc_queue: portScan.slice(1) };
  assert.match(formatWhy((await runs('why', IP)).data), /\nPort scan: open 80 http; no answer from unknown, the request was not read; refused 443 https\n/);
  assert.equal('ports' in (await runs('why', RUN)).data, false);
  // Of two warnings about one row the first is what went wrong, and the second only says what was skipped for it.
  tables = { ...TABLES, ecc_queue: [], discovery_log: [entry(64, 1, 'No valid credentials', about(12)), entry(65, 1, 'Probe skipped, a previous attempt failed', about(12))] };
  assert.deepEqual((await runs('why', IP)).data.devices[2].cause, { code: 'log_warning', text: '"No valid credentials"' });
  tables = { ...TABLES, ...evidence };
  // A pattern run no log row ties to one history row is still a finding, but explains no row.
  tables = { ...tables, discovery_log: [] };
  assert.deepEqual((await runs('why', IP)).data.devices.map(d => d.cause?.code), [undefined, undefined, undefined]);

  // 60 log errors with a limit of 50: 50 are shown, and the reply says there are more.
  tables = { ...tables, discovery_log: [entry(99, 1, 'A warning'), ...Array.from({ length: 60 }, (_, n) => entry(100 + n, 2, `Fixture error ${n}`))] };
  const whole = await runs('why', 'DIS0012345', '--limit', '50');
  assert.deepEqual([whole.exit, whole.data.summary, whole.data.findings.map(f => [f.code, f.evidence.length]), whole.data.truncated],
    [0, '1 address without a CI on any row', [['no_ci', 1], ['issues_recorded', 1], ['log_error', 50], ['ecc_error', 1]], ['log']], whole.stdout);
  assert.match(formatWhy(whole.data), /\nNo CI: 1 address got a class but no CI\.\n {2}192\.0\.2\.11, cmdb_ci_linux_server\n[^]*\nLog errors: 50 read, and the log has more, such as "Fixture error 59"\n[^]*\nCut at --limit: log\.\nPattern runs were not checked\. [^\n]*jsn discovery runs why <ip>$/);

  for (const [args, summary, codes] of [[['DIS0012346'], '2 addresses without a CI on any row so far', ['still_running', 'not_classified']], [['DIS0012347'], 'no devices', ['no_devices', 'no_ecc_rows']],
    [['DIS0012348'], '1 address without a CI on any row', ['canceled', 'ip_scan_only', 'not_classified', 'no_ecc_rows']], [['192.0.2.12'], 'no CI from any of 1 row so far', ['still_running', 'not_classified']]]) {
    const seen = await runs('why', ...args);
    assert.deepEqual([seen.exit, seen.data.summary, seen.data.findings.map(f => f.code)], [0, summary, codes], seen.stdout);
  }
  // Two devices of a cut list are not all of them, and a list cut short by --limit says so.
  const few = await runs('why', RUN, '--limit', '2');
  assert.deepEqual([few.data.summary, few.data.findings[0].explanation, few.data.truncated], ['at least 0 addresses without a CI on any row', 'Issues recorded: at least 2 on at least 1 address.', ['devices', 'log']], few.stdout);
  // A cleaned-up queue is not a clean run, and an answer that never came is not a success.
  tables = { ...TABLES, ecc_queue: [], discovery_log: [] };
  for (const target of [IP, RUN]) assert.match((await runs('why', target)).data.findings.at(-1).explanation, /^No ECC Queue rows .* is unknown\. The queue keeps rows for 7 days by default\.$/);
  tables = { ...TABLES, ecc_queue: patternRun(30, result(log([step('Connect')]))).slice(0, 1), discovery_log: [] };
  assert.deepEqual((await runs('why', IP)).data.findings.at(-1), { code: 'pattern_not_answered', explanation: 'Not answered: 1 pattern request the MID Server sent nothing back for.',
    evidence: [{ sys_id: hex(30), created: '2026-01-02 00:01:30', queue: 'output', topic: 'HorizontalDiscoveryProbe', name: 'probe', state: 'processed' }] });
  // By run no pattern run is read, so a failed one is never hidden behind "nothing went wrong"; by address it is found.
  tables = { ...TABLES, discovery_device_history: TABLES.discovery_device_history.slice(0, 1), ecc_queue: patternRun(40, result(log([failed], 'FAILURE'))), discovery_log: [] };
  const quiet = await runs('why', RUN);
  assert.deepEqual([quiet.exit, quiet.data.findings, formatWhy(quiet.data).split('\n').slice(-2)], [0, [], ['Nothing went wrong in the records that were read.', 'Pattern runs were not checked. They are read for one address, in its newest run: jsn discovery runs why <ip>']], quiet.stdout);
  assert.deepEqual((await runs('why', IP)).data.findings.map(f => f.code), ['pattern_not_success']);
  tables = { ...tables, ecc_queue: patternRun(30, result(log([step('Connect')]))) };
  assert.match(formatWhy((await runs('why', IP)).data), /\nsummary: CI fixture-lnx01 from row 1\nPort scan: [^\n]*\nNothing recorded went wrong\.\nECC Queue:\n/);
  // SUCCEED is a run that worked, whatever its steps skipped. One that ended early is told by the step that gives the reason, not by its parent.
  tables = { ...tables, ecc_queue: patternRun(30, result(log([step('Skipped', 'NOP')]), { status: 'SUCCEED' })) };
  assert.deepEqual((await runs('why', IP)).data.findings, []);
  tables = { ...tables, ecc_queue: patternRun(30, result(log([step('Cluster', 'GRACEFUL_TERMINATION', [], [step('Find process', 'GRACEFUL_TERMINATION', [['Pattern exit because no process runs', 'DEBUG']])])]), { status: 'GRACEFUL_TERMINATION' })) };
  assert.equal((await runs('why', IP)).data.findings[0].evidence[0].reason, '"Find process": Pattern exit because no process runs');
  // An address no row names, in a run whose rows are still there, was not cleaned up.
  tables = { ...TABLES, ...evidence };
  const unnamed = await runs('why', '192.0.2.11');
  assert.deepEqual([unnamed.exit, unnamed.data.findings.map(f => f.code)], [0, ['no_ci', 'address_not_in_ecc']], unnamed.stdout);
  // Twelve pattern runs, all read but the two oldest: a longer list of failed steps than is shown is a whole answer, and so is one split over two rows.
  const busy = log(Array.from({ length: 25 }, (_, n) => step(`Step ${n}`, 'FAILURE')), 'FAILURE');
  const [asked, part] = patternRun(70, { status: 'FAILURE', results: { items: [] } });
  tables = { ...TABLES, ecc_queue: [asked, part, { ...part, sys_id: hex(72), payload: answer(result(busy)) }, ...Array.from({ length: 10 }, (_, n) => patternRun(20 + 2 * n, result(log([step('Connect')])))).flat()], discovery_log: [] };
  const many = await runs('why', IP, '--limit', '100');
  assert.deepEqual([many.exit, many.data.warnings, many.data.truncated, many.data.not_read.length, many.data.patterns.map(p => p.parts).slice(0, 3)], [0, undefined, undefined, 1, [2, 2, undefined]], many.stdout);
  assert.match(many.data.findings.at(-1).explanation, /^Pattern did not succeed: 1 run in the newest 10 answers, and there are more, the newest "Step 0": /);
  assert.deepEqual(many.data.findings.at(-1).evidence.map(e => e.answer), [hex(72)]);
  assert.ok(formatWhy(many.data).endsWith(`\nOnly the newest 10 pattern answers were decoded. All: jsn records list --table ecc_queue --query "agent_correlator=${RUN}^source=${IP}^topic=HorizontalDiscoveryProbe^queue=input"`));
  // Nothing is concluded from a section that could not be read, and the rest is still an answer.
  tables = { ...TABLES, ...evidence };
  for (const want of ['slow', 'denied']) {
    mode = want;
    const part = await runs('why', IP);
    assert.deepEqual([part.exit, part.data.devices.length, part.data.patterns, part.data.ports, part.data.ecc, part.data.warnings.some(w => /^ecc_queue was not read: /.test(w)), part.data.warnings.some(w => /^discovery_log was not read: /.test(w))], [1, 3, null, null, null, true, want === 'denied'], part.stdout);
    const clean = await runs('why', '192.0.2.11');
    assert.doesNotMatch(formatWhy({ ...clean.data, findings: [] }), /Nothing recorded went wrong/);
  }
  mode = undefined;
  tables = { ...TABLES, ecc_queue: patternRun(30, 'not json'), discovery_log: [] };
  const unread = await runs('why', IP);
  assert.deepEqual([unread.exit, unread.data.patterns.map(p => p.status), unread.data.findings.some(f => f.code === 'pattern_not_success')], [1, [null], false], unread.stdout);
  tables = { ...TABLES, ecc_queue: [patternRun(30, '')[0], { ...patternRun(30, '')[1], payload: '<see_attachment/>' }], discovery_log: [] };
  assert.match((await runs('why', IP)).data.warnings.join(), /attachment .* sensors delete an attached answer once they have processed it\.$/);
  for (const [want, args, code, pattern] of [[undefined, ['192.0.2.99'], 'not_found', /192\.0\.2\.99/], [undefined, ['DIS0099999'], 'not_found', /DIS0099999/], ['stray', [IP], 'api_error', /got 192\.0\.2\.12/], [undefined, [IP, '--limit', '0'], 'usage_error', /1 to 100/]]) {
    mode = want;
    const refused = await runs('why', ...args);
    assert.deepEqual([refused.exit, refused.envelope.code, pattern.test(refused.envelope.error)], [code === 'usage_error' ? 2 : 1, code, true], refused.stdout);
  }
  assert.deepEqual(mock.writes(), []);
});
