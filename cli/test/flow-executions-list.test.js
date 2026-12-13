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
import { inspectRecord, formatInspectOutput } from '../src/records/inspect.js';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';

const id = n => n.toString(16).padStart(32, '0');
const field = (value, display = value) => ({ value, display_value: display });
// The Table API's raw date-time is UTC; its display value is in the user's zone.
const utc = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const HOUR = 3600 * 1000;

function contexts(now) {
  const waiting = now - HOUR;
  const queued = now - 10 * 60 * 1000;
  return [
    // A user on US Pacific time sees 8 hours earlier; a user east of UTC sees 11 hours later.
    { sys_id: field(id(1)), name: field('Synthetic Waiting'), state: field('WAITING', 'Waiting'), sys_created_on: field(utc(waiting), utc(waiting - 8 * HOUR)), run_time: field('451') },
    { sys_id: field(id(2)), name: field('Synthetic Queued'), state: field('QUEUED', 'Queued'), sys_created_on: field(utc(queued), utc(queued + 11 * HOUR)), run_time: field('') },
    { sys_id: field(id(3)), name: field('Synthetic Done'), state: field('COMPLETE', 'Complete'), sys_created_on: field('2026-11-29 00:10:21', '2026-11-28 16:10:21'), run_time: field('11198', '11,198') },
  ];
}

async function cliFixture({ rows = contexts, instanceDate } = {}) {
  const calls = [];
  // One clock for the served rows and the expected values, so a second ticking over between them cannot fail the test.
  const now = Date.now();
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    const table = url.pathname.split('/').pop();
    calls.push({ method: req.method, table, query: url.searchParams.get('sysparm_query'), display: url.searchParams.get('sysparm_display_value') });
    res.setHeader('Content-Type', 'application/json');
    // Node stamps its own Date unless told otherwise; a fixture instance can run on another clock or send none.
    if (instanceDate) { res.sendDate = false; const date = instanceDate(); if (date) res.setHeader('Date', date); }
    res.end(JSON.stringify({ result: table === 'sys_flow_context' ? rows(now) : [] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-flow-executions-'));
  fs.mkdirSync(path.join(dir, 'servicenow'));
  fs.writeFileSync(path.join(dir, 'servicenow/config.json'), JSON.stringify({ default_profile: 'fixture', profiles: { fixture: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic', read_only: true } } }));
  const env = loopbackFixtureEnv({ HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, JSN_DATA_HOME: path.join(dir, 'data'), SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1' });
  const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
  const run = args => promisify(execFile)(process.execPath, [...loopbackCredentialArgs, cli, ...args], { env, cwd: dir, timeout: 20000 });
  const close = async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { now, calls, run, close, contextQueries: () => calls.filter(call => call.table === 'sys_flow_context').map(call => call.query) };
}

test('real CLI sends --since and --until as the window logs list reads, and refuses any other value before a request', async () => {
  const f = await cliFixture();
  try {
    for (const [args, query] of [
      [[], 'ORDERBYDESCsys_created_on'],
      [['--since', '2h'], 'sys_created_onRELATIVEGE@hour@ago@2^ORDERBYDESCsys_created_on'],
      [['--until', '30m'], 'sys_created_onRELATIVELE@minute@ago@30^ORDERBYDESCsys_created_on'],
      [['--since', '7d', '--until', '1d'], 'sys_created_onRELATIVEGE@dayofweek@ago@7^sys_created_onRELATIVELE@dayofweek@ago@1^ORDERBYDESCsys_created_on'],
      [['--since', '2026-12-01T15:45:13', '--until', '2026-12-02', '--query', 'state=WAITING'], 'sys_created_on>=2026-12-01 15:45:13^sys_created_on<=2026-12-02 23:59:59^state=WAITING^ORDERBYDESCsys_created_on'],
    ]) {
      const before = f.contextQueries().length;
      const envelope = JSON.parse((await f.run(['flows', 'executions', ...args, '--json'])).stdout);
      assert.equal(envelope.data.query, query, JSON.stringify(args));
      assert.deepEqual(f.contextQueries().slice(before), [query], JSON.stringify(args));
    }
    const before = f.calls.length;
    for (const [option, value] of [['--since', 'yesterday'], ['--since', '24 hours'], ['--until', '2h30m'], ['--until', '0d'], ['--since', '2026-12-06T19:49:46+11:00'], ['--since', ''], ['--until', 'sys_created_on>2026']]) {
      await assert.rejects(f.run(['flows', 'executions', option, value, '--json']), error => {
        assert.equal(error.code, 2, `${option} ${value}`);
        assert.match(error.stderr + error.stdout, new RegExp(`${option} (must be|relative windows must be)`), `${option} ${value}`);
        return true;
      });
    }
    assert.equal(f.calls.length, before, 'a refused window sends no request');
    const help = await f.run(['flows', 'executions', '--help']);
    assert.match(help.stdout, /--since .*relative window \(30m, 2h, 7d\) or UTC date\/time/s);
    assert.match(help.stdout, /--until .*relative window \(30m, 2h, 7d\) or UTC date\/time/s);
  } finally {
    await f.close();
  }
});

test('real CLI lists start times in raw UTC, works out ages from them, and reads run time as milliseconds', async () => {
  const f = await cliFixture();
  try {
    const envelope = JSON.parse((await f.run(['flows', 'executions', '--json'])).stdout);
    const [waiting, queued, done] = envelope.data.executions;
    const [rawWaiting, rawQueued] = contexts(f.now).map(row => row.sys_created_on.value);
    assert.equal(envelope.data.context.timezone, 'UTC');
    assert.equal(waiting.started, rawWaiting);
    assert.equal(queued.started, rawQueued);
    assert.equal(done.started, '2026-11-29 00:10:21');
    // Each age is its true age plus the few seconds the CLI takes to start.
    assert.ok(waiting.waiting_age_seconds >= 3599 && waiting.waiting_age_seconds < 3660, `waiting ${waiting.waiting_age_seconds}`);
    assert.ok(queued.waiting_age_seconds >= 599 && queued.waiting_age_seconds < 660, `queued ${queued.waiting_age_seconds}`);
    assert.equal(waiting.duration_seconds, 0.451);
    assert.equal(queued.duration_seconds, null);
    assert.equal(done.duration_seconds, 11.198);
    const summary = JSON.parse((await f.run(['flows', 'executions', '--summary', '--json'])).stdout);
    assert.deepEqual(summary.data.summary.by_flow['Synthetic Done'].duration_seconds, { count: 1, min: 11.198, max: 11.198, average: 11.198 });
    assert.ok(f.calls.filter(call => call.table === 'sys_flow_context').every(call => call.method === 'GET'));
  } finally {
    await f.close();
  }
});

test('real CLI measures every execution age, failed and finished ones included, against the instance clock and says so', async () => {
  // The instance's clock is weeks away from this machine's, so an age measured locally cannot pass.
  let instanceDate = () => new Date('2026-11-29T03:00:00Z').toUTCString();
  const rows = () => [
    { sys_id: field(id(1)), name: field('Synthetic Failed'), state: field('ERROR', 'Error'), started: field('2026-11-29 01:30:00', '2026-11-28 17:30:00'), ended: field('2026-11-29 01:30:05'), sys_created_on: field('2026-11-29 01:29:58') },
    { sys_id: field(id(2)), name: field('Synthetic Waiting'), state: field('WAITING', 'Waiting'), started: field(''), sys_created_on: field('2026-11-29 02:00:00', '2026-11-28 18:00:00') },
    { sys_id: field(id(3)), name: field('Synthetic Running'), state: field('IN_PROGRESS', 'In Progress'), started: field('2026-11-29 02:59:00'), sys_created_on: field('2026-11-29 02:58:59') },
    { sys_id: field(id(4)), name: field('Synthetic Done'), state: field('COMPLETE', 'Complete'), started: field('2026-11-29 00:00:00'), ended: field('2026-11-29 00:00:11'), sys_created_on: field('2026-11-28 23:59:59') },
  ];
  const f = await cliFixture({ rows, instanceDate: () => instanceDate?.() });
  try {
    const envelope = JSON.parse((await f.run(['flows', 'executions', '--since', '3h', '--json'])).stdout);
    assert.equal(envelope.data.context.as_of, '2026-11-29 03:00:00');
    assert.equal(envelope.data.context.clock, 'instance');
    const ages = envelope.data.executions.map(row => [row.flow, row.age_seconds, row.waiting_age_seconds, row.execution_age_seconds]);
    assert.deepEqual(ages, [
      ['Synthetic Failed', 5400, null, null],
      ['Synthetic Waiting', 3600, 3600, null],
      ['Synthetic Running', 60, null, 60],
      ['Synthetic Done', 10800, null, null],
    ]);
    assert.match((await f.run(['flows', 'executions', '--styled'])).stdout, /^4 flow execution\(s\); ages measured to 2026-11-29 03:00:00 UTC on the instance clock\n/);
    // An instance that sends no Date header leaves the ages on this machine's clock, and the output says that instead.
    instanceDate = null;
    assert.match((await f.run(['flows', 'executions', '--styled'])).stdout, /^4 flow execution\(s\); ages measured to \d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC on this machine's clock \(the instance sent no time\)\n/);
    assert.deepEqual(f.calls.filter(call => call.table === 'sys_flow_context').map(call => call.method), ['GET', 'GET', 'GET'], 'reading the clock adds no call and writes nothing');
  } finally {
    await f.close();
  }
});

test('records inspect shows flow start times as UTC, ages from the raw value and run time in seconds', async () => {
  const now = Date.now();
  const rows = contexts(now);
  const app = { sdk: { list: async table => table === 'sys_flow_context' ? rows : [] } };
  const data = await inspectRecord(app, 'task_sla', id(9));
  const [waiting, , done] = data.flows;
  assert.equal(waiting.started, rows[0].sys_created_on.value);
  assert.ok(waiting.waiting_age_seconds >= 3599 && waiting.waiting_age_seconds < 3630, `waiting ${waiting.waiting_age_seconds}`);
  const text = formatInspectOutput(data);
  assert.match(text, new RegExp(`Started: ${rows[0].sys_created_on.value} UTC\\n  Duration: 0\\.451s\\n  Waiting age: 36\\d\\ds`));
  assert.match(text, /Started: 2026-11-29 00:10:21 UTC\n {2}Duration: 11\.198s/);
  assert.equal(done.duration_seconds, 11.198);
});
