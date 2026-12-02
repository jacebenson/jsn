import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { updateFlowFromManifest, validateFlowUpdateManifest } from '../src/flow-create.js';

function makeFlowSdk(beforeDefinition) {
  return {
    async list(table) {
      if (table === 'sys_hub_flow') return [{ sys_id: 'flow-1', name: 'Test Flow', scope: 'global', active: 'false', status: 'draft' }];
      if (table === 'sys_hub_action_type_definition') return [{ sys_id: 'act-log', name: 'Log', active: 'true' }];
      return [];
    },
    async request(endpoint, opts = {}) {
      if (opts.method === 'GET') {
        return { result: { data: beforeDefinition } };
      }
      return { result: {} };
    },
  };
}

describe('extended Flow Logic manifest validation (#501)', () => {
  it('accepts For Each, Do Until with condition, Parallel, Make a decision, Decision, and Wait for duration', () => {
    const manifest = {
      logic: [
        { order: 1, type: 'for each', inputs: { items: '{{flow_variable.items}}' } },
        { order: 2, type: 'make a decision', parentOrder: 1, inputs: { decision_table: 'abc123', execution: 'first_match', has_branches: '1', include_otherwise: '0' } },
        { order: 3, type: 'decision', connectedToOrder: 2, inputs: { label: 'Branch 1', answer: 'ans123' } },
        { order: 4, type: 'do the following until', condition_name: 'Done check', condition: 'active=false' },
        { order: 5, type: 'do the following in parallel', parentOrder: 4 },
        { order: 6, type: 'parallel branch', connectedToOrder: 5 },
        { order: 7, type: 'wait for a duration of time', parentOrder: 6, inputs: { timer_type: 'explicit_duration' } },
      ],
    };
    assert.deepEqual(validateFlowUpdateManifest(manifest), manifest);
  });

  it('rejects non-object or non-scalar logic inputs', () => {
    assert.throws(
      () => validateFlowUpdateManifest({ logic: [{ order: 1, type: 'for each', inputs: ['bad'] }] }),
      /Logic inputs must be an object/
    );
    assert.throws(
      () => validateFlowUpdateManifest({ logic: [{ order: 1, type: 'for each', inputs: { items: { nested: true } } }] }),
      /Logic input values must be scalar/
    );
  });

  it('rejects conflicting shorthand and inputs condition/condition_name values', () => {
    assert.throws(
      () => validateFlowUpdateManifest({
        logic: [{ order: 1, type: 'do the following until', condition: 'active=false', inputs: { condition: 'active=true' } }],
      }),
      /Conflicting condition and inputs\.condition/
    );
    assert.throws(
      () => validateFlowUpdateManifest({
        logic: [{ order: 1, type: 'if', label: 'A', inputs: { condition_name: 'B' } }],
      }),
      /Conflicting condition label and inputs\.condition_name/
    );
  });

  it('uses inputs.condition and inputs.condition_name when shorthand fields are absent', async () => {
    const sdk = makeFlowSdk({
      id: 'flow-1',
      name: 'Test Flow',
      actionInstances: [],
      flowLogicInstances: [],
      triggerInstances: [],
      labelCache: [{ name: 'ui-act-11.output', label: '11 - Log➛Output', type: 'string', usedInstances: [] }],
    });
    const res = await updateFlowFromManifest(sdk, 'dev', 'flow-1', {
      logic: [{
        order: 1,
        type: 'do the following until',
        inputs: { condition: '{{ui-act-11.output}}=false', condition_name: 'Done check' },
      }],
    }, { preview: true });
    assert.equal(res.preview, true);
    assert.equal(res.changes.length, 1);
    assert.equal(res.changes[0].type, 'Do the following until');
  });

  it('registers trailing-order alias for composite action orders and rejects ambiguous aliases', async () => {
    const sdk = makeFlowSdk({
      id: 'flow-1',
      name: 'Test Flow',
      actionInstances: [
        { uiUniqueIdentifier: 'ui-act-11', order: '10➛11', actionTypeSysId: 'act-log', inputs: [] },
      ],
      flowLogicInstances: [],
      triggerInstances: [],
      labelCache: [{ name: 'ui-act-11.output', label: '11 - Log➛Output', type: 'string', usedInstances: [] }],
    });
    const res = await updateFlowFromManifest(sdk, 'dev', 'flow-1', {
      logic: [{
        order: 2,
        type: 'if',
        condition: '{{step_11.output}}=ok',
      }],
    }, { preview: true });
    assert.equal(res.preview, true);
    assert.equal(res.changes.length, 1);

    const ambiguousSdk = makeFlowSdk({
      id: 'flow-1',
      name: 'Test Flow',
      actionInstances: [
        { uiUniqueIdentifier: 'ui-act-a', order: '10➛11', actionTypeSysId: 'act-log', inputs: [] },
        { uiUniqueIdentifier: 'ui-act-b', order: '20➛11', actionTypeSysId: 'act-log', inputs: [] },
      ],
      flowLogicInstances: [],
      triggerInstances: [],
      labelCache: [],
    });
    await assert.rejects(
      () => updateFlowFromManifest(ambiguousSdk, 'dev', 'flow-1', {
        logic: [{ order: 2, type: 'if', condition: 'active=true' }],
      }, { preview: true }),
      /Ambiguous step order alias 11/
    );
  });

  it('normalizes composite provider orders in planErrorHandling', async () => {
    const sdk = makeFlowSdk({
      id: 'flow-1',
      name: 'Test Flow',
      actionInstances: [
        { uiUniqueIdentifier: 'ui-act-11', order: '10➛11', actionTypeSysId: 'act-log', inputs: [] },
      ],
      flowLogicInstances: [],
      triggerInstances: [],
      labelCache: [],
    });
    const res = await updateFlowFromManifest(sdk, 'dev', 'flow-1', {
      errorHandling: { actions: [] },
    }, { preview: true });
    assert.equal(res.preview, true);
    const catchChange = res.changes.find(c => c.type === 'Top Level Catch');
    assert.ok(catchChange);
    assert.equal(catchChange.order, 11);
  });

  it('requires compatible controller connections for parallel branch and decision', async () => {
    const sdk = makeFlowSdk({
      id: 'flow-1',
      name: 'Test Flow',
      actionInstances: [],
      flowLogicInstances: [],
      triggerInstances: [],
      labelCache: [],
    });
    await assert.rejects(
      () => updateFlowFromManifest(sdk, 'dev', 'flow-1', {
        logic: [{ order: 1, type: 'parallel branch' }],
      }, { preview: true }),
      /Parallel Branch; set connectedToOrder/
    );
    await assert.rejects(
      () => updateFlowFromManifest(sdk, 'dev', 'flow-1', {
        logic: [
          { order: 1, type: 'if', condition: 'active=true' },
          { order: 2, type: 'parallel branch', connectedToOrder: 1 },
        ],
      }, { preview: true }),
      /Parallel Branch target must be a Do the following in Parallel block/
    );
    await assert.rejects(
      () => updateFlowFromManifest(sdk, 'dev', 'flow-1', {
        logic: [
          { order: 1, type: 'if', condition: 'active=true' },
          { order: 2, type: 'decision', connectedToOrder: 1 },
        ],
      }, { preview: true }),
      /Decision target must be a Make a decision block/
    );
  });
});
