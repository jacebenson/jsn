import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { credKey } from '../src/auth/credential-store.js';
import { updateSetsCmd } from '../src/commands/updatesets.js';
import { scopesCmd } from '../src/commands/scopes.js';
import { isMutationCommand } from '../src/mutations.js';
import { yargs } from '../src/cli-adapter.js';
import { buildCLI } from '../src/cli.js';
import { discoverCmd, rankedDiscoveries } from '../src/commands/find.js';
import { authCmd } from '../src/commands/auth.js';

const execute = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
const SCOPE = 'a'.repeat(32), SET = 'b'.repeat(32), OTHER = 'c'.repeat(32), USER = 'd'.repeat(32);

function fixture(state = {}, session = {}) {
  const s = { scope: 'x_fixture', setName: 'Feature', setState: 'in progress', setApp: SCOPE, sessionApp: SCOPE, sessionSet: SET, setPreference: true, ...state };
  const calls = [];
  let output;
  const sdk = {
    baseURL: 'https://fixture.invalid',
    async list(table, params) {
      calls.push({ method: 'GET', table, query: params.get('sysparm_query') });
      if (table === 'sys_user') return [{ sys_id: USER, user_name: 'fixture-user' }];
      if (table === 'sys_user_preference') {
        const scopeRow = params.get('sysparm_query').includes('apps.current_app');
        return scopeRow || s.setPreference ? [{ value: scopeRow ? (s.scope === 'global' ? 'global' : SCOPE) : SET, user: USER }] : [];
      }
      return [];
    },
    async get(table, id) {
      calls.push({ method: 'GET', table, id });
      if (table === 'sys_scope') return { sys_id: id, scope: s.scope };
      if (table === 'sys_update_set') return { sys_id: id, name: s.setName, state: s.setState, application: s.setApp };
      return null;
    },
    async request(endpoint, options = {}) {
      calls.push({ method: options.method, picker: endpoint.split('/').at(-1) });
      if (s.pickerError) throw new Error(s.pickerError);
      if (endpoint.endsWith('/application')) return { result: { current: s.sessionApp } };
      return { result: { current: { sysId: s.sessionSet, name: s.setName } } };
    },
    async create(table) { calls.push({ method: 'POST', table }); },
    async update(table) { calls.push({ method: 'PATCH', table }); },
  };
  const app = { sdk, session, requireInstance() {}, ok(data, options) { output = { data, ...options }; } };
  const handlerOf = (factory) => {
    const commands = [];
    const y = { epilogue: () => y, command: (value) => { commands.push(value); return y; } };
    factory(fn => fn).builder(y);
    return commands.find(value => value.command === 'current').handler;
  };
  return {
    calls, output: () => output,
    run: (factory = updateSetsCmd) => handlerOf(factory)({}, app),
  };
}

const writes = calls => calls.filter(call => call.method !== 'GET');

test('updatesets current and scopes current read the selection without writing, and never offer flags to copy', async () => {
  for (const factory of [updateSetsCmd, scopesCmd]) {
    const f = fixture();
    await f.run(factory);
    const { data, summary } = f.output();
    assert.equal(data.scope, 'x_fixture');
    assert.equal(data.scope_sys_id, SCOPE);
    assert.deepEqual(data.update_set, { name: 'Feature', sys_id: SET, state: 'in progress', application: SCOPE });
    assert.equal(data.user, 'fixture-user');
    assert.equal(data.writes_ready, true);
    assert.equal(data.approval_required, false);
    assert.deepEqual(data.problems, []);
    assert.equal(Object.hasOwn(data, 'expect_flags'), false);
    assert.equal(summary, 'Scope x_fixture; update set "Feature" (in progress)');
    assert.match(data._formatted, /^Scope: {6}x_fixture \(a{32}\)\nUpdate set: Feature \(b{32}\), in progress\nUser: {7}fixture-user\nWrites: {5}The context check passes when --expect-scope and --expect-update-set from the task name this selection\.$/);
    assert.equal(Object.keys(data).includes('_formatted'), false);
    assert.deepEqual(writes(f.calls), []);
  }
  assert.equal(isMutationCommand({ _: ['updatesets', 'current'] }), false);
  assert.equal(isMutationCommand({ _: ['scopes', 'current'] }), false);
});

test('a selection the write guard would refuse is reported with the reason, never as ready', async () => {
  for (const [label, state, reason, { session = {}, exitCode, approval = false, fix = true } = {}] of [
    ['complete set', { setState: 'complete' }, /^Selected capture update set is not in progress\.$/],
    ['set in another application', { setApp: OTHER }, /^Selected scope and update set belong to different applications\.$/],
    ['session on another set', { sessionSet: OTHER }, /^Effective session context differs from the selected preferences\.$/],
    ['Global + Default', { scope: 'global', setName: 'Default', setApp: 'global', sessionApp: 'global' }, /^Mutation in Global scope \+ Default update set requires explicit approval/, { approval: true }],
    ['read-only profile', {}, /^Profile "ro" is read-only\. Mutations are blocked\.$/, { session: { readOnly: true, profileName: 'ro' }, fix: false }],
    ['session unreadable', { pickerError: 'HTTP 403' }, /^The session picker could not be read \(HTTP 403\)/, { exitCode: 1, fix: false }],
  ]) {
    const f = fixture(state, session);
    process.exitCode = undefined;
    try { await f.run(); } finally { assert.equal(process.exitCode, exitCode, label); process.exitCode = undefined; }
    const { data } = f.output();
    assert.equal(data.writes_ready, false, label);
    assert.equal(data.approval_required, approval, label);
    assert.equal(data.problems.length, 1, label);
    assert.match(data.problems[0], reason, label);
    assert.match(data._formatted, /Writes: {5}Refused: /, label);
    assert.equal(/jsn updatesets set "<name>"/.test(data._formatted), fix, label);
    assert.deepEqual(writes(f.calls), [], label);
  }
});

test('no saved update set fails with the command that selects one, and writes nothing', async () => {
  const f = fixture({ setPreference: false });
  await assert.rejects(f.run(), error => {
    assert.match(error.message, /No update set is selected for fixture-user/);
    assert.match(error.hint, /jsn updatesets set/);
    return true;
  });
  assert.equal(f.output(), undefined);
  assert.deepEqual(writes(f.calls), []);
});

test('find reaches updatesets current after auth status --context, and offers partial matches only when no command matches the whole search', async () => {
  const registry = yargs().option('json', { type: 'boolean' }).command(authCmd(fn => fn)).command(updateSetsCmd(fn => fn)).command(scopesCmd(fn => fn)).commandRegistry({ details: true });
  const invocations = query => rankedDiscoveries(registry, { query }).map(result => result.invocation);
  assert.deepEqual(invocations('current update set').slice(0, 2), ['jsn auth status --context --json', 'jsn updatesets current']);
  assert.equal(invocations('which update set am I in')[0], 'jsn updatesets current');
  assert.ok(invocations('current scope').includes('jsn scopes current'));

  const every = buildCLI().commandRegistry({ details: true });
  // A table keeps the search off PATH, where the real machine's extensions live.
  const find = async (query, table) => {
    let output;
    await discoverCmd(fn => fn, () => every).handler({ query: query.split(' '), table }, { ok: (data, options) => { output = { ...data, ...options }; } });
    return output;
  };
  for (const [query, within, invocation, matched] of [
    ['switch current update set', 3, 'jsn updatesets set', ['current', 'update', 'set']],
    ['change field map coalesce', 1, 'jsn import maps <target>', ['field', 'map', 'coalesce']],
    ['import scheduled', 1, 'jsn import --help', ['import']],
    ['list acl for table', 1, 'jsn acls list', ['list', 'acl']],
    ['department cmn_department list', 1, 'jsn records list --table cmn_department', ['cmn_department', 'list']],
    ['weekly department import scheduled import set', 3, 'jsn import --help', ['import', 'set']],
    ['zorp capture context', 1, 'jsn auth status --context --json', ['capture', 'context']],
    ['sysauto_script list', 1, 'jsn scheduledjobs list', ['sysauto_script', 'list']],
  ]) {
    const rows = rankedDiscoveries(every, { query });
    assert.ok(rows.length <= 5 && rows.every(row => row.match === 'partial'), query);
    assert.deepEqual(rows.slice(0, within).find(row => row.invocation === invocation)?.matched, matched, query);
  }
  // No match at all, common words only, one known word in three, and an unknown table name with no action to run on it.
  for (const query of ['zorp blimfark', 'zorp blimfark incident', "zorp blimfark's incident", 'zorp x', 'make me a sandwich', 'zorp blimfark list', 'create zorp', 'zorp_blimfark', 'zorp_one blim_two', 'how can it zorp']) assert.deepEqual(rankedDiscoveries(every, { query }), [], query);
  const demo = { name: 'demo', describe: { describe: 'Demo', keywords: ['blimfark', 'u_blim_feed'], commands: [{ invocation: 'jsn demo ping', description: 'Reach a host' }] } };
  assert.deepEqual(rankedDiscoveries(every, { query: 'zorp blimfark', extensions: [demo] }).map(row => [row.invocation, row.match, row.matched]), [['jsn demo ping', 'partial', ['blimfark']]]);
  assert.deepEqual(rankedDiscoveries(every, { query: 'nightly u_blim_feed', extensions: [demo] }).map(row => row.matched), [['u_blim_feed']]);
  // An unknown name may be a field or a property as well as a table: the command named in the search still leads, and no write is offered on it.
  for (const [query, first] of [['update incident u_zorp_score', 'jsn incidents update <number>'], ['delete property x_zorp_debug', 'jsn properties delete <identifier>']]) {
    const rows = rankedDiscoveries(every, { query });
    assert.equal(rows[0]?.invocation, first, query);
    assert.equal(rows.some(row => row.args.includes(query.split(' ').at(-1))), false, query);
  }
  assert.equal(rankedDiscoveries(every, { query: 'list incident u_zorp_score' })[0]?.invocation, 'jsn incidents list');
  const full = rankedDiscoveries(every, { query: 'export update set xml' });
  assert.deepEqual(full.map(row => [row.invocation, row.match, 'matched' in row]), [['jsn updatesets export <name>', 'action', false]]);

  const incidents = await find('zorp incident', 'incident');
  assert.ok(incidents.results.length && incidents.results.every(row => row.match === 'partial' && row.args[0] === 'incidents'));
  assert.match(incidents._formatted, /^Partial matches: no command matches the whole search/);
  assert.match(incidents._formatted, /; matches: incident$/m);
  assert.match(incidents.summary, /^\d partial match\(es\), as no command matches the whole search; 0 legacy matching command\(s\)/);
  for (const query of ['zorp blimfark', 'import scheduled']) {
    const none = await find(query, 'incident');
    assert.deepEqual([none.results, none._formatted.startsWith('No registered matches.')], [[], true], query);
  }
});

test('find keeps visible option tokens and aliases in binding order when hidden or later options claim them', async () => {
  const cli = yargs()
    .option('shared', { type: 'string', alias: 's', describe: 'Global shared' })
    .command({
      command: 'probe [mode]',
      describe: 'Probe visible options',
      builder: y => y
        .option('visible', { type: 'string', alias: ['v', 'shared'], describe: 'Visible option alpha' })
        .option('secret', { type: 'string', hidden: true, alias: 'v', describe: 'Secret option' })
        .option('other', { type: 'string', alias: ['o', 'x'], describe: 'Other option beta' }),
    })
    .command({
      command: 'required-probe',
      describe: 'Hidden required probe',
      builder: y => y.option('token', { type: 'string', hidden: true, demandOption: true, describe: 'Required hidden token' }),
    });
  const registry = cli.commandRegistry({ details: true });
  const [probe, required] = ['probe', 'required-probe'].map(name => registry.entries.find(entry => entry.path[0] === name));
  assert.deepEqual(probe.options.map(({ name, token, alias }) => [name, token, alias]), [
    ['visible', 'visible', ['shared']],
    ['shared', 's', ['s']],
    ['other', 'other', ['o', 'x']],
  ]);
  assert.equal(probe.hiddenRequired, false);
  assert.deepEqual(required.options.map(({ name, token, alias }) => [name, token, alias]), [['shared', 'shared', ['s']]]);
  assert.equal(required.hiddenRequired, true);

  const find = async query => {
    let output;
    await discoverCmd(fn => fn, () => registry).handler({ query: query.split(' '), table: undefined }, { ok: (data, options) => { output = { ...data, ...options }; } });
    return output;
  };
  assert.equal((await find('alpha')).results[0]?.invocation, 'jsn probe --visible <visible>');
  assert.equal((await find('beta')).results[0]?.invocation, 'jsn probe --other <other>');
  assert.equal((await find('Hidden required probe')).results.some(row => row.args?.[0] === 'required-probe'), false);
});

test('real CLI: updatesets current runs on a read-only profile, prints JSON and text, and rejects extra arguments', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jsn-current-'));
  const requests = [];
  const server = http.createServer(async (req, res) => {
    for await (const _ of req);
    const url = new URL(req.url, 'http://fixture.invalid');
    requests.push({ method: req.method, path: url.pathname });
    res.setHeader('Content-Type', 'application/json');
    const send = result => res.end(JSON.stringify({ result }));
    if (url.pathname === '/angular.do') return send({});
    if (url.pathname.endsWith('/concoursepicker/application')) return send({ current: SCOPE });
    if (url.pathname.endsWith('/concoursepicker/updateset')) return send({ current: { sysId: SET } });
    const [table, id] = url.pathname.split('/').slice(4);
    const query = url.searchParams.get('sysparm_query') || '';
    if (table === 'sys_user') return send([{ sys_id: USER, user_name: 'fixture-user' }]);
    if (table === 'sys_user_preference') return send([{ value: query.includes('apps.current_app') ? SCOPE : SET, user: USER }]);
    if (table === 'sys_scope' && id) return send({ sys_id: SCOPE, scope: 'x_fixture' });
    if (table === 'sys_update_set' && id) return send({ sys_id: SET, name: 'My Feature', state: 'in progress', application: SCOPE });
    res.statusCode = 500; res.end('{}');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await fs.rm(dir, { recursive: true, force: true }); });
  const instance = `http://127.0.0.1:${server.address().port}`;
  await fs.mkdir(path.join(dir, 'servicenow', 'credentials'), { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(dir, 'servicenow', 'config.json'), JSON.stringify({ default_profile: 'fixture', profiles: { fixture: { instance_url: instance, username: 'fixture-user', auth_method: 'basic', read_only: true } } }));
  await fs.writeFile(path.join(dir, 'servicenow', 'credentials', `${credKey(instance, 'fixture-user')}.json`), JSON.stringify({ auth_method: 'basic', username: 'fixture-user', password: 'fixture-password' }), { mode: 0o600 });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(SN_|SERVICENOW_|JSN_ALWAYS_WARM)/i.test(key)));
  Object.assign(env, { HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, PATH: '', JSN_ALLOW_PLAINTEXT_CREDENTIAL_STORAGE: '1', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_PROMPTS: '1' });
  const run = async (args) => {
    try { return { ...await execute(process.execPath, [cli, ...args, '--profile', 'fixture'], { cwd: dir, env, timeout: 15000 }), code: 0 }; }
    catch (error) { return error; }
  };
  const json = await run(['updatesets', 'current', '--json']);
  assert.equal(json.code, 0, json.stdout + json.stderr);
  const { data } = JSON.parse(json.stdout);
  assert.equal(data.scope, 'x_fixture');
  assert.deepEqual(data.update_set, { name: 'My Feature', sys_id: SET, state: 'in progress', application: SCOPE });
  assert.deepEqual(data.problems, ['Profile "fixture" is read-only. Mutations are blocked.']);
  const text = await run(['scopes', 'current', '--styled']);
  assert.equal(text.code, 0, text.stdout + text.stderr);
  assert.match(text.stdout, /Update set: My Feature \(b{32}\), in progress/);
  assert.match(text.stdout, /Writes: {5}Refused: Profile "fixture" is read-only/);
  const extra = await run(['updatesets', 'current', 'Feature', '--json']);
  assert.notEqual(extra.code, 0);
  assert.equal(JSON.parse(extra.stdout).ok, false);
  assert.deepEqual(requests.filter(r => !['GET', 'HEAD'].includes(r.method) && r.path !== '/angular.do'), []);
});
