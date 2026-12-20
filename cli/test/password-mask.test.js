// A password field's raw value is the password (password2) or its hash (password); ServiceNow masks
// only the display value. The fake instance below answers as it does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yargs from '../src/cli-adapter.js';
import { recordsCmd } from '../src/commands/records.js';
import { usersCmd } from '../src/commands/users.js';
import { groupsCmd } from '../src/commands/groups.js';
import { cmdbCmd } from '../src/commands/cmdb.js';
import { diffCmd } from '../src/commands/diff.js';
import { makeApp } from './support/app-test-helpers.js';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';

const ID = 'a'.repeat(32), OWNER = 'b'.repeat(32), EMPTY = 'c'.repeat(32);
const SECRET = 'Tr0ub4dor-plain', HASH = 'hash-of-a-password', TYPED = 'typed-by-the-user';
const TWO_WAY = '[hidden: password2]', ONE_WAY = '[hidden: password]';
const TABLE = 'x_acme_login';
const TYPES = { sys_id: 'GUID', name: 'string', owner: 'reference', pass_phrase_text: 'password2', door_code: 'password', stars: 'string' };
const ROW = { sys_id: ID, name: 'Gate', owner: OWNER, pass_phrase_text: SECRET, door_code: HASH, stars: '*****' };
const OTHER = 'other-instance-secret';
const SECRETS = new RegExp([SECRET, HASH, TYPED, OTHER].join('|'));
const TABLES = [TABLE, 'cmdb_ci', 'sys_user', 'sys_user_group'];

// The Table API in its three sysparm_display_value modes, over tables whose password fields have plain names.
function instance({ dictionary = true, tables = dictionary, keeps = true } = {}) {
  const rows = [{ ...ROW }, { ...ROW, sys_id: EMPTY, pass_phrase_text: '', door_code: '' }];
  const requests = [];
  // An unset password displays as asterisks too.
  const shown = (field, value) => (TYPES[field].startsWith('password') ? '**********' : field === 'owner' ? 'Abel Tuter' : value);
  const cell = (field, value, mode) => (mode === 'all' ? { value, display_value: shown(field, value) } : mode === 'true' ? shown(field, value) : value);
  const answer = (method, table, params, sent, id = ID) => {
    const query = params.get('sysparm_query') || '', mode = params.get('sysparm_display_value') || 'false';
    requests.push({ method, table });
    if ((table === 'sys_dictionary' && !dictionary) || (table === 'sys_db_object' && !tables)) throw Object.assign(new Error('denied'), { status: 403, code: 'forbidden' });
    const named = TABLES.find(name => new RegExp(`name(?:=|IN)${name}\\b`).test(query)) || TABLE;
    if (table === 'sys_db_object') return [{ sys_id: 'd'.repeat(32), name: named, super_class: '' }];
    if (table === 'sys_dictionary') return Object.entries(TYPES).map(([element, type], i) => ({ sys_id: String(i).repeat(32), name: named, element, internal_type: type, reference: type === 'reference' ? 'sys_user' : '' }));
    if (!TABLES.includes(table)) return [];
    if (method === 'POST') return { ...ROW, ...(keeps ? sent : {}) };
    const row = rows.find(row => row.sys_id === id);
    if (method === 'PUT') return { ...(keeps ? Object.assign(row, sent) : row) };
    const fields = params.get('sysparm_fields')?.split(',').filter(field => field in TYPES) || Object.keys(TYPES);
    const wanted = /sys_id(?:=|IN)([0-9a-f,]+)/.exec(query)?.[1].split(',');
    return rows.filter(row => !wanted || wanted.includes(row.sys_id)).map(row => Object.fromEntries(fields.map(field => [field, cell(field, row[field], mode)])));
  };
  const app = makeApp({ sdk: {
    list: async (table, params, { responseMetadata } = {}) => {
      const found = answer('GET', table, new URLSearchParams(params));
      if (responseMetadata) responseMetadata.total = found.length;
      return found;
    },
    aggregateCount: async () => 1,
    create: async (table, data) => answer('POST', table, new URLSearchParams(), data),
    update: async (table, id, data) => answer('PUT', table, new URLSearchParams(), data, id),
  } });
  const run = async (...args) => {
    const written = [], stderr = process.stderr.write, exitCode = process.exitCode, wrap = fn => argv => fn(argv, app);
    let error;
    app.lastOk = undefined;
    process.stderr.write = text => { written.push(String(text)); return true; };
    try {
      await yargs(args).command(recordsCmd(wrap)).command(usersCmd(wrap)).command(groupsCmd(wrap)).command(cmdbCmd(wrap))
        .fail((message, caught) => { throw caught || new Error(message); }).parse().catch(caught => { error = caught; });
    } finally { process.stderr.write = stderr; process.exitCode = exitCode; }
    const data = app.lastOk?.data;
    assert.doesNotMatch([JSON.stringify(app.lastOk), data?._formatted, error?.message, error?.hint, ...written].join('\n'), SECRETS, args.join(' '));
    return { error, data, stderr: written.join('') };
  };
  return { answer, requests, rows, run };
}

// The same instance behind the real CLI, for one read and one write.
async function withCli(fn) {
  const { answer } = instance();
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://fixture.invalid'), [, api, , , table] = url.pathname.split('/');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: api === 'api' && table ? answer(req.method, table, url.searchParams, body && JSON.parse(body)) : [] }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-password-mask-'));
  fs.mkdirSync(path.join(dir, 'servicenow'));
  fs.writeFileSync(path.join(dir, 'servicenow/config.json'), JSON.stringify({ default_profile: 'fixture', profiles: { fixture: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic', username: 'fixture' } } }));
  const env = loopbackFixtureEnv({ HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, JSN_DATA_HOME: path.join(dir, 'data'), SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1' });
  const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
  try {
    await fn(async (...args) => {
      const result = await new Promise(resolve => {
        execFile(process.execPath, [...loopbackCredentialArgs, cli, ...args], { env, cwd: dir, timeout: 20000 }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
      });
      assert.doesNotMatch(result.stdout + result.stderr, SECRETS);
      return result;
    });
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('no read or write prints a password: each display mode names the field type, a comparison still reports a difference, and printed mask text is refused before any write', async () => {
  const show = ['records', 'show', '--table', TABLE, '--sys-id', ID];
  {
    const { run, requests } = instance();
    const { _context, ...raw } = (await run(...show, '--display-values', 'raw')).data;
    assert.deepEqual(raw, { ...ROW, pass_phrase_text: TWO_WAY, door_code: ONE_WAY }, 'a raw read keeps its shape, and a text field of asterisks keeps its value');
    const both = (await run(...show, '--display-values', 'both')).data;
    assert.deepEqual([both.pass_phrase_text, both.door_code, both.owner, both.stars],
      [{ value: TWO_WAY, display_value: TWO_WAY }, { value: ONE_WAY, display_value: ONE_WAY }, { value: OWNER, display_value: 'Abel Tuter' }, { value: '*****', display_value: '*****' }]);
    const display = (await run(...show)).data;
    assert.deepEqual([display.pass_phrase_text, display.door_code, display.stars], [TWO_WAY, ONE_WAY, '*****']);

    const list = (await run('records', 'list', '--table', TABLE, '--columns', '*', '--display-values', 'raw')).data;
    assert.deepEqual(list.records.map(row => [row.sys_id, row.pass_phrase_text, row.door_code]), [[ID, TWO_WAY, ONE_WAY], [EMPTY, '', '']], 'an unset password reads as empty');

    const one = await run('records', 'show', '--table', TABLE, '--sys-id', ID, '--field', 'pass_phrase_text');
    assert.deepEqual([one.error.code, one.error.message], ['usage_error', `pass_phrase_text on this ${TABLE} record is a password field, so jsn does not print it: ${TWO_WAY}.`]);

    for (const command of [['users', 'list', '--columns', '*'], ['groups', 'list', '--columns', '*'], ['groups', 'show', ID, '--no-essential'], ['cmdb', 'list', '--columns', '*']]) {
      const { data } = await run(...command);
      const row = data.records?.[0] ?? data;
      assert.equal(row.pass_phrase_text?.display_value ?? row.pass_phrase_text, TWO_WAY, command.join(' '));
    }

    const before = requests.length;
    await run('records', 'show', '--table', TABLE, '--sys-id', ID, '--columns', 'name,owner', '--display-values', 'raw');
    assert.deepEqual(requests.slice(before).map(call => call.table).filter(Boolean), [TABLE], 'a record with no password costs no dictionary read');
  }
  // The dictionary read is refused: the type is not known, and the value is still never printed.
  {
    const { run } = instance({ dictionary: false });
    for (const mode of ['raw', 'both']) {
      const { data } = await run(...show, '--display-values', mode);
      assert.deepEqual([data.pass_phrase_text?.value ?? data.pass_phrase_text, data.stars?.value ?? data.stars], ['[hidden: password field]', '*****']);
    }
  }
  await withCli(async jsn => {
    const { code, stdout } = await jsn('records', 'list', '--table', TABLE, '--columns', 'name,pass_phrase_text', '--format', 'styled');
    assert.equal(code, 0);
    assert.match(stdout, /Gate +\[hidden: password2\]/);
  });

  // diff record compares first and hides after, so a password that differs is still reported.
  const sdk = secret => ({ list: async table => {
    if (table === 'sys_db_object') return [{ sys_id: 'd'.repeat(32), name: TABLE, super_class: '' }];
    if (table === 'sys_dictionary') return [{ sys_id: 'e'.repeat(32), name: TABLE, element: 'pass_phrase_text', internal_type: 'password2' }];
    return [{ sys_id: { value: ID, display_value: ID }, pass_phrase_text: { value: secret, display_value: '**********' } }];
  } });
  const profiles = Object.fromEntries([['a', SECRET], ['b', OTHER]].map(([name]) => [name, { instance_url: `https://${name}.example.test`, auth_method: 'basic', username: 'fixture' }]));
  let data;
  const app = { config: { profiles }, getSDKForProfile: instance => sdk(instance.includes('//a.') ? SECRET : OTHER), ok: value => { data = value; } };
  await yargs(['diff', 'record', '--table', TABLE, '--sys-id', ID, '--profile-a', 'a', '--profile-b', 'b']).command(diffCmd(fn => argv => fn(argv, app))).fail((message, error) => { throw error || new Error(message); }).parse();
  assert.deepEqual([data.status, data.differences], ['different', [{ field: 'pass_phrase_text', status: 'changed', a: { value: TWO_WAY, display_value: TWO_WAY }, b: { value: TWO_WAY, display_value: TWO_WAY } }]]);
  assert.doesNotMatch(JSON.stringify(data) + data._formatted, SECRETS);

  // Writes: nothing sent or got back is printed.
  {
    const set = ['-f', `pass_phrase_text=${TYPED}`];
    const writes = requests => requests.filter(call => call.table === TABLE && call.method !== 'GET');
    {
      const { run, requests, rows } = instance();
      const many = value => ['records', 'update-many', '--table', TABLE, '--data', JSON.stringify([{ sys_id: ID, pass_phrase_text: value, owner: EMPTY }])];
      const preview = await run(...many(TYPED));
      assert.equal(preview.data.rerun, undefined);
      assert.match(preview.data.note, /^This batch sets a password, so the command is not repeated here: run it again with --yes\.$/);
      assert.deepEqual(preview.data.records, [{ sys_id: ID, current: { pass_phrase_text: TWO_WAY, owner: OWNER }, set: { pass_phrase_text: TWO_WAY, owner: EMPTY } }]);
      const bulk = await run('records', 'bulk', '--table', TABLE, '--query', `sys_id=${ID}`, ...set, '-f', 'door_code=', '-f', 'name=Gate');
      assert.deepEqual(bulk.data.set, { pass_phrase_text: TWO_WAY, door_code: '', name: 'Gate' });
      for (const args of [['update', '--sys-id', ID], ['create']]) {
        const refused = await run('records', args[0], '--table', TABLE, ...args.slice(1), '-f', `pass_phrase_text=${TWO_WAY}`);
        assert.match(refused.error.message, /"pass_phrase_text" on x_acme_login holds the text jsn prints in place of a password, not a password\. Nothing was written\./);
      }
      for (const value of [ONE_WAY, { value: TWO_WAY, display_value: TWO_WAY }]) assert.equal((await run(...many(value), '--yes')).error?.code, 'usage_error');
      assert.deepEqual(writes(requests), []);

      const created = await run('records', 'create', '--table', TABLE, ...set);
      assert.deepEqual([created.error, created.data.pass_phrase_text, created.data.door_code, created.data.owner, created.data.stars], [undefined, TWO_WAY, ONE_WAY, OWNER, '*****']);
      const updated = await run('records', 'update', '--table', TABLE, '--sys-id', ID, ...set);
      assert.deepEqual([updated.error, updated.data.pass_phrase_text, updated.data.door_code], [undefined, TWO_WAY, ONE_WAY]);
      assert.doesNotMatch(updated.stderr, /not persisted/, 'the write-back check still compares the stored value');
      assert.deepEqual([rows[0].pass_phrase_text, writes(requests).length], [TYPED, 2]);

      const before = requests.length;
      const batch = await run(...many(TYPED), '--yes');
      assert.equal(batch.error, undefined);
      assert.equal(requests.slice(before).filter(call => call.table === TABLE && call.method === 'GET').length, 2, 'a kept password is checked by the one batch read');
    }
    // The dictionary cannot be read: the written record shows which values the platform masks.
    {
      const { run } = instance({ dictionary: false, tables: true });
      for (const args of [['update', '--sys-id', ID], ['create']]) {
        const { error, data } = await run('records', args[0], '--table', TABLE, ...args.slice(1), ...set);
        assert.deepEqual([error, data.pass_phrase_text, data.door_code, data.name, data.stars], [undefined, '[hidden: password field]', '[hidden: password field]', 'Gate', '*****'], args[0]);
      }
    }
    {
      const { run } = instance({ dictionary: false, tables: true, keeps: false });
      const dropped = await run('records', 'update', '--table', TABLE, '--sys-id', ID, ...set);
      assert.match(dropped.stderr, /field "pass_phrase_text" was not persisted/);
    }
    {
      const { run } = instance({ keeps: false });
      const dropped = await run('records', 'update', '--table', TABLE, '--sys-id', ID, ...set);
      assert.match(dropped.stderr, /field "pass_phrase_text" was not persisted \(sent: "\*{8}", got: "\*{8}"\)/);
      const unset = await run('records', 'update', '--table', TABLE, '--sys-id', EMPTY, ...set);
      assert.match(unset.stderr, /field "pass_phrase_text" was not persisted \(sent: "\*{8}", got: ""\)/);
    }
    await withCli(async jsn => {
      const { code, stdout } = await jsn('records', 'create', '--table', TABLE, ...set, '--json');
      assert.deepEqual([code, JSON.parse(stdout).data.pass_phrase_text], [0, TWO_WAY]);
      // The hidden copy is still the short reply: what was sent and the record's identity, not every field.
      assert.deepEqual(Object.keys(JSON.parse(stdout).data).sort(), ['name', 'pass_phrase_text', 'sys_id']);
    });
  }
});
