import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SDKClient } from '../src/sdk.js';
import { App } from '../src/app.js';
import { actionsCmd } from '../src/commands/actions.js';
import { OutputWriter } from '../src/output.js';

// Shapes observed on a live REST-backed custom action create (issue #1158):
// - action_status complexObjectValue is populated on PUT and now carries
//   `complexObjectAsJson: null` on the readback nodes;
// - a reference input (connection_alias) reads back as a JSON display wrapper
//   around the authored sys_id.
const ID = 'a'.repeat(32);
const SCOPE = 'b'.repeat(32);
const ALIAS = 'c'.repeat(32);
const OTHER_ALIAS = 'd'.repeat(32);
const CID = '11111111-2222-4333-8444-555555555555';
const STATUS_ID = 'e'.repeat(32);

const facet = (label, uiTypeLabel, uiType, order, maxLength) => JSON.stringify({
  uiTypeLabel, read_only: 'false', hint: '', uiType, default_value: '', label,
  action_error_output: 'true', mandatory: 'false', order: String(order), max_length: String(maxLength),
});
const statusValue = JSON.stringify({
  version: '1.0',
  serializationFormat: 'JSON',
  complexObject: {
    code: { $cv: { $c: 'java.lang.String', $v: '' } },
    message: { $cv: { $c: 'java.lang.String', $v: '' } },
  },
  complexObjectSchema: {
    'FlowDesigner:FDACTIONSTATUS': {
      code: 'Integer',
      'code.$field_facets': { SimpleMapFacet: facet('Code', 'Integer', 'integer', 1, 40) },
      message: 'String',
      'message.$field_facets': { SimpleMapFacet: facet('Message', 'String', 'string', 2, 4000) },
    },
    'FlowDesigner:FDACTIONSTATUS.$type_facets': {
      SimpleMapFacet: JSON.stringify({
        default_value: '', label: 'Action Status', action_error_output: 'true', mandatory: 'false',
        uiUniqueId: '4adfb7bc-9d67-498d-88d0-8d6c3d584fed', uiTypeLabel: 'Object', co_type_name: 'FDACTIONSTATUS',
        element_mapping_provider: 'com.glide.flow_design.action.data.FlowDesignVariableMapper',
        read_only: 'false', hint: null, uiType: 'object', order: '1', max_length: '65000',
      }),
    },
  },
});
const statusChildren = [
  { name: 'code', type: 'integer', value: '', mandatory: false, scriptActive: false, script: {}, children: [], maxsize: 40, extended: false, local: false, attributes: {}, label: 'Code', order: 1 },
  { name: 'message', type: 'string', value: '', mandatory: false, scriptActive: false, script: {}, children: [], maxsize: 4000, extended: false, local: false, attributes: {}, label: 'Message', order: 2 },
];
const statusAttributes = {
  uiTypeLabel: 'Object', co_type_name: 'FDACTIONSTATUS', uiType: 'object', action_error_output: 'true',
  element_mapping_provider: 'com.glide.flow_design.action.data.FlowDesignVariableMapper',
};
const freshStatus = {
  name: '__action_status__', type: 'object', id: STATUS_ID, value: '', complexObjectValue: null,
  script: null, scriptActive: false, scriptAsJsonString: null, maxsize: 0, mandatory: false,
  children: statusChildren, attributes: statusAttributes,
};
const persistedStatus = {
  ...freshStatus,
  script: {},
  maxsize: 65000,
  value: statusValue,
  display_value: statusValue,
  complexObjectValue: {
    displayValue: null,
    parameter: null,
    name: '__action_status__',
    scriptAsJsonString: null,
    displayField: null,
    id: null,
    value: null,
    complexObjectAsJson: null,
    scriptActive: false,
    script: null,
    children: statusChildren.map((child, index) => ({
      displayValue: null,
      children: null,
      parameter: { ...child, help: '', complexObjectAsJson: null, label: index === 0 ? 'Code' : 'Message' },
      name: child.name,
      scriptAsJsonString: null,
      displayField: null,
      id: null,
      value: null,
      complexObjectAsJson: null,
      scriptActive: false,
      script: null,
    })),
  },
};

const source = {
  name: 'Synthetic REST action',
  description: 'Synthetic fixture for provider normalization',
  inputs: [{ name: 'message', type: 'string' }],
  outputs: [{ name: 'status_code', type: 'string', value: `{{step[${CID}].status_code}}` }],
  steps: [{
    cid: CID,
    step_type: 'REST',
    step_type_id: 'f'.repeat(32),
    order: 1,
    inputs: [
      { name: 'connection_alias', type: 'reference', reference: 'sys_alias', value: ALIAS, maxsize: 32, attributes: { connection: 'true' } },
      { name: 'resource_path', type: 'string', value: '/basic-auth/jsn-fixture/not-a-real-secret' },
    ],
    outputs: [],
    extended_inputs: [],
    extended_outputs: [],
  }],
};

function commands() {
  const collected = [];
  const y = {
    command(definition) { collected.push(definition); return y; },
    option() { return y; }, options() { return y; }, positional() { return y; },
    usage() { return y; }, demandCommand() { return y; }, strict() { return y; },
    check() { return y; }, middleware() { return y; }, epilogue() { return y; },
  };
  actionsCmd(fn => fn).builder(y);
  return new Map(collected.map(entry => [entry.command.split(' ')[0], entry]));
}

function appFor(sdk) {
  const writes = [];
  const output = new OutputWriter({ format: 'json', writer: { write: text => writes.push(text) } });
  return {
    calls: [], writes, output, sdk,
    ok: App.prototype.ok,
    err: error => output.err(error),
    requireInstance() {},
    config: { activeProfile: 'test', profiles: { test: { skip_confirmations: false } } },
    getEffectiveInstance: () => 'https://example.invalid',
  };
}

function provider({ mutatePersisted = () => {} } = {}) {
  const sdk = new SDKClient('https://example.invalid', null);
  const calls = [];
  let savedState;
  const fresh = {
    id: ID, scope: SCOPE, name: source.name, displayName: source.name, description: source.description,
    internal_name: '', state: 'draft', master_snapshot: '', latest_snapshot: '',
    action_status_metadata: { sysId: STATUS_ID, actionTypeId: ID },
    inputs: [], outputs: [structuredClone(freshStatus)],
  };
  const paths = {
    metadata: `/api/now/processflow/action/action_types/${ID}`,
  };
  sdk.request = async (url, opts = {}) => {
    const call = { url: new URL(url), method: opts.method || 'GET', body: opts.body && JSON.parse(opts.body) };
    calls.push(call);
    const { pathname } = call.url;
    if (pathname === `/api/now/table/sys_scope/${SCOPE}`) return { result: { sys_id: SCOPE } };
    if (pathname === `/api/now/table/sys_hub_action_type_definition/${ID}`) return { result: { sys_id: ID, sys_scope: SCOPE } };
    if (pathname === '/api/now/table/sys_hub_action_type_definition' && call.method === 'POST') {
      return { result: { sys_id: ID, sys_scope: SCOPE } };
    }
    if (pathname === paths.metadata && call.method === 'GET') {
      if (!savedState) return { result: structuredClone(fresh) };
      const { steps: _steps, ...metadata } = savedState;
      return { result: structuredClone(metadata) };
    }
    if (pathname === `${paths.metadata}/step_instances`) {
      return { result: { steps: structuredClone(savedState?.steps || []) } };
    }
    if (pathname === paths.metadata && call.method === 'PUT') {
      const saved = structuredClone(call.body);
      saved.outputs = saved.outputs.map(output => output.name === '__action_status__' ? structuredClone(persistedStatus) : output);
      for (const step of saved.steps) {
        const alias = step.inputs.find(input => input.name === 'connection_alias');
        if (alias) {
          alias.display_value = 'x_synthetic.Alias';
          alias.value = JSON.stringify({ display: 'x_synthetic.Alias', value: alias.value });
        }
      }
      mutatePersisted(saved);
      // Every follow-up read in this request sequence sees the same persisted state.
      savedState = saved;
      return { result: structuredClone(saved) };
    }
    throw new Error(`Unexpected ${call.method} ${pathname}`);
  };
  return { sdk, calls };
}

const createCommand = () => commands().get('create').handler;

async function createAction({ mutatePersisted } = {}) {
  const previous = process.exitCode;
  process.exitCode = undefined;
  try {
    const { sdk, calls } = provider({ mutatePersisted });
    const app = appFor(sdk);
    await createCommand()({ scope: SCOPE, data: JSON.stringify(source) }, app);
    return { calls, exitCode: process.exitCode, result: JSON.parse(app.writes.join('')) };
  } finally {
    process.exitCode = previous;
  }
}

test('create accepts a JSON-wrapped reference alias and populated action status metadata', async () => {
  const { calls, result, exitCode } = await createAction();
  assert.equal(exitCode, undefined, JSON.stringify(result));
  assert.equal(result.ok, true);
  assert.equal(result.data.sys_id, ID);
  assert.equal(result.data.status, 'verified');
  assert.equal(result.data.definition, undefined);
  assert.match(result.meta.omitted.join(), /^definition \(\d+ characters\)$/);
  assert.equal(calls.filter(call => call.method === 'POST').length, 1);
  assert.equal(calls.filter(call => call.method === 'PUT').length, 1);
  assert.equal(calls.filter(call => call.method === 'DELETE').length, 0);
});

for (const [label, mutatePersisted, expectedMismatch] of [
  ['changed alias identity', saved => {
    const alias = saved.steps[0].inputs.find(input => input.name === 'connection_alias');
    alias.value = JSON.stringify({ display: 'x_synthetic.Other', value: OTHER_ALIAS });
  }, `steps.${CID}.inputs.connection_alias.value`],
  ['dropped REST step', saved => { saved.steps = []; }, 'steps.length'],
  ['changed authored input', saved => {
    saved.steps[0].inputs.find(input => input.name === 'resource_path').value = '/changed';
  }, `steps.${CID}.inputs.resource_path.value`],
]) {
  test(`create rejects ${label} with the allocated ID and no replay`, async () => {
    const { calls, result, exitCode } = await createAction({ mutatePersisted });
    assert.equal(exitCode, 1);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'action_create_partial');
    const hint = JSON.parse(result.hint);
    assert.equal(hint.sys_id, ID);
    assert.ok(hint.mismatches.includes(expectedMismatch), JSON.stringify(hint.mismatches));
    assert.equal(calls.filter(call => call.method === 'POST').length, 1);
    assert.equal(calls.filter(call => call.method === 'PUT').length, 1);
    assert.equal(calls.filter(call => call.method === 'DELETE').length, 0);
  });
}
