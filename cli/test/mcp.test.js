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
  let remoteState = 'loaded';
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
    if (entry.url.pathname === '/api/now/table/sys_remote_update_set') {
      res.end(JSON.stringify({ result: [{ sys_id: ROW, name: 'Fixture set', state: remoteState }] }));
      return;
    }
    if (entry.url.pathname.startsWith('/api/now/table/sys_user')) {
      res.end(JSON.stringify({ result: [{ sys_id: ROW, user_name: 'fixture.user', name: 'Fixture User', active: 'true', locked_out: 'true',
        password_needs_reset: 'false', failed_attempts: '5', last_login_time: '', web_service_access_only: 'false', internal_integration_user: 'false' }] }));
      return;
    }
    if (entry.url.pathname === '/api/now/table/sys_update_preview_problem') {
      res.end(JSON.stringify({ result: [] }));
      return;
    }
    if (req.method === 'POST' && entry.url.pathname === `/api/sn_cicd/update_set/preview/${ROW}`) {
      remoteState = 'previewed';
      res.end(JSON.stringify({ result: { status: '2', status_label: 'Successful', percent_complete: 100 } }));
      return;
    }
    if (req.method === 'DELETE' && entry.url.pathname === `/api/now/table/incident/${ROW}`) {
      current = null;
      res.statusCode = 204;
      res.end();
      return;
    }
    if (!current && entry.url.pathname.includes(`/${ROW}`)) {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: { message: 'No Record found' } }));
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
    ...(extra.approvalTimeoutMs ? { approvalTimeoutMs: extra.approvalTimeoutMs } : {}),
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

/** A stdio client that answers elicitation/create with `answer(request, client)`; undefined leaves it unanswered. */
async function stdioClient(t, server, { capabilities = {}, answer = () => undefined } = {}) {
  const input = new PassThrough();
  const waiting = new Map();
  const client = {
    asked: [], notified: [],
    send: message => input.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`),
    request(method, params, id = nextId++) {
      return new Promise(resolve => { waiting.set(id, resolve); client.send({ id, method, params }); });
    },
    execute: (args, id) => client.request('tools/call', { name: 'jsn_execute', arguments: { args } }, id),
  };
  let buffer = '';
  const output = new Writable({ write(chunk, _encoding, callback) {
    buffer += chunk.toString();
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      const message = JSON.parse(line);
      if (message.method === 'elicitation/create') {
        client.asked.push(message);
        const result = answer(message, client);
        if (result !== undefined) client.send({ id: message.id, ...result });
      } else if (message.method) client.notified.push(message);
      else waiting.get(message.id)?.(message);
    }
    callback();
  } });
  const running = serveStdio(server, { input, output });
  client.close = async () => { input.end(); await running; };
  t.after(client.close);
  await client.request('initialize', { protocolVersion: '2025-06-18', capabilities });
  return client;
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

  // Whatever search suggests, execute takes: the one JSON envelope is already the MCP output, and flags that stay
  // with the operator are never suggested.
  const suggest = async query => JSON.parse((await server.handleMessage({ jsonrpc: '2.0', id: nextId++, method: 'tools/call',
    params: { name: 'jsn_search', arguments: { query, limit: 20 } } })).result.content[0].text).results;
  const maps = (await suggest('field map')).find(result => result.args.join(' ').startsWith('import maps'));
  assert.deepEqual(maps.args, ['import', 'maps', '<target>']);
  assert.doesNotMatch(maps.invocation, /--json/);
  for (const query of ['', 'json', 'csv', 'help', 'yes', 'force', 'elevate', 'profile', 'timeout', 'file', 'out', 'delete', 'health']) {
    const results = await suggest(query);
    assert.equal(new Set(results.map(result => result.args.join(' '))).size, results.length, `"${query}" repeats a suggestion`);
    for (const { args } of results) {
      const body = JSON.parse((await call(serverFor('work', { instance, aiAccess: 'AI:0' }), 'jsn_execute', args)).result.content[0].text);
      assert.equal(body.code, 'ai_access_denied', `"${query}" suggested ${args.join(' ')} -> ${body.code}`);
    }
  }
  assert.deepEqual((await suggest('scheduled job health'))[0].args, ['scheduledjobs', 'health']);
  assert.ok((await suggest('')).some(result => result.args.join(' ') === 'acls'), 'a group is offered by its name');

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
    ['attachments', 'replace', secret, '--table', 'incident', '--sys-id', ROW, '--force'],
    ['attachments', 'download-all', '--sys-id', ROW, '-o', directory],
    ['logs', 'follow'],
    ['records', 'watch', '--table', 'incident', '--sys-id', ROW],
    ['records', 'export', '--table', 'incident'],
    ['records', 'import', secret],
    ['cmdb', 'identify', secret],
    ['cmdb', 'reconcile', secret],
    ['cmdb', 'identifiers', 'plan', secret],
    ['cmdb', 'identifiers', 'apply', secret, '--yes'],
    ['cmdb', 'reconciliation', 'plan', secret],
    ['cmdb', 'reconciliation', 'apply', secret, '--yes'],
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

test('MCP runs a command that needs approval once, and only after the person accepts it', async t => {
  const remove = ['records', 'delete', '--table', 'incident', '--sys-id', ROW];
  const preview = ['updatesets', 'preview', ROW];
  // POST /angular.do only opens the fixture session.
  const writes = requests => requests.filter(request => request.method !== 'GET' && request.url.pathname !== '/angular.do').map(request => `${request.method} ${request.url.pathname}`);
  const accept = { result: { action: 'accept', content: {} } };
  const elicitation = { elicitation: {} };

  // Accept: a command that asks first and one written around --yes each send their own request, once.
  for (const [args, flag, write] of [
    [remove, '--yes', `DELETE /api/now/table/incident/${ROW}`],
    [preview, '--yes', `POST /api/sn_cicd/update_set/preview/${ROW}`],
  ]) {
    const { requests, instance } = await fixture(t);
    const before = [];
    const client = await stdioClient(t, serverFor('work', { instance }), { capabilities: elicitation,
      answer: () => { before.push(...writes(requests)); return accept; } });
    const body = envelope(await client.execute(args));
    assert.equal(body.ok, true);
    assert.deepEqual(before, [], 'nothing is written before the answer');
    assert.deepEqual(writes(requests), [write]);
    assert.equal(client.asked.length, 1);
    const { message, requestedSchema } = client.asked[0].params;
    assert.ok(message.endsWith(`\nCommand: jsn --profile work --json ${args.join(' ')} ${flag}`), message);
    assert.ok(message.includes('Profile: work\n') && message.includes(`Instance: ${instance}\n`), message);
    assert.deepEqual(requestedSchema, { type: 'object', properties: {} });
    // The approval was for that one call: the same command asks again.
    if (args === preview) {
      envelope(await client.execute(['updatesets', 'preview', '--', ROW]));
      assert.equal(client.asked.length, 2);
      assert.ok(client.asked[1].params.message.includes(`updatesets preview --yes -- ${ROW}`), 'the flag never lands after --');
      assert.deepEqual(writes(requests), [write, write]);
    }
  }

  // Anything else is today's refusal, with zero writes.
  const { requests, instance } = await fixture(t);
  const refusal = refused(await call(serverFor('work', { instance }), 'jsn_execute', remove));
  assert.equal(refusal.code, 'confirmation_required');
  assert.deepEqual(Object.keys(refusal).sort(), ['code', 'error', 'hint', 'ok']);
  assert.doesNotMatch(refusal.hint, /--force|--yes/);
  assert.match(refusal.hint, /operator/i);
  for (const [name, capabilities, asked, answer] of [
    ['decline', elicitation, 1, () => ({ result: { action: 'decline' } })],
    ['cancel', elicitation, 1, () => ({ result: { action: 'cancel' } })],
    ['client error', elicitation, 1, () => ({ error: { code: -32603, message: 'no dialog' } })],
    ['malformed answer', elicitation, 1, () => ({ result: { content: { action: 'accept' } } })],
    ['answer to another request', elicitation, 1, (_message, client) => { client.send({ id: 'other', ...accept }); }],
    ['timeout', elicitation, 1, () => undefined],
    ['no elicitation', {}, 0, () => accept],
    ['URL elicitation only', { elicitation: { url: {} } }, 0, () => accept],
  ]) {
    const client = await stdioClient(t, serverFor('work', { instance, approvalTimeoutMs: 150 }), { capabilities, answer });
    assert.deepEqual(refused(await client.execute(remove)), refusal, name);
    assert.equal(client.asked.length, asked, name);
    if (name === 'timeout') {
      assert.deepEqual(client.notified.map(note => [note.method, note.params.requestId]), [['notifications/cancelled', client.asked[0].id]]);
      client.send({ id: client.asked[0].id, ...accept }); // too late to count
    }
    assert.deepEqual((await client.request('ping')).result, {}, name);
    await client.close();
    assert.deepEqual(writes(requests), [], `${name} wrote`);
  }

  // Cancelling the tool call withdraws its question, and the agent cannot approve itself or get past a guard by being approved.
  const cancelling = await stdioClient(t, serverFor('work', { instance }), { capabilities: elicitation,
    answer: (message, client) => { client.send({ method: 'notifications/cancelled', params: { requestId: 'doomed' } }); client.send({ id: message.id, ...accept }); } });
  assert.equal(refused(await cancelling.execute(remove, 'doomed')).code, 'mcp_cancelled');
  const approving = await stdioClient(t, serverFor('work', { instance }), { capabilities: elicitation, answer: () => accept });
  for (const [args, code] of [
    [[...remove, '--force'], 'mcp_boundary'],
    [[...preview, '--yes'], 'mcp_boundary'],
    [[...remove, '--elevate', 'security_admin', '--elevate-yes'], 'mcp_boundary'],
    [['skipped-updates', 'process', '--confirm', 'digest'], 'mcp_boundary'],
  ]) assert.equal(refused(await approving.execute(args)).code, code, args.join(' '));
  const dry = envelope(await approving.execute(['users', 'unlock', ROW]));
  assert.equal(dry.data.dry_run, true, 'a preview stays a preview');
  const pinned = await stdioClient(t, serverFor('work', { instance, readOnly: true }), { capabilities: elicitation, answer: () => accept });
  assert.equal(refused(await pinned.execute(remove)).code, 'mcp_profile_mismatch');
  assert.deepEqual([approving.asked, pinned.asked], [[], []]);
  assert.deepEqual(writes(requests), []);

  // A line break in an argument cannot forge a line of the question.
  const forging = await stdioClient(t, serverFor('work', { instance }), { capabilities: elicitation, answer: () => ({ result: { action: 'decline' } }) });
  await forging.execute([...remove, '--expect-scope', 'x\nProfile: sandbox']);
  assert.equal(forging.asked.length, 1);
  assert.doesNotMatch(forging.asked[0].params.message, /^Profile: sandbox/m);

  // An approved write that is stopped may have landed, so the answer is to check, never to retry.
  let stopped;
  const slow = await fixture(t, { respond: (entry, res) => {
    if (entry.method === 'DELETE') { stopped.send({ method: 'notifications/cancelled', params: { requestId: 'stopped' } }); return; }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ result: [{ sys_id: ROW, name: 'incident', super_class: '' }] }));
  } });
  stopped = await stdioClient(t, serverFor('work', { instance: slow.instance }), { capabilities: elicitation, answer: () => accept });
  const unknown = refused(await stopped.execute(remove, 'stopped'));
  assert.equal(unknown.code, 'mcp_cancelled');
  assert.match(unknown.hint, /outcome is unknown.*Check the target with a read/);
  assert.equal(writes(slow.requests).length, 1);

  // Global + Default is its own question, so accepting it never answers the command's; missing or wrong intent is refused unasked.
  const SET = 'b'.repeat(32), TASK = 'c'.repeat(32);
  let selected = SET;
  const custom = await fixture(t, { respond: ({ method, url, body }, res) => {
    const table = url.pathname.split('/')[4], query = url.searchParams.get('sysparm_query') || '';
    // A read by sys_id answers one object, a query a list.
    const byId = url.pathname.split('/').length > 5;
    const send = result => res.end(JSON.stringify({ result: byId && Array.isArray(result) ? result[0] : result }));
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname.endsWith('/concoursepicker/application')) return send({ current: 'global' });
    if (url.pathname.endsWith('/concoursepicker/updateset')) {
      if (method === 'PUT') selected = TASK;
      return send({ current: { sysId: selected } });
    }
    if (table === 'sys_user') return send([{ sys_id: ROW, user_name: 'fixture', name: 'Fixture' }]);
    if (table === 'sys_user_preference') return send([{ value: query.includes('apps.current_app') ? 'global' : selected, user: ROW }]);
    if (table === 'sys_scope') return send(query.includes('x_other') ? [{ sys_id: ROW, scope: 'x_other' }] : [{ sys_id: 'global', scope: 'global', name: 'Global' }]);
    if (table === 'sys_update_set') return send([{ application: 'global', 'application.scope': 'global', state: 'in progress',
      ...(`${url.pathname}${query}`.includes(TASK) || query.includes('Task set') || (query.includes('gs.getPreference') && selected === TASK) ? { sys_id: TASK, name: 'Task set' } : { sys_id: SET, name: 'Default' }) }]);
    if (table === 'sys_db_object') {
      const parent = { sys_id: SET, name: 'sys_metadata', super_class: '' };
      return send(byId ? parent : [query.includes('sys_script') ? { sys_id: ROW, name: 'sys_script', super_class: SET } : parent]);
    }
    if (method === 'DELETE') { res.statusCode = 204; res.end(); return undefined; }
    if (table === 'sys_script') return send(method === 'POST' ? { sys_id: ROW, ...JSON.parse(body) } : [{ sys_id: ROW, name: 'fixture', sys_scope: 'global' }]);
    return send({});
  } });
  const customizing = await stdioClient(t, serverFor('work', { instance: custom.instance }), { capabilities: elicitation, answer: () => accept });
  const create = ['records', 'create', '--table', 'sys_script', '--data', '{"name":"Fixture rule"}'];
  for (const intent of [[], ['--expect-scope', 'x_other', '--expect-update-set', 'Default']]) {
    assert.notEqual(refused(await customizing.execute([...create, ...intent])).code, 'confirmation_required');
  }
  assert.deepEqual([customizing.asked, writes(custom.requests)], [[], []]);
  const context = ['--expect-scope', 'global', '--expect-update-set', 'Default'];
  assert.equal(envelope(await customizing.execute([...create, ...context])).ok, true);
  assert.equal(customizing.asked.length, 1);
  assert.match(customizing.asked[0].params.message, /Global scope \+ Default update set/);
  assert.doesNotMatch(customizing.asked[0].params.message, /--force/);
  const record = `/api/now/table/sys_script/${ROW}`;
  const records = () => custom.requests.filter(({ method, url }) => method !== 'GET' && url.pathname.startsWith('/api/now/table/sys_script'))
    .map(({ method, url, body }) => [method, url.pathname, ...(body ? [JSON.parse(body)] : [])]);
  assert.deepEqual(records().splice(0), [['POST', '/api/now/table/sys_script', { name: 'Fixture rule' }]]);

  const drop = ['records', 'delete', '--table', 'sys_script', '--sys-id', ROW];
  const half = await stdioClient(t, serverFor('work', { instance: custom.instance }), { capabilities: elicitation,
    answer: (_message, client) => (client.asked.length === 1 ? accept : { result: { action: 'decline' } }) });
  assert.equal(refused(await half.execute([...drop, ...context])).code, 'confirmation_required');
  assert.deepEqual(half.asked.map(({ params }) => /Asks: (\w+ \w+)/.exec(params.message)[1]), ['Mutation in', 'Delete record']);
  assert.equal(records().length, 1, 'accepting the capture question alone deletes nothing');

  // The refused first run selects the set the task names; the approved result still says so.
  const switching = await stdioClient(t, serverFor('work', { instance: custom.instance }), { capabilities: elicitation, answer: () => accept });
  const switched = envelope(await switching.execute([...drop, '--expect-scope', 'global', '--expect-update-set', 'Task set']));
  assert.equal(switching.asked.length, 1);
  assert.deepEqual(switched.context.mutation.diagnostics.map(item => [item.code, item.previous_update_set.name]), [['selection_switched', 'Default']]);
  // Missing intent never points an MCP client at the approval flag or a shell command: the person approves in the client.
  const unnamed = refused(await switching.execute(drop)).hint;
  assert.match(unnamed, /--expect-update-set 'Task set'/);
  assert.doesNotMatch(unnamed, /--yes|The whole command/);
  assert.deepEqual(records().slice(1), [['DELETE', record]]);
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
