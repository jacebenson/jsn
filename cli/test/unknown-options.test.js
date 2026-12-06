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

// Every endpoint answers as if the write or the read worked, so only the parser can stop these commands.
test('public executable refuses an undeclared option with zero requests', async t => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'jsn-unknown-options-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(`${req.method} ${req.url}${body && ` ${body}`}`);
    const row = { sys_id: '1'.repeat(32), number: 'INC0000001', name: 'fixture', user_name: 'fixture', super_class: '' };
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ result: req.method === 'GET' ? [row] : row }));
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

  for (const [command, args, option, takes] of [
    ['incidents delete', 'INC0000001 --force --dry-run', '--dry-run', '<number>, --identifier-field, --force'],
    ['incidents create', '--description x --dry-run', '--dry-run', '--identifier-field, --description, --priority, --data, --data-file, --data-stdin, --field'],
    ['incidents update', '-f state=2 --number INC0000001', '--number', '<number>, --identifier-field, --priority, --data, --data-file, --data-stdin, --field'],
    ['tables audit disable', 'x_case --yes --field state', '--field', '<table>, --yes'],
    ['groupmembers list', '--group x', '--group', '--query, --columns, --limit'],
    ['atf suites create', 'Smoke --limit 5', '--limit', '<name>, --test, --dry-run'],
    ['columns', '--table incident', '--table', 'list, show, create, update, delete, why'],
  ]) {
    const result = await run(`${command} ${args}`.split(' '));
    assert.deepEqual([result.code, result.requests], [2, []], `${command} ${args}`);
    const output = JSON.parse(result.stdout);
    assert.deepEqual([output.code, output.error, output.hint],
      ['usage_error', `Unknown option: ${option}. This command takes ${takes}.`, `Run "jsn ${command} --help" for usage.`]);
  }

  const list = await run(['groupmembers', 'list', '--limit', '1']);
  assert.equal(list.code, 0);
  assert.ok(list.requests.some(request => request.startsWith('GET /api/now/table/sys_user_grmember')), 'the same fixture serves the command without the option');

  const hint = JSON.parse((await run(['properties', 'list', '--limit', '1', '--verbose'])).stdout).breadcrumbs.find(crumb => crumb.action === 'create').cmd;
  const create = await run(hint.split(' ').slice(1));
  assert.ok(create.requests.includes('POST /api/now/table/sys_properties {"name":"value"}'), `${hint} sent ${create.requests}`);
});
