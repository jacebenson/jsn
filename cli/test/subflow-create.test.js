import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { validateFlowManifest, buildFlowProperties, buildFlowPatchMutation } from '../src/flow-create.js';

describe('subflow creation manifest and request shapes (#501)', () => {
  it('accepts a subflow manifest with inputs, outputs, and Assign Subflow Outputs without a trigger', () => {
    const manifest = {
      name: 'rock-paper-scissors',
      type: 'subflow',
      scope: 'global',
      inputs: [
        { name: 'player_one', label: 'Player One', type: 'choice', mandatory: true, choices: ['Rock', 'Paper', 'Scissors'] },
      ],
      outputs: [
        { name: 'winner', label: 'Winner', type: 'string' },
      ],
      logic: [
        { order: 1, type: 'assign subflow outputs', values: { winner: 'Tie' } },
      ],
    };
    assert.deepEqual(validateFlowManifest(manifest), manifest);
    assert.equal(buildFlowProperties(manifest).type, 'subflow');
  });

  it('rejects a trigger on a subflow manifest', () => {
    assert.throws(
      () => validateFlowManifest({
        name: 'bad-subflow',
        type: 'subflow',
        scope: 'global',
        trigger: { type: 'record_create_or_update', table: 'incident' },
      }),
      /Subflow manifest must not specify a trigger/
    );
  });

  it('omits triggerInstances and emits inputs/outputs in buildFlowPatchMutation for subflows', () => {
    const query = buildFlowPatchMutation({
      flowId: 'sf123',
      trigger: null,
      actions: [],
      inputInserts: [{ name: 'player_one', label: 'Player One', type: 'string', type_label: 'String', order: 1 }],
      outputInserts: [{ name: 'winner', label: 'Winner', type: 'string', type_label: 'String', order: 1 }],
    });
    assert.ok(!query.includes('triggerInstances'));
    assert.ok(query.includes('inputs: {insert:'));
    assert.ok(query.includes('outputs: {insert:'));
  });
});
