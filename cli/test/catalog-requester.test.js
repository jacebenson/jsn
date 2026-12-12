import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { catalogCmd } from '../src/commands/catalog.js';
import { catalogOrderCommands } from '../src/commands/catalog-order.js';
import { captureCommands } from './support/command-test-helpers.js';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';

const ID = '04b7e94b4f7b4200086eeed18110c7fd';
const USER = 'c'.repeat(32);
const REQUEST = 'b'.repeat(32);

// Shaped from a live roleless requester read of Standard Laptop: the layout
// container is inactive, but its active children are real answers. Choice
// values are what gets submitted; labels are what the requester sees.
const LAPTOP = {
  sys_id: ID,
  name: 'Standard Laptop',
  short_description: 'Laptop for employees',
  category: 'Hardware',
  active: true,
  sys_class_name: 'sc_cat_item',
  variables: [
    {
      name: 'optional_label', label: 'Optional Software', type: 0, friendly_type: 'container_start',
      containerType: 'checkbox_container', active: false, mandatory: false, order: 0, read_only: false,
      value: null, displayvalue: '', help_text: '', max_length: 0, id: '1'.repeat(32),
      children: [
        {
          name: 'acrobat', label: 'Adobe Acrobat', type: 7, friendly_type: 'check_box', active: true,
          mandatory: false, order: 20, read_only: false, value: false, displayvalue: 'false',
          help_text: '', max_length: 0, attributes: 'edge_encryption_enabled=true', id: '2'.repeat(32),
        },
        {
          name: 'photoshop', label: 'Adobe Photoshop', type: 7, friendly_type: 'check_box', active: true,
          mandatory: false, order: 30, read_only: false, value: false, displayvalue: 'false',
          help_text: '', max_length: 0, attributes: 'edge_encryption_enabled=true', id: '3'.repeat(32),
        },
      ],
    },
    {
      name: 'is_this_a_replacement', label: 'Is this a replacement?', type: 3, friendly_type: 'multiple_choice',
      active: true, mandatory: true, order: 10, read_only: false, value: 'yes', displayvalue: 'Yes',
      help_text: 'Choose one answer', max_length: 0, id: '4'.repeat(32),
      choices: [{ index: 0, label: 'Yes', value: 'yes' }, { index: 1, label: 'No', value: 'no' }],
    },
    {
      name: 'storage', label: 'Choose the storage', type: 3, friendly_type: 'multiple_choice',
      active: true, mandatory: true, order: 50, read_only: false, value: '128', displayvalue: '128 GB',
      help_text: '', max_length: 0, id: '5'.repeat(32),
      choices: [{ index: 0, label: '128 GB', value: '128' }, { index: 1, label: '256 GB', value: '256' }],
    },
    {
      name: 'requested_for', label: 'Requested for', type: 31, friendly_type: 'requested_for', active: true,
      mandatory: true, order: 5, read_only: false, value: '', displayvalue: '', help_text: '', max_length: 0,
      id: '6'.repeat(32),
    },
    {
      name: 'owner', label: 'Assign to', type: 8, friendly_type: 'reference',
      active: true, mandatory: false, order: 60, read_only: false, value: '', displayvalue: '',
      help_text: 'Only active users', max_length: 0, id: '8'.repeat(32),
      reference: 'sys_user', reference_qualifier: 'active=true',
    },
    {
      name: 'Additional_software_requirements', label: 'Additional software requirements', type: 2,
      friendly_type: 'multi_line_text', active: true, mandatory: false, order: 100, read_only: false,
      value: '', displayvalue: '', help_text: 'Anything else?', max_length: 4000, id: '7'.repeat(32),
    },
  ],
};

function requesterFixture({ item = LAPTOP, searchItems = [{ sys_id: ID, name: 'Standard Laptop' }], searchError, itemError, tableRows = [], tableError } = {}) {
  const calls = [], output = [];
  const sdk = {
    baseURL: 'https://example.invalid',
    request: async (url, options = {}) => {
      calls.push({ url, method: options.method || 'GET' });
      if (url.includes('?')) {
        if (searchError) throw searchError;
        return { result: searchItems };
      }
      if (itemError) throw itemError;
      return { result: item };
    },
    list: async (table, params) => {
      calls.push({ url: `table:${table}`, method: 'GET', query: params.get('sysparm_query') });
      if (tableError) throw tableError;
      return tableRows;
    },
  };
  const app = {
    sdk,
    requireInstance() {},
    getEffectiveInstance: () => 'https://example.invalid',
    ok: (data, options) => output.push({ data, options }),
  };
  return { app, calls, output };
}

function showCommand() {
  const commands = captureCommands(catalogCmd(fn => fn));
  return commands.find(entry => entry.command === 'show <id>');
}

const show = async (fixture, id = 'Standard Laptop') => {
  await showCommand().handler({ id, app: fixture.app }, fixture.app);
  return fixture.output.at(-1);
};

test('show resolves a name through the requester Catalog API and keeps nested question metadata', async () => {
  const f = requesterFixture();
  const { data, options } = await show(f);
  const catalogCalls = f.calls.filter(c => c.url.startsWith('http'));
  const tableCalls = f.calls.filter(c => c.url.startsWith('table:'));
  assert.deepEqual(catalogCalls.map(c => c.method), ['GET', 'GET']);
  assert.ok(catalogCalls[0].url.includes('/api/sn_sc/servicecatalog/items?'));
  assert.ok(catalogCalls[1].url.endsWith(`/api/sn_sc/servicecatalog/items/${ID}`));
  assert.equal(tableCalls.length, 1);
  assert.match(tableCalls[0].query, new RegExp(`sys_id=${ID}`));
  assert.equal(f.calls.some(c => c.method !== 'GET'), false);
  assert.equal(data.name, 'Standard Laptop');
  assert.equal(data.sys_id, ID);
  assert.equal(data.variables_source, 'catalog_api');
  assert.equal(data.variables_reported, true);
  assert.deepEqual(data.variables.map(v => v.name).sort(), [
    'Additional_software_requirements', 'acrobat', 'is_this_a_replacement', 'owner', 'photoshop', 'requested_for', 'storage',
  ]);
  assert.equal(data.variables.some(v => v.name === 'optional_label'), false);
  const acrobat = data.variables.find(v => v.name === 'acrobat');
  assert.deepEqual(
    { default_value: acrobat.default_value, display_value: acrobat.display_value, order: acrobat.order, id: acrobat.id, group: acrobat.group },
    { default_value: false, display_value: 'false', order: 20, id: '2'.repeat(32), group: 'optional_label' },
  );
  const choice = data.variables.find(v => v.name === 'storage');
  assert.deepEqual(choice.choices, [{ value: '128', label: '128 GB', index: 0 }, { value: '256', label: '256 GB', index: 1 }]);
  assert.equal(choice.default_value, '128');
  assert.equal(choice.display_value, '128 GB');
  assert.equal(choice.mandatory, true);
  assert.equal(choice.read_only, false);
  const notes = data.variables.find(v => v.name === 'Additional_software_requirements');
  assert.equal(notes.help_text, 'Anything else?');
  assert.equal(notes.max_length, 4000);
  const owner = data.variables.find(v => v.name === 'owner');
  assert.deepEqual([owner.reference, owner.reference_qualifier, owner.help_text], ['sys_user', 'active=true', 'Only active users']);
  assert.equal(data.variable_tree[0].name, 'optional_label');
  assert.equal(data.variable_tree[0].active, false);
  assert.deepEqual(data.variable_tree[0].children.map(v => v.name), ['acrobat', 'photoshop']);
  assert.deepEqual(data.required_variables.sort(), ['is_this_a_replacement', 'storage']);
  assert.deepEqual(data.instance_supplied_variables, ['requested_for']);
  assert.match(options.summary, /catalog API/);
});

test('show by sys_id skips search, and describe/inputs are registered aliases', async () => {
  const f = requesterFixture();
  await show(f, ID);
  const catalogCalls = f.calls.filter(c => c.url.startsWith('http'));
  assert.deepEqual(catalogCalls.map(c => c.method), ['GET']);
  assert.equal(catalogCalls[0].url.includes('?'), false);
  assert.ok(catalogCalls[0].url.endsWith(`/items/${ID}`));
  const command = showCommand();
  assert.deepEqual(command.aliases, ['get', 'describe', 'inputs']);
});

test('category objects and absent active fields are exposed without inventing values', async () => {
  const item = { ...LAPTOP, category: { sys_id: 'f'.repeat(32), title: 'Hardware' } };
  delete item.active;
  const f = requesterFixture({ item });
  const { data } = await show(f, ID);
  assert.equal(data.category, 'Hardware');
  assert.equal(data.active, null);
});

test('a readable projected definition enriches flow fields without being required for the requester view', async () => {
  const f = requesterFixture({
    tableRows: [{
      sys_id: { value: ID },
      workflow: { value: 'wf1', display_value: 'Laptop workflow' },
      delivery_plan: { value: 'dp1', display_value: 'Laptop delivery' },
    }],
  });
  const { data } = await show(f, ID);
  assert.equal(data.definition_fields_read, true);
  assert.equal(data.workflow, 'Laptop workflow');
  assert.equal(data.execution_plan, 'Laptop delivery');
  assert.equal(data.variables_source, 'catalog_api');
});

test('a truncated exact-name search discloses truncation and asks for the sys_id, not false no-entitlement', async () => {
  const many = Array.from({ length: 100 }, (_, index) => ({ sys_id: String(index + 1).padStart(32, '0'), name: `Laptop ${index}` }));
  const f = requesterFixture({
    searchItems: many,
    tableError: Object.assign(new Error('Synthetic table denial'), { status: 403 }),
  });
  await assert.rejects(show(f, 'Standard Laptop'), error => /may be truncated/.test(error.message)
    && /supply the full catalog item sys_id/.test(error.message)
    && !/No requestable catalog item named/.test(error.message));
  const search = f.calls.find(call => call.url.includes('/api/sn_sc/servicecatalog/items?'));
  assert.equal(new URL(search.url).searchParams.get('sysparm_limit'), '100');
});

test('a denied requester Catalog API is surfaced, never bypassed through the Table API', async () => {
  const denied = Object.assign(new Error('Synthetic catalog denial'), { status: 403 });
  const f = requesterFixture({ itemError: denied, tableRows: [{ sys_id: { value: ID }, name: { value: 'Standard Laptop' } }] });
  await assert.rejects(show(f, ID), error => error.status === 403 && /requester catalog API denied/i.test(error.message)
    && /will not/i.test(error.hint || ''));
  assert.deepEqual(f.calls.map(c => c.method), ['GET']);
});

test('a missing variable list falls back to definitions when readable, and reports both failures honestly when not', async () => {
  const withoutVariables = { ...LAPTOP };
  delete withoutVariables.variables;
  const readable = requesterFixture({
    item: withoutVariables,
    tableRows: [{
      sys_id: { value: ID }, name: { value: 'asset_tag' }, question_text: { value: 'Asset tag' },
      type: { value: '6' }, order: { value: '100' }, mandatory: { value: 'false' },
    }],
  });
  const fallback = await show(readable, ID);
  assert.equal(fallback.data.variables_source, 'item_option_new');
  assert.equal(fallback.data.variables_reported, true);
  assert.match(fallback.data.variables_api_error, /without a variables list/i);
  assert.deepEqual(fallback.data.variables.map(v => v.name), ['asset_tag']);

  const hidden = requesterFixture({
    item: withoutVariables,
    tableError: Object.assign(new Error('Synthetic table denial'), { status: 403 }),
  });
  const partial = await show(hidden, ID);
  assert.equal(partial.data.name, 'Standard Laptop');
  assert.equal(partial.data.variables_reported, false);
  assert.equal(partial.data.variables_source, null);
  assert.deepEqual(partial.data.variables, []);
  assert.match(partial.data.variables_api_error, /without a variables list/i);
  assert.match(partial.data.variables_definition_error, /Synthetic table denial/);
  assert.match(partial.options.summary, /questions unavailable/i);
  assert.equal(hidden.calls.some(c => c.method !== 'GET'), false);
});

test('an empty requester variable list is reported as zero questions, not unknown', async () => {
  const f = requesterFixture({ item: { ...LAPTOP, variables: [] } });
  const { data } = await show(f, ID);
  assert.equal(data.variables_reported, true);
  assert.equal(data.variables_source, 'catalog_api');
  assert.deepEqual(data.variables, []);
  assert.deepEqual(data.required_variables, []);
});

test('a malformed requester payload is an explicit failure, not an empty successful definition', async () => {
  const noIdentity = requesterFixture({
    item: { name: 'Standard Laptop', variables: [] },
    tableError: Object.assign(new Error('Synthetic definition denial'), { status: 403 }),
  });
  await assert.rejects(show(noIdentity, ID), error => error.status === 403
    && /Could not inspect catalog item/.test(error.message)
    && /Catalog API returned no readable item/.test(error.message)
    && /Definition read also failed/.test(error.message));
  assert.equal(noIdentity.calls.some(c => c.method !== 'GET'), false);

  const malformedSearch = requesterFixture({ searchItems: [{ name: 'Standard Laptop' }] });
  await assert.rejects(show(malformedSearch, 'Standard Laptop'), error => /Could not inspect catalog item/.test(error.message)
    && /no valid item list/.test(error.message));
});

test('order preview reads the same requester questions, submits exactly once and never retries a denied follow-up read', async () => {
  const calls = [], output = [];
  const app = {
    config: {},
    sdk: {
      baseURL: 'https://example.invalid',
      request: async (url, options = {}) => {
        calls.push({ url, ...options });
        if (options.method === 'GET' && url.includes('/api/now/table/sc_req_item')) {
          throw Object.assign(new Error('Synthetic RITM denial'), { status: 403 });
        }
        if (options.method === 'GET') return { result: LAPTOP };
        return { result: { request_id: REQUEST, request_number: 'REQ001', sys_id: REQUEST, number: 'REQ001', table: 'sc_request' } };
      },
    },
    ok: (data, options) => output.push({ data, options }),
  };
  const order = catalogOrderCommands(fn => fn).find(c => c.command.startsWith('order '));
  const run = args => order.handler({ id: ID, quantity: 1, limit: 20, force: true, ...args }, app);

  await run({ variables: '{"is_this_a_replacement":"yes","storage":"256","acrobat":true,"notes":"x"}', dryRun: true, requestedFor: USER });
  assert.equal(calls.filter(c => c.method === 'POST').length, 0);
  assert.deepEqual(output.at(-1).data.required_variables, ['is_this_a_replacement', 'storage']);
  assert.equal(output.at(-1).data.submitted, false);

  await run({ variables: '{"is_this_a_replacement":"yes","storage":"256","acrobat":true}', requestedFor: USER });
  const posts = calls.filter(c => c.method === 'POST');
  assert.equal(posts.length, 1);
  assert.ok(posts[0].url.endsWith(`/items/${ID}/order_now`));
  assert.deepEqual(JSON.parse(posts[0].body), {
    sysparm_quantity: 1, sysparm_requested_for: USER,
    variables: { is_this_a_replacement: 'yes', storage: '256', acrobat: true },
  });
  assert.equal(output.at(-1).data.submitted, true);
  assert.equal(output.at(-1).data.request_id, REQUEST);
  assert.equal(output.at(-1).data.requested_items_readable, false);
  assert.deepEqual(output.at(-1).data.requested_items, []);
});

test('real CLI show runs as a read-only requester against catalog endpoints only', async () => {
  const id = ID;
  const calls = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    calls.push({ method: req.method, pathname: url.pathname, search: url.search });
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname.startsWith('/api/now/table/')) { res.statusCode = 403; return res.end(JSON.stringify({ error: { message: 'Synthetic table denial' } })); }
    if (url.pathname === '/api/sn_sc/servicecatalog/items') return res.end(JSON.stringify({ result: [{ sys_id: id, name: 'Standard Laptop' }] }));
    if (url.pathname === `/api/sn_sc/servicecatalog/items/${id}`) return res.end(JSON.stringify({ result: LAPTOP }));
    res.statusCode = 404; res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-requester-show-'));
  fs.mkdirSync(path.join(dir, 'servicenow'));
  fs.writeFileSync(path.join(dir, 'servicenow/config.json'), JSON.stringify({
    default_profile: 'requester',
    profiles: { requester: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic', read_only: true } },
  }));
  const env = loopbackFixtureEnv({
    HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, JSN_DATA_HOME: path.join(dir, 'data'),
    SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1',
    JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1',
  });
  const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
  try {
    const run = promisify(execFile);
    const { stdout } = await run(process.execPath, [...loopbackCredentialArgs, cli, 'catalogitems', 'describe', 'Standard Laptop', '--json'], { env, cwd: dir, timeout: 20000 });
    const envelope = JSON.parse(stdout);
    assert.equal(envelope.ok, true);
    assert.equal(envelope.data.variables_source, 'catalog_api');
    assert.deepEqual(envelope.data.required_variables.sort(), ['is_this_a_replacement', 'storage']);
    assert.ok(calls.some(c => c.pathname.startsWith('/api/now/table/')), 'optional definition enrichment was attempted');
    assert.equal(calls.filter(c => c.pathname.startsWith('/api/')).some(c => c.method !== 'GET'), false);
    assert.deepEqual(calls.filter(c => c.pathname.startsWith('/api/sn_sc/servicecatalog/')).map(c => c.method), ['GET', 'GET']);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
