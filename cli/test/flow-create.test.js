import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFlowPatch, persistFlowPatch } from './helpers/flow-patch-fixture.js';

const TRIGGER_DEFINITION = 'a45d9180c32222002841b63b12d3aea7';
const FLOW_ID = '4748b85793ff87d087b0f14fdd03d6bd';
const TRIGGER_ID = 'fa58fc5793ff87d087b0f14fdd03d699';
const ACTION_ID = '0e0ae8c2531003003bf1d9109ec587c8';

const manifest = {
  name: 'JSN-STUDY-test',
  description: 'Study flow',
  scope: '1169a246933f8f9087b0f14fdd03d627',
  trigger: {
    type: 'record_create_or_update',
    table: 'ticket',
    condition: 'short_descriptionSTARTSWITHjacetest',
  },
  actions: [{ type: 'Log', inputs: { log_level: 'info', log_message: 'hello "flow"\nnext' } }],
};

// Declared inputs exactly as sys_hub_trigger_input reports them for
// "Created or Updated": element + raw internal_type + defaults.
const DECLARED_INPUTS = [
  { sys_id: 'cf1e1980c32222002841b63b12d3aea0', element: 'table', label: 'Table', internal_type: 'table_name', mandatory: 'true', order: '1', max_length: '80', default_value: '', attributes: 'filter_table_source=RECORD_WATCHER_RESTRICTED', choice: '' },
  { sys_id: '1c4203b6072200103bf10705afd300b8', element: 'run_on_extended', label: 'Run On Extended Tables', internal_type: 'choice', mandatory: 'false', order: '100', max_length: '40', default_value: 'false', attributes: 'advanced=true', choice: '3' },
  { sys_id: '231e76460f103300b599bca2ff767e11', element: 'run_flow_in', label: 'Run flow In', internal_type: 'choice', mandatory: 'false', order: '100', max_length: '40', default_value: 'any', attributes: 'advanced=true', choice: '3' },
  { sys_id: '707dd180c32222002841b63b12d3aecb', element: 'condition', label: 'Condition', internal_type: 'conditions', mandatory: 'false', order: '100', max_length: '4000', default_value: '', attributes: 'modelDependent=trigger_inputs', choice: '' },
];

// Declared outputs exactly as sys_hub_trigger_output reports them for the
// record trigger: element + human internal_type + the flow graph type they map to.
const DECLARED_OUTPUTS = [
  { sys_id: '5f1e1980c32222002841b63b12d3ae11', element: 'table_name', label: 'Table Name', internal_type: 'Table Name', order: '100', max_length: '255', reference: '' },
  { sys_id: '5f1e1980c32222002841b63b12d3ae12', element: 'current', label: 'Record', internal_type: 'Document ID', order: '100', max_length: '255', reference: '' },
];

const actionSchema = [
  { id: 'i1', name: 'log_level', type: 'choice', defaultValue: 'info', choices: ['info', 'warn', 'error'], mandatory: false },
  { id: 'i2', name: 'log_message', type: 'string', mandatory: true },
];

function displayListMap() {
  return {
    sys_hub_trigger_definition: [{
      sys_id: { value: TRIGGER_DEFINITION, display_value: TRIGGER_DEFINITION },
      name: { value: 'Created or Updated', display_value: 'Created or Updated' },
      type: { value: 'record_create_or_update', display_value: 'record_create_or_update' },
      category: { value: '8886dd64c3d322002841b63b12d3aed4', display_value: 'Record' },
    }],
    sys_hub_trigger_input: DECLARED_INPUTS.map(row => {
      const out = {};
      for (const [key, value] of Object.entries(row)) out[key] = { value, display_value: key === 'internal_type' ? value : value };
      return out;
    }),
    sys_db_object: [{ name: { value: 'ticket', display_value: 'ticket' }, label: { value: 'Ticket', display_value: 'Ticket' }, super_class: { value: '1521b6f78c5103100a22deb6dd2b4e61', display_value: 'Task' } }],
    sys_dictionary: [{ element: { value: 'number', display_value: 'number' } }],
    sys_hub_trigger_output: DECLARED_OUTPUTS.map(row => {
      const out = {};
      for (const [key, value] of Object.entries(row)) out[key] = { value, display_value: value };
      return out;
    }),
    sys_hub_action_type_definition: [{ sys_id: { value: ACTION_ID }, name: { value: 'Log', display_value: 'Log' }, active: { value: 'true' } }],
  };
}

function makeSdk(overrides = {}) {
  const calls = [];
  const tables = displayListMap();
  const state = { flowReads: 0, versionReads: 0 };
  const sdk = {
    calls,
    state,
    async list(table, params) {
      calls.push({ kind: 'list', table, params: String(params) });
      if (table === 'sys_hub_flow') return [];
      if (table === 'sys_hub_flow_version') return state.versionReads++ === 0 ? [] : [{ sys_id: 'version-1', flow: FLOW_ID, type: 'Autosave', payload: JSON.stringify({ flowId: FLOW_ID }) }];
      if (table === 'sys_update_xml') return [{ sys_id: 'xml-1', name: `sys_hub_flow_${FLOW_ID}`, payload: `<record_update><sys_hub_flow action="INSERT_OR_UPDATE"><sys_id>${FLOW_ID}</sys_id><version_record>version-1</version_record></sys_hub_flow></record_update>` }];
      return tables[table] || [];
    },
    async request(endpoint, options = {}) {
      calls.push({ kind: 'request', endpoint, options });
      if (options.method === 'POST' && endpoint.includes('/processflow/flow?')) return { result: { data: { id: FLOW_ID } } };
      if (options.method === 'GET' && endpoint.includes(`/processflow/flow/${FLOW_ID}?`)) {
        state.flowReads += 1;
        return { result: { data: overrides.readback || createdDefinition() } };
      }
      if (options.method === 'GET' && endpoint.includes('/action/action_types/')) return { result: { inputs: overrides.actionSchema || actionSchema } };
      if (endpoint === 'https://example.service-now.com/api/now/graphql') {
        if (overrides.graphql) return overrides.graphql;
        return { data: { global: { snFlowDesigner: { flow: {
          triggerInstances: { inserts: [{ sysId: TRIGGER_ID }], updates: [] },
          actions: { inserts: [{ sysId: 'action-123', uiUniqueIdentifier: 'generated-1' }] },
        } } } } };
      }
      if (options.method === 'POST' && endpoint.includes('/versioning/create_version?')) return { result: { sys_id: 'version-1', type: 'Autosave' } };
      throw new Error(`unexpected request ${endpoint}`);
    },
  };
  return sdk;
}

function wrapped(value) {
  return { schemaless: false, schemalessValue: '', value };
}

function createdDefinition() {
  return {
    flowId: FLOW_ID,
    triggerInstances: [{
      id: TRIGGER_ID,
      type: 'record_create_or_update',
      triggerType: 'Record',
      triggerDefinitionId: TRIGGER_DEFINITION,
      // Shape the instance actually stores: `term` is the whole encoded
      // condition and `value` is the extracted term.
      metadata: JSON.stringify({ query_parse: { predicates: [{ type: 'comparison', field: 'short_description', operator: 'STARTSWITH', term: 'short_descriptionSTARTSWITHjacetest', value: 'jacetest' }] } }),
      inputs: [
        { name: 'table', value: wrapped('ticket') },
        { name: 'condition', value: wrapped('short_descriptionSTARTSWITHjacetest') },
        { name: 'run_on_extended', value: wrapped('false') },
        { name: 'run_flow_in', value: wrapped('any') },
      ],
    }],
    actionInstances: [{
      id: 'action-123', uiUniqueIdentifier: 'generated-1', actionTypeSysId: ACTION_ID, order: '1',
      inputs: [
        { id: 'i1', name: 'log_level', children: [], displayField: '', scriptActive: false, parameter: { id: 'i1', name: 'log_level', type: 'choice', mandatory: false, defaultValue: 'info', choices: ['info', 'warn', 'error'], attributes: '' }, value: wrapped('info'), displayValue: wrapped('info') },
        { id: 'i2', name: 'log_message', children: [], displayField: '', scriptActive: false, parameter: { id: 'i2', name: 'log_message', type: 'string', mandatory: true, attributes: '' }, value: wrapped(manifest.actions[0].inputs.log_message), displayValue: wrapped(manifest.actions[0].inputs.log_message) },
      ],
    }],
  };
}

const options = {
  readUpdateSet: async () => ({ name: 'Default', sys_id: 'update-set-1' }),
  idFactory: (() => { let n = 0; return () => `generated-${++n}`; })(),
};

describe('flow creation manifest', () => {
  it('accepts the record trigger and schema-driven action shape', async () => {
    const { validateFlowManifest } = await import('../src/flow-create.js');
    assert.deepEqual(validateFlowManifest(manifest), manifest);
  });

  it('rejects unsupported flow features, triggers, and malformed actions', async () => {
    const { validateFlowManifest } = await import('../src/flow-create.js');
    assert.throws(() => validateFlowManifest({ ...manifest, scope: undefined }), /requires scope/i);
    assert.throws(() => validateFlowManifest({ ...manifest, trigger: { ...manifest.trigger, type: 'scheduled' } }), /unsupported trigger\.type/i);
    assert.throws(() => validateFlowManifest({ ...manifest, trigger: { ...manifest.trigger, type: 'analytics' } }), /unsupported trigger\.type/i);
    assert.throws(() => validateFlowManifest({ ...manifest, trigger: { ...manifest.trigger, condition: 'short_descriptionSTARTSWITHJSN^ORactive=true' } }), /condition.*subset|unsupported.*condition/i);
    assert.throws(() => validateFlowManifest({ ...manifest, trigger: { ...manifest.trigger, table: '  ' } }), /table must not be empty/i);
    assert.throws(() => validateFlowManifest({ ...manifest, trigger: { ...manifest.trigger, inputs: [] } }), /inputs must be an object/i);
    assert.throws(() => validateFlowManifest({ ...manifest, trigger: { ...manifest.trigger, unexpected: 1 } }), /trigger field "unexpected" is unsupported/i);
    assert.throws(() => validateFlowManifest({ ...manifest, logic: [{ type: 'unknown', order: 2 }] }), /Unsupported flow logic type/i);
    assert.throws(() => validateFlowManifest({ ...manifest, actions: [{ type: 'Log', inputs: 'bad' }] }), /inputs.*object/i);
  });
});

describe('flow creation preflight', () => {
  it('rejects duplicate Catch pairing without parent, patch or Autosave writes', async () => {
    const { createFlowFromManifest } = await import('../src/flow-create.js');
    const sdk = makeSdk();
    await assert.rejects(createFlowFromManifest(sdk, 'https://example.service-now.com', {
      ...manifest,
      logic: [{ order: 2, type: 'try' }, { order: 3, type: 'catch', connectedToOrder: 2 }, { order: 4, type: 'catch', connectedToOrder: 2 }],
      errorHandling: { actions: [{ type: 'Log', inputs: { log_message: 'error' } }] },
    }, { ...options, idFactory: (() => { let n = 0; return () => `pair-${++n}`; })() }), error => {
      assert.match(error.message, /Ambiguous Catch pair/);
      assert.doesNotMatch(error.message, /orphan|partial/i);
      return true;
    });
    assert.deepEqual(sdk.calls.filter(c => c.kind === 'request' && c.options.method === 'POST'), []);
  });
  it('rejects unsupported error-action inputs without parent, patch or Autosave writes', async () => {
    const { createFlowFromManifest } = await import('../src/flow-create.js');
    const sdk = makeSdk();
    await assert.rejects(createFlowFromManifest(sdk, 'https://example.service-now.com', {
      ...manifest, errorHandling: { actions: [{ type: 'Log', inputs: { not_in_schema: 'bad' } }] },
    }, { ...options, idFactory: (() => { let n = 0; return () => `preflight-${++n}`; })() }), error => {
      assert.match(error.message, /Unsupported input "not_in_schema"/);
      assert.doesNotMatch(error.message, /orphan|partial/i);
      return true;
    });
    assert.deepEqual(sdk.calls.filter(c => c.kind === 'request' && c.options.method === 'POST'), []);
  });
});

describe('flow creation provider-normalized input readback', () => {
  it('accepts scalar saved values and provider choice display labels, then Autosaves', async () => {
    const { createFlowFromManifest } = await import('../src/flow-create.js');
    const readback = createdDefinition();
    for (const input of readback.actionInstances[0].inputs) {
      input.value = input.value.value;
      input.displayValue = input.name === 'log_level' ? 'Info' : input.displayValue.value;
      input.parameter.attributes = { element_mapping_provider: 'provider.Mapper' };
    }
    const sdk = makeSdk({ readback, actionSchema: actionSchema.map(field => ({
      ...field, attributes: 'element_mapping_provider=provider.Mapper', uiDisplayType: null,
    })) });
    const result = await createFlowFromManifest(sdk, 'https://example.service-now.com', manifest, {
      ...options, idFactory: () => 'generated-1',
    });
    assert.equal(result.flow.id, FLOW_ID);
    assert.equal(result.flow.active, false);
    assert.equal(result.version.sys_id, 'version-1');
    assert.equal(sdk.calls.filter(c => c.kind === 'request' && c.endpoint.includes('/versioning/create_version?')).length, 1);
  });
});

describe('flow creation trigger-output data pills', () => {
  function flowPatchQuery(sdk) {
    const post = sdk.calls.find(call => call.kind === 'request' && call.options?.method === 'POST' && call.endpoint.endsWith('/graphql'));
    assert.ok(post, 'expected a flowPatch mutation');
    return JSON.parse(post.options.body).query;
  }

  it('registers a trigger output that an action input references', async () => {
    const { createFlowFromManifest } = await import('../src/flow-create.js');
    const pill = '{{Created or Updated_1.table_name}}';
    const readback = createdDefinition();
    readback.actionInstances[0].inputs[1].value = wrapped(pill);
    readback.actionInstances[0].inputs[1].displayValue = wrapped(pill);
    readback.labelCacheAsJsonString = JSON.stringify([{
      name: 'Created or Updated_1.table_name', label: 'Trigger - Created or Updated➛Table Name',
      type: 'table_name', base_type: 'table_name', usedInstances: {},
    }]);
    const sdk = makeSdk({ readback });
    const result = await createFlowFromManifest(sdk, 'https://example.service-now.com', {
      ...manifest,
      actions: [{ type: 'Log', inputs: { log_level: 'info', log_message: pill } }],
    }, { ...options, idFactory: () => 'generated-1' });
    assert.equal(result.flow.id, FLOW_ID);

    const outputsRead = sdk.calls.find(call => call.kind === 'list' && call.table === 'sys_hub_trigger_output');
    assert.ok(outputsRead, 'the trigger definition outputs must be read before the actions are patched');
    assert.match(outputsRead.params, /var__m_sys_hub_trigger_output_/);

    const query = flowPatchQuery(sdk);
    assert.match(query, /labelCache: \{insert: \[\{name: "Created or Updated_1\.table_name", usedInstances: \[/);
    assert.match(query, /label: "Trigger - Created or Updated➛Table Name"/);
    assert.match(query, /type: "table_name"/);
  });

  it('refuses a trigger pill the definition does not declare, with no content write', async () => {
    const { createFlowFromManifest } = await import('../src/flow-create.js');
    const sdk = makeSdk();
    await assert.rejects(createFlowFromManifest(sdk, 'https://example.service-now.com', {
      ...manifest,
      actions: [{ type: 'Log', inputs: { log_level: 'info', log_message: '{{Created or Updated_1.not_an_output}}' } }],
    }, { ...options, idFactory: () => 'generated-1' }), /no label_cache entry for data pill \{\{Created or Updated_1\.not_an_output\}\}/);
    assert.deepEqual(sdk.calls.filter(call => call.kind === 'request' && call.options.method === 'POST'), [], 'an unresolvable trigger pill must not create the flow');
  });
});

describe('flow creation request shapes', () => {
  it('registers flows create with inline and file manifest inputs', async () => {
    const { flowsCmd } = await import('../src/commands/flows.js');
    const commands = [];
    const root = flowsCmd((handler) => handler);
    root.builder({ command(definition) { commands.push(definition); return this; }, epilogue() { return this; } });
    const create = commands.find(command => command.command === 'create');
    assert.ok(create);
    const options2 = [];
    create.builder({ option(name) { options2.push(name); return this; }, epilogue() { return this; } });
    assert.deepEqual(options2, ['data', 'data-file', 'scope']);
  });

  it('inserts the trigger and escapes GraphQL strings for actions', async () => {
    const { buildFlowPatchMutation } = await import('../src/flow-create.js');
    const mutation = buildFlowPatchMutation({
      flowId: 'flow-123',
      trigger: {
        flowSysId: 'flow-123', name: 'Created or Updated', type: 'record_create_or_update',
        triggerType: 'Record', triggerDefinitionId: TRIGGER_DEFINITION, metadata: '{}',
        inputs: [{ name: 'table', displayField: 'number', displayValue: wrapped('Ticket'), value: wrapped('ticket') }],
      },
      actions: [{ actionTypeSysId: 'action-type-123', flowSysId: 'flow-123', generationSource: '', type: 'action', order: '1', parent: '', parentUiId: '', uiUniqueIdentifier: 'action-ui-123', metadata: '{}', inputs: [{ name: 'log_message', type: 'string', parameter: { name: 'log_message', type: 'string' }, value: wrapped('hello "flow"\nnext'), displayValue: wrapped('hello "flow"\nnext') }] }],
    });
    assert.match(mutation, /mutation/);
    assert.match(mutation, /flowId: "flow-123"/);
    // The trigger is INSERTED, never patched onto a trigger that does not exist.
    assert.match(mutation, /triggerInstances: \{insert:/);
    assert.doesNotMatch(mutation, /triggerInstances: \{update:/);
    assert.match(mutation, /actions: \{insert:/);
    assert.match(mutation, /triggerDefinitionId: "a45d9180c32222002841b63b12d3aea7"/);
    assert.match(mutation, /actionTypeSysId: "action-type-123"/);
    assert.match(mutation, /order: "1"/);
    assert.match(mutation, /hello \\"flow\\"\\nnext/);
    assert.doesNotMatch(mutation, /jace-test-flow|c215135293bf03d087b0f14fdd03d652/);
  });

  it('creates, inserts the trigger, patches actions, versions, and verifies without activation', async () => {
    const { createFlowFromManifest } = await import('../src/flow-create.js');
    const sdk = makeSdk();
    const result = await createFlowFromManifest(sdk, 'https://example.service-now.com', manifest, options);

    assert.equal(result.flow.id, FLOW_ID);
    assert.equal(result.flow.active, false);
    assert.equal(result.flow.status, 'draft');
    assert.equal(result.trigger.id, TRIGGER_ID);
    assert.equal(result.trigger.triggerDefinitionId, TRIGGER_DEFINITION);
    assert.equal(result.trigger.type, 'record_create_or_update');
    assert.deepEqual(result.actions, [{ sysId: 'action-123', uiUniqueIdentifier: 'generated-1' }]);
    assert.deepEqual(result.definition_readback, { available: true, status: 'read_back', flow_id: FLOW_ID });
    assert.equal(result.version.type, 'Autosave');
    assert.deepEqual(result.update_set_mutations.map(snapshot => snapshot.label), ['parent_create', 'trigger_and_actions_patch', 'autosave_version']);
    // Update-set capture covers the parent POST, the trigger/action patch and the Autosave.
    assert.equal(result.update_set_capture.available, true);
    assert.equal(result.update_set_capture.status, 'captured');
    assert.ok(result.update_set_mutations.every(snapshot => snapshot.capture_after?.status === 'captured'));
    // Every read and write carries the flow's transaction scope.
    assert.ok(sdk.calls.some(call => call.kind === 'request' && call.options.method === 'GET' && call.endpoint.includes(`/processflow/flow/${FLOW_ID}?sysparm_transaction_scope=${manifest.scope}`)));
    assert.ok(sdk.calls.some(call => call.kind === 'request' && call.endpoint.includes(`/versioning/create_version?sysparm_transaction_scope=${manifest.scope}`)));

    // The parent POST body is unchanged and carries no trigger.
    const parentCall = sdk.calls.find(call => call.kind === 'request' && call.endpoint.includes('/processflow/flow?'));
    assert.deepEqual(JSON.parse(parentCall.options.body), {
      name: 'JSN-STUDY-test', description: 'Study flow', type: 'flow', status: 'draft', active: false,
      scope: manifest.scope, runAs: 'user', flowPriority: 'MEDIUM', access: 'public', protection: '',
      runWithRoles: { value: '', displayValue: '' }, deleted: false, security: { can_read: true, can_write: true },
    });

    // The declared inputs come from the instance, not from a hardcoded list.
    const inputCall = sdk.calls.find(call => call.kind === 'list' && call.table === 'sys_hub_trigger_input');
    assert.ok(inputCall, 'declared trigger inputs must be read from the instance');
    assert.equal(decodeURIComponent(inputCall.params).includes(`sysparm_query=name=var__m_sys_hub_trigger_input_${TRIGGER_DEFINITION}`), true);
    const patch = JSON.parse(sdk.calls.find(call => call.kind === 'request' && call.endpoint.endsWith('/graphql') && !JSON.parse(call.options.body).query?.includes('safeEdit(')).options.body).query;
    assert.match(patch, /triggerInstances: \{insert:/);
    assert.match(patch, /name: "table"/);
    assert.match(patch, /value: "ticket"/);
    assert.match(patch, /displayField: "number"/);
    assert.match(patch, /displayValue: \{schemaless: false, schemalessValue: "", value: "Ticket"\}/);
    assert.match(patch, /name: "condition"/);
    assert.match(patch, /value: "short_descriptionSTARTSWITHjacetest"/);
    // Instance defaults are written too, exactly as Flow Designer stores them.
    assert.match(patch, /name: "run_on_extended"/);
    assert.match(patch, /name: "run_flow_in"/);
    assert.match(patch, /value: "any"/);
    assert.match(patch, /parameter: \{id: "cf1e1980c32222002841b63b12d3aea0"/);
    assert.match(patch, /log_message/);
    assert.doesNotMatch(patch, /default: /);
    assert.match(patch, /triggerType: "Record"/);
    assert.equal(sdk.calls.filter(call => call.kind === 'request' && call.options.method === 'POST').length, 3);
  });

  it('refuses to report creation success when the trigger or saved actions are missing', async () => {
    const { createFlowFromManifest } = await import('../src/flow-create.js');
    const missingTrigger = createdDefinition();
    missingTrigger.triggerInstances = [];
    await assert.rejects(createFlowFromManifest(makeSdk({ readback: missingTrigger }), 'https://example.service-now.com', manifest, options), /0 trigger instances; expected one/i);

    const wrongDefinition = createdDefinition();
    wrongDefinition.triggerInstances[0].triggerDefinitionId = 'f'.repeat(32);
    await assert.rejects(createFlowFromManifest(makeSdk({ readback: wrongDefinition }), 'https://example.service-now.com', manifest, options), /trigger definition did not match/i);

    const wrongValue = createdDefinition();
    wrongValue.triggerInstances[0].inputs[0].value = wrapped('incident');
    await assert.rejects(createFlowFromManifest(makeSdk({ readback: wrongValue }), 'https://example.service-now.com', manifest, options), /trigger table did not match the requested value/i);

    const wrongMetadata = createdDefinition();
    wrongMetadata.triggerInstances[0].metadata = JSON.stringify({ query_parse: { predicates: [{ type: 'comparison', field: 'short_description', operator: 'STARTSWITH', value: 'somethingelse' }] } });
    await assert.rejects(createFlowFromManifest(makeSdk({ readback: wrongMetadata }), 'https://example.service-now.com', manifest, options), /predicate metadata did not match/i);

    const missingAction = createdDefinition();
    missingAction.actionInstances = [];
    await assert.rejects(createFlowFromManifest(makeSdk({ readback: missingAction }), 'https://example.service-now.com', manifest, options), /Actions; expected 1/i);
  });

  it('names the orphan draft flow and does not retry after a partial trigger/action patch', async () => {
    const { createFlowFromManifest } = await import('../src/flow-create.js');
    let patchAttempts = 0;
    const sdk = makeSdk({ get graphql() { patchAttempts += 1; throw new Error('GraphQL transport timeout'); } });
    const error = await assert.rejects(createFlowFromManifest(sdk, 'https://example.service-now.com', manifest, options), error => {
      assert.match(error.message, /left orphan draft flow/i);
      assert.ok(error.message.includes(FLOW_ID), 'orphan sys_id must be named');
      assert.match(error.message, /reconciliation/i);
      return true;
    });
    assert.equal(patchAttempts, 1);
    assert.ok(error === undefined);
  });

  it('rejects an unknown trigger type before any write', async () => {
    const { createFlowFromManifest } = await import('../src/flow-create.js');
    const sdk = makeSdk();
    await assert.rejects(createFlowFromManifest(sdk, 'https://example.service-now.com', { ...manifest, trigger: { type: 'rest', table: 'ticket' } }, options), /unsupported trigger\.type/i);
    assert.equal(sdk.calls.filter(call => call.kind === 'request').length, 0);
  });
});

describe('flow update request shapes', () => {
  const flowId = 'flow-update-123';
  const actionId = 'action-update-123';
  const triggerId = 'trigger-update-123';
  const baseDefinition = {
    flowId,
    updated: '2020-01-01 00:00:00',
    triggerInstances: [{ sysId: triggerId, type: 'record_create_or_update', triggerType: 'Record', metadata: '{"query_parse":{"predicates": [], "order_by": ["short_description"], "group_by": [], "has_rlq_conditions": false, "custom": "preserve"}}', inputs: [
      { name: 'table', id: 'table-input', marker: 'table-preserve', displayField: 'number', displayValue: wrapped('Ticket'), value: wrapped('ticket') },
      { name: 'condition', id: 'condition-input', extra: 'preserve', displayField: 'old', displayValue: wrapped('old'), value: wrapped('old') },
      { name: 'trigger_strategy', value: { value: 'after' } },
      { name: 'run_on_extended', value: { value: true } },
      { name: 'run_flow_in', value: { value: 'foreground' } },
    ], extraTriggerField: 'preserve' }],
    actionInstances: [{ id: actionId, uiUniqueIdentifier: 'action-ui-123', actionTypeSysId: 'action-type-123', actionType: { sys_id: 'action-type-123', name: 'Log' }, order: '1', metadata: '{"keep":true}', inputs: [
      { id: 'input-1', name: 'log_level', parameter: { name: 'log_level', type: 'choice', keep: true }, children: ['child-1'], value: wrapped('info'), displayValue: wrapped('info') },
      { id: 'input-2', name: 'log_message', parameter: { name: 'log_message', type: 'string', keep: true }, children: ['child-2'], value: wrapped('old message'), displayValue: wrapped('old message') },
    ] }],
  };

  function updateSdk(afterDefinition, baseDefinitionForRead = baseDefinition, extra = {}) {
    const calls = [];
    let versionReads = 0;
    let editLease = false;
    return {
      calls,
      async list(table) {
        if (table === 'sys_hub_flow') return [{ sys_id: flowId, name: 'Draft update flow', scope: 'scope-1', active: 'false', status: 'draft' }];
        if (table === 'sys_hub_action_type_definition') return [{ sys_id: 'action-type-123', name: 'Log', active: 'true' }];
        if (table === 'sys_hub_flow_version') return versionReads++ === 0 ? [] : [{ sys_id: 'version-update-1', type: 'Autosave', flow: flowId }];
        if (table === 'sys_update_xml') return [{ sys_id: 'xml-update-1', name: `sys_hub_flow_${flowId}`, payload: `<record_update><sys_hub_flow action="INSERT_OR_UPDATE"><sys_id>${flowId}</sys_id><version_record>version-update-1</version_record></sys_hub_flow></record_update>` }];
        if (table === 'sys_db_object') return [{ name: { value: 'ticket' }, label: { value: 'Ticket' }, super_class: { value: '' } }];
        if (table === 'sys_dictionary') return [];
        if (table === 'stage_set_table') return extra.stageSetId ? [{ set: { value: extra.stageSetId } }] : [];
        if (table === 'stage_set') return extra.stageSetId ? [{ sys_id: extra.stageSetId }] : [];
        if (table === 'stage_set_entry') return extra.stageEntries || [];
        return [];
      },
      async request(endpoint, options = {}) {
        calls.push({ endpoint, options });
        if (options.method === 'PUT' && endpoint.includes('/stages?')) {
          const payload = JSON.parse(options.body);
          const data = {};
          for (const key of Object.keys(payload)) data[key] = { id: `db-${key}` };
          return { result: { data } };
        }
        const query = options.body && JSON.parse(options.body).query;
        if (query?.includes('safeEdit(')) {
          const isUpsert = query.includes('upsert:');
          const isDelete = query.includes('delete:');
          if (isUpsert) editLease = true;
          if (isDelete) editLease = false;
          const safeEdit = isUpsert ? { status: { canUserEdit: true, currentEditor: null, clientFlowStale: null } }
            : isDelete ? { deleteResult: { deleteSuccess: true, id: flowId } }
              : { status: { canUserEdit: editLease, currentEditor: null } };
          return { data: { global: { snFlowDesigner: { safeEdit } } } };
        }
        if (options.method === 'GET') {
          if (endpoint.includes('/action/action_types/')) return { result: { inputs: actionSchema } };
          return { result: { data: calls.some(call => call.options?.method === 'POST' && !JSON.parse(call.options.body).query?.includes('safeEdit(')) ? (typeof afterDefinition === 'function' ? afterDefinition(baseDefinitionForRead, readFlowPatch(JSON.parse(calls.find(c => c.options?.body && JSON.parse(c.options.body).query?.includes('flowPatch:')).options.body).query)) : afterDefinition) : baseDefinitionForRead } };
        }
        if (endpoint.includes('/versioning/create_version')) return { result: { sys_id: 'version-update-1' } };
        assert.ok(editLease, 'does not have safe edit record for existing flow');
        const patch = readFlowPatch(query);
        const identities = key => (patch[key]?.insert || []).map(s => ({ sysId: `db-${s.uiUniqueIdentifier}`, uiUniqueIdentifier: s.uiUniqueIdentifier }));
        return { data: { global: { snFlowDesigner: { flow: { triggerInstances: { updates: [triggerId] }, actions: { updates: [actionId], inserts: identities('actions') }, flowLogics: { inserts: identities('flowLogics') } } } } } };
      },
    };
  }

  it('acquires the missing legacy safe-edit lease before patch and releases after Autosave', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const after = structuredClone(baseDefinition);
    after.actionInstances[0].inputs[1].value = wrapped('new message');
    const sdk = updateSdk(after);
    await updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, { actions: [{ order: 1, type: 'Log', inputs: { log_message: 'new message' } }] });
    const posts = sdk.calls.filter(call => call.options.method === 'POST');
    assert.match(JSON.parse(posts[0].options.body).query, /safeEdit.*read:/);
    assert.match(JSON.parse(posts[1].options.body).query, /safeEdit.*upsert:.*lastUpdated:"2020-01-01 00:00:00"/);
    assert.match(JSON.parse(posts[2].options.body).query, /flowPatch:/);
    assert.ok(posts[3].endpoint.includes('/versioning/create_version'));
    assert.match(JSON.parse(posts[4].options.body).query, /safeEdit.*delete:/);
    assert.match(JSON.parse(posts[5].options.body).query, /safeEdit.*read:/);
  });

  it('rejects stale and existing-user sessions before content writes through the public update path', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    for (const status of [{canUserEdit:true,currentEditor:null}, {canUserEdit:false,currentEditor:'Other'}]) {
      const sdk = updateSdk(baseDefinition), request = sdk.request;
      sdk.request = async (url, options) => JSON.parse(options.body || '{}').query?.includes('safeEdit(')
        ? {data:{global:{snFlowDesigner:{safeEdit:{status}}}}} : request(url, options);
      await assert.rejects(updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, {actions:[{order:1,type:'Log',inputs:{log_message:'new'}}]}), /existing edit session/);
      assert.equal(sdk.calls.filter(call=>call.options.method==='POST').length, 0);
    }
    const sdk = updateSdk(baseDefinition), list = sdk.list;
    sdk.list = async (table, params) => table === 'sys_hub_flow' ? [{sys_id:flowId,name:'Draft',scope:'scope-1',active:'false',status:'draft',sys_updated_on:wrapped('2021-01-01 00:00:00')}] : list(table, params);
    await assert.rejects(updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, {actions:[{order:1,type:'Log',inputs:{log_message:'new'}}]}), /definition is stale/);
    assert.equal(sdk.calls.filter(call=>call.options.method==='POST').length, 0);
  });

  it('uses raw sys_scope from a real Table API flow record', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const after = structuredClone(baseDefinition);
    after.actionInstances[0].inputs[1].value = wrapped('new message');
    const sdk = updateSdk(after);
    const list = sdk.list;
    sdk.list = async (table, params) => {
      if (table === 'sys_hub_flow') {
        assert.ok(params.get('sysparm_fields').split(',').includes('sys_scope'));
        return [{ sys_id: flowId, name: 'Draft', sys_scope: { value: 'scope-1', display_value: 'Display label' }, active: 'false', status: 'draft' }];
      }
      return list(table, params);
    };
    const result = await updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, { actions: [{ order: 1, type: 'Log', inputs: { log_message: 'new message' } }] });
    assert.equal(result.version.type, 'Autosave');
    assert.ok(sdk.calls[0].endpoint.endsWith('sysparm_transaction_scope=scope-1'));
  });

  it('previews exact input differences without writes or version allocation', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const sdk = updateSdk(baseDefinition);
    const result = await updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, { actions: [{ order: 1, type: 'Log', inputs: { log_message: 'preview message' } }] }, { preview: true });
    assert.equal(sdk.calls.filter(call => call.options.method !== 'GET').length, 0);
    assert.equal(result.preview, true);
    assert.deepEqual(result.changes, [{ component: 'action', order: 1, type: 'Log', input: 'log_message', before: 'old message', after: 'preview message' }]);
    assert.equal(result.flow.id, flowId);
  });

  it('rejects loss of omitted components before Autosave', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    for (const field of ['triggerInstances', 'flowVariables', 'flowLogicInstances', 'subFlowInstances']) {
      const before = structuredClone(baseDefinition);
      if (field !== 'triggerInstances') before[field] = [{ id: 'keep', uiUniqueIdentifier: 'keep-ui', order: '9', definitionId: 'af4e1945c3e232002841b63b12d3ae3e', opaque: { a: 1 } }];
      const after = structuredClone(before);
      after.actionInstances[0].inputs[1].value = wrapped('new message');
      after[field] = [];
      const sdk = updateSdk(after, before);
      await assert.rejects(updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, { actions: [{ order: 1, type: 'Log', inputs: { log_message: 'new message' } }] }), /omitted|preserv/i);
      assert.equal(sdk.calls.filter(call => call.endpoint.includes('/versioning/create_version')).length, 0);
    }
  });

  it('serializes only requested trigger inputs using the mutation schema, not raw readback fields', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const before = structuredClone(baseDefinition);
    before.triggerInstances[0].inputs[1].label = 'Provider read-only label';
    before.triggerInstances[0].inputs[1].parameter = { name: 'condition', type: 'conditions', attributes: { modelDependent: 'trigger_inputs' } };
    const sdk = updateSdk(before, before);
    await updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, { trigger: { condition: 'active=false' } }, { preview: true });
    // Inspect the same serialized patch via a failed readback after submission.
    await assert.rejects(updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, { trigger: { condition: 'active=false' } }));
    const query = JSON.parse(sdk.calls.find(call => call.endpoint.endsWith('/graphql') && !JSON.parse(call.options.body).query?.includes('safeEdit(')).options.body).query;
    assert.doesNotMatch(query, /Provider read-only label|trigger_strategy|table-input/);
    assert.match(query, /attributes: "modelDependent=trigger_inputs"/);
    assert.match(query, /name: "condition"/);
  });

  it('reports the last completed stage when version creation fails without retrying', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const after = structuredClone(baseDefinition);
    after.actionInstances[0].inputs[1].value = wrapped('new message');
    const sdk = updateSdk(after);
    const request = sdk.request;
    sdk.request = async (url, options) => {
      if (url.includes('/versioning/create_version')) throw new Error('version unavailable');
      return request(url, options);
    };
    await assert.rejects(updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, { actions: [{ order: 1, type: 'Log', inputs: { log_message: 'new message' } }] }), error => error.message.includes(flowId) && error.message.includes('definition_verified') && error.message.includes('version unavailable'));
    assert.equal(sdk.calls.filter(call => call.endpoint.endsWith('/graphql') && !JSON.parse(call.options.body).query?.includes('safeEdit(')).length, 1);
  });

  it('refuses a published flow whose definition does not report write access, before any content write', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const sdk = updateSdk(baseDefinition);
    sdk.list = async () => [{sys_id: flowId, name: 'Published', scope: 'scope-1', active: 'false', status: 'published'}];
    await assert.rejects(updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, { trigger: {condition: 'active=false'} }), /security\.can_write.*Insufficient access level/i);
    // The definition read is allowed; nothing else is.
    assert.equal(sdk.calls.filter(call => call.options.method === 'POST').length, 0);
    assert.ok(sdk.calls.every(call => call.options.method === 'GET'));
  });

  it('rejects ambiguous triggers and duplicate action requests before writing', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const duplicate = structuredClone(baseDefinition);
    duplicate.triggerInstances.push(structuredClone(duplicate.triggerInstances[0]));
    const triggerSdk = updateSdk(duplicate, duplicate);
    await assert.rejects(updateFlowFromManifest(triggerSdk, 'https://example.service-now.com', flowId, { trigger: {condition: 'active=false'} }), /exactly one trigger/);
    assert.equal(triggerSdk.calls.filter(call => call.options.method === 'POST').length, 0);
    const sdk = updateSdk(baseDefinition);
    const action = {order: 1, type: 'Log', inputs: { log_message: 'new' }};
    await assert.rejects(updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, {actions:[action, action]}), /duplicate action/i);
    assert.equal(sdk.calls.filter(call => call.options.method === 'POST').length, 0);
  });

  it('rejects schema, identity, order and value-wrapper drift before Autosave', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const mutations = [
      after => { after.actionInstances[0].inputs[1].value.schemaless = true; },
      after => { after.actionInstances[0].inputs[1].value.opaque = 'lost'; },
      after => { after.actionInstances[0].inputs[1].parameter.type = 'integer'; },
      after => { after.actionInstances[0].order = '2'; },
      after => { after.actionInstances[0].inputs.reverse(); },
    ];
    for (const mutate of mutations) {
      const after = structuredClone(baseDefinition);
      after.actionInstances[0].inputs[1].value = wrapped('new message');
      mutate(after);
      const sdk = updateSdk(after);
      await assert.rejects(updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, { actions:[{order:1,type:'Log',inputs:{log_message:'new message'}}] }), /preservation/);
      assert.equal(sdk.calls.filter(call => call.endpoint.includes('/versioning/create_version')).length, 0);
    }
  });

  it('rejects trigger input reordering and requested-input schema drift before Autosave', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    for (const mutate of [after => after.triggerInstances[0].inputs.reverse(), after => {after.triggerInstances[0].inputs[0].marker = 'changed';}]) {
      const after = structuredClone(baseDefinition);
      after.triggerInstances[0].inputs[0].value = wrapped('task');
      after.triggerInstances[0].inputs[0].displayValue = wrapped('Task');
      mutate(after);
      const sdk = updateSdk(after);
      await assert.rejects(updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, { trigger: {table:'task'} }, {readTableDescriptor:async()=>({label:'Task',displayField:'number'})}), /preservation/);
      assert.equal(sdk.calls.filter(call => call.endpoint.includes('/versioning/create_version')).length, 0);
    }
  });

  it('serializes provider object metadata as a GraphQL string for table-only edits', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const before = structuredClone(baseDefinition);
    before.triggerInstances[0].metadata = JSON.parse(before.triggerInstances[0].metadata);
    before.triggerInstances[0].inputs[0].parameter = { name: 'table', type: 'table_name' };
    const after = structuredClone(before);
    after.triggerInstances[0].inputs[0].parameter.type_label = '';
    after.triggerInstances[0].inputs[0].value = wrapped('task');
    after.triggerInstances[0].inputs[0].displayValue = wrapped('Task');
    const sdk = updateSdk(after, before);
    await updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, {trigger:{table:'task'}}, {readTableDescriptor:async()=>({label:'Task',displayField:'number'})});
    const query = JSON.parse(sdk.calls.find(call => call.endpoint.endsWith('/graphql') && !JSON.parse(call.options.body).query?.includes('safeEdit(')).options.body).query;
    assert.ok(query.includes(`metadata: ${JSON.stringify(JSON.stringify(before.triggerInstances[0].metadata))}`));
  });

  it('reconciles the warmed session with the persisted set before the first content write', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const after = structuredClone(baseDefinition);
    after.actionInstances[0].inputs[1].value = wrapped('new message');
    const sdk = updateSdk(after);
    const seen = [];
    const result = await updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, {
      actions: [{ order: 1, type: 'Log', inputs: { log_message: 'new message' } }],
    }, {
      readUpdateSet: async () => ({ name: 'Feature', sys_id: 'update-set-1' }),
      ensureCapture: async intended => {
        seen.push({ intended, writesSoFar: sdk.calls.filter(call => call.options.method && call.options.method !== 'GET').length });
        return { intended, effective: { sys_id: 'update-set-1', name: 'Feature' }, aligned: true, action: 'selected' };
      },
    });
    assert.deepEqual(seen, [{ intended: { name: 'Feature', sys_id: 'update-set-1' }, writesSoFar: 0 }]);
    assert.equal(result.capture_context.aligned, true);
    assert.equal(result.capture_context.action, 'selected');
    const posts = sdk.calls.filter(call => call.options.method && call.options.method !== 'GET');
    assert.ok(posts.length > 0, 'the content write still runs once the capture context is aligned');
  });

  it('refuses the content write when the capture context cannot be aligned', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const after = structuredClone(baseDefinition);
    after.actionInstances[0].inputs[1].value = wrapped('new message');
    const sdk = updateSdk(after);
    await assert.rejects(updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, {
      actions: [{ order: 1, type: 'Log', inputs: { log_message: 'new message' } }],
    }, {
      readUpdateSet: async () => ({ name: 'Feature', sys_id: 'update-set-1' }),
      ensureCapture: async () => { throw new Error('selection was not applied'); },
    }), error => error.message.includes('before any content write') && error.message.includes('selection was not applied'));
    assert.equal(sdk.calls.filter(call => call.options.method && call.options.method !== 'GET').length, 0);
  });

  it('does not touch the session capture context for a preview', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const sdk = updateSdk(baseDefinition);
    let called = false;
    const result = await updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, {
      actions: [{ order: 1, type: 'Log', inputs: { log_message: 'preview message' } }],
    }, {
      preview: true,
      ensureCapture: async () => { called = true; },
    });
    assert.equal(result.preview, true);
    assert.equal(called, false);
  });

  it('reports other matching sets without treating historical captures as proof of routing', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const after = structuredClone(baseDefinition);
    after.actionInstances[0].inputs[1].value = wrapped('new message');
    const sdk = updateSdk(after);
    const list = sdk.list;
    sdk.list = async (table, params) => {
      if (table !== 'sys_update_xml') return list(table, params);
      const query = params.get('sysparm_query');
      if (query.startsWith('update_set=update-set-1')) return [];
      if (query === `nameLIKE${flowId}`) {
        return [{
          sys_id: 'xml-old',
          name: { value: `sys_hub_flow_${flowId}`, display_value: `sys_hub_flow_${flowId}` },
          action: 'INSERT_OR_UPDATE',
          update_set: { value: 'previous-set', display_value: 'Previous Feature' },
          sys_created_on: { value: '2026-10-29 10:00:00', display_value: '2026-10-29 10:00:00' },
        }];
      }
      return [];
    };
    const result = await updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, {
      actions: [{ order: 1, type: 'Log', inputs: { log_message: 'new message' } }],
    }, { readUpdateSet: async () => ({ name: 'Feature', sys_id: 'update-set-1' }), capturePolls: 1, capturePollDelayMs: 0 });
    assert.equal(result.update_set_capture.status, 'missing');
    assert.deepEqual(result.update_set_capture.elsewhere.update_sets.map(set => set.sys_id), ['previous-set']);
    assert.match(result.update_set_capture.diagnosis, /historical captures/);
    assert.match(result.update_set_capture.diagnosis, /do not prove this save was routed elsewhere/);
    assert.match(result.update_set_capture.diagnosis, /asynchronous; re-check the intended set/);
    assert.match(result.update_set_capture.diagnosis, /Previous Feature/);
  });

  it('rejects stale XML in the intended set and reports misrouted capture when the new version lands elsewhere', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const after = structuredClone(baseDefinition);
    after.actionInstances[0].inputs[1].value = wrapped('new message');
    const sdk = updateSdk(after);
    const list = sdk.list;
    const xmlRow = (sysId, setId, setName, versionId) => ({
      sys_id: sysId,
      name: { value: `sys_hub_flow_${flowId}`, display_value: `sys_hub_flow_${flowId}` },
      action: 'INSERT_OR_UPDATE',
      update_set: { value: setId, display_value: setName },
      payload: `<record_update><sys_hub_flow action="INSERT_OR_UPDATE"><sys_id>${flowId}</sys_id><version_record>${versionId}</version_record></sys_hub_flow></record_update>`,
    });
    sdk.list = async (table, params) => {
      if (table !== 'sys_update_xml') return list(table, params);
      const query = params.get('sysparm_query');
      if (query.startsWith('update_set=update-set-1')) {
        return [xmlRow('xml-stale', 'update-set-1', 'Feature', 'version-old')];
      }
      if (query === `nameLIKE${flowId}`) {
        return [
          xmlRow('xml-stale', 'update-set-1', 'Feature', 'version-old'),
          xmlRow('xml-other', 'previous-set', 'Previous Feature', 'version-update-1'),
        ];
      }
      return [];
    };
    const result = await updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, {
      actions: [{ order: 1, type: 'Log', inputs: { log_message: 'new message' } }],
    }, { readUpdateSet: async () => ({ name: 'Feature', sys_id: 'update-set-1' }), capturePolls: 4, capturePollDelayMs: 0 });
    assert.equal(result.flow.id, flowId);
    assert.equal(result.version.sys_id, 'version-update-1');
    assert.equal(result.update_set_capture.status, 'misrouted');
    assert.equal(result.update_set_capture.verified_version, false);
    assert.equal(result.update_set_capture.attempts, 1, 'stops polling once the saved version is proven elsewhere');
    assert.equal(result.update_set_capture.count, 0);
    assert.equal(result.update_set_capture.stale_records.length, 1);
    assert.equal(result.update_set_capture.stale_records[0].observed_version_record, 'version-old');
    assert.equal(result.update_set_capture.elsewhere.update_sets[0].sys_id, 'previous-set');
    assert.equal(result.update_set_capture.elsewhere.update_sets[0].matches_saved_version, true);
    assert.match(result.update_set_capture.diagnosis, /Previous Feature \(previous-set\)/);
    assert.match(result.update_set_capture.diagnosis, /version-old/);
    assert.match(result.update_set_capture.diagnosis, /No save was replayed/);
  });

  it('reports stale capture rather than captured when the intended set never advances past an older version', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const after = structuredClone(baseDefinition);
    after.actionInstances[0].inputs[1].value = wrapped('new message');
    const sdk = updateSdk(after);
    const list = sdk.list;
    sdk.list = async (table, params) => {
      if (table !== 'sys_update_xml') return list(table, params);
      const query = params.get('sysparm_query');
      if (query.startsWith('update_set=update-set-1')) {
        return [{
          sys_id: 'xml-stale',
          name: `sys_hub_flow_${flowId}`,
          payload: `<record_update><sys_hub_flow action="INSERT_OR_UPDATE"><sys_id>${flowId}</sys_id><version_record>version-old</version_record></sys_hub_flow></record_update>`,
        }];
      }
      return [];
    };
    const result = await updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, {
      actions: [{ order: 1, type: 'Log', inputs: { log_message: 'new message' } }],
    }, { readUpdateSet: async () => ({ name: 'Feature', sys_id: 'update-set-1' }), capturePolls: 2, capturePollDelayMs: 0 });
    assert.equal(result.update_set_capture.status, 'stale');
    assert.equal(result.update_set_capture.verified_version, false);
    assert.equal(result.update_set_capture.attempts, 2);
    assert.equal(result.update_set_capture.stale_records[0].observed_version_record, 'version-old');
    assert.match(result.update_set_capture.diagnosis, /stale update XML/);
    assert.match(result.update_set_capture.diagnosis, /version-old/);
  });

  it('polls until deferred capture lands the exact saved version in the intended set', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const after = structuredClone(baseDefinition);
    after.actionInstances[0].inputs[1].value = wrapped('new message');
    const sdk = updateSdk(after);
    const list = sdk.list;
    let finalChecks = 0;
    sdk.list = async (table, params) => {
      if (table !== 'sys_update_xml') return list(table, params);
      const query = params.get('sysparm_query');
      if (query === `update_set=update-set-1^name=sys_hub_flow_${flowId}`) {
        finalChecks += 1;
        if (finalChecks === 1) return [];
        if (finalChecks === 2) {
          return [{
            sys_id: 'xml-stale',
            name: `sys_hub_flow_${flowId}`,
            payload: `<record_update><sys_hub_flow action="INSERT_OR_UPDATE"><sys_id>${flowId}</sys_id><version_record>version-old</version_record></sys_hub_flow></record_update>`,
          }];
        }
        return [{
          sys_id: 'xml-fresh',
          name: `sys_hub_flow_${flowId}`,
          payload: `<record_update><sys_hub_flow action="INSERT_OR_UPDATE"><sys_id>${flowId}</sys_id><version_record>version-update-1</version_record></sys_hub_flow></record_update>`,
        }];
      }
      return [];
    };
    const result = await updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, {
      actions: [{ order: 1, type: 'Log', inputs: { log_message: 'new message' } }],
    }, { readUpdateSet: async () => ({ name: 'Feature', sys_id: 'update-set-1' }), capturePolls: 5, capturePollDelayMs: 0 });
    assert.equal(result.update_set_capture.status, 'captured');
    assert.equal(result.update_set_capture.verified_version, true);
    assert.equal(result.update_set_capture.expected_version_id, 'version-update-1');
    assert.equal(result.update_set_capture.attempts, 3);
    assert.equal(result.update_set_capture.records[0].sys_id, 'xml-fresh');
  });

  it('parses single-predicate conditions without greedily matching operator text inside the value', async () => {
    const { parseSimpleCondition, updateFlowFromManifest } = await import('../src/flow-create.js');
    const crossInvocation = 'short_descriptionSTARTSWITHjsn295pubcanneverseetag_CROSS_INVOCATION_295_1794845080410';
    assert.deepEqual(parseSimpleCondition(crossInvocation), {
      field: 'short_description',
      operator: 'STARTSWITH',
      term: 'jsn295pubcanneverseetag_CROSS_INVOCATION_295_1794845080410',
    });
    assert.deepEqual(parseSimpleCondition('short_descriptionSTARTSWITHfoo=barLIKEbaz'), {
      field: 'short_description',
      operator: 'STARTSWITH',
      term: 'foo=barLIKEbaz',
    });
    assert.deepEqual(parseSimpleCondition('short_descriptionNOT LIKEtest_IN_val'), {
      field: 'short_description',
      operator: 'NOT LIKE',
      term: 'test_IN_val',
    });
    assert.deepEqual(parseSimpleCondition('short_description!=valSTARTSWITHx'), {
      field: 'short_description',
      operator: '!=',
      term: 'valSTARTSWITHx',
    });
    assert.deepEqual(parseSimpleCondition('short_descriptionISNOTEMPTY'), {
      field: 'short_description',
      operator: 'ISNOTEMPTY',
      term: '',
    });
    const afterDefinition = structuredClone(baseDefinition);
    afterDefinition.triggerInstances[0].metadata = JSON.stringify({
      ...JSON.parse(baseDefinition.triggerInstances[0].metadata),
      query_parse: {
        order_by: ['short_description'],
        group_by: [],
        has_rlq_conditions: false,
        custom: 'preserve',
        predicates: [{
          compound_type: 'or',
          subpredicates: [{
            field: 'short_description',
            operator: 'STARTSWITH',
            value: 'jsn295pubcanneverseetag_CROSS_INVOCATION_295_1794845080410',
            term: crossInvocation,
            type: 'comparison',
          }],
        }],
      },
    });
    afterDefinition.triggerInstances[0].inputs[1] = {
      ...afterDefinition.triggerInstances[0].inputs[1],
      displayField: 'short_description',
      displayValue: wrapped(crossInvocation),
      value: wrapped(crossInvocation),
    };
    const sdk = updateSdk(afterDefinition);
    const result = await updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, {
      trigger: { condition: crossInvocation },
    }, { readUpdateSet: async () => ({ name: 'Feature', sys_id: 'update-set-1' }) });
    assert.equal(result.version.sys_id, 'version-update-1');
    assert.equal(result.update_set_capture.status, 'captured');
  });

  it('preserves saved flow and version details when a later capture poll throws', async () => {
    const { createFlowFromManifest, updateFlowFromManifest } = await import('../src/flow-create.js');
    const after = structuredClone(baseDefinition);
    after.actionInstances[0].inputs[1].value = wrapped('new message');
    const sdk = updateSdk(after);
    const list = sdk.list;
    let poll = 0;
    sdk.list = async (table, params) => {
      if (table !== 'sys_update_xml') return list(table, params);
      const query = params.get('sysparm_query');
      if (query === `update_set=update-set-1^name=sys_hub_flow_${flowId}`) {
        poll += 1;
        if (poll === 1) {
          return [{
            sys_id: 'xml-stale',
            name: `sys_hub_flow_${flowId}`,
            payload: `<record_update><sys_hub_flow action="INSERT_OR_UPDATE"><sys_id>${flowId}</sys_id><version_record>version-old</version_record></sys_hub_flow></record_update>`,
          }];
        }
        throw new Error('503 transient read failure');
      }
      return [];
    };
    const updated = await updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, {
      actions: [{ order: 1, type: 'Log', inputs: { log_message: 'new message' } }],
    }, { readUpdateSet: async () => ({ name: 'Feature', sys_id: 'update-set-1' }), capturePolls: 3, capturePollDelayMs: 0 });
    assert.equal(updated.flow.id, flowId);
    assert.equal(updated.version.sys_id, 'version-update-1');
    assert.equal(updated.update_set_capture.available, false);
    assert.equal(updated.update_set_capture.status, 'unavailable');
    assert.equal(updated.update_set_capture.verification_failed, true);
    assert.equal(updated.update_set_capture.attempts, 2);
    assert.equal(updated.update_set_capture.stale_records.length, 1);
    assert.match(updated.update_set_capture.diagnosis, /503 transient read failure/);
    assert.match(updated.update_set_capture.diagnosis, /kept intact/);

    // Creation must likewise preserve the saved flow instead of claiming an orphan draft.
    const createSdk = makeSdk();
    const createList = createSdk.list;
    createSdk.list = async (table, params) => {
      if (table === 'sys_update_xml' && params.get('sysparm_query') === `update_set=update-set-1^name=sys_hub_flow_${FLOW_ID}`) {
        throw new Error('capture table read timeout');
      }
      return createList(table, params);
    };
    const created = await createFlowFromManifest(createSdk, 'https://example.service-now.com', manifest, {
      ...options,
      idFactory: () => 'generated-1',
      capturePolls: 2,
      capturePollDelayMs: 0,
    });
    assert.equal(created.flow.id, FLOW_ID);
    assert.equal(created.version.sys_id, 'version-1');
    assert.equal(created.update_set_capture.status, 'unavailable');
    assert.equal(created.update_set_capture.verification_failed, true);
    assert.match(created.update_set_capture.diagnosis, /capture table read timeout/);
  });

  it('verifies capture against the pre-write intended set when selection changes mid-save', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const after = structuredClone(baseDefinition);
    after.actionInstances[0].inputs[1].value = wrapped('new message');
    const sdk = updateSdk(after);
    const list = sdk.list;
    let reads = 0;
    const readUpdateSet = async () => (++reads <= 2
      ? { name: 'Intended Set', sys_id: 'set-a' }
      : { name: 'Switched Set', sys_id: 'set-b' });
    sdk.list = async (table, params) => {
      if (table !== 'sys_update_xml') return list(table, params);
      const query = params.get('sysparm_query');
      if (query.startsWith('update_set=set-a')) return [];
      if (query.startsWith('update_set=set-b') || query === `nameLIKE${flowId}`) {
        return [{
          sys_id: 'xml-in-b',
          name: { value: `sys_hub_flow_${flowId}`, display_value: `sys_hub_flow_${flowId}` },
          action: 'INSERT_OR_UPDATE',
          update_set: { value: 'set-b', display_value: 'Switched Set' },
          payload: `<record_update><sys_hub_flow action="INSERT_OR_UPDATE"><sys_id>${flowId}</sys_id><version_record>version-update-1</version_record></sys_hub_flow></record_update>`,
        }];
      }
      return [];
    };
    const result = await updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, {
      actions: [{ order: 1, type: 'Log', inputs: { log_message: 'new message' } }],
    }, {
      readUpdateSet,
      ensureCapture: async intended => ({ intended, effective: { sys_id: intended.sys_id, name: intended.name }, aligned: true, action: 'none' }),
      capturePolls: 2,
      capturePollDelayMs: 0,
    });
    assert.equal(result.capture_context.intended.sys_id, 'set-a');
    assert.equal(result.update_set_capture.status, 'misrouted');
    assert.equal(result.update_set_capture.update_set.sys_id, 'set-a');
    assert.equal(result.update_set_capture.elsewhere.update_sets[0].sys_id, 'set-b');
    assert.equal(result.update_set_capture.elsewhere.update_sets[0].matches_saved_version, true);
  });

  it('discloses incomplete cross-set search coverage when the 50-record cap is reached', async () => {
    const { readUpdateSetCapture } = await import('../src/flow-create.js');
    const manyHistorical = Array.from({ length: 51 }, (_, index) => ({
      sys_id: `xml-${index}`,
      name: { value: `sys_hub_flow_${flowId}`, display_value: `sys_hub_flow_${flowId}` },
      action: 'INSERT_OR_UPDATE',
      update_set: { value: `other-set-${index}`, display_value: `Other Set ${index}` },
      payload: `<record_update><sys_hub_flow action="INSERT_OR_UPDATE"><sys_id>${flowId}</sys_id><version_record>old-${index}</version_record></sys_hub_flow></record_update>`,
    }));
    const sdk = {
      async list(_table, params) {
        const query = params.get('sysparm_query');
        if (query.startsWith('update_set=set-a')) return [];
        if (query === `nameLIKE${flowId}`) return manyHistorical;
        return [];
      },
    };
    const capture = await readUpdateSetCapture(sdk, { name: 'Intended Set', sys_id: 'set-a' }, flowId, {
      locateElsewhere: true,
      versionId: 'version-new',
      capturePolls: 1,
      capturePollDelayMs: 0,
    });
    assert.equal(capture.status, 'missing');
    assert.equal(capture.elsewhere.limit, 50);
    assert.equal(capture.elsewhere.truncated, true);
    assert.equal(capture.elsewhere.update_sets.length, 50);
    assert.match(capture.diagnosis, /50-record cap/);
    assert.match(capture.diagnosis, /incomplete/);
  });

  it('updates only requested trigger/action values, preserves omitted fields, versions, and captures', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const afterDefinition = structuredClone(baseDefinition);
    afterDefinition.triggerInstances[0].metadata = JSON.stringify({
      ...JSON.parse(baseDefinition.triggerInstances[0].metadata),
      query_parse: { order_by: ['short_description'], group_by: [], has_rlq_conditions: false, custom: 'preserve', predicates: [{ compound_type: 'or', subpredicates: [{ field: 'short_description', operator: 'STARTSWITH', value: 'new-', term: 'short_descriptionSTARTSWITHnew-', type: 'comparison' }] }] },
    });
    afterDefinition.triggerInstances[0].inputs[1] = { ...afterDefinition.triggerInstances[0].inputs[1], displayField: 'short_description', displayValue: wrapped('short_descriptionSTARTSWITHnew-'), value: wrapped('short_descriptionSTARTSWITHnew-') };
    afterDefinition.actionInstances[0].inputs[1] = { ...afterDefinition.actionInstances[0].inputs[1], value: wrapped('new message'), displayValue: wrapped('new message') };
    const sdk = updateSdk(afterDefinition);
    const result = await updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, {
      trigger: { condition: 'short_descriptionSTARTSWITHnew-' },
      actions: [{ order: 1, type: 'Log', inputs: { log_message: 'new message' } }],
    }, { readUpdateSet: async () => ({ name: 'Feature', sys_id: 'update-set-1' }) });

    assert.equal(result.flow.id, flowId);
    assert.deepEqual(result.update_set_mutations.map(snapshot => snapshot.label), ['trigger_and_actions_update', 'autosave_version']);
    assert.equal(result.version.type, 'Autosave');
    assert.ok(result.update_set_mutations.every(snapshot => snapshot.capture_after.status === 'captured'));
    // The read and the Autosave both carry the flow's transaction scope.
    assert.ok(sdk.calls.some(call => call.options.method === 'GET' && call.endpoint.includes(`/processflow/flow/${flowId}?sysparm_transaction_scope=scope-1`)));
    assert.ok(sdk.calls.some(call => call.endpoint.includes('/versioning/create_version?sysparm_transaction_scope=scope-1')));
    const patch = sdk.calls.find(call => call.endpoint.endsWith('/graphql') && !JSON.parse(call.options.body).query?.includes('safeEdit('));
    const query = JSON.parse(patch.options.body).query;
    assert.match(query, /triggerInstances: \{update:/);
    assert.match(query, /actions: \{update:/);
    // The mutation selects only the leaves this schema exposes.
    assert.match(query, /triggerInstances \{ updates \}/);
    assert.match(query, /actions \{ updates \}/);
    assert.doesNotMatch(query, /updates \{/);
    // Predicate metadata is re-derived by the instance, so the CLI sends {}.
    assert.match(query, /metadata: "\{\}"/);
    assert.doesNotMatch(query, /predicates/);
    assert.doesNotMatch(query, /table-input/);
    assert.match(query, /condition-input/);
    assert.doesNotMatch(query, /trigger_strategy|run_on_extended|run_flow_in/);
    // `custom: "preserve"` is NOT re-sent: the omitted metadata is proven by the
    // read-back comparison instead (the fixture keeps it in the fresh metadata).
    assert.doesNotMatch(query, /custom/);
    assert.match(query, /uiUniqueIdentifier: "action-ui-123"/);
    assert.match(query, /new message/);
    assert.doesNotMatch(query, /parameter:/);
    assert.doesNotMatch(query, /actions: \{insert:/);
  });

  it('keeps trigger condition and metadata byte-for-byte when only the table changes', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const afterDefinition = structuredClone(baseDefinition);
    afterDefinition.triggerInstances[0].inputs[0] = {
      ...afterDefinition.triggerInstances[0].inputs[0],
      displayField: 'number',
      displayValue: wrapped('Task'),
      value: wrapped('task'),
    };
    const beforeMetadata = baseDefinition.triggerInstances[0].metadata;
    const beforeCondition = JSON.stringify(baseDefinition.triggerInstances[0].inputs[1]);
    const sdk = updateSdk(afterDefinition);
    await updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, { trigger: { table: 'task' } }, {
      readUpdateSet: async () => ({ name: 'Feature', sys_id: 'update-set-1' }),
      readTableDescriptor: async () => ({ table: 'task', label: 'Task', displayField: 'number' }),
    });
    const patch = sdk.calls.find(call => call.endpoint.endsWith('/graphql') && !JSON.parse(call.options.body).query?.includes('safeEdit('));
    const query = JSON.parse(patch.options.body).query;
    assert.doesNotMatch(query, /trigger_strategy|condition-input/);
    assert.match(query, /custom/);
    assert.ok(query.includes(`metadata: ${JSON.stringify(beforeMetadata)}`));
    assert.doesNotMatch(query, /short_descriptionSTARTSWITHnew-/);
    assert.equal(JSON.stringify(afterDefinition.triggerInstances[0].inputs[1]), beforeCondition);
    assert.equal(afterDefinition.triggerInstances[0].metadata, beforeMetadata);
  });

  it('rejects unsafe flow-name query characters before lookup', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    let lookups = 0;
    const sdk = {
      async list() { lookups += 1; return []; },
      async request() { throw new Error('must not request'); },
    };
    for (const identifier of ['Flow*', 'Flow^name', 'Flow=name', 'Flow,name', 'Flow!', 'Flow<', 'Flow>', 'Flow~', 'Flow\\name']) {
      await assert.rejects(updateFlowFromManifest(sdk, 'https://example.service-now.com', identifier, {
        actions: [{ order: 1, type: 'Log', inputs: { log_message: 'x' } }],
      }), /unsafe identifier.*(wildcard|query characters)/i);
    }
    assert.equal(lookups, 0);
  });

  it('rejects unsupported fields, ambiguous actions, and protected targets before mutation', async () => {
    const { validateFlowUpdateManifest, updateFlowFromManifest } = await import('../src/flow-create.js');
    assert.throws(() => validateFlowUpdateManifest({ unsupportedField: {} }), /unsupported/i);
    assert.throws(() => validateFlowUpdateManifest({ actions: [{ inputs: { x: 'y' } }] }), /order and type/i);
    assert.throws(() => validateFlowUpdateManifest({ actions: [{ order: 1, type: 'Log', uiUniqueIdentifier: 'caller-id', inputs: { x: 'y' } }] }), /unsupported.*field|caller-supplied identities/i);
    const ambiguousDefinition = structuredClone(baseDefinition);
    ambiguousDefinition.actionInstances.push(structuredClone(baseDefinition.actionInstances[0]));
    const ambiguousSdk = makeSdk();
    ambiguousSdk.list = async (table) => {
      if (table === 'sys_hub_flow') return [{ sys_id: flowId, name: 'Draft update flow', scope: 'scope-1', active: 'false', status: 'draft' }];
      if (table === 'sys_hub_action_type_definition') return [{ sys_id: 'action-type-123', name: 'Log', active: 'true' }];
      return [];
    };
    ambiguousSdk.request = async (_endpoint, options = {}) => {
      if (options.method === 'GET') return { result: { data: ambiguousDefinition } };
      throw new Error('must not write');
    };
    await assert.rejects(updateFlowFromManifest(ambiguousSdk, 'https://example.service-now.com', flowId, { actions: [{ order: 1, type: 'Log', inputs: { log_message: 'x' } }] }), /multiple Action instances/);
    const protectedSdk = makeSdk();
    protectedSdk.list = async (table) => (table === 'sys_hub_flow'
      ? [{ sys_id: 'c215135293bf03d087b0f14fdd03d652', name: 'jace-test-flow', scope: 'scope-1', active: 'false', status: 'draft' }]
      : []);
    protectedSdk.request = async () => { throw new Error('must not write'); };
    await assert.rejects(updateFlowFromManifest(protectedSdk, 'https://example.service-now.com', 'c215135293bf03d087b0f14fdd03d652', { actions: [{ order: 1, type: 'Log', inputs: { x: 'y' } }] }), /Protected flow/);
  });

  it('retains target ID and does not retry after a partial GraphQL failure', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    let writes = 0;
    const sdk = updateSdk(baseDefinition);
    sdk.list = async (table) => {
      if (table === 'sys_hub_flow') return [{ sys_id: flowId, name: 'Draft update flow', scope: 'scope-1', active: 'false', status: 'draft' }];
      if (table === 'sys_hub_action_type_definition') return [{ sys_id: 'action-type-123', name: 'Log', active: 'true' }];
      return [];
    };
    const originalRequest = sdk.request;
    sdk.request = async (endpoint, options = {}) => {
      if (options.body && JSON.parse(options.body).query?.includes('safeEdit(')) return originalRequest(endpoint, options);
      if (options.method === 'GET') return { result: { data: baseDefinition } };
      if (endpoint.endsWith('/graphql') && !JSON.parse(options.body).query?.includes('safeEdit(')) { writes += 1; throw new Error('GraphQL timeout'); }
      throw new Error(`unexpected ${endpoint}`);
    };
    await assert.rejects(updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, { actions: [{ order: 1, type: 'Log', inputs: { log_message: 'new' } }] }), error => /flow-update-123.*incomplete|GraphQL timeout/i.test(error.message) && /reconciliation/.test(error.message));
    assert.equal(writes, 1);
  });

  // The saved instance keeps the family in `type`; older read-backs only had it
  // in `triggerType`. Either way the record family must resolve.
  it('resolves the legacy triggerType family when the read-back has no type', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const legacy = structuredClone(baseDefinition);
    delete legacy.triggerInstances[0].type;
    legacy.triggerInstances[0].triggerType = 'record_create_or_update';
    const afterDefinition = structuredClone(legacy);
    afterDefinition.triggerInstances[0].metadata = JSON.stringify({
      ...JSON.parse(legacy.triggerInstances[0].metadata),
      query_parse: { order_by: ['short_description'], group_by: [], has_rlq_conditions: false, custom: 'preserve', predicates: [{ compound_type: 'or', subpredicates: [{ field: 'short_description', operator: 'STARTSWITH', value: 'legacy-', term: 'short_descriptionSTARTSWITHlegacy-', type: 'comparison' }] }] },
    });
    afterDefinition.triggerInstances[0].inputs[1] = { ...afterDefinition.triggerInstances[0].inputs[1], displayField: 'short_description', displayValue: wrapped('short_descriptionSTARTSWITHlegacy-'), value: wrapped('short_descriptionSTARTSWITHlegacy-') };
    const sdk = updateSdk(afterDefinition, legacy);
    const result = await updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, { trigger: { condition: 'short_descriptionSTARTSWITHlegacy-' } }, { readUpdateSet: async () => ({ name: 'Feature', sys_id: 'update-set-1' }) });
    assert.equal(result.flow.id, flowId);
    assert.equal(result.version.type, 'Autosave');
  });

  it('refuses a saved trigger whose family is not a record trigger', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const scheduled = structuredClone(baseDefinition);
    scheduled.triggerInstances[0].type = 'daily';
    scheduled.triggerInstances[0].triggerType = 'Scheduled';
    const sdk = updateSdk(scheduled, scheduled);
    await assert.rejects(updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, { trigger: { condition: 'short_descriptionSTARTSWITHnew-' } }), /Only record_create_or_update trigger updates are supported; found daily/);
    assert.equal(sdk.calls.filter(call => call.options?.method === 'POST').length, 0, 'an unsupported family must not be written');
  });

  // The canvas draws a pill from its label_cache entry's `label`; ProcessFlow
  // exposes that cache as `labelCacheAsJsonString`, not as a `label_cache` array.
  function labelDefinition() {
    const definition = structuredClone(baseDefinition);
    definition.triggerInstances[0].name = 'Service Catalog';
    definition.actionInstances[0].name = 'Log';
    definition.triggerInstances[0].inputs[0] = {
      ...definition.triggerInstances[0].inputs[0],
      parameter: { name: 'table', label: 'Table', type: 'table_name' },
    };
    definition.labelCacheAsJsonString = JSON.stringify([{
      name: 'Service Catalog_1.request_item',
      label: 'Trigger - Service Catalog➛Request Item',
      type: 'reference',
      base_type: 'reference',
      usedInstances: { 'other-action-ui': ['record'] },
    }]);
    return definition;
  }

  function labelCacheQuery(sdk) {
    const post = sdk.calls.find(call => call.options?.method === 'POST' && call.endpoint.endsWith('/graphql') && JSON.parse(call.options.body).query?.includes('flowPatch:'));
    assert.ok(post, 'expected a flowPatch mutation');
    return JSON.parse(post.options.body).query;
  }

  it('binds an existing data pill through labelCacheAsJsonString and keeps its label', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const definition = labelDefinition();
    const after = structuredClone(definition);
    after.actionInstances[0].inputs[1].value = wrapped('{{Service Catalog_1.request_item}}');
    after.labelCacheAsJsonString = JSON.stringify([{
      name: 'Service Catalog_1.request_item',
      label: 'Trigger - Service Catalog➛Request Item',
      type: 'reference',
      base_type: 'reference',
      usedInstances: { 'other-action-ui': ['record'], 'action-ui-123': ['log_message'] },
    }]);
    const sdk = updateSdk(after, definition);
    await updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, { actions: [{ order: 1, type: 'Log', inputs: { log_message: '{{Service Catalog_1.request_item}}' } }] }, { readUpdateSet: async () => ({ name: 'Feature', sys_id: 'update-set-1' }) });
    const query = labelCacheQuery(sdk);
    assert.match(query, /labelCache: \{update: \[/);
    assert.match(query, /name: "Service Catalog_1\.request_item"/);
    assert.match(query, /label: "Trigger - Service Catalog➛Request Item"/);
    assert.match(query, /type: "reference"/);
    assert.match(query, /usedInstances: \[\{uiUniqueIdentifier: "other-action-ui", inputName: "record"\}, \{uiUniqueIdentifier: "action-ui-123", inputName: "log_message"\}\]/, 'the new instance is merged in, not replacing the old ones');
  });

  it('resolves a pill this flow never registered into a captioned insert', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const definition = labelDefinition();
    const after = structuredClone(definition);
    after.actionInstances[0].inputs[1].value = wrapped('{{Service Catalog_1.table}}');
    after.labelCacheAsJsonString = JSON.stringify([{
      name: 'Service Catalog_1.table',
      label: 'Trigger - Service Catalog➛Table',
      type: 'table_name',
      base_type: 'table_name',
      usedInstances: { 'action-ui-123': ['log_message'] },
    }]);
    const sdk = updateSdk(after, definition);
    await updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, { actions: [{ order: 1, type: 'Log', inputs: { log_message: '{{Service Catalog_1.table}}' } }] }, { readUpdateSet: async () => ({ name: 'Feature', sys_id: 'update-set-1' }) });
    const query = labelCacheQuery(sdk);
    assert.match(query, /labelCache: \{insert: \[/);
    assert.match(query, /name: "Service Catalog_1\.table"/);
    assert.match(query, /label: "Trigger - Service Catalog➛Table"/);
    assert.match(query, /type: "table_name"/);
  });

  it('registers every pill in one input value, not just the first', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const definition = labelDefinition();
    const after = structuredClone(definition);
    const both = '{{Service Catalog_1.request_item}} / {{Service Catalog_1.table}}';
    after.actionInstances[0].inputs[1].value = wrapped(both);
    after.labelCacheAsJsonString = JSON.stringify([
      { name: 'Service Catalog_1.request_item', label: 'Trigger - Service Catalog➛Request Item', type: 'reference', base_type: 'reference', usedInstances: { 'other-action-ui': ['record'], 'action-ui-123': ['log_message'] } },
      { name: 'Service Catalog_1.table', label: 'Trigger - Service Catalog➛Table', type: 'table_name', base_type: 'table_name', usedInstances: { 'action-ui-123': ['log_message'] } },
    ]);
    const sdk = updateSdk(after, definition);
    await updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, { actions: [{ order: 1, type: 'Log', inputs: { log_message: both } }] }, { readUpdateSet: async () => ({ name: 'Feature', sys_id: 'update-set-1' }) });
    const query = labelCacheQuery(sdk);
    assert.match(query, /labelCache: \{[\s\S]*name: "Service Catalog_1\.request_item"/);
    assert.match(query, /labelCache: \{[\s\S]*name: "Service Catalog_1\.table"/);
  });

  it('repairs a registered pill whose label is empty instead of passing it through', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const definition = labelDefinition();
    definition.labelCacheAsJsonString = JSON.stringify([{ name: 'Service Catalog_1.table', label: '', type: 'table_name', usedInstances: {} }]);
    const after = structuredClone(definition);
    after.actionInstances[0].inputs[1].value = wrapped('{{Service Catalog_1.table}}');
    after.labelCacheAsJsonString = JSON.stringify([{ name: 'Service Catalog_1.table', label: 'Trigger - Service Catalog➛Table', type: 'table_name', base_type: 'table_name', usedInstances: { 'action-ui-123': ['log_message'] } }]);
    const sdk = updateSdk(after, definition);
    await updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, { actions: [{ order: 1, type: 'Log', inputs: { log_message: '{{Service Catalog_1.table}}' } }] }, { readUpdateSet: async () => ({ name: 'Feature', sys_id: 'update-set-1' }) });
    const query = labelCacheQuery(sdk);
    assert.match(query, /labelCache: \{update: \[/);
    assert.match(query, /label: "Trigger - Service Catalog➛Table"/);
  });

  it('fails when the provider acknowledges the patch but drops the pill caption', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const definition = labelDefinition();
    const after = structuredClone(definition);
    after.actionInstances[0].inputs[1].value = wrapped('{{Service Catalog_1.table}}');
    const sdk = updateSdk(after, definition);
    await assert.rejects(
      updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, { actions: [{ order: 1, type: 'Log', inputs: { log_message: '{{Service Catalog_1.table}}' } }] }, { readUpdateSet: async () => ({ name: 'Feature', sys_id: 'update-set-1' }) }),
      /did not persist data pill Service Catalog_1\.table/,
    );
  });

  it('refuses a pill no step produces instead of writing a captionless entry', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const definition = labelDefinition();
    const sdk = updateSdk(definition, definition);
    await assert.rejects(
      updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, { actions: [{ order: 1, type: 'Log', inputs: { log_message: '{{Nope_1.thing}}' } }] }),
      /no label_cache entry for data pill \{\{Nope_1\.thing\}\}.*registered pills: Service Catalog_1\.request_item/,
    );
    assert.equal(sdk.calls.filter(call => call.options?.method === 'POST' && call.endpoint.endsWith('/graphql') && !JSON.parse(call.options.body).query?.includes('safeEdit(')).length, 0, 'an unresolvable pill must not be written');
  });

  it('resolves pill labels from trigger inputs, action outputs, and steps this manifest inserts', async () => {
    const { resolvePillBinding } = await import('../src/flow-create.js');
    const definition = labelDefinition();
    definition.actionInstances[0].outputs = [{ name: 'result', parameter: { name: 'result', label: 'Result', type: 'string' } }];
    assert.equal(resolvePillBinding(definition, 'Service Catalog_1.table', flowId, []).label, 'Trigger - Service Catalog➛Table');
    assert.equal(resolvePillBinding(definition, 'action-ui-123.result', flowId, []).label, '1 - Log➛Result');
    const pending = [{ name: 'Log', order: '2', uiUniqueIdentifier: 'inserted-action-ui', inputs: [{ name: 'log_message', parameter: { name: 'log_message', label: 'Message', type: 'string' } }] }];
    assert.equal(resolvePillBinding(definition, 'inserted-action-ui.log_message', flowId, [], pending).label, '2 - Log➛Message');
    assert.throws(() => resolvePillBinding(definition, 'Nope_1.thing', flowId, []), /no label_cache entry for data pill/);
  });

  it('refuses a wrong saved action input and writes no Autosave version', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const afterDefinition = structuredClone(baseDefinition);
    afterDefinition.actionInstances[0].inputs[1] = { ...afterDefinition.actionInstances[0].inputs[1], value: wrapped('something else'), displayValue: wrapped('something else') };
    const sdk = updateSdk(afterDefinition);
    await assert.rejects(updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, { actions: [{ order: 1, type: 'Log', inputs: { log_message: 'new message' } }] }, { readUpdateSet: async () => ({ name: 'Feature', sys_id: 'update-set-1' }) }), /log_message did not match the requested value/);
    assert.equal(sdk.calls.filter(call => call.endpoint.includes('/versioning/create_version')).length, 0, 'no Autosave after a failed read-back');
    assert.equal(sdk.calls.filter(call => call.options?.method === 'POST' && call.endpoint.endsWith('/graphql') && !JSON.parse(call.options.body).query?.includes('safeEdit(')).length, 1);
  });

  // Stage templates: `order` arrives display-formatted ("1,000"), system stages
  // (Request Cancelled / Completed) sort ahead of the ordinary ones, and the
  // stage rows are registered over REST before the GraphQL patch references them.
  const STAGE_SET_ID = 'b'.repeat(32);
  const stageEntries = () => ([
    { name: { value: 'Request Cancelled', display_value: 'Request Cancelled' }, value: { value: 'Request Cancelled', display_value: 'Request Cancelled' }, order: { value: '1,000', display_value: '1,000' }, ola: { value: '1970-01-01 00:00:00', display_value: '0 Seconds' } },
    { name: { value: 'Completed', display_value: 'Completed' }, value: { value: 'complete', display_value: 'complete' }, order: { value: '1,100', display_value: '1,100' }, ola: { value: '1970-01-01 00:00:00', display_value: '0 Seconds' } },
    { name: { value: 'Request Approved', display_value: 'Request Approved' }, value: { value: 'request_approved', display_value: 'request_approved' }, order: { value: '90', display_value: '90' }, ola: { value: '1970-01-01 00:00:00', display_value: '0 Seconds' } },
    { name: { value: 'Waiting for Approval', display_value: 'Waiting for Approval' }, value: { value: 'waiting_for_approval', display_value: 'waiting_for_approval' }, order: { value: '100', display_value: '100' }, ola: { value: '1970-01-02 00:00:00', display_value: '1 Day' } },
  ]);

  it('resolves a stage template by name into ordered stages with parsed durations', async () => {
    const { resolveStageTemplate } = await import('../src/flow-create.js');
    const sdk = updateSdk(baseDefinition, baseDefinition, { stageSetId: STAGE_SET_ID, stageEntries: stageEntries() });
    const stages = await resolveStageTemplate(sdk, 'Requested Item');
    assert.deepEqual(stages.map(stage => stage.label), ['Request Cancelled', 'Completed', 'Request Approved', 'Waiting for Approval']);
    assert.deepEqual(stages.map(stage => stage.order), [0, 1, 2, 3], 'the thousands separator in order must not collapse to 1');
    assert.equal(stages[0].system, true);
    assert.equal(stages[2].system, false);
    assert.equal(stages[3].duration, '1970-01-02 00:00:00', 'the ola duration is carried, not replaced by the default');
  });

  it('refuses a stage template identifier that would rewrite the lookup query', async () => {
    const { resolveStageTemplate } = await import('../src/flow-create.js');
    const sdk = updateSdk(baseDefinition, baseDefinition);
    await assert.rejects(resolveStageTemplate(sdk, 'Requested^Item'), /query separator/);
    await assert.rejects(resolveStageTemplate(sdk, '   '), /must not be empty/);
  });

  it('registers stage rows over REST before referencing them in the flow patch', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const definition = structuredClone(baseDefinition);
    const after = structuredClone(definition);
    after.stages = {
      'stage-0': { stageId: 'stage-0', label: 'Request Cancelled', order: 0, componentIndexes: [] },
      'stage-1': { stageId: 'stage-1', label: 'Completed', order: 1, componentIndexes: [] },
      'stage-2': { stageId: 'stage-2', label: 'Request Approved', order: 2, componentIndexes: [] },
      'stage-3': { stageId: 'stage-3', label: 'Waiting for Approval', order: 3, componentIndexes: [] },
    };
    let counter = 0;
    const sdk = updateSdk(after, definition, { stageSetId: STAGE_SET_ID, stageEntries: stageEntries() });
    await updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, { stageTemplate: 'Requested Item' }, { idFactory: () => `stage-${counter++}`, readUpdateSet: async () => ({ name: 'Feature', sys_id: 'update-set-1' }) });
    const put = sdk.calls.find(call => call.options.method === 'PUT' && call.endpoint.includes('/stages?'));
    assert.ok(put, 'expected the stage pre-registration PUT');
    assert.deepEqual(Object.keys(JSON.parse(put.options.body)), ['stage-0', 'stage-1', 'stage-2', 'stage-3']);
    const post = sdk.calls.find(call => call.options.method === 'POST' && call.endpoint.endsWith('/graphql') && JSON.parse(call.options.body).query?.includes('flowPatch:'));
    assert.match(JSON.parse(post.options.body).query, /stages: \{insert: \[/);
  });

  it('fails the update when stage registration does not confirm every stage', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const definition = structuredClone(baseDefinition);
    const sdk = updateSdk(definition, definition, { stageSetId: STAGE_SET_ID, stageEntries: stageEntries() });
    const request = sdk.request;
    sdk.request = async (endpoint, options = {}) => {
      if (options.method === 'PUT' && endpoint.includes('/stages?')) return { result: { data: {} } };
      return request(endpoint, options);
    };
    await assert.rejects(
      updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, { stageTemplate: 'Requested Item' }, { idFactory: () => 'stage-x', readUpdateSet: async () => ({ name: 'Feature', sys_id: 'update-set-1' }) }),
      /stage registration did not confirm/,
    );
    assert.equal(sdk.calls.filter(call => call.options?.method === 'POST' && call.endpoint.endsWith('/graphql') && JSON.parse(call.options.body).query?.includes('flowPatch:')).length, 0, 'no flow patch after an unconfirmed stage registration');
  });

  it('refuses to insert stages into a flow that already has stages', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const definition = structuredClone(baseDefinition);
    definition.stages = { 'old-1': { stageId: 'old-1', label: 'Triage', order: 0, componentIndexes: [] } };
    const sdk = updateSdk(definition, definition, { stageSetId: STAGE_SET_ID, stageEntries: stageEntries() });
    await assert.rejects(
      updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, { stageTemplate: 'Requested Item' }, { idFactory: () => 'stage-x', readUpdateSet: async () => ({ name: 'Feature', sys_id: 'update-set-1' }) }),
      /already has 1 stage\(s\) \(Triage\); inserting stages replaces the flow's stage list/,
    );
    assert.equal(sdk.calls.filter(call => call.options?.method === 'PUT').length, 0, 'no stage registration for a refused manifest');
  });

  it('refuses a manifest that names both stages and a stage template', async () => {
    const { validateFlowUpdateManifest } = await import('../src/flow-create.js');
    assert.throws(() => validateFlowUpdateManifest({ stages: [{ label: 'One' }], stageTemplate: 'Requested Item' }), /not both/);
    assert.throws(() => validateFlowUpdateManifest({ stageTemplate: '  ' }), /non-empty string/);
  });

  it('validates errorHandling manifest and orchestrates Top Level Try/Catch with error pill bindings', async () => {
    const { validateFlowUpdateManifest, validateErrorHandling, updateFlowFromManifest } = await import('../src/flow-create.js');
    assert.throws(() => validateErrorHandling('not-an-object'), /must be an object/);
    assert.throws(() => validateErrorHandling({ actions: 'not-an-array' }), /must be an array/);
    assert.throws(() => validateErrorHandling({ actions: [{}] }), /requires type/);
    validateErrorHandling({ actions: [{ type: 'Log' }] });
    validateFlowUpdateManifest({ errorHandling: { actions: [{ type: 'Log', inputs: { log_message: 'x' } }] } });
    assert.throws(() => validateFlowUpdateManifest({ errorHandling: { actions: 'not-an-array' } }), /must be an array/);

    const definition = structuredClone(baseDefinition);
    definition.labelCacheAsJsonString = '[]';
    const after = structuredClone(definition);
    let counter = 100;
    after.labelCacheAsJsonString = JSON.stringify([{
      name: 'gen-id-101.__status__.message',
      label: '2 - Error Handler➛Error Status➛Message',
      type: 'string',
      base_type: 'string',
      usedInstances: { 'gen-id-102': ['log_message'] },
    }]);
    const sdk = updateSdk(persistFlowPatch, definition);
    const result = await updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, {
      errorHandling: {
        actions: [
          {
            type: 'Log',
            inputs: {
              log_message: 'Flow Error: {{error.message}}',
            },
          },
        ],
      },
    }, { idFactory: () => `gen-id-${counter++}` });

    assert.ok(result.changes.some(c => c.type === 'Top Level Try'));
    assert.ok(result.changes.some(c => c.type === 'Top Level Catch'));
    assert.ok(result.changes.some(c => c.component === 'errorAction' && c.type === 'Log'));

    const post = sdk.calls.find(call => call.options.method === 'POST' && call.endpoint.endsWith('/graphql') && JSON.parse(call.options.body).query?.includes('flowPatch:'));
    assert.ok(post, 'expected flowPatch mutation');
    const query = JSON.parse(post.options.body).query;
    assert.match(query, /definitionId: "e9060aa2c3013010ace8b740ad40dd51"/, 'Top Level Try included');
    assert.match(query, /definitionId: "35d60003e6022010a5e40cdd1254dd23"/, 'Top Level Catch included');
    assert.match(query, /parent: "gen-id-101"/, 'Error action parented to Catch block');
    assert.match(query, /parent: "gen-id-100"/, 'Existing actions reparented to Try block');
    assert.match(query, /labelCache: \{insert: \[.*gen-id-101\.__status__\.message.*\]\}/, 'Error message pill bound to labelCache');
    assert.match(query, /value: "Flow Error: \{\{gen-id-101\.__status__\.message\}\}"/, 'Inserted error action input names the Catch pill');
    assert.doesNotMatch(query, /\{\{error\.message\}\}/, 'friendly error token never reaches the instance');
  });

  it('orchestrates inner Try and Catch flow logic with parented actions and status pill bindings', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const definition = structuredClone(baseDefinition);
    definition.labelCacheAsJsonString = '[]';
    const after = structuredClone(definition);
    let counter = 200;
    after.labelCacheAsJsonString = JSON.stringify([{
      name: 'gen-id-201.__status__.message',
      label: '4 - Catch➛Error Status➛Message',
      type: 'string',
      base_type: 'string',
      usedInstances: { 'gen-id-203': ['log_message'] },
    }]);
    const sdk = updateSdk(persistFlowPatch, definition);
    const result = await updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, {
      logic: [
        { order: 2, type: 'try' },
        { order: 4, type: 'catch', connectedToOrder: 2 },
      ],
      actions: [
        { order: 3, type: 'Log', parentOrder: 2, inputs: { log_message: 'inside try' } },
        { order: 5, type: 'Log', parent: 4, inputs: { log_message: 'inside catch: {{step_4.__status__.message}}' } },
      ],
    }, { idFactory: () => `gen-id-${counter++}` });

    assert.ok(result.changes.some(c => c.type === 'Try' && c.order === 2));
    assert.ok(result.changes.some(c => c.type === 'Catch' && c.order === 4));
    assert.ok(result.changes.some(c => c.type === 'Log' && c.order === 3));
    assert.ok(result.changes.some(c => c.type === 'Log' && c.order === 5));

    const post = sdk.calls.find(call => call.options.method === 'POST' && call.endpoint.endsWith('/graphql') && JSON.parse(call.options.body).query?.includes('flowPatch:'));
    assert.ok(post, 'expected flowPatch mutation');
    const query = JSON.parse(post.options.body).query;
    assert.match(query, /definitionId: "07223332de022010ec58424b73829721"/, 'Try definition included');
    assert.match(query, /definitionId: "35d60003e6022010a5e40cdd1254dd21"/, 'Catch definition included');
    assert.match(query, /connectedTo: "gen-id-200"/, 'Catch connected to Try');
    assert.match(query, /parent: "gen-id-200"/, 'Step 3 parented to Try block');
    assert.match(query, /parent: "gen-id-201"/, 'Step 5 parented to Catch block');
    assert.match(query, /labelCache: \{insert: \[.*gen-id-201\.__status__\.message.*\]\}/, 'Catch status pill bound to labelCache');
    assert.match(query, /value: "inside catch: \{\{gen-id-201\.__status__\.message\}\}"/, 'Inserted action input names the Catch pill');
    assert.doesNotMatch(query, /\{\{step_4/, 'order token never reaches the instance');
  });

  it('resolves existing, new and forward step identities independent of manifest ordering', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const cases = [
      { name: 'forward Catch then Try and existing action move', manifest: { logic: [{ order: 4, type: 'catch', connectedToOrder: 2 }, { order: 2, type: 'try' }], actions: [{ order: 1, type: 'Log', parentOrder: 2, inputs: { log_message: 'moved' } }, { order: 5, type: 'Log', parentOrder: 4, inputs: { log_message: '{{step_4.__status__.message}}' } }] } },
      { name: 'If referencing a new earlier action', manifest: { actions: [{ order: 2, type: 'Log', inputs: { log_message: 'new' } }], logic: [{ order: 3, type: 'if', condition: '{{step_2.log_message}}=new' }] } },
      { name: 'If referencing a forward action', manifest: { logic: [{ order: 2, type: 'if', condition: '{{step_3.log_message}}=new' }], actions: [{ order: 3, type: 'Log', inputs: { log_message: 'new' } }] } },
      { name: 'Else If connected to If with a parented child', manifest: { logic: [{ order: 2, type: 'if', condition: '{{step_3.log_message}}=new' }, { order: 4, type: 'else if', connectedToOrder: 2 }], actions: [{ order: 3, type: 'Log', parentOrder: 4, inputs: { log_message: 'new' } }] } },
    ];
    for (const c of cases) {
      const sdk = updateSdk(persistFlowPatch);
      const result = await updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, c.manifest);
      const query = sdk.calls.map(c => c.options.body && JSON.parse(c.options.body).query).find(q => q?.includes('flowPatch:'));
      assert.doesNotMatch(query, /\{\{step_/, c.name);
      const patch = readFlowPatch(query);
      const logicByOrder = new Map(result.processflow.flowLogicInstances.map(l => [String(l.order), l]));
      if (c.name.startsWith('forward Catch')) {
        assert.equal(logicByOrder.get('4').connectedTo, logicByOrder.get('2').uiUniqueIdentifier);
        assert.equal(result.processflow.actionInstances[0].parent, logicByOrder.get('2').uiUniqueIdentifier);
        assert.equal(patch.actions.insert[0].parent, logicByOrder.get('4').uiUniqueIdentifier);
      } else {
        const action = result.processflow.actionInstances.find(a => a.order === String(c.manifest.actions[0].order));
        assert.equal(patch.flowLogics.insert[0].inputs[1].value.value, `{{${action.uiUniqueIdentifier}.log_message}}=new`);
      }
    }
  });

  it('resolves children under existing logic UI identities and verifies requested reparenting exactly', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const before = structuredClone(baseDefinition);
    before.flowLogicInstances = [{ id: 'try-id', uiUniqueIdentifier: 'try-ui', definitionId: '07223332de022010ec58424b73829721', order: '2' }, { id: 'catch-id', uiUniqueIdentifier: 'catch-ui', definitionId: '35d60003e6022010a5e40cdd1254dd21', order: '4', connectedTo: 'try-ui' }];
    const manifest = { actions: [{ order: 1, type: 'Log', parentOrder: 4, inputs: { log_message: 'moved' } }, { order: 5, type: 'Log', parentOrder: 2, inputs: { log_message: 'new' } }] };
    const sdk = updateSdk(persistFlowPatch, before);
    const result = await updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, manifest);
    assert.equal(result.processflow.actionInstances[0].parent, 'catch-ui');
    assert.equal(result.processflow.actionInstances[1].parent, 'try-ui');
    const bad = updateSdk((b, p) => { const d = persistFlowPatch(b, p); d.actionInstances[0].parent = 'try-ui'; return d; }, before);
    await assert.rejects(updateFlowFromManifest(bad, 'https://example.service-now.com', flowId, manifest), /parent.*requested/);
    assert.equal(bad.calls.filter(c => c.endpoint.includes('/versioning/create_version')).length, 0);
  });

  it('previews deletion and reuse of an existing logic order but rejects deleted references', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const before = structuredClone(baseDefinition);
    before.flowLogicInstances = [{ id: 'old-logic', uiUniqueIdentifier: 'old-ui', definitionId: '07223332de022010ec58424b73829721', order: '2', parent: '', parentUiId: '', inputs: [] }];
    const replacement = { deleteSteps: ['old-ui'], actions: [{ order: 2, type: 'Log', inputs: { log_message: 'replacement' } }] };
    const sdk = updateSdk(persistFlowPatch, before);
    const result = await updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, replacement, { preview: true });
    assert.equal(result.preview, true);
    assert.ok(result.changes.some(c => c.input === 'delete' && c.before === 'old-logic'));
    assert.equal(sdk.calls.filter(c => c.options.method !== 'GET').length, 0);
    for (const reference of [
      { actions: [{ order: 3, type: 'Log', parent: 'old-ui', inputs: { log_message: 'bad' } }] },
      { actions: [{ order: 3, type: 'Log', inputs: { log_message: '{{step_2.__status__.message}}' } }] },
      { actions: [{ order: 3, type: 'Log', inputs: { log_message: '{{old-ui.__status__.message}}' } }] },
    ]) {
      const bad = updateSdk(persistFlowPatch, before);
      await assert.rejects(updateFlowFromManifest(bad, 'https://example.service-now.com', flowId, { deleteSteps: ['old-ui'], ...reference }, { preview: true }), /Absent|deleted/i);
      assert.equal(bad.calls.filter(c => c.options.method !== 'GET').length, 0);
    }
  });

  it('rejects absent, wrong-type, ambiguous and conflicting logic links before any write', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    for (const manifest of [
      { logic: [{ order: 2, type: 'catch', connectedToOrder: 99 }] },
      { logic: [{ order: 2, type: 'catch', connectedToOrder: 1 }] },
      { logic: [{ order: 2, type: 'if' }, { order: 3, type: 'catch', connectedToOrder: 2 }] },
      { logic: [{ order: 2, type: 'try' }, { order: 3, type: 'catch' }] },
      { logic: [{ order: 2, type: 'try' }, { order: 3, type: 'try' }], actions: [{ order: 1, type: 'Log', parent: 2, parentOrder: 3, inputs: { log_message: 'bad' } }] },
      { logic: [{ order: 2, type: 'try', parentOrder: 3 }, { order: 3, type: 'try', parentOrder: 2 }] },
      { logic: [{ order: 2, type: 'try', uiUniqueIdentifier: {} }] },
      { logic: [], flowLogics: [] },
      { actions: [{ order: 2, type: 'Log', parentOrder: 1, inputs: { log_message: 'bad' } }] },
    ]) {
      const sdk = updateSdk(persistFlowPatch);
      await assert.rejects(updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, manifest));
      assert.equal(sdk.calls.filter(c => c.options.method !== 'GET').length, 0, JSON.stringify(manifest));
    }
  });

  it('rejects dropped or altered error handling before Autosave through the public updater', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const changes = {
      actionMode: d => { d.actionInstances[1].inputs[1].value.schemaless = true; return d; },
      actionPayload: d => { d.actionInstances[1].inputs[1].value.schemalessValue = 'evil'; return d; },
      actionSchema: d => { d.actionInstances[1].inputs[1].parameter.type = 'integer'; return d; },
      catchMode: d => { d.flowLogicInstances[1].inputs[0].value.schemaless = true; return d; },
      unchanged: () => structuredClone(baseDefinition),
      missingAction: d => { d.actionInstances.pop(); return d; },
      actionIdentity: d => { d.actionInstances[1].id = 'wrong'; return d; },
      logicIdentity: d => { d.flowLogicInstances[1].id = 'wrong'; return d; },
      actionType: d => { d.actionInstances[1].actionTypeSysId = 'wrong'; return d; },
      actionOrder: d => { d.actionInstances[1].order = '99'; return d; },
      actionParent: d => { d.actionInstances[1].parent = 'wrong'; return d; },
      actionInput: d => { d.actionInstances[1].inputs[1].value.value = 'wrong'; return d; },
      missingLogic: d => { d.flowLogicInstances.pop(); return d; },
      logicDefinition: d => { d.flowLogicInstances[1].definitionId = 'wrong'; return d; },
      logicConnection: d => { d.flowLogicInstances[1].connectedTo = 'wrong'; return d; },
      logicInput: d => { d.flowLogicInstances[1].inputs[0].value.value = 'false'; return d; },
      mainParent: d => { d.actionInstances[0].parent = 'wrong'; return d; },
    };
    for (const [name, mutate] of Object.entries(changes)) {
      const sdk = updateSdk((before, patch) => mutate(persistFlowPatch(before, patch)));
      await assert.rejects(updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, { errorHandling: { actions: [{ type: 'Log', inputs: { log_message: 'error' } }] } }), /persist|requested|preserv/i, name);
      assert.equal(sdk.calls.filter(c => c.endpoint.includes('/versioning/create_version')).length, 0, name);
    }
  });

  it('reconciles Catch children idempotently and preserves omitted content and unrelated parents', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const manifest = { errorHandling: { actions: [{ type: 'Log', inputs: { log_message: 'error' } }] } };
    const firstSdk = updateSdk(persistFlowPatch);
    const first = await updateFlowFromManifest(firstSdk, 'https://example.service-now.com', flowId, manifest);
    const before = first.processflow;
    const omitted = structuredClone(before.actionInstances[1]);
    omitted.id = 'omitted-id'; omitted.uiUniqueIdentifier = 'omitted-ui'; omitted.order = '4';
    before.actionInstances.push(omitted);
    before.actionInstances[0].parent = 'unrelated-parent';
    before.actionInstances[0].parentUiId = 'unrelated-parent';
    const sdk = updateSdk(persistFlowPatch, before);
    const result = await updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, manifest);
    assert.deepEqual(result.processflow, before);
    const query = sdk.calls.map(c => c.options.body && JSON.parse(c.options.body).query).find(q => q?.includes('flowPatch:'));
    const patch = readFlowPatch(query);
    assert.equal(patch.actions.insert, undefined, 'rerun updates existing child rather than inserting a colliding step');
    const overlapping = updateSdk(persistFlowPatch, before);
    const combined = await updateFlowFromManifest(overlapping, 'https://example.service-now.com', flowId, { ...manifest, actions: [{ order: Number(before.actionInstances[1].order), type: 'Log', inputs: { log_level: 'warn' } }] });
    assert.equal(combined.processflow.actionInstances[1].inputs[0].value.value, 'warn');
    assert.equal(combined.processflow.actionInstances[1].inputs[1].value.value, 'error');
    const bad = updateSdk((b, p) => { const d = persistFlowPatch(b, p); d.actionInstances[0].parent = 'wrong'; return d; }, before);
    await assert.rejects(updateFlowFromManifest(bad, 'https://example.service-now.com', flowId, manifest), /omitted action/);
    assert.equal(bad.calls.filter(c => c.endpoint.includes('/versioning/create_version')).length, 0);
  });

  it('rejects combined main action and surviving Catch order before leases or writes', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    const eh = { errorHandling: { actions: [{ type: 'Log', inputs: { log_message: 'error' } }] } };
    const first = await updateFlowFromManifest(updateSdk(persistFlowPatch), 'https://example.service-now.com', flowId, eh);
    const sdk = updateSdk(persistFlowPatch, first.processflow);
    await assert.rejects(updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, { ...eh, actions: [{ order: 2, type: 'Log', inputs: { log_message: 'main' } }] }));
    assert.equal(sdk.calls.filter(c => c.options.method !== 'GET').length, 0);
  });

  it('rejects malformed nested error inputs, identities, aliases and ambiguous Catch children before writes', async () => {
    const { updateFlowFromManifest } = await import('../src/flow-create.js');
    for (const manifest of [
      { errorHandling: { actions: [{ type: 'Log', inputs: [] }] } },
      { errorHandling: { actions: [{ type: 'Log', uiUniqueIdentifier: 'bad' }] } },
      { errorHandling: {}, errorHandler: {} },
    ]) {
      const sdk = updateSdk(persistFlowPatch);
      await assert.rejects(updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, manifest));
      assert.equal(sdk.calls.filter(c => c.options.method !== 'GET').length, 0);
    }
    const first = await updateFlowFromManifest(updateSdk(persistFlowPatch), 'https://example.service-now.com', flowId, { errorHandling: { actions: [{ type: 'Log', inputs: { log_message: 'x' } }] } });
    const before = first.processflow;
    before.actionInstances.push({ ...structuredClone(before.actionInstances[1]), id: 'duplicate', uiUniqueIdentifier: 'duplicate' });
    const sdk = updateSdk(persistFlowPatch, before);
    await assert.rejects(updateFlowFromManifest(sdk, 'https://example.service-now.com', flowId, { errorHandling: { actions: [{ type: 'Log' }] } }), /Ambiguous/);
    assert.equal(sdk.calls.filter(c => c.options.method !== 'GET').length, 0);
  });
});


describe('error handling create persistence', () => {
  let createFlowFromManifest;
  before(async () => { ({ createFlowFromManifest } = await import('../src/flow-create.js')); });
  function createSdk(mutate = d => d) {
    const overrides = {};
    const sdk = makeSdk(overrides);
    const request = sdk.request.bind(sdk);
    sdk.request = async (endpoint, options = {}) => {
      const query = options.body && JSON.parse(options.body).query;
      if (query?.includes('flowPatch:')) {
        const patch = readFlowPatch(query);
        const before = createdDefinition();
        before.actionInstances = [];
        overrides.readback = mutate(persistFlowPatch(before, patch));
        overrides.graphql = { data: { global: { snFlowDesigner: { flow: {
          triggerInstances: { inserts: [{ sysId: TRIGGER_ID }] },
          actions: { inserts: patch.actions.insert.map(a => ({ sysId: `db-${a.uiUniqueIdentifier}`, uiUniqueIdentifier: a.uiUniqueIdentifier })) },
          flowLogics: { inserts: (patch.flowLogics?.insert || []).map(l => ({ sysId: `db-${l.uiUniqueIdentifier}`, uiUniqueIdentifier: l.uiUniqueIdentifier })) },
        } } } } };
      }
      return request(endpoint, options);
    };
    return sdk;
  }
  it('verifies Set Flow Variables assignments through public create before Autosave', async () => {
    for (const mutate of [
      d => { delete d.flowLogicInstances[0].flowVariables; return d; },
      d => { d.flowLogicInstances[0].flowVariables[0].value.value = 'wrong'; return d; },
      d => { d.flowLogicInstances[0].flowVariables[0].value.schemaless = true; return d; },
    ]) {
      const sdk = createSdk(mutate);
      let n = 0;
      await assert.rejects(createFlowFromManifest(sdk, 'https://example.service-now.com', { ...manifest, logic: [{ order: 2, type: 'set flow variables', values: { message: '42' } }] }, { ...options, idFactory: () => `generated-${++n}` }));
      assert.equal(sdk.calls.filter(c => c.endpoint?.includes('/versioning/create_version')).length, 0);
    }
    const sdk = createSdk();
    let n = 0;
    const r = await createFlowFromManifest(sdk, 'https://example.service-now.com', { ...manifest, logic: [{ order: 2, type: 'set flow variables', values: { message: '{{step_1.log_message}}' } }] }, { ...options, idFactory: () => `generated-${++n}` });
    assert.equal(r.processflow.flowLogicInstances[0].flowVariables[0].value.value, `{{${r.processflow.actionInstances[0].uiUniqueIdentifier}.log_message}}`);
  });
  it('creates persisted Try/Catch, main/error children and friendly error pills without publishing', async () => {
    const sdk = createSdk();
    let n = 0;
    const result = await createFlowFromManifest(sdk, 'https://example.service-now.com', { ...manifest, errorHandling: { actions: [{ type: 'Log', inputs: { log_message: 'Error {{error.message}}' } }] } }, { ...options, idFactory: () => `generated-${++n}` });
    const [topTry, topCatch] = result.processflow.flowLogicInstances;
    assert.equal(topCatch.connectedTo, topTry.uiUniqueIdentifier);
    assert.equal(result.processflow.actionInstances[0].parent, topTry.uiUniqueIdentifier);
    assert.equal(result.processflow.actionInstances[1].parent, topCatch.uiUniqueIdentifier);
    assert.equal(result.processflow.actionInstances[1].inputs[1].value.value, `Error {{${topCatch.uiUniqueIdentifier}.__status__.message}}`);
    assert.ok(result.version);
    assert.equal(result.lifecycle.published, false);
    assert.ok(!result.lifecycle.deferred.includes('error handling'));
  });
  it('creates inner Try/Catch and parented actions using the same provider-shaped lifecycle', async () => {
    const sdk = createSdk();
    let n = 0;
    const result = await createFlowFromManifest(sdk, 'https://example.service-now.com', { ...manifest, actions: [{ ...manifest.actions[0], order: 3, parentOrder: 2 }, { type: 'Log', order: 5, parentOrder: 4, inputs: { log_message: '{{step_4.__status__.message}}' } }], logic: [{ order: 4, type: 'catch', connectedToOrder: 2 }, { order: 2, type: 'try' }] }, { ...options, idFactory: () => `inner-${++n}` });
    const [topCatch, topTry] = result.processflow.flowLogicInstances;
    assert.equal(topCatch.connectedTo, topTry.uiUniqueIdentifier);
    assert.equal(result.processflow.actionInstances[0].parent, topTry.uiUniqueIdentifier);
    assert.equal(result.processflow.actionInstances[1].parent, topCatch.uiUniqueIdentifier);
    assert.equal(result.lifecycle.published, false);
  });

  it('does not Autosave create when error logic or child payload was dropped or altered', async () => {
    for (const mutate of [d => { d.actionInstances[0].inputs[1].value.schemaless = true; return d; }, d => { d.actionInstances[1].inputs[1].value.schemalessValue = 'evil'; return d; }, d => { d.actionInstances[1].inputs[1].parameter.type = 'integer'; return d; }, d => { d.flowLogicInstances[1].inputs[0].value.schemaless = true; return d; }, d => { d.flowLogicInstances = []; return d; }, d => { d.actionInstances[1].parent = 'wrong'; return d; }, d => { d.flowLogicInstances[1].connectedTo = 'wrong'; return d; }]) {
      const sdk = createSdk(mutate);
      let n = 0;
      await assert.rejects(createFlowFromManifest(sdk, 'https://example.service-now.com', { ...manifest, errorHandling: { actions: [{ type: 'Log', inputs: { log_message: 'error' } }] } }, { ...options, idFactory: () => `generated-${++n}` }), /persist|requested/);
      assert.equal(sdk.calls.filter(c => c.endpoint?.includes('/versioning/create_version')).length, 0);
    }
  });
});

describe('template_value action inputs (#850)', () => {
  const UPDATE_RECORD_ACTION_ID = 'f9d01dd2c31332002841b63b12d3aea1';

  function makeUpdateRecordSdk(savedValuesString) {
    const base = makeSdk();
    const calls = base.calls;
    const origList = base.list.bind(base);
    const origRequest = base.request.bind(base);
    base.list = async (table, params) => {
      if (table === 'sys_hub_action_type_definition') {
        calls.push({ kind: 'list', table, params: String(params) });
        return [{ sys_id: { value: UPDATE_RECORD_ACTION_ID }, name: { value: 'Update Record', display_value: 'Update Record' }, active: { value: 'true' } }];
      }
      return origList(table, params);
    };
    base.request = async (endpoint, opts = {}) => {
      if (opts.method === 'GET' && endpoint.includes(`/action_types/${UPDATE_RECORD_ACTION_ID}`)) {
        calls.push({ kind: 'request', endpoint, options: opts });
        return {
          result: {
            inputs: [
              { id: 'u1', name: 'record', type: 'document_id', mandatory: true },
              { id: 'u2', name: 'table_name', type: 'table_name', mandatory: true },
              { id: 'u3', name: 'values', label: 'Fields', type: 'template_value', mandatory: false },
            ],
          },
        };
      }
      if (opts.method === 'GET' && endpoint.includes(`/api/now/processflow/flow/${FLOW_ID}?`)) {
        calls.push({ kind: 'request', endpoint, options: opts });
        const def = createdDefinition();
        def.labelCacheAsJsonString = JSON.stringify([
          { name: 'Created or Updated_1.current', label: 'Trigger - Created or Updated➛ticket Record', type: 'document_id', base_type: 'document_id' },
          { name: 'Created or Updated_1.table_name', label: 'Trigger - Created or Updated➛Table Name', type: 'table_name', base_type: 'table_name' },
        ]);
        def.actionInstances = [{
          id: 'action-123',
          uiUniqueIdentifier: 'generated-1',
          actionTypeSysId: UPDATE_RECORD_ACTION_ID,
          order: '1',
          inputs: [
            { id: 'u1', name: 'record', children: [], displayField: '', scriptActive: false, parameter: { id: 'u1', name: 'record', type: 'document_id', mandatory: true, attributes: '' }, value: wrapped('{{Created or Updated_1.current}}'), displayValue: wrapped('{{Created or Updated_1.current}}') },
            { id: 'u2', name: 'table_name', children: [], displayField: '', scriptActive: false, parameter: { id: 'u2', name: 'table_name', type: 'table_name', mandatory: true, attributes: '' }, value: wrapped('{{Created or Updated_1.table_name}}'), displayValue: wrapped('{{Created or Updated_1.table_name}}') },
            { id: 'u3', name: 'values', children: [], displayField: '', scriptActive: false, parameter: { id: 'u3', name: 'values', label: 'Fields', type: 'template_value', mandatory: false, attributes: '' }, value: wrapped(savedValuesString), displayValue: wrapped(savedValuesString) },
          ],
        }];
        return { result: def };
      }
      return origRequest(endpoint, opts);
    };
    return base;
  }

  it('encodes object-valued template_value inputs into encoded-query strings during create', async () => {
    const { createFlowFromManifest } = await import('../src/flow-create.js');
    const expected = 'work_notes=Test P1 Incident Flow fired^description=test^^text';
    const sdk = makeUpdateRecordSdk(expected);
    let n = 0;
    const result = await createFlowFromManifest(sdk, 'https://example.service-now.com', {
      ...manifest,
      actions: [{
        type: 'Update Record',
        inputs: {
          record: '{{Created or Updated_1.current}}',
          table_name: '{{Created or Updated_1.table_name}}',
          values: { work_notes: 'Test P1 Incident Flow fired', description: 'test^text' },
        },
      }],
    }, { ...options, idFactory: () => `generated-${++n}` });

    const patchCall = sdk.calls.find(c => c.kind === 'request' && c.endpoint.includes('/api/now/graphql'));
    assert.ok(patchCall, 'expected GraphQL patch call');
    assert.match(patchCall.options.body, /work_notes=Test P1 Incident Flow fired\^description=test\^\^text/);
    assert.equal(result.processflow.actionInstances[0].inputs[2].value.value, expected);
  });

  it('accepts string-valued template_value inputs unchanged during create', async () => {
    const { createFlowFromManifest } = await import('../src/flow-create.js');
    const encoded = 'work_notes=Test P1 Incident Flow fired^description=test text';
    const sdk = makeUpdateRecordSdk(encoded);
    let n = 0;
    const result = await createFlowFromManifest(sdk, 'https://example.service-now.com', {
      ...manifest,
      actions: [{
        type: 'Update Record',
        inputs: {
          record: '{{Created or Updated_1.current}}',
          table_name: '{{Created or Updated_1.table_name}}',
          values: encoded,
        },
      }],
    }, { ...options, idFactory: () => `generated-${++n}` });

    assert.equal(result.processflow.actionInstances[0].inputs[2].value.value, encoded);
  });

  it('rejects invalid template_value inputs before any parent flow write (zero-write rejection)', async () => {
    const { createFlowFromManifest } = await import('../src/flow-create.js');
    const invalidValues = [
      ['work_notes=foo'],
      { work_notes: { nested: true } },
      {},
      123,
    ];
    for (const bad of invalidValues) {
      const sdk = makeUpdateRecordSdk('');
      let n = 0;
      await assert.rejects(createFlowFromManifest(sdk, 'https://example.service-now.com', {
        ...manifest,
        actions: [{
          type: 'Update Record',
          inputs: {
            record: 'inc-1',
            table_name: 'incident',
            values: bad,
          },
        }],
      }, { ...options, idFactory: () => `generated-${++n}` }), error => {
        assert.match(error.message, /template_value/);
        assert.doesNotMatch(error.message, /orphan/i);
        return true;
      });
      const writes = sdk.calls.filter(c => c.kind === 'request' && c.options?.method === 'POST');
      assert.equal(writes.length, 0, `expected zero POST writes for invalid values ${JSON.stringify(bad)}`);
    }
  });
});
