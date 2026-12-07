import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
const SUBFLOW_ID = 'a'.repeat(32);
const VERSION_ID = 'b'.repeat(32);
const CONTEXT_ID = 'c'.repeat(32);
const SCOPE = 'global';

async function withFixtureServer(handler, { readOnly = false } = {}, fn) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'jsn-subflow-cli-'));
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const parsedUrl = new URL(req.url, 'http://localhost');
    requests.push({ method: req.method, pathname: parsedUrl.pathname, search: parsedUrl.search, body });
    const reply = await handler({ method: req.method, pathname: parsedUrl.pathname, searchParams: parsedUrl.searchParams, body, requests });
    const status = reply?.status ?? 200;
    const payload = reply?.body ?? { result: [] };
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const configDir = path.join(directory, 'config');
    await fs.mkdir(path.join(configDir, 'servicenow'), { recursive: true });
    await fs.writeFile(path.join(configDir, 'servicenow/config.json'), JSON.stringify({
      default_profile: 'fixture',
      profiles: {
        fixture: {
          instance_url: `http://127.0.0.1:${server.address().port}`,
          auth_method: 'basic',
          read_only: readOnly,
        },
      },
    }));
    const env = loopbackFixtureEnv({
      HOME: directory,
      XDG_CONFIG_HOME: configDir,
      XDG_CACHE_HOME: configDir,
      JSN_DATA_HOME: path.join(directory, 'data'),
      JSN_NO_HEADER: '1',
      JSN_NO_PROMPTS: '1',
      JSN_NO_VERSION_CHECK: '1',
      JSN_NO_SKILL_CHECK: '1',
      SN_USERNAME: 'fixture',
      SN_PASSWORD: 'synthetic-fixture-only',
    });
    const runCli = async (args) => {
      try {
        return { code: 0, ...await exec(process.execPath, [...loopbackCredentialArgs, cli, ...args], { cwd: directory, env, timeout: 20000 }) };
      } catch (error) {
        return { code: error.code ?? 1, stdout: error.stdout || '', stderr: error.stderr || '' };
      }
    };
    return await fn({ runCli, requests, directory });
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  }
}

test('flows publish routes subflows to ProcessFlow /subflow and /versioning/create_version', async () => {
  const USER_ID = '1'.repeat(32);
  const UPDATE_SET_ID = '2'.repeat(32);
  let versionCreated = false;
  let published = false;
  await withFixtureServer(({ method, pathname, searchParams }) => {
    if (method === 'GET' && pathname === '/api/now/table/sys_user') {
      return { body: { result: [{ sys_id: USER_ID, user_name: 'fixture', name: 'Fixture User' }] } };
    }
    if (method === 'GET' && pathname === '/api/now/table/sys_user_preference') {
      const q = searchParams.get('sysparm_query') || '';
      if (q.includes('apps.current_app')) return { body: { result: [{ sys_id: '3'.repeat(32), name: 'apps.current_app', value: SCOPE, user: { value: USER_ID } }] } };
      if (q.includes('sys_update_set')) return { body: { result: [{ sys_id: '4'.repeat(32), name: 'sys_update_set', value: UPDATE_SET_ID, user: { value: USER_ID } }] } };
      return { body: { result: [] } };
    }
    if (method === 'GET' && pathname === '/api/now/ui/concoursepicker/application') {
      return { body: { result: { current: SCOPE, list: [{ sysId: SCOPE, name: 'Global', scope: SCOPE }] } } };
    }
    if (method === 'GET' && pathname === '/api/now/ui/concoursepicker/updateset') {
      return { body: { result: { updateSet: [{ sysId: UPDATE_SET_ID, name: 'Subflow Work' }], current: { sysId: UPDATE_SET_ID, name: 'Subflow Work' } } } };
    }
    if (method === 'GET' && pathname === '/api/now/table/sys_scope') {
      return { body: { result: [{ sys_id: SCOPE, scope: SCOPE, name: 'Global' }] } };
    }
    if (method === 'GET' && pathname === `/api/now/table/sys_scope/${SCOPE}`) {
      return { body: { result: { sys_id: SCOPE, scope: SCOPE, name: 'Global' } } };
    }
    if (method === 'GET' && pathname === '/api/now/table/sys_update_set') {
      return { body: { result: [{ sys_id: UPDATE_SET_ID, name: 'Subflow Work', state: 'in progress', application: { value: SCOPE, display_value: 'Global' } }] } };
    }
    if (method === 'GET' && pathname === `/api/now/table/sys_update_set/${UPDATE_SET_ID}`) {
      return { body: { result: { sys_id: UPDATE_SET_ID, name: 'Subflow Work', state: 'in progress', application: { value: SCOPE, display_value: 'Global' } } } };
    }
    if (method === 'GET' && pathname === '/api/now/table/sys_hub_flow') {
      return { body: { result: [{ sys_id: { value: SUBFLOW_ID }, name: { value: 'Greet Subflow' }, scope: { value: SCOPE }, sys_scope: { value: SCOPE }, type: { value: 'subflow' }, active: { value: published ? 'true' : 'false' } }] } };
    }
    if (method === 'GET' && pathname === `/api/now/table/sys_hub_flow/${SUBFLOW_ID}`) {
      return { body: { result: { sys_id: { value: SUBFLOW_ID }, name: { value: 'Greet Subflow' }, scope: { value: SCOPE }, sys_scope: { value: SCOPE }, type: { value: 'subflow' }, active: { value: published ? 'true' : 'false' } } } };
    }
    if (method === 'GET' && pathname === `/api/now/processflow/flow/${SUBFLOW_ID}`) {
      return { body: { result: { data: { id: SUBFLOW_ID, name: 'Greet Subflow', scope: SCOPE, type: 'subflow', inputs: [], outputs: [] } } } };
    }
    if (method === 'POST' && pathname === `/api/now/processflow/flow/${SUBFLOW_ID}/subflow`) {
      assert.equal(searchParams.get('sysparm_transaction_scope'), SCOPE);
      published = true;
      return { body: { result: { masterSnapshotId: 'd'.repeat(32) } } };
    }
    if (method === 'GET' && pathname === '/api/now/table/sys_hub_flow_version') {
      return {
        body: {
          result: versionCreated
            ? [{ sys_id: { value: VERSION_ID }, flow: { value: SUBFLOW_ID }, type: { value: 'Activate/Publish', display_value: 'Activate/Publish' } }]
            : [],
        },
      };
    }
    if (method === 'POST' && pathname === '/api/now/processflow/versioning/create_version') {
      assert.equal(searchParams.get('sysparm_transaction_scope'), SCOPE);
      versionCreated = true;
      return { body: { result: { sys_id: VERSION_ID } } };
    }
    return { status: 404, body: { error: { message: `Unexpected ${method} ${pathname}` } } };
  }, {}, async ({ runCli, requests }) => {
    const res = await runCli(['flows', 'publish', SUBFLOW_ID, '--force', '--expect-scope', SCOPE, '--expect-update-set', 'Subflow Work', '--json']);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    const envelope = JSON.parse(res.stdout);
    assert.equal(envelope.ok, true);
    assert.equal(envelope.data.flow_id, SUBFLOW_ID);
    assert.equal(envelope.data.active, true);
    assert.equal(envelope.data.version.sys_id.value, VERSION_ID);
    assert.ok(requests.some(r => r.method === 'POST' && r.pathname === `/api/now/processflow/flow/${SUBFLOW_ID}/subflow`), 'must POST to /subflow');
    assert.ok(requests.some(r => r.method === 'POST' && r.pathname === '/api/now/processflow/versioning/create_version'), 'must POST to /versioning/create_version');
    assert.ok(!requests.some(r => r.pathname.includes('/snapshot')), 'must not call /snapshot');
    assert.ok(!requests.some(r => r.pathname.includes('wfa_fluent')), 'must not call wfa_fluent');
  });
});

test('flows publish refuses on read-only profile with zero write requests', async () => {
  await withFixtureServer(() => ({ body: { result: [] } }), { readOnly: true }, async ({ runCli, requests }) => {
    const res = await runCli(['flows', 'publish', SUBFLOW_ID, '--force', '--json']);
    assert.notEqual(res.code, 0);
    assert.equal(requests.filter(r => r.method !== 'GET').length, 0, 'zero writes on read-only refusal');
  });
});

test('flows test executes a subflow with --inputs JSON and returns execution outputs', async () => {
  await withFixtureServer(({ method, pathname, searchParams, body }) => {
    if (method === 'GET' && pathname === '/api/now/table/sys_hub_flow') {
      return { body: { result: [{ sys_id: { value: SUBFLOW_ID }, name: { value: 'Greet Subflow' }, scope: { value: SCOPE }, type: { value: 'subflow' } }] } };
    }
    if (method === 'GET' && pathname === `/api/now/processflow/flow/${SUBFLOW_ID}`) {
      return { body: { result: { data: { id: SUBFLOW_ID, name: 'Greet Subflow', scope: SCOPE, type: 'subflow', inputs: [{ name: 'greeting' }], outputs: [{ name: 'reply' }] } } } };
    }
    if (method === 'POST' && pathname === `/api/now/processflow/flow/${SUBFLOW_ID}/test`) {
      assert.equal(searchParams.get('sysparm_transaction_scope'), SCOPE);
      const parsed = JSON.parse(body);
      assert.deepEqual(parsed.outputMap, { greeting: 'hello' });
      return { body: { result: CONTEXT_ID } };
    }
    if (method === 'GET' && pathname === `/api/now/table/sys_flow_context/${CONTEXT_ID}`) {
      return {
        body: {
          result: {
            sys_id: { value: CONTEXT_ID },
            state: { value: 'COMPLETE', display_value: 'Complete' },
            outputs: { value: JSON.stringify({ reply: 'hello world' }) },
            run_time: { value: '0.12' },
          },
        },
      };
    }
    return { status: 404, body: { error: { message: `Unexpected ${method} ${pathname}` } } };
  }, {}, async ({ runCli, requests }) => {
    const res = await runCli(['flows', 'test', SUBFLOW_ID, '--inputs', '{"greeting":"hello"}', '--force', '--json']);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    const envelope = JSON.parse(res.stdout);
    assert.equal(envelope.ok, true);
    assert.equal(envelope.data.flow.type, 'subflow');
    assert.equal(envelope.data.context_id, CONTEXT_ID);
    assert.equal(envelope.data.status, 'completed');
    assert.equal(envelope.data.success, true);
    assert.deepEqual(envelope.data.inputs, { greeting: 'hello' });
    assert.deepEqual(envelope.data.outputs, { reply: 'hello world' });
    assert.ok(requests.some(r => r.method === 'POST' && r.pathname === `/api/now/processflow/flow/${SUBFLOW_ID}/test`));
  });
});

test('flows test reads --inputs-file and exits 1 when subflow execution errors', async () => {
  await withFixtureServer(({ method, pathname }) => {
    if (method === 'GET' && pathname === '/api/now/table/sys_hub_flow') {
      return { body: { result: [{ sys_id: { value: SUBFLOW_ID }, name: { value: 'Failing Subflow' }, scope: { value: SCOPE }, type: { value: 'subflow' } }] } };
    }
    if (method === 'GET' && pathname === `/api/now/processflow/flow/${SUBFLOW_ID}`) {
      return { body: { result: { data: { id: SUBFLOW_ID, name: 'Failing Subflow', scope: SCOPE, type: 'subflow' } } } };
    }
    if (method === 'POST' && pathname === `/api/now/processflow/flow/${SUBFLOW_ID}/test`) {
      return { body: { result: { contextId: CONTEXT_ID } } };
    }
    if (method === 'GET' && pathname === `/api/now/table/sys_flow_context/${CONTEXT_ID}`) {
      return {
        body: {
          result: {
            sys_id: { value: CONTEXT_ID },
            state: { value: 'ERROR', display_value: 'Error' },
            error_message: { value: 'Subflow action failed' },
          },
        },
      };
    }
    return { status: 404, body: { error: { message: `Unexpected ${method} ${pathname}` } } };
  }, {}, async ({ runCli, directory }) => {
    const inputsPath = path.join(directory, 'inputs.json');
    await fs.writeFile(inputsPath, JSON.stringify({ count: 2 }));
    const res = await runCli(['flows', 'test', SUBFLOW_ID, '--inputs-file', inputsPath, '--force', '--json']);
    assert.equal(res.code, 1, res.stdout + res.stderr);
    const envelope = JSON.parse(res.stdout);
    assert.equal(envelope.data.context_id, CONTEXT_ID);
    assert.equal(envelope.data.status, 'completed');
    assert.equal(envelope.data.success, false);
    assert.equal(envelope.data.execution.error_message, 'Subflow action failed');
  });
});

test('flows test rejects invalid --inputs JSON and read-only profile with zero writes', async () => {
  await withFixtureServer(() => ({ body: { result: [] } }), {}, async ({ runCli, requests }) => {
    const res = await runCli(['flows', 'test', SUBFLOW_ID, '--inputs', '{bad', '--force', '--json']);
    assert.notEqual(res.code, 0);
    assert.equal(requests.filter(r => r.method !== 'GET').length, 0);
  });

  await withFixtureServer(() => ({ body: { result: [] } }), { readOnly: true }, async ({ runCli, requests }) => {
    const res = await runCli(['flows', 'test', SUBFLOW_ID, '--inputs', '{}', '--force', '--json']);
    assert.notEqual(res.code, 0);
    assert.equal(requests.filter(r => r.method !== 'GET').length, 0);
  });
});
