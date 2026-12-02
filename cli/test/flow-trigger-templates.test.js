import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateFlowTriggerManifest,
  buildTriggerValues,
  createFlowTrigger,
  publishFlowTrigger,
} from '../src/flow-trigger-templates.js';

describe('Flow Designer reusable triggers (#501)', () => {
  it('validates manifest and maps built-in triggerDefinition', () => {
    const valid = validateFlowTriggerManifest({ name: 'p1-incident', type: 'record_create', scope: 'global' });
    assert.equal(valid.name, 'p1-incident');
    assert.equal(valid.triggerDefinition, '798916a0c31322002841b63b12d3ae7c');

    assert.throws(() => validateFlowTriggerManifest({}), /requires name/);
    assert.throws(() => validateFlowTriggerManifest({ name: 'bad', type: 'unknown_type' }), /Unsupported trigger type/);
  });

  it('builds provider-shaped triggerValues for table and condition', () => {
    const vals = buildTriggerValues({ table: 'incident', condition: 'priority=1' });
    assert.equal(vals.find(v => v.name === 'table').value, 'incident');
    assert.equal(vals.find(v => v.name === 'condition').value, 'priority=1');
    assert.equal(vals.find(v => v.name === 'run_flow_in').value, 'background');
  });

  it('creates and optionally publishes a reusable trigger via /api/now/hub/trigger', async () => {
    const calls = [];
    const sdk = {
      async request(url, opts) {
        calls.push({ url, method: opts.method, body: opts.body ? JSON.parse(opts.body) : null });
        if (url.includes('/publish/')) {
          return { result: { data: { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', name: 'p1-incident', state: 'published', active: true, publishedTriggerId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' } } };
        }
        if (opts.method === 'GET') {
          return { result: { data: { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', name: 'p1-incident', type: 'record_create', triggerDefinition: '798916a0c31322002841b63b12d3ae7c', scope: 'global', state: 'draft' } } };
        }
        return { result: { data: { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', name: 'p1-incident', state: 'draft', active: false } } };
      },
    };

    const res = await createFlowTrigger(sdk, 'https://example.service-now.com', {
      name: 'p1-incident',
      type: 'record_create',
      table: 'incident',
      condition: 'priority=1',
      publish: true,
    });
    assert.equal(res.state, 'published');
    assert.equal(res.publishedTriggerId, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
    assert.equal(calls.length, 3);
    assert.ok(calls[0].url.includes('/api/now/hub/trigger?recordClassName=sys_hub_trigger_template'));
    assert.ok(calls[2].url.includes('/api/now/hub/trigger/publish/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'));
    assert.equal(calls[2].body.triggerValues.find(v => v.name === 'table').value, 'incident');
  });

  it('publishes an existing trigger by sys_id', async () => {
    const sdk = {
      async request(url, opts) {
        if (opts.method === 'GET') {
          return { result: { data: { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', name: 'existing', type: 'record_create', triggerDefinition: '798916a0c31322002841b63b12d3ae7c', scope: 'global', state: 'draft' } } };
        }
        return { result: { data: { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', name: 'existing', state: 'published', publishedTriggerId: 'cccccccccccccccccccccccccccccccc' } } };
      },
    };
    const res = await publishFlowTrigger(sdk, 'https://example.service-now.com', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', { table: 'incident', condition: 'active=true' });
    assert.equal(res.state, 'published');
  });
});
