// `jsn app deploy` — the package backend's install path (#399).
//
// The instance contract under test: the exact query string and multipart fields
// the platform's app upload processor accepts, a redirect and an HTML body are
// hard failures (never "install started"), the install tracker's own verdict
// decides, and a deploy is only reported after the application row and every
// packaged record have been read back and compared with what was uploaded.
//
// Every case injects a fake transport at the SDK seam the rest of the suite
// uses: a real SDKClient whose session warm-up, rawRequest and list are
// replaced. Nothing here resolves a hostname or opens a socket, and no test
// signs in to anything.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import { yargs } from '../src/cli-adapter.js';
import { appCmd } from '../src/commands/app.js';
import { readAppProject } from '../src/app-project.js';
import { extractRecordSource, recordSymbolName } from '../src/app-record-js.js';
import {
  buildPackageZip, recordVerificationFields, scopeVerificationFields,
  buildRecordXml, buildScopeXml,
} from '../src/app-build-package.js';
import {
  deployAppPackage, executionTrackerFrom, isRedirectFailure, readDeletePresence,
  uploadForm, uploadQueryParams, verifyInstall,
} from '../src/app-deploy.js';
import { planAppPackage, planSummary } from '../src/app-plan.js';
import { projectRecords } from '../src/app-install-unit.js';
import { SDKClient } from '../src/sdk.js';
import {
  writeAppProject, happyProjectSpec, cliEnv, SYS_ID_A, SYS_ID_B, APP_SYS_ID, TRICKY_SCRIPT, SIMPLE_INCLUDE,
  tombstoneMetadata,
} from './support/app-project-fixtures.js';

const CLI = path.resolve('bin/jsn.js');
const SCOPE = 'x_1_demo';
const INSTANCE = 'https://dev00000.service-now.com';
const TRACKER = 'trk1234567890';

// The shared fixture app.yaml has no `app.version` and an update-set backend.
const PACKAGE_APP_YAML = `export default ${JSON.stringify({
  version: 1,
  app: { name: 'Demo App', scope: 'x_1_demo', sys_id: APP_SYS_ID, version: '1.2.3' },
  backend: 'package',
}, null, 2)};\n`;

const FORM_HTML = '<html><form action="/sys_upload.do" method="post">'
  + '<input name="sysparm_ck" type="hidden" value="tok-abc">'
  + '<input type="file" name="attachFile"></form></html>';

// The columns the fixture project's records use. `jsn app deploy` validates
// every field against this dictionary before it uploads anything (#767).
const DICTIONARY = {
  sys_script: { name: 'string', active: 'boolean', order: 'integer', condition: 'string', script: 'script' },
  sys_script_include: { name: 'string', api_name: 'string', script: 'script' },
  // A grouped project carries these too, and the deploy validates every record
  // it packages, children included.
  sys_ui_policy: { short_description: 'string', table: 'string', active: 'boolean' },
  sys_ui_policy_action: { field: 'string', ui_policy: 'reference', visible: 'boolean' },
  sys_documentation: { name: 'string', element: 'string', label: 'string', plural: 'string', language: 'string' },
  sys_dictionary: { name: 'string', element: 'string', internal_type: 'string', column_label: 'string' },
  sys_db_object: { name: 'string', label: 'string', access: 'string' },
};

function projectFor(t, overrides = {}) {
  const root = writeAppProject(t, happyProjectSpec({ appYaml: PACKAGE_APP_YAML, ...overrides }));
  return readAppProject(root);
}

/** A record row as the Table API returns it with display_value=false. */
function rowFromFields(fields) {
  return Object.fromEntries(fields.map(field => [field.name, field.value]));
}

/**
 * The fake transport.
 *
 * `instance` describes what the instance holds after the install; `behaviour`
 * controls the upload/tracker responses. Every request is captured in `calls`
 * as { method, url, headers, form } so the contract can be asserted exactly.
 */
function fakeTransport({
  upload = { body: JSON.stringify({ executionTracker: TRACKER }) },
  progress = [{ result: { status: '2', successful: true, percent_complete: 100 } }],
  scopeExists = false,
  instance = null,
  scopeHTML = FORM_HTML,
  // What the instance reports as its vendor prefix; '' skips the scope guard.
  vendorPrefix = '',
  // Runs after a successful upload POST, so a test can simulate what the
  // platform does to the instance without a second fake transport.
  afterUpload = null,
} = {}) {
  const calls = [];
  const queue = [...progress];
  const sdk = new SDKClient(INSTANCE, null);
  sdk._warmSession = async () => 'JSESSIONID=session-cookie';

  sdk.rawRequest = async (url, opts = {}) => {
    const call = {
      method: opts.method || 'GET',
      url,
      headers: opts.headers || {},
      form: opts.body instanceof FormData ? opts.body : null,
    };
    calls.push(call);
    // The instance's own vendor prefix (the deploy guard reads it before the
    // upload). `null` means "the endpoint is unavailable", which must not block.
    if (call.method === 'GET' && String(url).includes('/api/now/appcreator/app/vendorprefix')) {
      return vendorPrefix === null ? '<html>not found</html>' : JSON.stringify({ result: vendorPrefix });
    }
    if (call.method === 'GET') return scopeHTML;
    if (upload instanceof Error) throw upload;
    if (upload.redirect === true) {
      // Exactly what the SDK transport produces for a 3xx: fetch is called with
      // redirect:'error', so undici rejects with a TypeError whose cause says
      // "unexpected redirect" and no status is available.
      const error = new TypeError('fetch failed');
      error.cause = new Error('unexpected redirect');
      throw error;
    }
    if (typeof afterUpload === 'function') afterUpload(instance);
    return upload.body;
  };

  sdk.request = async () => {
    if (!queue.length) throw new Error('tracker polled after it was terminal');
    return queue.shift();
  };

  sdk.list = async (table, params) => {
    calls.push({ method: 'READ', table, query: params?.get('sysparm_query'), fields: params?.get('sysparm_fields') });
    // A table the fixture marks malformed answers with a body that carries no
    // result array — what a 2xx with an HTML page or an error envelope looks
    // like after the lenient seam has swallowed it.
    if (instance?.malformed?.[table]) return instance.malformed[table];
    if (table === 'sys_scope') {
      return scopeExists ? [{ sys_id: APP_SYS_ID }] : [];
    }
    if (!instance) return [];
    const query = String(params?.get('sysparm_query') || '');
    // The plan's unmanaged scan asks for records in the application's scope.
    if (/^sys_scope=[0-9a-f]{32}$/.test(query)) {
      if (instance.scopeErrors?.[table]) throw instance.scopeErrors[table];
      return instance.scope?.[table] ?? [];
    }
    if (table === 'sys_app') {
      if (!('sys_app' in instance)) return [];
      return [instance.sys_app];
    }
    // A read by a row's natural key (a table or label row the platform made itself).
    if (instance.byQuery && `${table}?${query}` in instance.byQuery) return instance.byQuery[`${table}?${query}`];
    const match = query.match(/^sys_id=([0-9a-f]{32})$/);
    const found = instance.records?.[`${table}/${match?.[1]}`];
    return found ? [found] : [];
  };

  // The read-only dictionary read the deploy performs before any upload
  // request. Recorded as SCHEMA, not READ: the readback assertions below count
  // only the reads that verify the install.
  sdk.listStrict = async (table, params) => {
    if (table !== 'sys_db_object' && table !== 'sys_dictionary') {
      // A strict identity read (tombstone presence, the plan's reads) goes
      // through the same instance model as the lenient ones, and is recorded as
      // a READ. It mirrors the real seam: a body without a result array throws.
      const rows = await sdk.list(table, params);
      if (!Array.isArray(rows)) {
        const error = new Error(`Malformed table response for ${table}: expected a JSON envelope with a result array`);
        error.code = 'malformed_response';
        throw error;
      }
      return rows;
    }
    calls.push({ method: 'SCHEMA', table });
    if (table === 'sys_db_object') {
      const name = String(params?.get('sysparm_query') || '').replace(/^name=/, '');
      return DICTIONARY[name] ? [{ name, sys_id: 'f'.repeat(32) }] : [];
    }
    if (table === 'sys_dictionary') {
      const query = String(params?.get('sysparm_query') || '');
      const match = query.match(/^nameIN([^^]+)/);
      const names = match ? match[1].split(',') : [];
      return names.flatMap(name => Object.entries(DICTIONARY[name] || {})
        .map(([element, internalType]) => ({ name, element, internal_type: internalType, reference: '' })));
    }
    return [];
  };
  return { sdk, calls };
}

/** What the instance holds when the install went exactly as uploaded. */
function installedInstance(project, { patchScope = {}, patchRecord = {} } = {}) {
  const app = project.app;
  const records = {};
  for (const record of projectRecords(project)) {
    records[`${record.table}/${record.sys_id}`] = {
      ...rowFromFields(recordVerificationFields(record, app)),
      ...(patchRecord[record.sys_id] || {}),
    };
  }
  return {
    sys_app: { ...rowFromFields(scopeVerificationFields(project)), ...patchScope },
    records,
  };
}

async function deploy(project, transport, options = {}) {
  return deployAppPackage({
    sdk: transport.sdk,
    project,
    demoData: options.demoData === true,
    options: { tracker: { wait: async () => {}, ...(options.tracker || {}) }, ...(options.options || {}) },
  });
}

// ── the wire contract ───────────────────────────────────────────────────

test('upload query params and form fields match the connector exactly', () => {
  const app = { scope: SCOPE, sys_id: APP_SYS_ID, version: '1.2.3' };
  const params = uploadQueryParams({ app, registerScope: true });
  assert.deepEqual([...params], [
    ['sysparm_track_fluent_install', 'true'],
    ['sysparm_async_fluent_install', 'true'],
    ['sysparm_request_type', 'custom_app'],
    ['sysparm_fluent_scope_id', APP_SYS_ID],
    ['sysparm_fluent_scope_name', SCOPE],
    ['sysparm_fluent_app_version', '1.2.3'],
    ['sysparm_register_scope', 'true'],
  ]);
  // An existing scope is never registered a second time.
  assert.equal(uploadQueryParams({ app, registerScope: false }).has('sysparm_register_scope'), false);

  const zip = Buffer.from('PK-not-really');
  const form = uploadForm({ app, zip, csrf: 'tok-abc', demoData: false });
  assert.deepEqual([...form.keys()], ['upload_type', 'load_demo', 'sysparm_ck', 'attachFile']);
  assert.equal(form.get('upload_type'), 'file');
  assert.equal(form.get('load_demo'), 'false');
  assert.equal(form.get('sysparm_ck'), 'tok-abc');
  assert.equal(form.get('attachFile').name, `${SCOPE}_1.2.3.zip`);
  assert.equal(uploadForm({ app, zip, csrf: 't', demoData: true }).get('load_demo'), 'true');
});

test('deploy sends the processor request with the zip, the session and the CSRF token', async t => {
  const project = projectFor(t);
  const transport = fakeTransport({ instance: installedInstance(project) });
  const report = await deploy(project, transport);

  assert.equal(report.uploaded, true);
  // The deploy reads the instance's vendor prefix first, so the form page is the
  // GET for upload.do, not simply the first request.
  const page = transport.calls.find(call => call.method === 'GET' && call.url.includes('upload.do'));
  assert.equal(page.url, `${INSTANCE}/upload.do?sysparm_target=sys_app`);
  assert.equal(page.headers.Cookie, 'JSESSIONID=session-cookie');

  const post = transport.calls.find(call => call.method === 'POST');
  const url = new URL(post.url);
  assert.equal(url.pathname, '/sn_appclient_upload_processor.do');
  assert.deepEqual([...url.searchParams.keys()], [
    'sysparm_track_fluent_install', 'sysparm_async_fluent_install', 'sysparm_request_type',
    'sysparm_fluent_scope_id', 'sysparm_fluent_scope_name', 'sysparm_fluent_app_version',
    'sysparm_register_scope',
  ]);
  assert.equal(url.searchParams.get('sysparm_fluent_scope_id'), APP_SYS_ID);
  assert.equal(url.searchParams.get('sysparm_fluent_scope_name'), SCOPE);
  assert.equal(url.searchParams.get('sysparm_fluent_app_version'), '1.2.3');
  assert.equal(url.searchParams.get('sysparm_register_scope'), 'true');
  assert.equal(post.headers.Cookie, 'JSESSIONID=session-cookie');
  assert.equal(post.headers['X-UserToken'], 'tok-abc');
  assert.equal(post.form.get('sysparm_ck'), 'tok-abc');
  assert.equal(post.form.get('upload_type'), 'file');
  assert.equal(post.form.get('load_demo'), 'false');
  assert.equal(post.form.get('attachFile').name, `${SCOPE}_1.2.3.zip`);

  // The bytes on the wire are the artifact `app build --backend package` writes.
  const uploaded = Buffer.from(await post.form.get('attachFile').arrayBuffer());
  const expected = buildPackageZip(project, { now: new Date() });
  assert.equal(uploaded.length, expected.zip.length);
  assert.equal(uploaded.includes(Buffer.from('/scope/sys_app_')), true);
});

test('an existing scope is not registered again and demo data is a form field', async t => {
  const project = projectFor(t);
  const transport = fakeTransport({ scopeExists: true, instance: installedInstance(project) });
  await deploy(project, transport, { demoData: true });
  const post = transport.calls.find(call => call.method === 'POST');
  assert.equal(new URL(post.url).searchParams.has('sysparm_register_scope'), false);
  assert.equal(post.form.get('load_demo'), 'true');
  const scopeRead = transport.calls.find(call => call.table === 'sys_scope');
  assert.equal(scopeRead.query, `scope=${SCOPE}`);
});

// ── the failure rules ───────────────────────────────────────────────────

test('a 302 is a hard failure that says the app was not installed', async t => {
  const project = projectFor(t);
  const transport = fakeTransport({ upload: { redirect: true } });
  await assert.rejects(deploy(project, transport), error => {
    assert.equal(error.code, 'api_error');
    assert.match(error.message, /app was not installed/);
    assert.match(error.message, /redirect/i);
    assert.match(`${error.message} ${error.hint}`, /session or CSRF conflict|Re-authenticate/);
    return true;
  });
  assert.equal(transport.calls.some(call => call.method === 'POST'), true);
  // The scope-existence probe is a READ that happens before the upload; what must
  // not happen is a readback of the app or its records.
  assert.equal(transport.calls.some(call => call.method === 'READ' && call.table !== 'sys_scope'), false,
    'no readback after a refused upload');
});

test('a 200 with HTML is a failure, not an install', async t => {
  const project = projectFor(t);
  const transport = fakeTransport({ upload: { body: '<html><body>Log in</body></html>' } });
  await assert.rejects(deploy(project, transport), error => {
    assert.equal(error.code, 'api_error');
    assert.match(error.message, /HTML document/);
    assert.match(error.message, /not started|not installed/i);
    return true;
  });
  assert.equal(transport.calls.some(call => call.method === 'READ' && call.table !== 'sys_scope'), false);
});

test('JSON without executionTracker is not an install response', async t => {
  const project = projectFor(t);
  const transport = fakeTransport({ upload: { body: JSON.stringify({ result: { status: 'ok' } }) } });
  await assert.rejects(deploy(project, transport), /without an executionTracker/);
});

test('a failing tracker fails the deploy even though the upload answered 200', async t => {
  const project = projectFor(t);
  const transport = fakeTransport({
    instance: installedInstance(project),
    progress: [{ result: { status: '3', successful: false, status_label: 'Failed', error: 'Install failed: missing dependency' } }],
  });
  await assert.rejects(deploy(project, transport), error => {
    assert.equal(error.code, 'api_error');
    assert.match(error.message, /did not succeed/);
    assert.match(error.message, /missing dependency/);
    // The failure detail is not in the upload response: name the table an
    // operator can read, and the access it needs (a 403 hid it in practice).
    assert.match(error.hint, /sys_upgrade_history/);
    assert.match(error.hint, /read access/);
    return true;
  });
  assert.equal(transport.calls.some(call => call.method === 'READ' && call.table === 'sys_app'), false);
});

test('the tracker is polled to a terminal state before readback', async t => {
  const project = projectFor(t);
  const transport = fakeTransport({
    instance: installedInstance(project),
    progress: [
      { result: { status: '1', percent_complete: 10, links: { progress: { id: TRACKER } } } },
      { result: { status: '1', percent_complete: 80, links: { progress: { id: TRACKER } } } },
      { result: { status: '2', successful: true, percent_complete: 100 } },
    ],
  });
  const report = await deploy(project, transport);
  assert.equal(report.tracker.label, 'successful');
  assert.equal(report.records.verified, project.records.length);
});

test('a redirect-shaped transport error is classified without a status', () => {
  const redirect = new TypeError('fetch failed');
  redirect.cause = new Error('unexpected redirect');
  assert.equal(isRedirectFailure(redirect), true);
  assert.equal(isRedirectFailure({ status: 302 }), true);
  assert.equal(isRedirectFailure(new Error('connection reset')), false);
});

test('executionTracker is read only from an install response', () => {
  assert.equal(executionTrackerFrom(JSON.stringify({ executionTracker: TRACKER })), TRACKER);
  assert.equal(executionTrackerFrom(JSON.stringify({ result: { executionTracker: TRACKER } })), TRACKER);
  assert.equal(executionTrackerFrom(JSON.stringify({ tracker: TRACKER })), '');
  assert.equal(executionTrackerFrom('<html></html>'), '');
  assert.equal(executionTrackerFrom(''), '');
});

// ── readback ────────────────────────────────────────────────────────────

test('the happy path reports n of n records verified and the exact identity', async t => {
  const project = projectFor(t);
  const transport = fakeTransport({ instance: installedInstance(project) });
  const report = await deploy(project, transport);

  assert.equal(report.records.verified, project.records.length);
  assert.equal(report.records.total, project.records.length);
  assert.equal(report.app_verified, true);
  assert.equal(report.sys_id, APP_SYS_ID);
  assert.equal(report.scope, SCOPE);
  assert.equal(report.version, '1.2.3');
  assert.equal(report.written_to_instance, true);

  // Every packaged record was read back by sys_id, not by name.
  const reads = transport.calls.filter(call => call.method === 'READ' && call.table !== 'sys_scope');
  assert.equal(reads.length, project.records.length + 1);
  assert.equal(reads[0].table, 'sys_app');
  assert.equal(reads[0].query, `scope=${SCOPE}`);
  assert.deepEqual(reads.slice(1).map(call => call.query).sort(),
    [SYS_ID_A, SYS_ID_B].map(id => `sys_id=${id}`).sort());
});

test('a table that has no sys_scope or sys_update_name column verifies instead of failing', async t => {
  const project = projectFor(t);
  const instance = installedInstance(project);
  // Custom data tables and platform tables such as sys_variable_value or
  // sys_ui_element carry no sys_scope or sys_update_name column. The read omits
  // those keys rather than returning them empty, so comparing the absence failed
  // an install that had in fact succeeded.
  for (const key of Object.keys(instance.records)) {
    delete instance.records[key].sys_scope;
    delete instance.records[key].sys_update_name;
  }
  const transport = fakeTransport({ instance });
  const report = await deploy(project, transport);

  assert.equal(report.records.verified, project.records.length);
  assert.equal(report.records.total, project.records.length);
  assert.equal(report.app_verified, true);
  assert.equal(report.written_to_instance, true);
  // Not silent: every field the table cannot give back is named in the report.
  assert.equal(report.unverified_fields.length, project.records.length);
  for (const line of report.unverified_fields) {
    assert.match(line, /sys_scope: not a column on this table$/);
  }
});

test('a recomputed sys_update_name is not a disagreement', async t => {
  const project = projectFor(t);
  const instance = installedInstance(project);
  // The instance canonicalises sys_update_name on update (sys_dictionary becomes
  // <table>_<element>), so an unchanged project redeployed must still verify.
  for (const key of Object.keys(instance.records)) {
    instance.records[key].sys_update_name = 'sys_dictionary_demo_field';
  }
  const transport = fakeTransport({ instance });
  const report = await deploy(project, transport);

  assert.equal(report.records.verified, project.records.length);
  assert.equal(report.unverified_fields.length, 0);
});

test('a column that exists but is empty is still compared', async t => {
  const project = projectFor(t);
  const instance = installedInstance(project);
  const key = `sys_script/${SYS_ID_A}`;
  // Present and empty is a real value, not a missing column: it must still fail.
  instance.records[key].sys_scope = '';
  const transport = fakeTransport({ instance });

  await assert.rejects(deploy(project, transport), error => {
    assert.match(error.message, /sys_scope: uploaded .*, instance has ""/);
    assert.match(error.message, /1 of 2 records verified/);
    return true;
  });
});

test('a readback field mismatch is a failed deploy listing every disagreement', async t => {
  const project = projectFor(t);
  const instance = installedInstance(project);
  instance.records[`sys_script/${SYS_ID_A}`].condition = 'active=false';
  instance.records[`sys_script_include/${SYS_ID_B}`].api_name = 'x_1_demo.Other';
  const transport = fakeTransport({ instance });

  await assert.rejects(deploy(project, transport), error => {
    assert.equal(error.code, 'api_error');
    // Both records disagree, so neither can count as verified.
    assert.match(error.message, /0 of 2 records verified/);
    assert.match(error.message, /condition: uploaded "active=true", instance has "active=false"/);
    assert.match(error.message, /api_name: uploaded "x_1_demo\.DemoHelper", instance has "x_1_demo\.Other"/);
    assert.match(error.message, /never reports a mismatched install as deployed/);
    assert.match(error.hint, /re-run/);
    return true;
  });
});

test('a script whose stored bytes differ is a failure, CRLF and BOM included', async t => {
  const project = projectFor(t);
  const instance = installedInstance(project);
  const key = `sys_script/${SYS_ID_A}`;
  // The instance normalized CRLF to LF: one byte shorter per line.
  instance.records[key].script = TRICKY_SCRIPT.replaceAll('\r\n', '\n');
  const transport = fakeTransport({ instance });

  await assert.rejects(deploy(project, transport), error => {
    assert.match(error.message, /stored script is not the uploaded script/);
    assert.match(error.message, /first difference at byte/);
    return true;
  });
});

test('a missing sys_app row or a scope owned by another app is a failure', async t => {
  const project = projectFor(t);
  const missing = fakeTransport({ instance: { records: {} } });
  await assert.rejects(deploy(project, missing), /expected exactly one row for scope/);

  const wrongApp = fakeTransport({
    instance: { ...installedInstance(project), sys_app: { ...installedInstance(project).sys_app, sys_id: 'f'.repeat(32) } },
  });
  await assert.rejects(deploy(project, wrongApp), /the scope x_1_demo belongs to f{32}/);
});

test('a record the instance does not hold is a failure, not a skipped check', async t => {
  const project = projectFor(t);
  const instance = installedInstance(project);
  delete instance.records[`sys_script_include/${SYS_ID_B}`];
  const transport = fakeTransport({ instance });
  await assert.rejects(deploy(project, transport), /expected exactly one record, the instance returned 0/);
});

test('the verification field lists are exactly what the documents carry', async t => {
  // The deploy reads back the same lists the writer emits; this pins the
  // single-source-of-truth claim instead of trusting it.
  const project = projectFor(t);
  const scopeXml = buildScopeXml(project);
  for (const field of scopeVerificationFields(project)) {
    assert.match(scopeXml, new RegExp(`<${field.name}[ >][^<]*>${field.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</${field.name}>|`
      + `<${field.name}>${field.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</${field.name}>`));
  }
  for (const record of project.records) {
    const xml = buildRecordXml(record, project.app);
    const names = [...xml.matchAll(/<([a-z_]+)[\s>]/g)].map(match => match[1]);
    assert.deepEqual(names.filter(name => name !== 'record_update' && name !== record.table),
      recordVerificationFields(record, project.app).map(field => field.name));
  }
});

// ── the command ─────────────────────────────────────────────────────────

async function runDeploy(args, app) {
  await yargs(['app', ...args]).strictCommands().strictOptions()
    .option('json', { type: 'boolean' }).option('format', { type: 'string' })
    .option('get', { type: 'string' })
    .option('profile', { type: 'string' }).option('instance', { type: 'string' })
    .command(appCmd(handler => argv => handler(argv, app)))
    .fail((message, error) => { throw error || new Error(message); }).parse();
}

function commandApp(transport, { instance = INSTANCE } = {}) {
  return {
    sdk: transport.sdk,
    ok: () => {},
    requireInstance: () => {},
    getEffectiveInstance: () => instance,
    config: { profiles: {}, activeProfile: null },
  };
}

test('without --yes the deploy refuses and uploads nothing', async t => {
  const project = projectFor(t);
  const transport = fakeTransport({ instance: installedInstance(project) });
  const previous = process.env.JSN_NO_PROMPTS;
  process.env.JSN_NO_PROMPTS = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.JSN_NO_PROMPTS;
    else process.env.JSN_NO_PROMPTS = previous;
  });
  await assert.rejects(
    runDeploy(['deploy', '--dir', project.root, '--json'], commandApp(transport)),
    error => {
      assert.equal(error.code, 'confirmation_required');
      assert.match(error.message, /Pass --yes/);
      assert.match(error.hint, /--dir/);
      return true;
    },
  );
  assert.deepEqual(transport.calls, [], 'nothing may reach the instance before confirmation');
});

test('a build error uploads nothing and asks nothing', async t => {
  // No app.version: the package backend cannot build this project.
  const root = writeAppProject(t, happyProjectSpec({
    appYaml: PACKAGE_APP_YAML.replace(/,\n\s+"version": "1\.2\.3"/, ''),
  }));
  const transport = fakeTransport({});
  await assert.rejects(
    runDeploy(['deploy', '--dir', root, '--yes', '--json'], commandApp(transport)),
    error => {
      assert.equal(error.code, 'invalid_project');
      assert.match(error.message, /app\.version/);
      return true;
    },
  );
  assert.deepEqual(transport.calls, [], 'a build failure must not reach the instance');
});

test('a project that declares the update-set backend is refused with the other path', async t => {
  const root = writeAppProject(t, happyProjectSpec());
  const transport = fakeTransport({});
  await assert.rejects(
    runDeploy(['deploy', '--dir', root, '--yes', '--json'], commandApp(transport)),
    error => {
      assert.equal(error.code, 'usage_error');
      assert.match(error.message, /update-set/);
      assert.match(error.hint, /updatesets/);
      return true;
    },
  );
  assert.deepEqual(transport.calls, []);
});

test('--yes runs the deploy and reports the verified counts', async t => {
  const project = projectFor(t);
  const transport = fakeTransport({ instance: installedInstance(project) });
  const app = commandApp(transport);
  let reported = null;
  app.ok = (data, opts) => { reported = { data, opts }; };
  await runDeploy(['deploy', '--dir', project.root, '--yes', '--json'], app);

  assert.equal(reported.data.uploaded, true);
  assert.equal(reported.data.records.verified, project.records.length);
  assert.equal(reported.data.records.total, project.records.length);
  assert.equal(reported.data.scope, SCOPE);
  assert.equal(reported.data.version, '1.2.3');
  assert.equal(reported.data.sys_id, APP_SYS_ID);
  assert.match(reported.opts.summary, /records verified 2\/2/);
  assert.match(reported.opts.summary, /tracker successful/);
  assert.match(reported.opts.summary, /app sys_id/);
});

test('the human summary names every unverified field and drops the exact-match claim', async t => {
  const project = projectFor(t);
  const instance = installedInstance(project);
  // The tables carry no sys_scope column, so the deploy verifies every record but
  // cannot compare that field. The summary must say so instead of claiming an
  // exact match.
  for (const key of Object.keys(instance.records)) {
    delete instance.records[key].sys_scope;
  }
  const transport = fakeTransport({ instance });
  const app = commandApp(transport);
  let reported = null;
  app.ok = (data, opts) => { reported = { data, opts }; };
  await runDeploy(['deploy', '--dir', project.root, '--yes', '--json'], app);

  const summary = reported.opts.summary;
  assert.equal(reported.data.records.verified, project.records.length);
  assert.doesNotMatch(summary, /exactly what was uploaded/);
  assert.match(summary, /fields the instance does not expose \(2\):/);
  // Each entry names the table, the record and the field.
  for (const record of project.records) {
    assert.match(summary, new RegExp(`${record.table}/${record.sys_id} sys_scope: not a column`));
  }
  assert.match(summary, /could not be compared/);
  // The JSON report is unchanged: the same data is available structurally.
  assert.deepEqual(reported.data.unverified_fields, [
    `${project.records[0].table}/${project.records[0].sys_id} sys_scope: not a column on this table`,
    `${project.records[1].table}/${project.records[1].sys_id} sys_scope: not a column on this table`,
  ]);
});

test('a read-only profile blocks app deploy before the handler runs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-app-deploy-readonly-'));
  try {
    fs.mkdirSync(path.join(dir, 'servicenow'));
    fs.writeFileSync(path.join(dir, 'servicenow', 'config.json'), JSON.stringify({
      default_profile: 'ro',
      active_profile: 'ro',
      profiles: { ro: { instance_url: 'https://example.invalid', auth_method: 'gck', read_only: true } },
    }));
    const run = spawnSync(process.execPath, [CLI, 'app', 'deploy', '--dir', dir, '--yes', '--json'], {
      encoding: 'utf8', timeout: 15000,
      env: { ...cliEnv(dir), XDG_CONFIG_HOME: dir },
    });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    const envelope = JSON.parse(run.stdout);
    assert.equal(envelope.ok, false);
    assert.equal(envelope.code, 'read_only');
    assert.match(envelope.error, /read-only/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('app deploy still requires an instance', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-app-deploy-noinstance-'));
  try {
    const run = spawnSync(process.execPath, [CLI, 'app', 'deploy', '--dir', dir, '--yes', '--json'], {
      encoding: 'utf8', timeout: 15000,
      env: cliEnv(dir),
    });
    assert.equal(run.status, 2, run.stdout + run.stderr);
    const envelope = JSON.parse(run.stdout);
    assert.equal(envelope.ok, false);
    assert.match(`${envelope.error} ${envelope.hint || ''}`, /instance|profile/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── the confirmation gate and the reader's hostile-input rules ────────────

test('a declined install confirmation stops before any upload', async t => {
  const { confirmDeployInstall } = await import('../src/commands/app.js');
  const project = projectFor(t);
  let asked = null;
  const declined = await confirmDeployInstall({ dir: '.', yes: false }, {
    getEffectiveInstance: () => INSTANCE,
  }, project, {
    confirm: async (argv, app, question) => { asked = question; return false; },
  });
  assert.match(asked, /This writes to the instance/);
  assert.equal(declined, false, 'a declined answer must not let the deploy proceed');

  const accepted = await confirmDeployInstall({ dir: '.', yes: true }, {
    getEffectiveInstance: () => INSTANCE,
  }, project, { confirm: async () => true });
  assert.equal(accepted, true);
});

test('a code path that resolves outside the project through a link is refused', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-app-link-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'records', 'sys_script_include'), { recursive: true });
  fs.mkdirSync(path.join(root, 'code'), { recursive: true });
  fs.writeFileSync(path.join(root, 'app.js'), 'export default { version: 1, app: { name: "A", scope: "global" }, backend: "update-set" };\n');
  fs.writeFileSync(path.join(root, 'records', 'sys_script_include', 'U.json'), JSON.stringify({
    sys_id: 'a'.repeat(32), table: 'sys_script_include',
    fields: { name: 'U' }, code: { script: 'code/evil.js' },
  }));
  const outside = path.join(root, '..', `jsn-outside-${process.pid}.js`);
  fs.writeFileSync(outside, 'var stolen = 1;\n');
  t.after(() => fs.rmSync(outside, { force: true }));
  try {
    fs.symlinkSync(outside, path.join(root, 'code', 'evil.js'));
  } catch {
    t.skip('symlinks are unavailable on this host');
    return;
  }
  assert.throws(() => readAppProject(root), /resolves outside the project root through a link/);
});

test('metadata that would trap the host is refused inside the bounded context', () => {
  const source = [
    'var U = 1;',
    '',
    'export default {',
    `  sys_id: '${'a'.repeat(32)}',`,
    "  table: 'sys_script_include',",
    '  fields: new Proxy({}, { getPrototypeOf() { for (;;) {} } }),',
    '  script: U,',
    '};',
    '',
  ].join('\n');
  const started = Date.now();
  const result = extractRecordSource(source);
  assert.equal(result.ok, false);
  assert.match(result.error, /cannot read the default export/);
  assert.ok(Date.now() - started < 5000, 'validation must not hang on a hostile trap');
});

test('a regular expression after a control statement does not confuse extraction', () => {
  const body = "function U() {\n  if (true) /}/.test('}');\n  return 'ok';\n}\n";
  const source = body + `\nexport default {\n  sys_id: '${'a'.repeat(32)}',\n  table: 'sys_script_include',\n  fields: { name: 'U' },\n  script: U,\n};\n`;
  const result = extractRecordSource(source);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.body, body);
  assert.equal(recordSymbolName(result.metadata.script), 'U');
});

test('slash classification preserves the record body', () => {
  const cases = [
    "if (true) {} /}/.test('}');",
    "if (false) {} else {} /}/.test('}');",
    "try {} catch {} finally {} /}/.test('}');",
    "if (true) { {} /}/.test('}'); } /}/.test('}');",
    'var half = obj.return / 2;',
    'var half = obj?.in / 2;',
    'var half = obj.if() / 2;',
    'class C { #return = 8; half() { return this.#return / 2; } }',
    'var half = {} / 2;',
    'var half = function () {} / 2;',
    'for (var i = obj.of / 2; i; i--) {}',
    'for (; of / 2; ) {}',
    'for (const of of /}/.exec(text)) {}',
    'async function each() { for await (const item of /}/.exec(text)) {} /}/.test("}"); }',
    'var text = `${obj.throw / 2}`;',
    'var text = `${(() => { if (true) {} /[}`]/.test("}"); return 1; })()}`;',
  ];
  for (const statement of cases) {
    const body = `\uFEFFvar U = 1;\r\n  ${statement}\r\n`;
    const result = extractRecordSource(`${body}\r\nexport default { script: U };\r\n`);
    assert.equal(result.ok, true, `${statement}: ${result.error}`);
    assert.equal(result.body, body);
    assert.equal(recordSymbolName(result.metadata.script), 'U');
  }
});

test('division after a keyword property preserves the metadata literal', () => {
  const literal = '{ fields: { half: ({ return: 8 }).return / 2 } }';
  const result = extractRecordSource(`export default ${literal};\n`);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.literal, literal);
  assert.equal(result.metadata.fields.half, 4);
});

// ── the read-only plan (#762) ───────────────────────────────────────────

const EXTRA_SYS_ID = 'c'.repeat(32);

async function plan(project, transport) {
  return planAppPackage({ sdk: transport.sdk, project });
}

test('a plan on a fresh scope lists the app row and every record as adds and writes nothing', async t => {
  const project = projectFor(t);
  const transport = fakeTransport({});
  const report = await plan(project, transport);

  assert.equal(report.plan, true);
  assert.equal(report.written_to_instance, false);
  assert.equal(report.app_record, 'add');
  assert.deepEqual(report.adds, [
    { table: 'sys_app', sys_id: APP_SYS_ID, file: 'app.js' },
    { table: 'sys_script', sys_id: SYS_ID_A, file: 'records/sys_script/before-query.json' },
    { table: 'sys_script_include', sys_id: SYS_ID_B, file: 'records/sys_script_include/demo-helper.json' },
  ]);
  assert.deepEqual(report.changes, []);
  assert.deepEqual(report.deletes, []);
  assert.deepEqual(report.unmanaged, []);
  assert.deepEqual(report.problems, []);
  assert.deepEqual(report.counts, { adds: 3, changes: 0, deletes: 0, unmanaged: 0, unchanged: 0 });
  // The scan is bounded and says so, so a partial table read is never
  // presented as a complete one.
  assert.ok(report.notes.some(note => /at most 10000 rows per table/.test(note)), JSON.stringify(report.notes));
  assert.match(planSummary(report, INSTANCE), /unmanaged scan: at most 10000 rows per table/);
  // Every request the preview made is a read: no upload, no tracker, no write.
  // The transport records the dictionary reads separately (SCHEMA) because the
  // deploy's readback assertions count only its own post-install reads; both
  // kinds are GET-only here, which the loopback test proves over real HTTP.
  assert.ok(transport.calls.length > 0);
  assert.ok(transport.calls.every(call => call.method === 'READ' || call.method === 'SCHEMA'),
    JSON.stringify(transport.calls));
  assert.deepEqual(report.schema, {
    checked: true, source: 'instance', tables: 2, records_checked: 2, unverified_references: 0,
  });
});

test('a plan refuses a field the target table does not have, before any install', async t => {
  const project = projectFor(t, {
    records: {
      'sys_script/before-query': {
        sys_id: SYS_ID_A,
        table: 'sys_script',
        fields: { name: 'Before Query', activ: true },
        code: { script: 'code/before-query.js' },
      },
    },
  });
  const transport = fakeTransport({});
  const report = await plan(project, transport);

  // The deploy would refuse this project, so the preview must not present it as
  // ready: the typo is a plan problem, named with the file and the column.
  assert.equal(report.problems.length, 1);
  assert.match(report.problems[0], /records\/sys_script\/before-query\.json: fields\.activ is not a column on sys_script \(did you mean "active"\?\)/);
  assert.match(planSummary(report, INSTANCE), /problem: .*activ is not a column on sys_script/);
  assert.deepEqual(report.schema, {
    checked: true, source: 'instance', tables: 2, records_checked: 2, unverified_references: 0,
  });
  // Still a read: the preview checks fields, it does not try to fix them.
  assert.ok(transport.calls.every(call => call.method === 'READ' || call.method === 'SCHEMA'), JSON.stringify(transport.calls));
});

test('a plan with --schema validates from the cache and reads no dictionary', async t => {
  const project = projectFor(t);
  const transport = fakeTransport({});
  const schema = {
    version: 1,
    source: 'sys_dictionary',
    tables: Object.fromEntries(Object.entries(DICTIONARY).map(([name, columns]) => [name,
      Object.fromEntries(Object.entries(columns).map(([element, type]) => [element, { type }]))])),
  };
  const report = await planAppPackage({ sdk: transport.sdk, project, schema });

  assert.deepEqual(report.problems, []);
  assert.equal(report.schema.source, 'file');
  assert.equal(transport.calls.some(call => call.method === 'SCHEMA'), false,
    'a cache-backed plan reads no dictionary');
});

test('a plan compares the package values field by field and lists only real differences', async t => {
  const project = projectFor(t);
  const instance = installedInstance(project);
  instance.records[`sys_script/${SYS_ID_A}`].condition = 'active=false';
  instance.records[`sys_script_include/${SYS_ID_B}`].script = `${SIMPLE_INCLUDE}// changed locally\n`;
  const transport = fakeTransport({ instance });
  const report = await plan(project, transport);

  assert.equal(report.app_record, 'unchanged');
  assert.deepEqual(report.adds, []);
  assert.equal(report.changes.length, 2);
  assert.equal(report.changes[0].table, 'sys_script');
  assert.deepEqual(report.changes[0].fields, [
    { field: 'condition', code: false, package_value: 'active=true', instance_value: 'active=false' },
  ]);
  // A script is compared as bytes; the report names the sizes and the offset
  // rather than shipping the whole body into a diffable report.
  const scriptChange = report.changes[1].fields.find(field => field.field === 'script');
  assert.equal(scriptChange.code, true);
  assert.equal(scriptChange.package_bytes, Buffer.byteLength(SIMPLE_INCLUDE, 'utf8'));
  assert.ok(scriptChange.instance_bytes > scriptChange.package_bytes);
  assert.equal(typeof scriptChange.first_difference_byte, 'number');
  assert.equal(report.counts.unchanged, 1);
});

test('a packaged field the table does not expose is reported as unverified, never as a change', async t => {
  const project = projectFor(t);
  const instance = installedInstance(project);
  // The fixture's row has no `condition` column, so the value cannot be compared.
  delete instance.records[`sys_script/${SYS_ID_A}`].condition;
  const transport = fakeTransport({ instance });
  const report = await plan(project, transport);

  assert.deepEqual(report.changes, []);
  assert.deepEqual(report.unverified_fields, [
    `sys_script/${SYS_ID_A} condition: not a column on this table`,
  ]);
  assert.equal(report.counts.unchanged, 3);
  const summary = planSummary(report, INSTANCE);
  assert.match(summary, /fields the instance does not expose \(1\):/);
  assert.match(summary, /sys_script\/a{32} condition: not a column on this table/);
});

test('the same plan run twice with no local change produces an empty diff', async t => {
  const project = projectFor(t);
  const transport = fakeTransport({ instance: installedInstance(project) });
  const first = await plan(project, transport);
  const second = await plan(project, transport);

  assert.deepEqual(first.adds, []);
  assert.deepEqual(first.changes, []);
  assert.deepEqual(first.unmanaged, []);
  assert.deepEqual(second, first);
  assert.match(planSummary(first, INSTANCE), /No changes: the instance holds exactly what this package carries\./);
});

test('a record created in the app scope outside the project is unmanaged and a deploy never deletes it', async t => {
  const project = projectFor(t);
  const instance = installedInstance(project);
  // Another branch created this row in the same scope; the package does not carry it.
  instance.scope = { sys_script: [{ sys_id: SYS_ID_A }, { sys_id: EXTRA_SYS_ID }] };
  const transport = fakeTransport({ instance });
  const report = await plan(project, transport);

  assert.deepEqual(report.unmanaged, [{ table: 'sys_script', sys_id: EXTRA_SYS_ID }]);
  assert.equal(report.counts.unmanaged, 1);
  // Unmanaged is a report, never a plan problem: the plan exits 0.
  assert.deepEqual(report.problems, []);
  assert.match(planSummary(report, INSTANCE), /unmanaged sys_script\/c{32}/);

  // A following deploy stays inside INSERT_OR_UPDATE and leaves the row alone.
  const deployed = await deploy(project, transport);
  assert.equal(deployed.records.verified, project.records.length);
  assert.equal(transport.calls.some(call => call.method === 'DELETE'), false);
  assert.ok(instance.scope.sys_script.some(row => row.sys_id === EXTRA_SYS_ID), 'the unmanaged row must still exist');
});

test('a table the scope scan cannot read is reported as unscanned, not as an empty result', async t => {
  const project = projectFor(t);
  const instance = installedInstance(project);
  instance.scopeErrors = {
    sys_script: Object.assign(new Error('Invalid field sys_scope for table sys_script'), { status: 400 }),
  };
  const transport = fakeTransport({ instance });
  const report = await plan(project, transport);

  assert.deepEqual(report.unmanaged, []);
  assert.equal(report.unscanned_tables.length, 1);
  assert.equal(report.unscanned_tables[0].table, 'sys_script');
  assert.equal(report.unscanned_tables[0].status, 400);
  assert.match(report.unscanned_tables[0].reason, /Invalid field sys_scope/);
  assert.deepEqual(report.problems, []);
});

// ── malformed reads are not empty reads (#1069) ──────────────────────────
//
// The lenient seam turns a 2xx body without a result array into []. A preview
// that reads that as "nothing is there" claims records will be added and that
// the scope holds nothing — a plan built on an answer the instance never gave.
// The preview uses the strict seam and reports the read as unavailable.

test('a malformed app-row read is a plan problem, not a new application', async t => {
  const project = projectFor(t);
  const instance = installedInstance(project);
  instance.malformed = { sys_app: { error: 'no result envelope' } };
  const transport = fakeTransport({ instance });
  const report = await plan(project, transport);

  assert.equal(report.app_record, 'unreadable');
  assert.equal(report.adds.some(add => add.table === 'sys_app'), false, 'an unreadable row is never an add');
  assert.equal(report.problems.length, 1);
  assert.match(report.problems[0], /sys_app: the application row could not be read \(Malformed table response for sys_app/);
  assert.match(planSummary(report, INSTANCE), /problem: sys_app: the application row could not be read/);
  // Still read-only: the preview reports what it could not read.
  assert.ok(transport.calls.every(call => call.method === 'READ' || call.method === 'SCHEMA'), JSON.stringify(transport.calls));
});

test('a malformed record read is a plan problem, not an add', async t => {
  const project = projectFor(t);
  const instance = installedInstance(project);
  delete instance.records[`sys_script/${SYS_ID_A}`];
  instance.malformed = { sys_script: {} };
  const transport = fakeTransport({ instance });
  const report = await plan(project, transport);

  assert.equal(report.adds.some(add => add.table === 'sys_script'), false, 'an unreadable row is never an add');
  assert.ok(report.problems.some(problem => problem.startsWith(`sys_script/${SYS_ID_A}: the instance's row could not be read`)),
    JSON.stringify(report.problems));
  // The scope scan of the same table is strict too: an unreadable body does not
  // become "this package leaves nothing behind here".
  assert.ok(report.unscanned_tables.some(table => table.table === 'sys_script'
    && /Malformed table response for sys_script/.test(table.reason)), JSON.stringify(report.unscanned_tables));
  assert.deepEqual(report.unmanaged, []);
});

test('a genuinely empty instance is still reported as adds, not as unreadable', async t => {
  const project = projectFor(t);
  const transport = fakeTransport({});
  const report = await plan(project, transport);

  assert.equal(report.app_record, 'add');
  assert.equal(report.problems.length, 0);
  assert.equal(report.counts.adds, projectRecords(project).length + 1);
});

test('a scope already owned by another application is a plan problem', async t => {
  const project = projectFor(t);
  const instance = installedInstance(project);
  instance.sys_app = { ...instance.sys_app, sys_id: 'f'.repeat(32) };
  const transport = fakeTransport({ instance });
  const report = await plan(project, transport);

  assert.equal(report.app_record, 'conflict');
  assert.equal(report.problems.length, 1);
  assert.match(report.problems[0], /scope x_1_demo on the instance belongs to app f{32}/);
  assert.match(report.problems[0], /refuses a scope that already exists/);
});

test('a packaged id that belongs to another scope on the instance is a plan problem', async t => {
  const project = projectFor(t);
  const instance = installedInstance(project);
  instance.records[`sys_script/${SYS_ID_A}`].sys_scope = 'e'.repeat(32);
  const transport = fakeTransport({ instance });
  const report = await plan(project, transport);

  assert.equal(report.problems.length, 1);
  assert.match(report.problems[0], new RegExp(`sys_script/${SYS_ID_A} belongs to scope e{32}`));
});

test('--plan runs the preview through the command, uploads nothing and carries the rerun', async t => {
  const project = projectFor(t);
  const transport = fakeTransport({});
  const app = commandApp(transport);
  let reported = null;
  app.ok = (data, opts) => { reported = { data, opts }; };
  await runDeploy(['deploy', '--dir', project.root, '--plan', '--json'], app);

  assert.equal(reported.data.plan, true);
  assert.equal(reported.data.written_to_instance, false);
  assert.equal(reported.data.counts.adds, 3);
  assert.match(reported.opts.summary, /adds 3, changes 0, deletes 0, unmanaged 0/);
  assert.match(reported.opts.summary, /Nothing was written\./);
  assert.equal(reported.data.next_commands.length, 1);
  assert.match(reported.data.next_commands[0], /app deploy .*--yes/);
  assert.equal(transport.calls.some(call => call.method === 'POST'), false);
});

test('--plan --schema carries the cache into the deploy it suggests', async t => {
  const project = projectFor(t);
  const transport = fakeTransport({});
  const app = commandApp(transport);
  let reported = null;
  app.ok = (data, opts) => { reported = { data, opts }; };
  const cache = path.join(project.root, 'schema.json');
  fs.writeFileSync(cache, JSON.stringify({
    version: 1,
    source: 'sys_dictionary',
    tables: Object.fromEntries(Object.entries(DICTIONARY).map(([name, columns]) => [name,
      Object.fromEntries(Object.entries(columns).map(([element, type]) => [element, { type }]))])),
  }));

  await runDeploy(['deploy', '--dir', project.root, '--plan', '--schema', cache, '--json'], app);

  assert.equal(reported.data.schema.source, 'file');
  assert.equal(transport.calls.some(call => call.method === 'SCHEMA'), false,
    'the cache replaces the dictionary read');
  // The suggested deploy must keep the dictionary source the preview used: an
  // instance-backed rerun would fail on the read the cache exists to avoid.
  assert.equal(reported.data.next_commands.length, 1);
  assert.match(reported.data.next_commands[0], /--schema/);
  assert.ok(reported.data.next_commands[0].replace(/'/g, '').includes(cache),
    reported.data.next_commands[0]);
});

test('--plan wins over --yes and still uploads nothing', async t => {
  const project = projectFor(t);
  const transport = fakeTransport({});
  await runDeploy(['deploy', '--dir', project.root, '--plan', '--yes', '--json'], commandApp(transport));
  assert.equal(transport.calls.some(call => call.method === 'POST'), false);
});

test('a plan problem exits non-zero, and an unmanaged record does not', async t => {
  const project = projectFor(t);
  const previous = process.exitCode;
  try {
    const clean = fakeTransport({ instance: installedInstance(project) });
    await runDeploy(['deploy', '--dir', project.root, '--plan', '--json'], commandApp(clean));
    assert.notEqual(process.exitCode, 1, 'an empty plan must exit 0');

    const instance = installedInstance(project);
    instance.sys_app = { ...instance.sys_app, sys_id: 'f'.repeat(32) };
    const conflicted = fakeTransport({ instance });
    await runDeploy(['deploy', '--dir', project.root, '--plan', '--json'], commandApp(conflicted));
    assert.equal(process.exitCode, 1);
  } finally {
    process.exitCode = previous;
  }
});

test('a project that cannot be packaged fails the plan before reading the instance', async t => {
  const root = writeAppProject(t, happyProjectSpec({
    appYaml: PACKAGE_APP_YAML.replace(/,\n\s+"version": "1\.2\.3"/, ''),
  }));
  const transport = fakeTransport({});
  const project = readAppProject(root);
  await assert.rejects(plan(project, transport), error => {
    assert.equal(error.code, 'invalid_project');
    assert.match(error.message, /app\.version/);
    return true;
  });
  assert.deepEqual(transport.calls, [], 'validation must not reach the instance');
});

test('the plan flag is a declared read-only invocation, not a mutation', async t => {
  const { buildCLI } = await import('../src/cli.js');
  const { collectCapabilities, operationOf } = await import('../src/capabilities.js');
  const { isMutationCommand } = await import('../src/mutations.js');

  // buildCLI constructs an App from the config, so point every config root at a
  // temporary directory: this test reads capability declarations, never a
  // developer's profiles.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-plan-capabilities-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const saved = {
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    JSN_DATA_HOME: process.env.JSN_DATA_HOME,
  };
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = path.join(home, 'config');
  process.env.JSN_DATA_HOME = path.join(home, 'data');
  try {
    buildCLI([]);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  assert.deepEqual(collectCapabilities().get('app').mutationReadOnlyFlags, { deploy: ['plan'], uninstall: ['plan'] });
  assert.equal(isMutationCommand({ _: ['app', 'deploy'], plan: true }), false);
  assert.equal(isMutationCommand({ _: ['app', 'deploy'], plan: false }), true);
  assert.equal(isMutationCommand({ _: ['app', 'deploy'] }), true);
  // The preference guard must not classify a preview as a write. `deploy` has
  // no preference verb of its own, so pin the mechanism on a synthetic map:
  // without the flag it classifies, with it the invocation writes nothing.
  const caps = new Map([['app', {
    mutationSubcommands: ['deploy'],
    operations: { deploy: 'create' },
    mutationReadOnlyFlags: { deploy: ['plan'] },
  }]]);
  assert.equal(operationOf({ _: ['app', 'deploy'], plan: true }, caps), null);
  assert.equal(operationOf({ _: ['app', 'deploy'] }, caps), 'create');
});

// ── the plan against a loopback instance, on a read-only profile ────────

/**
 * A loopback Table API holding `rows` per table, and nothing else.
 *
 * Any request that is not a GET and not the basic-auth session bootstrap is
 * answered 405, so a plan that tried to upload, poll a tracker or write would
 * fail the run instead of quietly succeeding.
 */
async function loopbackInstance(t, rows, profile = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-app-plan-'));
  const requests = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://fixture');
    requests.push({ method: request.method, path: url.pathname, query: Object.fromEntries(url.searchParams) });
    response.setHeader('Content-Type', 'application/json');
    if (request.method === 'POST' && url.pathname === '/angular.do') {
      response.setHeader('x-usertoken-response', 'synthetic-session-token');
      response.end('{}');
      return;
    }
    if (request.method !== 'GET') {
      response.statusCode = 405;
      response.end('{"error":{"message":"fixture refuses every write"}}');
      return;
    }
    const prefix = '/api/now/table/';
    if (!url.pathname.startsWith(prefix)) {
      response.statusCode = 404;
      response.end('{"error":{"message":"not a table read"}}');
      return;
    }
    const table = url.pathname.slice(prefix.length);
    if (!rows[table]) {
      response.statusCode = 404;
      response.end('{"error":{"message":"no such table"}}');
      return;
    }
    const query = url.searchParams.get('sysparm_query') || '';
    const limit = Number(url.searchParams.get('sysparm_limit') || '20');
    // Enough of the encoded-query grammar for the reads under test: equality,
    // `fieldINa,b`, `fieldISNOTEMPTY`, and the ORDERBY clauses (which do not
    // filter). Anything else compares as equality, so a new clause shape shows
    // up as a mismatch rather than a silent match.
    const clauseMatches = (row, clause) => {
      if (/^ORDERBY/i.test(clause)) return true;
      const [field, ...rest] = clause.split('=');
      const value = rest.join('=');
      if (field.endsWith('ISNOTEMPTY')) {
        const name = field.slice(0, -'ISNOTEMPTY'.length);
        return row[name] !== undefined && row[name] !== null && String(row[name]) !== '';
      }
      if (field.endsWith('IN') && value) {
        const name = field.slice(0, -'IN'.length);
        return value.split(',').includes(String(row[name] ?? ''));
      }
      return String(row[field] ?? '') === value;
    };
    const matched = rows[table].filter(row => query.split('^').filter(Boolean).every(clause => clauseMatches(row, clause))).slice(0, limit);
    response.end(JSON.stringify({ result: matched }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  fs.mkdirSync(path.join(root, 'servicenow'));
  fs.writeFileSync(path.join(root, 'servicenow/config.json'), JSON.stringify({
    default_profile: 'fixture',
    profiles: { fixture: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic', ...profile } },
  }));
  const env = {
    ...process.env,
    HOME: root,
    XDG_CONFIG_HOME: root,
    XDG_CACHE_HOME: path.join(root, 'cache'),
    JSN_DATA_HOME: path.join(root, 'data'),
    SN_USERNAME: 'fixture',
    SN_PASSWORD: 'fixture-secret',
    JSN_NO_HEADER: '1',
    JSN_NO_PROMPTS: '1',
    JSN_NO_VERSION_CHECK: '1',
    JSN_NO_SKILL_CHECK: '1',
    JSN_NO_DOCS_CHECK: '1',
    CI: '1',
  };
  for (const key of Object.keys(env)) if (/PROXY|^NODE_OPTIONS$|^SERVICENOW_/i.test(key)) delete env[key];
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const run = args => new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args, '--profile', 'fixture', '--json'], { cwd: path.resolve('.'), env });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', status => {
      let json; try { json = JSON.parse(stdout); } catch { /* asserted by the caller */ }
      resolve({ status, stdout, stderr, json });
    });
  });
  return { requests, run };
}

test('a read-only profile runs the plan against a real scope, twice, with GET-only traffic', async t => {
  const project = projectFor(t);
  const instance = installedInstance(project);
  const rows = {
    sys_app: [instance.sys_app],
    sys_script: [instance.records[`sys_script/${SYS_ID_A}`], { sys_id: EXTRA_SYS_ID, sys_scope: APP_SYS_ID }],
    sys_script_include: [instance.records[`sys_script_include/${SYS_ID_B}`]],
    // The plan validates every record field against the target dictionary
    // before it reports a change, so the fixture serves the same read the
    // instance would: one db_object row per record table, one dictionary row
    // per column.
    sys_db_object: Object.keys(DICTIONARY).map((name, index) => ({ name, sys_id: String(index + 1).repeat(32), super_class: '' })),
    sys_dictionary: Object.entries(DICTIONARY).flatMap(([name, columns]) => Object.entries(columns)
      .map(([element, internal_type], index) => ({
        name, element, internal_type, reference: '', active: 'true', sys_id: `${index}${'a'.repeat(31)}`,
      }))),
  };
  const fixtureInstance = await loopbackInstance(t, rows, { read_only: true });

  const first = await fixtureInstance.run(['app', 'deploy', '--dir', project.root, '--plan']);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(first.json.ok, true);
  const planData = first.json.data;
  assert.equal(planData.plan, true);
  assert.equal(planData.written_to_instance, false);
  assert.deepEqual(planData.adds, []);
  assert.deepEqual(planData.changes, []);
  assert.deepEqual(planData.deletes, []);
  assert.deepEqual(planData.unmanaged, [{ table: 'sys_script', sys_id: EXTRA_SYS_ID }]);
  assert.deepEqual(planData.problems, []);

  // The same plan twice is byte-identical JSON: diffable in CI.
  const second = await fixtureInstance.run(['app', 'deploy', '--dir', project.root, '--plan']);
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.deepEqual(second.json.data, planData);

  // A read-only profile only ever produced table GETs (plus the auth bootstrap).
  assert.ok(fixtureInstance.requests.length > 0);
  assert.ok(fixtureInstance.requests.every(call => call.method === 'GET' || call.path === '/angular.do'),
    JSON.stringify(fixtureInstance.requests));
  assert.equal(fixtureInstance.requests.some(call => call.path === '/sn_appclient_upload_processor.do'), false);

  // The same profile still refuses the install itself.
  const install = await fixtureInstance.run(['app', 'deploy', '--dir', project.root, '--yes']);
  assert.equal(install.status, 1, install.stdout + install.stderr);
  assert.equal(install.json.code, 'read_only');
  assert.equal(fixtureInstance.requests.some(call => call.path === '/sn_appclient_upload_processor.do'), false);
});

// ── committed tombstones (#763, #1069) ───────────────────────────────────
//
// A tombstone is the only source of a delete, and the package backend cannot
// perform one (ServiceNow's installer ignores action="DELETE" members). The
// build refuses such a project; so does the preview, with the same errors, so
// a plan can never advertise a delete the deploy would not do.

const GONE_SYS_ID = 'c'.repeat(32);

/** The happy-path package project plus one tombstone, read from a real directory. */
function projectWithDelete(t, overrides = {}) {
  const root = writeAppProject(t, happyProjectSpec({
    appYaml: PACKAGE_APP_YAML,
    tombstones: {
      'sys_script_include/laptop-utils': tombstoneMetadata({ sys_id: GONE_SYS_ID, name: 'LaptopUtils' }),
    },
    ...overrides,
  }));
  return readAppProject(root);
}

/** Run `body` with prompts disabled, restoring the environment afterwards. */
async function unattended(t, body) {
  const previous = process.env.JSN_NO_PROMPTS;
  process.env.JSN_NO_PROMPTS = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.JSN_NO_PROMPTS;
    else process.env.JSN_NO_PROMPTS = previous;
  });
  return body();
}

test('a plan refuses a tombstoned project for the same reason the build does, and advertises no delete', async t => {
  const project = projectWithDelete(t);
  const instance = installedInstance(project);
  // The row is still in scope AND still readable by id: the deploy could delete
  // it — except the package backend cannot, so the preview refuses up front
  // rather than printing a delete that would never happen.
  instance.scope = { sys_script_include: [{ sys_id: GONE_SYS_ID, sys_scope: APP_SYS_ID }] };
  instance.records[`sys_script_include/${GONE_SYS_ID}`] = { sys_id: GONE_SYS_ID, sys_scope: APP_SYS_ID };
  const transport = fakeTransport({ instance });

  await assert.rejects(plan(project, transport), error => {
    assert.equal(error.code, 'invalid_project');
    assert.match(error.message, new RegExp(`sys_script_include/${GONE_SYS_ID}`));
    assert.match(error.message, /ignores action="DELETE" members/);
    assert.match(error.message, /--backend update-set/);
    return true;
  });
  assert.deepEqual(transport.calls, [], 'a refused project sends no request, so nothing is read or written');
});

test('a plan and a deploy answer the same way about a tombstoned project', async t => {
  await unattended(t, async () => {
    const project = projectWithDelete(t);
    const transport = fakeTransport({ instance: installedInstance(project) });
    // Same refusal from both paths: the preview is not a second opinion about
    // what a package may delete.
    const planned = await plan(project, transport).then(() => null, error => error);
    const deployed = await deploy(project, transport).then(() => null, error => error);
    assert.ok(planned && deployed);
    assert.equal(planned.code, deployed.code);
    assert.deepEqual(planned.errors, deployed.errors);
    assert.deepEqual(transport.calls, []);
  });
});

test('deploy and jsn app deploy refuse a tombstoned package before any request', async t => {
  await unattended(t, async () => {
    const project = projectWithDelete(t);
    const transport = fakeTransport({ instance: installedInstance(project) });

    await assert.rejects(deploy(project, transport), error => {
      assert.equal(error.code, 'invalid_project');
      assert.match(error.message, new RegExp(`sys_script_include/${GONE_SYS_ID}`));
      assert.match(error.message, /ignores action="DELETE" members/);
      assert.match(error.message, /--backend update-set/);
      assert.match(error.message, new RegExp(`jsn records delete --table sys_script_include --sys-id ${GONE_SYS_ID}`));
      return true;
    });
    assert.deepEqual(transport.calls, [], 'refused tombstoned package sends no requests');

    for (const extra of [['--yes'], ['--yes', '--allow-deletes'], []]) {
      const cliTransport = fakeTransport({ instance: installedInstance(project) });
      await assert.rejects(
        runDeploy(['deploy', '--dir', project.root, '--json', ...extra], commandApp(cliTransport)),
        error => {
          assert.equal(error.code, 'invalid_project');
          assert.match(error.message, /--backend update-set/);
          assert.match(error.message, /jsn records delete/);
          return true;
        },
      );
      assert.deepEqual(cliTransport.calls, [], 'CLI refusal sends no requests');
    }
  });
});

test('verifyInstall proves a delete the row was there for, and reports one that was already gone', async t => {
  // Readback keeps failing closed on deletes even though package builds refuse
  // tombstones (#791).
  const project = projectWithDelete(t);
  const instance = installedInstance(project);
  instance.records[`sys_script_include/${GONE_SYS_ID}`] = { sys_id: GONE_SYS_ID };
  const transport = fakeTransport({ instance });

  const before = await readDeletePresence(transport.sdk, project);
  assert.equal(before.get(`sys_script_include/${GONE_SYS_ID}`), 'present');
  delete instance.records[`sys_script_include/${GONE_SYS_ID}`];

  const report = await verifyInstall({ sdk: transport.sdk, project, before });
  assert.equal(report.deletes_verified, 1);
  assert.equal(report.deletes_total, 1);
  assert.deepEqual(report.deletes_already_absent, []);
  assert.deepEqual(report.deletes_unverified, []);
  assert.deepEqual(report.mismatches, []);
  assert.equal(report.verified, project.records.length);
});

test('verifyInstall does not count a delete that was already gone before the install', async t => {
  const project = projectWithDelete(t);
  const transport = fakeTransport({ instance: installedInstance(project) });
  const before = await readDeletePresence(transport.sdk, project);
  const report = await verifyInstall({ sdk: transport.sdk, project, before });

  assert.equal(report.deletes_verified, 0);
  assert.equal(report.deletes_total, 1);
  assert.equal(report.deletes_already_absent.length, 1);
  assert.match(report.deletes_already_absent[0], /already absent before this deploy/);
});

test('verifyInstall marks an unreadable pre-install row as unverified, never verified', async t => {
  const project = projectWithDelete(t);
  const transport = fakeTransport({ instance: installedInstance(project) });
  const inner = transport.sdk.listStrict;
  let failed = false;
  transport.sdk.listStrict = async (table, params) => {
    if (!failed && table === 'sys_script_include' && String(params?.get('sysparm_query')) === `sys_id=${GONE_SYS_ID}`) {
      failed = true;
      throw Object.assign(new Error('403 Forbidden'), { status: 403 });
    }
    return inner(table, params);
  };

  const before = await readDeletePresence(transport.sdk, project);
  const report = await verifyInstall({ sdk: transport.sdk, project, before });

  assert.equal(report.deletes_verified, 0);
  assert.equal(report.deletes_unverified.length, 1);
  assert.match(report.deletes_unverified[0], /presence before the install was not observable/);
});

test('verifyInstall marks a malformed post-install tombstone read as unverified, never verified', async t => {
  const project = projectWithDelete(t);
  const instance = installedInstance(project);
  instance.records[`sys_script_include/${GONE_SYS_ID}`] = { sys_id: GONE_SYS_ID };
  const transport = fakeTransport({ instance });

  const before = await readDeletePresence(transport.sdk, project);
  delete instance.records[`sys_script_include/${GONE_SYS_ID}`];

  const inner = transport.sdk.listStrict;
  transport.sdk.listStrict = async (table, params) => {
    if (table === 'sys_script_include') return { result: [] };
    return inner(table, params);
  };

  const report = await verifyInstall({ sdk: transport.sdk, project, before });
  assert.equal(report.deletes_verified, 0, 'a malformed answer must not count as a proved delete');
  assert.equal(report.deletes_total, 1);
  assert.equal(report.deletes_unverified.length, 1);
  assert.match(report.deletes_unverified[0], /could not be read back after the install/);
  assert.match(report.deletes_unverified[0], /Malformed table response/);
});

test('verifyInstall keeps reporting the other delete when one tombstone read returns 403', async t => {
  const OTHER_SYS_ID = 'e'.repeat(32);
  const project = projectWithDelete(t, {
    tombstones: {
      'sys_script_include/laptop-utils': tombstoneMetadata({ sys_id: GONE_SYS_ID, name: 'LaptopUtils' }),
      'sys_script_include/other-helper': tombstoneMetadata({ sys_id: OTHER_SYS_ID, name: 'OtherHelper' }),
    },
  });
  const instance = installedInstance(project);
  instance.records[`sys_script_include/${GONE_SYS_ID}`] = { sys_id: GONE_SYS_ID };
  instance.records[`sys_script_include/${OTHER_SYS_ID}`] = { sys_id: OTHER_SYS_ID };
  const transport = fakeTransport({ instance });

  const before = await readDeletePresence(transport.sdk, project);
  delete instance.records[`sys_script_include/${GONE_SYS_ID}`];
  delete instance.records[`sys_script_include/${OTHER_SYS_ID}`];

  const inner = transport.sdk.listStrict;
  transport.sdk.listStrict = async (table, params) => {
    if (String(params?.get('sysparm_query')) === `sys_id=${GONE_SYS_ID}`) {
      throw Object.assign(new Error('403 Forbidden'), { status: 403 });
    }
    return inner(table, params);
  };

  const report = await verifyInstall({ sdk: transport.sdk, project, before });
  assert.equal(report.verified, report.total, 'the install report survives');
  assert.equal(report.deletes_verified, 1, 'the readable tombstone is still proved');
  assert.equal(report.deletes_total, 2);
  assert.equal(report.deletes_unverified.length, 1);
  assert.match(report.deletes_unverified[0], new RegExp(GONE_SYS_ID));
  assert.match(report.deletes_unverified[0], /403 Forbidden/);
});

test('verifyInstall fails closed when the instance still holds a tombstoned row', async t => {
  const project = projectWithDelete(t);
  const instance = installedInstance(project);
  instance.records[`sys_script_include/${GONE_SYS_ID}`] = { sys_id: GONE_SYS_ID };
  const transport = fakeTransport({ instance });

  const before = await readDeletePresence(transport.sdk, project);
  const report = await verifyInstall({ sdk: transport.sdk, project, before });

  assert.equal(report.deletes_total, 1);
  assert.equal(report.deletes_verified, 0);
  assert.equal(report.mismatches.length, 1);
  assert.match(report.mismatches[0], new RegExp(`sys_script_include/${GONE_SYS_ID}: the package deletes this row`));
  assert.match(report.mismatches[0], /the instance still holds it/);
});

test('a scope whose vendor prefix is not the instance\'s is refused before anything is uploaded', async t => {
  const project = projectFor(t);
  const transport = fakeTransport({ instance: installedInstance(project), vendorPrefix: '8821' });

  await assert.rejects(deploy(project, transport), error => {
    assert.equal(error.code, 'usage_error');
    assert.match(error.message, /vendor prefix "1"/);
    assert.match(error.message, /only accepts scoped applications under "x_8821_\.\.\."/);
    assert.match(error.message, /Unable to install third party application/);
    return true;
  });
  assert.deepEqual(transport.calls.filter(call => call.method === 'POST'), [],
    'a foreign scope sends no request that could install anything');
});

test('the instance reports its prefix as x_<code>_, which a scope under it matches', async t => {
  // What a PDI answers (dev485581, 12 Dec 2026: {"result":"x_2317884_"}).
  const project = projectFor(t);
  const report = await deploy(project, fakeTransport({ instance: installedInstance(project), vendorPrefix: 'x_1_' }));
  assert.equal(report.uploaded, true, 'x_1_demo matches the reported prefix x_1_');

  const foreign = fakeTransport({ instance: installedInstance(project), vendorPrefix: 'x_8821_' });
  await assert.rejects(deploy(project, foreign), error => {
    assert.equal(error.code, 'usage_error');
    assert.match(error.message, /only accepts scoped applications under "x_8821_\.\.\."/);
    return true;
  });
  assert.deepEqual(foreign.calls.filter(call => call.method === 'POST'), []);
});

test('a matching vendor prefix, or an instance that cannot report one, deploys', async t => {
  const project = projectFor(t);
  const matched = fakeTransport({ instance: installedInstance(project), vendorPrefix: '1' });
  const report = await deploy(project, matched);
  assert.equal(report.uploaded, true, 'x_1_demo matches vendor prefix 1');

  const unknown = fakeTransport({ instance: installedInstance(project), vendorPrefix: null });
  const allowed = await deploy(project, unknown);
  assert.equal(allowed.uploaded, true, 'an instance without the endpoint still deploys');
});

test('--yes alone does not authorize a delete; --allow-deletes does', async () => {
  const { deleteApprovalRequired } = await import('../src/commands/app.js');
  const base = { hasDeletes: true, unattended: false, yes: true, allowDeletes: false };
  assert.equal(deleteApprovalRequired(base), true,
    '--yes answers "on this target?" and never shows which rows would go');
  assert.equal(deleteApprovalRequired({ ...base, yes: false }), false,
    'an interactive confirmation names every row, so it approves the delete');
  assert.equal(deleteApprovalRequired({ ...base, unattended: true }), true,
    'a script or agent has to say --allow-deletes');
  assert.equal(deleteApprovalRequired({ ...base, allowDeletes: true }), false);
  assert.equal(deleteApprovalRequired({ ...base, hasDeletes: false }), false,
    'a package with no tombstones keeps the ordinary --yes flow');
});

test('a failed tombstone write leaves no partial tombstone behind', async (t) => {
  const { writeTombstoneFile } = await import('../src/commands/app.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-tombstone-write-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'laptop-utils.deleted.json');

  // The exclusive create succeeds and the data write fails: a leftover empty
  // file would make every later project read reject the project.
  assert.throws(() => writeTombstoneFile(file, '{}\n', {
    write: () => { throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }); },
  }), /no space left/);
  assert.equal(fs.existsSync(file), false, 'the file this call created is removed');

  // A file somebody else put there is never removed by a failed attempt.
  fs.writeFileSync(file, '{"sys_id":"kept"}\n');
  assert.throws(() => writeTombstoneFile(file, '{}\n'), error => error.created === false);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"sys_id":"kept"}\n', 'the existing file is untouched');
});

test('the deploy confirmation names the delete count and every row', async t => {
  const { confirmDeployInstall } = await import('../src/commands/app.js');
  const project = projectWithDelete(t);
  let asked = '';
  const proceed = await confirmDeployInstall({ dir: '.', yes: false },
    { getEffectiveInstance: () => INSTANCE }, project, {
      confirm: async (argv, app, question) => { asked = question; return true; },
    });

  assert.equal(proceed, true);
  assert.match(asked, /DELETES 1 record:/);
  assert.match(asked, new RegExp(`sys_script_include/${GONE_SYS_ID} \\(LaptopUtils\\)`));
  assert.match(asked, /This writes to the instance/);

  // A project with no tombstone asks nothing about deletes.
  let plainAsked = '';
  await confirmDeployInstall({ dir: '.', yes: false },
    { getEffectiveInstance: () => INSTANCE }, projectFor(t), {
      confirm: async (argv, app, question) => { plainAsked = question; return true; },
    });
  assert.equal(plainAsked.includes('DELETES'), false);
});

// ── grouped records (issue #764) ─────────────────────────────────────────
//
// A child is a record: the plan lists it and reads it back, and the deploy's
// total includes it, whether it travels inside the parent's payload or as its
// own member.

test('a plan and a deploy count a grouped child as a record', async t => {
  const POLICY_ID = 'e'.repeat(32);
  const ACTION_ID = 'f'.repeat(32);
  const project = projectFor(t, {
    records: {
      'sys_ui_policy/policy': {
        sys_id: POLICY_ID,
        table: 'sys_ui_policy',
        fields: { short_description: 'Demo policy' },
        children: [{
          sys_id: ACTION_ID,
          table: 'sys_ui_policy_action',
          fields: { field: 'priority', ui_policy: POLICY_ID, visible: 'true' },
        }],
      },
    },
  });

  const transport = fakeTransport({});
  const report = await plan(project, transport);
  const total = projectRecords(project).length;
  assert.equal(total, 4, 'two fixture records plus the policy and its action');
  assert.equal(report.counts.adds, total + 1, 'the app row and every record, children included');
  assert.ok(report.adds.some(add => add.table === 'sys_ui_policy_action' && add.sys_id === ACTION_ID),
    JSON.stringify(report.adds));
  assert.ok(report.notes.some(note => /at most 10000 rows per table/.test(note)));

  const installed = fakeTransport({ instance: installedInstance(project) });
  const deployed = await deploy(project, installed);
  assert.equal(deployed.records.total, total);
  assert.equal(deployed.records.verified, total);

});

test('a grouped child field missing from the dictionary is refused before upload', async t => {
  const POLICY_ID = 'e'.repeat(32);
  const ACTION_ID = 'f'.repeat(32);
  // `visibile` is the typo the installer ignores: a child carried inside the
  // parent's payload is still a record, so its fields are checked against
  // sys_dictionary exactly like a top-level record's.
  const project = projectFor(t, {
    records: {
      'sys_ui_policy/policy': {
        sys_id: POLICY_ID,
        table: 'sys_ui_policy',
        fields: { short_description: 'Demo policy' },
        children: [{
          sys_id: ACTION_ID,
          table: 'sys_ui_policy_action',
          fields: { field: 'priority', ui_policy: POLICY_ID, visibile: 'true' },
        }],
      },
    },
  });

  const transport = fakeTransport({});
  await assert.rejects(deploy(project, transport), error => {
    assert.equal(error.code, 'invalid_project');
    assert.match(error.message, /fields\.visibile is not a column on sys_ui_policy_action/);
    assert.match(error.message, /did you mean "visible"\?/);
    assert.match(error.message, /records\/sys_ui_policy\/policy\.json/);
    return true;
  });
  assert.equal(transport.calls.some(call => call.method === 'POST'), false,
    'a refused field check never reaches the upload processor');
});

// ── a label row the platform made itself ────────────────────────────────

const LABEL_ID = 'c'.repeat(32);
const PLATFORM_LABEL_ID = 'a07824aec3819f9068353eec05013104';
const LABEL_KEY = 'name=x_1_demo_loan^element=return_due^language=en';

function projectWithLabel(t) {
  return projectFor(t, {
    records: {
      'sys_documentation/return_due': {
        sys_id: LABEL_ID,
        table: 'sys_documentation',
        fields: { name: 'x_1_demo_loan', element: 'return_due', label: 'Return due', plural: 'Return dues', language: 'en' },
      },
    },
  });
}

/** The install as the platform leaves it: the label row under its own sys_id. */
function relabelledInstance(project, rows) {
  const instance = installedInstance(project);
  const packaged = instance.records[`sys_documentation/${LABEL_ID}`];
  delete instance.records[`sys_documentation/${LABEL_ID}`];
  instance.byQuery = { [`sys_documentation?${LABEL_KEY}`]: rows(packaged) };
  return instance;
}

test('a label row the platform made under its own sys_id verifies by its table, element and language', async t => {
  const project = projectWithLabel(t);
  const transport = fakeTransport({
    instance: relabelledInstance(project, row => [{ ...row, sys_id: PLATFORM_LABEL_ID }]),
  });
  const report = await deploy(project, transport);

  assert.equal(report.records.verified, report.records.total);
  assert.deepEqual(report.matched_by_key,
    [`sys_documentation/${LABEL_ID} is sys_documentation/${PLATFORM_LABEL_ID} (${LABEL_KEY})`]);
  const reads = transport.calls.filter(call => call.method === 'READ' && call.table === 'sys_documentation');
  assert.deepEqual(reads.map(call => call.query), [`sys_id=${LABEL_ID}`, LABEL_KEY], 'the sys_id is read first');
});

test('a label row found by its key still fails on any field the install did not store', async t => {
  const project = projectWithLabel(t);
  const transport = fakeTransport({
    instance: relabelledInstance(project, row => [{ ...row, sys_id: PLATFORM_LABEL_ID, label: 'Due back' }]),
  });
  await assert.rejects(deploy(project, transport), error => {
    assert.match(error.message, /2 of 3 records verified/);
    assert.match(error.message, new RegExp(`sys_documentation/${LABEL_ID} label: uploaded "Return due", instance has "Due back"`));
    assert.match(error.message, /jsn never reports a mismatched install as deployed/);
    return true;
  });
});

test('a label row the key finds twice, or not at all, is a failed deploy', async t => {
  const project = projectWithLabel(t);
  for (const [rows, count] of [[row => [row, { ...row, sys_id: PLATFORM_LABEL_ID }], 2], [() => [], 0]]) {
    const transport = fakeTransport({ instance: relabelledInstance(project, rows) });
    await assert.rejects(deploy(project, transport), error => {
      assert.match(error.message, new RegExp(`sys_documentation/${LABEL_ID}: expected exactly one record, `
        + `the instance returned ${count} \\(none by sys_id, ${count} for ${LABEL_KEY.replace(/\^/g, '\\^')}\\)`));
      return true;
    });
  }
});

test('a plan matches the platform\'s label row as the package\'s, so a redeploy is unchanged and nothing is unmanaged', async t => {
  const project = projectWithLabel(t);
  const instance = relabelledInstance(project, row => [{ ...row, sys_id: PLATFORM_LABEL_ID }]);
  instance.scope = { sys_documentation: [{ sys_id: PLATFORM_LABEL_ID }] };
  const report = await plan(project, fakeTransport({ instance }));

  assert.deepEqual(report.adds, []);
  assert.deepEqual(report.changes, []);
  assert.deepEqual(report.unmanaged, []);
  assert.deepEqual(report.problems, []);
});

test('a plan names a label row the key finds twice, or in another scope, as a problem', async t => {
  const project = projectWithLabel(t);
  const twice = await plan(project, fakeTransport({
    instance: relabelledInstance(project, row => [row, { ...row, sys_id: PLATFORM_LABEL_ID }]),
  }));
  assert.deepEqual(twice.problems, [`sys_documentation/${LABEL_ID}: the instance holds 2 rows for ${LABEL_KEY}; `
    + 'the deploy\'s readback requires exactly one']);
  assert.deepEqual(twice.changes, []);

  const elsewhere = await plan(project, fakeTransport({
    instance: relabelledInstance(project, row => [{ ...row, sys_id: PLATFORM_LABEL_ID, sys_scope: 'global' }]),
  }));
  assert.deepEqual(elsewhere.problems, [`sys_documentation/${LABEL_ID}: the row for ${LABEL_KEY} belongs to scope `
    + 'global on the instance, so the deploy\'s readback would fail on sys_scope.']);
});

test('the human summary names a label row the platform made and still claims the exact match', async t => {
  const project = projectWithLabel(t);
  const transport = fakeTransport({
    instance: relabelledInstance(project, row => [{ ...row, sys_id: PLATFORM_LABEL_ID }]),
  });
  const app = commandApp(transport);
  let reported = null;
  app.ok = (data, opts) => { reported = { data, opts }; };
  await runDeploy(['deploy', '--dir', project.root, '--yes', '--json'], app);

  const summary = reported.opts.summary;
  assert.match(summary, /rows the platform made under its own sys_id \(1\):/);
  assert.ok(summary.includes(`    sys_documentation/${LABEL_ID} is sys_documentation/${PLATFORM_LABEL_ID} (${LABEL_KEY})`), summary);
  assert.match(summary, /The instance holds exactly what was uploaded\./);
});

// ── a table row the platform made itself ────────────────────────────────

const TABLE_ID = 'e'.repeat(32);
const PLATFORM_TABLE_ID = '54b165e6c38d9f9068353eec05013185';

function projectWithTable(t) {
  return projectFor(t, {
    records: {
      'sys_db_object/x_1_demo_loan': {
        sys_id: TABLE_ID,
        table: 'sys_db_object',
        fields: { name: 'x_1_demo_loan', label: 'Key loan', access: 'public' },
      },
    },
  });
}

/** The install as the platform leaves a new table: its row under the platform's own sys_id. */
function retabledInstance(project, rows) {
  const instance = installedInstance(project);
  const packaged = instance.records[`sys_db_object/${TABLE_ID}`];
  delete instance.records[`sys_db_object/${TABLE_ID}`];
  instance.byQuery = { 'sys_db_object?name=x_1_demo_loan': rows(packaged) };
  return instance;
}

test('a new table\'s row the platform made under its own sys_id verifies by its name', async t => {
  const project = projectWithTable(t);
  const transport = fakeTransport({
    instance: retabledInstance(project, row => [{ ...row, sys_id: PLATFORM_TABLE_ID }]),
  });
  const report = await deploy(project, transport);

  assert.equal(report.records.verified, report.records.total);
  assert.deepEqual(report.matched_by_key,
    [`sys_db_object/${TABLE_ID} is sys_db_object/${PLATFORM_TABLE_ID} (name=x_1_demo_loan)`]);
});

test('a table row found by its name still fails on a field, a second row, or another scope', async t => {
  const project = projectWithTable(t);
  for (const [rows, expected] of [
    [row => [{ ...row, sys_id: PLATFORM_TABLE_ID, label: 'Loan' }], `sys_db_object/${TABLE_ID} label: uploaded "Key loan", instance has "Loan"`],
    [row => [{ ...row, sys_id: PLATFORM_TABLE_ID, sys_scope: 'global' }], `sys_db_object/${TABLE_ID} sys_scope`],
    [row => [row, { ...row, sys_id: PLATFORM_TABLE_ID }], `sys_db_object/${TABLE_ID}: expected exactly one record, the instance returned 2`],
  ]) {
    const transport = fakeTransport({ instance: retabledInstance(project, rows) });
    await assert.rejects(deploy(project, transport), error => {
      assert.ok(error.message.includes(expected), error.message);
      assert.match(error.message, /jsn never reports a mismatched install as deployed/);
      return true;
    });
  }
});

test('a plan for a package that adds a new table checks child dictionary/documentation and reports rows on the new table as adds (#1083)', async t => {
  const COL_ID = '5'.repeat(32);
  const DOC_ID = '6'.repeat(32);
  const ITEM_ID = '7'.repeat(32);
  const project = projectFor(t, {
    records: {
      'sys_db_object/x_1_demo_item': {
        sys_id: TABLE_ID,
        table: 'sys_db_object',
        fields: { name: 'x_1_demo_item', label: 'Demo item' },
        children: [
          {
            sys_id: COL_ID,
            table: 'sys_dictionary',
            fields: { name: 'x_1_demo_item', element: 'title', internal_type: 'string', column_label: 'Title' },
          },
          {
            sys_id: DOC_ID,
            table: 'sys_documentation',
            fields: { name: 'x_1_demo_item', element: 'title', label: 'Title', language: 'en' },
          },
        ],
      },
      'x_1_demo_item/first': {
        sys_id: ITEM_ID,
        table: 'x_1_demo_item',
        fields: { title: 'Hello' },
      },
    },
  });

  // Instance does NOT have x_1_demo_item yet — reading it throws 400 Invalid table.
  const transport = fakeTransport({
    instance: {
      records: {},
      errors: {
        x_1_demo_item: Object.assign(new Error('API error (status 400): Invalid table x_1_demo_item: no table has that name on this instance.'), { status: 400 }),
      },
    },
  });

  const report = await plan(project, transport);
  assert.deepEqual(report.problems, [], `expected no problems, got: ${JSON.stringify(report.problems)}`);
  assert.ok(report.adds.some(a => a.table === 'x_1_demo_item' && a.sys_id === ITEM_ID), 'row on new table is planned as an add');
  assert.ok(report.adds.some(a => a.table === 'sys_dictionary' && a.sys_id === COL_ID), 'child dictionary row is planned as an add');
  assert.ok(report.adds.some(a => a.table === 'sys_documentation' && a.sys_id === DOC_ID), 'child documentation row is planned as an add');
  const invalidTableReads = transport.calls.filter(c => c.table === 'x_1_demo_item');
  assert.equal(invalidTableReads.length, 0, 'plan never queries a table that the package itself creates');
});

test('an install tracker timeout names the tracker sys_id and the --resume command (#1084)', async t => {
  const project = projectFor(t);
  let clock = 0;
  const transport = fakeTransport({
    progress: [
      { status: '1', status_label: 'Running', percent_complete: 45 },
      { status: '1', status_label: 'Running', percent_complete: 50 },
    ],
    instance: installedInstance(project),
  });

  await assert.rejects(
    deployAppPackage({
      sdk: transport.sdk,
      project,
      options: {
        rerun: 'jsn app deploy --dir /tmp/demo --yes',
        tracker: {
          timeoutMs: 5000,
          pollMs: 1,
          wait: async () => { clock += 6000; },
          now: () => clock,
        },
      },
    }),
    error => {
      assert.match(error.message, new RegExp(TRACKER));
      assert.match(error.hint, new RegExp(`--resume\\s+${TRACKER}`));
      return true;
    },
  );
});

test('deploy --resume waits on an existing tracker and verifies without re-uploading (#1084)', async t => {
  const project = projectFor(t);
  const transport = fakeTransport({
    progress: [
      { status: '1', status_label: 'Running', percent_complete: 80 },
      { status: '2', status_label: 'Successful', percent_complete: 100 },
    ],
    instance: installedInstance(project),
  });

  const report = await deployAppPackage({
    sdk: transport.sdk,
    project,
    resume: TRACKER,
    options: { tracker: { pollMs: 1, wait: async () => {} } },
  });

  assert.equal(report.resumed, true);
  assert.equal(report.tracker.id, TRACKER);
  assert.equal(report.records.verified, report.records.total);
  const uploads = transport.calls.filter(c => String(c.path || '').includes('sn_appclient_upload_processor'));
  assert.equal(uploads.length, 0, 'resume must never upload the package again');
});

// ── the installed app version (snbench, Dec 2026) ───────────────────────
//
// An install at the version the instance already has is not an upgrade, and
// nothing said so. The deploy and its plan read the application row anyway, so
// they compare versions and warn; neither refuses.

test('a deploy at the installed version warns that it is not an upgrade and still installs', async t => {
  const project = projectFor(t);
  // The instance has 1.2.3 before and after: the project's own version.
  const transport = fakeTransport({ instance: installedInstance(project) });
  const app = commandApp(transport);
  app._deployOptions = { tracker: { wait: async () => {} } };
  let reported = null;
  app.ok = (data, opts) => { reported = { data, opts }; };
  await runDeploy(['deploy', '--dir', project.root, '--yes', '--json'], app);

  assert.equal(reported.data.uploaded, true, 'a warning does not stop the install');
  assert.deepEqual(reported.data.app_version, {
    status: 'not_higher', project: '1.2.3', installed: '1.2.3', installed_table: 'sys_app', set_in: ['app.js'],
  });
  assert.ok(reported.data.warnings.some(line => /1\.2\.3 is not higher than the installed 1\.2\.3/.test(line)),
    JSON.stringify(reported.data.warnings));
  assert.match(reported.opts.summary, /warning: the project's app version 1\.2\.3 is not higher than the installed 1\.2\.3 \(sys_app\)/);
  const uploadAt = transport.calls.findIndex(call => call.method === 'POST');
  const versionReadAt = transport.calls.findIndex(call => call.method === 'READ' && call.table === 'sys_app');
  assert.ok(versionReadAt >= 0 && versionReadAt < uploadAt, 'the installed version is read before the upload');
});

test('a deploy that raises the version reports an upgrade and no warning', async t => {
  const project = projectFor(t);
  const instance = installedInstance(project, { patchScope: { version: '1.2.0' } });
  // The install writes the project's version over the old one.
  const transport = fakeTransport({ instance, afterUpload: held => { held.sys_app.version = '1.2.3'; } });
  const app = commandApp(transport);
  app._deployOptions = { tracker: { wait: async () => {} } };
  let reported = null;
  app.ok = (data, opts) => { reported = { data, opts }; };
  await runDeploy(['deploy', '--dir', project.root, '--yes', '--json'], app);

  assert.equal(reported.data.app_version.status, 'upgrade');
  assert.equal(reported.data.app_version.installed, '1.2.0');
  assert.equal((reported.data.warnings ?? []).some(line => /not higher/.test(line)), false);
  assert.match(reported.opts.summary, /app version 1\.2\.3 is higher than the installed 1\.2\.0 \(sys_app\)/);
});

test('a plan names an installed version the project does not exceed', async t => {
  const project = projectFor(t);
  const transport = fakeTransport({ instance: installedInstance(project, { patchScope: { version: '1.10.0' } }) });
  const app = commandApp(transport);
  let reported = null;
  app.ok = (data, opts) => { reported = { data, opts }; };
  await runDeploy(['deploy', '--dir', project.root, '--plan', '--json'], app);

  assert.equal(reported.data.app_version.status, 'not_higher');
  assert.equal(reported.data.app_version.installed, '1.10.0');
  assert.match(reported.opts.summary, /warning: the project's app version 1\.2\.3 is not higher than the installed 1\.10\.0/);
  assert.equal(reported.data.problems.length, 0, 'a version warning is not a plan problem');
  assert.equal(transport.calls.some(call => call.method === 'POST'), false);
});
