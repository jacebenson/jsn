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

async function runFlowsCreate(manifest, { published = true, readOnly = false, withAction = false } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'jsn-flow-tpl-'));
  const { server, requests } = fixtureServer({ published, withAction });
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
    let result;
    try {
      result = {
        code: 0,
        ...await exec(
          process.execPath,
          [...credentialFixtureArgs, cli, ...contextArgs, 'flows', 'create', '--data', JSON.stringify(manifest), '--json'],
          { env, timeout: 20000 },
        ),
      };
    } catch (error) {
      result = { code: error.code, stdout: error.stdout || '', stderr: error.stderr || '' };
    }
    return { result, requests };
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  }
}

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

test('flows create refuses an unpublished trigger template with zero writes', async () => {
  const { result, requests } = await runFlowsCreate(
    {
      name: 'Draft Template Flow',
      scope: 'global',
      trigger: { template: 'Active Incident Created' },
      actions: [],
    },
    { published: false },
  );
  assert.notEqual(result.code, 0);
  assert.match(result.stdout + result.stderr, /not published|publishedTriggerId/i);
  const writes = requests.filter(r => r.method !== 'GET' && r.pathname !== '/angular.do');
  assert.equal(writes.length, 0, `expected zero write requests, got ${writes.map(w => `${w.method} ${w.pathname}`).join(', ')}`);
});

test('flows create rejects trigger specifying both template and type with zero writes', async () => {
  const { result, requests } = await runFlowsCreate({
    name: 'Conflicting Trigger Flow',
    scope: 'global',
    trigger: { template: 'Active Incident Created', type: 'record_create' },
    actions: [],
  });
  assert.notEqual(result.code, 0);
  assert.match(result.stdout + result.stderr, /template.*type|not both/i);
  const writes = requests.filter(r => r.method !== 'GET' && r.pathname !== '/angular.do');
  assert.equal(writes.length, 0, 'expected zero write requests');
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

test('flows create refuses a malformed flow variable before any write', async () => {
  const { result, requests } = await runFlowsCreate({
    name: 'Bad Variable Flow',
    scope: 'global',
    trigger: { template: 'Active Incident Created' },
    actions: [],
    flowVariables: [{ label: 'Counter', type: 'integer', unknownField: true }],
  });
  assert.notEqual(result.code, 0);
  assert.match(result.stdout + result.stderr, /unsupported|requires a non-empty name/i);
  const writes = requests.filter(r => r.method !== 'GET' && r.pathname !== '/angular.do');
  assert.equal(writes.length, 0, `expected zero write requests, got ${writes.map(w => `${w.method} ${w.pathname}`).join(', ')}`);
});
