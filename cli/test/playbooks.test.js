import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  validatePlaybookManifest,
  buildCreateProcessVariables,
  createPlaybook,
} from '../src/playbooks.js';

describe('Playbooks (Process Automation Designer) (#501)', () => {
  it('validates record_driven and standalone playbook manifests', () => {
    const rd = validatePlaybookManifest({ label: 'P1 Incident Playbook', table: 'incident', scope: 'global' });
    assert.equal(rd.executionType, 'record_driven');
    assert.equal(rd.table, 'incident');

    const sa = validatePlaybookManifest({ label: 'Standalone Playbook', executionType: 'standalone' });
    assert.equal(sa.executionType, 'standalone');

    assert.throws(() => validatePlaybookManifest({}), /requires label/);
    assert.throws(() => validatePlaybookManifest({ label: 'Missing Table', executionType: 'record_driven' }), /requires table/);
  });

  it('builds snPdDataManager createProcess variables with parent_record input for record_driven', () => {
    const vars = buildCreateProcessVariables({ label: 'Incident Triage', table: 'incident', description: 'Triage P1s' });
    assert.equal(vars.process.label, 'Incident Triage');
    assert.equal(vars.process.executionType, 'record_driven');
    assert.equal(vars.process.inputs.variables.length, 1);
    assert.equal(vars.process.inputs.variables[0].reference, 'incident');
    assert.equal(vars.process.inputs.variables[0].variableName, 'parent_record');
  });

  it('creates a draft playbook via snPdDataManager GraphQL', async () => {
    const calls = [];
    const sdk = {
      async request(url, opts) {
        calls.push({ url, method: opts.method, body: JSON.parse(opts.body) });
        return {
          data: {
            now: {
              pad: {
                createProcess: {
                  process: { sysId: { value: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }, label: { value: 'Incident Triage' }, status: { value: 'draft' } },
                  lanes: [],
                  activities: [],
                },
              },
            },
          },
        };
      },
    };
    const res = await createPlaybook(sdk, 'https://example.service-now.com', { label: 'Incident Triage', table: 'incident' });
    assert.equal(res.process.sysId.value, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.operationName, 'snPdDataManager');
    assert.equal(calls[0].body.variables.process.label, 'Incident Triage');
  });
});
