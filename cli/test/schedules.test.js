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
import { entryTime, listEntries, addEntry, updateEntry, entryPayload, checkTimeZone, formatEntries } from '../src/schedules.js';
import { schedulesCmd } from '../src/commands/_simple.js';
import { isMutationCommand } from '../src/mutations.js';
import { needsMutationContext } from '../src/mutation-context.js';
import { captureCommands } from './support/command-test-helpers.js';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';
import '../src/command-families.js';

const id = n => n.toString(16).padStart(32, '0');
const MEL = id(1), FLOAT = id(2), DUP1 = id(3), DUP2 = id(4);
const span = (n, schedule, name, start, end, extra = {}) => ({ sys_id: id(n), schedule, name, type: '', show_as: 'busy', all_day: 'false', start_date_time: start, end_date_time: end,
  repeat_type: '', repeat_count: '1', days_of_week: '1', repeat_until: '00000000', monthly_type: 'dom', yearly_type: 'doy', float_week: '1', float_day: '1', month: '1', notes: '', ...extra });
const tables = () => ({
  cmn_schedule: [{ sys_id: MEL, name: 'Melbourne support', time_zone: 'Australia/Melbourne' }, { sys_id: FLOAT, name: '8-5 weekdays', time_zone: '' },
    { sys_id: DUP1, name: 'Twin', time_zone: '' }, { sys_id: DUP2, name: 'Twin', time_zone: 'GMT' }],
  cmn_schedule_span: [
    span(10, MEL, 'Weekdays 9-5', '20261207T090000', '20261207T170000', { repeat_type: 'weekdays' }),
    span(11, MEL, 'Form-saved', '20261206T220000Z', '20261207T060000Z', { repeat_type: 'weekly', days_of_week: '135', repeat_count: '2', repeat_until: '20271231' }),
    span(12, FLOAT, 'Monday-Friday 8-5', '20080707T080000', '20080707T170000', { repeat_type: 'weekdays' }),
  ],
  sys_choice: [{ sys_id: id(30), value: 'Australia/Melbourne', inactive: 'false' }, { sys_id: id(31), value: 'GMT', inactive: 'false' }, { sys_id: id(32), value: 'Asia/Tokyo', inactive: 'true' }],
});
function fixtureSdk(overrides = {}) {
  const data = { ...tables(), ...overrides };
  const calls = [], writes = [];
  const sdk = { calls, writes,
    listStrict: async (table, params) => {
      calls.push({ table, params });
      let rows = data[table] ?? [];
      for (const term of params.get('sysparm_query').split('^').filter(t => !t.startsWith('ORDERBY') && !t.startsWith('name=sys_user') && !t.startsWith('element='))) {
        const [name, value] = term.split('=');
        // The platform matches string values without regard to case.
        rows = rows.filter(row => String(row[name]).toLowerCase() === value.toLowerCase());
      }
      return rows.slice(0, Number(params.get('sysparm_limit')));
    },
    create: async (table, body) => { writes.push(['create', table, body]); const row = { ...span(99, '', '', '', ''), ...body }; data[table].push(row); return row; },
    update: async (table, sysId, body) => { writes.push(['update', table, sysId, body]); return Object.assign(data[table].find(row => row.sys_id === sysId), body); },
  };
  return sdk;
}

test('entry times read in the schedule\'s zone: wall clock as stored, a Z value converted, a floating schedule\'s Z left as UTC', () => {
  assert.deepEqual(entryTime('20261207T090000', 'Australia/Melbourne'), { time: '2026-12-07 09:00:00', zone: 'Australia/Melbourne', stored: '20261207T090000' });
  assert.equal(entryTime('20261206T220000Z', 'Australia/Melbourne').time, '2026-12-07 09:00:00', 'AEDT is UTC+11');
  assert.equal(entryTime('20260606T230000Z', 'Australia/Melbourne').time, '2026-06-07 09:00:00', 'AEST is UTC+10');
  assert.equal(entryTime('20160901T160000Z', 'US/Pacific').time, '2016-09-01 09:00:00', 'the PDI\'s Network CAB entry, PDT');
  assert.equal(entryTime('20090912T070000Z', 'US/Pacific').time, '2009-09-12 00:00:00');
  assert.deepEqual(entryTime('20080707T080000', null), { time: '2008-07-07 08:00:00', zone: 'floating', stored: '20080707T080000' });
  assert.deepEqual(entryTime('20080707T080000Z', null), { time: '2008-07-07 08:00:00', zone: 'UTC', stored: '20080707T080000Z' });
  assert.equal(entryTime('20080707T080000Z', 'Not/AZone').zone, 'UTC');
  assert.deepEqual(entryTime('', 'GMT'), { time: null, zone: null, stored: '' });
});

test('entries list reads raw values by the schedule\'s raw sys_id and shows each time in its zone', async () => {
  const sdk = fixtureSdk();
  const data = await listEntries(sdk, 'Melbourne support');
  assert.deepEqual(sdk.calls.map(call => [call.table, call.params.get('sysparm_query'), call.params.get('sysparm_display_value')]), [
    ['cmn_schedule', 'name=Melbourne support^ORDERBYsys_id', 'false'],
    ['cmn_schedule_span', `schedule=${MEL}^ORDERBYstart_date_time^ORDERBYsys_id`, 'false'],
  ]);
  assert.equal(sdk.calls[1].params.get('sysparm_limit'), '201');
  assert.deepEqual(data.schedule, { sys_id: MEL, name: 'Melbourne support', time_zone: 'Australia/Melbourne' });
  const [plain, formSaved] = data.records;
  assert.equal(plain.start.time, '2026-12-07 09:00:00');
  assert.deepEqual([formSaved.start.time, formSaved.end.time, formSaved.start.stored], ['2026-12-07 09:00:00', '2026-12-07 17:00:00', '20261206T220000Z']);
  assert.deepEqual([formSaved.repeat, formSaved.every, formSaved.days, formSaved.until], ['weekly', 2, ['mon', 'wed', 'fri'], '2027-12-31']);
  assert.equal(plain.until, null);
  assert.match(formatEntries(data), /times in Australia\/Melbourne[\s\S]*Form-saved \[0+b\]: 2026-12-07 09:00:00 \(stored 20261206T220000Z\) to 2026-12-07 17:00:00 \(stored 20261207T060000Z\), repeats weekly every 2 on mon,wed,fri until 2027-12-31/);
  assert.match(formatEntries(await listEntries(fixtureSdk(), FLOAT)), /times in floating/);
});

test('entries list refuses a missing, ambiguous or malformed schedule and entries of another schedule', async () => {
  await assert.rejects(listEntries(fixtureSdk(), 'Nope'), /schedule not found: Nope/);
  await assert.rejects(listEntries(fixtureSdk(), 'Twin'), new RegExp(`More than one schedule is named Twin \\(${DUP1}, ${DUP2}\\)`));
  const odd = fixtureSdk();
  odd.listStrict = async (table) => table === 'cmn_schedule' ? [tables().cmn_schedule[0]] : [{ name: 'no sys_id', schedule: MEL }];
  await assert.rejects(listEntries(odd, MEL), { code: 'malformed_response' });
  const stray = fixtureSdk();
  stray.listStrict = async (table) => table === 'cmn_schedule' ? [tables().cmn_schedule[0]] : [span(13, FLOAT, 'Other', '20260101T000000', '20260101T010000')];
  await assert.rejects(listEntries(stray, MEL), /another schedule/);
  const sdk = fixtureSdk();
  for (const bad of ['', 'a^b', 'a\nb', undefined]) await assert.rejects(listEntries(sdk, bad), { code: 'usage_error' });
  assert.equal(sdk.calls.length, 0);
});

test('entry options become the stored wall-clock form, and every bad option is refused', () => {
  assert.deepEqual(entryPayload({ name: 'Weekdays', start: '2026-12-07 09:00', end: '2026-12-07T17:30:15', repeat: 'weekdays' }, { create: true }),
    { name: 'Weekdays', all_day: 'false', start_date_time: '20261207T090000', end_date_time: '20261207T173015', repeat_type: 'weekdays' });
  assert.deepEqual(entryPayload({ name: 'Xmas', start: '2026-12-25', allDay: true, type: 'exclude', repeat: 'yearly', until: '2030-12-31' }, { create: true }),
    { name: 'Xmas', all_day: 'true', start_date_time: '20261225T000000', end_date_time: '20261225T235959', type: 'exclude', repeat_type: 'yearly', repeat_until: '20301231' });
  assert.equal(entryPayload({ name: 'W', start: '2026-12-09 09:00', end: '2026-12-09 10:00', repeat: 'weekly' }, { create: true }).days_of_week, '3', 'a Wednesday start repeats on Wednesday');
  assert.equal(entryPayload({ name: 'W', start: '2026-12-13 09:00', end: '2026-12-13 10:00', repeat: 'weekly' }, { create: true }).days_of_week, '7', 'Sunday is 7');
  assert.equal(entryPayload({ name: 'W', start: '2026-12-07 09:00', end: '2026-12-07 10:00', repeat: 'weekly', days: 'fri,Mon,wed' }, { create: true }).days_of_week, '135');
  assert.deepEqual(entryPayload({ repeat: 'none', field: ['monthly_type=nth'] }, { create: false }), { repeat_type: '', monthly_type: 'nth' });
  for (const [options, message, create = true] of [
    [{ start: '2026-12-07 09:00', end: '2026-12-07 10:00' }, /--name is required/],
    [{ name: 'x', end: '2026-12-07 10:00' }, /--start is required/],
    [{ name: 'x', start: '2026-12-07T09:00:00Z', end: '2026-12-07 10:00' }, /no Z or offset/],
    [{ name: 'x', start: '2026-12-07T09:00+11:00', end: '2026-12-07 10:00' }, /no Z or offset/],
    [{ name: 'x', start: '2026-02-30 09:00', end: '2026-03-01 10:00' }, /no Z or offset/],
    [{ name: 'x', start: '2026-12-07 24:00', end: '2026-12-07 10:00' }, /no Z or offset/],
    [{ name: 'x', start: '2026-12-07', end: '2026-12-08' }, /needs a time/],
    [{ name: 'x', start: '2026-12-07 09:00' }, /--end is required/],
    [{ name: 'x', start: '2026-12-07 09:00', allDay: true }, /is a date/],
    [{ name: 'x', start: '2026-12-07 10:00', end: '2026-12-07 10:00' }, /after --start/],
    [{ name: 'x', start: '2026-12-08', end: '2026-12-07', allDay: true }, /after --start/],
    [{ name: 'x', start: '2026-12-07 09:00', end: '2026-12-07 10:00', days: 'mon' }, /--repeat weekly/],
    [{ name: 'x', start: '2026-12-07 09:00', end: '2026-12-07 10:00', repeat: 'weekly', days: 'mon,funday' }, /comma-separated/],
    [{ name: 'x', start: '2026-12-07 09:00', end: '2026-12-07 10:00', repeat: 'fortnightly' }, /--repeat must be/],
    [{ name: 'x', start: '2026-12-07 09:00', end: '2026-12-07 10:00', every: 2 }, /goes with --repeat/],
    [{ name: 'x', start: '2026-12-07 09:00', end: '2026-12-07 10:00', repeat: 'daily', every: 0 }, /--every/],
    [{ name: 'x', start: '2026-12-07 09:00', end: '2026-12-07 10:00', until: '31/12/2027' }, /--until/],
    [{ name: 'x', start: '2026-12-07 09:00', end: '2026-12-07 10:00', showAs: 'away' }, /--show-as/],
    [{ name: 'x', start: '2026-12-07 09:00', end: '2026-12-07 10:00', field: ['start_date_time=20261207T090000Z'] }, /own option/],
    [{ name: 'x', start: '2026-12-07 09:00', end: '2026-12-07 10:00', field: ['schedule=' + MEL] }, /own option/],
    [{ name: 'x', start: '2026-12-07 09:00', end: '2026-12-07 10:00', field: ['=x'] }, /name=value/],
    [{ start: '2026-12-07 09:00' }, /together/, false],
    [{ end: '2026-12-07 09:00' }, /together/, false],
    [{ allDay: true }, /needs --start/, false],
    [{}, /Nothing to change/, false],
  ]) assert.throws(() => entryPayload(options, { create }), message, JSON.stringify(options));
});

test('add resolves the schedule, writes once with its raw sys_id and reads back; a refused entry sends nothing', async () => {
  const sdk = fixtureSdk();
  const data = await addEntry(sdk, 'Melbourne support', { name: 'Weekdays 9-5', start: '2026-12-07 09:00', end: '2026-12-07 17:00', repeat: 'weekdays' });
  assert.deepEqual(sdk.writes, [['create', 'cmn_schedule_span', { name: 'Weekdays 9-5', all_day: 'false', start_date_time: '20261207T090000', end_date_time: '20261207T170000', repeat_type: 'weekdays', schedule: MEL }]]);
  assert.deepEqual([data.entry.sys_id, data.entry.start.time, data.entry.start.zone], [id(99), '2026-12-07 09:00:00', 'Australia/Melbourne']);
  const refused = fixtureSdk();
  await assert.rejects(addEntry(refused, 'Melbourne support', { name: 'x', start: '2026-12-07T09:00Z', end: '2026-12-07 17:00' }), /no Z or offset/);
  await assert.rejects(addEntry(refused, 'Twin', { name: 'x', start: '2026-12-07 09:00', end: '2026-12-07 17:00' }), /More than one/);
  await assert.rejects(addEntry(refused, 'Nope', { name: 'x', start: '2026-12-07 09:00', end: '2026-12-07 17:00' }), /not found/);
  assert.equal(refused.writes.length, 0);
  assert.equal(refused.calls.length, 2, 'the bad time was refused before any request');
  for (const reply of [null, {}]) {
    const odd = fixtureSdk();
    odd.create = async () => reply;
    await assert.rejects(addEntry(odd, MEL, { name: 'x', start: '2026-12-07 09:00', end: '2026-12-07 17:00' }), /may or may not have happened/, JSON.stringify(reply));
  }
  const lost = fixtureSdk();
  lost.create = async (table, body) => ({ sys_id: id(98), ...body });
  await assert.rejects(addEntry(lost, MEL, { name: 'x', start: '2026-12-07 09:00', end: '2026-12-07 17:00' }), /could not be read back/);
  for (const saved of [{ start_date_time: '20261207T080000' }, { schedule: FLOAT }]) {
    const odd = fixtureSdk();
    const create = odd.create;
    odd.create = async (table, body) => Object.assign(await create(table, body), saved);
    await assert.rejects(addEntry(odd, MEL, { name: 'x', start: '2026-12-07 09:00', end: '2026-12-07 17:00' }), /reads back different (start_date_time|schedule)/, JSON.stringify(saved));
  }
});

test('update takes a sys_id, reads the entry and its schedule, then writes only the options given', async () => {
  const sdk = fixtureSdk();
  const data = await updateEntry(sdk, id(11), { start: '2026-12-07 08:30', end: '2026-12-07 17:30' });
  assert.deepEqual(sdk.calls.map(call => [call.table, call.params.get('sysparm_query')]), [['cmn_schedule_span', `sys_id=${id(11)}`], ['cmn_schedule', `sys_id=${MEL}`], ['cmn_schedule_span', `sys_id=${id(11)}`]]);
  assert.deepEqual(sdk.writes, [['update', 'cmn_schedule_span', id(11), { all_day: 'false', start_date_time: '20261207T083000', end_date_time: '20261207T173000' }]]);
  assert.deepEqual([data.entry.start.time, data.entry.start.zone, data.entry.repeat], ['2026-12-07 08:30:00', 'Australia/Melbourne', 'weekly']);
  const refused = fixtureSdk();
  await assert.rejects(updateEntry(refused, 'Weekdays 9-5', { name: 'y' }), /sys_id/);
  await assert.rejects(updateEntry(refused, id(11), { start: '2026-12-07 08:30' }), /together/);
  assert.equal(refused.calls.length + refused.writes.length, 0);
  await assert.rejects(updateEntry(refused, id(77), { name: 'y' }), /schedule entry not found/);
  assert.equal(refused.writes.length, 0);
});

test('a schedule time zone must be in the instance\'s list, spelled exactly; empty is floating', async () => {
  const sdk = fixtureSdk();
  await checkTimeZone(sdk, '');
  assert.equal(sdk.calls.length, 0);
  await checkTimeZone(sdk, 'Australia/Melbourne');
  assert.equal(sdk.calls[0].table, 'sys_choice');
  assert.equal(sdk.calls[0].params.get('sysparm_query'), 'name=sys_user^element=time_zone^value=Australia/Melbourne');
  await assert.rejects(checkTimeZone(sdk, 'australia/melbourne'), /did you mean Australia\/Melbourne\? Zone ids are case sensitive/);
  await assert.rejects(checkTimeZone(sdk, 'Mars/Olympus'), /not in the instance's time zone list/);
  await assert.rejects(checkTimeZone(sdk, 'Asia/Tokyo'), error => /inactive choice on this instance, and the platform would save the schedule as floating/.test(error.message) && /inactive=false/.test(error.hint));
  await assert.rejects(checkTimeZone(sdk, 'GMT^ORvalue=x'), /zone id/);
});

test('schedules create and update check time_zone before writing', async () => {
  const commands = captureCommands(schedulesCmd(fn => fn));
  let sdk;
  const run = async (verb, field) => {
    sdk = fixtureSdk();
    sdk.get = sdk.list = async () => [tables().cmn_schedule[0]];
    await commands.find(c => c.command.startsWith(verb)).handler({ identifier: MEL, identifierField: 'sys_id', field }, { sdk, ok: () => {}, getEffectiveInstance: () => 'https://fixture.invalid' });
    return sdk.writes;
  };
  await assert.rejects(run('create', ['name=Melbourne', 'time_zone=Melbourne']), /not in the instance's time zone list/);
  assert.equal(sdk.writes.length, 0);
  await assert.rejects(run('update', ['time_zone=australia/melbourne']), /case sensitive/);
  assert.equal(sdk.writes.length, 0);
  await assert.rejects(run('create', ['name=Tokyo', 'time_zone=Asia/Tokyo']), /inactive choice/);
  assert.equal(sdk.writes.length, 0);
  assert.deepEqual(await run('create', ['name=Melbourne', 'time_zone=Australia/Melbourne']), [['create', 'cmn_schedule', { name: 'Melbourne', time_zone: 'Australia/Melbourne' }]]);
  assert.deepEqual(await run('create', ['name=Anywhere', 'time_zone=']), [['create', 'cmn_schedule', { name: 'Anywhere', time_zone: '' }]]);
  assert.ok(commands.some(c => c.command === 'entries'));
});

test('entry writes are mutations without capture context; schedule writes keep it', () => {
  for (const verb of ['add', 'update']) {
    assert.equal(isMutationCommand({ _: ['schedules', 'entries', verb] }), true, verb);
    assert.equal(needsMutationContext({ _: ['schedules', 'entries', verb] }), false, verb);
  }
  assert.equal(isMutationCommand({ _: ['schedules', 'entries', 'list'] }), false);
  assert.equal(needsMutationContext({ _: ['schedules', 'create'] }), true);
});

test('real CLI: entries on JSON, --get, human output, a writable add, and zero writes on refusal or a read-only profile', async () => {
  const calls = [];
  const store = fixtureSdk();
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push({ method: req.method, pathname: url.pathname });
    res.setHeader('Content-Type', 'application/json');
    const table = url.pathname.split('/')[4];
    if (req.method === 'POST' && table === 'cmn_schedule_span') return res.end(JSON.stringify({ result: await store.create(table, JSON.parse(body)) }));
    if (!url.pathname.startsWith('/api/now/table/')) return res.end(JSON.stringify({ result: [] }));
    res.end(JSON.stringify({ result: await store.listStrict(table, url.searchParams) }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-schedules-'));
  fs.mkdirSync(path.join(dir, 'servicenow'));
  const instance = `http://127.0.0.1:${server.address().port}`;
  fs.writeFileSync(path.join(dir, 'servicenow/config.json'), JSON.stringify({ default_profile: 'ro', profiles: { ro: { instance_url: instance, auth_method: 'basic', read_only: true }, rw: { instance_url: instance, auth_method: 'basic', read_only: false } } }));
  const env = loopbackFixtureEnv({ HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, JSN_DATA_HOME: path.join(dir, 'data'), SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1' });
  const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
  const execute = promisify(execFile);
  const run = args => execute(process.execPath, [...loopbackCredentialArgs, cli, ...args], { env, cwd: dir, timeout: 20000 });
  const writes = () => calls.filter(call => call.method !== 'GET' && call.pathname.startsWith('/api/now/table/')).length;
  try {
    const listed = JSON.parse((await run(['schedules', 'entries', 'list', 'Melbourne support', '--json'])).stdout);
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.data.records.map(e => e.start.time), ['2026-12-07 09:00:00', '2026-12-07 09:00:00']);
    assert.equal(JSON.parse((await run(['schedules', 'entries', 'list', MEL, '--get', 'data.records.1.start.stored'])).stdout), '20261206T220000Z');
    assert.match((await run(['schedules', 'entries', 'list', 'Melbourne support', '--format', 'styled'])).stdout, /Entries on Melbourne support .* times in Australia\/Melbourne/);
    const added = JSON.parse((await run(['--profile', 'rw', 'schedules', 'entries', 'add', 'Melbourne support', '--name', 'Weekdays', '--start', '2026-12-07 09:00', '--end', '2026-12-07 17:00', '--repeat', 'weekdays', '--json'])).stdout);
    assert.deepEqual([added.ok, added.data.entry.start.time, added.data.entry.start.stored], [true, '2026-12-07 09:00:00', '20261207T090000']);
    assert.equal(writes(), 1);
    const before = calls.filter(call => call.pathname.startsWith('/api/now/table/')).length;
    for (const args of [['entries', 'add', 'Melbourne support', '--name', 'x', '--start', '2026-12-07T09:00Z', '--end', '2026-12-07 17:00'], ['entries', 'add', 'Melbourne support', '--typo'],
      ['entries', 'update', 'Weekdays', '--name', 'y'], ['entries', 'add', 'Melbourne support', '--name', 'x', '--start', '2026-12-07 09:00', '--end', '2026-12-07 17:00', '--repeat', 'fortnightly']]) {
      await assert.rejects(run(['--profile', 'rw', 'schedules', ...args, '--json']), undefined, JSON.stringify(args));
    }
    assert.equal(calls.filter(call => call.pathname.startsWith('/api/now/table/')).length, before, 'refused before any table request');
    await assert.rejects(run(['schedules', 'entries', 'add', 'Melbourne support', '--name', 'x', '--start', '2026-12-07 09:00', '--end', '2026-12-07 17:00', '--json']), error => /read-only/i.test(error.stdout + error.stderr));
    assert.equal(writes(), 1);
    const help = (await run(['schedules', '--help'])).stdout;
    assert.match(help, /entries/);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
