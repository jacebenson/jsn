// CLI outcome coverage for batched deploy readback (issue #1344).
// The wrapped app deploy command runs against the real SDK over a mocked HTTP
// boundary; no instance or live credentials are used.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { verifyInstall } from '../src/app-deploy.js';
import { OutputWriter } from '../src/output.js';
import { SDKClient } from '../src/sdk.js';
import { writeAppProject } from './support/app-project-fixtures.js';

const APP_SYS_ID = 'a'.repeat(32);
const TRACKER_ID = 'c'.repeat(32);
const FLOW_ID = 'f'.repeat(32);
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

function buildProject(t, { flow = false } = {}) {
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
  if (flow) {
    const fields = { name: 'Synthetic Flow' };
    records['sys_hub_flow/flow-0'] = { sys_id: FLOW_ID, table: 'sys_hub_flow', fields };
    addRow('sys_hub_flow', { sys_id: FLOW_ID, sys_scope: APP_SYS_ID, ...fields });
    schemaTables.sys_hub_flow = { name: { type: 'string' } };
  }
  const root = writeAppProject(t, {
    appYaml: `export default ${JSON.stringify({ version: 1, backend: 'package', app: {
      name: 'Synthetic Batch App', scope: 'x_1_synth', sys_id: APP_SYS_ID, version: '1.0.0',
    } })};`,
    records,
    raw: { 'schema.json': JSON.stringify({ version: 1, source: 'sys_dictionary', tables: schemaTables }) },
  });
  return { root, rows, records };
}

function matchesQuery(row, query) {
  if (!query) return true;
  return query.split('^').filter(Boolean).every(term => {
    if (term.endsWith('ISEMPTY')) {
      const field = term.slice(0, -'ISEMPTY'.length);
      return row[field] === undefined || row[field] === null || String(row[field]) === '';
    }
    const eq = /^([A-Za-z0-9_.]+)=(.*)$/s.exec(term);
    if (!eq) throw new Error(`Fixture cannot parse query term: ${term}`);
    return String(row[eq[1]] ?? '') === eq[2];
  });
}

function projectRow(row, url) {
  const fields = url.searchParams.get('sysparm_fields');
  if (!fields) return row;
  const wanted = fields.split(',').filter(Boolean);
  return Object.fromEntries(wanted.filter(field => Object.hasOwn(row, field)).map(field => [field, row[field]]));
}

function orderedRecords(records) {
  return Object.entries(records)
    .map(([key, record]) => ({ key, slug: key.slice(key.indexOf('/') + 1), ...record }))
    .sort((a, b) => {
      const left = `${a.table}\0${a.slug}.json`;
      const right = `${b.table}\0${b.slug}.json`;
      return left < right ? -1 : left > right ? 1 : 0;
    });
}

function naturalKeyFor(record) {
  const fields = record.fields ?? {};
  if (record.table === 'sys_db_object') return `name=${fields.name}`;
  if (record.table === 'sys_dictionary') {
    return `name=${fields.name}^${fields.element ? `element=${fields.element}` : 'elementISEMPTY'}`;
  }
  if (record.table === 'sys_documentation') {
    const language = fields.language === undefined ? 'en' : fields.language;
    return `name=${fields.name}^${fields.element ? `element=${fields.element}` : 'elementISEMPTY'}^language=${language}`;
  }
  return null;
}

function verificationFields(record) {
  return ['sys_id', 'sys_scope', 'sys_update_name', ...Object.keys(record.fields ?? {})].join(',');
}

function expectedTableRead(record, mode) {
  const params = new URLSearchParams({
    sysparm_query: mode === 'sysid' ? `sys_id=${record.sys_id}` : naturalKeyFor(record),
    sysparm_fields: verificationFields(record),
    sysparm_limit: mode === 'sysid' ? '1' : '2',
    sysparm_display_value: 'false',
  });
  params.set('sysparm_exclude_reference_link', 'true');
  params.set('sysparm_no_count', 'true');
  const pathname = `/api/now/table/${record.table}`;
  return { table: record.table, pathname, url: `${pathname}?${params.toString()}` };
}

function expectedReadPlan(project) {
  const ordered = orderedRecords(project.records);
  const sysid = ordered.map((record, index) => ({
    id: `readback-id-${index}`,
    method: 'GET',
    url: expectedTableRead(record, 'sysid').url,
    record,
  }));
  const key = ordered.filter(record => naturalKeyFor(record)).map((record, index) => ({
    id: `readback-key-${index}`,
    method: 'GET',
    url: expectedTableRead(record, 'key').url,
    record,
  }));
  return { ordered, sysid, key, tables: new Set(ordered.map(record => record.table)) };
}

function chunks(items, size = 50) {
  const output = [];
  for (let offset = 0; offset < items.length; offset += size) output.push(items.slice(offset, offset + size));
  return output;
}

function normalizedBatchRequest({ id, url }) {
  return {
    id,
    method: 'GET',
    url,
    headers: [{ name: 'accept', value: 'application/json' }],
    exclude_response_headers: true,
  };
}

function createFixture(t, { rows }, options = {}) {
  const state = {
    calls: [], subrequests: [], batches: [], installed: false,
    batchMode: options.batchMode || 'ok',
    tamper: options.tamper || null,
  };
  const appRow = {
    sys_id: APP_SYS_ID, name: 'Synthetic Batch App', scope: 'x_1_synth', version: '1.0.0',
    active: 'true', js_level: 'es_latest', licensable: 'true', private: 'false', source: 'x_1_synth',
    trackable: 'true', vendor_prefix: '',
  };
  const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json', ...headers },
  });
  const encode = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64');
  const tableResult = (table, url) => {
    if (table === 'sys_app') return state.installed ? [projectRow(appRow, url)] : [];
    if (table === 'sys_scope' || table === 'sys_properties') return [];
    const query = url.searchParams.get('sysparm_query') || '';
    const limit = Number(url.searchParams.get('sysparm_limit') || '10000');
    const found = (rows.get(table) || []).filter(row => matchesQuery(row, query)).slice(0, limit);
    return found.map(row => {
      const changed = state.tamper && row.sys_id === state.tamper.sysId
        ? { ...row, [state.tamper.field]: state.tamper.value }
        : row;
      return projectRow(changed, url);
    });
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
    if (url.pathname === '/api/now/wfa_fluent/activate_flows' && method === 'POST') {
      return json({ result: { summary: { total: 1, succeeded: 1, failed: 0 }, results: [{ sys_id: FLOW_ID, status: 'success' }] } });
    }
    if (url.pathname === '/api/now/v1/batch' && method === 'POST') {
      const batch = await request.json();
      state.batches.push(batch);
      state.subrequests.push(...batch.rest_requests);
      if (state.batchMode === 'unsupported') return json({ error: { message: 'Batch endpoint unsupported' } }, 404);
      if (state.batchMode === 'forbidden') return json({ error: { message: 'ACL Restricted' } }, 403);
      let serviced = batch.rest_requests.map(item => {
        const subUrl = new URL(item.url, 'http://fixture.invalid');
        const table = subUrl.pathname.split('/').filter(Boolean)[3];
        return { id: item.id, status_code: 200, body: encode({ result: tableResult(table, subUrl) }) };
      });
      let unserviced = [];
      if (state.batchMode === 'unserviced') {
        serviced = [];
        unserviced = batch.rest_requests.map(item => item.id);
      } else if (state.batchMode === 'partialUnserviced') {
        serviced = serviced.slice(1);
        unserviced = [batch.rest_requests[0].id];
      } else if (state.batchMode === 'missingItem') {
        serviced = serviced.slice(1);
      } else if (state.batchMode === 'duplicateItem') {
        serviced.push({ ...serviced[0] });
      } else if (state.batchMode === 'item403') {
        serviced[0] = { ...serviced[0], status_code: 403, body: encode({ error: { message: 'ACL Restricted' } }) };
      } else if (state.batchMode === 'invalidBase64') {
        serviced[0] = { ...serviced[0], body: '@invalid' };
      } else if (state.batchMode === 'malformedResult') {
        serviced[0] = { ...serviced[0], body: encode({ result: {} }) };
      } else if (state.batchMode === 'nonJson') {
        serviced[0] = { ...serviced[0], body: Buffer.from('not json').toString('base64') };
      }
      return json({ batch_request_id: batch.batch_request_id, serviced_requests: serviced.reverse(), unserviced_requests: unserviced });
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

function recordTableCalls(state, plan) {
  return state.calls
    .filter(call => call.path.startsWith('/api/now/table/')
      && plan.tables.has(call.path.split('/').filter(Boolean)[3]))
    .map(call => ({ method: call.method, url: `${call.path}${call.url.search}` }));
}

function assertBatchBodies(state, expectedChunks, message = 'batch bodies') {
  assert.equal(state.batches.length, expectedChunks.length, `${message}: batch call count`);
  for (const [index, batch] of state.batches.entries()) {
    assert.match(batch.batch_request_id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.deepEqual(Object.keys(batch).sort(), ['batch_request_id', 'rest_requests'], message);
    assert.deepEqual(batch.rest_requests, expectedChunks[index].map(normalizedBatchRequest), message);
  }
  assert.equal(new Set(state.batches.map(batch => batch.batch_request_id)).size, state.batches.length, message);
}

test('app deploy batches exact readback, detects mismatches, and fails closed on unserviced batches', async t => {
  const deploy = await loadDeploy(t);
  const project = buildProject(t);
  const plan = expectedReadPlan(project);
  const expectedChunks = [...chunks(plan.sysid), ...chunks(plan.key)];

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
  assert.deepEqual(okFixture.subrequests.map(item => `${item.method} ${item.url}`),
    [...plan.sysid, ...plan.key].map(item => `${item.method} ${item.url}`), 'exact query, fields, params, and chunk IDs in order');
  assertBatchBodies(okFixture, expectedChunks);
  assert.ok(okFixture.subrequests.every(item => item.method === 'GET'), 'readback batch contains no writes');
  assert.ok(okFixture.subrequests.every(item => new URL(item.url, 'http://fixture.invalid').pathname.startsWith('/api/now/table/')),
    'readback batch targets table reads only');
  assert.equal(okFixture.calls.filter(call => call.path === '/api/now/v1/batch').length, 3, 'two sys_id chunks plus one natural-key chunk');
  assert.deepEqual(recordTableCalls(okFixture, plan), [], 'record rows are not read one request at a time');

  // A changed field in one batched row still fails the deploy and names the field.
  const badFixture = createFixture(t, project, { tamper: { sysId: hex(0x1001), field: 'script', value: '// changed during install' } });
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
  assert.deepEqual(recordTableCalls(unservicedFixture, plan), [], 'an unserviced batch is not replayed as individual reads');
  assert.equal(unservicedFixture.batches.length, 1, 'no follow-up batch replay after unserviced');
  assert.equal(unservicedFixture.calls.filter(call => call.path === '/api/now/wfa_fluent/activate_flows').length, 0,
    'a failed readback does not continue to publication');
});

test('unsupported top-level batch endpoint falls back to the same exact individual reads', async t => {
  const deploy = await loadDeploy(t);
  const project = buildProject(t);
  const plan = expectedReadPlan(project);
  const fixture = createFixture(t, project, { batchMode: 'unsupported' });
  const outcome = await runDeploy(t, deploy, project, fixture);
  assert.equal(outcome.exitCode, 0, outcome.stdout + outcome.stderr);
  assert.equal(outcome.envelope.ok, true);
  assert.equal(outcome.envelope.data.records.verified, 60);
  assert.equal(outcome.envelope.data.records.total, 60);
  assert.equal(outcome.envelope.data.matched_by_key.length, 10);
  assert.deepEqual(outcome.envelope.data.deletes, { verified: 0, total: 0, already_absent: [], unverified: [] });
  assertBatchBodies(fixture, [chunks(plan.sysid)[0]], 'the first chunk tries Batch once before falling back');

  const expectedIndividual = [];
  for (const record of plan.ordered) {
    expectedIndividual.push({ method: 'GET', url: expectedTableRead(record, 'sysid').url });
    if (naturalKeyFor(record)) expectedIndividual.push({ method: 'GET', url: expectedTableRead(record, 'key').url });
  }
  assert.deepEqual(recordTableCalls(fixture, plan), expectedIndividual,
    'fallback sends the same exact sys_id and natural-key reads as the original individual path');
});

test('top-level and per-item 403 fail closed with no individual replay and no publication', async t => {
  const deploy = await loadDeploy(t);
  const project = buildProject(t, { flow: true });
  const plan = expectedReadPlan(project);
  for (const [mode, code] of [['forbidden', 'forbidden'], ['item403', 'forbidden']]) {
    const fixture = createFixture(t, project, { batchMode: mode });
    const outcome = await runDeploy(t, deploy, project, fixture);
    assert.equal(outcome.exitCode, 1, `${mode}: ${outcome.stdout}${outcome.stderr}`);
    assert.equal(outcome.envelope.ok, false, mode);
    assert.equal(outcome.envelope.code, code, mode);
    assert.equal(outcome.envelope.status, 403, mode);
    assert.match(outcome.envelope.error, /403|forbidden|ACL/i, mode);
    assert.equal(fixture.batches.length, 1, `${mode}: no follow-up batch replay`);
    assert.deepEqual(recordTableCalls(fixture, plan), [], `${mode}: no individual record replay`);
    assert.equal(fixture.calls.filter(call => call.path === '/api/now/wfa_fluent/activate_flows').length, 0,
      `${mode}: failed readback does not publish packaged flows`);
  }
});

test('partial, missing, malformed, and non-JSON batch results fail closed without replay or natural-key fallback', async t => {
  const deploy = await loadDeploy(t);
  const project = buildProject(t, { flow: true });
  const plan = expectedReadPlan(project);
  assert.ok(naturalKeyFor(plan.ordered[0]), 'the first fixture record has a natural key to prove malformed reads do not fall back');
  const cases = [
    ['partialUnserviced', 'batch_unserviced', /unserviced|not retried/i],
    ['missingItem', 'batch_missing_response', /not retried/i],
    ['duplicateItem', 'malformed_response', /duplicate|Invalid Batch API response/i],
    ['invalidBase64', 'malformed_response', /base64|Invalid Batch API response/i],
    ['malformedResult', 'malformed_response', /result array/i],
    ['nonJson', 'api_error', /not valid JSON/i],
  ];
  for (const [mode, code, pattern] of cases) {
    const fixture = createFixture(t, project, { batchMode: mode });
    const outcome = await runDeploy(t, deploy, project, fixture);
    assert.equal(outcome.exitCode, 1, `${mode}: ${outcome.stdout}${outcome.stderr}`);
    assert.equal(outcome.envelope.ok, false, mode);
    assert.equal(outcome.envelope.code, code, `${mode}: ${outcome.envelope.error}`);
    assert.match(outcome.envelope.error, pattern, mode);
    assert.equal(fixture.batches.length, 1, `${mode}: no follow-up batch replay`);
    assert.deepEqual(recordTableCalls(fixture, plan), [], `${mode}: no individual record replay`);
    assert.ok(fixture.subrequests.every(item => {
      const query = new URL(item.url, 'http://fixture.invalid').searchParams.get('sysparm_query') || '';
      return query.startsWith('sys_id=');
    }), `${mode}: no natural-key fallback request`);
    assert.equal(fixture.calls.filter(call => call.path === '/api/now/wfa_fluent/activate_flows').length, 0,
      `${mode}: failed readback does not publish packaged flows`);
  }
});

test('natural-key readback reports ambiguous rows and an exact field mismatch', async t => {
  const deploy = await loadDeploy(t);
  const project = buildProject(t);
  const dict = project.records['sys_dictionary/column-0'];
  const actual = project.rows.get('sys_dictionary').find(row => row.element === dict.fields.element);
  assert.ok(actual);

  // Two installed rows for one natural key are a mismatch naming the exact key.
  const duplicateProject = buildProject(t);
  const duplicateActual = duplicateProject.rows.get('sys_dictionary').find(row => row.element === 'u_col_0');
  duplicateProject.rows.get('sys_dictionary').push({
    ...duplicateActual, sys_id: hex(0xdead), sys_update_name: `sys_dictionary_${hex(0xdead)}`,
  });
  const ambiguousFixture = createFixture(t, duplicateProject);
  const ambiguous = await runDeploy(t, deploy, duplicateProject, ambiguousFixture);
  assert.equal(ambiguous.exitCode, 1, ambiguous.stdout + ambiguous.stderr);
  assert.equal(ambiguous.envelope.ok, false);
  assert.equal(ambiguous.envelope.code, 'api_error');
  assert.ok(ambiguous.envelope.error.includes(
    `expected exactly one record, the instance returned 2 (none by sys_id, 2 for ${naturalKeyFor(dict)})`),
  ambiguous.envelope.error);
  assert.equal(ambiguousFixture.calls.filter(call => call.path === '/api/now/wfa_fluent/activate_flows').length, 0);

  // A field changed on a row found only by its natural key is named exactly.
  const tamperedFixture = createFixture(t, project, {
    tamper: { sysId: actual.sys_id, field: 'column_label', value: 'Changed during install' },
  });
  const tampered = await runDeploy(t, deploy, project, tamperedFixture);
  assert.equal(tampered.exitCode, 1, tampered.stdout + tampered.stderr);
  assert.equal(tampered.envelope.ok, false);
  assert.equal(tampered.envelope.code, 'api_error');
  assert.match(tampered.envelope.error, /59 of 60 records verified/);
  assert.ok(tampered.envelope.error.includes(
    `sys_dictionary/${dict.sys_id} column_label: uploaded "Column 0", instance has "Changed during install"`),
  tampered.envelope.error);
});

test('verifyInstall requires each batch item to be explicit serviced true, ok true, and 2xx', async () => {
  const project = {
    app: { name: 'Synthetic Batch App', scope: 'x_1_synth', sys_id: APP_SYS_ID, version: '1.0.0' },
    records: [
      { sys_id: hex(1), table: 'sys_script', fields: { name: 'One' } },
      { sys_id: hex(2), table: 'sys_script', fields: { name: 'Two' } },
    ],
    tombstones: [],
  };
  const good = {
    id: 'readback-id-1', serviced: true, ok: true, status: 200,
    data: { result: [{ sys_id: hex(2), sys_scope: APP_SYS_ID, name: 'Two' }] },
  };
  const sdkFor = item => ({
    list: async () => [],
    batch: async requests => ({
      results: requests.map((request, index) => (index === 0 ? { ...item, id: request.id } : { ...good, id: request.id })),
    }),
  });
  const rows = [{ sys_id: hex(1), sys_scope: APP_SYS_ID, name: 'One' }];
  const cases = [
    ['serviced undefined', { id: 'readback-id-0', ok: true, status: 200, data: { result: rows } }],
    ['ok undefined', { id: 'readback-id-0', serviced: true, status: 200, data: { result: rows } }],
    ['status missing', { id: 'readback-id-0', serviced: true, ok: true, data: { result: rows } }],
    ['status not 2xx', { id: 'readback-id-0', serviced: true, ok: true, status: 500, data: { result: rows } }],
    ['result not array', { id: 'readback-id-0', serviced: true, ok: true, status: 200, data: { result: {} } }],
    ['empty envelope', { id: 'readback-id-0', serviced: true, ok: true, status: 200, data: {} }],
    ['null result', { id: 'readback-id-0', serviced: true, ok: true, status: 200, data: { result: null } }],
    ['string result', { id: 'readback-id-0', serviced: true, ok: true, status: 200, data: { result: 'text' } }],
  ];
  for (const [label, item] of cases) {
    await assert.rejects(
      verifyInstall({ sdk: sdkFor(item), project }),
      error => error.code === 'malformed_response',
      label,
    );
  }
});
