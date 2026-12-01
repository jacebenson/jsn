import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { flowsCmd } from '../src/commands/flows.js';
import { OutputWriter, FormatJSON, FormatStyled } from '../src/output.js';
import { collectCapabilities, mutationPaths } from '../src/capabilities.js';

function commandTree() {
  const commands = [];
  const yargs = {
    command(definition) { commands.push(definition); return this; },
    option() { return this; },
    epilogue() { return this; },
  };
  flowsCmd(fn => fn).builder(yargs);
  return commands;
}

function jsonApp(sdk, { requireInstance = () => {} } = {}) {
  let serialized = '';
  const writer = new Writable({ write(chunk, _encoding, callback) { serialized += chunk.toString(); callback(); } });
  const output = new OutputWriter({ format: FormatJSON, writer, verbose: true });
  return {
    app: {
      sdk,
      output,
      config: {},
      requireInstance,
      ok(data, opts) { this.output.ok(data, opts); },
      getEffectiveInstance: () => 'https://example.service-now.com',
    },
    envelope: () => JSON.parse(serialized),
  };
}

function handler(name) {
  return commandTree().find(command => command.command === name);
}

function styledApp() {
  let text = '';
  const writer = new Writable({ write(chunk, _encoding, callback) { text += chunk.toString(); callback(); } });
  const output = new OutputWriter({ format: 'styled', writer });
  return {
    app: {
      output,
      requireInstance: () => {},
      ok(data, opts) { this.output.ok(data, opts); },
      getEffectiveInstance: () => 'https://example.service-now.com',
    },
    text: () => text,
  };
}

test('flows root summary uses the normal output envelope without a provider call', async () => {
  const { app, envelope } = jsonApp({});
  await flowsCmd(fn => fn).handler({}, app);
  assert.deepEqual(envelope().data.commands, ['schemas', 'catalog-variables [identifier]', 'search <term>', 'list', 'executions', 'show [identifier]', 'status [identifier]', 'settings [identifier]', 'why <identifier>', 'publish [identifier]', 'test [identifier]', 'clone [identifier]', 'create', 'update [identifier]', 'doctor', 'unlock [identifier]', 'delete [identifier]']);
});

test('flows root renders every subcommand in a terminal, not just the summary', async () => {
  const { app, text } = styledApp();
  await flowsCmd(fn => fn).handler({}, app);
  const rendered = text();
  for (const name of ['schemas', 'catalog-variables [identifier]', 'search <term>', 'list', 'executions', 'show [identifier]', 'status [identifier]', 'settings [identifier]', 'why <identifier>', 'publish [identifier]', 'test [identifier]', 'clone [identifier]', 'create', 'update [identifier]', 'doctor', 'unlock [identifier]', 'delete [identifier]']) {
    assert.ok(rendered.includes(name), `terminal output is missing ${name}`);
  }
  assert.match(rendered, /Available subcommands:/);
  assert.match(rendered, /--help/);
});

test('flows schemas returns live trigger catalog and only loads inputs for supported families', async () => {
  const schemaCommand = commandTree().find(command => command.command === 'schemas');
  assert.ok(schemaCommand);
  const supportedId = 'a'.repeat(32), unsupportedId = 'b'.repeat(32);
  const calls = [];
  const { app, envelope } = jsonApp({ list: async table => {
    calls.push(table);
    if (table === 'sys_hub_trigger_definition') return [
      { sys_id: supportedId, name: 'Created', type: 'record_create', active: 'true', category: { value: 'cat', display_value: 'Record' } },
      { sys_id: unsupportedId, name: 'Custom', type: 'future_family', active: 'true', category: { value: 'cat', display_value: 'Record' } },
    ];
    if (table === 'sys_hub_trigger_category') return [{ sys_id: 'cat', name: { value: 'cat', display_value: 'Record' } }];
    if (table === 'sys_hub_trigger_input') return [{ sys_id: 'c'.repeat(32), element: 'table', internal_type: 'table_name', mandatory: 'true', order: '1' }];
    assert.fail(`unexpected table ${table}`);
  } });
  await schemaCommand.handler({}, app);
  const result = envelope().data;
  assert.equal(result.categories[0].triggers[0].supported, true);
  assert.equal(result.categories[0].triggers[0].inputs[0].name, 'table');
  assert.equal(result.categories[0].triggers[0].inputs[0].type, 'table_name');
  assert.equal(result.categories[0].triggers[1].supported, false);
  assert.equal('inputs' in result.categories[0].triggers[1], false);
  assert.match(result.structural_contract, /instance-derived/);
  assert.deepEqual(calls, ['sys_hub_trigger_definition', 'sys_hub_trigger_category', 'sys_hub_trigger_input']);
});

function leaseSdk(id, { statuses, deleteResult = { deleteSuccess: true, id } }) {
  const queries = [];
  let reads = 0;
  return {
    queries,
    sdk: {
      list: async () => [{ sys_id: id }],
      request: async (_url, options) => {
        const { query } = JSON.parse(options.body); queries.push(query);
        if (query.includes('delete:')) return { data: { global: { snFlowDesigner: { safeEdit: { deleteResult } } } } };
        const status = statuses[Math.min(reads++, statuses.length - 1)];
        return { data: { global: { snFlowDesigner: { safeEdit: { status } } } } };
      },
    },
  };
}

test('flows unlock releases a stale session and reports before and after state', async () => {
  const unlock = commandTree().find(command => command.command === 'unlock [identifier]');
  assert.ok(unlock);
  const id = 'a'.repeat(32);
  const { sdk, queries } = leaseSdk(id, { statuses: [{ canUserEdit: true, currentEditor: null }, { canUserEdit: false, currentEditor: null }] });
  const { app, envelope } = jsonApp(sdk);
  await unlock.handler({ identifier: 'My flow', force: true }, app);
  const result = envelope();
  assert.equal(result.ok, true);
  assert.match(result.summary, /Released this user's safe edit session on flow My flow/);
  assert.equal(result.data.before.canUserEdit, true);
  assert.equal(result.data.after.canUserEdit, false);
  assert.equal(result.data.flow.id, id);
  assert.equal(queries.length, 3);
  assert.match(queries[1], /delete:/);
});

test('flows unlock reports a free flow without mutating it', async () => {
  const unlock = commandTree().find(command => command.command === 'unlock [identifier]');
  const id = 'b'.repeat(32);
  const { sdk, queries } = leaseSdk(id, { statuses: [{ canUserEdit: false, currentEditor: null }] });
  const { app, envelope } = jsonApp(sdk);
  await unlock.handler({ identifier: 'Free flow', force: true }, app);
  const result = envelope();
  assert.equal(result.data.released, false);
  assert.match(result.summary, /No safe edit session to release on flow Free flow/);
  assert.equal(queries.length, 1);
});

test('flows unlock never mutates without confirmation in a noninteractive run', async () => {
  const unlock = commandTree().find(command => command.command === 'unlock [identifier]');
  const id = 'c'.repeat(32);
  const { sdk, queries } = leaseSdk(id, { statuses: [{ canUserEdit: true, currentEditor: null }, { canUserEdit: false, currentEditor: null }] });
  const { app } = jsonApp(sdk);
  await assert.rejects(unlock.handler({ identifier: 'My flow', _: ['flows', 'unlock', 'My flow'] }, app), /confirmation/i);
  assert.equal(queries.length, 0);
});

test('flows show handler emits the normal Output envelope and keeps the rendered view for terminals', async () => {
  const show = commandTree().find(command => command.command === 'show [identifier]');
  assert.ok(show);
  const id = 'a524f7ca9fa502100f8b65b23b0a1cdb';
  const inspection = { flow: { name: 'Production flow', active: true, version: '2', type: 'Flow', sysID: 'flow-1' }, version: {}, payload: {
    actionInstances: [{ order: 1, actionType: { fName: 'Get Catalog Variables' }, inputs: [{ name: 'catalog_variables', displayValue: `${id}:item_option_new` }] }],
  }, triggerInstances: [], actionInstances: [], flowLogicInstances: [], subFlowInstances: [], flowInputs: [], flowOutputs: [], flowVariables: [] };
  inspection.catalogRecords = [{ sys_id: id, question_text: 'Permission type' }];
  let serialized = '';
  const writer = new Writable({ write(chunk, _encoding, callback) { serialized += chunk.toString(); callback(); } });
  const output = new OutputWriter({ format: FormatJSON, writer, verbose: true });
  const app = {
    sdk: { inspectFlow: async () => inspection, inspectCustomAction: async () => null },
    output,
    ok(data, opts) { this.output.ok(data, opts); },
    getEffectiveInstance: () => 'https://example.service-now.com',
  };
  await show.handler({ identifier: 'flow-1', depth: 2 }, app);
  const envelope = JSON.parse(serialized);
  assert.equal(envelope.ok, true);
  assert.equal(envelope.summary, 'Flow: Production flow');
  // The rendered ASCII view is a terminal side channel, not data: JSON keeps the
  // fields and drops the tree that every machine consumer had to ignore.
  assert.equal('_formatted' in envelope.data, false);
  // The raw ProcessFlow document duplicates the extracted steps byte for byte,
  // so `show` returns it only on request.
  assert.equal('payload' in envelope.data, false);

  let styled = '';
  const styledWriter = new Writable({ write(chunk, _encoding, callback) { styled += chunk.toString(); callback(); } });
  await show.handler({ identifier: 'flow-1', depth: 2 }, {
    ...app,
    output: new OutputWriter({ format: FormatStyled, writer: styledWriter }),
  });
  assert.match(styled, /Production flow/);
  assert.match(styled, /Permission type/);
});

test('flows show returns the raw ProcessFlow document only with --raw-payload', async () => {
  const show = commandTree().find(command => command.command === 'show [identifier]');
  const inspection = { flow: { name: 'Production flow', active: true, version: '2', type: 'Flow', sysID: 'flow-1' }, version: {}, payload: {
    actionInstances: [{ order: 1, actionType: { fName: 'Log' }, inputs: [{ name: 'log_message', displayValue: 'hi' }] }],
  }, triggerInstances: [], actionInstances: [], flowLogicInstances: [], subFlowInstances: [], flowInputs: [], flowOutputs: [], flowVariables: [] };
  let serialized = '';
  const writer = new Writable({ write(chunk, _encoding, callback) { serialized += chunk.toString(); callback(); } });
  const output = new OutputWriter({ format: FormatJSON, writer });
  const app = {
    sdk: { inspectFlow: async () => inspection, inspectCustomAction: async () => null },
    output,
    ok(data, opts) { this.output.ok(data, opts); },
    getEffectiveInstance: () => 'https://example.service-now.com',
  };
  await show.handler({ identifier: 'flow-1', depth: 2, rawPayload: true }, app);
  const envelope = JSON.parse(serialized);
  assert.equal(envelope.data.payload.actionInstances.length, 1);
});

// The exact command boundary that failed live: a draft whose label cache is the
// JSON string "null" (one trigger, one action) must render, not throw.
test('flows show renders a draft whose label cache is JSON null', async () => {
  const show = commandTree().find(command => command.command === 'show [identifier]');
  const inspection = { flow: { name: 'Draft flow', active: false, version: 'Unset (Assumed V1)', type: 'Flow', sysID: 'flow-null-cache' }, version: {}, payload: {
    labelCacheAsJsonString: 'null',
    triggerInstances: [{ name: 'Created or Updated', type: 'record_create_or_update', triggerType: 'Record', inputs: [{ name: 'table', displayValue: 'ticket' }] }],
    actionInstances: [{ order: 1, actionType: { fName: 'Log' }, inputs: [{ name: 'log_message', displayValue: 'nice!' }] }],
  }, triggerInstances: [], actionInstances: [], flowLogicInstances: [], subFlowInstances: [], flowInputs: [], flowOutputs: [], flowVariables: [] };
  let serialized = '';
  const writer = new Writable({ write(chunk, _encoding, callback) { serialized += chunk.toString(); callback(); } });
  const output = new OutputWriter({ format: FormatJSON, writer, verbose: true });
  const app = {
    sdk: { inspectFlow: async () => inspection, inspectCustomAction: async () => null },
    output,
    ok(data, opts) { this.output.ok(data, opts); },
    getEffectiveInstance: () => 'https://example.service-now.com',
  };
  await show.handler({ identifier: 'flow-null-cache', depth: 2 }, app);
  const envelope = JSON.parse(serialized);
  assert.equal(envelope.ok, true);
  assert.equal('_formatted' in envelope.data, false);

  let styled = '';
  const styledWriter = new Writable({ write(chunk, _encoding, callback) { styled += chunk.toString(); callback(); } });
  await show.handler({ identifier: 'flow-null-cache', depth: 2 }, {
    ...app,
    output: new OutputWriter({ format: FormatStyled, writer: styledWriter }),
  });
  assert.match(styled, /Log/);
  assert.match(styled, /nice!/);
});

test('flows executions --active asks only for the unfinished states sys_flow_context stores', async () => {
  const queries = [];
  const sdk = { list: async (table, params) => { if (table === 'sys_flow_context') queries.push(params.get('sysparm_query')); return []; } };
  const { app, envelope } = jsonApp(sdk);
  await handler('executions').handler({ active: true, limit: 50 }, app);
  assert.deepEqual(queries, ['stateINQUEUED,IN_PROGRESS,CONTINUE_SYNC,WAITING,PAUSED,PAUSED_IN_DEBUG^ORDERBYDESCsys_created_on']);
  assert.equal(envelope().data.query, queries[0]);
});

test('flows list handler emits the normal JSON envelope for an interactive selection', async () => {
  const list = commandTree().find(command => command.command === 'list');
  assert.ok(list);
  const id = 'a524f7ca9fa502100f8b65b23b0a1cdb';
  const inspection = { flow: { name: 'Production flow', active: true, version: '2', type: 'Flow', sysID: 'flow-1' }, version: {}, payload: {
    actionInstances: [{ order: 1, actionType: { fName: 'Get Catalog Variables' }, inputs: [{ name: 'catalog_variables', displayValue: `${id}:item_option_new` }] }],
  }, triggerInstances: [], actionInstances: [], flowLogicInstances: [], subFlowInstances: [], flowInputs: [], flowOutputs: [], flowVariables: [],
    catalogRecords: [{ sys_id: id, question_text: 'Permission type' }] };
  let serialized = '';
  const writer = new Writable({ write(chunk, _encoding, callback) { serialized += chunk.toString(); callback(); } });
  const output = new OutputWriter({ format: FormatJSON, writer, verbose: true });
  const app = {
    sdk: { aggregateCount: async () => 1, list: async () => [], inspectFlow: async () => inspection, inspectCustomAction: async () => null },
    output,
    promptFn: async () => ({ value: { sys_id: 'flow-1', name: 'Production flow' } }),
    requireInstance() {},
    ok(data, opts) { this.output.ok(data, opts); },
    getEffectiveInstance: () => 'https://example.service-now.com',
  };
  await list.handler({ columns: undefined, query: '', limit: 50, depth: 2 }, app);
  const envelope = JSON.parse(serialized);
  assert.deepEqual(Object.keys(envelope), ['ok', 'data', 'summary', 'breadcrumbs']);
  assert.equal(envelope.ok, true);
  assert.equal(envelope.summary, 'Flow: Production flow');
  assert.equal('_formatted' in envelope.data, false);
  assert.equal('catalogRecords' in envelope.data, false);
});

test('publish, status, and doctor handlers require an instance', async () => {
  const cases = [
    ['publish [identifier]', { identifier: 'flow-name' }],
    ['status [identifier]', { identifier: 'flow-name' }],
    ['doctor', {}],
  ];

  for (const [name, argv] of cases) {
    const { app } = jsonApp({
      get: async () => { throw new Error('SDK should not be called'); },
      list: async () => { throw new Error('SDK should not be called'); },
    }, { requireInstance: () => { throw new Error('Instance URL required'); } });
    await assert.rejects(() => handler(name).handler(argv, app), /Instance URL required/);
  }
});

test('flows test is registered as a mutation, offers --record and requires confirmation', async () => {
  const command = handler('test [identifier]');
  assert.ok(command);
  const options = [];
  command.builder({ option(name, definition) { options.push([name, definition]); return this; }, epilogue() { return this; } });
  assert.deepEqual(options.map(([name]) => name), ['record', 'force']);
  assert.equal(collectCapabilities().get('flows').mutationSubcommands.includes('test'), true);

  const previous = process.env.JSN_NO_PROMPTS;
  process.env.JSN_NO_PROMPTS = '1';
  try {
    const { app } = jsonApp({});
    app.config = { activeProfile: 'test', profiles: { test: { skip_confirmations: false } } };
    await assert.rejects(command.handler({ identifier: 'flow-1', record: 'record-1', force: false }, app), error => error.code === 'confirmation_required');
  } finally {
    if (previous === undefined) delete process.env.JSN_NO_PROMPTS;
    else process.env.JSN_NO_PROMPTS = previous;
  }
});

test('flows update is a manifest mutation with confirmation and exact manifest options', async () => {
  const command = handler('update [identifier]');
  assert.ok(command);
  const options = [];
  command.builder({ option(name, definition) { options.push([name, definition]); return this; }, epilogue() { return this; } });
  assert.deepEqual(options.map(([name]) => name), ['data', 'data-file', 'preview', 'force']);
  assert.equal(collectCapabilities().get('flows').mutationSubcommands.includes('update'), true);

  const previous = process.env.JSN_NO_PROMPTS;
  process.env.JSN_NO_PROMPTS = '1';
  try {
    const { app } = jsonApp({});
    app.config = { activeProfile: 'test', profiles: { test: { skip_confirmations: false } } };
    await assert.rejects(command.handler({ identifier: 'flow-1', data: '{}', force: false }, app), error => error.code === 'confirmation_required');
  } finally {
    if (previous === undefined) delete process.env.JSN_NO_PROMPTS;
    else process.env.JSN_NO_PROMPTS = previous;
  }
});

test('flows update preview emits an exact diff without confirmation or mutation', async () => {
  const writes = [];
  const {app, envelope} = jsonApp({
    list: async table => {
      if (table === 'sys_hub_flow') return [{sys_id:'flow-1',name:'Draft',sys_scope:'global',active:false,status:'draft'}];
      throw new Error(`unexpected lookup ${table}`);
    },
    request: async (url, options) => {
      if (options.method !== 'GET') writes.push(url);
      return {result:{data:{triggerInstances:[],actionInstances:[{order:1,actionTypeSysId:'a'.repeat(32),uiUniqueIdentifier:'saved-ui',inputs:[{name:'message',value:'before'}]}]}}};
    },
  });
  await handler('update [identifier]').handler({identifier:'flow-1',data:JSON.stringify({actions:[{order:1,type:'a'.repeat(32),inputs:{message:'after'}}]}),preview:true}, app);
  assert.equal(envelope().data.preview,true);
  assert.deepEqual(envelope().data.changes,[{component:'action',order:1,type:'a'.repeat(32),input:'message',before:'before',after:'after'}]);
  assert.deepEqual(writes,[]);
});

test('publish handler resolves a named flow, declares mutation, and emits JSON', async () => {
  const calls = [];
  let versionReads = 0;
  const oldVersion = { sys_id: 'old-version', type: { value: '4', display_value: 'Activate/Publish' }, flow: { value: 'flow-1', display_value: 'Named flow' } };
  const sdk = {
    baseURL: 'https://example.service-now.com',
    async list(table, params) {
      calls.push(['list', table, Object.fromEntries(params)]);
      if (table === 'sys_hub_flow') return [{ sys_id: 'flow-1', name: 'Named flow', scope: 'scope-1' }];
      if (table === 'sys_hub_flow_version') return versionReads++ === 0 ? [oldVersion] : [{ sys_id: 'version-1', type: { value: '4', display_value: 'Activate/Publish' }, flow: { value: 'flow-1', display_value: 'Named flow' } }, oldVersion];
      return [];
    },
    async request(url, options) {
      calls.push(['request', url, options.method, options.body ? JSON.parse(options.body) : undefined]);
      if (options.method === 'GET') return { result: { data: { flowId: 'flow-1', scope: 'scope-1', triggerInstances: [] } } };
      return { result: { sys_id: 'version-1' } };
    },
    async get() { return { sys_id: 'flow-1', scope: 'scope-1', active: 'true' }; },
  };
  const { app, envelope } = jsonApp(sdk);

  await handler('publish [identifier]').handler({ identifier: 'flow-name', action: false, force: true }, app);

  assert.deepEqual(calls[0], ['list', 'sys_hub_flow', {
    sysparm_query: 'name=flow-name',
    sysparm_limit: '2',
    sysparm_display_value: 'all',
  }]);
  assert.equal(calls[1][1], 'https://example.service-now.com/api/now/processflow/flow/flow-1?sysparm_transaction_scope=scope-1');
  assert.equal(calls[2][1], 'https://example.service-now.com/api/now/processflow/flow/flow-1/snapshot');
  const versionRequest = calls.find(call => call[0] === 'request' && call[2] === 'POST' && call[1].includes('/versioning/create_version'));
  assert.equal(versionRequest[1], 'https://example.service-now.com/api/now/processflow/versioning/create_version?sysparm_transaction_scope=scope-1');
  assert.deepEqual(versionRequest[3], { item_sys_id: 'flow-1', type: 'Activate/Publish', annotation: 'JSN flow publish', favorite: false });
  assert.ok(mutationPaths(collectCapabilities()).some(path =>
    path.length === 2 && path[0] === 'flows' && path[1] === 'publish'));
  const out = envelope();
  assert.equal(out.ok, true);
  assert.equal(out.data.active, true);
  assert.equal(out.data.version.sys_id, 'version-1');
  assert.equal(out.data.version.type.display_value, 'Activate/Publish');
  assert.match(out.summary, /active=true/);
});

test('publish --action skips flow lookup and publishes the supplied action sys_id', async () => {
  let flowLookup = false;
  let published;
  const sdk = {
    baseURL: 'https://example.service-now.com',
    async list(table) {
      if (table === 'sys_hub_flow') flowLookup = true;
      if (table === 'sys_hub_action_type_definition') return [{ sys_id: 'action-1', name: 'Named action' }];
      return [];
    },
    async fetchResponse(_url, options) {
      published = JSON.parse(options.body);
      return { status: 200, async text() { return JSON.stringify({ result: {
        summary: { total: 1, succeeded: 1, failed: 0 }, results: [{ sys_id: 'action-1', status: 'success' }],
      } }); } };
    },
  };
  const { app } = jsonApp(sdk);
  await handler('publish [identifier]').handler({ identifier: 'action-name', action: true, force: true }, app);
  assert.equal(flowLookup, false);
  assert.deepEqual(published.actions, [{ sys_id: 'action-1', active: 'true', state: '' }]);
  assert.deepEqual(published.flows, []);
});

test('status handler resolves the flow and uses flow status SDK seams', async () => {
  const calls = [];
  const sdk = {
    async get(table, identifier) {
      calls.push(['get', table, identifier]);
      return { sys_id: 'flow-1', name: 'Named flow', type: 'flow', master_snapshot: 'snap-1', version: '2', active: 'true' };
    },
    async list(table, params) {
      calls.push(['list', table, Object.fromEntries(params)]);
      if (table === 'sys_hub_flow') return [{ sys_id: 'flow-1', name: 'Named flow' }];
      if (table === 'sys_hub_trigger_instance_v2') return [{ trigger_type: 'service_catalog', trigger_inputs: '' }];
      return [];
    },
  };
  const { app, envelope } = jsonApp(sdk);

  await handler('status [identifier]').handler({ identifier: 'flow-name' }, app);

  assert.deepEqual(calls.map(call => call.slice(0, 3)), [
    ['list', 'sys_hub_flow', calls[0][2]],
    ['get', 'sys_hub_flow', 'flow-1'],
    ['list', 'sys_hub_trigger_instance_v2', calls[2][2]],
  ]);
  assert.equal(calls[0][2].sysparm_query, 'name=flow-name');
  assert.equal(calls[2][2].sysparm_query, 'flow=flow-1');
  const out = envelope();
  assert.equal(out.ok, true);
  assert.equal(out.data.flow.sysID, 'flow-1');
  assert.equal(out.data.ok, true);
});

test('doctor handler uses the SDK health-check tables and emits JSON', async () => {
  const tables = [];
  const sdk = {
    async list(table, params) {
      tables.push([table, Object.fromEntries(params)]);
      if (table === 'sys_ws_definition') return [{ name: 'WFA', base_uri: '/api/now/wfa_fluent', active: 'true' }];
      if (table === 'sys_ws_operation') return [{ name: 'Activate', http_method: 'POST', relative_path: '/activate_flows', active: 'true' }];
      if (table === 'sys_plugins') return [
        { name: 'ServiceNow IDE Platform', active: 'true' },
        { name: 'ServiceNow IDE Runtime Services', active: 'true' },
      ];
      return [];
    },
  };
  const { app, envelope } = jsonApp(sdk);

  await handler('doctor').handler({}, app);

  assert.deepEqual(tables.map(([table]) => table), ['sys_ws_definition', 'sys_ws_operation', 'sys_plugins']);
  assert.equal(tables[0][1].sysparm_query, 'service_id=wfa_fluent');
  assert.equal(tables[1][1].sysparm_query, 'relative_path=/activate_flows');
  const out = envelope();
  assert.equal(out.ok, true);
  assert.equal(out.data.ok, true);
  assert.match(out.summary, /Flow publishing/);
});

test('flows test and publish --action exit 1 when the run fails, and leave a pass alone', async () => {
  const RECORD = '0123456789abcdef0123456789abcdef';
  const flowSdk = (state) => ({
    async list(table) {
      if (table === 'sys_hub_flow') return [{ sys_id: 'f'.repeat(32), name: 'Flow', scope: 'scope-1' }];
      if (table === 'ticket') return [{ sys_id: RECORD }];
      return [];
    },
    async request(_url, options = {}) {
      if (options.method === 'GET') return { result: { data: { triggerInstances: [{ type: 'record_create_or_update', inputs: [{ name: 'table', value: 'ticket' }] }] } } };
      return { result: { context_id: 'context-1', state } };
    },
  });
  const publishSdk = (summary) => ({
    baseURL: 'https://example.service-now.com',
    async list(table) { return table === 'sys_hub_action_type_definition' ? [{ sys_id: 'action-1', name: 'Named action' }] : []; },
    async fetchResponse() {
      return { status: summary.failed ? 422 : 200, async text() { return JSON.stringify({ result: { summary, results: [{ sys_id: 'action-1', status: summary.failed ? 'error' : 'success' }] } }); } };
    },
  });
  const exitCodeOf = async (name, argv, sdk) => {
    const { app } = jsonApp(sdk);
    const previous = process.exitCode;
    try { await handler(name).handler({ force: true, ...argv }, app); return process.exitCode; } finally { process.exitCode = previous; }
  };
  assert.equal(await exitCodeOf('test [identifier]', { identifier: 'Flow', record: RECORD }, flowSdk('failed')), 1);
  assert.equal(await exitCodeOf('test [identifier]', { identifier: 'Flow', record: RECORD }, flowSdk('success')), undefined);
  assert.equal(await exitCodeOf('test [identifier]', { identifier: 'Flow', record: RECORD }, flowSdk('')), undefined);
  assert.equal(await exitCodeOf('publish [identifier]', { identifier: 'action-name', action: true }, publishSdk({ total: 1, succeeded: 0, failed: 1 })), 1);
  assert.equal(await exitCodeOf('publish [identifier]', { identifier: 'action-name', action: true }, publishSdk({ total: 1, succeeded: 1, failed: 0 })), undefined);
});

test('flows update warns explicitly in summary when capture is misrouted while preserving saved flow details', async () => {
  const flowId = 'a'.repeat(32);
  const versionId = 'b'.repeat(32);
  const oldVersionId = 'c'.repeat(32);
  const wrapped = value => ({ schemaless: false, schemalessValue: '', value });
  const baseDef = {
    flowId,
    scope: 'global',
    updated: '2026-11-29 08:00:00',
    triggerInstances: [],
    actionInstances: [{
      id: 'act-1',
      uiUniqueIdentifier: 'ui-1',
      actionTypeSysId: 'action-type-1',
      order: '1',
      inputs: [{ id: 'i1', name: 'log_message', value: wrapped('before'), displayValue: wrapped('before') }],
    }],
    flowLogicInstances: [],
    subFlowInstances: [],
    flowVariables: [],
    flowInputs: [],
    flowOutputs: [],
    inputs: [],
    outputs: [],
    stages: [],
  };
  let patched = false;
  let lease = false;
  let versions = 0;
  const xmlRow = (sysId, setId, setName, ver) => ({
    sys_id: sysId,
    name: { value: `sys_hub_flow_${flowId}`, display_value: `sys_hub_flow_${flowId}` },
    action: 'INSERT_OR_UPDATE',
    update_set: { value: setId, display_value: setName },
    payload: `<record_update><sys_hub_flow action="INSERT_OR_UPDATE"><sys_id>${flowId}</sys_id><version_record>${ver}</version_record></sys_hub_flow></record_update>`,
  });
  const sdk = {
    baseURL: 'https://example.service-now.com',
    async list(table, params) {
      const query = params?.get?.('sysparm_query') || '';
      if (table === 'sys_user') return [{ sys_id: 'u1' }];
      if (table === 'sys_user_preference') return [{ value: 'set-intended' }];
      if (table === 'sys_update_set') return [{ sys_id: 'set-intended', name: 'Intended Set', state: 'in progress' }];
      if (table === 'sys_hub_flow') return [{ sys_id: flowId, name: 'Test flow', sys_scope: 'global', scope: 'global', active: 'false', status: 'draft' }];
      if (table === 'sys_hub_action_type_definition') return [{ sys_id: 'action-type-1', name: 'Log', active: 'true' }];
      if (table === 'sys_hub_flow_version') return versions++ === 0 ? [] : [{ sys_id: versionId, flow: flowId, type: 'Autosave' }];
      if (table === 'sys_update_xml') {
        if (query.startsWith('update_set=set-intended')) return [xmlRow('xml-stale', 'set-intended', 'Intended Set', oldVersionId)];
        if (query === `nameLIKE${flowId}`) return [xmlRow('xml-other', 'set-other', 'Other Set', versionId)];
      }
      return [];
    },
    async request(url, opts = {}) {
      if (url.includes('/concoursepicker/updateset')) return { result: { current: { sysId: 'set-intended', name: 'Intended Set [Global]' } } };
      if (url.includes('/action/action_types/')) return { result: { inputs: [{ id: 'i1', name: 'log_message', type: 'string', mandatory: true }] } };
      if (url.includes(`/processflow/flow/${flowId}?`)) {
        const def = structuredClone(baseDef);
        if (patched) {
          def.actionInstances[0].inputs[0].value = wrapped('after');
          def.actionInstances[0].inputs[0].displayValue = wrapped('after');
        }
        return { result: { data: def } };
      }
      if (url.includes('/versioning/create_version?')) return { result: { sys_id: versionId, type: 'Autosave' } };
      if (url.endsWith('/api/now/graphql')) {
        const q = JSON.parse(opts.body).query;
        if (q.includes('safeEdit(')) {
          if (q.includes('upsert:')) { lease = true; return { data: { global: { snFlowDesigner: { safeEdit: { status: { canUserEdit: true, currentEditor: null, clientFlowStale: false } } } } } }; }
          if (q.includes('delete:')) { lease = false; return { data: { global: { snFlowDesigner: { safeEdit: { deleteResult: { deleteSuccess: true, id: flowId } } } } } }; }
          return { data: { global: { snFlowDesigner: { safeEdit: { status: { canUserEdit: lease, currentEditor: null } } } } } };
        }
        patched = true;
        return { data: { global: { snFlowDesigner: { flow: { triggerInstances: { updates: [] }, actions: { updates: ['ui-1'] } } } } } };
      }
      throw new Error(`unexpected ${url}`);
    },
  };
  const { app, envelope } = jsonApp(sdk);
  await handler('update [identifier]').handler({
    identifier: flowId,
    data: JSON.stringify({ actions: [{ order: 1, type: 'Log', inputs: { log_message: 'after' } }] }),
    force: true,
  }, app);
  const out = envelope();
  assert.equal(out.ok, true);
  assert.equal(out.data.flow.id, flowId);
  assert.equal(out.data.version.sys_id, versionId);
  assert.equal(out.data.update_set_capture.status, 'misrouted');
  assert.match(out.summary, /WARNING: update-set capture misrouted/);
  assert.match(out.summary, /Other Set \(set-other\)/);
});
