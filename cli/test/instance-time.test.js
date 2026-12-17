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
import { platformCmd } from '../src/commands/platform.js';
import { flowsCmd } from '../src/commands/flows.js';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';

// Weeks away from this machine's clock, so a time read locally cannot pass.
const INSTANCE_NOW = new Date('2026-11-29T03:00:00Z');

function timeHandler() {
  let handler;
  const y = { command: def => { if (def.command === 'time') handler = def.handler; return y; } };
  platformCmd(fn => fn).builder(y);
  return handler;
}

// An in-process app whose Table API answers from `tables` and stamps every response with `date`.
function fakeApp({ user = { user_name: 'fixture', time_zone: '' }, property, date = INSTANCE_NOW.toUTCString() } = {}) {
  const calls = [];
  let out;
  const sdk = {
    listStrict: async (table, params, opts = {}) => {
      calls.push({ table, params: { ...params } });
      if (opts.responseClock) opts.responseClock.date = date;
      if (table === 'sys_user') return user ? [user] : [];
      if (property instanceof Error) throw property;
      return property === undefined ? [] : [{ value: property }];
    },
  };
  return { calls, out: () => out, app: { sdk, requireInstance() {}, getEffectiveInstance: () => 'https://fixture.service-now.com', ok: (data, meta) => { out = { data, meta }; } } };
}

// A loopback instance on INSTANCE_NOW's clock; `route` answers the data requests, and the real CLI runs against it.
async function cliFixture(t, route, { readOnly = true } = {}) {
  const calls = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push({ method: req.method, pathname: url.pathname, query: url.searchParams.get('sysparm_query'), fields: url.searchParams.get('sysparm_fields'), body });
    res.sendDate = false;
    res.setHeader('Date', INSTANCE_NOW.toUTCString());
    if (url.pathname === '/angular.do') return res.end('{}');
    const [status = 404, type = 'application/json', reply = '{"error":{"message":"not found"}}'] = route(url, req.method, body) || [];
    res.writeHead(status, { 'Content-Type': type });
    res.end(reply);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-instance-time-'));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(dir, 'servicenow'));
  fs.writeFileSync(path.join(dir, 'servicenow/config.json'), JSON.stringify({ default_profile: 'fixture', profiles: { fixture: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic', read_only: readOnly } } }));
  const env = loopbackFixtureEnv({ HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, JSN_DATA_HOME: path.join(dir, 'data'), SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1' });
  const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
  const run = async args => JSON.parse((await promisify(execFile)(process.execPath, [...loopbackCredentialArgs, cli, ...args, '--json'], { env, cwd: dir, timeout: 20000 })).stdout);
  return { calls, run };
}

test('real CLI reads the instance clock and the session time zone with GET requests and no script', async t => {
  const f = await cliFixture(t, url => url.pathname === '/api/now/table/sys_user' && [200, 'application/json', JSON.stringify({ result: [{ user_name: 'fixture', time_zone: 'Australia/Melbourne' }] })]);
  const { data } = await f.run(['platform', 'time']);
  assert.deepEqual({ ...data, context: undefined }, { utc: '2026-11-29 03:00:00', time_zone: 'Australia/Melbourne', time_zone_source: 'user', local: '2026-11-29 14:00:00', utc_offset: '+11:00', user: 'fixture', context: undefined });
  assert.equal(data.context.clock, 'instance');
  const reads = f.calls.filter(call => call.pathname !== '/angular.do').map(({ method, pathname, query, fields }) => ({ method, pathname, query, fields }));
  assert.deepEqual(reads, [{ method: 'GET', pathname: '/api/now/table/sys_user', query: 'user_name=javascript:gs.getUserName()', fields: 'user_name,time_zone' }], 'one read, no property read when the user names a zone, no script');
});

test('real CLI sends a sandbox expression bare under a scope, and says the platform returns no value from it', async t => {
  const SCOPE = 'a'.repeat(32);
  // As the platform answers: KittyScript takes one expression, so a statement before it is a syntax error; a sandbox run prints nothing.
  const f = await cliFixture(t, (url, method, body) => {
    if (url.pathname !== '/sys.scripts.do') return null;
    if (method === 'GET') return [200, 'text/html', '<input name="sysparm_ck" type="hidden" value="ck">'];
    const script = new URLSearchParams(body).get('script');
    const printed = /;/.test(script) ? `KittyScript validation failed for null.null.script with error: Syntax error: Expected end of expression but found '$scopeSysId' at position 4` : '';
    return [200, 'text/html', `<a href="sys_script_execution_history.do?sys_id=${'b'.repeat(32)}">history</a><PRE>${printed}<BR></PRE>`];
  }, { readOnly: false });
  const { data } = await f.run(['eval', '--sandbox', '--scope', SCOPE, '--script', 'gs.nowNoTZ()']);
  const [posted] = f.calls.filter(call => call.method === 'POST' && call.pathname === '/sys.scripts.do').map(call => new URLSearchParams(call.body));
  assert.deepEqual([posted.get('script'), posted.get('sandbox'), posted.get('sys_scope')], ['gs.nowNoTZ()', 'on', SCOPE]);
  assert.equal(data.output, '');
  assert.deepEqual(data.warnings, ['The sandbox returned nothing: the platform discards an expression\'s value there and refuses gs.print. For the instance\'s time, run jsn platform time.']);
});

test('a user with no time zone falls back to the system zone, then the platform default, and says which', async () => {
  const handler = timeHandler();
  const forbidden = Object.assign(new Error('User Not Authorized'), { status: 403 });
  const cases = [
    [{ property: 'Europe/London' }, { time_zone: 'Europe/London', time_zone_source: 'system', local: '2026-11-29 03:00:00', utc_offset: '+00:00' }, /^Instance time 2026-11-29 03:00:00 UTC; 2026-11-29 03:00:00 in Europe\/London \(UTC\+00:00\), the system time zone, which your user record does not override$/],
    [{ property: '' }, { time_zone: 'America/Los_Angeles', time_zone_source: 'platform_default', local: '2026-11-28 19:00:00', utc_offset: '-08:00' }, /in America\/Los_Angeles \(UTC-08:00\), the platform default: neither your user record nor glide\.sys\.default\.tz names a zone$/],
    [{ property: forbidden }, { time_zone: null, time_zone_source: null, local: null, utc_offset: null }, /^Instance time 2026-11-29 03:00:00 UTC$/],
    [{ user: null }, { time_zone: null, time_zone_source: null, local: null, utc_offset: null }, /^Instance time 2026-11-29 03:00:00 UTC$/],
  ];
  for (const [options, expected, summary] of cases) {
    const f = fakeApp(options);
    await handler({}, f.app);
    const { data, meta } = f.out();
    assert.equal(data.utc, '2026-11-29 03:00:00');
    assert.deepEqual({ time_zone: data.time_zone, time_zone_source: data.time_zone_source, local: data.local, utc_offset: data.utc_offset }, expected, JSON.stringify(options));
    assert.match(meta.summary, summary);
    assert.equal(Boolean(data.warnings), expected.time_zone === null, 'an unknown zone is a warning, never a guess');
  }
  // A user record that names a zone needs no property read.
  const named = fakeApp({ user: { user_name: 'fixture', time_zone: 'Australia/Melbourne' } });
  await handler({}, named.app);
  assert.deepEqual(named.calls.map(call => call.table), ['sys_user']);
});

test('an instance that sends no clock is an error, never this machine\'s time', async () => {
  const handler = timeHandler();
  const f = fakeApp({ date: null });
  await assert.rejects(handler({}, f.app), /sent no Date header/);
  assert.equal(f.out(), undefined);
});

test('flows executions show gives the run an age on the instance clock, and the list help says which clock its ages use', async () => {
  const id = 'c'.repeat(32);
  const clocked = [];
  const sdk = { listStrict: async (table, params, opts = {}) => {
    if (opts.responseClock) { clocked.push(table); opts.responseClock.date = INSTANCE_NOW.toUTCString(); }
    return table === 'sys_flow_context' ? [{ sys_id: { value: id }, name: { value: 'Synthetic flow' }, state: { value: 'ERROR', display_value: 'Error' }, sys_created_on: { value: '2026-11-29 01:30:00', display_value: '2026-11-28 17:30:00' }, flow: { value: '' } }] : [];
  } };
  const epilogues = [];
  let show;
  const y = new Proxy({}, { get: (_, method) => (...args) => {
    if (method === 'epilogue') epilogues.push(args[0]);
    if (method === 'command' && args[0]?.command === 'executions') args[0].builder(y);
    if (method === 'command' && args[0]?.command === 'show <context>') show = args[0].handler;
    return y;
  } });
  flowsCmd(fn => fn).builder(y);
  let out;
  await show({ context: id }, { sdk, requireInstance() {}, ok: data => { out = data; } });
  assert.equal(out.execution.age_seconds, 5400);
  assert.deepEqual(out.context, { timezone: 'UTC', as_of: '2026-11-29 03:00:00', clock: 'instance' });
  assert.deepEqual(clocked, ['sys_flow_context'], 'the age is measured to the clock of the read that returned the run');
  assert.match(out._formatted, /^Started 2026-11-29 01:30:00 UTC, 5400 s before 2026-11-29 03:00:00 UTC on the instance clock$/m);
  // The list's help names the ages and their clock, so an agent need not run a script for the time.
  assert.ok(epilogues.some(text => /age_seconds[\s\S]*measured to the instance's clock[\s\S]*no script\s+is needed to read the time/.test(text)), epilogues.join('\n---\n'));
});
