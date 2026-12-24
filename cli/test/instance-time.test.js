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
import { contextArgs, contextResponse } from './helpers/intended-context.js';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';

// Weeks away from this machine's clock, so a time read locally cannot pass.
const INSTANCE_NOW = new Date('2026-11-29T03:00:00Z');

function timeHandler(name = 'time') {
  let handler;
  const y = { command: def => { if (def.command === name) handler = def.handler; return y; } };
  platformCmd(fn => fn).builder(y);
  return handler;
}

// What the platform answers for the date questions: query parser terms, GlideAjax conversions and schedule sums.
const TERMS = {
  "new GlideDateTime('2031-02-03T04:05:06Z').getValue()": '2031-02-03 00:00:00',
  "new GlideDateTime('2031-02-03T04:05:06Z').getDisplayValue()": '2031-02-02 16:00:00',
  'gs.daysAgoStart(2)': '2026-11-27 08:00:00',
  'new GlideDateTime(gs.daysAgoStart(2)).getValue()': '2026-11-27 08:00:00',
  'new GlideDateTime(gs.daysAgoStart(2)).getDisplayValue()': '2026-11-27 00:00:00',
};
const ZONES = {
  '2031-02-03 00:00:00 UTC>Australia/Melbourne': '2031-02-03 11:00:00',
  '2026-11-27 08:00:00 UTC>Australia/Melbourne': '2026-11-27 19:00:00',
  '2026-12-02 17:00:00 America/Los_Angeles>UTC': '2026-12-03 01:00:00',
};
const ajaxReply = answer => `<?xml version="1.0" encoding="UTF-8"?><xml${answer === undefined ? '' : ` answer="${answer.replace(/"/g, '&quot;')}"`}/>`;
function platformReply(url, method, body) {
  const json = result => [200, 'application/json', JSON.stringify({ result })];
  const query = url.searchParams.get('sysparm_query');
  if (url.pathname === '/api/now/table/sys_user') return json(query === 'user_name=javascript:gs.getUserName()' ? [{ user_name: 'fixture', time_zone: 'America/Los_Angeles' }] : query === 'user_name=chuck' ? [{ user_name: 'chuck', time_zone: 'Australia/Melbourne', date_format: '', time_format: '' }] : []);
  if (url.pathname === '/api/now/table/sys_properties') return json([{ name: 'glide.sys.default.tz', value: '' }, { name: 'glide.sys.date_format', value: 'dd/MM/yyyy' }, { name: 'glide.sys.time_format', value: 'hh:mm:ss a' }]);
  if (url.pathname === '/api/now/table/cmn_schedule') return json(query === 'name=8-5 weekdays' ? [{ sys_id: 'd'.repeat(32), name: '8-5 weekdays', time_zone: '' }] : []);
  if (url.pathname === '/api/now/ui/query_parse/sys_user/map' && method === 'GET') {
    const subpredicates = query.split('^OR').map(term => ({ type: 'comparison', term, display_value: TERMS[term.replace('user_name=javascript:', '')] ?? '' }));
    return json({ predicates: [{ type: 'compound', subpredicates }] });
  }
  if (url.pathname === '/xmlhttp.do' && method === 'POST') {
    const p = new URLSearchParams(body);
    if (p.get('sysparm_processor') === 'TimeSpanScheduler') return [200, 'text/xml', ajaxReply(ZONES[`${p.get('sysparm_dt_tm')} ${p.get('sysparm_current_timezone')}>${p.get('sysparm_new_timezone')}`])];
    if (p.get('sysparm_processor') === 'SLADefinitionAJAX' && p.get('sysparm_schedule') === 'd'.repeat(32) && p.get('sysparm_duration') === '1 12:00:00') return [200, 'text/xml', ajaxReply(JSON.stringify({ breachTime: 'An SLA starting now will breach on 2026-12-02 17:00:00 (Actual elapsed time: 3 Days 14 Hours)' }))];
  }
  return null;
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
    const [status = 404, type = 'application/json', reply = '{"error":{"message":"not found"}}'] = await route(url, req.method, body) || [];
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
  const run = async (args, nodeArgs = []) => JSON.parse((await promisify(execFile)(process.execPath, [...nodeArgs, ...loopbackCredentialArgs, cli, ...args, '--json'], { env, cwd: dir, timeout: 20000 })).stdout);
  return { calls, run };
}

test('real CLI reads the instance clock and zone with GET requests, and asks the platform what values become and when schedule hours end through GET query_parse and read-only GlideAjax, with no script', async t => {
  const f = await cliFixture(t, url => url.pathname === '/api/now/table/sys_user' && [200, 'application/json', JSON.stringify({ result: [{ user_name: 'fixture', time_zone: 'Australia/Melbourne' }] })]);
  const { data } = await f.run(['platform', 'time']);
  assert.deepEqual({ ...data, context: undefined }, { utc: '2026-11-29 03:00:00', time_zone: 'Australia/Melbourne', time_zone_source: 'user', local: '2026-11-29 14:00:00', utc_offset: '+11:00', user: 'fixture', context: undefined });
  assert.equal(data.context.clock, 'instance');
  const reads = f.calls.filter(call => call.pathname !== '/angular.do').map(({ method, pathname, query, fields }) => ({ method, pathname, query, fields }));
  assert.deepEqual(reads, [{ method: 'GET', pathname: '/api/now/table/sys_user', query: 'user_name=javascript:gs.getUserName()', fields: 'user_name,time_zone' }], 'one read, no property read when the user names a zone, no script');
  // The date questions: reads, one query parse and GlideAjax calls, against a fixture whose session zone is America/Los_Angeles.
  {
    const f = await cliFixture(t, platformReply);
    const dates = (await f.run(['platform', 'date', '2031-02-03T04:05:06Z', 'gs.daysAgoStart(2)', '--user', 'chuck'])).data;
    assert.deepEqual(dates.values, [
      { input: '2031-02-03T04:05:06Z', kind: 'literal', utc: '2031-02-03 00:00:00', display: '2031-02-02 16:00:00', user_local: '2031-02-03 11:00:00', user_display: '03/02/2031 11:00:00 AM', flags: [{ code: 'time_dropped', message: 'The time 04:05:06 was dropped: only the date was read, so the value is midnight UTC.' }] },
      { input: 'gs.daysAgoStart(2)', kind: 'relative', returns: '2026-11-27 08:00:00', utc: '2026-11-27 08:00:00', display: '2026-11-27 00:00:00', user_local: '2026-11-27 19:00:00', user_display: '27/11/2026 07:00:00 PM', flags: [] },
    ]);
    assert.deepEqual(dates.named_user, { user: 'chuck', time_zone: 'Australia/Melbourne', time_zone_source: 'user', date_format: 'dd/MM/yyyy', time_format: 'hh:mm:ss a' });
    const hours = (await f.run(['platform', 'business-hours', '8-5 weekdays', '--hours', '36'])).data;
    assert.deepEqual({ ...hours, context: undefined }, { schedule: { sys_id: 'd'.repeat(32), name: '8-5 weekdays', time_zone: null }, hours: 36, duration: '1 12:00:00', starts_utc: '2026-11-29 03:00:00', ends_utc: '2026-12-03 01:00:00', ends_display: '2026-12-02 17:00:00', time_zone: 'America/Los_Angeles', note: "The schedule names no time zone, so it runs in the session's zone (America/Los_Angeles).", message: 'An SLA starting now will breach on 2026-12-02 17:00:00 (Actual elapsed time: 3 Days 14 Hours)', context: undefined });
    const sent = f.calls.filter(call => call.pathname !== '/angular.do');
    assert.deepEqual(sent.map(call => `${call.method} ${call.pathname}`), [
      'GET /api/now/table/sys_properties', 'GET /api/now/table/sys_user', 'GET /api/now/ui/query_parse/sys_user/map', 'POST /xmlhttp.do', 'POST /xmlhttp.do',
      'GET /api/now/table/cmn_schedule', 'GET /api/now/table/sys_user', 'POST /xmlhttp.do', 'POST /xmlhttp.do',
    ], 'reads, one query parse and GlideAjax calls only: nothing reaches sys.scripts.do or a table write');
    assert.equal(sent[2].query, Object.keys(TERMS).map(term => `user_name=javascript:${term}`).join('^OR'), 'each value and its GlideDateTime, in one sandboxed parse');
    assert.deepEqual(sent.filter(call => call.method === 'POST').map(call => new URLSearchParams(call.body).get('sysparm_processor')), ['TimeSpanScheduler', 'TimeSpanScheduler', 'SLADefinitionAJAX', 'TimeSpanScheduler']);
  }
});

// Stands in for Node's own limit: its fetch gives up after 300 s without an answer, here after 1 s, the soonest its timer fires.
const SHORT_FETCH_LIMIT = ['--import', `data:text/javascript,${encodeURIComponent(`new Request('http://fixture.invalid');
const names = [2, 1].map(version => Symbol.for('undici.globalDispatcher.' + version)).filter(name => globalThis[name]);
const short = new globalThis[names[0]].constructor({ headersTimeout: 200, bodyTimeout: 200 });
for (const name of names) globalThis[name] = short;`)}`];

test('real CLI sends a sandbox expression bare under a scope, and says the platform returns no value from it; a script outlasts the limit of Node\'s fetch, and one whose request is dropped is reported as possibly still running', async t => {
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

  let answer;
  const long = await cliFixture(t, (url, method) => url.pathname !== '/sys.scripts.do' ? [200, 'application/json', JSON.stringify(contextResponse(url) || { result: [] })]
    : method === 'GET' ? [200, 'text/html', '<input name="sysparm_ck" type="hidden" value="ck">'] : answer(), { readOnly: false });
  const script = ['eval', ...contextArgs, '--script', 'load()', '--timeout', '600'];
  answer = () => new Promise(resolve => { setTimeout(resolve, 1300, [200, 'text/html', '<PRE>*** Script: loaded<BR></PRE>']); });
  assert.equal((await long.run(script, SHORT_FETCH_LIMIT)).data.output, '*** Script: loaded', 'jsn waits as long as --timeout says');
  // What a hosted instance's load balancer sends at five minutes, while the script runs on.
  answer = () => [504, 'text/html', '<html><head><title>504 Gateway Time-out</title></head><body>snow_adc</body></html>'];
  const dropped = JSON.parse((await long.run(script).catch(error => error)).stdout);
  assert.deepEqual([dropped.ok, dropped.code], [false, 'network_error']);
  assert.match(dropped.error, /^The request was dropped after \d+s \(HTTP 504\).*jsn did not cancel it, so it may still be running/);
  assert.match(dropped.hint, /load balancer does this at 300 seconds, whatever --timeout says.*sys_script_execution_history/);
  assert.equal(long.calls.filter(call => call.method === 'POST' && call.pathname === '/sys.scripts.do').length, 2, 'neither script is sent twice');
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
  // An instance that sends no clock is an error, never this machine's time.
  const clockless = fakeApp({ date: null });
  await assert.rejects(handler({}, clockless.app), /sent no Date header/);
  assert.equal(clockless.out(), undefined);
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


test('date questions refuse bad input before any request, and never report a denied, missing or refused answer as a result', async () => {
  const date = timeHandler('date <values..>');
  const hours = timeHandler('business-hours <schedule>');
  const time = timeHandler();
  const run = async (handler, argv, replies = {}) => {
    const calls = [];
    let out;
    const sdk = {
      baseURL: 'https://fixture.invalid',
      listStrict: async (table, params, opts = {}) => { calls.push(table); if (opts.responseClock) opts.responseClock.date = INSTANCE_NOW.toUTCString(); return replies[table] ?? []; },
      request: async () => { calls.push('query_parse'); return replies.query_parse ?? { result: { predicates: [] } }; },
      rawRequest: async (_, { body }) => { calls.push('ajax'); return ajaxReply(replies.ajax?.(new URLSearchParams(body))); },
    };
    const app = { sdk, requireInstance() {}, getEffectiveInstance: () => 'https://fixture.service-now.com', ok: data => { out = data; } };
    try { await handler(argv, app); return { calls, out }; } catch (error) { return { calls, error }; }
  };
  for (const [handler, argv, message] of [
    [date, { values: [] }, /at least one value/],
    [date, { values: Array(11).fill('2031-02-03') }, /at most 10/],
    [date, { values: ["2031-02-03') + gs.getUser("] }, /neither a date-time literal/],
    [date, { values: ['gs.daysAgoStart(gs.getUserID())'] }, /neither a date-time literal/],
    [date, { values: ['2031-02-03 09:00:00'], fromUser: true }, /needs --user/],
    [date, { values: ['03/02/2031 09:00'], user: 'chuck', fromUser: true }, /yyyy-MM-dd HH:mm:ss/],
    [date, { values: ['2031-02-03'], user: 'x^ORactive=true' }, /takes a user_name/],
    [date, { values: ['2031-02-03'], user: 'javascript:gs.getUserName()' }, /takes a user_name/],
    [date, { values: ['gs.log(1)'] }, /neither a date-time literal/],
    [hours, { schedule: 'nine', hours: 0 }, /positive number of hours/],
    [hours, { schedule: 'nine', hours: 0.001 }, /whole minutes/],
    [hours, { schedule: 'nine', hours: 26281 }, /1095 days/],
    [hours, { schedule: 'a^ORname!=', hours: 8 }, /exact name/],
  ]) {
    const { calls, error } = await run(handler, argv);
    assert.match(error?.message ?? '', message, JSON.stringify(argv));
    assert.deepEqual(calls, [], `${JSON.stringify(argv)} sent no request`);
  }
  const schedule = { cmn_schedule: [{ sys_id: 'd'.repeat(32), name: 'nine', time_zone: '' }], sys_user: [{ user_name: 'fixture', time_zone: 'UTC' }] };
  const failures = [
    [date, { values: ['2031-02-03'] }, {}, /did not return every term/],
    [date, { values: ['2031-02-03'] }, { query_parse: { result: { predicates: [{ type: 'comparison', term: "user_name=javascript:new GlideDateTime('2031-02-03').getValue()", display_value: 'Invalid' }, { type: 'comparison', term: "user_name=javascript:new GlideDateTime('2031-02-03').getDisplayValue()", display_value: '' }] } } }, /not a date-time/],
    [hours, { schedule: 'nine', hours: 8 }, { ...schedule, ajax: p => p.get('sysparm_processor') === 'SLADefinitionAJAX' ? JSON.stringify({ breachTime: 'An SLA starting now will breach on 2026-12-02 05:00:00 PM' }) : '2026-12-02 05:00:00' }, null],
    [date, { values: ['2031-02-03'], user: 'nobody' }, { sys_properties: [] }, /user not found/i],
    [hours, { schedule: 'nine', hours: 8 }, { cmn_schedule: [] }, /schedule not found/i],
    [hours, { schedule: 'nine', hours: 8 }, { cmn_schedule: [{ sys_id: 'a'.repeat(32), name: 'nine' }, { sys_id: 'b'.repeat(32), name: 'nine' }] }, /ambiguous|multiple/i],
    [hours, { schedule: 'nine', hours: 8 }, { ...schedule, ajax: () => undefined }, /sent no answer/],
    [hours, { schedule: 'nine', hours: 8 }, { ...schedule, ajax: () => JSON.stringify({ durationMessage: 'Duration must not exceed 1095 days' }) }, /refused the duration: Duration must not exceed 1095 days/],
    [hours, { schedule: 'nine', hours: 8 }, { ...schedule, ajax: () => '{}' }, /gave no end time/],
  ];
  for (const [handler, argv, replies, message] of failures) {
    const { calls, error, out } = await run(handler, argv, replies);
    // A 12-hour end time is never read as a 24-hour one: no UTC value, the platform's words and a warning.
    if (!message) { assert.deepEqual([out.ends_utc, out.ends_display, out.warnings.length], [null, null, 1]); continue; }
    assert.match(error?.message ?? '', message, JSON.stringify(argv));
    assert.equal(out, undefined);
    if (/not found|ambiguous|multiple/i.test(message)) assert.ok(!calls.includes('ajax'), 'no GlideAjax call for a schedule or user that did not resolve');
  }
  // time --user: the named user's zone and the system's formats, read from records; a denied property read is a warning.
  const named = await run(time, { user: 'chuck' }, { sys_user: [{ user_name: 'chuck', time_zone: 'Australia/Melbourne', date_format: '', time_format: '' }], sys_properties: [{ name: 'glide.sys.date_format', value: 'dd.MM.yyyy' }, { name: 'glide.sys.default.tz', value: '' }] });
  assert.deepEqual(named.out.system, { time_zone: 'America/Los_Angeles', time_zone_source: 'platform_default', date_format: 'dd.MM.yyyy', time_format: 'HH:mm:ss' });
  // Hidden property rows are unknown, never the platform defaults.
  const hidden = await run(time, { user: 'chuck' }, { sys_user: [{ user_name: 'chuck', time_zone: 'Australia/Melbourne' }], sys_properties: [] });
  assert.equal(hidden.out.system, null);
  assert.match(hidden.out.warnings.at(-1), /system time zone and formats are unknown/);
  assert.deepEqual(named.out.named_user, { user: 'chuck', time_zone: 'Australia/Melbourne', time_zone_source: 'user', date_format: 'dd.MM.yyyy', time_format: 'HH:mm:ss', local: '2026-11-29 14:00:00', utc_offset: '+11:00' });
});
