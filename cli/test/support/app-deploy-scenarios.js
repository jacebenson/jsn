// Packaged app deploy readback outcomes against the real CLI wrapper and SDK
// transport, with only fetch and the project directory controlled here.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OutputWriter } from '../../src/output.js';
import { SDKClient } from '../../src/sdk.js';
import { writeAppProject, SYS_ID_A, SYS_ID_B, APP_SYS_ID } from './app-project-fixtures.js';

const TABLE = 'x_1_demo_loan';
const OWN_SYS_ID = 'e'.repeat(32);
const SECOND_SYS_ID = '9'.repeat(32);
const FLOW_ID = 'f'.repeat(32);
const TRACKER_ID = 'c'.repeat(32);
const DEMO_SYS_ID = '7'.repeat(32);
const BASE_URL = 'https://fixture.invalid';

async function loadWrappedDeploy(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-app-deploy-cli-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const saved = new Map();
  const set = (key, value) => {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  set('HOME', home);
  set('XDG_CONFIG_HOME', home);
  set('XDG_CACHE_HOME', home);
  set('JSN_DATA_HOME', path.join(home, 'data'));
  for (const key of ['SERVICENOW_INSTANCE_URL', 'SERVICENOW_FORMAT', 'SERVICENOW_PROFILE', 'SERVICENOW_OAUTH_TOKEN']) set(key, undefined);
  try {
    const { buildCLI } = await import('../../src/cli.js');
    const cli = buildCLI();
    const appNode = cli.root.children.find(node => node.name === 'app');
    appNode.build();
    return appNode.children.find(node => node.name === 'deploy').definition.handler;
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function projectRow(row, url) {
  const fields = url.searchParams.get('sysparm_fields');
  if (!fields) return row;
  const wanted = fields.split(',').map(field => field.trim()).filter(Boolean);
  return Object.fromEntries(wanted.filter(field => Object.hasOwn(row, field)).map(field => [field, row[field]]));
}

function createFetchFixture(t) {
  const state = {
    tableMode: 'ok', installed: false, published: false, activationLeavesDraft: false, calls: [],
    dbRows: [], dictRows: [], vendorPrefix: '', companyKeys: '', companyKeysMode: 'ok',
    loadDemo: false,
  };
  const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json', ...headers },
  });
  const appRow = {
    sys_id: APP_SYS_ID, name: 'Demo App', scope: 'x_1_demo', version: '1.0.0',
    active: 'true', js_level: 'es_latest', licensable: 'true', private: 'false',
    source: 'x_1_demo', trackable: 'true',
  };
  t.mock.method(globalThis, 'fetch', async input => {
    const request = input instanceof Request ? input : new Request(input);
    const url = new URL(request.url);
    const method = request.method;
    state.calls.push({ method, path: url.pathname, url });
    const body = text => new Response(text, { status: 200, headers: { 'Content-Type': 'text/html' } });
    if (url.pathname === '/angular.do' && url.searchParams.get('sysparm_type') === 'view_form.login') {
      return json({
        session_token: 'fixture-session-token', setup_multifactor_authn: false,
        message: 'Login successful', status: 'success',
      }, 200, { 'Set-Cookie': 'JSESSIONID=fixture-session; Path=/' });
    }
    if (url.pathname === '/upload.do') {
      return body('<form action="/sys_upload.do"><input name="sysparm_ck" value="fixture-csrf"><input name="attachFile"></form>');
    }
    if (url.pathname === '/sn_appclient_upload_processor.do' && method === 'POST') {
      const form = await request.clone().formData();
      state.loadDemo = String(form.get('load_demo')) === 'true';
      state.installed = true;
      return json({ executionTracker: TRACKER_ID });
    }
    if (url.pathname.startsWith('/api/sn_cicd/progress/')) {
      return json({ result: { status: '2', status_label: 'Successful', percent_complete: 100, status_message: 'Application installed successfully' } });
    }
    if (url.pathname === '/api/now/appcreator/app/vendorprefix') {
      return json({ result: state.vendorPrefix });
    }
    if (url.pathname === '/api/now/wfa_fluent/activate_flows' && method === 'POST') {
      const scope = url.searchParams.get('sysparm_transaction_scope');
      // The platform saves a scoped action only for a call that names the app that owns it.
      if (scope !== APP_SYS_ID) {
        state.published = false;
        return json({ result: {
          summary: { total: 1, succeeded: 0, failed: 1 },
          results: [{ sys_id: FLOW_ID, status: 'error', message: 'Cannot save Action Type with insufficient access level' }],
        } }, 422);
      }
      state.published = !state.activationLeavesDraft;
      return json({ result: {
        summary: { total: 1, succeeded: 1, failed: 0 },
        results: [{ sys_id: FLOW_ID, status: 'success' }],
      } });
    }
    if (!url.pathname.startsWith('/api/now/table/')) return json({ error: { message: `Unexpected fixture route ${url.pathname}` } }, 404);
    const table = url.pathname.split('/').filter(Boolean)[3];
    const query = url.searchParams.get('sysparm_query') || '';
    if (table === TABLE) {
      if (state.tableMode === 'missing') {
        return json({ error: { message: `Invalid table ${TABLE}`, detail: 'no table has that name on this instance' } }, 400);
      }
      if (state.tableMode === 'forbidden') return json({ error: { message: 'ACL Restricted', detail: 'ACL Restricted' } }, 403);
      if (state.tableMode === 'auth') return json({ error: { message: 'User Not Authenticated' } }, 401);
      if (state.tableMode === 'malformed') return json({ unexpected: true });
      if (state.tableMode === 'transport') {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }) });
      }
      return json({ result: [] });
    }
    if (table === 'sys_user') {
      const demoRow = {
        sys_id: DEMO_SYS_ID, sys_scope: APP_SYS_ID, sys_update_name: `sys_user_${DEMO_SYS_ID}`,
        user_name: 'demo.clerk',
      };
      const rows = state.installed && state.loadDemo && query === `sys_id=${DEMO_SYS_ID}` ? [demoRow] : [];
      return json({ result: rows.map(row => projectRow(row, url)) });
    }
    if (table === 'sys_properties') {
      if (state.companyKeysMode === 'malformed') return json({ result: { name: 'sn_appauthor.all_company_keys', value: '1' } });
      return json({ result: [{ name: 'sn_appauthor.all_company_keys', value: state.companyKeys }] });
    }
    if (table === 'sys_store_app' || table === 'sys_scope') return json({ result: [] });
    if (table === 'sys_app') return json({ result: state.installed ? [projectRow(appRow, url)] : [] });
    if (table === 'sys_db_object') {
      let rows = state.dbRows;
      if (query.startsWith('sys_id=')) rows = rows.filter(row => row.sys_id === query.slice('sys_id='.length));
      else if (query.startsWith('name=')) rows = rows.filter(row => row.name === query.slice('name='.length));
      return json({ result: rows.map(row => projectRow(row, url)) });
    }
    if (table === 'sys_dictionary') {
      let rows = state.dictRows;
      if (query.startsWith('sys_id=')) rows = rows.filter(row => row.sys_id === query.slice('sys_id='.length));
      return json({ result: rows.map(row => projectRow(row, url)) });
    }
    if (table === 'sys_hub_flow') {
      const row = {
        sys_id: FLOW_ID, name: 'Loan flow', sys_scope: APP_SYS_ID, sys_update_name: `sys_hub_flow_${FLOW_ID}`,
        status: state.published ? 'published' : 'draft', master_snapshot: state.published ? 'e'.repeat(32) : '',
      };
      return json({ result: query === `sys_id=${FLOW_ID}` ? [projectRow(row, url)] : [] });
    }
    return json({ result: [] });
  });
  return state;
}

function projectFor(t, { fields = { name: TABLE, label: 'Loan' }, ownRow = true, duplicate = false, demo = false } = {}) {
  const records = {
    'sys_db_object/loan': { sys_id: SYS_ID_A, table: 'sys_db_object', fields },
    'sys_dictionary/column': { sys_id: SYS_ID_B, table: 'sys_dictionary', fields: { name: TABLE, element: 'u_notes' } },
    'sys_hub_flow/flow': { sys_id: FLOW_ID, table: 'sys_hub_flow', fields: { name: 'Loan flow' } },
  };
  if (ownRow) {
    records['sys_dictionary/loan'] = { sys_id: OWN_SYS_ID, table: 'sys_dictionary', fields: { name: TABLE, internal_type: 'collection' } };
  }
  if (duplicate) {
    records['sys_db_object/loan-two'] = { sys_id: SECOND_SYS_ID, table: 'sys_db_object', fields: { ...fields } };
  }
  if (demo) {
    records['sys_user/demo'] = { sys_id: DEMO_SYS_ID, table: 'sys_user', install: 'demo', fields: { user_name: 'demo.clerk' } };
  }
  return writeAppProject(t, {
    appYaml: `export default ${JSON.stringify({ version: 1, backend: 'package', app: {
      name: 'Demo App', scope: 'x_1_demo', sys_id: APP_SYS_ID, version: '1.0.0',
    } })};`,
    records,
    raw: { 'schema.json': JSON.stringify({ version: 1, source: 'sys_dictionary', tables: {
      sys_db_object: { name: { type: 'string' }, label: { type: 'string' }, active: { type: 'string' } },
      sys_dictionary: { name: { type: 'string' }, element: { type: 'string' }, internal_type: { type: 'string' } },
      sys_hub_flow: { name: { type: 'string' } },
      ...(demo ? { sys_user: { user_name: { type: 'string' } } } : {}),
    } }) },
  });
}

async function deployWithFixture(t, deploy, fixture, spec = {}) {
  const project = spec.project ?? {};
  const root = projectFor(t, project);
  const fields = project.fields ?? { name: TABLE, label: 'Loan' };
  const installedName = spec.installedName ?? fields.name ?? TABLE;
  fixture.tableMode = spec.tableMode ?? 'ok';
  fixture.installed = spec.installed === true;
  fixture.published = false;
  fixture.activationLeavesDraft = spec.activationLeavesDraft === true;
  fixture.calls.length = 0;
  fixture.vendorPrefix = spec.vendorPrefix ?? '';
  fixture.companyKeys = spec.companyKeys ?? '';
  fixture.companyKeysMode = spec.companyKeysMode ?? 'ok';
  fixture.loadDemo = false;
  const dbRow = {
    sys_id: SYS_ID_A, name: installedName, label: fields.label ?? 'Loan', active: fields.active ?? 'true',
    ...(spec.omitScope ? {} : { sys_scope: spec.dbScope ?? APP_SYS_ID }),
    sys_update_name: `sys_db_object_${SYS_ID_A}`,
  };
  fixture.dbRows = spec.dbRows ?? [dbRow];
  if (project.duplicate) {
    fixture.dbRows.push({ ...dbRow, sys_id: SECOND_SYS_ID, sys_update_name: `sys_db_object_${SECOND_SYS_ID}` });
  }
  fixture.dictRows = [
    { sys_id: SYS_ID_B, name: TABLE, element: 'u_notes', sys_scope: APP_SYS_ID, sys_update_name: `sys_dictionary_${SYS_ID_B}` },
    ...(project.ownRow === false ? [] : [
      { sys_id: OWN_SYS_ID, name: TABLE, internal_type: 'collection', sys_scope: APP_SYS_ID, sys_update_name: `sys_dictionary_${OWN_SYS_ID}` },
    ]),
  ];
  const sdk = new SDKClient(BASE_URL, {
    getCredentials: async () => ({ auth_method: 'basic', username: 'fixture', password: 'fixture-secret' }),
  });
  let stdout = '';
  let stderr = '';
  const writer = { write(text) { stdout += text; return true; }, isTTY: false };
  const errorWriter = { write(text) { stderr += text; return true; }, isTTY: false };
  const output = new OutputWriter({ format: 'json', writer, errorWriter });
  const app = {
    sdk, output,
    _deployOptions: { tracker: { wait: async () => {} } },
    requireInstance() {},
    getEffectiveInstance: () => BASE_URL,
    async guardMutationContext() { this.mutationContext = null; },
    ok(data, opts = {}) { output.ok(data, opts); },
    err(error) { output.err(error); },
  };
  const beforeExit = process.exitCode;
  process.exitCode = 0;
  let exitCode;
  try {
    await deploy({
      _: ['app', 'deploy'], _positionals: ['app', 'deploy'], app, dir: root,
      yes: true, json: true, format: 'json', schema: path.join(root, 'schema.json'),
      ...(spec.demoData ? { 'demo-data': true } : {}),
      ...(spec.resume ? { resume: spec.resume } : {}),
    });
  } finally {
    exitCode = process.exitCode ?? 0;
    process.exitCode = beforeExit;
  }
  return { exitCode, stdout, stderr, envelope: JSON.parse(stdout) };
}

export async function scenarioPackagedTableVerification(t) {
  const deploy = await loadWrappedDeploy(t);
  const fixture = createFetchFixture(t);
  const failures = [];
  const check = async (label, fn) => {
    try {
      await fn();
    } catch (failure) {
      failures.push(`${label}: ${failure.message}`);
    }
  };
  const tableCalls = calls => calls.filter(call => call.path === `/api/now/table/${TABLE}`);
  const uploadIndex = calls => calls.findIndex(call => call.path === '/sn_appclient_upload_processor.do');
  const activateIndex = calls => calls.findIndex(call => call.path === '/api/now/wfa_fluent/activate_flows');

  await check('pre-upload missing table refuses before upload', async () => {
    const outcome = await deployWithFixture(t, deploy, fixture, {
      project: { ownRow: false }, tableMode: 'missing',
    });
    const probes = tableCalls(fixture.calls);
    assert.equal(outcome.exitCode, 1, outcome.stdout + outcome.stderr);
    assert.equal(outcome.envelope.ok, false);
    assert.equal(outcome.envelope.code, 'invalid_project');
    assert.match(outcome.envelope.error, new RegExp(`the instance has no table ${TABLE}`));
    assert.match(outcome.envelope.error, /jsn app add sys_dictionary/);
    assert.equal(probes.length, 1, 'one bounded pre-upload probe');
    assert.equal(probes[0].url.searchParams.get('sysparm_limit'), '1');
    assert.equal(probes[0].url.searchParams.get('sysparm_fields'), 'sys_id');
    assert.equal(uploadIndex(fixture.calls), -1);
    assert.equal(activateIndex(fixture.calls), -1);
  });

  await check('existing table without own row installs and probes after upload', async () => {
    const outcome = await deployWithFixture(t, deploy, fixture, {
      project: { ownRow: false }, tableMode: 'ok',
    });
    const probes = tableCalls(fixture.calls);
    const uploaded = uploadIndex(fixture.calls);
    const activated = activateIndex(fixture.calls);
    assert.equal(outcome.exitCode, 0, outcome.stdout + outcome.stderr);
    assert.equal(outcome.envelope.ok, true);
    assert.equal(outcome.envelope.data.activation.status, 'complete');
    assert.equal(fixture.calls[activated].url.searchParams.get('sysparm_transaction_scope'), APP_SYS_ID,
      'publication names the installed app as its transaction scope');
    assert.equal(probes.length, 2, 'one pre-upload probe and one post-install probe');
    assert.equal(probes[0].url.searchParams.get('sysparm_limit'), '1');
    assert.equal(probes[1].url.searchParams.get('sysparm_limit'), '1');
    assert.equal(probes[1].url.searchParams.get('sysparm_fields'), 'sys_id');
    assert.ok(fixture.calls.indexOf(probes[0]) < uploaded, 'pre-upload probe runs before the install');
    assert.ok(uploaded < fixture.calls.indexOf(probes[1]), 'post-install probe runs after the install');
    assert.ok(fixture.calls.indexOf(probes[1]) < activated, 'probe runs before flow publication');
  });

  for (const [label, mode, code, pattern, hint] of [
    ['auth', 'auth', 'auth_error', /Authentication rejected/, /jsn auth login/],
    ['transport', 'transport', 'network_error', /fetch failed/, /internet connection and instance URL/],
    ['malformed', 'malformed', 'malformed_response', new RegExp(`Malformed table response for ${TABLE}`), null],
  ]) {
    await check(`pre-upload ${label} probe preserves its classification`, async () => {
      const outcome = await deployWithFixture(t, deploy, fixture, {
        project: { ownRow: false }, tableMode: mode,
      });
      const probes = tableCalls(fixture.calls);
      assert.equal(outcome.exitCode, 1, outcome.stdout + outcome.stderr);
      assert.equal(outcome.envelope.ok, false);
      assert.equal(outcome.envelope.code, code);
      assert.match(outcome.envelope.error, new RegExp(`Could not tell whether the instance has the table ${TABLE}`));
      assert.match(outcome.envelope.error, pattern);
      if (hint) assert.match(outcome.envelope.hint, hint);
      if (mode === 'auth') assert.equal(outcome.envelope.status, 401);
      assert.equal(probes.length, 1);
      assert.equal(uploadIndex(fixture.calls), -1);
      assert.equal(activateIndex(fixture.calls), -1);
    });
  }

  await check('partial sys_db_object update probes installed table before publication', async () => {
    const outcome = await deployWithFixture(t, deploy, fixture, {
      project: { fields: { label: 'Loan', active: 'true' } }, tableMode: 'ok',
    });
    const probes = tableCalls(fixture.calls);
    const uploaded = uploadIndex(fixture.calls);
    const activated = activateIndex(fixture.calls);
    assert.equal(outcome.exitCode, 0, outcome.stdout + outcome.stderr);
    assert.equal(outcome.envelope.data.records.verified, 4);
    assert.equal(outcome.envelope.data.activation.status, 'complete');
    assert.equal(probes.length, 1, 'partial sys_db_object update probes the installed table name');
    assert.equal(probes[0].url.searchParams.get('sysparm_limit'), '1');
    assert.equal(probes[0].url.searchParams.get('sysparm_fields'), 'sys_id');
    assert.ok(uploaded >= 0 && uploaded < fixture.calls.indexOf(probes[0]), 'probe runs after the install');
    assert.ok(activated > fixture.calls.indexOf(probes[0]), 'probe runs before flow publication');
  });

  await check('partial sys_db_object update with missing table fails before publication', async () => {
    const outcome = await deployWithFixture(t, deploy, fixture, {
      project: { fields: { label: 'Loan', active: 'true' } }, tableMode: 'missing',
    });
    const probes = tableCalls(fixture.calls);
    const uploaded = uploadIndex(fixture.calls);
    assert.equal(outcome.exitCode, 1, outcome.stdout + outcome.stderr);
    assert.equal(outcome.envelope.ok, false);
    assert.equal(outcome.envelope.code, 'api_error');
    assert.match(outcome.envelope.error, /The app installed/);
    assert.match(outcome.envelope.error, new RegExp(`sys_db_object/${SYS_ID_A}: the installed table ${TABLE} does not exist: .*Invalid table`));
    assert.equal(probes.length, 1);
    assert.ok(uploaded >= 0 && uploaded < fixture.calls.indexOf(probes[0]), 'probe runs after the install');
    assert.equal(activateIndex(fixture.calls), -1);
  });

  await check('post-install table probe preserves forbidden error', async () => {
    const outcome = await deployWithFixture(t, deploy, fixture, {
      project: {}, tableMode: 'forbidden',
    });
    const probes = tableCalls(fixture.calls);
    const uploaded = uploadIndex(fixture.calls);
    assert.equal(outcome.exitCode, 1, outcome.stdout + outcome.stderr);
    assert.equal(outcome.envelope.ok, false);
    assert.equal(outcome.envelope.code, 'forbidden');
    assert.equal(outcome.envelope.status, 403);
    assert.match(outcome.envelope.error, new RegExp(`sys_db_object/${SYS_ID_A}: the actual table ${TABLE} could not be verified`));
    assert.match(outcome.envelope.error, /Access forbidden \(HTTP 403\): ACL Restricted/);
    assert.doesNotMatch(outcome.envelope.error, /does not hold what was uploaded/);
    assert.match(outcome.envelope.hint, /ACL\/role/);
    assert.match(outcome.envelope.hint, /Nothing here says the login is wrong/);
    assert.equal(probes.length, 1);
    assert.ok(uploaded >= 0 && uploaded < fixture.calls.indexOf(probes[0]), 'probe runs after the install');
    assert.equal(activateIndex(fixture.calls), -1);
  });

  for (const [label, mode, code, pattern, hint] of [
    ['auth', 'auth', 'auth_error', /Authentication rejected/, /jsn auth login/],
    ['transport', 'transport', 'network_error', /fetch failed/, /internet connection and instance URL/],
    ['malformed', 'malformed', 'malformed_response', new RegExp(`Malformed table response for ${TABLE}`), null],
  ]) {
    await check(`post-install ${label} probe preserves its classification`, async () => {
      const outcome = await deployWithFixture(t, deploy, fixture, {
        project: {}, tableMode: mode,
      });
      const probes = tableCalls(fixture.calls);
      const uploaded = uploadIndex(fixture.calls);
      assert.equal(outcome.exitCode, 1, outcome.stdout + outcome.stderr);
      assert.equal(outcome.envelope.ok, false);
      assert.equal(outcome.envelope.code, code);
      assert.match(outcome.envelope.error, new RegExp(`sys_db_object/${SYS_ID_A}: the actual table ${TABLE} could not be verified`));
      assert.match(outcome.envelope.error, pattern);
      if (hint) assert.match(outcome.envelope.hint, hint);
      if (mode === 'auth') assert.equal(outcome.envelope.status, 401);
      assert.equal(probes.length, 1);
      assert.ok(uploaded >= 0 && uploaded < fixture.calls.indexOf(probes[0]), 'probe runs after the install');
      assert.equal(activateIndex(fixture.calls), -1);
    });
  }

  await check('installed sys_db_object invalid name fails without probing it', async () => {
    const outcome = await deployWithFixture(t, deploy, fixture, {
      project: { fields: { label: 'Loan', active: 'true' } }, installedName: 'Bad-Name', tableMode: 'ok',
    });
    const probes = tableCalls(fixture.calls);
    const badCalls = fixture.calls.filter(call => call.path === '/api/now/table/Bad-Name');
    assert.equal(outcome.exitCode, 1, outcome.stdout + outcome.stderr);
    assert.equal(outcome.envelope.ok, false);
    assert.equal(outcome.envelope.code, 'api_error');
    assert.match(outcome.envelope.error, /The app installed/);
    assert.match(outcome.envelope.error, new RegExp(`sys_db_object/${SYS_ID_A}: cannot verify actual table: installed name "Bad-Name" is not a valid table name`));
    assert.equal(probes.length, 0, 'an invalid installed name is never probed as a table');
    assert.equal(badCalls.length, 0);
    assert.equal(activateIndex(fixture.calls), -1);
  });

  await check('foreign sys_db_object row is not probed', async () => {
    const outcome = await deployWithFixture(t, deploy, fixture, {
      project: {}, dbScope: 'a'.repeat(32), tableMode: 'ok',
    });
    const probes = tableCalls(fixture.calls);
    assert.equal(outcome.exitCode, 1, outcome.stdout + outcome.stderr);
    assert.equal(outcome.envelope.ok, false);
    assert.equal(outcome.envelope.code, 'api_error');
    assert.match(outcome.envelope.error, /sys_scope/);
    assert.equal(probes.length, 0, 'a foreign scoped table is not probed');
    assert.equal(activateIndex(fixture.calls), -1);
  });

  await check('sys_db_object row without readable sys_scope is not verified or probed', async () => {
    const outcome = await deployWithFixture(t, deploy, fixture, {
      project: {}, omitScope: true, tableMode: 'ok',
    });
    const probes = tableCalls(fixture.calls);
    assert.equal(outcome.exitCode, 1, outcome.stdout + outcome.stderr);
    assert.equal(outcome.envelope.ok, false);
    assert.equal(outcome.envelope.code, 'api_error');
    assert.match(outcome.envelope.error, /cannot verify table ownership: the instance did not return sys_scope/);
    assert.equal(probes.length, 0, 'an unowned scope is not probed');
    assert.equal(activateIndex(fixture.calls), -1);
  });

  await check('duplicate sys_db_object rows probe one table once', async () => {
    const outcome = await deployWithFixture(t, deploy, fixture, {
      project: { duplicate: true }, tableMode: 'ok',
    });
    const probes = tableCalls(fixture.calls);
    assert.equal(outcome.exitCode, 0, outcome.stdout + outcome.stderr);
    assert.equal(outcome.envelope.ok, true);
    assert.equal(outcome.envelope.data.records.verified, 5);
    assert.equal(probes.length, 1);
    assert.equal(probes[0].url.searchParams.get('sysparm_limit'), '1');
  });

  await check('duplicate sys_db_object rows report a missing table for each row', async () => {
    const outcome = await deployWithFixture(t, deploy, fixture, {
      project: { duplicate: true }, tableMode: 'missing',
    });
    const probes = tableCalls(fixture.calls);
    assert.equal(outcome.exitCode, 1, outcome.stdout + outcome.stderr);
    assert.equal(outcome.envelope.ok, false);
    assert.match(outcome.envelope.error, /3 of 5 records verified/);
    assert.match(outcome.envelope.error, new RegExp(`sys_db_object/${SYS_ID_A}: the installed table ${TABLE} does not exist`));
    assert.match(outcome.envelope.error, new RegExp(`sys_db_object/${SECOND_SYS_ID}: the installed table ${TABLE} does not exist`));
    assert.equal(probes.length, 1);
    assert.equal(activateIndex(fixture.calls), -1);
  });

  await check('demo records are skipped honestly without --demo-data', async () => {
    const outcome = await deployWithFixture(t, deploy, fixture, { project: { demo: true } });
    assert.equal(outcome.exitCode, 0, outcome.stdout + outcome.stderr);
    assert.equal(outcome.envelope.ok, true);
    assert.equal(outcome.envelope.data.demo_data, false);
    assert.equal(fixture.loadDemo, false, 'the upload sends load_demo=false by default');
    assert.deepEqual(outcome.envelope.data.skipped_records, [
      `sys_user/${DEMO_SYS_ID} (install: demo; --demo-data not requested)`,
    ]);
    assert.equal(outcome.envelope.data.records.verified, 4);
    assert.equal(outcome.envelope.data.records.total, 4);
    assert.equal(tableCalls(fixture.calls).length, 1);
    assert.deepEqual(fixture.calls.filter(call => call.path === '/api/now/table/sys_user'), [],
      'a skipped demo row is not read back');
  });

  await check('--demo-data installs and verifies demo records', async () => {
    const outcome = await deployWithFixture(t, deploy, fixture, { project: { demo: true }, demoData: true });
    assert.equal(outcome.exitCode, 0, outcome.stdout + outcome.stderr);
    assert.equal(outcome.envelope.ok, true);
    assert.equal(outcome.envelope.data.demo_data, true);
    assert.equal(fixture.loadDemo, true, 'the upload sends load_demo=true when requested');
    assert.deepEqual(outcome.envelope.data.skipped_records, []);
    assert.equal(outcome.envelope.data.records.verified, 5);
    assert.equal(outcome.envelope.data.records.total, 5);
    assert.equal(fixture.calls.filter(call => call.path === '/api/now/table/sys_user').length, 1);
  });

  await check('a publisher success whose row stays draft is reported as failed, not success', async () => {
    const outcome = await deployWithFixture(t, deploy, fixture, {
      project: {}, activationLeavesDraft: true,
    });
    assert.equal(outcome.exitCode, 1, outcome.stdout + outcome.stderr);
    assert.equal(outcome.envelope.ok, true);
    assert.equal(outcome.envelope.data.activation.status, 'failed');
    assert.equal(outcome.envelope.data.activation.published, 0);
    assert.equal(outcome.envelope.data.activation.stayed_draft, 1);
    assert.deepEqual(outcome.envelope.data.activation.outcomes.map(({ outcome: verdict, reason }) => ({ verdict, reason })),
      [{ verdict: 'stayed_draft', reason: 'sys_hub_flow still has no published snapshot (draft)' }]);
    const activateCall = fixture.calls.find(call => call.path === '/api/now/wfa_fluent/activate_flows');
    assert.equal(activateCall?.url.searchParams.get('sysparm_transaction_scope'), APP_SYS_ID);
  });

  await check('--resume verifies the installed table name before publication', async () => {
    const outcome = await deployWithFixture(t, deploy, fixture, {
      project: { fields: { label: 'Loan', active: 'true' } }, tableMode: 'missing',
      resume: TRACKER_ID, installed: true,
    });
    const probes = tableCalls(fixture.calls);
    assert.equal(outcome.exitCode, 1, outcome.stdout + outcome.stderr);
    assert.equal(outcome.envelope.ok, false);
    assert.equal(outcome.envelope.code, 'api_error');
    assert.match(outcome.envelope.error, new RegExp(`sys_db_object/${SYS_ID_A}: the installed table ${TABLE} does not exist: .*Invalid table`));
    assert.equal(probes.length, 1);
    assert.equal(uploadIndex(fixture.calls), -1);
    assert.equal(activateIndex(fixture.calls), -1);
  });

  await check('a listed vendor code deploys without asking to register its scope', async () => {
    const outcome = await deployWithFixture(t, deploy, fixture, {
      vendorPrefix: 'x_111_', companyKeys: '111,1',
    });
    assert.equal(outcome.exitCode, 0, outcome.stdout + outcome.stderr);
    assert.equal(outcome.envelope.ok, true);
    const upload = fixture.calls.find(call => call.method === 'POST' && call.path === '/sn_appclient_upload_processor.do');
    assert.ok(upload, 'the accepted scope reaches the install upload');
    assert.equal(upload.url.searchParams.get('sysparm_register_scope'), null);
  });

  await check('an unlisted vendor code is refused with zero writes', async () => {
    const outcome = await deployWithFixture(t, deploy, fixture, {
      vendorPrefix: 'x_111_', companyKeys: '111,11',
    });
    assert.equal(outcome.exitCode, 2, outcome.stdout + outcome.stderr);
    assert.equal(outcome.envelope.ok, false);
    assert.equal(outcome.envelope.code, 'usage_error');
    assert.match(outcome.envelope.error, /uses vendor prefix "1".*"1" is not among the vendor codes read from sn_appauthor\.all_company_keys/);
    assert.equal(uploadIndex(fixture.calls), -1);
    assert.equal(activateIndex(fixture.calls), -1);
    // The login handshake is auth bootstrap, not a product write.
    assert.deepEqual(fixture.calls.filter(call => call.method !== 'GET' && call.path !== '/angular.do'), [], 'no write request is made');
  });

  await check('a malformed vendor-code property response is refused with zero writes', async () => {
    const outcome = await deployWithFixture(t, deploy, fixture, {
      vendorPrefix: 'x_111_', companyKeysMode: 'malformed',
    });
    assert.equal(outcome.exitCode, 2, outcome.stdout + outcome.stderr);
    assert.equal(outcome.envelope.ok, false);
    assert.equal(outcome.envelope.code, 'usage_error');
    assert.match(outcome.envelope.error, /"1" is not among the vendor codes read from sn_appauthor\.all_company_keys/);
    assert.equal(uploadIndex(fixture.calls), -1);
    assert.equal(activateIndex(fixture.calls), -1);
    assert.deepEqual(fixture.calls.filter(call => call.method !== 'GET' && call.path !== '/angular.do'), [], 'no write request is made');
  });

  assert.deepEqual(failures, []);
}
