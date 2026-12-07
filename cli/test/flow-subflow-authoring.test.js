import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateFlowManifest,
  validateFlowUpdateManifest,
  buildFlowPatchMutation,
  buildFlowUpdateMutation,
  resolvePillBinding,
  updateFlowFromManifest,
} from '../src/flow-create.js';
import { publishFlowLifecycle } from '../src/flow-publish.js';

describe('subflow authoring', () => {
  it('validates subflow create manifest with inputs/outputs and no trigger', () => {
    const manifest = validateFlowManifest({
      name: 'Test Subflow',
      scope: 'global',
      type: 'subflow',
      inputs: [{ name: 'greeting', label: 'Greeting', type: 'string' }],
      outputs: [{ name: 'result', label: 'Result', type: 'string' }],
      logic: [{ type: 'Assign Subflow Outputs', order: 1, values: { result: '{{subflow.greeting}}' } }],
    });
    assert.equal(manifest.type, 'subflow');
    assert.throws(() => validateFlowManifest({
      name: 'Bad Subflow',
      scope: 'global',
      type: 'subflow',
      trigger: { type: 'record_create', table: 'incident' },
    }), /must not specify a trigger/);
  });

  it('validates subflow update manifest with inputs, outputs, deleteInputs, and deleteOutputs', () => {
    const valid = validateFlowUpdateManifest({
      inputs: [{ name: 'msg', type: 'string' }],
      outputs: [{ name: 'out', type: 'string' }],
      deleteInputs: ['old_in'],
      deleteOutputs: 'old_out',
    });
    assert.deepEqual(valid.deleteInputs, ['old_in']);
    assert.throws(() => validateFlowUpdateManifest({ deleteInputs: [] }), /non-empty string/);
    assert.throws(() => validateFlowUpdateManifest({ deleteOutputs: [''] }), /non-empty string/);
  });

  it('includes input/output inserts, updates, and deletes in GraphQL mutations', () => {
    const createQuery = buildFlowPatchMutation({
      flowId: 'sf123',
      trigger: null,
      inputInserts: [{ name: 'in1', label: 'In 1', type: 'string' }],
      outputInserts: [{ name: 'out1', label: 'Out 1', type: 'string' }],
    });
    assert.match(createQuery, /inputs: \{insert:/);
    assert.match(createQuery, /outputs: \{insert:/);
    assert.match(createQuery, /inputs \{ inserts \{ sysId uiUniqueIdentifier \} \}/);
    assert.match(createQuery, /outputs \{ inserts \{ sysId uiUniqueIdentifier \} \}/);

    const updateQuery = buildFlowUpdateMutation({
      flowId: 'sf123',
      inputInserts: [{ name: 'in2', label: 'In 2', type: 'string' }],
      inputUpdates: [{ id: 'i1', name: 'in1', label: 'In 1 Updated', type: 'string' }],
      inputDeletes: ['i_old'],
      outputDeletes: ['o_old'],
    });
    assert.match(updateQuery, /inputs: \{insert:.*update:.*delete: \["i_old"\]\}/);
    assert.match(updateQuery, /outputs: \{delete: \["o_old"\]\}/);
    assert.match(updateQuery, /inputs \{ inserts \{ sysId uiUniqueIdentifier \} updates \}/);
  });

  it('resolves subflow.<input> pills from existing definition, pending inserts, and dotted subfields', () => {
    const existingDef = {
      inputs: [
        { name: 'user_name', label: 'User Name', type: 'string' },
        { name: 'record', label: 'Record', type: 'reference' },
      ],
    };
    assert.deepEqual(
      resolvePillBinding(existingDef, 'subflow.user_name', 'sf1', []),
      { label: 'Input - User Name', type: 'string' },
    );
    assert.deepEqual(
      resolvePillBinding(existingDef, 'subflow.record.number', 'sf1', []),
      { label: 'Input - Record➛number', type: 'reference' },
    );
    assert.deepEqual(
      resolvePillBinding({}, 'subflow.new_flag', 'sf1', [], [{ subflow: true, inputs: [{ name: 'new_flag', label: 'New Flag', type: 'boolean' }] }]),
      { label: 'Input - New Flag', type: 'boolean' },
    );
    assert.throws(() => resolvePillBinding(existingDef, 'subflow.missing', 'sf1', []), /no label_cache entry/);
  });

  it('updates a subflow with new input/output, Assign Subflow Outputs pill, and input delete without false preservation errors', async () => {
    const flowId = 'a'.repeat(32);
    let patchBody = null;
    let processFlowReadCount = 0;

    const beforeDef = {
      flowId,
      name: 'Test Subflow',
      type: 'subflow',
      status: 'draft',
      active: false,
      updated: '2026-01-01 00:00:00',
      security: { can_read: true, can_write: true },
      inputs: [
        { id: 'in-keep', name: 'keep_in', label: 'Keep In', type: 'string', order: 1 },
        { id: 'in-del', name: 'old_in', label: 'Old In', type: 'string', order: 2 },
      ],
      outputs: [],
      actionInstances: [],
      flowLogicInstances: [],
      triggerInstances: [],
      stages: [],
      labelCacheAsJsonString: '[]',
    };

    let versionCreated = false;
    const sdk = {
      async list(table) {
        if (table === 'sys_hub_flow') {
          return [{
            sys_id: { value: flowId },
            name: { value: 'Test Subflow' },
            type: { value: 'subflow' },
            status: { value: 'draft' },
            active: { value: 'false' },
            sys_scope: { value: 'global' },
            latest_snapshot: { value: '' },
            master_snapshot: { value: '' },
          }];
        }
        if (table === 'sys_hub_flow_version') {
          return versionCreated ? [{ sys_id: { value: 'b'.repeat(32) }, flow: { value: flowId }, type: { value: 'Autosave' } }] : [];
        }
        return [];
      },
      async request(url, opts = {}) {
        if (url.includes('/graphql')) {
          const query = JSON.parse(opts.body).query;
          if (query.includes('safeEdit(')) {
            if (query.includes('read:')) {
              return { data: { global: { snFlowDesigner: { safeEdit: { status: { canUserEdit: false, currentEditor: null } } } } } };
            }
            if (query.includes('upsert:')) {
              return { data: { global: { snFlowDesigner: { safeEdit: { status: { canUserEdit: true, currentEditor: null, clientFlowStale: false } } } } } };
            }
            if (query.includes('delete:')) {
              return { data: { global: { snFlowDesigner: { safeEdit: { deleteResult: { deleteSuccess: true, id: flowId } } } } } };
            }
          }
          patchBody = query;
          return {
            data: {
              global: {
                snFlowDesigner: {
                  flow: {
                    flowLogics: { inserts: [{ sysId: 'fl-1', uiUniqueIdentifier: 'uid-1' }] },
                    inputs: { inserts: [{ sysId: 'in-new', uiUniqueIdentifier: 'uid-2' }], updates: [] },
                    outputs: { inserts: [{ sysId: 'out-new', uiUniqueIdentifier: 'uid-3' }], updates: [] },
                  },
                },
              },
            },
          };
        }
        if (url.includes('/version')) {
          versionCreated = true;
          return { result: { data: { sys_id: 'b'.repeat(32), type: 'Autosave' } } };
        }
        if (url.includes(`/flow/${flowId}`)) {
          processFlowReadCount += 1;
          if (processFlowReadCount === 1) return { result: { data: beforeDef } };
          return {
            result: {
              data: {
                ...beforeDef,
                inputs: [
                  { id: 'in-keep', name: 'keep_in', label: 'Keep In', type: 'string', order: 1 },
                  { id: 'in-new', name: 'new_in', label: 'New In', type: 'string', order: 2 },
                ],
                outputs: [
                  { id: 'out-new', name: 'out_msg', label: 'Out Msg', type: 'string', order: 1 },
                ],
                flowLogicInstances: [{
                  sysId: 'fl-1',
                  order: '1',
                  uiUniqueIdentifier: 'uid-1',
                  definitionId: 'df4e1945c3e232002841b63b12d3ae3e',
                  outputsToAssign: [{ name: 'out_msg', value: { value: '{{subflow.new_in}}' } }],
                }],
                labelCacheAsJsonString: JSON.stringify([
                  { name: 'subflow.new_in', label: 'Input - New In', type: 'string', baseType: 'string' },
                ]),
              },
            },
          };
        }
        return { result: {} };
      },
    };

    let uidCounter = 0;
    const result = await updateFlowFromManifest(
      sdk,
      'https://example.service-now.com',
      flowId,
      {
        inputs: [{ name: 'new_in', label: 'New In', type: 'string' }],
        outputs: [{ name: 'out_msg', label: 'Out Msg', type: 'string' }],
        deleteInputs: ['old_in'],
        logic: [{ type: 'Assign Subflow Outputs', order: 1, values: { out_msg: '{{subflow.new_in}}' } }],
      },
      {
        idFactory: () => `uid-${++uidCounter}`,
        readUpdateSet: async () => ({ sys_id: 'us-1', name: 'Default', application: 'global' }),
        capturePolls: 1,
        capturePollDelayMs: 0,
      },
    );

    assert.equal(result.flow.id, flowId);
    assert.match(patchBody, /inputs: \{insert:.*delete: \["in-del"\]\}/);
    assert.match(patchBody, /outputs: \{insert:/);
    assert.match(patchBody, /labelCache: \{insert:.*subflow\.new_in.*Input - New In/);
  });

  it('publishes subflows via ProcessFlow /subflow and /versioning/create_version instead of /snapshot', async () => {
    const flowId = 'c'.repeat(32);
    const snapshotId = 'd'.repeat(32);
    const versionId = 'e'.repeat(32);
    const calls = [];
    let versionCreated = false;
    const sdk = {
      async get(table, id) {
        if (table === 'sys_hub_flow' && id === flowId) {
          return { sys_id: { value: flowId }, scope: { value: 'global' }, type: { value: 'subflow' }, active: { value: 'true' }, master_snapshot: { value: snapshotId } };
        }
        return null;
      },
      async list(table) {
        if (table === 'sys_hub_flow_version') {
          return versionCreated
            ? [{ sys_id: { value: versionId }, flow: { value: flowId }, type: { value: 'Activate/Publish', display_value: 'Activate/Publish' } }]
            : [];
        }
        return [];
      },
      async request(url, opts = {}) {
        calls.push({ url, method: opts.method || 'GET' });
        if (url.includes(`/processflow/flow/${flowId}/subflow`)) {
          return { result: { masterSnapshotId: snapshotId } };
        }
        if (url.includes(`/processflow/flow/${flowId}`)) {
          return { result: { data: { id: flowId, scope: 'global', type: 'subflow' } } };
        }
        if (url.includes('/processflow/versioning/create_version')) {
          versionCreated = true;
          return { result: { sys_id: versionId } };
        }
        throw new Error(`Unexpected request: ${url}`);
      },
    };
    const res = await publishFlowLifecycle(sdk, 'https://example.service-now.com', flowId);
    assert.equal(res.flow_id, flowId);
    assert.equal(res.active, true);
    assert.equal(res.snapshot.masterSnapshotId, snapshotId);
    assert.equal(res.version.sys_id.value, versionId);
    assert.equal(res.via, 'processflow/subflow');
    assert.ok(calls.some(c => c.method === 'POST' && c.url.includes(`/processflow/flow/${flowId}/subflow`)), 'must POST to /subflow');
    assert.ok(calls.some(c => c.method === 'POST' && c.url.includes('/processflow/versioning/create_version')), 'must POST to /versioning/create_version');
    assert.ok(!calls.some(c => c.url.includes('/snapshot')), 'must not call /snapshot for subflows');
  });
});
