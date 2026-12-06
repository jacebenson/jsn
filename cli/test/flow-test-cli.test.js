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
const flow = '1'.repeat(32), record = '2'.repeat(32), context = 'f'.repeat(32);
const refused = 'Flow Designer: Operation(Demo flow) failed. The flow could not be compiled.';

const scenarios = [
  { name: 'an errorMessage answer', answer: { result: { data: null, errorMessage: refused, errorCode: 1 } }, message: `Flow test dispatch failed for ${flow}: ${refused}` },
  { name: 'a nonzero errorCode without a message', answer: { result: { data: null, errorMessage: '', errorCode: 2 } }, message: `Flow test dispatch failed for ${flow}: the test endpoint returned errorCode 2` },
  { name: 'an empty answer', answer: '', message: `Flow test dispatch failed for ${flow}: the test endpoint returned no answer` },
  { name: 'a null result', answer: { result: null }, message: `Flow test dispatch failed for ${flow}: the test endpoint returned no answer` },
  { name: 'an errorMessage beside a flow context', answer: { result: { data: { contextId: context, state: 'error' }, errorMessage: 'Step 2 failed', errorCode: 1 } }, message: `Flow test dispatch failed for ${flow}: Step 2 failed (flow context ${context})` },
  { name: 'an errorMessage beside a bare context id', answer: { result: { data: context, errorMessage: 'Step 2 failed', errorCode: 1 } }, message: `Flow test dispatch failed for ${flow}: Step 2 failed (flow context ${context})` },
  { name: 'an errorMessage beside text that is not a sys_id', answer: { result: { data: 'not compiled', errorMessage: 'Step 2 failed', errorCode: 1 } }, message: `Flow test dispatch failed for ${flow}: Step 2 failed` },
];

async function runFlowTest(answer) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'jsn-flow-test-'));
  const requests = [];
  const server = http.createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    const pathname = new URL(req.url, 'http://localhost').pathname;
    requests.push({ method: req.method, pathname });
    let response = { result: [] };
    if (pathname === '/api/now/table/sys_hub_flow') response = { result: [{ sys_id: { value: flow, display_value: flow }, name: { value: 'Demo flow', display_value: 'Demo flow' }, scope: { value: 'global', display_value: 'Global' } }] };
    if (pathname === `/api/now/processflow/flow/${flow}`) response = { result: { data: { id: flow, name: 'Demo flow', scope: 'global', triggerInstances: [{ type: 'record_create_or_update', inputs: [{ name: 'table', value: 'incident' }] }] }, errorMessage: '', errorCode: 0 } };
    if (pathname === '/api/now/table/incident') response = { result: [{ sys_id: record }] };
    if (pathname === `/api/now/processflow/flow/${flow}/test`) response = answer;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(typeof response === 'string' ? response : JSON.stringify(response));
  });
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const configDir = path.join(directory, 'config');
    await fs.mkdir(path.join(configDir, 'servicenow'), { recursive: true });
    await fs.writeFile(path.join(configDir, 'servicenow/config.json'), JSON.stringify({
      default_profile: 'fixture',
      profiles: { fixture: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic', read_only: false } },
    }));
    const env = loopbackFixtureEnv({
      HOME: directory, XDG_CONFIG_HOME: configDir, XDG_CACHE_HOME: configDir,
      JSN_DATA_HOME: path.join(directory, 'data'), JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1',
      JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', SN_USERNAME: 'fixture', SN_PASSWORD: 'synthetic-fixture-only',
    });
    let result;
    try {
      result = { code: 0, ...await exec(process.execPath, [...loopbackCredentialArgs, cli, 'flows', 'test', flow, '--record', record, '--force', '--json'], { cwd: directory, env, timeout: 20000 }) };
    } catch (error) {
      result = { code: error.code, stdout: error.stdout || '', stderr: error.stderr || '' };
    }
    return { ...result, dispatches: requests.filter(r => r.method === 'POST' && r.pathname.endsWith('/test')).length };
  } finally {
    await new Promise(resolve => server.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  }
}

for (const scenario of scenarios) {
  test(`flows test reports ${scenario.name} from the test endpoint as a failure, exit 1, without retry`, async () => {
    const result = await runFlowTest(scenario.answer);
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.equal(result.dispatches, 1, 'one dispatch, never retried');
    const envelope = JSON.parse(result.stdout);
    assert.equal(envelope.ok, false);
    assert.equal(envelope.code, 'api_error');
    assert.equal(envelope.error, scenario.message);
    assert.match(envelope.hint, new RegExp(`jsn flows status ${flow}`));
  });
}

test('flows test still reports a dispatch the endpoint accepted, exit 0', async () => {
  const result = await runFlowTest({ result: { data: context, errorMessage: '', errorCode: 0 } });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.equal(result.dispatches, 1);
  const envelope = JSON.parse(result.stdout);
  assert.equal(envelope.ok, true);
  assert.equal(envelope.data.accepted, true);
  assert.equal(envelope.data.status, 'accepted');
  assert.equal(envelope.data.record, record);
});
