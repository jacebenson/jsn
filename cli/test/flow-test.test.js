import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { testFlow } from '../src/flow-test.js';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';

const INSTANCE = 'https://fixture.invalid';
const FLOW = 'a'.repeat(32);
const RECORD = 'b'.repeat(32);
const CONTEXT = 'c'.repeat(32);
const OTHER_CONTEXT = 'f'.repeat(32);
const SCOPE = 'd'.repeat(32);
const OTHER_SCOPE = 'e'.repeat(32);

const definition = {
  flowId: FLOW,
  scope: SCOPE,
  type: 'flow',
  triggerInstances: [{
    type: 'record_create_or_update',
    triggerType: 'Record',
    inputs: [{ name: 'table', value: { value: 'incident' } }],
  }],
  actionInstances: [{ id: 'action-1', type: 'Log' }],
};

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return chunks.length ? Buffer.concat(chunks).toString('utf8') : '';
}

async function fixture({
  definitionScope = SCOPE,
  savedFlow = {},
  tables = {},
  tableErrors = {},
  contextRecord = { sys_id: CONTEXT, state: 'Complete', error_message: '', run_time: '1535', outputs: '{}' },
} = {}) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    const rawBody = await readBody(req);
    let body;
    try { body = rawBody ? JSON.parse(rawBody) : null; } catch { body = rawBody; }
    requests.push({ method: req.method, path: url.pathname, query: url.search, body });
    res.setHeader('Content-Type', 'application/json');
    const tableName = url.pathname.split('/').pop();
    if (tableErrors[tableName]) {
      const failure = tableErrors[tableName];
      res.statusCode = failure.status;
      return res.end(JSON.stringify({ error: { message: failure.message } }));
    }
    const payload = (() => {
      if (url.pathname === '/angular.do') return { result: {} };
      if (url.pathname === `/api/now/table/sys_hub_flow/${FLOW}`) return { result: { sys_id: FLOW, name: 'Scoped fixture flow', type: 'flow', ...savedFlow } };
      if (url.pathname === '/api/now/table/sys_hub_flow') {
        const fields = (url.searchParams.get('sysparm_fields') || '').split(',').filter(Boolean);
        const row = { sys_id: FLOW, name: 'Scoped fixture flow', type: 'flow', ...savedFlow };
        // The Table API only returns columns asked for; sys_hub_flow has sys_scope,
        // not a populated scope column.
        if (!fields.length || fields.includes('sys_scope')) {
          row.sys_scope = savedFlow.sys_scope ?? { value: SCOPE, display_value: 'x_fixture_app' };
        }
        if (fields.includes('scope')) row.scope = savedFlow.scope ?? '';
        return { result: [row] };
      }
      const rows = tables[tableName];
      if (rows) return { result: rows };
      if (url.pathname === '/api/now/table/incident') return { result: [{ sys_id: RECORD }] };
      if (url.pathname === `/api/now/table/sys_flow_context/${CONTEXT}`) return { result: contextRecord };
      if (url.pathname === '/api/now/table/sys_flow_context') return { result: [{ ...contextRecord, flow: FLOW, sys_created_on: '2026-12-01 00:00:00' }] };
      if (url.pathname === '/api/now/table/sys_flow_log') return { result: [] };
      if (url.pathname === '/api/now/table/sys_db_object') return { result: [{ sys_id: 'incident', name: 'incident', super_class: '' }] };
      if (url.pathname === '/api/now/table/sys_dictionary') return { result: [{ name: 'incident', element: 'number', internal_type: 'string' }] };
      if (url.pathname === `/api/now/processflow/flow/${FLOW}`) {
        return { result: { data: { ...definition, scope: definitionScope } } };
      }
      if (url.pathname === `/api/now/processflow/flow/${FLOW}/test`) {
        return { result: { context_id: CONTEXT, state: 'complete' } };
      }
      return undefined;
    })();
    if (payload === undefined) {
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: { message: `No fixture for ${req.method} ${url.pathname}` } }));
    }
    res.end(JSON.stringify(payload));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-flow-test-'));
  fs.mkdirSync(path.join(dir, 'servicenow'));
  fs.writeFileSync(path.join(dir, 'servicenow/config.json'), JSON.stringify({
    default_profile: 'fixture',
    profiles: { fixture: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic' } },
  }));
  const env = loopbackFixtureEnv({
    HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, JSN_DATA_HOME: path.join(dir, 'data'),
    SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1',
    JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1',
  });
  const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
  const execute = promisify(execFile);
  const run = args => execute(process.execPath, [...loopbackCredentialArgs, cli, ...args, '--json'], { env, cwd: dir, timeout: 20000 })
    .then(result => ({ code: 0, ...result }), error => error);
  const close = async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { requests, run, close };
}

const posts = requests => requests.filter(request => request.method === 'POST' && request.path !== '/angular.do');

test('flows test dispatches the flow definition with the raw saved sys_scope, and every command gives the run time in seconds too', async () => {
  const savedFlow = {};
  const tables = {};
  const tableErrors = {};
  const { requests, run, close } = await fixture({ savedFlow, tables, tableErrors });
  try {
    const result = await run(['flows', 'test', FLOW, '--record', RECORD, '--force']);
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.ok, true);
    assert.deepEqual(output.data.flow, { id: FLOW, name: 'Scoped fixture flow' });
    assert.equal(output.data.status, 'completed');
    assert.equal(output.data.success, true, JSON.stringify(output));
    assert.equal(output.data.context_id, CONTEXT);
    assert.deepEqual(output.data.execution, { sys_id: CONTEXT, state: 'Complete', error_message: null, run_time: '1535', run_time_seconds: 1.535 });
    for (const [args, find] of [
      [['flows', 'executions', 'show', CONTEXT], data => data.execution],
      [['flows', 'why', FLOW, '--record', `incident:${RECORD}`], data => data.executions.latest[0]],
    ]) {
      const shown = await run(args);
      assert.equal(shown.code, 0, shown.stdout + shown.stderr);
      const { run_time, run_time_seconds } = find(JSON.parse(shown.stdout).data);
      assert.deepEqual({ run_time, run_time_seconds }, { run_time: '1535', run_time_seconds: 1.535 }, args.join(' '));
    }

    const flowRead = requests.find(request => request.path === '/api/now/table/sys_hub_flow');
    assert.ok(flowRead.query.includes('sys_scope'), 'the saved read must request sys_scope');
    const definitionRead = requests.find(request => request.path === `/api/now/processflow/flow/${FLOW}`);
    assert.match(definitionRead.query, new RegExp(`sysparm_transaction_scope=${SCOPE}`));
    const dispatch = posts(requests);
    assert.equal(dispatch.length, 1);
    assert.equal(dispatch[0].path, `/api/now/processflow/flow/${FLOW}/test`);
    assert.match(dispatch[0].query, new RegExp(`sysparm_transaction_scope=${SCOPE}`));
    assert.deepEqual(dispatch[0].body.flow, definition);
    assert.deepEqual(dispatch[0].body.outputMap, { current: RECORD, table_name: 'incident' });
    assert.equal(dispatch[0].body.runOnThread, true);
    assert.equal(dispatch[0].body.tracingEnabled, false);
    assert.ok(!JSON.stringify(dispatch[0].body).includes('x_fixture_app'), 'the display label must not be dispatched as the scope');

    // A flow built on the older engine has no version, and its trigger's table and condition are variable values. Published, it still runs.
    Object.assign(tables, {
      sys_hub_trigger_instance_v2: [],
      sys_hub_trigger_instance: [{ sys_id: OTHER_CONTEXT, trigger_type: 'record_create' }],
      sys_variable_value: [{ 'variable.element': 'table', value: 'incident' }, { 'variable.element': 'condition', value: 'active=true' }],
      sys_flow_record_trigger: [],
    });
    const unset = 'version unset -- built on an older engine, which does not stop its published version running';
    const writesBeforeStatus = posts(requests).length;
    const readsBeforeStatus = requests.length;
    Object.assign(savedFlow, { active: 'true', master_snapshot: CONTEXT, version: '' });
    const olderStatus = await run(['flows', 'status', FLOW]);
    assert.equal(olderStatus.code, 0, olderStatus.stdout + olderStatus.stderr);
    const { data: status } = JSON.parse(olderStatus.stdout);
    assert.deepEqual([status.ok, status.flow.table, status.checks[1]], [true, 'incident', { name: 'Engine version', ok: true, detail: unset }]);
    const values = new URLSearchParams(requests.find(request => request.path.endsWith('/sys_variable_value')).query);
    assert.equal(values.get('sysparm_query'), `document=sys_hub_trigger_instance^document_key=${OTHER_CONTEXT}`);
    assert.deepEqual([values.get('sysparm_fields'), values.get('sysparm_display_value'), values.get('sysparm_limit')], ['variable.element,value', 'false', '100']);
    const whyResponse = await run(['flows', 'why', FLOW, '--record', `incident:${RECORD}`]);
    assert.equal(whyResponse.code, 0, whyResponse.stdout + whyResponse.stderr);
    const why = JSON.parse(whyResponse.stdout).data;
    assert.deepEqual([why.verdict, why.trigger.table, why.trigger.condition], ['eligible_now', 'incident', 'active=true']);

    const engineOf = value => value.checks.find(check => check.name === 'Engine version');
    const publishedOf = value => value.checks.find(check => check.name === 'Published');
    // A modern flow with no snapshot is still unpublished, and a blank version without a snapshot is not an older-engine pass.
    Object.assign(savedFlow, { master_snapshot: '', version: '2' });
    const uncompiled = JSON.parse((await run(['flows', 'status', FLOW])).stdout).data;
    assert.deepEqual([uncompiled.ok, publishedOf(uncompiled).ok, engineOf(uncompiled)], [false, false, { name: 'Engine version', ok: true, detail: 'version 2' }]);
    Object.assign(savedFlow, { master_snapshot: '', version: '' });
    const neverPublished = JSON.parse((await run(['flows', 'status', FLOW])).stdout).data;
    assert.deepEqual([neverPublished.ok, publishedOf(neverPublished).ok, engineOf(neverPublished)], [false, false, { name: 'Engine version', ok: false, detail: 'version unset -- publish will fail misleadingly; expected 2' }]);
    Object.assign(savedFlow, { master_snapshot: CONTEXT, version: '1' });
    const versionOne = JSON.parse((await run(['flows', 'status', FLOW])).stdout).data;
    assert.deepEqual([versionOne.ok, engineOf(versionOne)], [false, { name: 'Engine version', ok: false, detail: 'version 1 -- publish will fail misleadingly; expected 2' }]);

    // Values that cannot be read are an error for a record trigger, not a trigger with no table.
    Object.assign(savedFlow, { master_snapshot: CONTEXT, version: '' });
    tableErrors.sys_variable_value = { status: 403, message: 'sys_variable_value denied' };
    const denied = await run(['flows', 'status', FLOW]);
    assert.notEqual(denied.code, 0);
    assert.match(denied.stdout + denied.stderr, /sys_variable_value denied/);
    assert.ok(!(denied.stdout + denied.stderr).includes('has no table set'));
    delete tableErrors.sys_variable_value;

    assert.equal(posts(requests).length, writesBeforeStatus, 'flows status and why are read-only');
    assert.ok(requests.slice(readsBeforeStatus).every(request => request.method === 'GET' || request.path === '/angular.do'));
  } finally { await close(); }
});

test('flows test reports a persisted context error_message as a nonzero failed test', async () => {
  const { run, close } = await fixture({
    contextRecord: { sys_id: CONTEXT, state: 'Complete', error_message: 'Action failed during test', run_time: '82', outputs: '{}' },
  });
  try {
    const result = await run(['flows', 'test', FLOW, '--record', RECORD, '--force']);
    assert.equal(result.code, 1, result.stdout + result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.ok, true);
    assert.equal(output.data.status, 'completed');
    assert.equal(output.data.success, false);
    assert.equal(output.data.context_id, CONTEXT);
    assert.equal(output.data.execution.error_message, 'Action failed during test');
  } finally { await close(); }
});

test('flows test refuses a definition whose scope contradicts the saved sys_scope before dispatch', async () => {
  let posts = 0;
  const sdk = {
    async list(table) {
      if (table === 'sys_hub_flow') return [{ sys_id: FLOW, name: 'Scoped fixture flow', type: 'flow', sys_scope: { value: SCOPE } }];
      return [{ sys_id: RECORD }];
    },
    async request(_url, options = {}) {
      if (options.method === 'POST') posts += 1;
      return { result: { data: { ...definition, scope: OTHER_SCOPE } } };
    },
  };
  await assert.rejects(testFlow(sdk, INSTANCE, FLOW, RECORD), /definition scope did not match the saved record; flow was not dispatched/);
  assert.equal(posts, 0);
});

test('flows test refuses a missing or unreadable saved scope with zero provider requests', async () => {
  for (const sys_scope of [{ value: '', display_value: '' }, { display_value: 'Only a label' }, null]) {
    let requests = 0;
    const sdk = {
      async list(table) {
        if (table === 'sys_hub_flow') return [{ sys_id: FLOW, name: 'Scoped fixture flow', type: 'flow', sys_scope }];
        return [{ sys_id: RECORD }];
      },
      async request() { requests += 1; return {}; },
    };
    await assert.rejects(testFlow(sdk, INSTANCE, FLOW, RECORD), /has no transaction scope; flow was not dispatched/);
    assert.equal(requests, 0);
  }
});

test('flows test omits execution evidence for malformed, empty or mismatched context reads', async () => {
  const cases = [
    { label: 'array', getValue: [] },
    { label: 'empty object', getValue: {} },
    { label: 'mismatched sys_id', getValue: { sys_id: OTHER_CONTEXT, state: 'Complete', error_message: '' } },
    { label: 'missing state', getValue: { sys_id: CONTEXT, error_message: '' } },
    { label: 'list row missing sys_id', listRows: [{}] },
  ];
  for (const testCase of cases) {
    const sdk = {
      async list(table) {
        if (table === 'sys_hub_flow') return [{ sys_id: FLOW, name: 'Scoped fixture flow', type: 'flow', sys_scope: { value: SCOPE } }];
        if (table === 'incident') return [{ sys_id: RECORD }];
        if (table === 'sys_flow_context') return testCase.listRows ?? [];
        return [];
      },
      ...(testCase.listRows ? {} : { async get() { return testCase.getValue; } }),
      async request(_url, options = {}) {
        if (options.method === 'GET') return { result: { data: definition } };
        return { result: { context_id: CONTEXT, state: 'complete' } };
      },
    };
    const result = await testFlow(sdk, INSTANCE, FLOW, RECORD);
    assert.equal(Object.hasOwn(result, 'execution'), false, testCase.label);
  }
});

test('subflow test keeps inputs and output contract while wrapping the saved definition as flow', async () => {
  const sent = [];
  const sdk = {
    async list(table) {
      if (table === 'sys_hub_flow') return [{ sys_id: FLOW, name: 'Scoped subflow', type: 'subflow', sys_scope: { value: SCOPE, display_value: 'x_fixture_app' } }];
      if (table === 'sys_flow_context') return [];
      return [];
    },
    async get() { return null; },
    async request(url, options = {}) {
      sent.push({ url, options });
      if (options.method === 'GET') return { result: { data: { ...definition, type: 'subflow', scope: SCOPE } } };
      return { result: { context_id: CONTEXT, state: 'success', outputs: '{"answer":"kept"}' } };
    },
  };
  const result = await testFlow(sdk, INSTANCE, FLOW, { inputs: { question: 'kept' } });
  assert.equal(result.status, 'completed');
  assert.equal(result.success, true);
  assert.deepEqual(result.inputs, { question: 'kept' });
  assert.deepEqual(result.outputs, { answer: 'kept' });
  const dispatch = sent.find(entry => entry.options.method === 'POST');
  assert.deepEqual(dispatch.options.body && JSON.parse(dispatch.options.body).flow, { ...definition, type: 'subflow', scope: SCOPE });
  assert.deepEqual(JSON.parse(dispatch.options.body).outputMap, { question: 'kept' });
});

test('subflow test reports persisted context error_message and provider refusal as failures', async () => {
  const sdkFor = (dispatchResponse, contextRecord) => ({
    async list(table) {
      if (table === 'sys_hub_flow') return [{ sys_id: FLOW, name: 'Scoped subflow', type: 'subflow', sys_scope: { value: SCOPE } }];
      return [];
    },
    async get() { return contextRecord; },
    async request(_url, options = {}) {
      if (options.method === 'GET') return { result: { data: { ...definition, type: 'subflow', scope: SCOPE } } };
      return dispatchResponse;
    },
  });
  const failedContext = await testFlow(
    sdkFor({ result: { context_id: CONTEXT, state: 'success', outputs: '{}' } }, { sys_id: CONTEXT, state: 'Complete', error_message: 'Subflow step failed', run_time: '5', outputs: '{}' }),
    INSTANCE, FLOW, { inputs: {} },
  );
  assert.equal(failedContext.status, 'completed');
  assert.equal(failedContext.success, false);
  assert.equal(failedContext.execution.error_message, 'Subflow step failed');

  await assert.rejects(
    testFlow(sdkFor({ result: { errorMessage: 'Flow cannot be null', errorCode: '1', context_id: CONTEXT } }, null), INSTANCE, FLOW, { inputs: {} }),
    error => error.code === 'api_error' && /Subflow test dispatch failed/.test(error.message)
      && /Flow cannot be null/.test(error.message) && error.message.includes(CONTEXT),
  );
});

test('a provider refusal stays a nonzero actionable flow test failure', async () => {
  const sdk = {
    async list(table) {
      if (table === 'sys_hub_flow') return [{ sys_id: FLOW, name: 'Scoped fixture flow', type: 'flow', sys_scope: { value: SCOPE } }];
      return [{ sys_id: RECORD }];
    },
    async request(_url, options = {}) {
      if (options.method === 'GET') return { result: { data: definition } };
      return { result: { errorMessage: 'Flow cannot be null', errorCode: '1', context_id: CONTEXT } };
    },
  };
  await assert.rejects(testFlow(sdk, INSTANCE, FLOW, RECORD), error =>
    error.code === 'api_error' && /Flow test dispatch failed/.test(error.message)
    && /Flow cannot be null/.test(error.message) && error.message.includes(CONTEXT));
});
