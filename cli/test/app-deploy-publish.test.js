// `jsn app deploy` — publishing the flows and actions it just installed (#766).
//
// Install and activation are two verdicts and the tests hold them apart: the
// install tracker can say "installed" while activation reports a flow that
// stayed a draft, and neither may turn into the other. The instance contract is
// the existing publisher (flow-publish.js): this file asserts that the ids sent
// to activate_flows are exactly the packaged flow/action sys_ids, that each
// outcome is named, and that a project with no flows makes no activation call
// at all.
//
// Every case injects a fake transport at the SDK seam (warm session, raw
// request, list, fetchResponse, executeScript). Nothing resolves a hostname.

import test from 'node:test';
import assert from 'node:assert/strict';
import { yargs } from '../src/cli-adapter.js';
import { appCmd } from '../src/commands/app.js';
import { readAppProject } from '../src/app-project.js';
import { recordVerificationFields, scopeVerificationFields } from '../src/app-build-package.js';
import { deployAppPackage } from '../src/app-deploy.js';
import { SDKClient } from '../src/sdk.js';
import { writeAppProject, happyProjectSpec, APP_SYS_ID } from './support/app-project-fixtures.js';

const INSTANCE = 'https://dev00000.service-now.com';
const TRACKER = 'trk1234567890';
const FLOW_A = '1'.repeat(32);
const FLOW_B = '2'.repeat(32);
const ACTION_A = '3'.repeat(32);
const ACTIVATE_PATH = '/api/now/wfa_fluent/activate_flows';

const PACKAGE_APP_YAML = `export default ${JSON.stringify({
  version: 1,
  app: { name: 'Demo App', scope: 'x_1_demo', sys_id: APP_SYS_ID, version: '1.2.3' },
  backend: 'package',
}, null, 2)};\n`;

const FORM_HTML = '<html><form action="/sys_upload.do" method="post">'
  + '<input name="sysparm_ck" type="hidden" value="tok-abc">'
  + '<input type="file" name="attachFile"></form></html>';

/** A project carrying one action and two flows, in that order on disk. */
function designerProject(t) {
  const appYaml = PACKAGE_APP_YAML;
  const records = {
    'sys_hub_action_type_definition/send-email': {
      sys_id: ACTION_A,
      table: 'sys_hub_action_type_definition',
      fields: { name: 'Send Email', active: 'true' },
    },
    'sys_hub_flow/flow-one': {
      sys_id: FLOW_A,
      table: 'sys_hub_flow',
      fields: { name: 'Flow One', active: 'true' },
    },
    'sys_hub_flow/flow-two': {
      sys_id: FLOW_B,
      table: 'sys_hub_flow',
      fields: { name: 'Flow Two', active: 'true' },
    },
  };
  const root = writeAppProject(t, { appYaml, records });
  return readAppProject(root);
}

function projectWithoutDesignerRecords(t) {
  return readAppProject(writeAppProject(t, happyProjectSpec({ appYaml: PACKAGE_APP_YAML })));
}

function rowFromFields(fields) {
  return Object.fromEntries(fields.map(field => [field.name, field.value]));
}

/** What the instance holds when the install went exactly as uploaded. */
function installedInstance(project) {
  const records = {};
  for (const record of project.records) {
    records[`${record.table}/${record.sys_id}`] = rowFromFields(recordVerificationFields(record, project.app));
  }
  return {
    sys_app: rowFromFields(scopeVerificationFields(project)),
    records,
  };
}

/** Mark a designer row published, the way activate_flows leaves it. */
function markPublished(instance, table, sysId) {
  instance.records[`${table}/${sysId}`] = {
    ...instance.records[`${table}/${sysId}`],
    master_snapshot: `snap-${sysId}`,
    status: 'published',
    state: 'published',
  };
}

function activationBody(results) {
  const succeeded = results.filter(result => result.status === 'success').length;
  return {
    result: {
      summary: { total: results.length, succeeded, failed: results.length - succeeded },
      results,
    },
  };
}

/**
 * The fake transport, including the activation endpoint.
 *
 * `activation` is `{ status, body }` for a normal answer, `{ error }` for a
 * transport failure, or `'missing'` for the instance that has no wfa_fluent
 * endpoint (the publisher then falls back to a background script).
 */
function fakeTransport({
  upload = { body: JSON.stringify({ executionTracker: TRACKER }) },
  progress = [{ result: { status: '2', successful: true, percent_complete: 100 } }],
  instance = null,
  activation = { status: 200, body: activationBody([]) },
  scriptOutput = null,
} = {}) {
  const calls = [];
  const queue = [...progress];
  const sdk = new SDKClient(INSTANCE, null);
  sdk._warmSession = async () => 'JSESSIONID=session-cookie';

  sdk.rawRequest = async (url, opts = {}) => {
    calls.push({ method: opts.method || 'GET', url });
    if ((opts.method || 'GET') === 'GET') return FORM_HTML;
    return upload.body;
  };

  // The dictionary read a deploy performs before any upload request (#767).
  // Every column is derived from the fixture instance, so a test that only cares
  // about publication never has to hand-write a schema.
  sdk.listStrict = async (table, params) => {
    calls.push({ method: 'SCHEMA', table });
    const keys = Object.keys(instance?.records ?? {});
    const tables = [...new Set(keys.map(key => key.split('/')[0]))];
    if (table === 'sys_db_object') {
      const name = String(params?.get('sysparm_query') || '').replace(/^name=/, '');
      return tables.includes(name) ? [{ name, sys_id: 'f'.repeat(32) }] : [];
    }
    if (table === 'sys_dictionary') {
      const query = String(params?.get('sysparm_query') || '');
      const match = query.match(/^nameIN([^^]+)/);
      const names = match ? match[1].split(',') : [];
      const rows = [];
      for (const name of names) {
        const key = keys.find(candidate => candidate.startsWith(`${name}/`));
        if (!key) continue;
        for (const element of Object.keys(instance.records[key])) {
          rows.push({ name, element, internal_type: 'string', reference: '' });
        }
      }
      return rows;
    }
    return [];
  };

  sdk.request = async () => {
    if (!queue.length) throw new Error('tracker polled after it was terminal');
    return queue.shift();
  };

  sdk.list = async (table, params) => {
    calls.push({ method: 'READ', table, query: params?.get('sysparm_query'), fields: params?.get('sysparm_fields') });
    if (table === 'sys_scope') return [];
    if (!instance) return [];
    if (table === 'sys_app') return [instance.sys_app];
    const match = String(params?.get('sysparm_query') || '').match(/^sys_id=([0-9a-f]{32})$/);
    const found = instance.records?.[`${table}/${match?.[1]}`];
    return found ? [found] : [];
  };

  sdk.fetchResponse = async (url, opts = {}) => {
    calls.push({ method: opts.method || 'GET', url, body: opts.body ?? null });
    if (activation === 'missing') {
      return {
        status: 400,
        statusText: 'Bad Request',
        async text() { return JSON.stringify({ error: { message: 'Requested URI does not represent any resource' } }); },
      };
    }
    if (activation.error) throw activation.error;
    return {
      status: activation.status,
      statusText: String(activation.status),
      async text() { return JSON.stringify(activation.body); },
    };
  };

  sdk.executeScript = async () => {
    calls.push({ method: 'SCRIPT' });
    if (scriptOutput instanceof Error) throw scriptOutput;
    if (scriptOutput === null) throw new Error('Background script execution is unavailable');
    return scriptOutput;
  };

  return { sdk, calls };
}

async function deploy(project, transport) {
  return deployAppPackage({
    sdk: transport.sdk,
    project,
    options: { tracker: { wait: async () => {} } },
  });
}

async function runDeploy(args, app) {
  await yargs(['app', ...args]).strictCommands().strictOptions()
    .option('json', { type: 'boolean' }).option('format', { type: 'string' })
    .option('get', { type: 'string' })
    .option('profile', { type: 'string' }).option('instance', { type: 'string' })
    .command(appCmd(handler => argv => handler(argv, app)))
    .fail((message, error) => { throw error || new Error(message); }).parse();
}

function commandApp(transport) {
  return {
    sdk: transport.sdk,
    ok: () => {},
    requireInstance: () => {},
    getEffectiveInstance: () => INSTANCE,
    config: { profiles: {}, activeProfile: null },
    _deployOptions: { tracker: { wait: async () => {} } },
  };
}

test('every packaged flow and action is published and reported n of n', async t => {
  const project = designerProject(t);
  const instance = installedInstance(project);
  markPublished(instance, 'sys_hub_flow', FLOW_A);
  markPublished(instance, 'sys_hub_flow', FLOW_B);
  markPublished(instance, 'sys_hub_action_type_definition', ACTION_A);
  const transport = fakeTransport({
    instance,
    activation: {
      status: 200,
      body: activationBody([
        { sys_id: FLOW_A, status: 'success', message: 'Published successfully' },
        { sys_id: FLOW_B, status: 'success', message: 'Published successfully' },
        { sys_id: ACTION_A, status: 'success', message: 'Published successfully' },
      ]),
    },
  });

  let reported = null;
  const app = commandApp(transport);
  app.ok = (data, opts) => { reported = { data, opts }; };
  const previous = process.exitCode;
  try {
    process.exitCode = undefined;
    await runDeploy(['deploy', '--dir', project.root, '--yes', '--json'], app);
    assert.notEqual(process.exitCode, 1, 'an all-published deploy exits 0');
  } finally {
    process.exitCode = previous;
  }
  const report = reported.data;

  assert.equal(report.activation.status, 'complete');
  assert.equal(report.activation.attempted, true);
  assert.equal(report.activation.total, 3);
  assert.equal(report.activation.published, 3);
  assert.equal(report.activation.stayed_draft, 0);
  assert.equal(report.activation.failed, 0);
  assert.equal(report.activation.via, 'wfa_fluent');
  assert.equal(report.activation.error, '');
  assert.deepEqual(report.activation.outcomes.map(item => [item.table, item.sys_id, item.name, item.outcome]), [
    ['sys_hub_action_type_definition', ACTION_A, 'Send Email', 'published'],
    ['sys_hub_flow', FLOW_A, 'Flow One', 'published'],
    ['sys_hub_flow', FLOW_B, 'Flow Two', 'published'],
  ]);
  // The install verdict is untouched: activation is a separate field.
  assert.equal(report.tracker.label, 'successful');
  assert.equal(report.records.verified, report.records.total);
  const summary = reported.opts.summary;
  assert.match(summary, /install verdict: installed \(tracker successful\)/);
  assert.match(summary, /activation verdict: complete — 3 of 3 published/);
  assert.match(summary, new RegExp(`published sys_hub_flow/${FLOW_A} Flow One`));
  assert.match(summary, new RegExp(`published sys_hub_flow/${FLOW_B} Flow Two`));
  assert.match(summary, new RegExp(`published sys_hub_action_type_definition/${ACTION_A} Send Email`));
});

test('the activated ids are exactly the packaged flow and action sys_ids', async t => {
  const project = designerProject(t);
  const instance = installedInstance(project);
  markPublished(instance, 'sys_hub_flow', FLOW_A);
  markPublished(instance, 'sys_hub_flow', FLOW_B);
  markPublished(instance, 'sys_hub_action_type_definition', ACTION_A);
  const transport = fakeTransport({
    instance,
    activation: {
      status: 200,
      body: activationBody([
        { sys_id: FLOW_A, status: 'success' },
        { sys_id: FLOW_B, status: 'success' },
        { sys_id: ACTION_A, status: 'success' },
      ]),
    },
  });

  await deploy(project, transport);

  const activationCall = transport.calls.find(call => call.url?.endsWith(ACTIVATE_PATH));
  assert.equal(activationCall.method, 'POST');
  assert.deepEqual(JSON.parse(activationCall.body), {
    flows: [
      { sys_id: FLOW_A, active: 'true', state: '' },
      { sys_id: FLOW_B, active: 'true', state: '' },
    ],
    actions: [{ sys_id: ACTION_A, active: 'true', state: '' }],
  });
});

test('a flow that stays a draft and a failed action report partial, exit non-zero and keep the install readback', async t => {
  const project = designerProject(t);
  const instance = installedInstance(project);
  markPublished(instance, 'sys_hub_flow', FLOW_A);
  // FLOW_B was reported successful by the endpoint but the readback still has
  // no published snapshot: it stayed a draft.
  const transport = fakeTransport({
    instance,
    activation: {
      status: 207,
      body: activationBody([
        { sys_id: FLOW_A, status: 'success', message: 'Published successfully' },
        { sys_id: FLOW_B, status: 'success', message: 'Published successfully' },
        { sys_id: ACTION_A, status: 'error', message: 'Action has no published version', errorMessage: 'Action has no published version' },
      ]),
    },
  });

  let reported = null;
  const app = commandApp(transport);
  app.ok = (data, opts) => { reported = { data, opts }; };
  const previous = process.exitCode;
  try {
    await runDeploy(['deploy', '--dir', project.root, '--yes', '--json'], app);
    assert.equal(process.exitCode, 1, 'a partial activation must exit non-zero');
  } finally {
    process.exitCode = previous;
  }

  const activation = reported.data.activation;
  assert.equal(activation.status, 'partial');
  assert.equal(activation.published, 1);
  assert.equal(activation.stayed_draft, 2);
  assert.equal(activation.failed, 0);
  const byId = Object.fromEntries(activation.outcomes.map(item => [item.sys_id, item]));
  assert.equal(byId[FLOW_A].outcome, 'published');
  assert.equal(byId[FLOW_B].outcome, 'stayed_draft');
  assert.match(byId[FLOW_B].reason, /still has no published snapshot/);
  // The endpoint reported an error for the action AND its row has no published
  // snapshot. The readback decides the outcome; the publisher's complaint is
  // kept in the reason instead of being lost.
  assert.equal(byId[ACTION_A].outcome, 'stayed_draft');
  assert.match(byId[ACTION_A].reason, /Action has no published version/);
  assert.match(byId[ACTION_A].reason, /still has no published snapshot/);

  // The install verdict and its record readback survive the partial publish.
  assert.equal(reported.data.tracker.label, 'successful');
  assert.equal(reported.data.records.verified, reported.data.records.total);
  const summary = reported.opts.summary;
  assert.match(summary, /records verified 3\/3/);
  assert.match(summary, /install verdict: installed \(tracker successful\)/);
  assert.match(summary, /activation verdict: partial — 1 published, 2 stayed draft of 3/);
  // Every flow and action is named, with its outcome and reason.
  assert.match(summary, new RegExp(`published sys_hub_flow/${FLOW_A} Flow One`));
  assert.match(summary, new RegExp(`stayed draft sys_hub_flow/${FLOW_B} Flow Two — .*no published snapshot`));
  assert.match(summary, new RegExp(`stayed draft sys_hub_action_type_definition/${ACTION_A} Send Email — Action has no published version`));
});

test('a publisher failure stays on a row the readback still calls published', async t => {
  const project = designerProject(t);
  const instance = installedInstance(project);
  // The action was published by an earlier deploy, so it kept its
  // master_snapshot; the endpoint reports this activation failed for it. The
  // readback is the verdict, but it does not acquit the publisher: the reason
  // must still name the failure instead of vanishing behind "published".
  markPublished(instance, 'sys_hub_action_type_definition', ACTION_A);
  const transport = fakeTransport({
    instance,
    activation: {
      status: 207,
      body: activationBody([
        { sys_id: FLOW_A, status: 'success', message: 'Published successfully' },
        { sys_id: FLOW_B, status: 'success', message: 'Published successfully' },
        { sys_id: ACTION_A, status: 'error', errorMessage: 'Action could not compile' },
      ]),
    },
  });

  let reported = null;
  const app = commandApp(transport);
  app.ok = (data, opts) => { reported = { data, opts }; };
  const previous = process.exitCode;
  try {
    process.exitCode = undefined;
    await runDeploy(['deploy', '--dir', project.root, '--yes', '--json'], app);
  } finally {
    process.exitCode = previous;
  }

  const activation = reported.data.activation;
  const byId = Object.fromEntries(activation.outcomes.map(item => [item.sys_id, item]));
  assert.equal(byId[ACTION_A].outcome, 'published', 'the readback still decides the outcome');
  assert.match(byId[ACTION_A].reason, /Action could not compile/,
    'the publisher failure is not dropped because an older snapshot exists');
  assert.match(byId[ACTION_A].reason, /still carries a published definition/);
  assert.equal(activation.published, 1, 'only the row with an old snapshot reads as published');
});

test('an activation endpoint failure is its own verdict, not an install failure', async t => {
  const project = designerProject(t);
  const instance = installedInstance(project);
  markPublished(instance, 'sys_hub_flow', FLOW_A);
  const transport = fakeTransport({ instance, activation: 'missing' });

  let reported = null;
  const app = commandApp(transport);
  app.ok = (data, opts) => { reported = { data, opts }; };
  const previous = process.exitCode;
  try {
    await runDeploy(['deploy', '--dir', project.root, '--yes', '--json'], app);
    assert.equal(process.exitCode, 1, 'a failed activation must exit non-zero');
  } finally {
    process.exitCode = previous;
  }

  assert.equal(reported.data.uploaded, true);
  assert.equal(reported.data.tracker.label, 'successful');
  assert.equal(reported.data.records.verified, reported.data.records.total);
  assert.equal(reported.data.activation.status, 'failed');
  assert.equal(reported.data.activation.attempted, true);
  // Every row is read back whatever the publisher did. FLOW_A was already
  // published by an earlier deploy, so it reads as published; the other two have
  // no snapshot and stayed drafts. The failed call is named in each reason
  // rather than replacing the readback verdict, and the overall status stays
  // failed: the publisher was never reached.
  assert.equal(reported.data.activation.published, 1);
  assert.equal(reported.data.activation.failed, 0);
  assert.equal(reported.data.activation.stayed_draft, 2);
  assert.match(reported.data.activation.error, /Background script execution is unavailable/);
  const byId = Object.fromEntries(reported.data.activation.outcomes.map(item => [item.sys_id, item]));
  assert.equal(byId[FLOW_A].outcome, 'published');
  for (const sysId of [FLOW_B, ACTION_A]) {
    assert.equal(byId[sysId].outcome, 'stayed_draft');
    assert.match(byId[sysId].reason, /activation call failed/);
    assert.match(byId[sysId].reason, /still has no published snapshot/);
  }
  const summary = reported.opts.summary;
  assert.match(summary, /install verdict: installed/);
  assert.match(summary, /activation verdict: failed — 1 published, 2 stayed draft of 3/);
});

test('a project with no flows or actions makes no activation call and says so', async t => {
  const project = projectWithoutDesignerRecords(t);
  const transport = fakeTransport({ instance: installedInstance(project) });

  let reported = null;
  const app = commandApp(transport);
  app.ok = (data, opts) => { reported = { data, opts }; };
  const previous = process.exitCode;
  try {
    process.exitCode = undefined;
    await runDeploy(['deploy', '--dir', project.root, '--yes', '--json'], app);
    assert.notEqual(process.exitCode, 1, 'nothing to publish is not a failure');
  } finally {
    process.exitCode = previous;
  }

  assert.equal(reported.data.activation.status, 'none');
  assert.equal(reported.data.activation.attempted, false);
  assert.equal(reported.data.activation.total, 0);
  assert.deepEqual(reported.data.activation.outcomes, []);
  assert.equal(transport.calls.some(call => call.url?.endsWith(ACTIVATE_PATH)), false,
    'a project with no flows must not call activate_flows');
  assert.equal(transport.calls.some(call => call.method === 'SCRIPT'), false);
  const summary = reported.opts.summary;
  assert.match(summary, /flows and actions: none packaged — no activation call was made/);
  assert.match(summary, /activation verdict: none — no packaged flows or actions/);
});

test('a failed install never calls activation', async t => {
  const project = designerProject(t);
  const transport = fakeTransport({
    instance: installedInstance(project),
    progress: [{ result: { status: '3', successful: false, status_label: 'Failed', error: 'Install failed' } }],
  });

  await assert.rejects(deploy(project, transport), /did not succeed/);
  assert.equal(transport.calls.some(call => call.url?.endsWith(ACTIVATE_PATH)), false);
});