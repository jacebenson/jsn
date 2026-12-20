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
import { actionTypeId, flowDesignerServer, flowWrites, sysId } from './helpers/flow-designer-server.js';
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

async function withCli({ server, requests, state }, operation, { readOnly = false } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'jsn-flow-tpl-'));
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
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(SN_|SERVICENOW_|JSN_|XDG_)/i.test(key)));
    Object.assign(env, {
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
    });
    const run = async (...args) => {
      requests.length = 0;
      try {
        return { code: 0, ...await exec(process.execPath, [...credentialFixtureArgs, cli, ...contextArgs, 'flows', ...args], { env, timeout: 20000 }) };
      } catch (error) {
        return { code: error.code, stdout: error.stdout || '', stderr: error.stderr || '' };
      }
    };
    return await operation(run, { requests, state });
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  }
}

const runFlowsCreate = (manifest, { published = true, readOnly = false, withAction = false } = {}) => withCli(fixtureServer({ published, withAction }),
  async (run, { requests }) => ({ result: await run('create', '--data', JSON.stringify(manifest), '--json'), requests }), { readOnly });

const pills = step => Object.fromEntries(step.inputs.map(input => [input.name, input.value]));

test('flows create accepts runAs system and rejects an unsupported runAs', async () => {
  const ok = await runFlowsCreate({
    name: 'System Context Flow',
    scope: 'global',
    runAs: 'system',
    trigger: { template: 'Active Incident Created' },
    actions: [],
  });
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
});

test('flows create resolves a published reusable trigger template and attaches publishedVersion', async () => {
  const { result, requests } = await runFlowsCreate({
    name: 'Template Triggered Flow',
    scope: 'global',
    trigger: { template: 'Active Incident Created' },
    actions: [],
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
});

test('flows create with trigger template is refused on a read-only profile with zero writes', async () => {
  const { result, requests } = await runFlowsCreate(
    {
      name: 'Read Only Template Flow',
      scope: 'global',
      trigger: { template: 'Active Incident Created' },
      actions: [],
    },
    { readOnly: true },
  );
  assert.notEqual(result.code, 0);
  assert.match(result.stdout + result.stderr, /read-only|read_only/i);
  const writes = requests.filter(r => r.method !== 'GET');
  assert.equal(writes.length, 0, 'expected zero write requests');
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

test('flows create writes flow variables in the creation patch and verifies read-back', async () => {
  const { result, requests } = await runFlowsCreate({
    name: 'Variable Flow',
    scope: 'global',
    trigger: { template: 'Active Incident Created' },
    actions: [],
    flowVariables: [
      { name: 'counter', label: 'Counter', type: 'integer', order: 1 },
    ],
  });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const envelope = JSON.parse(result.stdout);
  assert.equal(envelope.ok, true);
  assert.equal(envelope.data.flow.id, CREATED_FLOW_ID);

  const gqlCall = requests.find(r => r.pathname === '/api/now/graphql' && r.method === 'POST');
  assert.ok(gqlCall, 'expected GraphQL flow patch request');
  const gqlBody = JSON.parse(gqlCall.body);
  assert.match(gqlBody.query, /flowVariables: \{insert: \[/);
  assert.match(gqlBody.query, /name: "counter"/);
  assert.match(gqlBody.query, /type: "integer"/);
  assert.match(gqlBody.query, /flowVariables \{ inserts \{ sysId uiUniqueIdentifier \} \}/);
});

test('flows create runs the manifest its help prints, links the steps by identity and releases its edit lock', () => withCli(flowDesignerServer({
  subflows: [{ name: 'Find owner', outputs: [{ name: 'owner', label: 'Owner', type: 'reference' }] }],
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
  const off = await run('create', '--json', '--data', JSON.stringify({ ...example, name: 'Off', actions: [example.actions[0]], logic: [{ order: 2, type: 'Try' }, { order: 3, type: 'Catch', connectedToOrder: 2, inputs: { enabled: false } }] }));
  assert.equal(off.code, 0, off.stdout + off.stderr);
  assert.equal(pills([...state.flows.values()].find(candidate => candidate.name === 'Off').flowLogicInstances[1]).enabled, '0');
}));

test('flows create refuses what will not resolve before any write and says what would', async () => {
  const twin = { sys_id: sysId('second email'), name: 'Send Email', internal_name: 'send_email', sys_scope: { value: 'x', display_value: 'Mail app' }, active: 'true' };
  const trigger = { type: 'record_create', table: 'incident' };
  const create = { order: 1, type: 'Create Record', inputs: { table_name: 'problem' } };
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
    [when('{{step_1.table_name}}=problem && {{step_1.record}}ISNOTEMPTY'), /will not resolve/],
    [{ actions: [{ type: 'Send Email' }] }, new RegExp(`names 2 action types.*${actionTypeId('Send Email')} \\(send_email, scope Global\\); ${twin.sys_id} \\(send_email, scope Mail app\\)`)],
    [{ trigger: { type: 'record_create', table: 'incident', inputs: { tabel: 'x' } } }, /Trigger input "tabel" is not declared/],
    [{ trigger: { template: 'Any', type: 'record_create' } }, /either template or type, not both/],
    [{ flowVariables: [{ label: 'Counter', type: 'integer', unknownField: true }] }, /unsupported|requires a non-empty name/i],
  ];
  await withCli(flowDesignerServer({ extraActionTypes: [twin] }), async (run, { requests }) => {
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
  const manifest = JSON.stringify({ name: 'Part way', scope: 'global', trigger: { type: 'record_create', table: 'incident' }, actions: [] });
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
  // Another person's lock is reported and left alone, and the create still stands.
  await attempt({ patchEditor: 'Another Editor' }, (text, { result, requests, state }) => {
    assert.equal(result.code, 0, text);
    assert.match(JSON.parse(result.stdout).data.safe_edit_lease.warning, /Another Editor has the flow open in Flow Designer; their edit lock was left alone/);
    assert.equal(requests.some(({ body }) => body.includes('delete:')), false);
    assert.equal(state.lease, 'Another Editor');
  });
});
