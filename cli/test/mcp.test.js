// MCP boundary outcomes: a real in-process CLI execution behind the stdio
// protocol, with fixture config/transport. No personal profile or keyring.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-mcp-base-'));
process.env.HOME = base;
process.env.XDG_CONFIG_HOME = base;
process.env.XDG_CACHE_HOME = base;
process.env.JSN_DATA_HOME = path.join(base, 'data');
process.env.JSN_NO_VERSION_CHECK = '1';
process.env.JSN_NO_SKILL_CHECK = '1';
process.env.JSN_NO_PROMPTS = '1';

const cliModule = await import('../src/cli.js');
const { createMcpServer, serveStdio } = await import('../src/mcp/server.js');

after(() => fs.rmSync(base, { recursive: true, force: true }));

const ROW = '072d16e4c3cd9b5068353eec05013105';

class Capture extends Writable {
  constructor() { super(); this.buffer = ''; }
  _write(chunk, _encoding, callback) { this.buffer += chunk.toString(); callback(); }
}

function configFile(directory, profiles, preferences = undefined) {
  const dir = path.join(directory, 'servicenow');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    default_profile: 'work', profiles,
    ...(preferences ? { preferences } : {}),
  }));
}

async function fixture(t, { profiles = {}, preferences, respond } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-mcp-'));
  const requests = [];
  let current = { sys_id: ROW, number: 'INC0010001', short_description: 'Fixture' };
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const entry = { method: req.method, url: new URL(req.url, 'http://fixture.invalid'), body, headers: req.headers };
    requests.push(entry);
    if (respond) { respond(entry, res); return; }
    res.setHeader('Content-Type', 'application/json');
    if (entry.url.pathname === '/angular.do' || entry.url.pathname === '/api/now/ui/user/current_user') {
      res.end(JSON.stringify({ result: { user_name: 'fixture' } }));
      return;
    }
    if (req.method === 'GET' && entry.url.pathname === '/api/now/table/sys_db_object') {
      res.end(JSON.stringify({ result: [{ sys_id: 'table', name: 'incident', super_class: '' }] }));
      return;
    }
    if (req.method === 'GET' && entry.url.pathname === '/api/now/table/sys_dictionary') {
      res.end(JSON.stringify({ result: [{ name: 'incident', element: 'short_description', internal_type: 'string', max_length: '160' }] }));
      return;
    }
    if (req.method === 'GET' && entry.url.pathname.startsWith('/api/now/table/')) {
      if (entry.url.pathname.includes(`/${ROW}`)) {
        res.end(JSON.stringify({ result: [current] }));
        return;
      }
      res.end(JSON.stringify({ result: [current] }));
      return;
    }
    if (req.method === 'PATCH' || req.method === 'PUT') {
      current = { ...current, ...(body ? JSON.parse(body) : {}) };
      res.end(JSON.stringify({ result: current }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { message: 'unexpected fixture request' } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const instance = `http://127.0.0.1:${server.address().port}`;
  configFile(directory, Object.fromEntries(Object.entries({ work: {}, ...profiles }).map(([name, extra]) => [
    name, { instance_url: instance, auth_method: 'basic', username: 'fixture', ...extra },
  ])), preferences);
  const saved = { ...process.env };
  Object.assign(process.env, {
    HOME: directory, XDG_CONFIG_HOME: directory, XDG_CACHE_HOME: directory,
    JSN_DATA_HOME: path.join(directory, 'data'),
    SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret',
    JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_PROMPTS: '1',
  });
  t.after(async () => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { directory, instance, requests };
}

function serverFor(profile, extra = {}) {
  return createMcpServer({
    profile,
    instance: extra.instance || '',
    readOnly: extra.readOnly === true,
    aiAccess: extra.aiAccess || null,
    surface: cliModule.cli,
    version: '5.8.10-test',
    ...(extra.commandTimeoutMs ? { commandTimeoutMs: extra.commandTimeoutMs } : {}),
  });
}

let nextId = 1;
async function call(server, name, args) {
  const response = await server.handleMessage({
    jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: { args } },
  });
  return response;
}
function envelope(response) {
  assert.equal(response.result.isError, false, JSON.stringify(response.result.content));
  return JSON.parse(response.result.content[0].text);
}
function refused(response) {
  assert.equal(response.result.isError, true, JSON.stringify(response.result.content));
  return JSON.parse(response.result.content[0].text);
}

test('MCP discovers three tools, describes a parser command, and completes an allowed read', async t => {
  const { requests, instance } = await fixture(t);
  const server = serverFor('work', { instance });
  const init = await server.handleMessage({ jsonrpc: '2.0', id: nextId++, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  assert.equal(init.result.serverInfo.name, 'jsn');
  assert.equal(init.result.protocolVersion, '2025-06-18');
  const list = await server.handleMessage({ jsonrpc: '2.0', id: nextId++, method: 'tools/list' });
  assert.deepEqual(list.result.tools.map(tool => tool.name), ['jsn_search', 'jsn_describe', 'jsn_execute']);

  const search = await server.handleMessage({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name: 'jsn_search', arguments: { query: 'incidents' } } });
  const found = JSON.parse(search.result.content[0].text);
  assert.ok(found.results.some(result => result.args[0] === 'incidents'));

  const describe = await server.handleMessage({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name: 'jsn_describe', arguments: { args: ['incidents', 'list'] } } });
  const described = JSON.parse(describe.result.content[0].text);
  assert.equal(described.path.join(' '), 'incidents list');
  assert.ok(described.options.some(option => option.name === 'query'));

  const response = await call(server, 'jsn_execute', ['records', 'list', '--table', 'incident', '--limit', '5']);
  const body = envelope(response);
  assert.equal(body.data.records[0].number, 'INC0010001');
  const tableReads = requests.filter(request => request.method === 'GET' && request.url.pathname === '/api/now/table/incident');
  assert.equal(tableReads.length, 1);
  assert.equal(tableReads[0].url.searchParams.get('sysparm_limit'), '5');
  assert.deepEqual(requests.filter(request => request.url.pathname.startsWith('/api/now/table/') && request.method !== 'GET'), []);
});

test('MCP allowed edit reaches the transport with the exact intended request', async t => {
  const { requests, instance } = await fixture(t);
  const server = serverFor('work', { instance });
  const response = await call(server, 'jsn_execute',
    ['records', 'update', '--table', 'incident', '--sys-id', ROW, '-f', 'short_description=Updated by MCP']);
  const body = envelope(response);
  assert.equal(body.ok, true);
  const writes = requests.filter(request => request.method !== 'GET' && request.url.pathname.startsWith('/api/now/table/'));
  assert.equal(writes.length, 1);
  assert.equal(writes[0].method, 'PUT');
  assert.equal(writes[0].url.pathname, `/api/now/table/incident/${ROW}`);
  assert.deepEqual(JSON.parse(writes[0].body), { short_description: 'Updated by MCP' });
});

test('MCP refuses restricted profiles, disabled operations, missing approval and boundary overrides with zero writes', async t => {
  const { requests, instance } = await fixture(t, { profiles: {
    ro: { read_only: true },
    ai0: { ai_access: 'AI:0' },
    aiw: { ai_access: 'AI:W' },
    noupdate: { preferences: { operations: { update: false } } },
  } });
  const read = ['records', 'list', '--table', 'incident'];
  const update = ['records', 'update', '--table', 'incident', '--sys-id', ROW, '-f', 'short_description=x'];

  const before = requests.length;
  assert.equal(refused(await call(serverFor('ro', { readOnly: true, instance }), 'jsn_execute', update)).code, 'read_only');
  assert.equal(requests.length, before, 'read-only refusal sent no request');
  assert.equal(refused(await call(serverFor('ai0', { aiAccess: 'AI:0', instance }), 'jsn_execute', read)).code, 'ai_access_denied');
  assert.equal(requests.length, before, 'AI:0 refusal sent no request');
  assert.equal(refused(await call(serverFor('aiw', { aiAccess: 'AI:W', instance }), 'jsn_execute', ['flows', 'test'])).code, 'ai_access_denied');
  assert.equal(requests.length, before, 'AI:W execution refusal sent no request');
  assert.equal(refused(await call(serverFor('noupdate', { instance }), 'jsn_execute', update)).code, 'operation_denied');
  assert.equal(requests.length, before, 'disabled-operation refusal sent no request');
  assert.equal(refused(await call(serverFor('work', { instance }), 'jsn_execute',
    ['records', 'delete', '--table', 'incident', '--sys-id', ROW])).code, 'confirmation_required');

  for (const args of [
    ['--profile', 'ro', ...read],
    ['--instance', 'http://elsewhere.invalid', ...read],
    ['--p', 'ro', ...read],
    ['--i', 'http://elsewhere.invalid', ...read],
    ['records', 'update', '--table', 'incident', '--sys-id', ROW, '-f', 'x=y', '--force'],
    ['records', 'update', '--table', 'incident', '--sys-id', ROW, '-f', 'x=y', '--yes'],
    ['records', 'update', '--table', 'incident', '--sys-id', ROW, '-f', 'x=y', '--elevate', 'security_admin'],
    ['records', 'update', '--table', 'incident', '--sys-id', ROW, '-f', 'x=y', '--elevate-yes'],
    ['-p', 'ro', ...read],
    ['records', 'list', '--table', 'incident', '--quiet'],
    ['records', 'list', '--table', 'incident', '--S'],
    ['records', 'list', '--table', 'incident', '--select', 'data.records'],
    ['-o', 'host-path.txt', ...read],
    ['--o', 'host-path.txt', ...read],
    ['--overwrite', ...read],
    ['--help', ...read],
    ['records', 'create', '--table', 'incident', '--data-stdin'],
    ['records', 'create', '--table', 'incident', '--dataStdin'],
    ['records', 'bulk', '--table', 'incident', '--data-file', 'host.json'],
    ['skipped-updates', 'process', '--confirm', 'digest'],
    ['records', 'update', '--table', 'incident', '--sys-id', ROW, '-f', 'short_description=@/nonexistent-mcp-host-file'],
    ['records', 'update', '--table', 'incident', '--sys-id', ROW, '--field=short_description=@/nonexistent-mcp-host-file'],
  ]) {
    const count = requests.length;
    const code = refused(await call(serverFor('work', { instance }), 'jsn_execute', args)).code;
    assert.ok(['mcp_boundary', 'mcp_host_io', 'mcp_unknown_option'].includes(code), `${args.join(' ')} -> ${code}`);
    assert.equal(requests.length, count, `boundary refusal sent no request: ${args.join(' ')}`);
  }
  assert.deepEqual(requests.filter(request => request.url.pathname.startsWith('/api/now/table/') && request.method !== 'GET'), [],
    'every refusal left instance records untouched');
});

test('MCP rejects malformed calls without corrupting the protocol stream', async t => {
  const { instance } = await fixture(t);
  const server = serverFor('work', { instance });
  for (const [name, args] of [['jsn_execute', 'records list'], ['jsn_execute', []],
    ['jsn_execute', ['not-a-command']], ['jsn_execute', ['auth', 'status']]]) {
    const response = await call(server, name, args);
    assert.equal(response.result.isError, true, `${name} ${JSON.stringify(args)}`);
    JSON.parse(response.result.content[0].text);
  }
  const unknown = await server.handleMessage({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name: 'nope', arguments: {} } });
  assert.equal(unknown.error.code, -32602);
  assert.deepEqual((await server.handleMessage({ jsonrpc: '2.0', id: nextId++, method: 'ping' })).result, {});

  const input = new PassThrough();
  const output = new Capture();
  const running = serveStdio(server, { input, output });
  input.write('not json\n');
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 900, method: 'tools/list' })}\n`);
  input.end();
  await running;
  const lines = output.buffer.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(lines.map(line => line.id), [null, 900]);
  assert.equal(lines[0].error.code, -32700);
  assert.equal(lines[1].result.tools.length, 3);
});

test('MCP reports authentication failure actionably without exposing fixture credentials', async t => {
  const { instance } = await fixture(t, { respond: (_request, res) => {
    res.statusCode = 401;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: { message: 'token fixture-secret rejected' } }));
  } });
  const server = serverFor('work', { instance });
  const response = await call(server, 'jsn_execute', ['records', 'list', '--table', 'incident']);
  const body = refused(response);
  assert.equal(body.code, 'auth_error');
  assert.doesNotMatch(response.result.content[0].text, /fixture-secret/);
  assert.ok(body.hint);
});

test('MCP enforces the startup read-only pin even when the profile is write-enabled', async t => {
  const { instance, requests } = await fixture(t);
  const server = serverFor('work', { instance, readOnly: true });
  const body = refused(await call(server, 'jsn_execute',
    ['records', 'update', '--table', 'incident', '--sys-id', ROW, '-f', 'short_description=x']));
  assert.equal(body.code, 'mcp_profile_mismatch');
  assert.deepEqual(requests.filter(request => request.url.pathname.startsWith('/api/now/table/') && request.method !== 'GET'), []);
});

test('MCP refuses host-file, streaming and session commands before any request or file write', async t => {
  const { instance, requests, directory } = await fixture(t);
  const secret = path.join(directory, 'host-secret.txt');
  const outside = path.join(directory, 'outside.txt');
  fs.writeFileSync(secret, 'HOST-SECRET-CONTENT');
  const server = serverFor('work', { instance });
  for (const args of [
    ['attachments', 'download', 'attachment-id'],
    ['attachments', 'download', 'attachment-id', '-o', outside, '--overwrite'],
    ['attachments', 'upload', secret, '--table', 'incident', '--sys-id', ROW],
    ['attachments', 'upload', secret, '--table', 'incident', '--sys-id', ROW, '--force'],
    ['logs', 'follow'],
    ['records', 'watch', '--table', 'incident', '--sys-id', ROW],
    ['records', 'export', '--table', 'incident'],
    ['records', 'import', secret],
    ['updatesets', 'export', 'some-set'],
    ['flows', 'export', 'some-flow'],
    ['elevate', 'enable', 'security_admin'],
    ['document'],
    ['midservers', 'list'],
  ]) {
    const before = requests.length;
    const body = refused(await call(server, 'jsn_execute', args));
    assert.ok(['mcp_command_not_allowed', 'mcp_host_io'].includes(body.code), `${args.join(' ')} -> ${body.code}`);
    assert.equal(requests.length, before, `${args.join(' ')} sent no request`);
  }
  assert.equal(fs.existsSync(outside), false, 'no attachment download wrote a host file');
});

test('MCP carries the opaque confirmation hint without suggesting --force', async t => {
  const { instance } = await fixture(t);
  const body = refused(await call(serverFor('work', { instance }), 'jsn_execute',
    ['records', 'delete', '--table', 'incident', '--sys-id', ROW]));
  assert.equal(body.code, 'confirmation_required');
  assert.doesNotMatch(body.hint, /--force/);
  assert.match(body.hint, /operator/i);
});

test('MCP bounds a hanging command with a deadline and remains usable', async t => {
  const { instance } = await fixture(t, { respond: (entry, res) => {
    if (entry.url.pathname === '/api/now/table/incident') return; // never answer
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ result: [] }));
  } });
  const server = serverFor('work', { instance, commandTimeoutMs: 150 });
  const body = refused(await call(server, 'jsn_execute', ['records', 'list', '--table', 'incident']));
  assert.equal(body.code, 'mcp_timeout');
  assert.deepEqual((await server.handleMessage({ jsonrpc: '2.0', id: nextId++, method: 'ping' })).result, {});
});

test('MCP refuses an oversized request line before parsing and keeps serving', async t => {
  const { instance } = await fixture(t);
  const server = serverFor('work', { instance });
  const input = new PassThrough();
  const output = new Capture();
  const running = serveStdio(server, { input, output });
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'jsn_execute', arguments: { args: ['x'.repeat(300 * 1024)] } } })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\n`);
  input.end();
  await running;
  const lines = output.buffer.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(lines[0].id, null);
  assert.equal(lines[0].error.code, -32600);
  assert.deepEqual(lines[1].result, {});
});

test('MCP refuses a log follower without stray stdout and exits on stdin close', async t => {
  const { instance } = await fixture(t);
  const server = serverFor('work', { instance });
  const input = new PassThrough();
  const output = new Capture();
  const running = serveStdio(server, { input, output });
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'jsn_execute', arguments: { args: ['logs', 'follow'] } } })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\n`);
  input.end();
  await Promise.race([
    running,
    new Promise((_, reject) => setTimeout(() => reject(new Error('MCP server did not exit after stdin close')), 2000)),
  ]);
  const lines = output.buffer.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(JSON.parse(lines[0].result.content[0].text).code, 'mcp_command_not_allowed');
  assert.deepEqual(lines[1].result, {});
  assert.equal(lines.length, 2, 'no raw CLI output after the protocol responses');
});

test('MCP cancels an active command and keeps the protocol responsive', async t => {
  const { instance } = await fixture(t, { respond: (entry, res) => {
    if (entry.url.pathname === '/api/now/table/incident') return; // never answer
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ result: [] }));
  } });
  const server = serverFor('work', { instance, commandTimeoutMs: 5000 });
  const input = new PassThrough();
  const output = new Capture();
  const running = serveStdio(server, { input, output });
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'jsn_execute', arguments: { args: ['records', 'list', '--table', 'incident'] } } })}\n`);
  await new Promise(resolve => setTimeout(resolve, 100));
  input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\n`);
  input.end();
  await Promise.race([
    running,
    new Promise((_, reject) => setTimeout(() => reject(new Error('MCP server did not exit after cancellation')), 2000)),
  ]);
  const lines = output.buffer.trim().split('\n').map(line => JSON.parse(line));
  const cancelled = lines.find(line => line.id === 1);
  assert.equal(JSON.parse(cancelled.result.content[0].text).code, 'mcp_cancelled');
  assert.deepEqual(lines.find(line => line.id === 2).result, {});
});

test('MCP blocks indirect host-file reads while preserving inline and escaped field values', async t => {
  const { instance, requests } = await fixture(t);
  const server = serverFor('work', { instance });
  const markerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-mcp-marker-'));
  t.after(() => fs.rmSync(markerDir, { recursive: true, force: true }));
  const markerFile = path.join(markerDir, 'secret.txt');
  const markerValue = 'MCP_HOST_FILE_SECRET_DO_NOT_EXFILTRATE';
  fs.writeFileSync(markerFile, markerValue, 'utf8');

  for (const args of [
    ['records', 'update', '--table', 'incident', '--sys-id', ROW, '-f', `short_description=@${markerFile}`],
    ['records', 'update', '--table', 'incident', '--sys-id', ROW, '--field', `short_description=@${markerFile}`],
    ['records', 'update', '--table', 'incident', '--sys-id', ROW, `--field=short_description=@${markerFile}`],
    ['records', 'update', '--table', 'incident', '--sys-id', ROW, `-f=short_description=@${markerFile}`],
    ['records', 'update', '--table', 'incident', '--sys-id', ROW, `--f=short_description=@${markerFile}`],
  ]) {
    const count = requests.length;
    const body = refused(await call(server, 'jsn_execute', args));
    assert.equal(body.code, 'mcp_host_io', `${args.join(' ')} -> ${body.code}`);
    assert.equal(requests.length, count, `field-file refusal sent no request: ${args.join(' ')}`);
    assert.ok(!JSON.stringify(body).includes(markerValue), 'marker content never leaked in error');
  }

  for (const args of [
    ['spwidgets', 'create', '--id', 'w', '--name', 'W', '--template', markerFile],
    ['scrapi', 'create', '--name', 'Api', '--endpoint', `ep:GET:/x:${markerFile}`],
  ]) {
    const count = requests.length;
    const body = refused(await call(server, 'jsn_execute', args));
    assert.equal(body.code, 'mcp_command_not_allowed', `${args.join(' ')} -> ${body.code}`);
    assert.equal(requests.length, count, `host-file command refusal sent no request: ${args.join(' ')}`);
  }

  const atfDef = JSON.stringify({ name: 't', steps: [{ step_config: 'Run Server Side Script', inputs: { script: { file: markerFile } } }] });
  const atfBody = refused(await call(server, 'jsn_execute', ['atf', 'create', '--dry-run', '--data', atfDef]));
  assert.match(atfBody.error, /host file|outside the MCP surface/i);
  assert.ok(!JSON.stringify(atfBody).includes(markerValue), 'ATF file refusal never leaked marker');
  assert.deepEqual(requests.filter(r => r.method !== 'GET'), [], 'ATF file refusal sent no write request');

  const inlineRes = await call(server, 'jsn_execute', ['records', 'update', '--table', 'incident', '--sys-id', ROW, '-f', 'short_description=inline value']);
  assert.equal(inlineRes.result.isError, false, 'inline field update still succeeds');
  const escapedRes = await call(server, 'jsn_execute', ['records', 'update', '--table', 'incident', '--sys-id', ROW, '-f', 'short_description=@@literal-at']);
  assert.equal(escapedRes.result.isError, false, 'escaped @@ literal still succeeds');
  const patches = requests.filter(r => (r.method === 'PATCH' || r.method === 'PUT') && r.url.pathname === `/api/now/table/incident/${ROW}`);
  assert.equal(patches.length, 2);
  assert.equal(JSON.parse(patches[0].body).short_description, 'inline value');
  assert.equal(JSON.parse(patches[1].body).short_description, '@literal-at');
  assert.ok(!requests.some(r => String(r.body || '').includes(markerValue)), 'marker content never sent over HTTP');
});
