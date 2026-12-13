import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateFlowUpdateManifest,
  buildFlowPatchMutation,
  buildFlowVariableInserts,
  updateFlowFromManifest,
} from '../src/flow-create.js';
import { exportFlowToManifest } from '../src/flow-export.js';

const FLOW_ID = '7fcb9d9c33c117502c4a04cb9d5c7bb9';
const SUBFLOW_ID = '208339b31b8f45106f23da49b04bcb15';
const SUBFLOW_SNAPSHOT_ID = '354575371b8f45106f23da49b04bcb93';
const SUBFLOW_SCHEMA = [{ id: 'd0c479b31b8f45106f23da49b04bcb41', name: 'parent_table', label: 'Parent Table', type: 'string', mandatory: true }];

function input(name, value) {
  const wrapped = { schemaless: false, schemalessValue: '', value };
  return { id: `in-${name}`, name, value: wrapped, displayValue: wrapped, parameter: { label: name, type: 'string' } };
}

function buildHarness(initialState) {
  const state = {
    triggerInstances: [],
    actionInstances: [],
    flowLogicInstances: [],
    subFlowInstances: [],
    flowVariables: [],
    ...JSON.parse(JSON.stringify(initialState)),
  };
  let patch = '';
  let writes = 0;
  let versionCreated = false;

  const flowRecord = {
    sys_id: { value: FLOW_ID },
    name: { value: 'Harness Flow' },
    sys_scope: { value: 'global' },
    scope: { value: 'global' },
    active: { value: 'false' },
    status: { value: 'draft' },
    type: { value: 'flow' },
    sys_updated_on: { value: '2026-12-05 00:00:00' },
  };

  const definition = () => ({
    id: FLOW_ID,
    name: 'Harness Flow',
    updated: '2026-12-05 00:00:00',
    security: { can_read: true, can_write: true },
    inputs: [],
    outputs: [],
    stages: {},
    labelCacheAsJsonString: '[]',
    ...JSON.parse(JSON.stringify(state)),
  });

  const sdk = {
    async list(table, params) {
      const query = params?.get('sysparm_query') || '';
      if (table === 'sys_hub_flow_version') {
        return versionCreated ? [{ sys_id: 'ver-1', type: 'Autosave', flow: FLOW_ID }] : [];
      }
      if (table === 'sys_hub_flow' && query.includes(SUBFLOW_ID)) {
        return [{
          sys_id: { value: SUBFLOW_ID },
          name: { value: 'Nested Subflow' },
          type: { value: 'subflow' },
          status: { value: 'Published' },
          active: { value: 'true' },
          master_snapshot: { value: SUBFLOW_SNAPSHOT_ID },
          sys_scope: { value: 'global' },
        }];
      }
      if (table === 'sys_hub_flow' && query.includes(FLOW_ID)) return [flowRecord];
      return [];
    },
    async request(url, opts = {}) {
      if (url.includes(`/api/now/processflow/flow/${SUBFLOW_ID}`)) {
        return { result: { data: { id: SUBFLOW_ID, name: 'Nested Subflow', flowInputs: SUBFLOW_SCHEMA } } };
      }
      if (url.includes(`/api/now/processflow/flow/${FLOW_ID}`) && opts.method === 'GET') {
        return { result: { data: definition() } };
      }
      if (url.includes('safe_edit') || url.includes('safeEdit')) {
        return { result: { data: { locked: false, status: 'unlocked', sessionId: 'sess-1' } } };
      }
      if (url.includes('/api/now/graphql')) {
        const body = JSON.parse(opts.body);
        if (body.query.includes('safeEdit')) {
          if (body.query.includes('delete:')) {
            return { data: { global: { snFlowDesigner: { safeEdit: { deleteResult: { deleteSuccess: true, id: FLOW_ID } } } } } };
          }
          if (body.query.includes('read:')) {
            return { data: { global: { snFlowDesigner: { safeEdit: { status: { canUserEdit: false, currentEditor: '' } } } } } };
          }
          return { data: { global: { snFlowDesigner: { safeEdit: { status: { canUserEdit: true, currentEditor: '', clientFlowStale: false } } } } } };
        }
        patch = body.query;
        writes += 1;
        const insertsSubflow = body.query.includes('subflows: {insert:') || /subflows: \{insert:/.test(body.query);
        return {
          data: {
            global: {
              snFlowDesigner: {
                flow: {
                  triggerInstances: { updates: [] },
                  actions: { inserts: [], updates: [] },
                  flowLogics: { inserts: [], updates: [] },
                  subflows: { inserts: insertsSubflow ? [{ sysId: 'sf-new', uiUniqueIdentifier: 'ui-1' }] : [], updates: [] },
                  flowVariables: { inserts: [] },
                  stages: { inserts: [] },
                },
              },
            },
          },
        };
      }
      if (url.includes('/versions') || url.includes('/version')) {
        versionCreated = true;
        return { result: { data: { sys_id: 'ver-1', type: 'Autosave' } } };
      }
      return { result: { data: {} } };
    },
  };

  let seq = 0;
  return {
    sdk,
    state,
    patch: () => patch,
    writes: () => writes,
    idFactory: () => `ui-${++seq}`,
  };
}

test('validateFlowUpdateManifest accepts declared trigger inputs and any supported family', () => {
  const valid = validateFlowUpdateManifest({
    trigger: { type: 'daily', inputs: { time: '09:00:00' } },
  });
  assert.equal(valid.trigger.type, 'daily');

  assert.throws(
    () => validateFlowUpdateManifest({ trigger: { type: 'not_a_trigger', inputs: { time: 'x' } } }),
    /Unsupported trigger.type/,
  );
  assert.throws(
    () => validateFlowUpdateManifest({ trigger: { inputs: {} } }),
    /at least one declared input/,
  );
});

test('flows update edits a non-record trigger input in place through the trigger update patch', async () => {
  const harness = buildHarness({
    triggerInstances: [{
      id: 'trig-daily',
      sysId: 'trig-daily',
      name: 'Daily',
      type: 'daily',
      triggerType: 'Scheduled',
      triggerDefinitionId: 'dddddddddddddddddddddddddddddddd',
      metadata: '{}',
      inputs: [input('time', '08:00:00')],
    }],
  });
  // The instance echoes the requested value back on read.
  const originalRequest = harness.sdk.request.bind(harness.sdk);
  harness.sdk.request = async (url, opts = {}) => {
    const response = await originalRequest(url, opts);
    if (url.includes('/api/now/graphql') && opts.body) {
      const { query } = JSON.parse(opts.body);
      if (query.includes('triggerInstances: {update:')) harness.state.triggerInstances[0].inputs = [input('time', '09:00:00')];
    }
    return response;
  };

  const result = await updateFlowFromManifest(
    harness.sdk,
    'https://example.service-now.com',
    FLOW_ID,
    { trigger: { inputs: { time: '09:00:00' } } },
    { idFactory: harness.idFactory, capturePolls: 0 },
  );

  assert.equal(result.flow.id, FLOW_ID);
  assert.match(harness.patch(), /triggerInstances: \{update: \[/);
  assert.match(harness.patch(), /name: "time"/);
  assert.match(harness.patch(), /value: "09:00:00"/);
});

test('a trigger family change is refused before any write', async () => {
  const harness = buildHarness({
    triggerInstances: [{
      id: 'trig-daily',
      sysId: 'trig-daily',
      name: 'Daily',
      type: 'daily',
      triggerType: 'Scheduled',
      triggerDefinitionId: 'dddddddddddddddddddddddddddddddd',
      metadata: '{}',
      inputs: [input('time', '08:00:00')],
    }],
  });

  await assert.rejects(
    () => updateFlowFromManifest(
      harness.sdk,
      'https://example.service-now.com',
      FLOW_ID,
      { trigger: { type: 'record_create', inputs: { time: '09:00:00' } } },
      { idFactory: harness.idFactory, capturePolls: 0 },
    ),
    /family change would replace the trigger/,
  );
  assert.equal(harness.writes(), 0, 'a refused family change must not write');
});

test('flows update inserts a subflow mid-flow by shifting existing step orders and identities', async () => {
  const harness = buildHarness({
    actionInstances: [
      { id: 'act-1', order: '1', uiUniqueIdentifier: 'act-1-ui', actionTypeSysId: 'd1c56ec50b30030085c083eb37673a50', inputs: [] },
      { id: 'act-3', order: '3', uiUniqueIdentifier: 'act-3-ui', actionTypeSysId: 'd1c56ec50b30030085c083eb37673a50', inputs: [] },
    ],
    subFlowInstances: [
      { id: 'sf-sys-2', order: '2', uiUniqueIdentifier: 'sf-2-ui', subflowSysId: 'old-snapshot', inputs: [] },
    ],
  });
  const originalRequest = harness.sdk.request.bind(harness.sdk);
  harness.sdk.request = async (url, opts = {}) => {
    const response = await originalRequest(url, opts);
    if (url.includes('/api/now/graphql') && opts.body) {
      const { query } = JSON.parse(opts.body);
      if (query.includes('subflows: {insert:')) {
        harness.state.actionInstances[1].order = '4';
        harness.state.subFlowInstances[0].order = '3';
        harness.state.subFlowInstances.push({
          id: 'sf-new',
          order: '2',
          uiUniqueIdentifier: 'ui-1',
          subflowSysId: SUBFLOW_SNAPSHOT_ID,
          inputs: [{
            id: SUBFLOW_SCHEMA[0].id,
            name: 'parent_table',
            children: [],
            displayField: '',
            scriptActive: false,
            value: 'sc_req_item',
            parameter: SUBFLOW_SCHEMA[0],
          }],
        });
      }
    }
    return response;
  };

  const result = await updateFlowFromManifest(
    harness.sdk,
    'https://example.service-now.com',
    FLOW_ID,
    { subflows: [{ subflow: SUBFLOW_ID, order: 2, insert: true, inputs: { parent_table: 'sc_req_item' } }] },
    { idFactory: harness.idFactory, capturePolls: 0 },
  );

  assert.equal(result.flow.id, FLOW_ID);
  const query = harness.patch();
  assert.match(query, /subflows: \{insert: \[.*order: "2"/);
  assert.match(query, /subflows: \{.*update: \[.*order: "3"/);
  assert.match(query, /actions: \{update: \[.*order: "4"/);
  // The shifted action keeps its identity.
  assert.match(query, /uiUniqueIdentifier: "act-3-ui"/);
  const shifted = result.processflow.subFlowInstances.find(sf => sf.uiUniqueIdentifier === 'sf-2-ui');
  assert.equal(shifted.order, '3');
  assert.equal(result.processflow.actionInstances.find(a => a.uiUniqueIdentifier === 'act-3-ui').order, '4');
  assert.equal(result.processflow.subFlowInstances.find(sf => sf.uiUniqueIdentifier === 'ui-1').order, '2');
});

test('insertion preview and a conflicting manifest write nothing', async () => {
  const harness = buildHarness({
    actionInstances: [{ id: 'act-2', order: '2', uiUniqueIdentifier: 'act-2-ui', actionTypeSysId: 'd1c56ec50b30030085c083eb37673a50', inputs: [] }],
  });

  const preview = await updateFlowFromManifest(
    harness.sdk,
    'https://example.service-now.com',
    FLOW_ID,
    { subflows: [{ subflow: SUBFLOW_ID, order: 2, insert: true, inputs: { parent_table: 'sc_req_item' } }] },
    { idFactory: harness.idFactory, capturePolls: 0, preview: true },
  );
  assert.equal(preview.preview, true);
  assert.equal(harness.writes(), 0, 'preview must not write');

  await assert.rejects(
    () => updateFlowFromManifest(
      harness.sdk,
      'https://example.service-now.com',
      FLOW_ID,
      {
        trigger: { inputs: { time: '09:00:00' } },
        subflows: [{ subflow: SUBFLOW_ID, order: 2, insert: true, inputs: { parent_table: 'sc_req_item' } }],
      },
      { idFactory: harness.idFactory, capturePolls: 0 },
    ),
    /cannot be combined with trigger/,
  );
  assert.equal(harness.writes(), 0, 'a rejected manifest must not write');
});

test('buildFlowVariableInserts maps types and keeps supplied identities in attributes', () => {
  const inserts = buildFlowVariableInserts([
    { name: 'counter', label: 'Counter', type: 'integer', order: 2, mandatory: true, uiUniqueIdentifier: 'var-ui-1' },
    { name: 'flag', type: 'bool' },
  ], { idFactory: () => 'generated' });
  assert.equal(inserts[0].type, 'integer');
  assert.equal(inserts[0].type_label, 'Integer');
  assert.equal(inserts[0].order, 2);
  assert.equal(inserts[0].mandatory, true);
  assert.match(inserts[0].attributes, /uiUniqueId=var-ui-1/);
  assert.equal(inserts[1].type, 'boolean');
  assert.equal(inserts[1].name, 'flag');
});

test('buildFlowPatchMutation emits the flow-variable insert and selection', () => {
  const query = buildFlowPatchMutation({
    flowId: FLOW_ID,
    flowVariableInserts: [{ label: 'Counter', name: 'counter', type: 'integer', type_label: 'Integer', order: 1 }],
  });
  assert.match(query, /flowVariables: \{insert: \[/);
  assert.match(query, /name: "counter"/);
  assert.match(query, /flowVariables \{ inserts \{ sysId uiUniqueIdentifier \} \}/);
});

test('export replays sys_hub_flow_variable fallback rows with their element name and internal type', () => {
  const exported = exportFlowToManifest({
    flow: { sysID: FLOW_ID, name: 'Harness Flow', type: 'flow' },
    payload: {},
    flowVariables: [{
      name: 'var__m_sys_hub_flow_variable_7fcb9d9c33c117502c4a04cb9d5c7bb9',
      element: 'counter',
      label: 'Counter',
      internal_type: 'Integer',
      order: '1',
    }],
  });
  assert.deepEqual(exported.manifest.flowVariables, [{ name: 'counter', label: 'Counter', type: 'Integer', order: 1 }]);
  assert.equal(exported.unsupported.some(u => u.kind === 'flow_variables'), false);
});
