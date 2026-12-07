// flows show renders a called subflow by its steps alone, so it reads no trigger, inputs, outputs or variables for it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SDKClient } from '../src/sdk.js';
import { inspectFlow } from '../src/flow-inspection.js';

const PARENT = 'a'.repeat(32);
const CHILD = 'b'.repeat(32);
const FLOWS = { [PARENT]: 'Parent flow', [CHILD]: 'Child subflow' };
const PAYLOADS = {
  [PARENT]: { subFlowInstances: [{ id: 'i1', order: '1', name: 'Child subflow', subFlow: { parentFlow: CHILD, name: 'Child subflow' } }] },
  [CHILD]: { actionInstances: [{ id: 'a1', order: '1', name: 'Log', actionType: { name: 'Log' } }] },
};

function fakeSdk() {
  const sdk = Object.create(SDKClient.prototype);
  sdk.baseURL = 'https://example.invalid';
  sdk.reads = [];
  sdk.list = async (table, params) => {
    const query = params.get('sysparm_query') || '';
    sdk.reads.push(`${table} ${query}`);
    if (table !== 'sys_hub_flow') return [];
    const id = Object.keys(FLOWS).find(key => query === `sys_id=${key}` || query === `name=${FLOWS[key]}`);
    return id ? [{ sys_id: id, name: FLOWS[id], active: 'true', version: '2', type: id === CHILD ? 'subflow' : 'flow' }] : [];
  };
  sdk.request = async url => {
    const id = new URL(url).pathname.split('/').pop();
    sdk.reads.push(`processflow ${id}`);
    return { result: { data: PAYLOADS[id] } };
  };
  return sdk;
}

const show = (sdk, inspect) => inspectFlow({
  adapter: { inspectFlow: inspect, inspectCustomAction: sdk.inspectCustomAction.bind(sdk) }, identifier: 'Parent flow', depth: 2,
});

test('flows show reads only the steps of a called subflow and renders the same view', async () => {
  const sdk = fakeSdk();
  const shown = await show(sdk, sdk.inspectFlow.bind(sdk));
  const of = id => sdk.reads.filter(read => read.endsWith(`=${id}`) || read.includes(`=${id}^`) || read.endsWith(` ${id}`)).map(read => read.split(' ')[0]);
  assert.deepEqual(of(CHILD), ['sys_hub_flow', 'processflow', 'sys_hub_flow_logic', 'sys_hub_flow_logic_instance_v2', 'sys_hub_sub_flow_instance']);
  assert.deepEqual(of(PARENT), ['processflow', 'sys_hub_trigger_instance', 'sys_hub_action_instance', 'sys_hub_flow_logic', 'sys_hub_flow_logic_instance_v2',
    'sys_hub_flow_input', 'sys_hub_flow_output', 'sys_hub_flow_variable']);
  assert.match(shown._formatted, /Child subflow/);
  assert.match(shown._formatted, /Log/);

  // Reading the subflow in full, as main did, gives the same view and data.
  const full = fakeSdk();
  const before = await show(full, id => full.inspectFlow(id));
  assert.equal(full.reads.length - sdk.reads.length, 4);
  assert.equal(shown._formatted, before._formatted);
  assert.deepEqual(shown, before);
});
