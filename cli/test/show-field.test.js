import assert from 'node:assert/strict';
import { test } from 'node:test';
import os from 'node:os';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';

const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
const id = 'a'.repeat(32);
const SCRIPT = 'var A = {\r\n\tinit: function () {},  \n\t// naïve café, 東京\t\n};\n\n';
const include = ['includes', 'show', 'A', '--field', 'script'];

async function fixture(t) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-show-field-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const requests = [], f = { rows: [{ sys_id: id, script: SCRIPT }], status: 200 };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture');
    requests.push(url);
    res.setHeader('Content-Type', 'application/json');
    res.statusCode = f.status;
    res.end(JSON.stringify(f.status === 200 ? { result: f.rows } : { error: { message: 'denied' } }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  fs.mkdirSync(path.join(directory, 'servicenow'));
  fs.writeFileSync(path.join(directory, 'servicenow/config.json'), JSON.stringify({ default_profile: 'selected', profiles: {
    selected: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic', username: 'fixture' },
  } }));
  const env = loopbackFixtureEnv({ HOME: directory, XDG_CONFIG_HOME: directory, XDG_CACHE_HOME: directory, JSN_DATA_HOME: path.join(directory, 'data'), PATH: '',
    SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_PROMPTS: '1', JSN_NO_HEADER: '1' });
  f.file = name => path.join(directory, name);
  f.requests = requests;
  f.run = async (...args) => {
    requests.length = 0;
    const child = spawn(process.execPath, [...loopbackCredentialArgs, cli, ...args], { cwd: directory, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000 });
    const stdout = [];
    let stderr = '';
    child.stdout.on('data', chunk => stdout.push(chunk));
    child.stderr.on('data', chunk => { stderr += chunk; });
    const [code] = await once(child, 'close');
    return { code, bytes: Buffer.concat(stdout), stdout: Buffer.concat(stdout).toString('utf8'), stderr };
  };
  return f;
}

test('show --field prints the stored field and nothing else', async t => {
  const f = await fixture(t);
  for (const [table, args] of [
    ['sys_script_include', include],
    ['sys_script_include', ['includes', 'get', id, '--field', 'script']],
    ['incident', ['incidents', 'show', 'INC0010001', '--field', 'script']],
    ['sys_ui_script', ['records', 'get', id, '--table', 'sys_ui_script', '--field', 'script']],
    ['sys_ui_script', ['records', 'show', '--table', 'sys_ui_script', '--sys-id', id, '--field', 'script']],
  ]) {
    const result = await f.run(...args);
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.deepEqual(result.bytes, Buffer.from(SCRIPT), args.join(' '));
    assert.equal(result.stderr, '');
    const reads = f.requests.filter(url => url.pathname.includes('/table/'));
    assert.deepEqual(reads.map(url => url.pathname), [`/api/now/table/${table}`]);
    assert.equal(reads[0].searchParams.get('sysparm_fields'), 'sys_id,script');
    assert.equal(reads[0].searchParams.get('sysparm_display_value'), 'false');
  }
});

test('show --field --out saves the exact bytes and prints a summary', async t => {
  const f = await fixture(t);
  const result = await f.run(...include, '--out', 'A.js');
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.deepEqual(fs.readFileSync(f.file('A.js')), Buffer.from(SCRIPT));
  const { data } = JSON.parse(result.stdout);
  assert.deepEqual(data, { out: 'A.js', bytes: Buffer.byteLength(SCRIPT), fields: { sys_id: id, table: 'sys_script_include', field: 'script' } });
  const again = await f.run(...include, '--out', 'A.js');
  assert.equal(again.code, 2);
  assert.equal(f.requests.length, 0);
  assert.deepEqual(fs.readFileSync(f.file('A.js')), Buffer.from(SCRIPT));
});

test('a reference field gives its stored sys_id', async t => {
  const f = await fixture(t);
  f.rows = [{ sys_id: id, sys_scope: { value: 'global', link: 'https://fixture/scope' } }];
  assert.equal((await f.run('includes', 'show', 'A', '--field', 'sys_scope', '--include-reference-links')).stdout, 'global');
});

test('an empty field is zero bytes with a warning', async t => {
  const f = await fixture(t);
  f.rows = [{ sys_id: id, script: '' }];
  const printed = await f.run(...include);
  assert.equal(printed.code, 0);
  assert.equal(printed.stdout, '');
  assert.match(printed.stderr, /^Warning: script is empty: /);
  const saved = await f.run(...include, '--out', 'empty.js');
  assert.equal(saved.code, 0);
  assert.equal(fs.readFileSync(f.file('empty.js'), 'utf8'), '');
  assert.match(JSON.parse(saved.stdout).data.warnings[0], /^script is empty: /);
});

test('a field, record or response that is not there fails and saves nothing', async t => {
  const f = await fixture(t);
  for (const [name, change, message] of [
    ['missing field', { rows: [{ sys_id: id }] }, /script was not returned/],
    ['null value', { rows: [{ sys_id: id, script: null }] }, /script was not returned/],
    ['object value', { rows: [{ sys_id: id, script: { value: { nested: true } } }] }, /script was not returned/],
    ['no record', { rows: [] }, /not found/i],
    ['two records', { rows: [{ sys_id: id, script: 'a' }, { sys_id: 'b'.repeat(32), script: 'b' }] }, /Multiple/],
    ['denied', { status: 403 }, /denied|forbidden|403/i],
  ]) {
    Object.assign(f, { rows: [], status: 200 }, change);
    const result = await f.run(...include, '--out', 'A.js');
    assert.notEqual(result.code, 0, name);
    assert.match(result.stdout + result.stderr, message, name);
    assert.equal(fs.existsSync(f.file('A.js')), false, name);
  }
  Object.assign(f, { rows: [{ sys_id: 'b'.repeat(32), script: SCRIPT }], status: 200 });
  for (const args of [['includes', 'show', id], ['records', 'get', id, '--table', 'sys_ui_script'], ['records', 'get', '--table', 'sys_ui_script', '--sys-id', id]]) {
    const result = await f.run(...args, '--field', 'script', '--out', 'A.js');
    assert.notEqual(result.code, 0, args.join(' '));
    assert.match(result.stdout + result.stderr, /different .* record/, args.join(' '));
    assert.equal(fs.existsSync(f.file('A.js')), false, args.join(' '));
  }
  assert.deepEqual((await f.run('includes', 'show', id, '--identifier-field', 'name', '--field', 'script')).bytes, Buffer.from(SCRIPT), 'a name that looks like a sys_id');
});

test('show --field refuses what it cannot honour before any request', async t => {
  const f = await fixture(t);
  for (const extra of [['--json'], ['--format', 'json'], ['--csv'], ['--quiet'], ['--get', 'data.script'], ['--display-values', 'display'], ['--related']]) {
    const result = await f.run(...include, ...extra);
    assert.notEqual(result.code, 0, extra.join(' '));
    assert.equal(f.requests.length, 0, extra.join(' '));
    assert.match(result.stdout + result.stderr, /--field/, extra.join(' '));
  }
  for (const name of ['', 'a.b', 'script,name', 'x^y']) {
    const result = await f.run('includes', 'show', 'A', '--field', name);
    assert.equal(result.code, 2, name);
    assert.equal(f.requests.length, 0, name);
  }
  for (const extra of [['--columns', 'name'], ['--attachments'], ['--json']]) {
    const result = await f.run('records', 'get', id, '--table', 'sys_ui_script', '--field', 'script', ...extra);
    assert.equal(result.code, 2, extra.join(' '));
    assert.equal(f.requests.length, 0, extra.join(' '));
  }
});

test('the show help names --field with --out', async t => {
  const f = await fixture(t);
  for (const args of [['includes', 'show'], ['incidents', 'show'], ['records', 'get']]) {
    assert.match((await f.run(...args, '--help')).stdout.replace(/\s+/g, ' '), /--field .*exactly as stored.*--out <file>/, args.join(' '));
  }
});

test('records show help gives an example that saves one large field to a file', async t => {
  const f = await fixture(t);
  const result = await f.run('records', 'show', '--help');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /^Example: jsn records show --table sys_script_include <sys_id> --field script --out script\.js$/m);
  assert.equal(f.requests.length, 0);
});
