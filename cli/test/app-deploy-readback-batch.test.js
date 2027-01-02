// CLI outcome coverage for batched deploy readback (issue #1344).
// The wrapped app deploy command runs against the real SDK over a mocked HTTP
// boundary; no instance or live credentials are used.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { OutputWriter } from '../src/output.js';
import { SDKClient } from '../src/sdk.js';
import { writeAppProject } from './support/app-project-fixtures.js';

const APP_SYS_ID = 'a'.repeat(32);
const TRACKER_ID = 'c'.repeat(32);
const TABLE = 'x_1_synth_table';
const hex = value => value.toString(16).padStart(32, '0');

async function loadDeploy(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-readback-batch-'));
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
    const { buildCLI } = await import('../src/cli.js');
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

function buildProject(t) {
  const records = {};
  const rows = new Map();
  const addRow = (table, row) => {
    if (!rows.has(table)) rows.set(table, []);
    rows.get(table).push(row);
  };
  let serial = 0x1000;
  const schemaTables = {
    sys_script: { name: { type: 'string' }, active: { type: 'string' }, order: { type: 'integer' }, condition: { type: 'string' }, script: { type: 'string' } },
    sys_script_include: { name: { type: 'string' }, api_name: { type: 'string' }, script: { type: 'string' } },
    sys_dictionary: { name: { type: 'string' }, element: { type: 'string' }, internal_type: { type: 'string' }, column_label: { type: 'string' }, max_length: { type: 'integer' } },
    sys_documentation: { name: { type: 'string' }, element: { type: 'string' }, language: { type: 'string' }, short_description: { type: 'string' } },
  };
  for (let i = 0; i < 45; i += 1) {
    const sysId = hex(++serial);
    const fields = { name: `Script ${i}`, active: 'true', order: String(i), condition: 'active=true', script: `// script ${i}` };
    records[`sys_script/script-${i}`] = { sys_id: sysId, table: 'sys_script', fields };
    addRow('sys_script', { sys_id: sysId, sys_scope: APP_SYS_ID, ...fields });
  }
  for (let i = 0; i < 5; i += 1) {
    const sysId = hex(++serial);
    const fields = { name: `Include ${i}`, api_name: `x_1_synth.Include${i}`, script: `// include ${i}` };
    records[`sys_script_include/include-${i}`] = { sys_id: sysId, table: 'sys_script_include', fields };
    addRow('sys_script_include', { sys_id: sysId, sys_scope: APP_SYS_ID, ...fields });
  }
  for (let i = 0; i < 5; i += 1) {
    const authoredId = hex(++serial);
    const actualId = hex(++serial + 0x10000);
    const fields = { name: TABLE, element: `u_col_${i}`, internal_type: 'string', column_label: `Column ${i}`, max_length: '255' };
    records[`sys_dictionary/column-${i}`] = { sys_id: authoredId, table: 'sys_dictionary', fields };
    addRow('sys_dictionary', { sys_id: actualId, sys_scope: APP_SYS_ID, ...fields });
  }
  for (let i = 0; i < 5; i += 1) {
    const authoredId = hex(++serial);
    const actualId = hex(++serial + 0x20000);
    const fields = { name: TABLE, element: `u_col_${i}`, language: 'en', short_description: `Column ${i} label` };
    records[`sys_documentation/label-${i}`] = { sys_id: authoredId, table: 'sys_documentation', fields };
    addRow('sys_documentation', { sys_id: actualId, sys_scope: APP_SYS_ID, ...fields });
  }
  const root = writeAppProject(t, {
    appYaml: `export default ${JSON.stringify({ version: 1, backend: 'package', app: {
      name: 'Synthetic Batch App', scope: 'x_1_synth', sys_id: APP_SYS_ID, version: '1.0.0',
    } })};`,
    records,
    raw: { 'schema.json': JSON.stringify({ version: 1, source: 'sys_dictionary', tables: schemaTables }) },
  });
  return { root, rows };
}

function matchesQuery(row, query) {
  if (!query) return true;
  return query.split('^').filter(Boolean).every(term => {
    if (term.endsWith('ISEMPTY')) {
      const field = term.slice(0, -'ISEMPTY'.length);
      return row[field] === undefined || row[field] === null || String(row[field]) === '';
    }
    const eq = /^([A-Za-z0-9_.]+)=(.*)$/s.exec(term);
    return !eq || String(row[eq[1]] ?? '') === eq[2];
  });
}

function projectRow(row, url) {
  const fields = url.searchParams.get('sysparm_fields');
  if (!fields) return row;
  const wanted = fields.split(',').filter(Boolean);
  return Object.fromEntries(wanted.filter(field => Object.hasOwn(row, field)).map(field => [field, row[field]]));
}

function createFixture(t, { rows }, options = {}) {
  const state = { calls: [], subrequests: [], installed: false, batchMode: options.batchMode || 'ok', tamper: options.tamper || '' };
  const appRow = {
    sys_id: APP_SYS_ID, name: 'Synthetic Batch App', scope: 'x_1_synth', version: '1.0.0',
    active: 'true', js_level: 'es_latest', licensable: 'true', private: 'false', source: 'x_1_synth',
    trackable: 'true', vendor_prefix: '',
  };
  const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json', ...headers },
  });
  const tableResult = (table, url) => {
    if (table === 'sys_app') return state.installed ? [projectRow(appRow, url)] : [];
    if (table === 'sys_scope' || table === 'sys_properties') return [];
    const query = url.searchParams.get('sysparm_query') || '';
    const limit = Number(url.searchParams.get('sysparm_limit') || '10000');
    const found = (rows.get(table) || []).filter(row => matchesQuery(row, query)).slice(0, limit);
    return found.map(row => projectRow(state.tamper && row.sys_id === state.tamper ? { ...row, script: '// changed during install' } : row, url));
  };
  t.mock.method(globalThis, 'fetch', async input => {
    const request = input instanceof Request ? input : new Request(input);
    const url = new URL(request.url);
    const method = request.method;
    state.calls.push({ method, path: url.pathname, url });
    const html = text => new Response(text, { status: 200, headers: { 'Content-Type': 'text/html' } });
    if (url.pathname === '/angular.do' && url.searchParams.get('sysparm_type') === 'view_form.login') {
      return json({ session_token: 'fixture-session-token', setup_multifactor_authn: false, message: 'Login successful', status: 'success' },
        200, { 'Set-Cookie': 'JSESSIONID=fixture-session; Path=/' });
    }
    if (url.pathname === '/upload.do') return html('<form action="/sys_upload.do"><input name="sysparm_ck" value="fixture-csrf"><input name="attachFile"></form>');
    if (url.pathname === '/sn_appclient_upload_processor.do' && method === 'POST') {
      state.installed = true;
      return json({ executionTracker: TRACKER_ID });
    }
    if (url.pathname.startsWith('/api/sn_cicd/progress/')) {
      return json({ result: { status: '2', status_label: 'Successful', percent_complete: 100, status_message: 'Application installed successfully' } });
    }
    if (url.pathname === '/api/now/appcreator/app/vendorprefix') return json({ result: '' });
    if (url.pathname === '/api/now/v1/batch' && method === 'POST') {
      const batch = await request.json();
      state.subrequests.push(...batch.rest_requests);
      if (state.batchMode === 'unserviced') {
        return json({ batch_request_id: batch.batch_request_id, serviced_requests: [], unserviced_requests: batch.rest_requests.map(item => item.id) });
      }
      const serviced = batch.rest_requests.map(item => {
        const subUrl = new URL(item.url, 'http://fixture.invalid');
        const table = subUrl.pathname.split('/').filter(Boolean)[3];
        return { id: item.id, status_code: 200, body: Buffer.from(JSON.stringify({ result: tableResult(table, subUrl) })).toString('base64') };
      });
      return json({ batch_request_id: batch.batch_request_id, serviced_requests: serviced.reverse(), unserviced_requests: [] });
    }
    if (url.pathname.startsWith('/api/now/table/')) {
      const table = url.pathname.split('/').filter(Boolean)[3];
      return json({ result: tableResult(table, url) });
    }
    return json({ error: { message: `Unexpected fixture route ${url.pathname}` } }, 404);
  });
  return state;
}

async function runDeploy(t, deploy, project, state) {
  const sdk = new SDKClient('https://fixture.invalid', {
    getCredentials: async () => ({ auth_method: 'basic', username: 'fixture', password: 'fixture-secret' }),
  });
  let stdout = '';
  let stderr = '';
  const writer = { write(text) { stdout += text; return true; }, isTTY: false };
  const errorWriter = { write(text) { stderr += text; return true; }, isTTY: false };
  const output = new OutputWriter({ format: 'json', writer, errorWriter });
  const app = {
    sdk, output, _deployOptions: { tracker: { wait: async () => {} } },
    requireInstance() {}, getEffectiveInstance: () => 'https://fixture.invalid',
    async guardMutationContext() { this.mutationContext = null; },
    ok(data, opts = {}) { output.ok(data, opts); }, err(error) { output.err(error); },
  };
  const beforeExit = process.exitCode;
  process.exitCode = 0;
  let exitCode;
  try {
    await deploy({
      _: ['app', 'deploy'], _positionals: ['app', 'deploy'], app, dir: project.root,
      yes: true, json: true, format: 'json', schema: path.join(project.root, 'schema.json'),
    });
  } finally {
    exitCode = process.exitCode ?? 0;
    process.exitCode = beforeExit;
  }
  void state;
  return { exitCode, stdout, stderr, envelope: JSON.parse(stdout) };
}

test('app deploy batches exact readback, detects mismatches, and fails closed on unserviced batches', async t => {
  const deploy = await loadDeploy(t);
  const project = buildProject(t);

  // One successful deploy verifies every record with batched read-only GETs.
  const okFixture = createFixture(t, project);
  const ok = await runDeploy(t, deploy, project, okFixture);
  assert.equal(ok.exitCode, 0, ok.stdout + ok.stderr);
  assert.equal(ok.envelope.ok, true);
  assert.equal(ok.envelope.data.records.verified, 60);
  assert.equal(ok.envelope.data.records.total, 60);
  assert.equal(ok.envelope.data.matched_by_key.length, 10);
  assert.deepEqual(ok.envelope.data.deletes, { verified: 0, total: 0, already_absent: [], unverified: [] });
  assert.equal(okFixture.subrequests.length, 70, 'every sys_id read and natural-key fallback is still its own exact subrequest');
  assert.ok(okFixture.subrequests.every(item => item.method === 'GET'), 'readback batch contains no writes');
  assert.ok(okFixture.subrequests.every(item => new URL(item.url, 'http://fixture.invalid').pathname.startsWith('/api/now/table/')),
    'readback batch targets table reads only');
  const batchCalls = okFixture.calls.filter(call => call.path === '/api/now/v1/batch');
  assert.equal(batchCalls.length, 3, 'two sys_id chunks plus one natural-key chunk');
  const individualReads = okFixture.calls.filter(call => call.path.startsWith('/api/now/table/')
    && !['sys_app', 'sys_scope', 'sys_properties', 'sys_store_app'].includes(call.path.split('/').pop()));
  assert.equal(individualReads.length, 0, 'record rows are not read one request at a time');

  // A changed field in one batched row still fails the deploy and names the field.
  const badFixture = createFixture(t, project, { tamper: hex(0x1001) });
  const bad = await runDeploy(t, deploy, project, badFixture);
  assert.equal(bad.exitCode, 1, bad.stdout + bad.stderr);
  assert.equal(bad.envelope.ok, false);
  assert.match(bad.envelope.error, /59 of 60 records verified/);
  assert.match(bad.envelope.error, /sys_script\/[a-f0-9]{32} script: uploaded/);

  // An unserviced item fails closed: no individual replay and no flow publication.
  const unservicedFixture = createFixture(t, project, { batchMode: 'unserviced' });
  const unserviced = await runDeploy(t, deploy, project, unservicedFixture);
  assert.equal(unserviced.exitCode, 1, unserviced.stdout + unserviced.stderr);
  assert.equal(unserviced.envelope.ok, false);
  assert.match(unserviced.envelope.error, /unserviced|not retried/i);
  assert.equal(unservicedFixture.calls.filter(call => call.path === '/api/now/table/sys_script').length, 0,
    'an unserviced batch is not replayed as individual reads');
  assert.equal(unservicedFixture.calls.filter(call => call.path === '/api/now/wfa_fluent/activate_flows').length, 0,
    'a failed readback does not continue to publication');
});
