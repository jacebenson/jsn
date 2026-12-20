import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createYamlWorkflowMock, failure, json, text } from './helpers/yaml-workflow-mock.js';
import { formatScheduledJobWhy } from '../src/scheduled-job-health.js';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';

// A sleeping PDI, a proxy or a sign-in page answers HTTP 200 with a web page instead of JSON.
const ID = 'a'.repeat(32);
const HIBERNATING = '<!DOCTYPE html><html><head><title>Instance Hibernating page</title></head><body><h1>Your instance is hibernating</h1></body></html>';
const SIGN_IN = '<html><head><title>Sign in</title></head><body><form method="post"></form></body></html>';
const ROWS = JSON.stringify({ result: [{ sys_id: ID, number: 'INC0010001', short_description: 'x' }] });
// The create path reads the table's ancestry first.
const TABLE = JSON.stringify({ result: [{ sys_id: 'd'.repeat(32), name: 'incident', label: 'Incident', super_class: '' }] });
const good = req => req.url.startsWith('/api/now/table/sys_db_object') ? TABLE : req.url.startsWith('/api/') ? ROWS : '{}';

async function withInstance(reply, fn) {
  const calls = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      calls.push(`${req.method} ${req.url.split('?')[0]}`);
      const body = reply(req);
      res.writeHead(200, { 'Content-Type': body.startsWith('<') ? 'text/html;charset=UTF-8' : 'application/json' });
      res.end(body);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-html-reply-'));
  fs.mkdirSync(path.join(dir, 'servicenow'));
  fs.writeFileSync(path.join(dir, 'servicenow/config.json'), JSON.stringify({ default_profile: 'fixture', profiles: { fixture: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic', username: 'fixture' } } }));
  const env = loopbackFixtureEnv({ HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, JSN_DATA_HOME: path.join(dir, 'data'), SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1' });
  const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
  const run = args => new Promise(resolve => {
    execFile(process.execPath, [...loopbackCredentialArgs, cli, ...args], { env, cwd: dir, timeout: 20000 }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
  });
  try { await fn(run, calls); } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const api = req => req.url.startsWith('/api/');
const LIST = ['records', 'list', '--table', 'incident', '--limit', '1', '--json'];

test('a hibernating instance is a JSON error that says it is asleep and how to wake it', async () => {
  await withInstance(() => HIBERNATING, async run => {
    for (const args of [LIST, ['updatesets', 'list', '--limit', '1', '--json'], ['incidents', 'show', 'INC0010001', '--json']]) {
      const result = await run(args);
      assert.equal(result.code, 1, args.join(' '));
      const out = JSON.parse(result.stdout);
      assert.equal(out.ok, false);
      assert.equal(out.code, 'api_error');
      assert.equal(out.error, 'The instance answered with a web page, not JSON (HTTP 200): it is hibernating.');
      assert.match(out.hint, /developer\.servicenow\.com/);
      assert.doesNotMatch(result.stdout + result.stderr, /Unexpected token|is not valid JSON|<html|<!doctype/i);
    }
  });
});

test('a sign-in or proxy page is a JSON error that names the page and what to do', async () => {
  await withInstance(req => api(req) ? SIGN_IN : good(req), async run => {
    const result = await run(LIST);
    assert.equal(result.code, 1);
    const out = JSON.parse(result.stdout);
    assert.equal(out.code, 'api_error');
    assert.equal(out.error, 'The instance answered with a web page, not JSON (HTTP 200): "Sign in".');
    assert.match(out.hint, /asleep, signed out, or behind a proxy/);
    assert.doesNotMatch(out.hint, /confirm whether the write applied/i);

    const human = await run([...LIST.slice(0, -1), '--format', 'styled']);
    assert.equal(human.code, 1);
    assert.match(human.stderr, /^Error: The instance answered with a web page, not JSON \(HTTP 200\): "Sign in"\./);
    assert.doesNotMatch(human.stderr, /Unexpected token/);
  });
});

test('terminal control characters in the page title are not echoed', async () => {
  await withInstance(req => api(req) ? '<html><head><title>Sign\x1b[2J\x1b]0;owned\x07 in</title></head></html>' : good(req), async run => {
    const human = await run([...LIST.slice(0, -1), '--format', 'styled']);
    assert.equal(human.code, 1);
    assert.doesNotMatch(human.stderr, /[^\P{Cc}\n]/u);
    assert.match(human.stderr, /"Sign \[2J \]0;owned in"/);
  });
});

test('a web page after a write says to check whether the write applied', async () => {
  await withInstance(req => req.method === 'POST' && api(req) ? SIGN_IN : good(req), async (run, calls) => {
    const result = await run(['records', 'create', '--table', 'incident', '-f', 'short_description=x', '--force', '--json']);
    assert.equal(result.code, 1);
    const out = JSON.parse(result.stdout);
    assert.equal(out.code, 'api_error');
    assert.match(out.hint, /Confirm whether the write applied before re-running it/);
    assert.equal(calls.filter(call => call === 'POST /api/now/table/incident').length, 1, 'the write is sent once, never replayed');
  });
});

test('a reply cut short is a JSON error with its size, not a JavaScript parse error, and a log read with no answer keeps what scheduledjobs why found', async t => {
  await withInstance(req => api(req) ? ROWS.slice(0, -10) : good(req), async run => {
    const result = await run(LIST);
    assert.equal(result.code, 1);
    const out = JSON.parse(result.stdout);
    assert.equal(out.code, 'api_error');
    assert.equal(out.error, `The instance reply is not valid JSON (HTTP 200, ${ROWS.length - 10} bytes).`);
    assert.doesNotMatch(result.stdout + result.stderr, /Unterminated string|Unexpected end/);
  });

  const [late, clean] = ['b'.repeat(32), 'c'.repeat(32)];
  const job = (sys_id, name) => ({ sys_id, name, active: 'true', run_type: 'daily', conditional: 'false', sys_class_name: 'sysauto_script' });
  const trigger = (sys_id, name, next_action) => ({ sys_id: sys_id.replace(/^./, 'd'), name, state: '0', next_action, trigger_type: '3', document_key: sys_id });
  let log = () => { throw new DOMException('This operation was aborted', 'AbortError'); };
  const mock = await createYamlWorkflowMock(t, {
    tables: {
      sys_cluster_state: [{ system_id: 'node_a', status: 'online' }],
      sysauto_script: [job(late, 'Late sync'), job(clean, 'Clean sync')],
      sys_trigger: [trigger(late, 'Late sync', '2020-01-01 00:00:00'), trigger(clean, 'Clean sync', '2999-01-01 00:00:00')],
    },
    route: req => req.pathname.endsWith('/table/syslog_transaction') ? log(req)
      : req.pathname === '/cancel_my_transaction.do' ? text('<xml><message text="Transaction cancelled"/></xml>') : undefined,
  });
  const why = name => mock.run(['scheduledjobs', 'why', name, '--verbose']);
  const timedOut = 'Timed out: syslog_transaction gave no answer in 60s, so runs over an hour are unknown. Cancel sent to the instance: sent (Transaction cancelled). By default the instance ends a Table API read after 60s, so a longer --timeout may not help.';
  const stopped = 'The instance stopped the syslog_transaction read before it finished, so runs over an hour are unknown.';
  const abort = log, quota = () => failure(500, 'Transaction cancelled: maximum execution time exceeded');
  for (const [name, reply, codes, reason, cancels] of [
    ['Late sync', abort, ['overdue', 'long_runs_not_read'], timedOut, 1], ['Clean sync', abort, ['long_runs_not_read'], timedOut, 2],
    ['Late sync', quota, ['overdue', 'long_runs_not_read'], stopped, 2],
  ]) {
    log = reply;
    const { exit, envelope, stdout } = await why(name);
    assert.equal(exit, 1, stdout);
    assert.deepEqual(envelope.data.findings.map(finding => finding.code), codes);
    assert.deepEqual([envelope.data.partial, envelope.data.long_runs, envelope.data.findings.at(-1).message, envelope.summary], [true, null, reason, `${name}: ${codes.join(', ')}`]);
    const page = formatScheduledJobWhy(envelope.data);
    assert.ok(page.endsWith(`  - long_runs_not_read: ${reason}`), page);
    assert.equal(mock.requestsTo('GET', '/cancel_my_transaction.do').length, cancels, 'only a read jsn gave up on is cancelled');
  }

  log = () => json({ result: [{ sys_id: 'e'.repeat(32), url: 'JOB: Clean sync', response_time: '7200000', sys_created_on: '2026-01-01 00:00:00', system_id: 'node_a' }] });
  const read = await why('Clean sync');
  assert.deepEqual([read.exit, read.envelope.summary, read.envelope.data.long_runs.length, 'partial' in read.envelope.data], [0, 'Clean sync: long_run', 1, false]);
  assert.equal(mock.requestsTo('GET', '/syslog_transaction').at(-1).query, 'type=scheduler^url=JOB: Clean sync^response_time>3600000^sys_created_on>=javascript:gs.daysAgoStart(7)^ORDERBYDESCsys_created_on');
  log = () => failure(403, 'Forbidden');
  const denied = await why('Late sync');
  assert.deepEqual([denied.envelope.ok, denied.exit !== 0], [false, true], 'only a timeout is reported as not read');
});

test('a good JSON reply is unchanged', async () => {
  await withInstance(good, async run => {
    const result = await run(LIST);
    assert.equal(result.code, 0, result.stderr);
    const out = JSON.parse(result.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.data.records[0].number, 'INC0010001');
  });
});
