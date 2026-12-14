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
import { validateFlowManifest } from '../src/flow-create.js';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
const FLOW_ID = 'a'.repeat(32);
const SUBFLOW_ID = 'b'.repeat(32);
const UNSUPPORTED_FLOW_ID = 'c'.repeat(32);
const MISSING_ID = 'd'.repeat(32);

async function runExportFixture({ flowRecord, pfPayload, args, readOnly = true }) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'jsn-flow-export-'));
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    requests.push({ method: req.method, pathname });
    let response = { result: [] };
    if (pathname === '/api/now/table/sys_hub_flow') {
      response = { result: flowRecord ? [flowRecord] : [] };
    } else if (flowRecord && pathname === `/api/now/processflow/flow/${flowRecord.sys_id}`) {
      response = { result: { data: pfPayload } };
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(response));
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
    const resolvedArgs = args.map(a => a.replace('__TMPDIR__', directory));
    let result;
    try {
      result = {
        code: 0,
        ...await exec(process.execPath, [...loopbackCredentialArgs, cli, ...resolvedArgs], {
          cwd: directory,
          env,
          timeout: 20000,
        }),
      };
    } catch (error) {
      result = { code: error.code, stdout: error.stdout || '', stderr: error.stderr || '' };
    }
    let outFileContent = null;
    const outIdx = resolvedArgs.indexOf('--out');
    if (outIdx !== -1 && resolvedArgs[outIdx + 1]) {
      try {
        outFileContent = await fs.readFile(resolvedArgs[outIdx + 1], 'utf8');
      } catch {
        outFileContent = null;
      }
    }
    return { result, requests, outFileContent };
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  }
}

test('jsn flows export serializes a flow into a replayable manifest compatible with flows create --data-file', async () => {
  const ifUiId = '11111111-1111-1111-1111-111111111111';
  const elseUiId = '22222222-2222-2222-2222-222222222222';
  const flowRecord = {
    sys_id: FLOW_ID,
    name: 'Incident Triage Flow',
    active: 'true',
    version: '2',
    type: 'flow',
  };
  const pfPayload = {
    id: FLOW_ID,
    name: 'Incident Triage Flow',
    description: 'Triages P1 incidents',
    type: 'flow',
    scope: 'global',
    status: 'published',
    active: true,
    triggerInstances: [
      {
        id: 'trig-1',
        triggerDefinition: { type: 'record_create', name: 'Created' },
        inputs: [
          { name: 'table', value: 'incident' },
          { name: 'condition', value: 'priority=1' },
        ],
      },
    ],
    flowLogicInstances: [
      {
        uiUniqueIdentifier: ifUiId,
        order: 1,
        logicDefinition: { id: 'af4e1945c3e232002841b63b12d3ae3e', name: 'If', type: 'IF' },
        inputs: [
          { name: 'condition_name', value: 'Is P1' },
          { name: 'condition', value: '{{Created_1.current.priority}}=1' },
        ],
      },
      {
        uiUniqueIdentifier: elseUiId,
        order: 3,
        connectedTo: ifUiId,
        logicDefinition: { id: '1f781bf3c32232002841b63b12d3aee6', name: 'Else', type: 'ELSE' },
        inputs: [],
      },
    ],
    actionInstances: [
      {
        uiUniqueIdentifier: '33333333-3333-3333-3333-333333333333',
        order: 2,
        parentUiId: ifUiId,
        actionType: { name: 'Log', sysId: 'act-log' },
        inputs: [
          { name: 'log_level', value: 'info' },
          { name: 'log_message', value: 'High priority incident' },
        ],
      },
    ],
    subFlowInstances: [
      {
        uiUniqueIdentifier: '44444444-4444-4444-4444-444444444444',
        order: 4,
        parentUiId: elseUiId,
        subflow: { name: 'Notify On-Call', sysId: SUBFLOW_ID },
        inputs: [{ name: 'record_id', value: '{{Created_1.current.sys_id}}' }],
      },
    ],
    stages: {
      'stage-1': { label: 'Triage', value: 'triage', order: 1, componentIndexes: [1, 2] },
    },
  };

  const { result, requests, outFileContent } = await runExportFixture({
    flowRecord,
    pfPayload,
    args: ['flows', 'export', FLOW_ID, '--out', '__TMPDIR__/exported.json', '--json'],
    readOnly: true,
  });

  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.ok(requests.every(r => r.method === 'GET' || r.pathname === '/angular.do'), `expected read-only requests, got ${JSON.stringify(requests)}`);

  const envelope = JSON.parse(result.stdout);
  assert.equal(envelope.ok, true);
  assert.deepEqual(envelope.data.unsupported, []);
  assert.deepEqual(envelope.data.warnings, []);

  const manifest = envelope.data.manifest;
  assert.equal(manifest.name, 'Incident Triage Flow');
  assert.equal(manifest.scope, 'global');
  assert.equal(manifest.type, 'flow');
  assert.deepEqual(manifest.trigger, { type: 'record_create', table: 'incident', condition: 'priority=1' });
  assert.deepEqual(manifest.actions, [
    { order: 2, type: 'Log', parentOrder: 1, inputs: { log_level: 'info', log_message: 'High priority incident' } },
  ]);
  assert.deepEqual(manifest.logic, [
    { order: 1, type: 'if', label: 'Is P1', condition: '{{Created_1.current.priority}}=1' },
    { order: 3, type: 'else', connectedToOrder: 1 },
  ]);
  assert.deepEqual(manifest.subflows, [
    { order: 4, subflow: 'Notify On-Call', parentOrder: 3, inputs: { record_id: '{{Created_1.current.sys_id}}' } },
  ]);
  assert.deepEqual(manifest.stages, [
    { label: 'Triage', value: 'triage', order: 1, componentIndexes: [1, 2] },
  ]);

  // Must pass flows create manifest validation cleanly
  assert.doesNotThrow(() => validateFlowManifest(manifest));

  // --out file must contain the exact replayable manifest JSON
  assert.ok(outFileContent, 'expected --out file to be written');
  assert.deepEqual(JSON.parse(outFileContent), manifest);
});

test('jsn flows export serializes a subflow with inputs, outputs, and Assign Subflow Outputs', async () => {
  const flowRecord = {
    sys_id: SUBFLOW_ID,
    name: 'Notify On-Call',
    active: 'false',
    version: '2',
    type: 'subflow',
  };
  const pfPayload = {
    id: SUBFLOW_ID,
    name: 'Notify On-Call',
    description: 'Sends notification and returns status',
    type: 'subflow',
    scope: 'global',
    status: 'draft',
    active: false,
    inputs: [
      { name: 'record_id', label: 'Record ID', type: 'string', mandatory: true },
    ],
    outputs: [
      { name: 'notified', label: 'Notified', type: 'boolean' },
    ],
    flowLogicInstances: [
      {
        uiUniqueIdentifier: '55555555-5555-5555-5555-555555555555',
        order: 1,
        logicDefinition: { id: 'df4e1945c3e232002841b63b12d3ae3e', name: 'Assign Subflow Outputs', type: 'ASSIGNSUBFLOWOUTPUTS' },
        inputs: [
          { name: 'notified', value: 'true' },
        ],
      },
    ],
    actionInstances: [],
    triggerInstances: [],
  };

  const { result, requests } = await runExportFixture({
    flowRecord,
    pfPayload,
    args: ['flows', 'export', SUBFLOW_ID, '--json'],
  });

  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.ok(requests.every(r => r.method === 'GET' || r.pathname === '/angular.do'));

  const envelope = JSON.parse(result.stdout);
  assert.equal(envelope.ok, true);
  const manifest = envelope.data.manifest;
  assert.equal(manifest.type, 'subflow');
  assert.equal(manifest.trigger, undefined);
  assert.deepEqual(manifest.inputs, [{ name: 'record_id', label: 'Record ID', type: 'string', mandatory: true }]);
  assert.deepEqual(manifest.outputs, [{ name: 'notified', label: 'Notified', type: 'boolean' }]);
  assert.deepEqual(manifest.logic, [{ order: 1, type: 'assign subflow outputs', values: { notified: 'true' } }]);
  assert.doesNotThrow(() => validateFlowManifest(manifest));
});

test('jsn flows export labels unsupported triggers and logic blocks, and exports flow variables replayably', async () => {
  const flowRecord = {
    sys_id: UNSUPPORTED_FLOW_ID,
    name: 'Complex Legacy Flow',
    active: 'true',
    version: '2',
    type: 'flow',
  };
  const pfPayload = {
    id: UNSUPPORTED_FLOW_ID,
    name: 'Complex Legacy Flow',
    type: 'flow',
    scope: 'global',
    triggerInstances: [
      {
        id: 'trig-unsupported',
        triggerDefinition: { type: 'custom_unsupported_trigger', name: 'Custom Unsupported Trigger' },
        inputs: [],
      },
    ],
    flowLogicInstances: [
      {
        uiUniqueIdentifier: '66666666-6666-6666-6666-666666666666',
        order: 1,
        logicDefinition: { id: '99999999999999999999999999999999', name: 'Call a Workflow', type: 'CALLWORKFLOW' },
        inputs: [],
      },
    ],
    actionInstances: [],
    flowVariables: [
      { name: 'counter', label: 'Counter', type: 'integer' },
    ],
  };

  const { result, requests } = await runExportFixture({
    flowRecord,
    pfPayload,
    args: ['flows', 'export', UNSUPPORTED_FLOW_ID, '--json'],
  });

  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.ok(requests.every(r => r.method === 'GET' || r.pathname === '/angular.do'));

  const envelope = JSON.parse(result.stdout);
  assert.equal(envelope.ok, true);
  const { unsupported, warnings, manifest } = envelope.data;
  assert.ok(unsupported.some(u => u.kind === 'trigger' && u.type === 'custom_unsupported_trigger'), JSON.stringify(unsupported));
  assert.ok(unsupported.some(u => u.kind === 'logic' && u.order === 1 && /Call a Workflow/i.test(u.name)), JSON.stringify(unsupported));
  assert.equal(unsupported.some(u => u.kind === 'flow_variables'), false, JSON.stringify(unsupported));
  assert.deepEqual(manifest.flowVariables, [{ name: 'counter', label: 'Counter', type: 'integer' }]);
  assert.ok(warnings.length >= 2, JSON.stringify(warnings));
});

test('jsn flows export fails cleanly when flow is not found', async () => {
  const { result, requests } = await runExportFixture({
    flowRecord: null,
    pfPayload: null,
    args: ['flows', 'export', MISSING_ID, '--json'],
  });

  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.ok(requests.every(r => r.method === 'GET' || r.pathname === '/angular.do'));
  assert.match(result.stdout + result.stderr, /not found/i);
});
