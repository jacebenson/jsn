// Issue #933: a date-time passed to -f/--data goes to the Table API exactly as
// typed, and ServiceNow stores it as UTC, while every read prints the user's
// time zone. Nothing in the write's help or result said so, so a time copied
// from jsn's own output was written back shifted by the user's offset.
//
// Contract under test:
//   * every write command that takes -f/--data states the zone rule in its epilogue
//   * a payload carrying a zone-less date-time returns a warning naming the
//     field, and a payload without one does not
//   * the warning converts nothing: the request the CLI sends is unchanged
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';
import { recordsCmd } from '../src/commands/records.js';
import { ticketsCmd } from '../src/commands/tickets.js';
import { groupsCmd } from '../src/commands/groups.js';
import { usersCmd } from '../src/commands/users.js';
import { buildProfileCommand } from '../src/record-profiles.js';
import { captureCommands, findHandler } from './support/command-test-helpers.js';
import { makeApp } from './support/app-test-helpers.js';

const INC = '1'.repeat(32);
const WRITTEN = '2026-12-10 10:00:00';
const DISPLAYED = '2026-12-10 02:00:00';
const RULE = /stored exactly as given, as UTC/;

function appFor(record = {}) {
  const writes = [];
  const calls = [];
  const app = makeApp({ sdk: {
    list: async (table, params) => {
      const query = String(params.get('sysparm_query') || '');
      calls.push({ method: 'GET', table, query });
      // Every lookup in these handlers resolves one record by sys_id, number, name or user_name.
      if (!query) return [];
      return [{ sys_id: { value: INC, display_value: INC }, start_date: { value: WRITTEN, display_value: DISPLAYED }, ...record }];
    },
    create: async (table, body) => { writes.push({ method: 'POST', table, body }); return { sys_id: INC, ...body }; },
    update: async (table, id, body) => { writes.push({ method: 'PUT', id, body }); return { sys_id: id, ...body }; },
  } });
  return { app, writes, calls };
}

const warningsOf = result => result.app.lastOk?.opts?.meta?.warnings || [];

test('records create and update warn that a typed date-time is stored as UTC, and send it unchanged', async () => {
  const commands = captureCommands(recordsCmd(fn => fn));
  const create = appFor();
  await findHandler(commands, 'create')({ table: 'incident', field: [`start_date=${WRITTEN}`] }, create.app);
  assert.deepEqual(create.writes, [{ method: 'POST', table: 'incident', body: { start_date: WRITTEN } }]);
  const created = warningsOf(create);
  assert.equal(created.length, 1, JSON.stringify(created));
  assert.match(created[0], /start_date/);
  assert.match(created[0], /UTC/);

  const update = appFor();
  await findHandler(commands, 'update')({ table: 'incident', 'sys-id': INC, field: [`start_date=${WRITTEN}`] }, update.app);
  assert.deepEqual(update.writes, [{ method: 'PUT', id: INC, body: { start_date: WRITTEN } }]);
  assert.equal(warningsOf(update).length, 1);

  const control = appFor();
  await findHandler(commands, 'create')({ table: 'incident', field: ['short_description=Printer jammed'] }, control.app);
  assert.equal(warningsOf(control).length, 0, 'a payload with no date-time is not warned about');
});

test('the ticket and generic factories warn on a date-time, and a date-only value is not a date-time', async () => {
  const tickets = captureCommands(buildProfileCommand('changes', fn => fn));
  const change = appFor();
  await findHandler(tickets, 'update')({ number: 'CHG0000014', field: [`start_date=${WRITTEN}`] }, change.app);
  assert.match(warningsOf(change)[0] || '', /start_date/);

  const jobs = captureCommands(buildProfileCommand('scheduledjobs', fn => fn));
  const job = appFor();
  await findHandler(jobs, 'create')({ field: ['name=Nightly tidy', `run_time=${WRITTEN}`] }, job.app);
  assert.match(warningsOf(job)[0] || '', /run_time/);

  const dateOnly = appFor();
  await findHandler(jobs, 'create')({ field: ['name=Nightly tidy', 'run_time=2026-12-10'] }, dateOnly.app);
  assert.equal(warningsOf(dateOnly).length, 0, 'a date with no time has no zone to shift');
});

test('tickets, groups and users warn on the same payload shape', async () => {
  const cases = [
    [captureCommands(ticketsCmd(fn => fn)), 'update', { number: 'TASK0000001', field: [`due_date=${WRITTEN}`] }],
    [captureCommands(groupsCmd(fn => fn)), 'update', { identifier: 'Payroll', field: [`u_start=${WRITTEN}`] }],
    [captureCommands(usersCmd(fn => fn)), 'update', { identifier: 'abel.tuter', field: [`u_start=${WRITTEN}`] }],
  ];
  for (const [commands, verb, argv] of cases) {
    const f = appFor();
    await findHandler(commands, verb)(argv, f.app);
    assert.equal(warningsOf(f).length, 1, `${verb} ${JSON.stringify(argv)}`);
  }
});

test('every write command that takes -f or --data states the zone rule in its epilogue', () => {
  const epilogueOf = (commands, verb) => {
    const definition = commands.find(entry => String(entry.command).split(' ')[0] === verb);
    assert.ok(definition, `no ${verb} command`);
    const texts = [];
    const chain = {
      option: () => chain, positional: () => chain, check: () => chain, demandOption: () => chain,
      epilogue: text => { texts.push(typeof text === 'function' ? text({}) : text); return chain; },
    };
    definition.builder(chain);
    return texts.filter(Boolean).join('\n');
  };
  const families = {
    records: captureCommands(recordsCmd(fn => fn)),
    changes: captureCommands(buildProfileCommand('changes', fn => fn)),
    incidents: captureCommands(buildProfileCommand('incidents', fn => fn)),
    tasks: captureCommands(buildProfileCommand('tasks', fn => fn)),
    scheduledjobs: captureCommands(buildProfileCommand('scheduledjobs', fn => fn)),
    tickets: captureCommands(ticketsCmd(fn => fn)),
    groups: captureCommands(groupsCmd(fn => fn)),
    users: captureCommands(usersCmd(fn => fn)),
  };
  const missing = [];
  for (const [name, commands] of Object.entries(families)) {
    for (const verb of ['create', 'update']) {
      const text = epilogueOf(commands, verb);
      if (!RULE.test(text)) missing.push(`${name} ${verb}`);
    }
  }
  // records bulk takes -f/--data-file and writes through the same Table API.
  if (!RULE.test(epilogueOf(families.records, 'bulk'))) missing.push('records bulk');
  assert.deepEqual(missing, []);
});

test('a real write sends the typed date-time unchanged: same path, no query string, same body', async () => {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url, 'http://fixture.invalid');
      const text = chunks.length ? Buffer.concat(chunks).toString() : '';
      const body = req.headers['content-type']?.includes('application/json') && text ? JSON.parse(text) : text || null;
      requests.push({ method: req.method, path: url.pathname, search: url.search, body });
      const send = result => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ result })); };
      if (url.pathname === '/api/now/table/sys_db_object') {
        const name = /^name=(\w+)$/.exec(url.searchParams.get('sysparm_query') || '')?.[1];
        return send(name === 'incident' ? [{ sys_id: 'd'.repeat(32), name: 'incident', super_class: '', sys_scope: 'global', sys_package: 'global', sys_class_name: 'sys_db_object' }] : []);
      }
      const m = /^\/api\/now\/table\/incident(?:\/(\w+))?$/.exec(url.pathname);
      if (!m) return send([]);
      const row = { sys_id: INC, start_date: { value: WRITTEN, display_value: DISPLAYED }, short_description: 'Printer' };
      if (req.method === 'PUT') return send({ ...row, start_date: WRITTEN });
      return send(m[1] ? row : [row]);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-write-date-')));
  fs.mkdirSync(path.join(dir, 'servicenow'));
  fs.writeFileSync(path.join(dir, 'servicenow/config.json'), JSON.stringify({ default_profile: 'fixture', profiles: { fixture: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic' } } }));
  const env = loopbackFixtureEnv({ HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, JSN_DATA_HOME: path.join(dir, 'data'), SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1' });
  const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
  const run = args => new Promise(resolve => execFile(process.execPath, [...loopbackCredentialArgs, cli, ...args, '--json'], { env, cwd: dir, timeout: 20000 }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr })));
  try {
    const result = await run(['records', 'update', '--table', 'incident', '--sys-id', INC, '-f', `start_date=${WRITTEN}`]);
    assert.equal(result.code, 0, `exit ${result.code}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
    const put = requests.find(request => request.method === 'PUT');
    assert.ok(put, JSON.stringify(requests.map(({ method, path }) => `${method} ${path}`)));
    assert.equal(put.path, `/api/now/table/incident/${INC}`);
    assert.equal(put.search, '', 'no sysparm_input_display_value or any other query string');
    assert.deepEqual(put.body, { start_date: WRITTEN }, 'the value is sent exactly as typed, converted by nothing');
    const warnings = JSON.parse(result.stdout).meta?.warnings || [];
    assert.equal(warnings.length, 1, result.stdout);
    assert.match(warnings[0], /start_date.*UTC/);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
