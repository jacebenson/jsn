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

test('real CLI reads the instance clock and the session time zone with GET requests and no script', async () => {
  const calls = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    calls.push({ method: req.method, pathname: url.pathname, query: url.searchParams.get('sysparm_query'), fields: url.searchParams.get('sysparm_fields') });
    res.sendDate = false;
    res.setHeader('Date', INSTANCE_NOW.toUTCString());
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/angular.do') return res.end('{}');
    if (url.pathname === '/api/now/table/sys_user') return res.end(JSON.stringify({ result: [{ user_name: 'fixture', time_zone: 'Australia/Melbourne' }] }));
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-platform-time-'));
  try {
    fs.mkdirSync(path.join(dir, 'servicenow'));
    fs.writeFileSync(path.join(dir, 'servicenow/config.json'), JSON.stringify({ default_profile: 'fixture', profiles: { fixture: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic', read_only: true } } }));
    const env = loopbackFixtureEnv({ HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, JSN_DATA_HOME: path.join(dir, 'data'), SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1' });
    const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
    const { stdout } = await promisify(execFile)(process.execPath, [...loopbackCredentialArgs, cli, 'platform', 'time', '--json'], { env, cwd: dir, timeout: 20000 });
    const { data } = JSON.parse(stdout);
    assert.deepEqual({ ...data, context: undefined }, { utc: '2026-11-29 03:00:00', time_zone: 'Australia/Melbourne', time_zone_source: 'user', local: '2026-11-29 14:00:00', utc_offset: '+11:00', user: 'fixture', context: undefined });
    assert.equal(data.context.clock, 'instance');
    const reads = calls.filter(call => call.pathname.startsWith('/api/'));
    assert.deepEqual(reads, [{ method: 'GET', pathname: '/api/now/table/sys_user', query: 'user_name=javascript:gs.getUserName()', fields: 'user_name,time_zone' }], 'one read, no property read when the user names a zone, no script');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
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
  assert.deepEqual(fakeApp().calls, []);
});

test('an instance that sends no clock is an error, never this machine\'s time', async () => {
  const handler = timeHandler();
  const f = fakeApp({ date: null });
  await assert.rejects(handler({}, f.app), /sent no Date header/);
  assert.equal(f.out(), undefined);
});
