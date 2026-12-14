// Real stdio startup smoke: spawn the published entry point, speak MCP as an
// independent client, and prove the fixture read works without a CLI envelope
// leaking onto stdout. One process for the success path, one for startup error.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
const bases = [];
after(() => { for (const base of bases) fs.rmSync(base, { recursive: true, force: true }); });

function isolated() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-mcp-stdio-'));
  bases.push(base);
  fs.mkdirSync(path.join(base, 'servicenow'), { recursive: true });
  return base;
}

function envFor(base) {
  return {
    ...process.env,
    HOME: base, XDG_CONFIG_HOME: base, XDG_CACHE_HOME: base,
    JSN_DATA_HOME: path.join(base, 'data'),
    SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret',
    JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_PROMPTS: '1',
  };
}

function writeConfig(base, instance) {
  fs.writeFileSync(path.join(base, 'servicenow', 'config.json'), JSON.stringify({
    default_profile: 'work',
    profiles: { work: { instance_url: instance, auth_method: 'basic', username: 'fixture' } },
  }));
}

test('real jsn mcp stdio client starts, discovers, describes and completes a fixture read', async t => {
  const requests = [];
  const http = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    requests.push({ method: req.method, path: url.pathname, query: url.search });
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/angular.do' || url.pathname === '/api/now/ui/user/current_user') {
      res.end(JSON.stringify({ result: { user_name: 'fixture' } }));
      return;
    }
    res.end(JSON.stringify({ result: [{ sys_id: '072d16e4c3cd9b5068353eec05013105', number: 'INC0010001', short_description: 'Synthetic fixture' }] }));
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  t.after(() => { http.closeAllConnections?.(); http.close(); });
  const base = isolated();
  const instance = `http://127.0.0.1:${http.address().port}`;
  writeConfig(base, instance);
  const child = spawn(process.execPath, [cli, 'mcp', '--profile', 'work'], { env: envFor(base), stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  const stderr = [];
  child.stderr.on('data', chunk => stderr.push(String(chunk)));
  const lines = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  let nextId = 0;
  lines.on('line', line => {
    const message = JSON.parse(line);
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  });
  const request = (method, params) => {
    const id = ++nextId;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 8000);
      pending.set(id, message => { clearTimeout(timer); resolve(message); });
    });
  };

  const init = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'jsn-test-client', version: '1' } });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  assert.equal(init.result.serverInfo.name, 'jsn');
  assert.equal(init.result.protocolVersion, '2025-06-18');
  const list = await request('tools/list', {});
  assert.deepEqual(list.result.tools.map(tool => tool.name), ['jsn_search', 'jsn_describe', 'jsn_execute']);
  const described = await request('tools/call', { name: 'jsn_describe', arguments: { args: ['incidents', 'list'] } });
  assert.equal(JSON.parse(described.result.content[0].text).path.join(' '), 'incidents list');
  const read = await request('tools/call', { name: 'jsn_execute', arguments: { args: ['records', 'list', '--table', 'incident', '--limit', '5'] } });
  const body = JSON.parse(read.result.content[0].text);
  assert.equal(read.result.isError, false);
  assert.equal(body.data.records[0].number, 'INC0010001');
  assert.equal(requests.filter(item => item.path === '/api/now/table/incident').length, 1);
  assert.equal(requests.filter(item => item.path.startsWith('/api/now/table/') && item.method !== 'GET').length, 0);
  assert.deepEqual(stderr, []);

  child.stdin.end();
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
});

test('real jsn mcp startup failure stays off stdout', async () => {
  const base = isolated();
  writeConfig(base, 'http://127.0.0.1:1');
  const child = spawn(process.execPath, [cli, 'mcp', '--profile', 'absent', '--json'], { env: envFor(base), stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const [code] = await once(child, 'exit');
  assert.notEqual(code, 0);
  assert.equal(stdout, '');
  assert.match(stderr, /Unknown profile/);
});
