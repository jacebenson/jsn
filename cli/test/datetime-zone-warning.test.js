import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Rows as ServiceNow returns them for sysparm_display_value=all: date-time display values are in the
// signed-in user's zone (Pacific here), raw values are UTC.
const ROWS = {
  pacific: [
    { sys_id: { value: 'a1', display_value: 'a1' }, fieldname: { value: 'start_condition', display_value: 'Start condition' },
      sys_created_on: { value: '2026-12-06 03:25:08', display_value: '2026-12-05 19:25:08' } },
    { sys_id: { value: 'a2', display_value: 'a2' }, fieldname: { value: 'name', display_value: 'Name' },
      sys_created_on: { value: '2026-07-01 12:00:00', display_value: '2026-07-01 05:00:00' } },
  ],
  utc: [{ sys_id: { value: 'b1', display_value: 'b1' }, fieldname: { value: 'name', display_value: 'Name' },
    sys_created_on: { value: '2026-12-06 03:25:08', display_value: '2026-12-06 03:25:08' } }],
  // A duration's raw value looks like a date-time; its display value is not one.
  duration: [{ sys_id: { value: 'c1', display_value: 'c1' }, fieldname: { value: 'name', display_value: 'Name' },
    sys_created_on: { value: '1970-01-01 02:00:00', display_value: '2 Hours' } }],
  // A user date format jsn does not parse still shows a clock that differs from UTC.
  dotted: [{ sys_id: { value: 'd1', display_value: 'd1' }, fieldname: { value: 'name', display_value: 'Name' },
    sys_created_on: { value: '2026-12-06 03:25:08', display_value: '05.12.2026 19:25:08' } }],
};

function cli(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-zone-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const preload = path.join(directory, 'fixture.mjs');
  const env = { ...process.env, HOME: directory, XDG_CONFIG_HOME: directory, XDG_CACHE_HOME: directory,
    SERVICENOW_INSTANCE_URL: '', SERVICENOW_FORMAT: '', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1',
    JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1' };
  return (rows, args) => {
    fs.writeFileSync(preload, `
      import { AuthManager } from ${JSON.stringify(new URL('../src/auth.js', import.meta.url).href)};
      AuthManager.prototype.createProfileProvider = () => ({ getCredentials: async () => ({ auth_method: 'gck', access_token: 'fixture' }) });
      const rows = ${JSON.stringify(rows)};
      const pick = { all: cell => cell, false: cell => cell.value, true: cell => cell.display_value };
      globalThis.fetch = async req => {
        const url = new URL(req.url);
        if (req.method !== 'GET' || url.origin !== 'https://fixture.example.test') throw new Error('Unexpected request');
        if (!url.pathname.startsWith('/api/now/table/')) throw new Error('Unexpected path ' + url.pathname);
        const mode = pick[url.searchParams.get('sysparm_display_value') ?? 'false'];
        return Response.json({ result: rows.map(row => Object.fromEntries(Object.entries(row).map(([k, cell]) => [k, mode(cell)]))) });
      };
    `);
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href,
      fileURLToPath(new URL('../bin/jsn.js', import.meta.url)), ...args, '--instance', 'https://fixture.example.test'],
    { env, cwd: directory, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result;
  };
}

const RECORDS = ['records', 'list', '--table', 'sys_audit', '--columns', 'fieldname,sys_created_on', '--no-count'];
const PACIFIC = 'Date-times (sys_created_on) are display values in the user\'s time zone (UTC-08:00, UTC-07:00), not UTC. Pass --display-values raw for UTC.';

test('records list names the zone of display date-times in JSON warnings and keeps CSV stdout pure', t => {
  const run = cli(t);
  const json = JSON.parse(run(ROWS.pacific, [...RECORDS, '--json']).stdout);
  assert.deepEqual(json.data.warnings, [PACIFIC]);
  assert.equal(json.data.records[0].sys_created_on, '2026-12-05 19:25:08');
  const csv = run(ROWS.pacific, [...RECORDS, '--csv']);
  assert.equal(csv.stdout, 'sys_id,fieldname,sys_created_on\na1,Start condition,2026-12-05 19:25:08\na2,Name,2026-07-01 05:00:00\n');
  assert.equal(csv.stderr, `Warning: ${PACIFIC}\n`);
  assert.equal(JSON.parse(run(ROWS.pacific, [...RECORDS, '--display-values', 'both', '--json']).stdout).data.warnings[0], PACIFIC);
});

test('raw, UTC and duration values carry no zone warning', t => {
  const run = cli(t);
  for (const [rows, flags] of [[ROWS.pacific, ['--display-values', 'raw']], [ROWS.utc, []], [ROWS.duration, []]]) {
    const result = run(rows, [...RECORDS, ...flags, '--json']);
    assert.equal(JSON.parse(result.stdout).data.warnings, undefined, JSON.stringify(flags));
    assert.equal(run(rows, [...RECORDS, ...flags, '--csv']).stderr, '');
  }
  assert.equal(JSON.parse(run(ROWS.pacific, [...RECORDS, '--display-values', 'raw', '--json']).stdout).data.records[0].sys_created_on, '2026-12-06 03:25:08');
});

test('a date format jsn cannot read still says the values are not UTC', t => {
  const run = cli(t);
  assert.deepEqual(JSON.parse(run(ROWS.dotted, [...RECORDS, '--json']).stdout).data.warnings,
    ['Date-times (sys_created_on) are display values in the user\'s time zone, not UTC. Pass --display-values raw for UTC.']);
});

test('logs, ticket and table-family lists carry the same warning', t => {
  const run = cli(t);
  const logs = JSON.parse(run(ROWS.pacific, ['logs', 'list', '--columns', 'fieldname,sys_created_on', '--json']).stdout);
  assert.deepEqual(logs.data.warnings, [PACIFIC.replace('Pass --display-values raw for UTC.', 'For UTC: jsn records list --table syslog --query ORDERBYDESCsys_created_on --columns fieldname,sys_created_on --limit 50 --display-values raw')]);
  const since = JSON.parse(run(ROWS.pacific, ['logs', 'list', '--since', '2026-12-06 03:00:00', '--query', 'level=2', '--limit', '5', '--columns', 'fieldname,sys_created_on', '--json']).stdout);
  assert.match(since.data.warnings[0], / For UTC: jsn records list --table syslog --query 'sys_created_on>=2026-12-06 03:00:00\^level=2\^ORDERBYDESCsys_created_on' --columns fieldname,sys_created_on --limit 5 --display-values raw$/);
  const incidents = JSON.parse(run(ROWS.pacific, ['incidents', 'list', '--columns', 'fieldname,sys_created_on', '--json']).stdout);
  assert.deepEqual(incidents.data.warnings, [PACIFIC]);
  // A cut list's own warning stays out of CSV stderr, which already has the pagination notice.
  assert.equal(run(ROWS.pacific, ['includes', 'list', '--limit', '1', '--columns', 'fieldname,sys_created_on', '--csv']).stderr,
    `CSV pagination: returned 1 records; total unknown; more available.\nWarning: ${PACIFIC.replace('(UTC-08:00, UTC-07:00)', '(UTC-08:00)')}\n`);
  for (const family of [['includes', 'list'], ['tickets', 'list'], ['cases', 'list']]) {
    assert.deepEqual(JSON.parse(run(ROWS.pacific, [...family, '--columns', 'fieldname,sys_created_on', '--json']).stdout).data.warnings, [PACIFIC], family[0]);
  }
});

test('help says listed date-times are in the user\'s zone without changing what find ranks', t => {
  const run = cli(t);
  assert.match(run([], ['records', 'list', '--help']).stdout, /Date-times print in the user's time zone \(a warning names the offset\); --display-values raw prints them in UTC\./);
  assert.match(run([], ['logs', 'list', '--help']).stdout, /Listed times are in the user's time zone, and --since takes UTC/);
  // Option help is searched by find; a note on the shared --display-values option would outrank every real match.
  for (const words of ['time zone', 'utc']) {
    const found = JSON.parse(run([], ['find', words, '--json']).stdout).data.results.map(result => result.invocation);
    assert.ok(!found.some(invocation => invocation.includes('--display-values')), found.join('; '));
  }
});
