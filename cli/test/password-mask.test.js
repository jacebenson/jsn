// A password field's raw value is the password (password2) or its hash (password); ServiceNow masks
// only the display value. A password sent raw is stored as readable text; one sent with
// sysparm_input_display_value is encrypted. The fake instance below answers as it does.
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
import { writeBackWarnings } from '../src/write-output.js';
import { makeApp } from './support/app-test-helpers.js';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';

const ID = 'a'.repeat(32), OWNER = 'b'.repeat(32), EMPTY = 'c'.repeat(32), MADE = 'e'.repeat(32);
const SECRET = 'Tr0ub4dor-plain', HASH = 'hash-of-a-password', TYPED = 'typed-by-the-user';
const TWO_WAY = '[hidden: password2]', ONE_WAY = '[hidden: password]';
const TABLE = 'x_acme_login';
const TYPES = { sys_id: 'GUID', name: 'string', owner: 'reference', pass_phrase_text: 'password2', door_code: 'password', stars: 'string' };
const ROW = { sys_id: ID, name: 'Gate', owner: OWNER, pass_phrase_text: SECRET, door_code: HASH, stars: '*****' };
const OTHER = 'other-instance-secret';
const SECRETS = new RegExp([SECRET, HASH, TYPED, OTHER, 'encrypted-\\d'].join('|'));
const TABLES = [TABLE, 'cmdb_ci', 'sys_user', 'sys_user_group'];

// The Table API in its three sysparm_display_value modes, over tables whose password fields have plain names.
function instance({ dictionary = true, tables = dictionary, keeps = true, refuses, after } = {}) {
  const rows = [{ ...ROW }, { ...ROW, sys_id: EMPTY, pass_phrase_text: '', door_code: '' }];
  const requests = [];
  // Encrypting the same text again gives another value, as on the platform.
  let encrypted = 0;
  const store = (row, sent, encrypts) => Object.assign(row, !keeps ? {} : Object.fromEntries(Object.entries(sent).map(([field, value]) => [field, encrypts && value && TYPES[field]?.startsWith('password') ? `encrypted-${++encrypted}` : value])));
  // An unset password displays as asterisks too.
  const shown = (field, value) => (TYPES[field].startsWith('password') ? '**********' : field === 'owner' ? 'Abel Tuter' : value);
  const cell = (field, value, mode) => (mode === 'all' ? { value, display_value: shown(field, value) } : mode === 'true' ? shown(field, value) : value);
  const answer = (method, table, params, sent, id = ID) => {
    const query = params.get('sysparm_query') || '', mode = params.get('sysparm_display_value') || 'false';
    const encrypts = params.get('sysparm_input_display_value') === 'true';
    requests.push({ method, table, id, sent, encrypts });
    if (refuses?.(method, sent)) throw Object.assign(new Error('Operation Failed'), { status: 403, code: 'forbidden' });
    if ((table === 'sys_dictionary' && !dictionary) || (table === 'sys_db_object' && !tables)) throw Object.assign(new Error('denied'), { status: 403, code: 'forbidden' });
    const named = TABLES.find(name => new RegExp(`name(?:=|IN)${name}\\b`).test(query)) || TABLE;
    if (table === 'sys_db_object') return [{ sys_id: 'd'.repeat(32), name: named, super_class: '' }];
    if (table === 'sys_dictionary') return Object.entries(TYPES).map(([element, type], i) => ({ sys_id: String(i).repeat(32), name: named, element, internal_type: type, reference: type === 'reference' ? 'sys_user' : '' }));
    if (!TABLES.includes(table)) return [];
    if (method === 'POST') rows.push({ ...ROW, sys_id: MADE, pass_phrase_text: '' });
    if (method !== 'GET') {
      const row = store(rows.find(row => row.sys_id === (method === 'POST' ? MADE : id)), sent, encrypts);
      return after?.(row, method) === null ? null : { ...row };
    }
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
    update: async (table, id, data, { method = 'PUT', inputDisplayValue = false } = {}) => answer(method, table, new URLSearchParams(inputDisplayValue ? { sysparm_input_display_value: 'true' } : {}), data, id),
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
  const { answer, requests } = instance();
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://fixture.invalid'), [, api, , , table, id] = url.pathname.split('/');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: api === 'api' && table ? answer(req.method, table, url.searchParams, body && JSON.parse(body), id) : [] }));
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
    }, requests);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// A password jsn saves goes in a write of its own that the instance encrypts, and one it did not store, or stored as readable text, is reported.
async function savedPasswords() {
  const secret = ['-f', `pass_phrase_text=${TYPED}`], at = ['--table', TABLE, '--sys-id', ID];
  const sent = requests => requests.filter(call => call.method !== 'GET').map(({ method, table, id, sent, encrypts }) => [method, table, id, sent, encrypts]);
  const alone = (table, id) => ['PATCH', table, id, { pass_phrase_text: TYPED }, true];
  // Only the password goes as a display value: a reference or a date read that way would change. An empty one clears as it always did.
  for (const [args, expected] of [
    [['records', 'create', '--table', TABLE, ...secret, '-f', `owner=${OWNER}`], [['POST', TABLE, ID, { owner: OWNER }, false], alone(TABLE, MADE)]],
    [['records', 'update', ...at, ...secret, '-f', `door_code=${TYPED}`], [['PATCH', TABLE, ID, { pass_phrase_text: TYPED, door_code: TYPED }, true]]],
    [['records', 'update', ...at, ...secret, '-f', 'door_code=', '-f', `owner=${OWNER}`], [['PUT', TABLE, ID, { door_code: '', owner: OWNER }, false], alone(TABLE, ID)]],
    [['records', 'update-many', '--table', TABLE, '--data', JSON.stringify([{ sys_id: ID, pass_phrase_text: TYPED, name: 'Door' }]), '--yes'], [['PUT', TABLE, ID, { name: 'Door' }, false], alone(TABLE, ID)]],
    [['records', 'bulk', '--table', TABLE, '--query', `sys_id=${ID}`, ...secret, '--execute', '--force'], [alone(TABLE, ID)]],
    [['users', 'create', '--username', 'abel', '--name', 'Abel', ...secret], [['POST', 'sys_user', ID, { user_name: 'abel', name: 'Abel' }, false], alone('sys_user', MADE)]],
    [['users', 'update', ID, ...secret], [alone('sys_user', ID)]],
  ]) {
    const { run, requests, rows } = instance();
    const { error, stderr, data } = await run(...args);
    assert.deepEqual([error, sent(requests)], [undefined, expected], args.join(' '));
    assert.match(rows.find(row => row.sys_id === expected.at(-1)[2]).pass_phrase_text, /^encrypted-/);
    assert.doesNotMatch(stderr, /not persisted/, args.join(' '));
    assert.notEqual(data.verified, false, args.join(' '));
  }
  // The instance answers and keeps the old password, or none on a create: said, without the XML import, which would store readable text.
  for (const [args, message] of [[['update', '--sys-id', ID], /field "pass_phrase_text" was not persisted \(.*\): the instance left the password as it was/], [['create'], /field "pass_phrase_text" is a password field and reads back empty/]]) {
    const { run } = instance({ keeps: false });
    const { error, stderr } = await run('records', args[0], '--table', TABLE, ...args.slice(1), ...secret, '--strict');
    assert.match(stderr, message);
    assert.doesNotMatch(stderr, /write-mode metadata/);
    assert.match(error.message, /^Strict mode: 1 field/);
  }
  // So is a password the instance cleared or kept as readable text, and any other field it changed on the way.
  for (const [after, message] of [
    [row => { row.pass_phrase_text = ''; }, /field "pass_phrase_text" is a password field and reads back empty: it was not saved, or your account may not read it/],
    [row => { row.pass_phrase_text = TYPED; }, /field "pass_phrase_text" is a password field and was stored as readable text, not encrypted/],
    [row => { row.stars = 'five'; }, /field "stars" was not persisted/],
  ]) assert.match((await instance({ after }).run('records', 'update', ...at, ...secret, '-f', 'stars=5')).stderr, message);
  assert.deepEqual(writeBackWarnings([{ field: 'pass_phrase_text', got: '********', reason: 'readable' }]), ['Field "pass_phrase_text" was stored as readable text, not encrypted.']);
  // The password's own write is refused: the error says what was saved, and which record a create made.
  {
    const refuses = (method, body) => method === 'PATCH' && 'pass_phrase_text' in body;
    const made = await instance({ refuses }).run('records', 'create', '--table', TABLE, '-f', 'name=Gate', ...secret);
    assert.deepEqual([made.error.message, made.error.hint, made.error.status], [`Created ${TABLE} ${MADE}, but saving its password failed: Operation Failed`, `Do not create it again. Set the password with: jsn records update --table ${TABLE} --sys-id ${MADE} -f pass_phrase_text=<password>`, 403]);
    const changed = await instance({ refuses }).run('records', 'update', ...at, '-f', 'name=Door', ...secret);
    assert.equal(changed.error.message, `Saved the other fields of ${TABLE} ${ID}, but saving its password failed: Operation Failed`);
    assert.equal((await instance({ refuses }).run('records', 'update', ...at, ...secret)).error.message, 'Operation Failed');
    const silent = await instance({ after: (row, method) => (method === 'PATCH' ? null : row) }).run('records', 'update', ...at, '-f', 'name=Door', ...secret);
    assert.match(silent.error.message, /^Saved the other fields of .* The instance sent back no record/);
  }
  // The XML import stores a password as readable text, so it takes none.
  for (const args of [['update', '--sys-id', ID], ['create']]) {
    const { run, requests } = instance();
    const { error } = await run('records', args[0], '--table', TABLE, ...args.slice(1), ...secret, '-f', 'name=Door', '--write-mode', 'metadata', '--yes');
    assert.deepEqual([error.code, error.message], ['usage_error', 'The XML import stores a password as readable text, so --write-mode metadata cannot set "pass_phrase_text". Nothing was written.']);
    assert.deepEqual(sent(requests), []);
  }
  // With no readable dictionary the field's name does not say it is a password, so it is sent as any other field.
  const { run } = instance({ dictionary: false, tables: true });
  assert.match((await run('records', 'update', ...at, ...secret)).stderr, /field "pass_phrase_text" is a password field and was stored as readable text, not encrypted\. Set it again with a profile that can read sys_dictionary/);
}

test('no read or write prints a password: each display mode names the field type, a comparison still reports a difference, printed mask text is refused before any write, and a saved password goes in a write of its own that the instance encrypts', async () => {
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
      assert.doesNotMatch(created.stderr + updated.stderr, /not persisted/, 'an encrypted value is stored, though it is not the text sent');
      assert.deepEqual([rows[0].pass_phrase_text, rows.at(-1).pass_phrase_text], ['encrypted-2', 'encrypted-1']);

      const before = requests.length;
      const batch = await run(...many(TYPED), '--yes');
      assert.equal(batch.error, undefined);
      assert.equal(requests.slice(before).filter(call => call.table === TABLE && call.method === 'GET').length, 3, 'the stored password is read once before the write, and checked by the one batch read');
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
      assert.match(unset.stderr, /field "pass_phrase_text" is a password field and reads back empty/);
    }
    await withCli(async (jsn, requests) => {
      const { code, stdout } = await jsn('records', 'create', '--table', TABLE, ...set, '-f', 'stars=5', '--json');
      assert.deepEqual(requests.filter(call => call.method !== 'GET').map(call => [call.method, Object.keys(call.sent), call.encrypts]), [['POST', ['stars'], false], ['PATCH', ['pass_phrase_text'], true]]);
      assert.deepEqual([code, JSON.parse(stdout).data.pass_phrase_text], [0, TWO_WAY]);
      // The hidden copy is still the short reply: what was sent and the record's identity, not every field.
      assert.deepEqual(Object.keys(JSON.parse(stdout).data).sort(), ['name', 'pass_phrase_text', 'stars', 'sys_id']);
    });
  }
  await savedPasswords();
});
