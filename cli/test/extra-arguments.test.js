import assert from 'node:assert/strict';
import { test } from 'node:test';
import os from 'node:os';
import http from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';

const execute = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));

// Every endpoint answers as if the read or the write worked, so only the parser can stop these commands.
test('public executable refuses words a command does not take with zero requests, and keeps variadic, nested and aliased commands', async t => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'jsn-extra-arguments-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(`${req.method} ${decodeURIComponent(req.url)}`);
    const row = { sys_id: '1'.repeat(32), number: 'INC0000001', name: 'Network', user_name: 'fixture', super_class: '' };
    res.setHeader('Content-Type', 'application/json');
    let sent = {}; try { sent = JSON.parse(body); } catch { /* a form post */ }
    res.end(JSON.stringify({ result: req.method === 'GET' ? [row] : { ...row, ...sent } }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await fs.mkdir(path.join(directory, 'servicenow'), { recursive: true });
  await fs.writeFile(path.join(directory, 'servicenow/config.json'), JSON.stringify({ default_profile: 'selected', profiles: {
    selected: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic', username: 'fixture' },
  } }));
  const env = loopbackFixtureEnv({ HOME: directory, XDG_CONFIG_HOME: directory, XDG_CACHE_HOME: directory, JSN_DATA_HOME: path.join(directory, 'data'), PATH: '',
    SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_PROMPTS: '1', JSN_NO_HEADER: '1' });
  const run = async args => {
    requests.length = 0;
    const result = await execute(process.execPath, [...loopbackCredentialArgs, cli, ...args, '--json'], { cwd: directory, env, timeout: 20000 })
      .then(({ stdout }) => ({ code: 0, stdout }), error => ({ code: error.code, stdout: error.stdout }));
    return { ...result, requests: [...requests] };
  };

  for (const [args, error, hint] of [
    [['groups', 'delete', 'Network', 'Team', '--force'], 'Unexpected argument: Team. This command takes <name>, --force. Quote a value that has spaces: "Network Team".', 'Run "jsn groups delete --help" for usage.'],
    [['groups', 'show', 'Network', 'CAB', 'Managers'], 'Unexpected arguments: CAB Managers. This command takes <name>, --essential. Quote a value that has spaces: "Network CAB Managers".', 'Run "jsn groups show --help" for usage.'],
    [['groups', 'get', 'Network', 'Team'], 'Unexpected argument: Team. This command takes <name>, --essential. Quote a value that has spaces: "Network Team".', 'Run "jsn groups show --help" for usage.'],
    [['incidents', 'list', 'extra', '--limit', '1'], 'Unexpected argument: extra. This command takes --identifier-field, --display-values, --query, --columns, --limit, --offset. Quote any value that has spaces.', 'Run "jsn incidents list --help" for usage.'],
    [['records', 'inspect', 'incident', 'INC0000060', 'extra'], 'Unexpected argument: extra. This command takes <table>, <identifier>. Quote any value that has spaces.', 'Run "jsn records inspect --help" for usage.'],
    [['flows', 'why', 'Daily', 'sync', '--record', 'incident:INC0000001'], 'Unexpected argument: sync. Quote a flow name that has spaces: "Daily sync".', ''],
    [['flows', 'why', 'Daily', 'sync', '--record', 'incident', 'INC0000001'], 'Unexpected argument: sync. Quote a flow name that has spaces: "Daily sync".', ''],
  ]) {
    const result = await run(args);
    assert.deepEqual([result.code, result.requests], [2, []], args.join(' '));
    const output = JSON.parse(result.stdout);
    assert.deepEqual([output.code, output.error, output.hint], ['usage_error', error, hint], args.join(' '));
  }

  const reaches = async (args, ...expected) => {
    const result = await run(args);
    for (const request of expected) assert.ok(result.code !== 2 && result.requests.some(line => line.includes(request)), `${args.join(' ')} sent ${result.requests.join(' | ')}: ${result.stdout}`);
    return result;
  };
  await reaches(['groups', 'delete', 'Network Team', '--force'], 'name=Network+Team&', 'DELETE /api/now/table/sys_user_group/');
  await reaches(['groups', 'get', 'Network'], 'name=Network&');
  await reaches(['flows', 'triggers', 'list', '--limit', '1'], '/api/now/table/sys_hub_trigger_template');
  await reaches(['transactions', 'active'], 'GET /loading_transactions.do');
  await reaches(['scrapi', 'search', 'incident', 'table'], 'GET /api/now/doc/services');
  await reaches(['flows', 'why', 'Daily sync', '--record', 'incident', 'INC0000001'], 'INC0000001');
  // Breadcrumbs quote names, so following one acts on the record it names.
  const crumb = async (args, action) => JSON.parse((await run([...args, '--verbose'])).stdout).breadcrumbs.find(item => item.action === action).cmd;
  assert.equal(await crumb(['groups', 'create', '--name', 'Network Team'], 'view'), "jsn groups show 'Network Team'");
  assert.equal(await crumb(['includes', 'show', 'My Rule'], 'delete'), "jsn includes delete 'My Rule'");
  const ticket = (await crumb(['tickets', 'list', '--limit', '1'], 'create')).match(/"[^"]*"|\S+/g).map(word => word.replace(/^"|"$/g, ''));
  assert.equal(JSON.parse((await reaches(ticket.slice(1), 'POST /api/now/table/task')).stdout).data.short_description, 'New ticket');
  const find = await run(['find', 'delete', 'a', 'group']);
  assert.deepEqual([find.code, find.requests], [0, []]);
  assert.ok(JSON.parse(find.stdout).ok);
});
