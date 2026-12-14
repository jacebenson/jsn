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
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { directory, instance, requests };
}

function serverFor(profile, extra = {}) {
  return createMcpServer({
    profile,
    readOnly: extra.readOnly === true,
    aiAccess: extra.aiAccess || null,
    surface: cliModule.cli,
    buildCLI: cliModule.buildCLI,
    version: '5.8.10-test',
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
  const { requests } = await fixture(t);
  const server = serverFor('work');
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
  const { requests } = await fixture(t);
  const server = serverFor('work');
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
  const { requests } = await fixture(t, { profiles: {
    ro: { read_only: true },
    ai0: { ai_access: 'AI:0' },
    aiw: { ai_access: 'AI:W' },
    noupdate: { preferences: { operations: { update: false } } },
  } });
  const read = ['records', 'list', '--table', 'incident'];
  const update = ['records', 'update', '--table', 'incident', '--sys-id', ROW, '-f', 'short_description=x'];

  const before = requests.length;
  assert.equal(refused(await call(serverFor('ro', { readOnly: true }), 'jsn_execute', update)).code, 'read_only');
  assert.equal(requests.length, before, 'read-only refusal sent no request');
  assert.equal(refused(await call(serverFor('ai0', { aiAccess: 'AI:0' }), 'jsn_execute', read)).code, 'ai_access_denied');
  assert.equal(requests.length, before, 'AI:0 refusal sent no request');
  assert.equal(refused(await call(serverFor('aiw', { aiAccess: 'AI:W' }), 'jsn_execute', ['flows', 'test'])).code, 'ai_access_denied');
  assert.equal(requests.length, before, 'AI:W execution refusal sent no request');
  assert.equal(refused(await call(serverFor('noupdate'), 'jsn_execute', update)).code, 'operation_denied');
  assert.equal(requests.length, before, 'disabled-operation refusal sent no request');
  assert.equal(refused(await call(serverFor('work'), 'jsn_execute',
    ['records', 'delete', '--table', 'incident', '--sys-id', ROW])).code, 'confirmation_required');

  for (const args of [
    ['--profile', 'ro', ...read],
    ['--instance', 'http://elsewhere.invalid', ...read],
    ['records', 'update', '--table', 'incident', '--sys-id', ROW, '-f', 'x=y', '--force'],
    ['records', 'update', '--table', 'incident', '--sys-id', ROW, '-f', 'x=y', '--yes'],
    ['-p', 'ro', ...read],
    ['records', 'list', '--table', 'incident', '--quiet'],
    ['records', 'create', '--table', 'incident', '--data-stdin'],
  ]) {
    const count = requests.length;
    assert.equal(refused(await call(serverFor('work'), 'jsn_execute', args)).code, 'mcp_boundary', args.join(' '));
    assert.equal(requests.length, count, `boundary refusal sent no request: ${args.join(' ')}`);
  }
  assert.deepEqual(requests.filter(request => request.url.pathname.startsWith('/api/now/table/') && request.method !== 'GET'), [],
    'every refusal left instance records untouched');
});

test('MCP rejects malformed calls without corrupting the protocol stream', async t => {
  await fixture(t);
  const server = serverFor('work');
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
  await fixture(t, { respond: (_request, res) => {
    res.statusCode = 401;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: { message: 'token fixture-secret rejected' } }));
  } });
  const server = serverFor('work');
  const response = await call(server, 'jsn_execute', ['records', 'list', '--table', 'incident']);
  const body = refused(response);
  assert.equal(body.code, 'auth_error');
  assert.doesNotMatch(response.result.content[0].text, /fixture-secret/);
  assert.ok(body.hint);
});
