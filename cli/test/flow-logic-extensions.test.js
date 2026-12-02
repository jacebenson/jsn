import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { validateFlowUpdateManifest } from '../src/flow-create.js';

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
});
