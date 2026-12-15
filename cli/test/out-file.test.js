import assert from 'node:assert/strict';
import { test } from 'node:test';
import os from 'node:os';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OutputWriter } from '../src/output.js';
import { summarizeResult } from '../src/out-file.js';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';

const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
const list = ['records', 'list', '--table', 'incident', '--columns', 'number,short_description', '--limit', '5'];
const create = ['records', 'create', '--table', 'incident', '-f', 'short_description=fixture', '--force'];

async function fixture(t) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-out-file-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const requests = [], f = { directory, requests, deny: false, onPost: null, rows: 5 };
  const server = http.createServer(async (req, res) => {
    for await (const _ of req);
    requests.push(`${req.method} ${req.url}`);
    res.setHeader('Content-Type', 'application/json');
    if (f.deny && req.url.includes('/table/incident')) { res.statusCode = 403; return res.end(JSON.stringify({ error: { message: 'denied' } })); }
    if (req.method === 'POST' && req.url.includes('/table/incident')) f.onPost?.();
    if (req.url.includes('/table/sys_db_object')) return res.end(JSON.stringify({ result: [{ sys_id: { value: 'd'.repeat(32), display_value: 'd'.repeat(32) }, name: { value: 'incident', display_value: 'incident' }, super_class: { value: '', display_value: '' } }] }));
    if (f.single) return res.end(JSON.stringify({ result: req.url.includes('/table/incident') ? [{ sys_id: '0'.repeat(32), number: 'INC1' }] : [] }));
    const rows = Array.from({ length: f.rows }, (_, i) => ({ sys_id: String(i).repeat(32), number: `INC000000${i}`, short_description: `fixture ${'x'.repeat(400)}`, super_class: '', name: 'incident' }));
    res.setHeader('X-Total-Count', '12');
    res.end(JSON.stringify({ result: req.method === 'GET' && !/table\/incident\/\w/.test(req.url) ? rows : rows[0] }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  fs.mkdirSync(path.join(directory, 'servicenow'));
  fs.writeFileSync(path.join(directory, 'servicenow/config.json'), JSON.stringify({ default_profile: 'selected', profiles: {
    selected: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic', username: 'fixture' },
  } }));
  f.env = loopbackFixtureEnv({ HOME: directory, XDG_CONFIG_HOME: directory, XDG_CACHE_HOME: directory, JSN_DATA_HOME: path.join(directory, 'data'), PATH: '',
    SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_PROMPTS: '1', JSN_NO_HEADER: '1' });
  f.file = name => path.join(directory, name);
  f.run = async (...args) => {
    requests.length = 0;
    const child = spawn(process.execPath, [...loopbackCredentialArgs, cli, ...args], { cwd: directory, env: f.env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000 });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const [code] = await once(child, 'close');
    return { code, stdout, stderr };
  };
  return f;
}

test('--out saves exactly what stdout would have held and prints a summary', async t => {
  const f = await fixture(t);
  for (const [name, args] of Object.entries({
    default: [], json: ['--json'], verbose: ['--json', '--verbose'], quiet: ['--quiet'], csv: ['--csv'], tsv: ['--tsv'],
    markdown: ['--markdown'], styled: ['--styled'], get: ['--get', 'data.records.0.number'],
  })) {
    const plain = await f.run(...list, ...args);
    assert.equal(plain.code, 0, `${name}: ${plain.stdout}${plain.stderr}`);
    const saved = await f.run(...list, ...args, '--out', name);
    assert.equal(saved.code, 0, `${name}: ${saved.stdout}${saved.stderr}`);
    assert.equal(fs.readFileSync(f.file(name), 'utf8'), plain.stdout, name);
    const { ok, data } = JSON.parse(saved.stdout);
    assert.equal(ok, true);
    assert.equal(data.out, name);
    if (name === 'get') assert.deepEqual([data.get, data.value], ['data.records.0.number', 'INC0000000']);
    assert.equal(data.bytes, Buffer.byteLength(plain.stdout));
    assert.equal(Object.hasOwn(data, 'records'), false, name);
    if (process.platform !== 'win32') assert.equal(fs.statSync(f.file(name)).mode & 0o777, 0o600);
  }
});

test('the summary gives rows, pagination, columns and a short sample', async t => {
  const f = await fixture(t);
  const { data } = JSON.parse((await f.run(...list, '--out', 'rows.json')).stdout);
  assert.equal(data.rows, 5);
  assert.equal(data.fields.pagination.total, 12);
  assert.equal(data.fields.pagination.hasMore, true);
  assert.ok(data.columns.includes('number') && data.columns.includes('short_description'));
  assert.equal(data.sample.length, 3);
  assert.equal(data.sample[0].number, 'INC0000000');
  assert.ok(data.sample[0].short_description.length <= 101);
});

test('an unusable --out is refused before any request, for a read and for a write', async t => {
  const f = await fixture(t);
  fs.writeFileSync(f.file('taken'), 'keep me');
  for (const command of [list, create]) for (const args of [['--out', 'taken'], ['--out', ''], ['--out'], ['--out', 'missing/rows.json'], ['--out', f.directory], ['--out', 'taken/rows.json'], ['--out', 'newdir/'], ['--out', 'x'.repeat(300)]]) {
    const result = await f.run(...command, '--json', ...args);
    assert.equal(result.code, 2, `${args}: ${result.stdout}${result.stderr}`);
    assert.match(JSON.parse(result.stdout).error, /--out/);
    assert.deepEqual(f.requests, [], `${args} sent a request`);
  }
  if (process.platform !== 'win32') {
    fs.mkdirSync(f.file('closed'), { mode: 0o555 });
    const closed = await f.run(...create, '--json', '--out', 'closed/rows.json');
    assert.deepEqual([closed.code, f.requests], [2, []], closed.stdout + closed.stderr);
  }
  assert.equal(fs.readFileSync(f.file('taken'), 'utf8'), 'keep me');
});

test('a failed command prints its error on stdout and leaves no file', async t => {
  const f = await fixture(t);
  f.deny = true;
  const denied = await f.run(...list, '--json', '--out', 'denied.json');
  assert.notEqual(denied.code, 0);
  assert.equal(JSON.parse(denied.stdout).ok, false);
  assert.doesNotMatch(denied.stderr, /nothing was saved/);
  const typo = await f.run('records', 'list', '--table', 'incident', '--get', 'data.nope', '--out', 'denied.json');
  assert.notEqual(typo.code, 0);
  assert.equal(fs.existsSync(f.file('denied.json')), false);
});

test('a result that cannot be saved after a write is printed whole, with a nonzero exit', async t => {
  const f = await fixture(t);
  f.onPost = () => fs.writeFileSync(f.file('late'), 'someone else');
  const result = await f.run(...create, '--json', '--out', 'late');
  assert.equal(f.requests.filter(r => /^POST \/api\/now\/(v\d\/)?table\/incident/.test(r)).length, 1, f.requests.join('\n'));
  assert.equal(result.code, 1);
  assert.equal(JSON.parse(result.stdout).ok, true);
  assert.match(JSON.stringify(JSON.parse(result.stdout).data), /INC0000000/);
  assert.match(result.stderr, /not saved to late/);
  assert.equal(fs.readFileSync(f.file('late'), 'utf8'), 'someone else');
});

test('--out - prints the full result', async t => {
  const f = await fixture(t);
  assert.equal((await f.run(...list, '--json', '--out', '-')).stdout, (await f.run(...list, '--json')).stdout);
  assert.equal(fs.existsSync(f.file('-')), false);
});

test('streams refuse --out before any request', async t => {
  const f = await fixture(t);
  for (const command of [['records', 'watch', '--table', 'incident', '--query', 'active=true'], ['logs', 'follow'],
    ['transactions', 'active', '--watch'], ['midservers', 'logs', 'fixture', '--follow'], ['eval', '--repl']]) {
    const result = await f.run(...command, '--json', '--out', 'stream');
    assert.equal(result.code, 2, `${command}: ${result.stdout}${result.stderr}`);
    assert.match(JSON.parse(result.stdout).error, /--out/);
    assert.deepEqual(f.requests, []);
  }
  assert.equal(fs.existsSync(f.file('stream')), false);
});

test('a command that answers without a result says nothing was saved', async t => {
  const f = await fixture(t);
  const result = await f.run('groups', '--out', 'nothing');
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /[Nn]othing was saved/);
  assert.equal(fs.existsSync(f.file('nothing')), false);
});

test('a command with its own --out keeps its meaning', async t => {
  const f = await fixture(t);
  fs.writeFileSync(f.file('taken'), 'keep me');
  for (const [command, own] of [[['records', 'export', '--table', 'incident', '--query', 'active=true'], /export never overwrites/]]) {
    const result = await f.run(...command, '--json', '--out', 'taken');
    assert.match(JSON.parse(result.stdout).error, own);
  }
  const bytes = await f.run('attachments', 'download', '1'.repeat(32), '--json', '--out', 'taken', '--overwrite');
  assert.equal(bytes.code, 0, bytes.stdout + bytes.stderr);
  assert.equal(JSON.parse(bytes.stdout).data.out, 'taken');
  assert.notEqual(fs.readFileSync(f.file('taken'), 'utf8'), 'keep me');
});

test('warnings, context and a second result survive --out', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-out-writer-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let out = '';
  const writer = new OutputWriter({ format: 'json', writer: { write: chunk => { out += chunk; } } });
  writer.outFile = path.join(directory, 'a.json');
  writer.ok({ records: [], warnings: ['check the query'] }, { summary: 'none', context: { mutation: 'x' }, meta: { m: 1 } });
  const first = JSON.parse(out); out = '';
  assert.deepEqual([first.data.rows, first.data.warnings, first.data.summary, first.context, first.meta], [0, ['check the query'], 'none', { mutation: 'x' }, { m: 1 }]);
  assert.equal(first.data.fields, undefined);
  writer.ok({ a: 1, b: 2 });
  assert.deepEqual(JSON.parse(out).data.fields, { a: 1, b: 2 });
  assert.equal(fs.readFileSync(writer.outFile, 'utf8').trim().split('\n').length, 2);
});

test('a result that cannot be written leaves no partial file', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-out-writer-'));
  t.after(() => { process.exitCode = 0; fs.rmSync(directory, { recursive: true, force: true }); });
  let out = '', err = '';
  const writer = new OutputWriter({ format: 'json', writer: { write: chunk => { out += chunk; } }, errorWriter: { write: chunk => { err += chunk; } } });
  writer.outFile = path.join(directory, 'full.json');
  t.mock.method(fs, 'writeFileSync', file => { fs.closeSync(fs.openSync(file, 'wx')); throw Object.assign(new Error('no space left'), { code: 'ENOSPC' }); });
  writer.ok({ a: 1 });
  assert.equal(out, '{"ok":true,"data":{"a":1}}\n');
  assert.match(err, /no space left/);
  assert.equal(process.exitCode, 1);
  assert.equal(fs.existsSync(writer.outFile), false);
  out = err = ''; process.exitCode = 0;
  t.mock.method(fs, 'rmSync', () => { throw new Error('file is locked'); });
  const locked = new OutputWriter({ format: 'json', writer: writer.writer, errorWriter: writer.errorWriter });
  locked.outFile = path.join(directory, 'locked.json');
  locked.ok({ a: 1 });
  t.mock.restoreAll();
  assert.equal(out, '{"ok":true,"data":{"a":1}}\n');
  assert.match(err, /no space left.*partial file.*file is locked/);
  assert.equal(process.exitCode, 1);
});

test('a document is saved as it would print, and a terminal gets a short line', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-out-writer-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let out = '', err = '';
  const writer = new OutputWriter({ format: 'json', writer: { isTTY: true, write: chunk => { out += chunk; } } });
  writer.writeDocument('openapi: 3\n', {});
  assert.equal(out, 'openapi: 3\n'); out = '';
  writer.format = 'csv';
  writer.setOutFile(path.join(directory, 'spec.yaml'));
  assert.equal(writer.getFormat(), 'csv');
  writer.writeDocument('openapi: 3\n', { api: 'x' });
  assert.equal(fs.readFileSync(writer.outFile, 'utf8'), 'openapi: 3\n');
  assert.equal(out, `Saved 11 bytes to ${writer.outFile}\n  {"api":"x"}\n`); out = '';
  const auto = new OutputWriter({ writer: { isTTY: true, write: chunk => { out += chunk; } }, errorWriter: { write: chunk => { err += chunk; } } });
  auto.setOutFile(path.join(directory, 'rows.json'));
  auto.ok({ records: [{ number: 'INC1' }], warnings: [{ message: 'careful' }] }, { summary: 'One\nrow', meta: { warnings: ['partial'] } });
  assert.deepEqual(JSON.parse(fs.readFileSync(auto.outFile, 'utf8')), { ok: true, data: { records: [{ number: 'INC1' }], warnings: [{ message: 'careful' }] }, meta: { warnings: ['partial'] } });
  assert.match(out, /1 row\(s\), to .*rows\.json\nOne\n {2}\{"number":"INC1"\}\n$/);
  assert.equal(err, 'Warning: careful\nWarning: partial\n'); err = '';
  const csv = new OutputWriter({ format: 'csv', writer: auto.writer, errorWriter: auto.errorWriter });
  csv.setOutFile(path.join(directory, 'rows.csv'));
  csv.ok({ records: [{ number: 'INC1' }], query_validation: {}, warnings: ['once'] });
  assert.equal(err, 'Warning: once\n');
  assert.equal(auto.getFormat(), 'json');
  assert.equal(new OutputWriter({ writer: {} }).setOutFile('x').getFormat(), 'auto');
});

test('a wide result keeps its summary short and its completeness flags visible', () => {
  const nested = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`n${i}`, { text: 'x'.repeat(5000) }]));
  const row = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`c${i}`, { display_value: 'x'.repeat(5000), value: 'y' }]));
  const summary = summarizeResult({ ...nested, complete: false, records: [row, row, row, row, row] });
  assert.equal(summary.fields.complete, false);
  assert.deepEqual([Object.keys(summary.fields).length, summary.fields_omitted, summary.columns.length], [20, 21, 100]);
  assert.equal(summary.rows, 5);
  assert.ok(JSON.stringify(summary).length < 12000, JSON.stringify(summary).length);
  assert.equal(summary.sample[0].c0.value, 'y');
  // A list that is not the records is never counted as rows, and a nested flag survives shortening.
  assert.deepEqual(summarizeResult({ matched: 40, failed: [{ id: 1 }], warnings: [{ code: 'x', message: 'y' }] }), { fields: { matched: 40, failed: [{ id: 1 }] }, warnings: [{ code: 'x', message: 'y' }] });
  const coverage = summarizeResult({ coverage: { scope: 'x'.repeat(300), list: [{ a: 'x'.repeat(300) }], complete: false }, matches: Array(9).fill({ text: 'x'.repeat(300) }) }).fields;
  assert.deepEqual([coverage.coverage.complete, coverage.coverage.list, coverage.matches.count, coverage.matches.sample.length], [false, { count: 1 }, 9, 1]);
  assert.deepEqual([summarizeResult({ records: 'none', warnings: 3, _formatted: 'text' }).fields], [{ records: 'none', warnings: 3 }]);
  const scalars = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`s${i}`, i]));
  const late = summarizeResult([{ ...scalars, sys_id: 'id', number: 'N' }]).sample[0];
  assert.deepEqual([late.sys_id, late.number], ['id', 'N']);
  assert.ok(JSON.stringify(summarizeResult({ outer: { a: 1, inner: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [i, 'x'.repeat(90)])) } })).length < 300);
  const warned = summarizeResult({ warnings: Array(12).fill('w'.repeat(900)) });
  assert.deepEqual([warned.warnings.length, warned.warnings[0].length, warned.warnings_omitted], [10, 501, 2]);
  assert.deepEqual(summarizeResult(null), { value: null });
  assert.deepEqual(summarizeResult([1, 'a']), { rows: 2, columns: [], sample: [1, 'a'] });
});

test('--out saves what the piped command prints, for a payload that differs in explicit JSON and for discovery', async t => {
  const f = await fixture(t);
  f.single = true;
  for (const command of [['records', 'pipeline', 'incident', '0'.repeat(32), '--op', 'update']]) {
    const plain = await f.run(...command);
    const saved = await f.run(...command, '--out', `${command[0]}.json`);
    assert.deepEqual([plain.code, saved.code], [0, 0], plain.stdout + saved.stdout + saved.stderr);
    assert.equal(fs.readFileSync(f.file(`${command[0]}.json`), 'utf8'), plain.stdout);
  }
  const root = await f.run('--json', '--out', 'commands.json');
  assert.equal(root.code, 0, root.stdout + root.stderr);
  assert.ok(JSON.parse(root.stdout).data.fields.commands.count > 50);
  assert.ok(JSON.parse(fs.readFileSync(f.file('commands.json'), 'utf8')).data.commands.length > 50);
  const taken = await f.run('--json', '--out', 'commands.json');
  assert.equal(taken.code, 2);
  assert.match(JSON.parse(taken.stdout).error, /already exists/);
  const skill = await f.run('skill', 'fetch', '--out', 'skill.md');
  assert.equal(skill.code, 0, skill.stdout + skill.stderr);
  assert.equal(fs.readFileSync(f.file('skill.md'), 'utf8'), (await f.run('skill', 'fetch')).stdout);
  f.env.NODE_OPTIONS = `--import=data:text/javascript,${encodeURIComponent("import fs from 'node:fs'; fs.writeFileSync = () => { throw new Error('disk full'); };")}`;
  const full = await f.run('--json', '--out', 'full.json');
  assert.equal(full.code, 1);
  assert.match(full.stderr, /not saved to full\.json \(disk full\)/);
});

// A list piped into an agent's context is read whole; past a size, stderr names --out once.
test('a large list printed to a pipe names --out on stderr; a small one, --out - and a saved one do not', async t => {
  const f = await fixture(t);
  const small = await f.run(...list, '--json');
  assert.equal(small.code, 0);
  assert.doesNotMatch(small.stderr, /--out/);
  f.rows = 60;
  const large = await f.run(...list, '--json');
  assert.equal(large.code, 0);
  assert.equal(JSON.parse(large.stdout).data.records.length, 60);
  assert.match(large.stderr, /^Hint: this list printed \d+ characters; --out <file> saves it and prints a summary and a sample\.$/m);
  const all = await f.run(...list, '--json', '--out', '-');
  assert.equal(all.stdout, large.stdout);
  assert.doesNotMatch(all.stderr, /--out/);
  const saved = await f.run(...list, '--json', '--out', 'rows.json');
  assert.equal(saved.code, 0);
  assert.doesNotMatch(saved.stderr, /Hint:/);
});

test('the hint counts what was printed, in any format, and never reaches a terminal', () => {
  const rows = Array.from({ length: 60 }, (_, i) => ({ sys_id: String(i % 10).repeat(32), number: `INC${i}`, short_description: 'x'.repeat(400) }));
  const run = (format, isTTY = false, records = rows) => {
    let out = '', err = '';
    const w = new OutputWriter({ format, writer: { isTTY, write: c => { out += c; } }, errorWriter: { write: c => { err += c; } } });
    w.ok({ records });
    return { out, err };
  };
  for (const format of ['json', 'csv', 'tsv', 'quiet']) {
    const { out, err } = run(format);
    assert.match(err, new RegExp(`printed ${out.length} characters`), format);
  }
  assert.equal(run('json', false, rows.slice(0, 5)).err, '');
  assert.equal(run('json', true).err, '');
  let err = '';
  new OutputWriter({ format: 'json', writer: { write: () => {} }, errorWriter: { write: c => { err += c; } } }).ok({ record: rows[0], text: 'x'.repeat(50000) });
  assert.equal(err, '', 'a single record is not a list');
});
