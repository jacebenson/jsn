import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateFlowUpdateManifest,
  buildFlowPatchMutation,
  buildFlowVariableInserts,
  updateFlowFromManifest,
} from '../src/flow-create.js';
import { exportFlowToManifest } from '../src/flow-export.js';
import { SDKClient } from '../src/sdk.js';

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

test('an insertion combined with another subflow entry is refused before any write', async () => {
  const harness = buildHarness({
    subFlowInstances: [
      { id: 'sf-sys-2', order: '2', uiUniqueIdentifier: 'sf-2-ui', subflowSysId: 'snap-2', inputs: [] },
      { id: 'sf-sys-4', order: '4', uiUniqueIdentifier: 'sf-4-ui', subflowSysId: 'snap-4', inputs: [] },
    ],
  });

  await assert.rejects(
    () => updateFlowFromManifest(
      harness.sdk,
      'https://example.service-now.com',
      FLOW_ID,
      {
        subflows: [
          { subflow: SUBFLOW_ID, order: 2, insert: true, inputs: { parent_table: 'sc_req_item' } },
          { subflow: SUBFLOW_ID, order: 4, inputs: { parent_table: 'change_request' } },
        ],
      },
      { idFactory: harness.idFactory, capturePolls: 0 },
    ),
    /cannot be combined with another subflow entry/,
  );
  assert.equal(harness.writes(), 0, 'a combined insertion must be refused before any write');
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

test('an update verifies inserted flow variables and refuses a provider that drops them', async () => {
  const harness = buildHarness({ flowVariables: [] });

  await assert.rejects(
    () => updateFlowFromManifest(
      harness.sdk,
      'https://example.service-now.com',
      FLOW_ID,
      { flowVariables: [{ name: 'counter', type: 'integer' }] },
      { idFactory: harness.idFactory, capturePolls: 0 },
    ),
    /Flow .* did not persist flow variable "counter"/,
  );
  assert.equal(harness.writes(), 1, 'the provider acknowledged the insert without persisting it');
});

test('an update accepts inserted flow variables when the provider read-back contains them', async () => {
  const harness = buildHarness({ flowVariables: [] });
  const originalRequest = harness.sdk.request.bind(harness.sdk);
  harness.sdk.request = async (url, opts = {}) => {
    const response = await originalRequest(url, opts);
    if (url.includes('/api/now/graphql') && opts.body) {
      const { query } = JSON.parse(opts.body);
      if (query.includes('flowVariables: {insert:')) {
        harness.state.flowVariables.push({ name: 'counter', label: 'counter', type: 'integer', order: '1' });
      }
    }
    return response;
  };

  const result = await updateFlowFromManifest(
    harness.sdk,
    'https://example.service-now.com',
    FLOW_ID,
    { flowVariables: [{ name: 'counter', type: 'integer' }] },
    { idFactory: harness.idFactory, capturePolls: 0 },
  );

  assert.equal(result.processflow.flowVariables[0].name, 'counter');
  assert.equal(harness.writes(), 1);
});

test('numeric and boolean trigger.table values are refused before any write', async () => {
  const harness = buildHarness({
    triggerInstances: [{
      id: 'trig-record',
      sysId: 'trig-record',
      name: 'Record',
      type: 'record_create_or_update',
      triggerType: 'Record',
      triggerDefinitionId: 'dddddddddddddddddddddddddddddddd',
      metadata: '{}',
      inputs: [input('table', 'incident')],
    }],
  });

  for (const table of [123, true]) {
    await assert.rejects(
      () => updateFlowFromManifest(
        harness.sdk,
        'https://example.service-now.com',
        FLOW_ID,
        { trigger: { table } },
        { idFactory: harness.idFactory, capturePolls: 0 },
      ),
      /trigger table must be a non-empty string/,
    );
  }
  assert.equal(harness.writes(), 0, 'a rejected table type must not write');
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

test('a condition passed through trigger.inputs resets derived metadata and verifies it on read-back', async () => {
  const harness = buildHarness({
    triggerInstances: [{
      id: 'trig-record',
      sysId: 'trig-record',
      name: 'Record',
      type: 'record_create_or_update',
      triggerType: 'Record',
      triggerDefinitionId: 'dddddddddddddddddddddddddddddddd',
      metadata: JSON.stringify({ query_parse: { predicates: [{ type: 'comparison', field: 'short_description', operator: '=', value: 'old' }] } }),
      inputs: [input('table', 'incident'), input('condition', 'short_description=old')],
    }],
  });
  const originalRequest = harness.sdk.request.bind(harness.sdk);
  harness.sdk.request = async (url, opts = {}) => {
    const response = await originalRequest(url, opts);
    if (url.includes('/api/now/graphql') && opts.body) {
      const { query } = JSON.parse(opts.body);
      if (query.includes('triggerInstances: {update:')) {
        const trigger = harness.state.triggerInstances[0];
        trigger.inputs = [input('table', 'incident'), input('condition', 'state=6')];
        // The instance derives predicate metadata from the condition input; the
        // command must not read this as an omission that changed metadata.
        trigger.metadata = JSON.stringify({ query_parse: { predicates: [{ type: 'comparison', field: 'state', operator: '=', value: '6' }] } });
      }
    }
    return response;
  };

  const result = await updateFlowFromManifest(
    harness.sdk,
    'https://example.service-now.com',
    FLOW_ID,
    { trigger: { inputs: { condition: 'state=6' } } },
    {
      idFactory: harness.idFactory,
      capturePolls: 0,
      readTableDescriptor: async () => ({ table: 'incident', label: 'Incident', displayField: 'number' }),
    },
  );

  assert.equal(result.flow.id, FLOW_ID);
  assert.equal(harness.writes(), 1);
  const query = harness.patch();
  assert.match(query, /triggerInstances: \{update: \[/);
  assert.match(query, /metadata: "\{\}"/);
  assert.match(query, /name: "condition"/);
  assert.match(query, /value: "state=6"/);
});

test('a condition shortcut and trigger.inputs.condition together are refused before any write', async () => {
  const harness = buildHarness({});
  await assert.rejects(
    () => updateFlowFromManifest(
      harness.sdk,
      'https://example.service-now.com',
      FLOW_ID,
      { trigger: { condition: 'state=6', inputs: { condition: 'state=5' } } },
      { idFactory: harness.idFactory, capturePolls: 0 },
    ),
    /not both/,
  );
  assert.equal(harness.writes(), 0);
});

test('scalar trigger.inputs values are sent as strings, matching creation and read-back', async () => {
  const harness = buildHarness({
    triggerInstances: [{
      id: 'trig-daily',
      sysId: 'trig-daily',
      name: 'Daily',
      type: 'daily',
      triggerType: 'Scheduled',
      triggerDefinitionId: 'dddddddddddddddddddddddddddddddd',
      metadata: '{}',
      inputs: [input('priority', '1'), input('run_on_extended', 'true')],
    }],
  });
  const originalRequest = harness.sdk.request.bind(harness.sdk);
  harness.sdk.request = async (url, opts = {}) => {
    const response = await originalRequest(url, opts);
    if (url.includes('/api/now/graphql') && opts.body) {
      const { query } = JSON.parse(opts.body);
      if (query.includes('triggerInstances: {update:')) {
        const trigger = harness.state.triggerInstances[0];
        const values = new Map([
          ['priority', '3'],
          ['run_on_extended', 'false'],
        ]);
        trigger.inputs = trigger.inputs.map(field => input(field.name, values.get(field.name) ?? field.value.value));
      }
    }
    return response;
  };

  const result = await updateFlowFromManifest(
    harness.sdk,
    'https://example.service-now.com',
    FLOW_ID,
    { trigger: { inputs: { priority: 3, run_on_extended: false } } },
    { idFactory: harness.idFactory, capturePolls: 0 },
  );

  assert.equal(result.flow.id, FLOW_ID);
  assert.match(harness.patch(), /value: "3"/);
  assert.match(harness.patch(), /value: "false"/);
  assert.equal(result.processflow.triggerInstances[0].inputs.find(field => field.name === 'priority').value.value, '3');
});

test('export unwraps display-value envelopes for variable order, mandatory, read-only and identity', () => {
  const envelope = value => ({ display_value: value, value });
  const exported = exportFlowToManifest({
    flow: { sysID: FLOW_ID, name: 'Harness Flow', type: 'flow' },
    payload: {},
    flowVariables: [{
      name: envelope('var__m_sys_hub_flow_variable_7fcb9d9c33c117502c4a04cb9d5c7bb9'),
      element: envelope('flagged'),
      label: envelope('Flagged'),
      internal_type: envelope('True/False'),
      order: envelope('2'),
      mandatory: envelope('true'),
      read_only: envelope('true'),
      attributes: envelope('element_mapping_provider=com.glide.flow_design.action.data.FlowDesignVariableMapper,uiType=boolean,uiTypeLabel=True/False,uiUniqueId=8c1c6fde-5d40-4299-aecd-8b7d44cd988b'),
    }],
  });

  assert.deepEqual(exported.manifest.flowVariables, [{
    name: 'flagged',
    label: 'Flagged',
    type: 'boolean',
    type_label: 'True/False',
    order: 2,
    mandatory: true,
    readonly: true,
    uiUniqueIdentifier: '8c1c6fde-5d40-4299-aecd-8b7d44cd988b',
  }]);
});

test('inspectFlow requests the provider fields the variable export consumes', async () => {
  const sdk = new SDKClient('https://example.service-now.com', {});
  let variableFields = '';
  sdk.request = async () => { throw new Error('no processflow'); };
  sdk.list = async (table, params) => {
    if (table === 'sys_hub_flow') return [{ sys_id: FLOW_ID, name: 'Harness Flow', active: 'false', type: 'flow' }];
    if (table === 'sys_hub_flow_variable') {
      variableFields = params.get('sysparm_fields');
      return [{
        sys_id: 'var-1',
        name: { display_value: 'var__m_sys_hub_flow_variable_7fcb9d9c33c117502c4a04cb9d5c7bb9', value: 'var__m_sys_hub_flow_variable_7fcb9d9c33c117502c4a04cb9d5c7bb9' },
        element: { display_value: 'counter', value: 'counter' },
        label: { display_value: 'Counter', value: 'Counter' },
        internal_type: { display_value: 'Integer', value: 'Integer' },
        order: { display_value: '1', value: '1' },
        mandatory: { display_value: 'true', value: 'true' },
        read_only: { display_value: 'false', value: 'false' },
        attributes: { display_value: 'uiType=integer,uiTypeLabel=Integer,uiUniqueId=var-ui-1', value: 'uiType=integer,uiTypeLabel=Integer,uiUniqueId=var-ui-1' },
      }];
    }
    return [];
  };

  const inspection = await sdk.inspectFlow(FLOW_ID);
  for (const field of ['mandatory', 'read_only', 'attributes']) assert.match(variableFields, new RegExp(`(^|,)${field}(,|$)`));
  assert.deepEqual(exportFlowToManifest(inspection).manifest.flowVariables, [{
    name: 'counter',
    label: 'Counter',
    type: 'integer',
    type_label: 'Integer',
    order: 1,
    mandatory: true,
    uiUniqueIdentifier: 'var-ui-1',
  }]);
});

test('mid-flow insertion renumbers nested actions and their parent logic block', async () => {
  const harness = buildHarness({
    actionInstances: [
      { id: 'act-1', order: '9', uiUniqueIdentifier: 'act-1-ui', actionTypeSysId: 'd1c56ec50b30030085c083eb37673a50', inputs: [] },
      { id: 'act-nested', order: '2➛1', parent: 'logic-2-ui', parentUiId: 'logic-2-ui', uiUniqueIdentifier: 'act-nested-ui', actionTypeSysId: 'd1c56ec50b30030085c083eb37673a50', inputs: [] },
    ],
    flowLogicInstances: [{ id: 'logic-2', order: '2', uiUniqueIdentifier: 'logic-2-ui', definitionId: 'e9060aa2c3013010ace8b740ad40dd51', inputs: [] }],
  });
  const originalRequest = harness.sdk.request.bind(harness.sdk);
  harness.sdk.request = async (url, opts = {}) => {
    const response = await originalRequest(url, opts);
    if (url.includes('/api/now/graphql') && opts.body) {
      const { query } = JSON.parse(opts.body);
      if (query.includes('subflows: {insert:')) {
        harness.state.flowLogicInstances[0].order = '3';
        harness.state.actionInstances[0].order = '10';
        harness.state.actionInstances[1].order = '3➛1';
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

  const query = harness.patch();
  assert.match(query, /flowLogics: \{.*update: \[.*uiUniqueIdentifier: "logic-2-ui".*type: "flowlogic".*order: "3"/);
  assert.match(query, /actions: \{.*update: \[.*uiUniqueIdentifier: "act-nested-ui".*order: "3➛1"/);
  assert.equal(result.processflow.flowLogicInstances.find(logic => logic.uiUniqueIdentifier === 'logic-2-ui').order, '3');
  assert.equal(result.processflow.actionInstances.find(action => action.uiUniqueIdentifier === 'act-nested-ui').order, '3➛1');
});
