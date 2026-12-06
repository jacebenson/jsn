import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// One ready event as sysparm_display_value=all returns it: display values in the user's zone (Pacific), raw values UTC.
const EVENT = {
  sys_id: { value: 'e'.repeat(32), display_value: 'e'.repeat(32) }, name: { value: 'login', display_value: 'login' },
  state: { value: 'ready', display_value: 'Ready' }, queue: { value: '', display_value: '' },
  sys_created_on: { value: '2026-12-06 08:49:28', display_value: '2026-12-06 00:49:28' },
  process_on: { value: '2026-12-06 08:49:28', display_value: '2026-12-06 00:49:28' },
};

// The processor job for text_index, as sys_trigger stores it; next_action is a plain string, so it adds no zone warning.
const JOBS = { sys_id: 'f'.repeat(32), name: 'text index events process', next_action: '2026-12-06 01:47:30', state: 'Ready', trigger_type: 'Interval',
  script: "GlideEventManager('text_index').process();" };

// Records every request the CLI sends; stats answer a count of 0 and tables an empty page, except sysevent.
function cli(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-since-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const preload = path.join(directory, 'fixture.mjs');
  const log = path.join(directory, 'requests.jsonl');
  fs.writeFileSync(preload, `
    import fs from 'node:fs';
    import { AuthManager } from ${JSON.stringify(new URL('../src/auth.js', import.meta.url).href)};
    AuthManager.prototype.createProfileProvider = () => ({ getCredentials: async () => ({ auth_method: 'gck', access_token: 'fixture' }) });
    globalThis.fetch = async req => {
      const url = new URL(req.url);
      fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ method: req.method, path: url.pathname, query: url.searchParams.get('sysparm_query') }) + '\\n');
      if (req.method !== 'GET' || url.origin !== 'https://fixture.example.test') throw new Error('Unexpected request');
      if (url.pathname.startsWith('/api/now/stats/')) return Response.json({ result: url.searchParams.has('sysparm_group_by') ? [] : { stats: { count: '1' } } });
      if (url.pathname === '/api/now/table/sys_trigger') return Response.json({ result: [${JSON.stringify(JOBS)}] });
      return Response.json({ result: url.pathname === '/api/now/table/sysevent' ? [${JSON.stringify(EVENT)}] : [] });
    };
  `);
  const env = { ...process.env, HOME: directory, XDG_CONFIG_HOME: directory, XDG_CACHE_HOME: directory,
    SERVICENOW_INSTANCE_URL: '', SERVICENOW_FORMAT: '', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1',
    JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1' };
  return args => {
    fs.rmSync(log, { force: true });
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href,
      fileURLToPath(new URL('../bin/jsn.js', import.meta.url)), ...args, '--instance', 'https://fixture.example.test'],
    { env, cwd: directory, encoding: 'utf8', timeout: 15000 });
    const requests = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
    return { ...result, requests };
  };
}

function ok(result) {
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result;
}

const ZONE = 'Date-times (sys_created_on, process_on) are display values in the user\'s time zone (UTC-08:00), not UTC. --since takes UTC.';

test('events backlog asks which ready events are overdue against the UTC now, not the user\'s display time', t => {
  const run = cli(t);
  const result = ok(run(['events', 'backlog', '--json']));
  const window = 'sys_created_onRELATIVEGE@dayofweek@ago@7';
  const counts = result.requests.filter(request => request.path === '/api/now/stats/sysevent').map(request => request.query);
  assert.ok(counts.includes(`${window}^state=ready^process_on<=javascript:gs.nowNoTZ()`), counts.join('\n'));
  assert.ok(counts.includes(`${window}^state=ready^process_on>javascript:gs.nowNoTZ()`), counts.join('\n'));
  assert.ok(!result.requests.some(request => /nowDateTime/.test(request.query)), JSON.stringify(result.requests));
  const json = JSON.parse(result.stdout);
  assert.equal(json.data.ready.overdue.query, `${window}^state=ready^process_on<=javascript:gs.nowNoTZ()`);
  assert.deepEqual(json.data.warnings, [ZONE]);
  assert.match(ok(run(['events', 'backlog', '--format', 'styled'])).stdout, new RegExp(`Warning: ${ZONE.replace(/[()]/g, '\\$&')}`));
});

test('events list --since counts minutes as logs list does and compares a date as UTC, and says so', t => {
  const run = cli(t);
  for (const [since, clause] of [
    ['30m', 'sys_created_onRELATIVEGE@minute@ago@30'],
    ['2h', 'sys_created_onRELATIVEGE@hour@ago@2'],
    ['7d', 'sys_created_onRELATIVEGE@dayofweek@ago@7'],
    ['2026-12-06 01:30:00', 'sys_created_on>=2026-12-06 01:30:00'],
  ]) {
    const result = ok(run(['events', 'list', '--since', since, '--json']));
    assert.deepEqual(result.requests.map(request => [request.path, request.query]).sort(), [
      ['/api/now/stats/sysevent', clause],
      ['/api/now/table/sysevent', `${clause}^ORDERBYDESCsys_created_on`],
    ], since);
    assert.deepEqual(JSON.parse(result.stdout).data.warnings, [ZONE], since);
  }
  assert.match(ok(run(['events', 'list', '--since', '30m', '--format', 'styled'])).stdout, /Warning: Date-times \(sys_created_on, process_on\) .* --since takes UTC\./);
});

test('logs list --since 7d asks for dayofweek, the day unit ServiceNow reads in a RELATIVE query', t => {
  const run = cli(t);
  const result = ok(run(['logs', 'list', '--since', '7d', '--columns', 'sys_created_on', '--json']));
  assert.deepEqual(result.requests.map(request => request.query), ['sys_created_onRELATIVEGE@dayofweek@ago@7^ORDERBYDESCsys_created_on']);
});

test('email queue --since 30m is thirty minutes, a week is seven days, and a date is compared as UTC', t => {
  const run = cli(t);
  for (const [since, clause, kind] of [
    ['30m', 'sys_created_onRELATIVEGE@minute@ago@30', 'relative'],
    ['24h', 'sys_created_onRELATIVEGE@hour@ago@24', 'relative'],
    ['2w', 'sys_created_onRELATIVEGE@dayofweek@ago@14', 'relative'],
    ['2026-12-06 00:30:00', 'sys_created_on>=2026-12-06 00:30:00', 'absolute'],
  ]) {
    const result = ok(run(['email', 'queue', '--since', since, '--json']));
    const windowed = result.requests.filter(request => request.path === '/api/now/stats/sys_email' && request.query !== 'type=send-ready');
    assert.equal(windowed.length, 4, since);
    for (const request of windowed) assert.equal(request.query, clause, since);
    const { window } = JSON.parse(result.stdout).data;
    assert.equal(window.query, clause);
    assert.equal(window.kind, kind);
  }
  assert.equal(JSON.parse(ok(run(['email', 'queue', '--since', '30m', '--json'])).stdout).data.window.unit, 'm');
  const styled = ok(run(['email', 'queue', '--since', '2026-12-06 00:30:00', '--format', 'styled'])).stdout;
  assert.match(styled, /Window: since 2026-12-06 00:30:00 \(sys_created_on>=2026-12-06 00:30:00; absolute timestamp, compared as UTC\)/);
  assert.doesNotMatch(styled, /instance system time zone/);
});

test('a --since jsn cannot read is refused before any request', t => {
  const run = cli(t);
  for (const command of [['events', 'list'], ['events', 'backlog'], ['email', 'queue']]) {
    for (const since of ['30x', 'yesterday', '0m', '1mo', '']) {
      const result = run([...command, '--since', since, '--json']);
      assert.notEqual(result.status, 0, `${command.join(' ')} --since ${since}: ${result.stdout}`);
      assert.match(result.stdout + result.stderr, /--since/);
      assert.deepEqual(result.requests, [], `${command.join(' ')} --since ${since}`);
    }
  }
});

test('help states the UTC --since in the epilogue, outside the option text find ranks', t => {
  const run = cli(t);
  assert.match(ok(run(['events', 'list', '--help'])).stdout, /Listed times are in the user's time zone, and --since takes UTC/);
  assert.match(ok(run(['events', 'backlog', '--help'])).stdout, /Printed times are in the user's time zone, and --since takes UTC/);
  const email = ok(run(['email', 'queue', '--help'])).stdout;
  assert.match(email, /A --since date is compared as UTC, and m is minutes, as on logs list/);
  assert.doesNotMatch(email, /1m\b/);
  for (const words of ['time zone', 'utc']) {
    const found = JSON.parse(ok(run(['find', words, '--json'])).stdout).data.results.map(result => result.invocation);
    assert.ok(!found.some(invocation => /^jsn (events|email) .*--since/.test(invocation)), found.join('; '));
  }
});

test('events backlog --queue scopes every count and page to one queue and names its processor', t => {
  const run = cli(t);
  for (const [queue, term] of [['text_index', 'queue=text_index'], ['', 'queueISEMPTY']]) {
    const result = ok(run(['events', 'backlog', '--queue', queue, '--json']));
    const window = `sys_created_onRELATIVEGE@dayofweek@ago@7^${term}`;
    const events = result.requests.filter(request => /\/sysevent$/.test(request.path)).map(request => request.query).sort();
    assert.deepEqual(events, [
      window,
      `${window}^state=ready^process_on<=javascript:gs.nowNoTZ()`,
      `${window}^state=ready^process_on<=javascript:gs.nowNoTZ()^ORDERBYprocess_on`,
      `${window}^state=ready^process_on>javascript:gs.nowNoTZ()`,
      `${window}^state=ready^process_on>javascript:gs.nowNoTZ()^ORDERBYprocess_on`,
      `${window}^state=ready^process_onISEMPTY`,
    ].sort(), JSON.stringify(queue));
    const data = JSON.parse(result.stdout).data;
    assert.equal(data.window.query, window);
    // The fixture's counts carry no group for the queue; the processor is still reported for it, and no other queue's job.
    assert.deepEqual(data.processors.map(entry => entry.queue), [queue]);
    assert.deepEqual(data.unmatched_processors, []);
  }
  assert.equal(JSON.parse(ok(run(['events', 'backlog', '--queue', 'text_index', '--json'])).stdout).data.processors[0].processors[0].name, 'text index events process');
  const bad = run(['events', 'backlog', '--queue', 'a^b', '--json']);
  assert.notEqual(bad.status, 0);
  assert.deepEqual(bad.requests, []);
});

test('jsn find "stuck events" reaches events backlog', t => {
  const run = cli(t);
  for (const words of ['stuck events', 'overdue events']) {
    const found = JSON.parse(ok(run(['find', words, '--json'])).stdout).data.results.map(result => result.invocation);
    assert.match(found[0] || '', /^jsn events backlog/, `${words}: ${found.join('; ')}`);
  }
});
