// A password field's raw value is the password (password2) or its hash (password); ServiceNow masks
// only the display value. These run the real CLI against a loopback instance that answers as it does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';

const ID = 'a'.repeat(32), OWNER = 'b'.repeat(32), EMPTY = 'c'.repeat(32);
const SECRET = 'Tr0ub4dor-plain', HASH = 'hash-of-a-password', TYPED = 'typed-by-the-user';
const TWO_WAY = '[hidden: password2]', ONE_WAY = '[hidden: password]';
const TABLE = 'x_acme_login';
const TYPES = { sys_id: 'GUID', name: 'string', owner: 'reference', pass_phrase_text: 'password2', door_code: 'password', stars: 'string' };
const ROW = { sys_id: ID, name: 'Gate', owner: OWNER, pass_phrase_text: SECRET, door_code: HASH, stars: '*****' };
const SECRETS = new RegExp([SECRET, HASH, TYPED].join('|'));

// The Table API in its three sysparm_display_value modes, over one table whose password fields have plain names.
async function withInstance(fn, { dictionary = true, keeps = true } = {}) {
  const rows = [{ ...ROW }, { ...ROW, sys_id: EMPTY, pass_phrase_text: '', door_code: '' }];
  const requests = [];
  const shown = (field, value) => (value && TYPES[field].startsWith('password') ? '**********' : field === 'owner' ? 'Abel Tuter' : value);
  const cell = (field, value, mode) => (mode === 'all' ? { value, display_value: shown(field, value) } : mode === 'true' ? shown(field, value) : value);
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://fixture.invalid');
      const table = url.pathname.split('/')[4], query = url.searchParams.get('sysparm_query') || '', mode = url.searchParams.get('sysparm_display_value') || 'false';
      requests.push({ method: req.method, table, mode, body });
      const send = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json', 'X-Total-Count': String(value.result?.length ?? 0) }); res.end(JSON.stringify(value)); };
      if (['sys_db_object', 'sys_dictionary'].includes(table) && !dictionary) return send(403, { error: { message: 'denied' } });
      if (table === 'sys_db_object') return send(200, { result: [{ sys_id: 'd'.repeat(32), name: TABLE, super_class: '' }] });
      if (table === 'sys_dictionary') return send(200, { result: Object.entries(TYPES).map(([element, type], i) => ({ sys_id: String(i).repeat(32), name: TABLE, element, internal_type: type, reference: type === 'reference' ? 'sys_user' : '' })) });
      if (url.pathname.startsWith('/api/now/stats/')) return send(200, { result: { stats: { count: '1' } } });
      if (table !== TABLE) return send(200, { result: [] });
      if (req.method === 'POST') return send(201, { result: { ...ROW, ...(keeps ? JSON.parse(body) : {}) } });
      if (req.method !== 'GET') { if (keeps) Object.assign(rows[0], JSON.parse(body)); return send(200, { result: rows[0] }); }
      const fields = url.searchParams.get('sysparm_fields')?.split(',').filter(field => field in TYPES) || Object.keys(TYPES);
      const wanted = /sys_id(?:=|IN)([0-9a-f,]+)/.exec(query)?.[1].split(',');
      return send(200, { result: rows.filter(row => !wanted || wanted.includes(row.sys_id)).map(row => Object.fromEntries(fields.map(field => [field, cell(field, row[field], mode)]))) });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-password-mask-'));
  fs.mkdirSync(path.join(dir, 'servicenow'));
  fs.writeFileSync(path.join(dir, 'servicenow/config.json'), JSON.stringify({ default_profile: 'fixture', profiles: { fixture: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic', username: 'fixture' } } }));
  const env = loopbackFixtureEnv({ HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, JSN_DATA_HOME: path.join(dir, 'data'), SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1' });
  const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
  const run = async (...args) => {
    const { error, stdout, stderr } = await new Promise(resolve => {
      execFile(process.execPath, [...loopbackCredentialArgs, cli, ...args], { env, cwd: dir, timeout: 20000 }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
    });
    assert.doesNotMatch(stdout + stderr, SECRETS, args.join(' '));
    let json; try { json = JSON.parse(stdout); } catch { /* human output */ }
    return { code: error ? error.code : 0, stdout, stderr, json, data: json?.data };
  };
  try { await fn({ run, requests, rows }); } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('no read prints a password: each display mode names the field type, and other values are unchanged', async () => {
  const show = ['records', 'show', '--table', TABLE, '--sys-id', ID, '--json'];
  await withInstance(async ({ run, requests }) => {
    const { _context, ...raw } = (await run(...show, '--display-values', 'raw')).data;
    assert.deepEqual(raw, { ...ROW, pass_phrase_text: TWO_WAY, door_code: ONE_WAY }, 'a raw read keeps its shape, and a text field of asterisks keeps its value');
    const both = (await run(...show, '--display-values', 'both')).data;
    assert.deepEqual([both.pass_phrase_text, both.door_code, both.owner, both.stars],
      [{ value: TWO_WAY, display_value: TWO_WAY }, { value: ONE_WAY, display_value: ONE_WAY }, { value: OWNER, display_value: 'Abel Tuter' }, { value: '*****', display_value: '*****' }]);
    const display = (await run(...show)).data;
    assert.deepEqual([display.pass_phrase_text, display.door_code, display.stars], [TWO_WAY, ONE_WAY, '*****']);

    const list = (await run('records', 'list', '--table', TABLE, '--columns', '*', '--display-values', 'raw', '--json')).data;
    assert.deepEqual(list.records.map(row => [row.sys_id, row.pass_phrase_text, row.door_code]), [[ID, TWO_WAY, ONE_WAY], [EMPTY, '', '']], 'an unset password reads as empty');
    assert.match((await run('records', 'list', '--table', TABLE, '--columns', 'name,pass_phrase_text', '--format', 'styled')).stdout, /Gate +\[hidden: password2\]/);

    const one = await run('records', 'show', '--table', TABLE, '--sys-id', ID, '--field', 'pass_phrase_text');
    assert.deepEqual([one.code, one.json.error], [2, `pass_phrase_text on this ${TABLE} record is a password field, so jsn does not print it: ${TWO_WAY}.`]);
    assert.equal((await run('records', 'show', '--table', TABLE, '--sys-id', ID, '--field', 'name')).stdout, 'Gate');

    const before = requests.length;
    await run('records', 'show', '--table', TABLE, '--sys-id', ID, '--columns', 'name,owner', '--display-values', 'raw', '--json');
    assert.deepEqual(requests.slice(before).map(call => call.table).filter(Boolean), [TABLE], 'a record with no password costs no dictionary read');
  });
  // The dictionary read is refused: the type is not known, and the value is still never printed.
  await withInstance(async ({ run }) => {
    for (const mode of ['raw', 'both']) {
      const { data } = await run(...show, '--display-values', mode);
      assert.deepEqual([data.pass_phrase_text?.value ?? data.pass_phrase_text, data.stars?.value ?? data.stars], ['[hidden: password field]', '*****']);
    }
  }, { dictionary: false });
});

test('no write prints a password it sent or got back, and printed mask text is refused before any write', async () => {
  const set = ['-f', `pass_phrase_text=${TYPED}`];
  const writes = requests => requests.filter(call => call.table === TABLE && call.method !== 'GET');
  await withInstance(async ({ run, requests, rows }) => {
    const many = value => ['records', 'update-many', '--table', TABLE, '--data', JSON.stringify([{ sys_id: ID, pass_phrase_text: value, owner: EMPTY }]), '--json', '--get', 'data.records'];
    assert.deepEqual((await run(...many(TYPED))).json, [{ sys_id: ID, current: { pass_phrase_text: TWO_WAY, owner: OWNER }, set: { pass_phrase_text: TWO_WAY, owner: EMPTY } }]);
    const bulk = await run('records', 'bulk', '--table', TABLE, '--query', `sys_id=${ID}`, ...set, '-f', 'door_code=', '-f', 'name=Gate', '--json');
    assert.deepEqual(bulk.data.set, { pass_phrase_text: TWO_WAY, door_code: '', name: 'Gate' });
    for (const args of [['update', '--sys-id', ID], ['create']]) {
      const refused = await run('records', args[0], '--table', TABLE, ...args.slice(1), '-f', `pass_phrase_text=${TWO_WAY}`, '--json');
      assert.equal(refused.code, 2);
      assert.match(refused.json.error, /"pass_phrase_text" on x_acme_login holds the text jsn prints in place of a password, not a password\. Nothing was written\./);
    }
    assert.equal((await run(...many(ONE_WAY), '--yes')).code, 2);
    assert.deepEqual(writes(requests), []);

    const created = await run('records', 'create', '--table', TABLE, ...set, '--json');
    assert.deepEqual([created.code, created.data.pass_phrase_text, created.data.door_code, created.data.owner, created.data.stars], [0, TWO_WAY, ONE_WAY, OWNER, '*****']);
    const updated = await run('records', 'update', '--table', TABLE, '--sys-id', ID, ...set, '--json');
    assert.deepEqual([updated.code, updated.data.pass_phrase_text, updated.data.door_code], [0, TWO_WAY, ONE_WAY]);
    assert.doesNotMatch(updated.stderr, /not persisted/, 'the write-back check still compares the stored value');
    assert.deepEqual([rows[0].pass_phrase_text, writes(requests).length], [TYPED, 2]);
  });
  await withInstance(async ({ run }) => {
    const dropped = await run('records', 'update', '--table', TABLE, '--sys-id', ID, ...set, '--json');
    assert.match(dropped.stderr, /field "pass_phrase_text" was not persisted \(sent: "\*{8}", got: "\*{8}"\)/);
  }, { keeps: false });
});
