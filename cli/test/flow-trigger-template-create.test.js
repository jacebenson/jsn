import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { contextArgs, contextResponse, contextSet } from './helpers/intended-context.js';
import { credentialFixtureArgs } from './helpers/fake-keyring.js';
import { actionTypeId, flowDesignerServer, flowWrites, readCondition, sysId } from './helpers/flow-designer-server.js';
import { resolvePillBinding } from '../src/flow-create.js';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));

const TEMPLATE_ID = '11111111111111111111111111111111';
const PUBLISHED_TRIGGER_ID = '22222222222222222222222222222222';
const BASE_DEF_ID = '798916a0c31322002841b63b12d3ae7c';
const CREATED_FLOW_ID = '33333333333333333333333333333333';
const CREATED_TRIGGER_ID = '44444444444444444444444444444444';
const ACTION_TYPE_ID = '77777777777777777777777777777777';
const ACTION_ID = '88888888888888888888888888888888';
const ACTION_UI_ID = '99999999-9999-4999-8999-999999999999';
const ACTION_INPUT_ID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const ACTION_INPUT_PARAMETER = {
  id: ACTION_INPUT_ID,
  name: 'approval_reason',
  label: 'Approval Reason',
  type: 'string',
  type_label: 'String',
  maxsize: 160,
  order: 2,
  mandatory: false,
  attributes: { uiTypeLabel: 'String', element_mapping_provider: 'com.glide.flow_design.action.data.FlowDesignVariableMapper', uiType: 'string', uiUniqueId: '62b6908d-df0b-4835-ace0-e615e5d6c513' },
};

const TEMPLATE_TRIGGER_VALUES = [
  {
    name: 'table',
    label: 'Table',
    type: 'table_name',
    displayValue: 'Incident',
    value: 'incident',
  },
  {
    name: 'condition',
    label: 'Condition',
    type: 'conditions',
    displayValue: 'active=true',
    value: 'active=true',
  },
];

function fixtureServer({ published = true, withAction = false } = {}) {
  const requests = [];
  let savedTrigger = null;
  let savedAction = null;
  let savedVariables = [];
  let versionCreated = false;

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url, 'http://localhost');
    requests.push({ method: req.method, pathname: url.pathname, query: url.search, body: bodyText });

    let response = contextResponse(url) || { result: [] };

    if (url.pathname === '/api/now/table/sys_hub_trigger_template' && req.method === 'GET') {
      response = {
        result: [{ sys_id: TEMPLATE_ID, name: 'Active Incident Created' }],
      };
    } else if (url.pathname === '/api/now/table/sys_hub_action_type_definition' && req.method === 'GET') {
      response = { result: withAction ? [{ sys_id: ACTION_TYPE_ID, name: 'Ask For Approval', f_name: 'Ask For Approval', active: 'true' }] : [] };
    } else if (url.pathname === `/api/now/processflow/action/action_types/${ACTION_TYPE_ID}` && req.method === 'GET') {
      response = { result: { id: ACTION_TYPE_ID, name: 'Ask For Approval', inputs: [{ id: ACTION_INPUT_ID, name: 'approval_reason', ...ACTION_INPUT_PARAMETER }] } };
    } else if (url.pathname === `/api/now/hub/trigger/${TEMPLATE_ID}` && req.method === 'GET') {
      response = {
        result: {
          data: {
            id: TEMPLATE_ID,
            name: 'Active Incident Created',
            type: 'record_create',
            state: published ? 'published' : 'draft',
            publishedTriggerId: published ? PUBLISHED_TRIGGER_ID : '',
            triggerDefinition: BASE_DEF_ID,
            triggerValues: TEMPLATE_TRIGGER_VALUES,
            category: 'Record',
          },
        },
      };
    } else if (url.pathname === '/api/now/table/sys_hub_trigger_output' && req.method === 'GET') {
      response = {
        result: [
          { element: 'current', label: 'Incident Record', internal_type: 'document_id', active: 'true' },
        ],
      };
    } else if (url.pathname === '/api/now/processflow/flow' && req.method === 'POST') {
      response = {
        result: {
          data: {
            id: CREATED_FLOW_ID,
            sys_id: CREATED_FLOW_ID,
            name: 'Template Triggered Flow',
          },
        },
      };
    } else if (url.pathname === '/api/now/graphql' && req.method === 'POST') {
      if (withAction) {
        const actionInsert = JSON.parse(bodyText).query.match(/actions: \{insert: \[\{[^\]]*?uiUniqueIdentifier: "([^"]+)"/s);
        savedAction = {
          id: ACTION_ID,
          sysId: ACTION_ID,
          uiUniqueIdentifier: actionInsert?.[1] || ACTION_UI_ID,
          order: '1',
          actionTypeSysId: ACTION_TYPE_ID,
          inputs: [{
            id: ACTION_INPUT_ID,
            name: 'approval_reason',
            value: 'Catalog request fixture needs approval',
            displayValue: 'Catalog request fixture needs approval',
            children: [],
            parameter: {
              ...ACTION_INPUT_PARAMETER,
              // Provider readback serializes attributes in a different map order.
              attributes: { uiType: 'string', uiTypeLabel: 'String', element_mapping_provider: 'com.glide.flow_design.action.data.FlowDesignVariableMapper', uiUniqueId: '62b6908d-df0b-4835-ace0-e615e5d6c513' },
            },
            displayField: '',
            scriptActive: false,
          }],
        };
      }
      if (bodyText.includes('flowVariables: {insert:')) {
        savedVariables = [{ name: 'counter', label: 'Counter', type: 'integer', order: 1 }];
      }
      savedTrigger = {
        id: CREATED_TRIGGER_ID,
        sysId: CREATED_TRIGGER_ID,
        name: 'Active Incident Created',
        type: 'record_create',
        triggerType: 'Record',
        triggerDefinitionId: TEMPLATE_ID,
        publishedVersion: PUBLISHED_TRIGGER_ID,
        metadata: '{}',
        inputs: TEMPLATE_TRIGGER_VALUES.map(tv => ({
          name: tv.name,
          value: { schemaless: false, schemalessValue: '', value: tv.value },
          displayValue: { schemaless: false, schemalessValue: '', value: tv.displayValue },
        })),
      };
      response = {
        data: {
          global: {
            snFlowDesigner: {
              flow: {
                triggerInstances: { inserts: [{ sysId: CREATED_TRIGGER_ID }], updates: [] },
                actions: { inserts: savedAction ? [{ sysId: ACTION_ID, uiUniqueIdentifier: savedAction.uiUniqueIdentifier }] : [] },
              },
            },
          },
        },
      };
    } else if (url.pathname === `/api/now/processflow/flow/${CREATED_FLOW_ID}` && req.method === 'GET') {
      response = {
        result: {
          data: {
            flowId: CREATED_FLOW_ID,
            id: CREATED_FLOW_ID,
            name: 'Template Triggered Flow',
            triggerInstances: savedTrigger ? [savedTrigger] : [],
            actionInstances: savedAction ? [savedAction] : [],
            flowLogicInstances: [],
            subFlowInstances: [],
            flowVariables: savedVariables,
            stages: {},
            labelCacheAsJsonString: '[]',
          },
        },
      };
    } else if (url.pathname.includes('/version') && req.method === 'POST') {
      versionCreated = true;
      response = { result: { data: { sys_id: '55555555555555555555555555555555', type: 'Autosave' } } };
    } else if (url.pathname === '/api/now/table/sys_hub_flow_version' && req.method === 'GET') {
      response = {
        result: versionCreated
          ? [{ sys_id: '55555555555555555555555555555555', type: 'Autosave', flow: CREATED_FLOW_ID }]
          : [],
      };
    } else if (url.pathname === '/api/now/table/sys_update_xml' && req.method === 'GET') {
      response = {
        result: versionCreated
          ? [{
            sys_id: '66666666666666666666666666666666',
            name: `sys_hub_flow_${CREATED_FLOW_ID}`,
            target_name: 'Template Triggered Flow',
            type: 'Flow',
            update_set: { value: contextSet, display_value: 'Fixture' },
            payload: `<record_update><sys_hub_flow><sys_id>${CREATED_FLOW_ID}</sys_id><version_record>55555555555555555555555555555555</version_record></sys_hub_flow></record_update>`,
          }]
          : [],
      };
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(response));
  });

  return { server, requests };
}

// Most commands run in-process like helpers/yaml-workflow-mock.js; `real` keeps
// selected bin/jsn.js subprocess wiring and exit checks.
let buildCLI;

async function withCli({ server, requests, state }, operation, { readOnly = false, real = false } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'jsn-flow-tpl-'));
  const savedEnv = new Map();
  const savedArgv = process.argv;
  const remember = key => { if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]); };
  const setEnv = (key, value) => {
    remember(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const configDir = path.join(directory, 'config');
    await fs.mkdir(path.join(configDir, 'servicenow'), { recursive: true });
    await fs.writeFile(path.join(configDir, 'servicenow/config.json'), JSON.stringify({
      default_profile: 'fixture',
      profiles: {
        fixture: {
          instance_url: `http://127.0.0.1:${server.address().port}`,
          auth_method: 'basic',
          read_only: readOnly,
        },
      },
    }));
    const fixtureEnv = {
      HOME: directory,
      XDG_CONFIG_HOME: configDir,
      XDG_CACHE_HOME: configDir,
      JSN_DATA_HOME: path.join(directory, 'data'),
      JSN_NO_HEADER: '1',
      JSN_NO_PROMPTS: '1',
      JSN_NO_VERSION_CHECK: '1',
      JSN_NO_SKILL_CHECK: '1',
      SN_USERNAME: 'fixture',
      SN_PASSWORD: 'synthetic-fixture-only',
    };
    let env;
    let cliInstance;
    let activeOut = null;
    let activeErr = null;
    if (real) {
      env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(SN_|SERVICENOW_|JSN_|XDG_)/i.test(key)));
      Object.assign(env, fixtureEnv);
    } else {
      for (const key of Object.keys(process.env)) if (/^(SN_|SERVICENOW_|JSN_|XDG_)/i.test(key)) setEnv(key, undefined);
      for (const [key, value] of Object.entries(fixtureEnv)) setEnv(key, value);
      process.argv = ['node', 'jsn'];
      buildCLI ??= (await import('../src/cli.js')).buildCLI;
      cliInstance = buildCLI();
      cliInstance.middlewares.splice(1, 0, argv => {
        // One app serves every run; reset the writer and format between in-process commands.
        Object.assign(argv.app.output, {
          writer: activeOut, errorWriter: activeErr, format: 'auto', jqFilter: '',
          outFile: '', outSaved: false, fullRequested: false, verbose: false, raw: false,
        });
      });
    }
    const run = async (...args) => {
      requests.length = 0;
      if (real) {
        try {
          return { code: 0, ...await exec(process.execPath, [...credentialFixtureArgs, cli, ...contextArgs, 'flows', ...args], { env, timeout: 20000 }) };
        } catch (error) {
          return { code: error.code, stdout: error.stdout || '', stderr: error.stderr || '' };
        }
      }
      const fullArgs = [...contextArgs, 'flows', ...args];
      process.argv = ['node', 'jsn', ...fullArgs];
      cliInstance.args = fullArgs;
      const out = [];
      const err = [];
      const directOut = [];
      const directErr = [];
      const previousExit = process.exitCode;
      process.exitCode = undefined;
      activeOut = { write: chunk => { out.push(String(chunk)); return true; } };
      activeErr = { write: chunk => { err.push(String(chunk)); return true; } };
      const stdoutWrite = process.stdout.write;
      const stderrWrite = process.stderr.write;
      const realExit = process.exit;
      const exitSentinel = { exited: true, code: 0 };
      process.stdout.write = chunk => { directOut.push(String(chunk)); return true; };
      process.stderr.write = chunk => { directErr.push(String(chunk)); return true; };
      process.exit = code => { throw Object.assign(new Error('cli exited'), exitSentinel, { code }); };
      let code;
      try {
        await cliInstance.parse();
        code = process.exitCode ?? 0;
      } catch (error) {
        if (error?.exited === true && error.message === 'cli exited') code = error.code ?? 0;
        else throw error;
      } finally {
        process.stdout.write = stdoutWrite;
        process.stderr.write = stderrWrite;
        process.exit = realExit;
        activeOut = null;
        activeErr = null;
        process.exitCode = previousExit;
      }
      return {
        code,
        stdout: out.join('') + directOut.join(''),
        stderr: err.join('') + directErr.join(''),
      };
    };
    return await operation(run, { requests, state });
  } finally {
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    process.argv = savedArgv;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  }
}

const runFlowsCreate = (manifest, { published = true, readOnly = false, withAction = false, real = false } = {}) => withCli(fixtureServer({ published, withAction }),
  async (run, { requests }) => ({ result: await run('create', '--data', JSON.stringify(manifest), '--json'), requests }), { readOnly, real });

const pills = step => Object.fromEntries(step.inputs.map(input => [input.name, input.value]));

test('flows create accepts runAs system, and refuses an unsupported runAs or a read-only profile with zero writes', async () => {
  const ok = await runFlowsCreate({
    name: 'System Context Flow',
    scope: 'global',
    runAs: 'system',
    trigger: { template: 'Active Incident Created' },
    actions: [],
  }, { real: true });
  assert.equal(ok.result.code, 0, ok.result.stdout + ok.result.stderr);
  const createCall = ok.requests.find(r => r.pathname === '/api/now/processflow/flow' && r.method === 'POST');
  assert.ok(createCall, 'expected flow create request');
  assert.equal(JSON.parse(createCall.body).runAs, 'system');

  const bad = await runFlowsCreate({
    name: 'Bad Context Flow',
    scope: 'global',
    runAs: 'someone',
    trigger: { template: 'Active Incident Created' },
    actions: [],
  });
  assert.notEqual(bad.result.code, 0);
  assert.match(bad.result.stdout + bad.result.stderr, /Unsupported flow runAs/);
  const writes = bad.requests.filter(r => r.method !== 'GET' && r.pathname !== '/angular.do');
  assert.equal(writes.length, 0, 'expected zero write requests');

  const readOnly = await runFlowsCreate({ name: 'Read Only Template Flow', scope: 'global', trigger: { template: 'Active Incident Created' }, actions: [] }, { readOnly: true, real: true });
  assert.notEqual(readOnly.result.code, 0);
  assert.match(readOnly.result.stdout + readOnly.result.stderr, /read-only|read_only/i);
  assert.equal(readOnly.requests.filter(r => r.method !== 'GET').length, 0, 'expected zero write requests');
});

test('flows create resolves a published reusable trigger template and writes flow variables in the same patch', async () => {
  const { result, requests } = await runFlowsCreate({
    name: 'Template Triggered Flow',
    scope: 'global',
    trigger: { template: 'Active Incident Created' },
    actions: [],
    flowVariables: [{ name: 'counter', label: 'Counter', type: 'integer', order: 1 }],
  });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const envelope = JSON.parse(result.stdout);
  assert.equal(envelope.ok, true);
  assert.equal(envelope.data.flow.id, CREATED_FLOW_ID);
  assert.equal(envelope.data.trigger.id, CREATED_TRIGGER_ID);

  const gqlCall = requests.find(r => r.pathname === '/api/now/graphql' && r.method === 'POST');
  assert.ok(gqlCall, 'expected GraphQL flow patch request');
  const gqlBody = JSON.parse(gqlCall.body);
  assert.match(gqlBody.query, new RegExp(`triggerDefinitionId: "${TEMPLATE_ID}"`));
  assert.match(gqlBody.query, new RegExp(`publishedVersion: "${PUBLISHED_TRIGGER_ID}"`));
  assert.match(gqlBody.query, /type: "record_create"/);
  assert.match(gqlBody.query, /name: "table"/);
  assert.match(gqlBody.query, /value: "incident"/);
  assert.match(gqlBody.query, /flowVariables: \{insert: \[/);
  assert.match(gqlBody.query, /name: "counter"/);
  assert.match(gqlBody.query, /type: "integer"/);
  assert.match(gqlBody.query, /flowVariables \{ inserts \{ sysId uiUniqueIdentifier \} \}/);
});

test('flows create accepts provider action parameter attributes read back in a different map order', async () => {
  const { result } = await runFlowsCreate({
    name: 'Approval Action Flow',
    scope: 'global',
    trigger: { template: 'Active Incident Created' },
    actions: [{ order: 1, type: 'Ask For Approval', inputs: { approval_reason: 'Catalog request fixture needs approval' } }],
  }, { withAction: true });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const envelope = JSON.parse(result.stdout);
  assert.equal(envelope.ok, true);
  assert.equal(envelope.data.flow.id, CREATED_FLOW_ID);
  assert.equal(envelope.data.actions.length, 1);
});

test('flows create runs the manifest its help prints, links the steps by identity and releases its edit lock', () => withCli(flowDesignerServer({
  subflows: [{ name: 'Find owner', outputs: [{ name: 'owner', label: 'Owner', type: 'reference' }] }],
  templates: [{ name: 'New incident', type: 'record_create', inputs: { table: 'incident', condition: 'priority=5' } }, { name: 'New mail', type: 'email', inputs: { target_table: 'problem', email_conditions: 'subjectLIKEhelp' } }],
}), async (run, { state }) => {
  const help = (await run('create', '--help')).stdout;
  const example = JSON.parse(help.slice(help.indexOf('{\n'), help.indexOf('\n}\n') + 2));
  const created = await run('create', '--data', JSON.stringify(example), '--json');
  assert.equal(created.code, 0, created.stdout + created.stderr);
  const { data } = JSON.parse(created.stdout);
  assert.deepEqual([data.safe_edit_lease, state.lease], [{ status: 'released' }, null]);
  const flow = state.flows.get(data.flow.id);
  assert.equal(flow.triggerInstances[0].flowSysId, flow.id);
  const [problem, incident] = flow.actionInstances;
  const [condition] = flow.flowLogicInstances;
  assert.equal(pills(incident).values, `parent={{${problem.uiUniqueIdentifier}.record}}`);
  assert.equal(pills(incident).record, '{{Created_1.current}}');
  assert.equal(pills(condition).condition, `{{${problem.uiUniqueIdentifier}.record}}ISNOTEMPTY`);
  assert.equal(incident.parent, condition.uiUniqueIdentifier);
  const cache = JSON.parse(flow.labelCacheAsJsonString);
  assert.deepEqual(cache.find(entry => entry.name === `${problem.uiUniqueIdentifier}.record`).label, '1 - Create Record➛Record');

  const updateHelp = (await run('update', '--help')).stdout;
  const changes = updateHelp.slice(updateHelp.indexOf('{\n'), updateHelp.indexOf('\n}\n') + 2);
  const updated = await run('update', flow.id, '--force', '--json', '--data', changes);
  assert.equal(updated.code, 0, updated.stdout + updated.stderr);
  assert.equal(pills(flow.actionInstances[0]).values, 'short_description=Review {{Created_1.current.number}}');
  assert.deepEqual([flow.actionInstances.length, flow.triggerInstances[0].inputs[1].value, state.lease], [3, 'priority=2', null]);

  // A step is also known by its name, in either spelling, and a subflow's outputs are there for the step after it.
  const named = await run('create', '--json', '--data', JSON.stringify({
    ...example,
    name: 'Named steps',
    actions: [
      { order: 1, type: 'Look Up Record', inputs: { table: 'incident', conditions: null, dont_fail: true } },
      { order: 3, type: 'Send Email', inputs: { ah_subject: '{{Look Up Record_1.Record.number}} {{step_2.owner}}', ah_body: '{{ Look_Up_Record_1.status }}' } },
    ],
    logic: [{ order: 4, type: 'If', condition: '{{step_1.status}}=found^OR{{step_1.Record}}ISNOTEMPTY^EQ' }],
    subflows: [{ order: 2, subflow: 'Find owner' }, { order: 5, subflow: 'Find owner' }],
    errorHandling: { actions: [{ type: 'Create Record', inputs: { table_name: 'problem', values: { description: '{{error.message}} {{Error Handler_1.__status__.message}} {{step_6.__status__.code}} {{step_1.Record}}' } } }, { type: 'Update Record', inputs: { record: '{{Create Record_1.record}}' } }] },
  }));
  assert.equal(named.code, 0, named.stdout + named.stderr);
  const saved = state.flows.get(JSON.parse(named.stdout).data.flow.id);
  const [lookup, email, logged, linked] = saved.actionInstances;
  assert.equal(pills(email).ah_subject, `{{${lookup.uiUniqueIdentifier}.Record.number}} {{${saved.subFlowInstances[0].uiUniqueIdentifier}.owner}}`);
  assert.equal(pills(email).ah_body, `{{${lookup.uiUniqueIdentifier}.status}}`);
  const block = name => saved.flowLogicInstances.find(step => step.name === name).uiUniqueIdentifier;
  const handler = block('Top Level Catch');
  assert.equal(pills(logged).values, `description={{${handler}.__status__.message}} {{${handler}.__status__.message}} {{${handler}.__status__.code}} {{${lookup.uiUniqueIdentifier}.Record}}`);
  assert.deepEqual([pills(lookup).dont_fail, saved.subFlowInstances.map(step => step.parent)], ['1', [block('Top Level Try'), block('Top Level Try')]]);
  assert.equal(pills(linked).record, `{{${logged.uiUniqueIdentifier}.record}}`);

  // An If compares by its pill's saved type, so a field of a record carries the field's own type and not the record's.
  const priority = '{{Created_1.current.priority}}=4';
  const typed = await run('create', '--json', '--data', JSON.stringify({
    ...example,
    name: 'Typed',
    actions: [{ order: 1, type: 'Look Up Records', inputs: { table: 'problem' } }, { order: 4, parentOrder: 3, type: 'Send Email', inputs: { ah_subject: '{{Created_1.current.caller_id.name}} {{step_2.item.short_description}} {{Created_1.current.no_such}}' } }],
    logic: [{ order: 2, type: 'For Each', inputs: { items: '{{step_1.Records}}' } }, { order: 3, parentOrder: 2, type: 'If', condition: priority }],
  }));
  assert.equal(typed.code, 0, typed.stdout + typed.stderr);
  const typedFlow = [...state.flows.values()].find(candidate => candidate.name === 'Typed');
  const entries = Object.fromEntries(JSON.parse(typedFlow.labelCacheAsJsonString).map(entry => [entry.name.split('.').slice(1).join('.'), [entry.type, entry.base_type, entry.label.split('➛').slice(1).join('➛')]]));
  assert.deepEqual([entries['current.priority'], entries['current.caller_id.name'], entries['item.short_description'], entries['current.no_such'][0]], [['choice', 'choice', 'Record➛Priority'], ['string', 'string', 'Record➛Caller➛Name'], ['string', 'string', 'Record➛Short description'], 'string']);

  // A handler can be made switched off.
  const off = await run('create', '--json', '--data', JSON.stringify({ ...example, name: 'Off', trigger: { ...example.trigger, table: 'task' }, actions: [example.actions[0]], logic: [{ order: 2, type: 'Try' }, { order: 3, type: 'Catch', connectedToOrder: 2, inputs: { enabled: false } }] }));
  assert.equal(off.code, 0, off.stdout + off.stderr);
  const offFlow = [...state.flows.values()].find(candidate => candidate.name === 'Off');
  assert.equal(pills(offFlow.flowLogicInstances[1]).enabled, '0');

  // A record trigger that leaves out the tables extending its own says so after create and update, and in show; a table nothing extends says nothing.
  const reach = 'Records in the 2 tables that extend task will not start this flow, because its trigger has run_on_extended off.';
  assert.deepEqual([data.child_tables, JSON.parse(updated.stdout).data.child_tables], [undefined, undefined]);
  assert.deepEqual(JSON.parse(off.stdout).data.child_tables, { table: 'task', count: 2, message: `${reach} To include them: jsn flows update ${offFlow.id} --data '{"trigger":{"inputs":{"run_on_extended":"true"}}}'` });
  const edited = await run('update', offFlow.id, '--force', '--styled', '--data', '{"trigger":{"condition":"priority=3"}}');
  assert.ok(edited.stdout.includes(reach), edited.stdout + edited.stderr);
  assert.ok((await run('show', offFlow.id, '--styled')).stdout.includes(reach));
  offFlow.triggerInstances[0].inputs.push({ name: 'run_on_extended', value: 'true' });
  const shown = await run('show', offFlow.id, '--json');
  assert.deepEqual([shown.code, JSON.parse(shown.stdout).data.child_tables, JSON.parse(shown.stdout).data.run_as], [0, undefined, 'user'], shown.stderr);

  // A trigger condition joins terms with ^ and ^OR, may close with ^EQ, and takes a change operator where records are updated. The flow holds it as written.
  for (const [name, trigger] of Object.entries({
    Updated: { type: 'record_update', table: 'incident', condition: 'priority=1^ORpriority=2^stateCHANGESTO6^variables.4d288a4fbd43af0346de3cabd81b08f3=5^short_descriptionLIKEsearch and rescue=yes^EQ' },
    Either: { type: 'record_create_or_update', inputs: { table: 'incident', condition: 'stateCHANGESTOIN_PROGRESS' } },
    Every: { type: 'record_create', table: 'incident', condition: '^EQ' },
    Mail: { type: 'email', condition: 'subjectLIKEorder^bodyLIKEurgent' },
    Shared: { template: 'New incident', condition: 'priority=1^ORpriority=2' },
    Inbox: { template: 'New mail', table: 'incident', condition: 'subjectLIKEorder' },
  })) {
    const result = await run('create', '--json', '--data', JSON.stringify({ name, scope: 'global', trigger, actions: [] }));
    assert.equal(result.code, 0, `${name} ${result.stdout}${result.stderr}`);
    const { inputs } = [...state.flows.values()].find(candidate => candidate.name === name).triggerInstances[0];
    assert.deepEqual([trigger.table && inputs[0].value, inputs.at(-1).value], [trigger.table, trigger.condition ?? trigger.inputs.condition]);
  }
}));

test('flows create refuses what will not resolve before any write and says what would', async () => {
  const twin = { sys_id: sysId('second email'), name: 'Send Email', internal_name: 'send_email', sys_scope: { value: 'x', display_value: 'Mail app' }, active: 'true' };
  const trigger = { type: 'record_create', table: 'incident' };
  const create = { order: 1, type: 'Create Record', inputs: { table_name: 'problem' } };
  const condition = '{{step_1.record}}ISNOTEMPTY';
  const using = value => [create, { order: 2, type: 'Update Record', inputs: { record: value } }];
  const when = condition => ({ actions: [create], logic: [{ order: 2, type: 'If', condition }] });
  const cases = [
    [{ actions: using('{{step_1.recrod}}') }, /Data pill \{\{step_1\.recrod}} does not resolve: step 1 \(Create Record\) has no output "recrod"\. It has: \{\{step_1\.record}}, \{\{step_1\.table_name}}\. No content write attempted/],
    [{ actions: using('{{step_7.record}}') }, /no step has order 7\. Pills that do: \{\{Created_1\.current}}, \{\{Created_1\.table_name}}, \{\{step_1\.record}}/],
    [{ actions: [create, { order: 3, type: 'Update Record', inputs: { record: '{{step_2.record}}' } }], logic: [{ order: 2, type: 'If', condition: '{{step_1.record}}ISNOTEMPTY' }] }, /\{\{step_2\.record}} does not resolve: step 2 \(If\) has no output "record"\. Pills that do: \{\{Created_1\.current}}/],
    [{ actions: [create], errorHandling: { actions: [{ type: 'Create Record', inputs: { table_name: 'problem' } }, { type: 'Update Record', inputs: { record: '{{Create Record_1.record}}' } }] } }, /names 2 steps.*\{\{step_1\.record}} or \{\{step_3\.record}}/],
    [{ actions: using('{{trigger.current}}') }, /no step or trigger is called "trigger"/],
    [{ actions: [create, { ...create, order: 2 }, { order: 3, type: 'Update Record', inputs: { record: '{{Create Record_1.record}}' } }] }, /names 2 steps\. Use the order of the one you mean: \{\{step_1\.record}} or \{\{step_2\.record}}/],
    [when('{{step_1.record}} is empty'), /If at order 2 condition "\{\{step_1\.record}} is empty" will not resolve.*\{\{step_1\.record}}ISNOTEMPTY.*No content write attempted/],
    [when('{{Created_1.current}}.priority=1'), /will not resolve/],
    [when('{{Created_1.current.number}}STARTSWITHINC'), /\{\{Created_1\.current\.number}}STARTSWITHINC.* LIKE, NOT LIKE/],
    [when('{{step_1.record}}ISNOTEMPTY^ORpriority=1'), /will not resolve at "priority=1"/],
    [when("{{step_1.table_name}}=='problem'"), /will not resolve/],
    // An Else goes beside its If. Saved inside it, the flow does not compile when it is published.
    ...['Else', 'Else If'].map(type => [{ actions: [create], logic: [{ order: 2, type: 'If', condition }, { order: 3, type, parentOrder: 2, ...(type === 'Else' ? {} : { condition }) }] }, new RegExp(`${type} at order 3 is inside the If at order 2.*leave parentOrder out\\. No content write attempted`)]),
    [{ actions: [create], logic: [{ order: 2, type: 'If', condition }, { order: 3, type: 'If', condition, parentOrder: 2 }, { order: 4, type: 'Else', parentOrder: 3 }] }, /Else at order 4 is inside the If at order 3.*set parentOrder to 2\. No content write attempted/],
    [{ actions: [create], logic: [{ order: 2, type: 'If', condition }, { order: 3, type: 'Else If', condition }, { order: 4, type: 'Else', parentOrder: 3 }] }, /Else at order 4 is inside the Else If at order 3.*leave parentOrder out/],
    [{ actions: [create], logic: [{ order: 2, type: 'If', condition }, { order: 3, type: 'Else', parentOrder: 2 }, { order: 4, type: 'If', condition, parentOrder: 2 }] }, /Else at order 3 is inside the If at order 2/],
    // Another If in the block takes only the Else straight after it.
    [{ actions: [create], logic: [{ order: 2, type: 'If', condition }, { order: 3, type: 'If', condition, parentOrder: 2 }, { order: 4, type: 'Else', parentOrder: 2 }, { order: 5, type: 'Else', parentOrder: 2 }] }, /Else at order 5 is inside the If at order 2.*leave parentOrder out/],
    [{ actions: [create, { ...create, order: 4, parentOrder: 2 }], logic: [{ order: 2, type: 'If', condition }, { order: 3, type: 'If', condition, parentOrder: 2 }, { order: 5, type: 'Else', parentOrder: 2 }] }, /Else at order 5 is inside the If at order 2.*leave parentOrder out/],
    [{ actions: [create], logic: [{ order: 2, type: 'If', condition }, { order: 3, type: 'Else', parentOrder: 2 }], errorHandling: { actions: [{ type: 'Create Record', inputs: { table_name: 'problem' } }] } }, /Else at order 3 is inside the If at order 2.*leave parentOrder out/],
    [when('{{step_1.table_name}}=problem && {{step_1.record}}ISNOTEMPTY'), /will not resolve/],
    [{ actions: [{ type: 'Send Email' }] }, new RegExp(`names 2 action types.*${actionTypeId('Send Email')} \\(send_email, scope Global\\); ${twin.sys_id} \\(send_email, scope Mail app\\)`)],
    [{ trigger: { type: 'record_create', table: 'incident', inputs: { tabel: 'x' } } }, /Trigger input "tabel" is not declared/],
    [{ trigger: { template: 'Any', type: 'record_create' } }, /either template or type, not both/],
    [{ flowVariables: [{ label: 'Counter', type: 'integer', unknownField: true }] }, /unsupported|requires a non-empty name/i],
    [{ trigger: { ...trigger, type: 'record_update', condition: 'priority=1^stateCHANGES' } }, /not <field><operator><value>: \W+stateCHANGES\W+No content write attempted.*stateVALCHANGES, stateCHANGESFROM1 or stateCHANGESTO6/s],
    [{ trigger: { ...trigger, condition: 'priority=1^OR' } }, /not <field><operator><value>: \W+No content write attempted/],
    [{ trigger: { ...trigger, condition: 'priority = 1' } }, /not <field><operator><value>: \W+priority = 1\W+No content write attempted.*no spaces/s],
    [{ trigger: { ...trigger, condition: 'priority==1' } }, /not <field><operator><value>: \W+priority==1\W+No content write attempted/],
    [{ trigger: { ...trigger, type: 'record_update', condition: 'stateVALCHANGES6' } }, /not <field><operator><value>: \W+stateVALCHANGES6\W+No content write attempted/],
    [{ trigger: { ...trigger, condition: '^' } }, /has no terms that ServiceNow can read\. No content write attempted/],
    ...[' AND ', ' OR ', ' and ', ' or ', '&', '|', ',', '^^', '^^OR', '^^NQ'].map(join => [{ trigger: { ...trigger, condition: `priority=1${join}state=6` } }, /has a second term inside a value.*No content write attempted.*\^OR/s]),
    [{ trigger: { template: 'Every incident', condition: 'priority=2' } }, /Trigger template \W+Every incident\W+ has no input condition; it has table\. No content write attempted/],
    [{ trigger: { template: 'Every incident', inputs: { condition: 'priority=2' } } }, /has no input condition; it has table\./],
    [{ trigger: { template: 'Any table', table: 'incident' } }, /has no input table; it has condition\./],
    [{ trigger: { ...trigger, condition: 'priority=1^stateVALCHANGES' } }, /VALCHANGES needs a trigger that runs on updates, type record_update or record_create_or_update\. No content write attempted/],
    [{ trigger: { type: 'record_create', inputs: { table: 'incident', condition: 'priority=1^bogus=2' } } }, /has the term \W+bogus=2\W+ and incident has no field \W+bogus\W+No content write attempted.*jsn columns list --table incident/s],
    [{ trigger: { ...trigger, condition: 'short_description=denied' } }, /403/],
    [{ trigger: { ...trigger, condition: 'short_description=malformed' } }, /sent no reading of trigger condition \W+short_description=malformed\W+ on incident\. No content write attempted/],
  ];
  const fail = ({ pathname, query }) => pathname.includes('/query_parse/') && ((query.includes('denied') && { status: 403, body: { error: { message: 'no access' } } }) || (query.includes('malformed') && { body: { result: {} } }));
  await withCli(flowDesignerServer({ extraActionTypes: [twin], templates: [{ name: 'Every incident', type: 'record_create', inputs: { table: 'incident' } }, { name: 'Any table', type: 'record_create', inputs: { condition: 'priority=5' } }], fail }), async (run, { requests }) => {
    for (const [part, expected] of cases) {
      const refused = await run('create', '--json', '--data', JSON.stringify({ name: 'Refused', scope: 'global', trigger, actions: [], ...part }));
      assert.notEqual(refused.code, 0, JSON.stringify(part));
      assert.match(refused.stdout + refused.stderr, expected);
      assert.deepEqual(flowWrites(requests), [], JSON.stringify(part));
    }
  });
  const unpublished = await runFlowsCreate({ name: 'Draft Template Flow', scope: 'global', trigger: { template: 'Active Incident Created' }, actions: [] }, { published: false });
  assert.notEqual(unpublished.result.code, 0);
  assert.match(unpublished.result.stdout + unpublished.result.stderr, /not published|publishedTriggerId/i);
  assert.deepEqual(flowWrites(unpublished.requests), []);
  // A saved flow repeats its trigger's outputs as inputs; only a subflow reads them as {{subflow.…}}.
  const saved = type => ({ type, inputs: [{ name: 'current' }], triggerInstances: [], actionInstances: [], flowLogicInstances: [] });
  assert.throws(() => resolvePillBinding(saved('subflow'), 'step_7.record'), /\{\{subflow\.current}}/);
  assert.throws(() => resolvePillBinding(saved('flow'), 'step_7.record'), error => /does not resolve/.test(error.message) && !error.message.includes('subflow'));
});

test('flows create that fails part way removes its draft, or keeps a saved one and prints the delete command', async () => {
  const manifest = JSON.stringify({ name: 'Part way', scope: 'global', trigger: { type: 'record_create', table: 'incident', inputs: { condition: 'priority=1^ORstate=6' } }, actions: [] });
  const id = sysId('flow Part way');
  const isPatch = ({ body }) => body.includes('flowPatch');
  const rejected = { body: { errors: [{ message: 'content rejected' }] } };
  const attempt = (options, check) => withCli(flowDesignerServer(options), async (run, context) => {
    const result = await run('create', '--json', '--data', manifest);
    return check(result.stdout + result.stderr, { ...context, result });
  });
  await attempt({ fail: request => isPatch(request) && rejected }, (text, { result, state }) => {
    assert.notEqual(result.code, 0);
    assert.match(text, /content rejected/);
    assert.match(text, new RegExp(`the draft it made \\(${id}\\) was removed`));
    assert.deepEqual([state.flows.size, state.deleted], [0, [id]]);
  });
  await attempt({ fail: request => (isPatch(request) ? rejected : request.method === 'DELETE' && { status: 403, body: { error: { message: 'wrong scope' } } }) }, (text, { state }) => {
    assert.match(text, new RegExp(`removing it failed.*jsn flows delete ${id}`));
    assert.equal(state.flows.size, 1);
  });
  await attempt({ fail: request => (isPatch(request) ? rejected : request.method === 'DELETE' && { body: {} }) }, text => assert.match(text, /it is still there after a delete request/));
  await attempt({ fail: request => isPatch(request) && { status: 400, body: {} } }, (text, { state }) => assert.deepEqual([state.flows.size, state.deleted], [0, [id]], text));
  // A gateway error leaves the outcome unknown, so nothing is deleted under a save that may still land.
  await attempt({ fail: request => isPatch(request) && { status: 502, body: {} } }, (text, { state }) => {
    assert.match(text, new RegExp(`unknown, so it was kept.*jsn flows delete ${id}`));
    assert.deepEqual([state.deleted, state.flows.size], [[], 1]);
  });
  // A read that fails after the save does not undo it.
  await attempt({ fail: ({ pathname }, state) => pathname.endsWith('/sys_user_preference') && state.lease && { status: 503, body: {} } }, (text, { result, state }) => {
    assert.notEqual(result.code, 0);
    assert.match(text, /saved, so it was kept/);
    assert.deepEqual(state.deleted, []);
  });
  // Once the content is saved the draft is worth keeping; only the lock goes.
  await attempt({ fail: ({ pathname }) => pathname.endsWith('/create_version') && { status: 500, body: { error: { message: 'no version' } } } }, (text, { result, state }) => {
    assert.notEqual(result.code, 0);
    assert.match(text, new RegExp(`saved, so it was kept.*jsn flows delete ${id}`));
    assert.deepEqual([state.deleted, state.flows.size, state.lease], [[], 1, null]);
  });
  // The instance read the condition another way: every term is there, but joined by `and`.
  await attempt({ fail: ({ pathname }, state) => {
    const trigger = pathname.includes('/processflow/flow/') && state.flows.get(id)?.triggerInstances[0];
    if (trigger) trigger.metadata = JSON.stringify({ query_parse: readCondition('incident', 'priority=1^state=6') });
  } }, (text, { result, state }) => {
    assert.notEqual(result.code, 0);
    assert.match(text, /saved, so it was kept.*condition was stored differently from the one asked for: \S*"and":\[\["priority".*, not \S*"or":\[\["priority"/s);
    assert.deepEqual([state.deleted, state.flows.size], [[], 1]);
  });
  // Another person's lock is reported and left alone, and the create still stands.
  await attempt({ patchEditor: 'Another Editor' }, (text, { result, requests, state }) => {
    assert.equal(result.code, 0, text);
    assert.match(JSON.parse(result.stdout).data.safe_edit_lease.warning, /Another Editor has the flow open in Flow Designer; their edit lock was left alone/);
    assert.equal(requests.some(({ body }) => body.includes('delete:')), false);
    assert.equal(state.lease, 'Another Editor');
  });
});

const roundTripFlow = {
  name: 'Round trip', description: 'Keeps its shape', scope: 'global', runAs: 'system',
  trigger: { type: 'record_create', table: 'incident', condition: 'priority=1' },
  flowVariables: [{ name: 'counter', label: 'Counter', type: 'integer' }],
  actions: [
    { order: 1, type: 'Look Up Record', inputs: { table: 'incident', conditions: 'active=true' } },
    { order: 3, type: 'Create Record', parentOrder: 2, inputs: { table_name: 'problem', values: { short_description: 'From {{step_1.Record.number}}' } } },
    { order: 6, type: 'Send Email', inputs: { ah_subject: 'Done' } },
    { order: 7, type: 'Send Email', inputs: { ah_subject: 'Owner {{step_4.owner}}', ah_body: '{{step_3.record}}' } },
  ],
  logic: [
    { order: 2, type: 'If', label: 'Found', condition: '{{step_1.Record}}ISNOTEMPTY' },
    { order: 5, type: 'Set Flow Variables', values: { counter: '1' } },
  ],
  subflows: [{ order: 4, subflow: 'Find owner' }],
};
const withRoundTrip = operation => withCli(flowDesignerServer({ subflows: ['Find owner', 'Other owner'].map(name => ({ name, outputs: [{ name: 'owner', label: 'Owner', type: 'reference' }] })) }), async (run, { requests, state }) => {
  const created = await run('create', '--json', '--data', JSON.stringify(roundTripFlow));
  assert.equal(created.code, 0, created.stdout + created.stderr);
  const exported = await run('export', 'Round trip', '--json');
  assert.equal(exported.code, 0, exported.stdout + exported.stderr);
  const flow = state.flows.get(JSON.parse(created.stdout).data.flow.id);
  const update = async (manifest, ...flags) => {
    requests.length = 0;
    const result = await run('update', 'Round trip', '--json', ...(flags.includes('--preview') ? flags : ['--force', ...flags]), '--data', typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
    return { ...result, text: result.stdout + result.stderr, data: result.code === 0 ? JSON.parse(result.stdout).data : null, writes: flowWrites(requests) };
  };
  return operation({ run, update, flow, exported: exported.stdout, manifest: JSON.parse(exported.stdout).data.manifest, state, requests });
});

test('flows update accepts what flows export prints, writes nothing when it is unchanged and only the differences when it is not', () => withRoundTrip(async ({ run, update, flow, exported, manifest, state, requests }) => {
  const { name, description, runAs, trigger, subflows } = roundTripFlow;
  assert.deepEqual([manifest.name, manifest.description, manifest.runAs, manifest.trigger, manifest.subflows], [name, description, runAs, trigger, subflows]);
  assert.deepEqual([manifest.actions[1].parentOrder, manifest.logic[0].condition, manifest.logic[1].values, manifest.actions[3].inputs.ah_subject], [2, '{{step_1.Record}}ISNOTEMPTY', { counter: '1' }, 'Owner {{step_4.owner}}']);
  const before = structuredClone(flow);
  for (const unchanged of [exported, manifest, JSON.parse(exported).data, { ...manifest, deleteSteps: [] }]) {
    for (const flags of [[], ['--preview']]) {
      const same = await update(unchanged, ...flags);
      assert.equal(same.code, 0, same.text);
      assert.equal(same.data.unchanged, true);
      assert.deepEqual([same.data.changes, same.writes], [[], []]);
    }
  }
  assert.deepEqual(flow, before);

  const step = order => [...flow.actionInstances, ...flow.flowLogicInstances].find(candidate => candidate.order === String(order));
  const edited = structuredClone(manifest);
  edited.actions[0].inputs.conditions = 'active=false';
  edited.actions[3].inputs.ah_subject = 'Number {{step_1.Record.number}}';
  edited.logic[0].condition = '{{step_1.status}}=found';
  edited.logic[0].label = 'Was found';
  edited.trigger.condition = 'priority=2^ORpriority=3^EQ';
  const preview = await update(edited, '--preview');
  assert.equal(preview.code, 0, preview.text);
  assert.deepEqual(preview.writes, []);
  const lookup = step(1).uiUniqueIdentifier;
  const sorted = list => list.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const expected = sorted([
    [1, 'conditions', 'active=true', 'active=false'],
    [2, 'condition', `{{${lookup}.Record}}ISNOTEMPTY`, `{{${lookup}.status}}=found`],
    [2, 'condition_name', 'Found', 'Was found'],
    [7, 'ah_subject', pills(step(7)).ah_subject, `Number {{${lookup}.Record.number}}`],
    [undefined, 'condition', 'priority=1', 'priority=2^ORpriority=3^EQ'],
  ]);
  const ordered = list => sorted(list.map(({ order, input, before: was, after }) => [order, input, was, after]));
  assert.deepEqual(ordered(preview.data.changes), expected);
  const applied = await update(edited);
  assert.equal(applied.code, 0, applied.text);
  assert.deepEqual(ordered(applied.data.changes), expected);
  assert.equal(state.lease, null);
  assert.deepEqual([pills(step(1)).conditions, step(2).name, pills(step(2)).condition, flow.actionInstances.length], ['active=false', 'If: Was found', `{{${lookup}.status}}=found`, 4]);
  assert.ok(JSON.parse(flow.labelCacheAsJsonString).some(entry => entry.name === `${lookup}.status`));
  // The edited manifest is now what the flow holds, so sending it again writes nothing.
  const again = await update(edited);
  assert.deepEqual([again.data?.unchanged, again.writes], [true, []], again.text);

  // Parts an update would refuse still pass unchanged: a trigger condition on a field the table lost, stages and nested steps that share an order.
  const [, nested] = flow.actionInstances;
  flow.triggerInstances[0].inputs.find(input => input.name === 'condition').value = 'priority=1^gone=true';
  flow.actionInstances.push({ ...structuredClone(nested), id: sysId('twin'), uiUniqueIdentifier: 'f0000000-0000-4000-8000-000000000001', parent: '' });
  flow.stages = { one: { stageId: 'f0000000-0000-4000-8000-000000000002', label: 'Open', value: 'open', order: 0, componentIndexes: [0, 1] }, blank: { stageId: 'f0000000-0000-4000-8000-000000000004', label: '', value: '1', order: 2, componentIndexes: [] }, two: { stageId: 'f0000000-0000-4000-8000-000000000003', label: 'Closed', value: 'closed', order: 1, componentIndexes: [] } };
  // An export cannot print a step it does not support, so leaving it out is nobody's choice.
  flow.flowLogicInstances.push({ id: sysId('go back'), uiUniqueIdentifier: 'f0000000-0000-4000-8000-000000000005', order: '30', name: 'Go back to', flowLogicDefinition: { name: 'Go back to' }, inputs: [] });
  const whole = JSON.parse((await run('export', flow.id, '--json')).stdout).data.manifest;
  const kept = await update(whole);
  assert.deepEqual([kept.data?.unchanged, kept.data?.kept_steps, kept.data?.kept_values, kept.writes], [true, undefined, undefined, []], kept.text);
  assert.equal(whole.actions.find(entry => entry.order === 7).inputs.ah_body, `{{${nested.uiUniqueIdentifier}.record}}`);
  whole.actions[2].inputs.table_name = 'incident';
  assert.match((await update(whole)).text, /Order 3 names 2 nested steps/);
  whole.actions[2].inputs.table_name = 'problem';
  flow.actionInstances.pop();
  whole.actions = whole.actions.filter((entry, index, all) => all.findIndex(other => other.order === entry.order) === index);
  whole.stages[0].componentIndexes = [1, 2];
  const staged = await update(whole, '--preview');
  assert.deepEqual(staged.data?.changes.map(({ component, input, after }) => [component, input, after]), [['stage', 'componentIndexes', [1, 2]]], staged.text);
  whole.stages[1].duration = '60';
  assert.match((await update(whole)).text, /does not change the duration of stage "Closed"/);
  delete whole.stages[1].duration;
  whole.stages.push({ label: 'Third', order: 3 });
  assert.match((await update(whole)).text, /Name every existing stage/);
  delete flow.stages.blank;
  const third = await update(whole, '--preview');
  assert.equal(third.data?.changes.length, 2, third.text);

  // Who the flow runs as: settings previews, refuses a value it does not know, then writes only run_as; show and export say it, and the export still goes back unchanged.
  const settings = async (...flags) => {
    const result = await run('settings', flow.id, '--json', ...flags);
    return { code: result.code, text: result.stdout + result.stderr, data: result.code === 0 ? JSON.parse(result.stdout).data : null, writes: flowWrites(requests) };
  };
  const asked = await settings('--run-as', 'user');
  assert.deepEqual([asked.data?.run_as, asked.data?.written, asked.data?.rerun, asked.writes], [{ before: 'system', requested: 'user', published: null, snapshot: null }, false, `jsn flows settings ${flow.id} --expect-scope global --expect-update-set ${'b'.repeat(32)} --run-as user --yes`, []], asked.text);
  for (const refused of [await settings('--run-as', 'someone', '--yes'), await settings('--run-as', 'user', '--action', '--yes')]) {
    assert.match(refused.text, /--run-as must be user or system|--run-as applies to flows and subflows/);
    assert.deepEqual([refused.code !== 0, refused.writes], [true, []]);
  }
  const set = await settings('--run-as', 'user', '--yes');
  assert.deepEqual([set.data?.run_as.after, set.data?.verified, flow.runAs], ['user', true, 'user'], set.text);
  assert.deepEqual(set.writes.map(({ method, pathname, body }) => [method, pathname, JSON.parse(body)]), [['PUT', `/api/now/table/sys_hub_flow/${flow.id}`, { run_as: 'user' }]]);
  assert.match(set.data.run_as.note, /not published, so this takes effect when it is/);
  // A published flow runs its snapshot, which keeps the old value until the flow is published again.
  flow.snapshot = { sys_id: sysId('snapshot'), run_as: 'user' };
  const republish = await run('settings', flow.id, '--run-as', 'system', '--yes', '--styled');
  assert.deepEqual([flow.runAs, republish.stdout.includes('not read back')], ['system', false], republish.stderr);
  assert.ok(republish.stdout.includes(`Run as: the user who started it -> the system user\nThe published flow still runs as the user who started it. Publishing again with no other change keeps that`), republish.stdout);
  const runsAs = JSON.parse((await run('export', flow.id, '--json')).stdout).data;
  assert.deepEqual([runsAs.manifest.runAs, runsAs.flow.run_as], ['system', 'system']);
  const back = await update(runsAs.manifest);
  assert.deepEqual([back.data?.unchanged, back.writes], [true, []], back.text);
  assert.match((await run('show', flow.id, '--styled')).stdout, /Run as: the system user/);

  // Publishing succeeds only when the flow is no longer a draft. The instance answers a flow it cannot compile with 200 and the reason inside `data`, and no version is made of it.
  const publish = async id => {
    const result = await run('publish', id, '--yes', '--json');
    return { code: result.code, text: result.stdout + result.stderr, data: result.code === 0 ? JSON.parse(result.stdout).data : null, writes: flowWrites(requests).map(({ pathname }) => pathname.split('/').at(-1)) };
  };
  const subflow = [...state.flows.values()].find(candidate => candidate.name === 'Find owner');
  for (const [published, endpoint] of [[flow, 'snapshot'], [subflow, 'subflow']]) {
    const good = await publish(published.id);
    assert.deepEqual([good.data?.active, good.data?.snapshot.data.status, good.writes], [true, 'published', [endpoint, 'create_version']], good.text);
  }
  const styled = await run('publish', flow.id, '--yes', '--styled');
  assert.ok(styled.stdout.includes(`Published ${flow.id}; active=true; version=${state.versions.at(-1).sys_id}\n`), styled.stdout + styled.stderr);
  const versions = state.versions.length;
  // The flow is still active from the publish before, so only its status and the reply say this one did nothing.
  flow.status = 'draft';
  flow.flowLogicInstances.push({ id: sysId('nested else'), uiUniqueIdentifier: 'f0000000-0000-4000-8000-000000000006', order: '4', name: 'Else', parent: step(2).uiUniqueIdentifier, flowLogicDefinition: { name: 'Else' }, inputs: [] });
  const uncompiled = await publish(flow.id);
  assert.match(uncompiled.text, /Flow snapshot failed for \w+: Unsupported flowLogic type: ELSE\. Nothing new was published; an earlier published version, if there is one, is unchanged\./);
  assert.deepEqual([uncompiled.code !== 0, uncompiled.writes, state.versions.length], [true, ['snapshot'], versions]);
  // The version published before still runs, so status stays ok and warns that the saved flow is not what runs.
  const status = async (...flags) => { const result = await run('status', subflow.id, ...flags); return result.stdout + result.stderr; };
  const live = JSON.parse(await status('--json'));
  assert.deepEqual([live.data.ok, live.data.checks[0]], [true, { name: 'Published', ok: true, detail: `snapshot ${subflow.snapshot.sys_id}` }]);
  assert.ok(!(await status('--styled')).includes('flows publish'));
  subflow.status = 'draft';
  const draft = JSON.parse(await status('--json'));
  const detail = `snapshot ${subflow.snapshot.sys_id} is the published version, but the saved flow is a draft -- any later changes are not live until it is published`;
  assert.deepEqual([draft.data.ok, draft.data.checks[0]], [true, { name: 'Published', ok: true, warning: true, detail }]);
  const shown = await status('--styled');
  assert.ok(shown.includes(`⚠️ Find owner (subflow)\n  ⚠️ Published: ${detail}\n`) && shown.includes(`jsn flows publish ${subflow.id}`), shown);
  assert.deepEqual(flowWrites(requests), []);
  const record = `sys_user:${'e'.repeat(32)}`;
  const why = await run('why', subflow.id, '--record', record, '--json');
  assert.equal(why.code, 0, why.stdout + why.stderr);
  const whyData = JSON.parse(why.stdout).data;
  assert.deepEqual([whyData.verdict, whyData.reasons[0], whyData.state.checks[0].warning], ['undetermined', `Published: ${detail}; the trigger and condition checked here are the draft's`, true]);
  const whyShown = await run('why', subflow.id, '--record', record, '--styled');
  assert.equal(whyShown.code, 0, whyShown.stdout + whyShown.stderr);
  assert.ok(whyShown.stdout.includes(`    ⚠️ Published: ${detail}\n`), whyShown.stdout);
  assert.deepEqual(flowWrites(requests), []);
  flow.flowLogicInstances.pop();
  const corrected = await publish(flow.id);
  assert.deepEqual([corrected.code, corrected.writes], [0, ['snapshot', 'create_version']], corrected.text);
  Object.defineProperty(flow, 'status', { enumerable: true, get: () => 'draft', set: () => {} });
  const stayed = await publish(flow.id);
  assert.match(stayed.text, /Flow \w+ is still a draft after publishing/);
  assert.deepEqual([stayed.code !== 0, stayed.writes], [true, ['snapshot', 'create_version']]);
}));

test('flows update finds a step by its order or exported name, keeps what is left out, and refuses the rest before any write', () => withRoundTrip(async ({ run, update, state, flow, exported, manifest, requests }) => {
  const step = order => [...flow.actionInstances, ...flow.flowLogicInstances].find(candidate => candidate.order === String(order));
  const applies = async (changes, check) => {
    const result = await update(changes);
    assert.equal(result.code, 0, `${JSON.stringify(changes)} ${result.text}`);
    check(result);
  };
  await applies({ actions: [{ order: 7, inputs: { ah_subject: 'By order' } }] }, ({ data }) => assert.deepEqual([pills(step(7)).ah_subject, data.kept_steps], ['By order', undefined]));
  await applies({ actions: [{ type: 'look up record', inputs: { table: 'problem' } }] }, () => assert.equal(pills(step(1)).table, 'problem'));
  await applies({ logic: [{ order: 2, condition: '{{Look Up Record_1.status}}=x' }] }, () => assert.equal(pills(step(2)).condition, `{{${step(1).uiUniqueIdentifier}.status}}=x`));
  // A field pill takes the field's own type here too, also where an earlier save gave it the record's.
  const priorityType = () => JSON.parse(flow.labelCacheAsJsonString).find(entry => entry.name === 'Created_1.current.priority').type;
  await applies({ logic: [{ order: 2, condition: '{{Created_1.current.priority}}=4' }] }, () => assert.equal(priorityType(), 'choice'));
  flow.labelCacheAsJsonString = flow.labelCacheAsJsonString.replaceAll('"choice"', '"document_id"');
  assert.equal(priorityType(), 'document_id');
  await applies({ logic: [{ order: 2, condition: '{{Created_1.current.priority}}=3' }] }, () => assert.equal(priorityType(), 'choice'));
  await applies({ logic: [{ type: 'If', label: 'By name' }] }, () => assert.equal(step(2).name, 'If: By name'));

  const { actions, logic, ...rest } = JSON.parse((await run('export', 'Round trip', '--json')).stdout).data.manifest;
  // A whole-flow manifest that leaves steps out keeps them and says so; a new step or variable is added.
  await applies({ ...rest, actions: [actions[0], { order: 8, type: 'Update Record', inputs: { record: '{{step_3.record}}' } }], logic, flowVariables: [...rest.flowVariables, { name: 'total', type: 'integer' }] }, ({ text, data }) => {
    assert.deepEqual(data.kept_steps, [{ order: 3, kind: 'action', name: 'Create Record' }, { order: 6, kind: 'action', name: 'Send Email' }, { order: 7, kind: 'action', name: 'Send Email' }]);
    assert.doesNotMatch(text, /error/i);
    assert.equal(pills(step(8)).record, `{{${step(3).uiUniqueIdentifier}.record}}`);
    assert.deepEqual([flow.actionInstances.length, flow.flowVariables.map(variable => variable.name)], [5, ['counter', 'total']]);
  });
  // Deleting an exported step needs only deleteSteps; its unchanged entry does not bring it back.
  const exportedNow = async () => JSON.parse((await run('export', 'Round trip', '--json')).stdout).data.manifest;
  await applies({ ...await exportedNow(), logic: [], deleteSteps: [8] }, ({ data }) => assert.deepEqual([step(8), data.kept_steps.map(kept => kept.order)], [undefined, [2, 5]]));

  // What an update cannot change in place, it replaces on request.
  await applies({ ...manifest, actions: [], logic: [{ order: 5, type: 'Set Flow Variables', values: { counter: '9' } }], deleteSteps: [5] }, () => assert.match(JSON.stringify(step(5)), /"value":"9"/));

  const body = pills(step(7)).ah_body;
  await applies({ actions: [{ order: 7, type: 'Send Email', inputs: { ah_subject: 'Replaced', ah_body: '{{step_3.record}}' } }], deleteSteps: [7] }, () => assert.deepEqual(pills(step(7)), { ah_subject: 'Replaced', ah_body: body }));

  // Steps that use a replaced step follow it, as a parent and through pills.
  const replacing = await exportedNow();
  replacing.actions[0].inputs.table = 'sc_task';
  replacing.logic[0] = { order: 2, type: 'For Each', inputs: { items: '{{step_1.Record}}' } };
  await applies({ ...replacing, deleteSteps: [1, 2] }, () => {
    assert.deepEqual([pills(step(1)).table, step(2).name, step(3).parent], ['sc_task', 'For Each', step(2).uiUniqueIdentifier]);
    assert.match(pills(step(3)).values, new RegExp(`{{${step(1).uiUniqueIdentifier}\\.Record`));
    assert.equal(flow.actionInstances.length + flow.flowLogicInstances.length, 6);
  });
  await applies(replacing, ({ data, writes }) => assert.deepEqual([data.unchanged, data.kept_values, writes], [true, undefined, []]));
  // A step that uses a replaced one and cannot be changed in place is made again from its untouched entry; one that is only deleted goes.
  await applies({ ...await exportedNow(), logic: [replacing.logic[0], { order: 5, type: 'Set Flow Variables', values: { counter: '{{step_1.status}}' } }], deleteSteps: [2, 5] }, () => {});
  const chained = await exportedNow();
  chained.actions[0].inputs.table = 'task';
  assert.match((await update({ ...chained, deleteSteps: [1] })).text, /changes the values of 5 .*adding 5 to deleteSteps/);
  await applies({ ...chained, deleteSteps: [1, 5] }, () => assert.match(JSON.stringify(step(5)), new RegExp(`{{${step(1).uiUniqueIdentifier}.status`)));
  await applies({ ...await exportedNow(), logic: [{ order: 2, type: 'If', label: 'By name', condition: '{{step_1.status}}=x' }, { order: 5, type: 'Set Flow Variables', values: { counter: '9' } }], deleteSteps: [2, 5] }, () => assert.equal(step(2).name, 'If: By name'));
  // A true or false input is stored as 1 or 0, so either spelling is the same value.
  await applies({ actions: [{ order: 1, inputs: { dont_fail: true } }] }, () => assert.equal(pills(step(1)).dont_fail, '1'));
  await applies({ actions: [{ order: 1, inputs: { dont_fail: 'true' } }] }, ({ data }) => assert.equal(data.unchanged, true));
  // Moves show in the preview and pass the read back.
  await applies({ actions: [{ order: 6, parentOrder: 2 }], subflows: [{ order: 4, parentOrder: 2 }] }, ({ data }) => {
    assert.deepEqual([step(6).parent, data.changes.map(change => [change.order, change.input])], [step(2).uiUniqueIdentifier, [[6, 'parent'], [4, 'parent']]]);
  });

  // A part removed from an export is kept, and the result says so.
  const trimmed = await exportedNow();
  delete trimmed.actions[3].inputs.ah_body;
  delete trimmed.actions[1].parentOrder;
  delete trimmed.logic[0].condition;
  delete trimmed.trigger.condition;
  trimmed.flowVariables.pop();
  assert.match((await run('update', 'Round trip', '--force', '--styled', '--data', JSON.stringify(trimmed))).stdout, /No changes\nKept values the manifest leaves out: step 3 parentOrder/);
  await applies(trimmed, ({ data, writes }) => {
    assert.deepEqual([data.kept_values, writes], [['step 3 parentOrder', 'step 7 ah_body', 'step 2 condition', 'trigger condition', 'flow variable total'], []]);
  });

  const saved = structuredClone(flow);
  const current = await exportedNow();
  const refused = [
    [{ ...current, actions: current.actions.slice(1), deleteSteps: [1] }, /\{\{step_1\.\w+}} does not resolve in flow \w+: no step has order 1\. Pills that do: (?!.*step_1)/],
    [{ deleteSteps: [1] }, /Step 2 If uses step 1 Look Up Record, which deleteSteps removes/],
    [{ ...current, subflows: [{ order: 2, subflow: 'Other owner', insert: true }], logic: [{ ...current.logic[0], label: 'x' }] }, /cannot be combined with logic changes/],
    [{ subflows: [{ order: 4, subflow: sysId('flow Other owner') }] }, /order 4 calls Find owner, not Other owner/],
    [{ logic: [{ order: 5, values: {} }] }, /changes the values of 5 Set Flow Variables/],
    [{ actions: [{ order: 1, inputs: { tabel: '' } }] }, /tabel/],
    [{ actions: [{ type: 'Send Email', inputs: { ah_subject: 'x' } }] }, /"Send Email" is at orders 6, 7; give the order/],
    [{ actions: [{ type: 'Delete Record', inputs: { record: 'x' } }] }, /"Delete Record" is not in this flow, and a new step needs an order\. The flow's steps are 1 Look Up Record, 2 If, 3 Create Record, 4 Find owner/],
    [{ actions: [{ order: 2, inputs: { record: 'x' } }] }, /Action 1 is at order 2, which is 2 If/],
    [{ actions: [{ order: 1, inputs: { table: 'task' } }, { type: 'Look Up Record', inputs: { conditions: 'x=1' } }] }, /Order 1 is given twice/],
    [{ actions: [{ order: 9, inputs: { record: 'x' } }] }, /at order 9, which no step has/],
    [{ actions: [{ order: 1, type: 'Send Email', inputs: { ah_subject: 'x' } }] }, /says order 1 is Send Email, but it is Look Up Record/],
    [{ actions: [{ order: 1, inputs: { tabel: 'x' } }] }, /tabel/],
    [{ actions: [{ order: 7, inputs: { ah_body: '{{step_1.nothing}}' } }] }, /\{\{step_1\.nothing}} does not resolve.*It has: \{\{step_1\.Record}}/],
    [{ logic: [{ order: 2, condition: '{{step_1.status}} is x' }] }, /will not resolve/],
    [{ logic: [{ order: 2, type: 'Else If', label: 'x' }] }, /says order 2 is "Else If", but it is 2 If/],
    [{ logic: [{ order: 2, inputs: { nope: 'x' } }] }, /has no input "nope"; it has condition/],
    [{ logic: [{ order: 8, type: 'Else', parentOrder: 2 }] }, /Else at order 8 is inside the If at order 2.*leave parentOrder out\. No content write attempted/],
    [{ logic: [{ order: 5, values: { counter: '2' } }] }, /changes the values of 5 Set Flow Variables.*deleteSteps/],
    [{ ...manifest, name: 'Renamed' }, /does not change a flow's name \("Round trip" to "Renamed"\)/],
    [{ ...manifest, runAs: 'user' }, /does not change a flow's runAs \("system" to "user"\); change it with jsn flows settings \w{32} --run-as user/],
    [{ flowVariables: [{ name: 'counter', type: 'string' }] }, /"counter" already exists.*type/],
    [{ ...manifest, scope: 'x_other' }, /scope is unknown or differs from verified intended scope/],
    [{ deleteSteps: [40], actions: [{ order: 6, inputs: { ah_subject: 'q' } }] }, /no step 40 to delete/],
    [{ deleteSteps: [2] }, /Step 3 Create Record uses step 2 If.*cannot move a step out to the top level/],
    [{ subflows: [{ order: 4, inputs: { whoo: 'x' } }] }, /order 4 has no input whoo/],
    [{ trigger: { inputs: { condtion: '' } } }, /condtion/],
    [{ trigger: { condition: 'priority=1^stateVALCHANGES' } }, /VALCHANGES needs a trigger that runs on updates.*No content write attempted/],
    [{ trigger: { inputs: { table: '', condition: 'priority=2' } } }, /cannot be checked, because the trigger has no table\. No content write attempted/],
    [{ trigger: { inputs: { condition: 'priority=2^bogus=1' } } }, /incident has no field \W+bogus\W+No content write attempted/],
    [{ trigger: { condition: 'priority=2^OR' } }, /not <field><operator><value>: \W+No content write attempted/],
    ['{}', /must specify trigger/],
  ];
  for (const [changes, expected] of refused) {
    const result = await update(changes);
    assert.notEqual(result.code, 0, JSON.stringify(changes));
    assert.match(result.text, expected);
    assert.deepEqual(result.writes, [], JSON.stringify(changes));
  }
  assert.match((await update({ ...manifest, scope: 'x_other' }, '--preview')).text, /scope does not match the update manifest/);
  assert.match((await update({ trigger: { condition: 'priority=2^OR' } }, '--preview')).text, /not <field><operator><value>: \W+No content write attempted/);
  assert.deepEqual(flow, saved);
  // A trigger saved with no reading of its condition gets one, and a cleared condition leaves nothing to compare.
  const [started] = flow.triggerInstances;
  started.metadata = '{}';
  await applies({ trigger: { condition: 'priority=2^priority!=3' } }, () => assert.equal(JSON.parse(started.metadata).query_parse.predicates[0].subpredicates[0].subpredicates[0].subpredicates.length, 2));
  await applies({ trigger: { condition: '' } }, () => assert.equal(started.inputs.find(input => input.name === 'condition').value, ''));
  // A change to another input leaves the saved condition alone, even one on a field the table lost.
  started.inputs.find(input => input.name === 'condition').value = 'gone=true';
  started.metadata = JSON.stringify({ query_parse: readCondition('incident', 'gone=true') });
  started.inputs.push({ ...started.inputs.at(-1), id: sysId('reach'), name: 'run_on_extended', value: 'false', displayValue: 'false' });
  await applies({ trigger: { inputs: { run_on_extended: 'true' } } }, () => assert.deepEqual(started.inputs.map(input => input.value).slice(-2), ['gone=true', 'true']));
  // One the instance read another way is an error, whatever it holds.
  Object.defineProperty(started, 'metadata', { enumerable: true, configurable: true, get: () => JSON.stringify({ query_parse: readCondition('incident', 'priority=3') }), set() {} });
  assert.match((await update({ trigger: { condition: 'priority=2' } })).text, /condition was stored differently from the one asked for/);
  // A business calendar condition has no table to be checked against, so it is saved as written.
  Object.assign(started, { type: 'recurrence', inputs: [{ ...started.inputs[1], name: 'business_calendar_condition' }] });
  await applies({ trigger: { inputs: { business_calendar_condition: 'typeVALCHANGES' } } }, () => assert.equal(started.inputs[0].value, 'typeVALCHANGES'));

  // An Else beside its If is saved where it was put, also when both are inside another If.
  const branches = [
    { order: 20, type: 'If', condition: '{{step_1.status}}=a' },
    { order: 21, type: 'If', parentOrder: 20, condition: '{{step_1.status}}=b' }, { order: 22, type: 'Else If', parentOrder: 20, condition: '{{step_1.status}}=c' }, { order: 23, type: 'Else', parentOrder: 20 },
    { order: 24, type: 'Else' },
  ];
  await applies({ logic: branches }, () => assert.deepEqual([22, 23, 24].map(order => step(order).parent || ''), [step(20).uiUniqueIdentifier, step(20).uiUniqueIdentifier, '']));
  const inside = await update({ logic: [{ order: 24, type: 'Else', parentOrder: 2 }] });
  assert.match(inside.text, /Else at order 24 is inside the If at order 2.*leave parentOrder out/);
  assert.deepEqual(inside.writes, []);
  // One saved there before still takes an edit to another step.
  Object.assign(step(24), { parent: step(2).uiUniqueIdentifier, parentUiId: step(2).uiUniqueIdentifier });
  await applies({ logic: [{ order: 20, condition: '{{step_1.status}}=d' }] }, () => {});
  // A nested step can be saved with its block's order in front of its own.
  const before = [21, 22].map(order => step(order));
  for (const branch of before) branch.order = `20➛${branch.order}`;
  const after = await update({ deleteSteps: [23], logic: [{ ...branches[3], order: 25 }] }, '--preview');
  assert.equal(after.code, 0, after.text);
  for (const branch of before) branch.order = branch.order.split('➛')[1];
  await applies({ deleteSteps: [20, 21, 22, 23, 24] }, () => {});

  // The same export also makes a second flow, since its pills name steps by order.
  const copy = await run('create', '--json', '--data', exported.replaceAll('"Round trip"', '"Copied"'));
  assert.equal(copy.code, 0, copy.stdout + copy.stderr);
  // Error handling added later takes in the top-level steps that stay, beside an edit, a move or a delete of the same steps.
  const handling = { errorHandling: { actions: [{ type: 'Send Email', inputs: { ah_subject: '{{Error Handler_1.__status__.message}}' } }] } };
  const guard = async (name, changes) => {
    const made = await run('create', '--json', '--data', exported.replaceAll('"Round trip"', `"${name}"`));
    const result = await run('update', name, '--force', '--json', '--data', JSON.stringify({ ...handling, ...changes }));
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const copied = state.flows.get(JSON.parse(made.stdout).data.flow.id);
    const at = key => [...copied.actionInstances, ...copied.flowLogicInstances, ...copied.subFlowInstances].find(entry => entry.order === String(key) || entry.name === key);
    return { at, outer: at('Top Level Try').uiUniqueIdentifier, handler: at('Top Level Catch') };
  };
  const moved = await guard('Moved', { logic: [{ order: 2, condition: '{{step_1.status}}=found' }], subflows: [{ order: 4, parentOrder: 2 }], deleteSteps: [6] });
  assert.deepEqual([1, 2, 4, 6].map(order => moved.at(order)?.parent), [moved.outer, moved.outer, moved.at(2).uiUniqueIdentifier, undefined]);
  // In a flow that has its error handler, the top-level steps are inside the Try at order 0, and an Else goes there too.
  const branched = await guard('Branched', {});
  const under = parentOrder => run('update', 'Branched', '--force', '--json', '--data', JSON.stringify({ logic: [{ order: 30, type: 'If', parentOrder: '0', condition: '{{step_1.status}}=a' }, { order: 31, type: 'Else', parentOrder }] }));
  const nested = await under(30);
  assert.match(nested.stdout + nested.stderr, /Else at order 31 is inside the If at order 30.*set parentOrder to \W+0\W+ No content write attempted/);
  assert.equal(branched.at(30), undefined);
  const beside = await under('0');
  assert.deepEqual([beside.code, branched.at(31)?.parent], [0, branched.outer], beside.stdout + beside.stderr);
  const handled = await guard('Handled', { deleteSteps: [5] });
  assert.deepEqual([handled.at(4).parent, handled.at(5), pills(handled.at(String(Number(handled.handler.order) + 1))).ah_subject], [handled.outer, undefined, `{{${handled.handler.uiUniqueIdentifier}.__status__.message}}`]);
  // Its export is unchanged too, makes a copy with the handler, and switches the handler off.
  const withHandler = JSON.parse((await run('export', 'Handled', '--json')).stdout).data.manifest;
  const again = async changes => {
    const result = await run('update', 'Handled', '--force', '--json', '--data', JSON.stringify(changes));
    assert.equal(result.code, 0, result.stdout + result.stderr);
    return JSON.parse(result.stdout).data;
  };
  assert.equal((await again(withHandler)).unchanged, true);
  const handledCopy = await run('create', '--json', '--data', JSON.stringify({ ...withHandler, name: 'Handled copy' }));
  assert.equal(handledCopy.code, 0, handledCopy.stdout + handledCopy.stderr);
  const switched = enabled => again({ logic: [{ order: Number(handled.handler.order), inputs: { enabled } }] });
  assert.equal((await switched(true)).unchanged, true);
  assert.equal((await switched(false)).changes.length, 1);
  assert.equal(pills(handled.at('Top Level Catch')).enabled, '0');

  // Flow Designer saves its own error handler with no link from the Catch to the Try. The two are still a pair.
  const catchStep = handled.at('Top Level Catch');
  catchStep.connectedTo = '';
  const inCatch = String(Number(catchStep.order) + 1);
  assert.equal((await again({ actions: [{ order: Number(inCatch), inputs: { ah_subject: 'Failed' } }] })).changes.length, 1);
  assert.equal(pills(handled.at(inCatch)).ah_subject, 'Failed');
  assert.equal((await again({ errorHandling: { actions: [{ type: 'Send Email', inputs: { ah_subject: 'Broken' } }] } })).changes.length, 1);
  assert.equal(pills(handled.at(inCatch)).ah_subject, 'Broken');
  await again({ deleteSteps: [7] });
  assert.deepEqual([handled.at(7), handled.at('Top Level Catch').connectedTo], [undefined, '']);
  // Some flows open the same handler with an ordinary Try, at order 0 as well.
  const tryStep = handled.at('Top Level Try');
  const topLevelTry = tryStep.definitionId;
  tryStep.definitionId = '07223332de022010ec58424b73829721';
  assert.equal((await again({ actions: [{ order: Number(inCatch), inputs: { ah_subject: 'Ordinary' } }] })).changes.length, 1);
  assert.equal(pills(handled.at(inCatch)).ah_subject, 'Ordinary');
  tryStep.definitionId = topLevelTry;
  // A Catch linked to something else, or left without its Try, is still refused before any write.
  const refusesEdit = async () => {
    requests.length = 0;
    const result = await run('update', 'Handled', '--force', '--json', '--data', JSON.stringify({ actions: [{ order: Number(inCatch), inputs: { ah_subject: 'Again' } }] }));
    assert.notEqual(result.code, 0, result.stdout);
    assert.match(result.stdout + result.stderr, /Catch must connect to a compatible Try/);
    assert.deepEqual(flowWrites(requests), []);
  };
  catchStep.connectedTo = handled.at(1).uiUniqueIdentifier;
  await refusesEdit();
  catchStep.connectedTo = '';
  const { flowLogicInstances } = [...state.flows.values()].find(candidate => candidate.flowLogicInstances?.includes(catchStep));
  flowLogicInstances.splice(flowLogicInstances.indexOf(tryStep), 1);
  await refusesEdit();
}));
