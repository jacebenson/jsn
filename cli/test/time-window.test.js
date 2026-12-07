import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { timeClause } from '../src/time-window.js';

// Records every request the CLI sends and answers each with an empty page or a zero count.
function cli(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-time-window-'));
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
      if (url.pathname.startsWith('/api/now/stats/')) return Response.json({ result: url.searchParams.has('sysparm_group_by') ? [] : { stats: { count: '0' } } });
      return Response.json({ result: [] });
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

const usage = option => `--${option} must be a relative window (e.g. 30m, 2h, 7d) or a UTC date/time (YYYY-MM-DD or "YYYY-MM-DD HH:MM:SS").`;

test('every command on the shared window refuses an impossible date before any request, in one text', t => {
  const run = cli(t);
  for (const [command, option] of [
    [['logs', 'list'], 'since'], [['events', 'list'], 'since'], [['events', 'backlog'], 'since'],
    [['email', 'queue'], 'since'], [['flows', 'executions'], 'since'], [['flows', 'executions'], 'until'],
  ]) {
    const label = `${command.join(' ')} --${option}`;
    const result = run([...command, `--${option}`, '2026-25-11', '--json']);
    assert.equal(result.status, 2, `${label}: ${result.stdout}${result.stderr}`);
    assert.equal(JSON.parse(result.stdout).error, `${usage(option)} 2026-25-11 is not a real date or time.`, label);
    assert.deepEqual(result.requests, [], label);
  }
  // A real date still reaches the instance unchanged.
  const good = run(['logs', 'list', '--since', '2028-02-29 23:59:59', '--json']);
  assert.equal(good.status, 0, good.stdout + good.stderr);
  assert.deepEqual(good.requests.map(request => request.query), ['sys_created_on>=2028-02-29 23:59:59^ORDERBYDESCsys_created_on']);
});

test('the calendar check refuses dates and times that do not exist and keeps every real one as typed', () => {
  for (const value of ['2026-02-29', '2026-02-30', '2026-04-31', '2026-00-10', '2026-12-00', '2026-13-01',
    '2026-12-06 24:00', '2026-12-06 10:60', '2026-12-06T10:30:60']) {
    for (const option of ['since', 'until']) {
      assert.throws(() => timeClause(value, option), err => err.code === 'usage_error' && err.message === `${usage(option)} ${value} is not a real date or time.`, `${option} ${value}`);
    }
  }
  assert.equal(timeClause('2028-02-29'), 'sys_created_on>=2028-02-29');
  assert.equal(timeClause('2028-02-29', 'until'), 'sys_created_on<=2028-02-29 23:59:59');
  assert.equal(timeClause('2026-12-31T23:59:59', 'until'), 'sys_created_on<=2026-12-31 23:59:59');
  assert.equal(timeClause('2026-12-06 00:00'), 'sys_created_on>=2026-12-06 00:00');
});
