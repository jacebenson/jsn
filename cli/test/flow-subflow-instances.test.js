import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateFlowManifest,
  validateFlowUpdateManifest,
  buildFlowPatchMutation,
  buildFlowUpdateMutation,
  updateFlowFromManifest,
} from '../src/flow-create.js';

const SUBFLOW_ID = '208339b31b8f45106f23da49b04bcb15';
const SUBFLOW_SNAPSHOT_ID = '354575371b8f45106f23da49b04bcb93';
const FLOW_ID = '7fcb9d9c33c117502c4a04cb9d5c7bb9';

const SUBFLOW_SCHEMA = [
  {
    id: 'd0c479b31b8f45106f23da49b04bcb41',
    name: 'parent_table',
    label: 'Parent Table',
    type: 'string',
    mandatory: true,
  },
  {
    id: '94c47df31b8f45106f23da49b04bcb1f',
    name: 'short_description',
    label: 'Short Description',
    type: 'string',
    mandatory: false,
  },
];

test('validateFlowManifest accepts subflows and rejects malformed entries', () => {
  const valid = validateFlowManifest({
    name: 'Test Flow',
    scope: 'global',
    trigger: { type: 'record_create', table: 'incident' },
    actions: [],
    subflows: [
      { subflow: SUBFLOW_ID, order: 1, inputs: { parent_table: 'sc_req_item' }, waitForCompletion: true },
    ],
  });
  assert.equal(valid.subflows.length, 1);

  assert.throws(
    () => validateFlowManifest({
      name: 'Test Flow',
      scope: 'global',
      trigger: { type: 'record_create', table: 'incident' },
      actions: [],
      subflows: [],
      subFlows: [],
    }),
    /not both/,
  );

  assert.throws(
    () => validateFlowManifest({
      name: 'Test Flow',
      scope: 'global',
      trigger: { type: 'record_create', table: 'incident' },
      actions: [],
      subflows: [{ inputs: {} }],
    }),
    /requires subflow/,
  );

  assert.throws(
    () => validateFlowManifest({
      name: 'Test Flow',
      scope: 'global',
      trigger: { type: 'record_create', table: 'incident' },
      actions: [],
      subflows: [{ subflow: SUBFLOW_ID, waitForCompletion: 'yes' }],
    }),
    /waitForCompletion must be a boolean/,
  );
});

test('validateFlowUpdateManifest accepts subflows with order and rejects missing order', () => {
  const valid = validateFlowUpdateManifest({
    flowLogics: [{ type: 'for each', order: 3, inputs: { items: '{{2.records}}' } }],
    subflows: [{ subflow: SUBFLOW_ID, order: 4, parentOrder: 3, inputs: { parent_table: 'sc_req_item' } }],
  });
  assert.equal(valid.subflows.length, 1);

  assert.throws(
    () => validateFlowUpdateManifest({
      subflows: [{ subflow: SUBFLOW_ID, inputs: { parent_table: 'sc_req_item' } }],
    }),
    /requires a positive integer order/,
  );
});

test('buildFlowPatchMutation emits subflows insert and selection', () => {
  const query = buildFlowPatchMutation({
    flowId: FLOW_ID,
    subflowInserts: [{
      subflowSysId: SUBFLOW_SNAPSHOT_ID,
      flowSysId: FLOW_ID,
      generationSource: '',
      type: 'subflow',
      order: '2',
      parent: 'loop-ui-1',
      uiUniqueIdentifier: 'sf-ui-1',
      parentUiId: 'loop-ui-1',
      comment: '',
      inputs: [],
    }],
  });
  assert.match(query, /subflows: \{insert: \[/);
  assert.match(query, /subflowSysId: "354575371b8f45106f23da49b04bcb93"/);
  assert.match(query, /subflows \{ inserts \{ sysId uiUniqueIdentifier \} \}/);
});

test('buildFlowUpdateMutation emits subflows insert, update, and delete', () => {
  const query = buildFlowUpdateMutation({
    flowId: FLOW_ID,
    subflowInserts: [{ subflowSysId: SUBFLOW_SNAPSHOT_ID, uiUniqueIdentifier: 'sf-ui-1', order: '4' }],
    subflowUpdates: [{ id: 'existing-sf-id', uiUniqueIdentifier: 'sf-ui-0', order: '3' }],
    subflowDeletes: ['old-sf-id'],
  });
  assert.match(query, /subflows: \{insert: \[.*\], update: \[.*\], delete: \["old-sf-id"\]\}/);
  assert.match(query, /subflows \{ inserts \{ sysId uiUniqueIdentifier \} updates \}/);
});

test('updateFlowFromManifest inserts For Each + nested subflow instance and verifies readback', async () => {
  let savedLogic = [];
  let savedSubflows = [];
  let savedLabelCache = [];
  let capturedPatchQuery = '';

  const baseFlowRecord = {
    sys_id: { value: FLOW_ID },
    name: { value: 'CLP Quick Service Pulse Survey Flow' },
    sys_scope: { value: 'global' },
    scope: { value: 'global' },
    active: { value: 'false' },
    status: { value: 'draft' },
    type: { value: 'flow' },
    sys_updated_on: { value: '2026-12-05 00:00:00' },
  };

  const baseDefinition = () => ({
    id: FLOW_ID,
    name: 'CLP Quick Service Pulse Survey Flow',
    updated: '2026-12-05 00:00:00',
    security: { can_read: true, can_write: true },
    triggerInstances: [],
    actionInstances: [
      {
        id: 'act-2-id',
        order: '2',
        uiUniqueIdentifier: 'act-2-ui',
        actionTypeSysId: 'd1c56ec50b30030085c083eb37673a50',
        inputs: [{ name: 'records', value: '', parameter: { label: 'Records', type: 'records' } }],
      },
    ],
    flowLogicInstances: savedLogic,
    subFlowInstances: savedSubflows,
    flowInputs: [],
    flowOutputs: [],
    inputs: [],
    outputs: [],
    flowVariables: [],
    stages: {},
    labelCacheAsJsonString: JSON.stringify(savedLabelCache),
  });

  let versionCreated = false;
  const sdk = {
    async list(table, params) {
      const q = params?.get('sysparm_query') || '';
      if (table === 'sys_hub_flow_version') {
        return versionCreated ? [{ sys_id: 'ver-1', type: 'Autosave', flow: FLOW_ID }] : [];
      }
      if (table === 'sys_hub_flow' && q.includes(FLOW_ID)) return [baseFlowRecord];
      if (table === 'sys_hub_flow' && q.includes(SUBFLOW_ID)) {
        return [{
          sys_id: { value: SUBFLOW_ID },
          name: { value: 'Checklist Pro Record' },
          type: { value: 'subflow' },
          status: { value: 'Published' },
          active: { value: 'true' },
          master_snapshot: { value: SUBFLOW_SNAPSHOT_ID },
          sys_scope: { value: 'global' },
        }];
      }
      return [];
    },
    async request(url, opts = {}) {
      if (url.includes(`/api/now/processflow/flow/${SUBFLOW_ID}`)) {
        return { result: { data: { id: SUBFLOW_ID, name: 'Checklist Pro Record', flowInputs: SUBFLOW_SCHEMA } } };
      }
      if (url.includes(`/api/now/processflow/flow/${FLOW_ID}`) && opts.method === 'GET') {
        return { result: { data: baseDefinition() } };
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
        capturedPatchQuery = body.query;
        savedLogic = [{
          id: 'logic-sys-3',
          order: '3',
          uiUniqueIdentifier: 'uuid-1',
          parent: '',
          parentUiId: '',
          connectedTo: '',
          definitionId: '098e1dc5c3e232002841b63b12d3ae33',
          inputs: [{ name: 'items', value: '{{act-2-ui.records}}' }],
        }];
        savedSubflows = [{
          id: 'sf-sys-4',
          order: '4',
          uiUniqueIdentifier: 'uuid-2',
          parent: 'uuid-1',
          parentUiId: 'uuid-1',
          subflowSysId: SUBFLOW_SNAPSHOT_ID,
          inputs: [
            { id: 'd0c479b31b8f45106f23da49b04bcb41', name: 'parent_table', children: [], displayField: '', scriptActive: false, value: 'sc_req_item', parameter: SUBFLOW_SCHEMA[0] },
            { id: '94c47df31b8f45106f23da49b04bcb1f', name: 'short_description', children: [], displayField: '', scriptActive: false, value: 'Pulse Survey', parameter: SUBFLOW_SCHEMA[1] },
          ],
        }];
        savedLabelCache = [{ name: 'act-2-ui.records', label: '2 - Records', type: 'records', baseType: 'records' }];
        return {
          data: {
            global: {
              snFlowDesigner: {
                flow: {
                  triggerInstances: { updates: [] },
                  actions: { updates: [] },
                  flowLogics: { inserts: [{ sysId: 'logic-sys-3', uiUniqueIdentifier: 'uuid-1' }] },
                  subflows: { inserts: [{ sysId: 'sf-sys-4', uiUniqueIdentifier: 'uuid-2' }], updates: [] },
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
  const result = await updateFlowFromManifest(
    sdk,
    'https://example.service-now.com',
    FLOW_ID,
    {
      flowLogics: [{ type: 'for each', order: 3, inputs: { items: '{{2.records}}' } }],
      subflows: [{
        subflow: SUBFLOW_ID,
        order: 4,
        parentOrder: 3,
        inputs: { parent_table: 'sc_req_item', short_description: 'Pulse Survey' },
      }],
    },
    { idFactory: () => `uuid-${++seq}`, capturePolls: 0 },
  );

  assert.equal(result.flow.id, FLOW_ID);
  assert.match(capturedPatchQuery, /subflows: \{insert: \[/);
  assert.match(capturedPatchQuery, /subflowSysId: "354575371b8f45106f23da49b04bcb93"/);
  assert.match(capturedPatchQuery, /parent: "uuid-1"/);
});

function buildInsertHarness({ readbackOptionalValue, existingActions = [] }) {
  let savedSubflows = [];
  let capturedPatchQuery = '';
  let versionCreated = false;

  const baseFlowRecord = {
    sys_id: { value: FLOW_ID },
    name: { value: 'Survey Flow' },
    sys_scope: { value: 'global' },
    scope: { value: 'global' },
    active: { value: 'false' },
    status: { value: 'draft' },
    type: { value: 'flow' },
    sys_updated_on: { value: '2026-12-05 00:00:00' },
  };

  const baseDefinition = () => ({
    id: FLOW_ID,
    name: 'Survey Flow',
    updated: '2026-12-05 00:00:00',
    security: { can_read: true, can_write: true },
    triggerInstances: [],
    actionInstances: existingActions,
    flowLogicInstances: [],
    subFlowInstances: savedSubflows,
    flowInputs: [],
    flowOutputs: [],
    inputs: [],
    outputs: [],
    flowVariables: [],
    stages: {},
    labelCacheAsJsonString: '[]',
  });

  const sdk = {
    async list(table, params) {
      const q = params?.get('sysparm_query') || '';
      if (table === 'sys_hub_flow_version') {
        return versionCreated ? [{ sys_id: 'ver-1', type: 'Autosave', flow: FLOW_ID }] : [];
      }
      if (table === 'sys_hub_flow' && q.includes(SUBFLOW_ID)) {
        return [{
          sys_id: { value: SUBFLOW_ID },
          name: { value: 'Checklist Pro Record' },
          type: { value: 'subflow' },
          status: { value: 'Published' },
          active: { value: 'true' },
          master_snapshot: { value: SUBFLOW_SNAPSHOT_ID },
          sys_scope: { value: 'global' },
        }];
      }
      if (table === 'sys_hub_flow' && q.includes(FLOW_ID)) return [baseFlowRecord];
      return [];
    },
    async request(url, opts = {}) {
      if (url.includes(`/api/now/processflow/flow/${SUBFLOW_ID}`)) {
        return { result: { data: { id: SUBFLOW_ID, name: 'Checklist Pro Record', flowInputs: SUBFLOW_SCHEMA } } };
      }
      if (url.includes(`/api/now/processflow/flow/${FLOW_ID}`) && opts.method === 'GET') {
        return { result: { data: baseDefinition() } };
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
        capturedPatchQuery = body.query;
        savedSubflows = [{
          id: 'sf-sys-1',
          order: '2',
          uiUniqueIdentifier: 'sf-ui-1',
          parent: '',
          parentUiId: '',
          subflowSysId: SUBFLOW_SNAPSHOT_ID,
          inputs: [
            { id: 'd0c479b31b8f45106f23da49b04bcb41', name: 'parent_table', children: [], displayField: '', scriptActive: false, value: 'sc_req_item', parameter: SUBFLOW_SCHEMA[0] },
            { id: '94c47df31b8f45106f23da49b04bcb1f', name: 'short_description', children: [], displayField: '', scriptActive: false, value: readbackOptionalValue, parameter: SUBFLOW_SCHEMA[1] },
          ],
        }];
        return {
          data: {
            global: {
              snFlowDesigner: {
                flow: {
                  triggerInstances: { updates: [] },
                  actions: { updates: [] },
                  flowLogics: { inserts: [] },
                  subflows: { inserts: [{ sysId: 'sf-sys-1', uiUniqueIdentifier: 'sf-ui-1' }], updates: [] },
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
  return { sdk, patch: () => capturedPatchQuery };
}

test('omitted optional subflow input does not fail the post-patch preservation check', async () => {
  const { sdk, patch } = buildInsertHarness({ readbackOptionalValue: 'Filled In By The Instance' });
  let seq = 0;
  const result = await updateFlowFromManifest(
    sdk,
    'https://example.service-now.com',
    FLOW_ID,
    {
      subflows: [{ subflow: SUBFLOW_ID, order: 2, inputs: { parent_table: 'sc_req_item' } }],
    },
    { idFactory: () => `sf-ui-${++seq}`, capturePolls: 0 },
  );
  assert.equal(result.flow.id, FLOW_ID);
  assert.match(patch(), /subflows: \{insert: \[/);
});

test('a new subflow at an occupied order names the existing step instead of an ambiguous identity', async () => {
  const { sdk } = buildInsertHarness({
    readbackOptionalValue: '',
    existingActions: [{
      id: 'act-2-id',
      order: '2',
      uiUniqueIdentifier: 'act-2-ui',
      actionTypeSysId: 'd1c56ec50b30030085c083eb37673a50',
      inputs: [{ name: 'records', value: '', parameter: { label: 'Records', type: 'records' } }],
    }],
  });
  await assert.rejects(
    () => updateFlowFromManifest(
      sdk,
      'https://example.service-now.com',
      FLOW_ID,
      { subflows: [{ subflow: SUBFLOW_ID, order: 2, inputs: { parent_table: 'sc_req_item' } }] },
      { idFactory: () => 'sf-ui-1', capturePolls: 0 },
    ),
    /Subflow order 2 is already used by an existing action/,
  );
});
