import assert from 'node:assert/strict';
import { test } from 'node:test';
import os from 'node:os';
import http from 'node:http';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';

const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
const ID = '0123456789abcdef0123456789abcdef';
// process.exit while V8 still has background work tears the platform down under it; Node 23 to 26.6 on Windows then
// aborts with a libuv assertion and exit 3221226505 (nodejs/node#56645). 'beforeExit' fires only when the loop drained.
const drainProbe = `data:text/javascript,${encodeURIComponent(`import fs from 'node:fs'; let drained = false;
process.on('beforeExit', () => { drained = true; });
process.on('exit', () => { if (!drained) fs.writeSync(2, 'probe: process.exit ran before the event loop drained\\n'); });`)}`;

// Runs `records show` against a loopback instance whose table reads get `reply` (sign-in gets an empty result).
async function showMissing(t, reply) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-error-exit-')));
  const reads = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const table = url.pathname.startsWith('/api/now/table/');
    if (table) reads.push(`${req.method} ${url.pathname} ${url.searchParams.get('sysparm_query')}`);
    res.writeHead(table ? reply.status : 200, { 'Content-Type': 'application/json' });
    res.end(table ? reply.body : '{"result":[]}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); fs.rmSync(directory, { recursive: true, force: true }); });
  const configDir = path.join(directory, 'config');
  fs.mkdirSync(path.join(configDir, 'servicenow'), { recursive: true });
  fs.writeFileSync(path.join(configDir, 'servicenow/config.json'), JSON.stringify({ default_profile: 'fixture', profiles: { fixture: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic' } } }));
  const env = loopbackFixtureEnv({ HOME: directory, XDG_CONFIG_HOME: configDir, XDG_CACHE_HOME: path.join(directory, 'cache'), JSN_DATA_HOME: path.join(directory, 'data'), JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', SN_USERNAME: 'fixture', SN_PASSWORD: 'synthetic-fixture-only' });
  const started = Date.now();
  const result = await new Promise(resolve => {
    // stdout is a pipe, as it is for an agent or `| jq`: Node writes to it asynchronously on macOS and Linux.
    execFile(process.execPath, ['--import', drainProbe, ...loopbackCredentialArgs, cli, 'records', 'show', '--table', 'incident', ID, '--json'],
      { cwd: directory, env, timeout: 15000, maxBuffer: 1 << 20 }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, killed: Boolean(error?.killed), stdout, stderr }));
  });
  return { ...result, ms: Date.now() - started, reads };
}

test('R7-1: records show of a missing record exits exactly 1 after its lookups, by draining the event loop', async t => {
  const run = await showMissing(t, { status: 200, body: '{"result":[]}' });
  assert.equal(run.killed, false, `still running after 15s: ${run.stderr}`);
  assert.ok(run.ms < 10000, `took ${run.ms} ms to end`);
  assert.equal(run.code, 1, run.stderr);
  assert.equal(JSON.parse(run.stdout).code, 'not_found');
  assert.doesNotMatch(run.stderr, /Assertion failed/);
  assert.doesNotMatch(run.stderr, /probe:/);
  assert.equal(run.reads.length, 3, run.reads.join('\n'));
  assert.ok(run.reads.every(read => read.startsWith('GET /api/now/table/incident ')), run.reads.join('\n'));
});

test('an error envelope over 64 KiB reaches a pipe whole before the process ends', async t => {
  const detail = 'd'.repeat(70000);
  const run = await showMissing(t, { status: 400, body: JSON.stringify({ error: { message: 'Rejected', detail }, status: 'failure' }) });
  assert.equal(run.killed, false, `still running after 15s: ${run.stderr}`);
  assert.equal(run.code, 1, run.stderr);
  // Under one pipe buffer (64 KiB) a premature exit loses nothing, so the check would prove nothing.
  assert.ok(Buffer.byteLength(run.stdout) > 65536, `only ${Buffer.byteLength(run.stdout)} bytes`);
  const envelope = JSON.parse(run.stdout);
  assert.equal(envelope.code, 'api_error');
  assert.ok(envelope.error.endsWith(detail));
  assert.doesNotMatch(run.stderr, /probe:/);
  assert.deepEqual(run.reads, [`GET /api/now/table/incident sys_id=${ID}`]);
});
