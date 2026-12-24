import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { credentialFixtureArgs } from './helpers/fake-keyring.js';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
const FLOW_ID = '3d5d83f893acd39016c8fd18dd03d691';
const TRIGGER_ID = 'fa58fc5793ff87d087b0f14fdd03d699';
const TRIGGER_DEF = 'a45d9180c32222002841b63b12d3aea7';
const PREVIOUS_SET_ID = '445b867793b7431016c8fd18dd03d6cd';
const CREATED_SET_ID = 'ccbece9a93e89f9016c8fd18dd03d693';
const OLD_VERSION_ID = '1381577493ecd39016c8fd18dd03d650';
const NEW_VERSION_ID = 'f3ee8eda93e89f9016c8fd18dd03d605';
const USER_ID = 'e'.repeat(32);

const wrapped = value => ({ schemaless: false, schemalessValue: '', value });
const xmlRow = (sysId, setId, setName, ver) => ({
  sys_id: { value: sysId, display_value: sysId },
  name: { value: `sys_hub_flow_${FLOW_ID}`, display_value: `sys_hub_flow_${FLOW_ID}` },
  type: { value: 'Flow', display_value: 'Flow' },
  action: { value: 'INSERT_OR_UPDATE', display_value: 'INSERT_OR_UPDATE' },
  target_name: { value: 'Cross invocation flow', display_value: 'Cross invocation flow' },
  update_set: { value: setId, display_value: setName },
  sys_created_on: { value: '2026-11-29 08:00:00', display_value: '2026-11-29 08:00:00' },
  payload: {
    value: `<record_update><sys_hub_flow action="INSERT_OR_UPDATE"><sys_id>${FLOW_ID}</sys_id><version_record>${ver}</version_record></sys_hub_flow></record_update>`,
    display_value: `<record_update><sys_hub_flow action="INSERT_OR_UPDATE"><sys_id>${FLOW_ID}</sys_id><version_record>${ver}</version_record></sys_hub_flow></record_update>`,
  },
});

// How ServiceNow reads the condition: what it answers when asked, and what it stores with the flow.
function readCondition(condition) {
  const value = condition.replace(/^short_descriptionSTARTSWITH/, '');
  return {
    order_by: ['short_description'],
    group_by: [],
    has_rlq_conditions: false,
    predicates: [{
      compound_type: 'or',
      subpredicates: [{ field: 'short_description', field_type: 'string', operator: 'STARTSWITH', value, term: condition, type: 'comparison' }],
    }],
  };
}

function flowDefinition(condition) {
  return {
    flowId: FLOW_ID,
    scope: 'global',
    updated: '2026-11-29 08:00:00',
    triggerInstances: [{
      id: TRIGGER_ID,
      type: 'record_create_or_update',
      triggerType: 'Record',
      triggerDefinitionId: TRIGGER_DEF,
      metadata: JSON.stringify({ query_parse: readCondition(condition) }),
      inputs: [
        { id: 'table-input', name: 'table', displayField: 'number', displayValue: wrapped('Task'), value: wrapped('task') },
        { id: 'condition-input', name: 'condition', displayField: 'short_description', displayValue: wrapped(condition), value: wrapped(condition) },
      ],
    }],
    actionInstances: [],
    flowLogicInstances: [],
    subFlowInstances: [],
    flowVariables: [],
    flowInputs: [],
    flowOutputs: [],
    inputs: [],
    outputs: [],
    stages: [],
  };
}

async function withCrossInvocationServer(scenario, operation) {
  const dir = await fs.mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), 'jsn-295-cross-'));
  const requests = [];
  const state = {
    currentSetId: PREVIOUS_SET_ID,
    currentSetName: 'Previous Feature',
    sets: new Map([[PREVIOUS_SET_ID, { sys_id: PREVIOUS_SET_ID, name: 'Previous Feature', state: 'in progress', application: 'global' }]]),
    condition: 'short_descriptionSTARTSWITHjsn295base',
    lease: false,
    versionCreated: false,
    finalCapturePolls: 0,
  };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url, 'http://localhost');
    const query = url.searchParams.get('sysparm_query') || '';
    const parsedBody = body.startsWith('{') ? JSON.parse(body) : body;
    requests.push({ method: req.method, path: url.pathname, query, body: parsedBody });

    if (url.pathname === '/angular.do') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'JSESSIONID=fixture-session; Path=/' });
      res.end(JSON.stringify({ user: { user_name: 'fixture' }, g_ck: 'fixture-ck' }));
      return;
    }
    if (url.pathname === '/api/now/ui/concoursepicker/application') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: { current: 'global', list: [{ sysId: 'global', name: 'Global' }] } }));
      return;
    }
    if (url.pathname === '/api/now/ui/concoursepicker/updateset') {
      if (req.method === 'PUT' && parsedBody?.sysId) {
        const chosen = state.sets.get(parsedBody.sysId);
        if (chosen) {
          state.currentSetId = chosen.sys_id;
          state.currentSetName = chosen.name;
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: { current: { sysId: state.currentSetId, name: `${state.currentSetName} [Global]` } } }));
      return;
    }
    if (url.pathname === '/api/now/table/sys_user') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: [{ sys_id: USER_ID, user_name: 'fixture', name: 'Fixture' }] }));
      return;
    }
    if (url.pathname === '/api/now/table/sys_scope' || url.pathname === '/api/now/table/sys_scope/global') {
      const row = { sys_id: 'global', scope: 'global', name: 'Global' };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: url.pathname.endsWith('/global') ? row : [row] }));
      return;
    }
    if (url.pathname === '/api/now/table/sys_user_preference') {
      const val = query.includes('apps.current_app') ? 'global' : state.currentSetId;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: [{ sys_id: 'pref-1', value: val, user: USER_ID }] }));
      return;
    }
    if (url.pathname === '/api/now/table/sys_update_set') {
      if (req.method === 'POST') {
        const created = { sys_id: CREATED_SET_ID, name: parsedBody.name, state: 'in progress', application: parsedBody.application || 'global' };
        state.sets.set(CREATED_SET_ID, created);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ result: created }));
        return;
      }
      const idMatch = query.match(/sys_id=([0-9a-f]{32})/);
      const nameMatch = query.match(/name=([^^]+)/);
      let rows = [...state.sets.values()];
      if (idMatch) rows = rows.filter(r => r.sys_id === idMatch[1]);
      if (nameMatch) rows = rows.filter(r => r.name === nameMatch[1]);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: rows }));
      return;
    }
    if (url.pathname.startsWith('/api/now/table/sys_update_set/')) {
      const id = url.pathname.split('/').pop();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: state.sets.get(id) || null }));
      return;
    }
    if (url.pathname === '/api/now/table/sys_hub_flow') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: [{ sys_id: FLOW_ID, name: 'Cross invocation flow', sys_scope: 'global', scope: 'global', active: 'false', status: 'draft' }] }));
      return;
    }
    if (url.pathname === '/api/now/table/sys_db_object') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: [{ name: { value: 'task', display_value: 'task' }, label: { value: 'Task', display_value: 'Task' }, super_class: { value: '', display_value: '' } }] }));
      return;
    }
    if (url.pathname === '/api/now/table/sys_dictionary') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: [{ element: { value: 'number', display_value: 'number' } }] }));
      return;
    }
    if (url.pathname === '/api/now/ui/query_parse/task/map') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: readCondition(url.searchParams.get('sysparm_query')) }));
      return;
    }
    if (url.pathname === `/api/now/processflow/flow/${FLOW_ID}`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: { data: flowDefinition(state.condition) } }));
      return;
    }
    if (url.pathname === '/api/now/graphql') {
      const gql = parsedBody.query || '';
      if (gql.includes('safeEdit(')) {
        if (gql.includes('upsert:')) {
          state.lease = true;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: { global: { snFlowDesigner: { safeEdit: { status: { canUserEdit: true, currentEditor: null, clientFlowStale: false } } } } } }));
          return;
        }
        if (gql.includes('delete:')) {
          state.lease = false;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: { global: { snFlowDesigner: { safeEdit: { deleteResult: { deleteSuccess: true, id: FLOW_ID } } } } } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { global: { snFlowDesigner: { safeEdit: { status: { canUserEdit: state.lease, currentEditor: null } } } } } }));
        return;
      }
      const condMatch = gql.match(/name: "condition"[\s\S]*?value: "([^"]+)"/);
      if (condMatch) state.condition = condMatch[1];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { global: { snFlowDesigner: { flow: { triggerInstances: { updates: [TRIGGER_ID] }, actions: { updates: [] } } } } } }));
      return;
    }
    if (url.pathname === '/api/now/processflow/versioning/create_version') {
      state.versionCreated = true;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: { sys_id: NEW_VERSION_ID, flow: FLOW_ID, type: 'Autosave' } }));
      return;
    }
    if (url.pathname === '/api/now/table/sys_hub_flow_version') {
      const rows = state.versionCreated
        ? [{ sys_id: NEW_VERSION_ID, flow: FLOW_ID, type: 'Autosave', sys_created_on: '2026-11-29 08:01:00', sys_updated_on: '2026-11-29 08:01:00' }]
        : [{ sys_id: OLD_VERSION_ID, flow: FLOW_ID, type: 'Autosave', sys_created_on: '2026-11-29 07:00:00', sys_updated_on: '2026-11-29 07:00:00' }];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: rows }));
      return;
    }
    if (url.pathname === '/api/now/table/sys_update_xml') {
      const isExactPoll = query === `update_set=${CREATED_SET_ID}^name=sys_hub_flow_${FLOW_ID}`;
      if (isExactPoll) {
        state.finalCapturePolls += 1;
        if (scenario === 'read_error' && state.finalCapturePolls === 1) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'transient xml table failure' } }));
          return;
        }
        if (scenario === 'delayed_capture') {
          if (state.finalCapturePolls === 1) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ result: [] }));
            return;
          }
          if (state.finalCapturePolls === 2) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ result: [xmlRow('xml-stale', CREATED_SET_ID, state.currentSetName, OLD_VERSION_ID)] }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ result: [xmlRow('xml-fresh', CREATED_SET_ID, state.currentSetName, NEW_VERSION_ID)] }));
          return;
        }
        if (scenario === 'stale_misrouted') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ result: [xmlRow('xml-stale', CREATED_SET_ID, state.currentSetName, OLD_VERSION_ID)] }));
          return;
        }
      }
      if (query === `nameLIKE${FLOW_ID}`) {
        const rows = scenario === 'stale_misrouted'
          ? [
            xmlRow('xml-stale', CREATED_SET_ID, state.currentSetName, OLD_VERSION_ID),
            xmlRow('xml-other', PREVIOUS_SET_ID, 'Previous Feature', NEW_VERSION_ID),
          ]
          : [xmlRow('xml-old', PREVIOUS_SET_ID, 'Previous Feature', OLD_VERSION_ID)];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ result: rows }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: [] }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ result: [] }));
  });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const configDir = path.join(dir, 'config');
    await fs.mkdir(path.join(configDir, 'servicenow'), { recursive: true });
    await fs.writeFile(
      path.join(configDir, 'servicenow/config.json'),
      JSON.stringify({
        default_profile: 'fixture',
        profiles: {
          fixture: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic' },
        },
      }),
    );
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(SN_|SERVICENOW_|JSN_|XDG_)/i.test(key)));
    Object.assign(env, {
      HOME: dir,
      XDG_CONFIG_HOME: configDir,
      XDG_CACHE_HOME: configDir,
      JSN_DATA_HOME: path.join(dir, 'data'),
      JSN_NO_HEADER: '1',
      JSN_NO_PROMPTS: '1',
      JSN_NO_VERSION_CHECK: '1',
      JSN_NO_SKILL_CHECK: '1',
      SN_USERNAME: 'fixture',
      SN_PASSWORD: 'synthetic-fixture-only',
    });
    const run = async argv => {
      try {
        return { code: 0, ...await exec(process.execPath, [...credentialFixtureArgs, cli, ...argv], { env, timeout: 30000 }) };
      } catch (error) {
        return { code: error.code, stdout: error.stdout || '', stderr: error.stderr || '' };
      }
    };
    await operation(run, requests, state);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('two CLI invocations: create/select set in process 1, edit flow in process 2 waits past deferred capture and releases lease first', () =>
  withCrossInvocationServer('delayed_capture', async (run, requests) => {
    const createRes = await run(['updatesets', 'create', '--name', 'Cross Set', '--scope', 'global', '--json']);
    assert.equal(createRes.code, 0, createRes.stdout + createRes.stderr);

    const editCondition = 'short_descriptionSTARTSWITHjsn295base_CROSS_INVOCATION_TEST';
    const editRes = await run([
      'flows', 'update', FLOW_ID,
      '--data', JSON.stringify({ trigger: { condition: editCondition } }),
      '--expect-scope', 'global',
      '--expect-update-set', CREATED_SET_ID,
      '--force', '--json',
    ]);
    assert.equal(editRes.code, 0, editRes.stdout + editRes.stderr);
    const out = JSON.parse(editRes.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.data.version.sys_id, NEW_VERSION_ID);
    assert.equal(out.data.update_set_capture.status, 'captured');
    assert.equal(out.data.update_set_capture.verified_version, true);
    assert.equal(out.data.update_set_capture.attempts, 3);
    // The definition can run to hundreds of thousands of characters; the default names its size instead.
    assert.equal(out.data.processflow, undefined);
    assert.match(out.meta.omitted.join(), /^processflow \(\d+ characters\),payload \(\d+ characters\)$/);
    // Each capture check carries the flow's XML; the default keeps the row's id and version, not the XML.
    assert.doesNotMatch(editRes.stdout, /record_update/);
    assert.equal(out.data.update_set_capture.records[0].sys_id.value, 'xml-fresh');
    assert.equal(out.data.update_set_capture.diagnosis, undefined);

    const leaseDeleteIdx = requests.findIndex(r => r.path === '/api/now/graphql' && String(r.body?.query).includes('delete:'));
    const firstExactPollIdx = requests.findIndex(r => r.path === '/api/now/table/sys_update_xml' && r.query === `update_set=${CREATED_SET_ID}^name=sys_hub_flow_${FLOW_ID}`);
    assert.ok(leaseDeleteIdx > -1 && firstExactPollIdx > leaseDeleteIdx, 'safe-edit lease must be released before post-save capture polling');
    assert.equal(requests.filter(r => r.path === '/api/now/processflow/versioning/create_version').length, 1);
    assert.equal(requests.filter(r => r.path === '/api/now/table/sys_update_xml' && r.method !== 'GET').length, 0);
  }));

test('two CLI invocations: stale XML in intended set with new version elsewhere reports misrouted without replay or XML move', () =>
  withCrossInvocationServer('stale_misrouted', async (run, requests) => {
    const createRes = await run(['updatesets', 'create', '--name', 'Cross Set', '--scope', 'global', '--json']);
    assert.equal(createRes.code, 0, createRes.stdout + createRes.stderr);

    const editRes = await run([
      'flows', 'update', FLOW_ID,
      '--data', JSON.stringify({ trigger: { condition: 'short_descriptionSTARTSWITHjsn295base_MISROUTED' } }),
      '--expect-scope', 'global',
      '--expect-update-set', CREATED_SET_ID,
      '--force', '--json',
    ]);
    assert.equal(editRes.code, 0, editRes.stdout + editRes.stderr);
    const out = JSON.parse(editRes.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.data.flow.id, FLOW_ID);
    assert.equal(out.data.version.sys_id, NEW_VERSION_ID);
    assert.equal(out.data.update_set_capture.status, 'misrouted');
    assert.equal(out.data.update_set_capture.verified_version, false);
    assert.equal(out.data.update_set_capture.stale_records[0].observed_version_record, OLD_VERSION_ID);
    assert.equal(out.data.update_set_capture.elsewhere.update_sets[0].sys_id, PREVIOUS_SET_ID);
    assert.equal(out.data.update_set_capture.elsewhere.update_sets[0].matches_saved_version, true);
    assert.match(out.data.update_set_capture.diagnosis, /Previous Feature/);
    assert.match(out.data.update_set_capture.diagnosis, /No save was replayed/);
    assert.equal(requests.filter(r => r.path === '/api/now/processflow/versioning/create_version').length, 1);
    assert.equal(requests.filter(r => r.path === '/api/now/graphql' && String(r.body?.query).includes('flowPatch:')).length, 1);
    assert.equal(requests.filter(r => r.path === '/api/now/table/sys_update_xml' && r.method !== 'GET').length, 0);
  }));

test('two CLI invocations: capture verification failure after save preserves saved flow/version and warns without replay', () =>
  withCrossInvocationServer('read_error', async (run, requests) => {
    const createRes = await run(['updatesets', 'create', '--name', 'Cross Set', '--scope', 'global', '--json']);
    assert.equal(createRes.code, 0, createRes.stdout + createRes.stderr);

    const editRes = await run([
      'flows', 'update', FLOW_ID,
      '--data', JSON.stringify({ trigger: { condition: 'short_descriptionSTARTSWITHjsn295base_READERR' } }),
      '--expect-scope', 'global',
      '--expect-update-set', CREATED_SET_ID,
      '--force', '--json', '--full',
    ]);
    assert.equal(editRes.code, 0, editRes.stdout + editRes.stderr);
    const out = JSON.parse(editRes.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.data.flow.id, FLOW_ID);
    assert.equal(out.data.version.sys_id, NEW_VERSION_ID);
    assert.equal(out.data.update_set_capture.status, 'unavailable');
    assert.equal(out.data.update_set_capture.verification_failed, true);
    assert.equal(out.data.processflow.flowId, FLOW_ID);
    assert.equal(out.meta?.omitted, undefined);
    assert.match(out.data.update_set_capture.diagnosis, /transient xml table failure/);
    assert.match(out.data.update_set_capture.diagnosis, /kept intact/);
    assert.equal(requests.filter(r => r.path === '/api/now/processflow/versioning/create_version').length, 1);
    assert.equal(requests.filter(r => r.path === '/api/now/table/sys_update_xml' && r.method !== 'GET').length, 0);
  }));
