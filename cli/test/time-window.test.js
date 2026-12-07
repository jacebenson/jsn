import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import yargs from '../src/cli-adapter.js';
import { timeClause } from '../src/time-window.js';
import { eventsCmd } from '../src/commands/events.js';
import { emailCmd } from '../src/commands/_simple.js';
import { flowsCmd } from '../src/commands/flows.js';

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

test('every command on the shared window refuses an impossible date before any request, in one text', async t => {
  const run = cli(t);
  const refused = run(['logs', 'list', '--since', '2026-25-11', '--json']);
  assert.equal(refused.status, 2, refused.stdout + refused.stderr);
  assert.equal(JSON.parse(refused.stdout).error, `${usage('since')} 2026-25-11 is not a real date or time.`);
  assert.deepEqual(refused.requests, []);
  // A real date still reaches the instance unchanged.
  const good = run(['logs', 'list', '--since', '2028-02-29 23:59:59', '--json']);
  assert.equal(good.status, 0, good.stdout + good.stderr);
  assert.deepEqual(good.requests.map(request => request.query), ['sys_created_on>=2028-02-29 23:59:59^ORDERBYDESCsys_created_on']);

  // The other four commands, in process, with an sdk that records any call.
  const calls = [];
  const sdk = new Proxy({}, { get: (_, name) => name === 'then' ? undefined : (...args) => { calls.push([name, ...args]); return Promise.resolve([]); } });
  const app = { requireInstance() {}, getEffectiveInstance: () => 'https://fixture.example.test', output: { getFormat: () => 'json', isInteractive: () => false }, sdk, ok() {} };
  for (const [command, register, option] of [
    [['events', 'list'], eventsCmd, 'since'], [['events', 'backlog'], eventsCmd, 'since'], [['email', 'queue'], emailCmd, 'since'],
    [['flows', 'executions'], flowsCmd, 'since'], [['flows', 'executions'], flowsCmd, 'until'],
  ]) {
    const parser = yargs([...command, `--${option}`, '2026-25-11']).command(register(fn => async argv => fn(argv, app)));
    await assert.rejects(() => parser.parse(), err => err.code === 'usage_error' && err.message === `${usage(option)} 2026-25-11 is not a real date or time.`, `${command.join(' ')} --${option}`);
  }
  assert.deepEqual(calls, []);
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
