// `jsn cataloguipolicies actions` — variable resolution, the confirmation gate,
// and the active-with-no-actions warning.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cataloguipoliciesCmd } from '../src/commands/_simple.js';
import { actionFlag, catalogVariableValue, resolveCatalogVariable, warnActivePolicyWithoutActions } from '../src/catalog-ui-policy.js';

const id = c => c.repeat(32);
const FORM = '<form action="/sys_upload.do" method="post"><input name="sysparm_ck" value="tok123"><input type="file" name="attachFile"></form>';
const POLICY = id('1'), ITEM = id('2'), NAME_VAR = id('3'), VENDOR_VAR = id('4'), OTHER_ITEM = id('9');

function db(overrides = {}) {
  return {
    catalog_ui_policy: [{ sys_id: POLICY, short_description: 'Hide Software Vendor', catalog_item: ITEM, active: 'true' }],
    item_option_new: [
      { sys_id: NAME_VAR, name: 'software_name', question_text: 'Software Name', cat_item: ITEM, variable_set: '' },
      { sys_id: VENDOR_VAR, name: 'software_vendor', question_text: 'Software Vendor', cat_item: ITEM, variable_set: '' },
      { sys_id: id('5'), name: 'software_name', question_text: 'Software Name', cat_item: OTHER_ITEM, variable_set: '' },
    ],
    catalog_ui_policy_action: [],
    sys_db_object: [{ sys_id: id('6'), name: 'catalog_ui_policy_action', super_class: '' }],
    sys_dictionary: [],
    ...overrides,
  };
}

function sdkFor(tables = db()) {
  const store = Object.fromEntries(Object.entries(tables).map(([t, rows]) => [t, rows.map(r => ({ ...r }))]));
  const calls = { list: [], posts: [], update: 0, create: 0 };
  const match = (row, query) => {
    if (!query) return true;
    return query.split('^').every(term => {
      const [field, op, value] = term.match(/^([a-z_]+)(=|STARTSWITH|LIKE)?(.*)$/).slice(1);
      const actual = String(row[field] ?? '');
      if (op === 'STARTSWITH') return actual.startsWith(value);
      if (op === 'LIKE') return actual.includes(value);
      return actual === value;
    });
  };
  const sdk = {
    baseURL: 'https://example.service-now.com',
    _warmSession: async () => 'JSESSIONID=1',
    create: async () => { calls.create++; return {}; },
    update: async () => { calls.update++; return {}; },
    async list(table, params) {
      const query = params.get('sysparm_query') || '';
      calls.list.push({ table, query });
      return (store[table] || []).filter(row => match(row, query)).slice(0, Number(params.get('sysparm_limit') || 20));
    },
    async listStrict(table, params) {
      const ids = (params.get('sysparm_query') || '').replace(/^sys_idIN/, '').split(',');
      return ids.map(i => (store[table] || []).find(r => r.sys_id === i)).filter(Boolean);
    },
    async rawRequest(url, opts = {}) {
      if (opts.method === 'GET') return FORM;
      calls.posts.push({ url, opts });
      const xml = await opts.body.get('attachFile').text();
      for (const [, table, , body] of xml.matchAll(/<(\w+) action="(\w+)">([\s\S]*?)<\/\1>/g)) {
        store[table] ||= [];
        store[table].push(Object.fromEntries([...body.matchAll(/<(\w+)>([\s\S]*?)<\/\1>/g)].map(([, n, v]) => [n, v])));
      }
      return '';
    },
  };
  return { sdk, calls, store };
}

function handlers(tables) {
  const command = cataloguipoliciesCmd(fn => fn);
  const found = new Map();
  const walk = (y) => {
    const self = {
      command(def) { found.set(def.command, def); if (typeof def.builder === 'function') def.builder(walker); return self; },
      option() { return self; }, positional() { return self; }, epilogue() { return self; },
      strict() { return self; }, example() { return self; }, group() { return self; },
    };
    const walker = new Proxy(self, { get: (target, key) => (key in target ? target[key] : () => walker) });
    y && typeof y === 'function' && y(walker);
    return walker;
  };
  walk(command.builder);
  const { sdk, calls, store } = sdkFor(tables);
  let output;
  const app = {
    requireInstance() {},
    sdk,
    getEffectiveInstance: () => 'https://example.service-now.com',
    config: { activeProfile: 'test' },
    ok(value, meta) { output = { value, meta }; },
  };
  const run = async (name, argv) => {
    const def = found.get(name);
    assert.ok(def, `command "${name}" is registered (have: ${[...found.keys()].join(', ')})`);
    await def.handler({ ...argv }, app);
    return output;
  };
  return { run, calls, store, found };
}

// ─── flags and variable forms ───

test('action flags accept true, false and the leave-alone spellings', () => {
  assert.equal(actionFlag('visible', 'true'), 'true');
  assert.equal(actionFlag('visible', 'FALSE'), 'false');
  for (const value of ['leave alone', 'leave-alone', 'leave_alone', 'ignore', 'Leave Alone']) assert.equal(actionFlag('mandatory', value), 'ignore');
  assert.equal(actionFlag('visible', undefined), undefined);
  assert.throws(() => actionFlag('visible', 'maybe'), /must be true, false, or "leave alone"/);
});

test('a variable sys_id becomes the IO: form and is validated', () => {
  assert.equal(catalogVariableValue(NAME_VAR.toUpperCase()), `IO:${NAME_VAR}`);
  assert.throws(() => catalogVariableValue('abc'), /32 hex characters/);
});

// ─── resolution ───

test('a variable name resolves to this item\'s IO: sys_id', async () => {
  const { sdk } = sdkFor();
  const resolved = await resolveCatalogVariable(sdk, { catalogItem: ITEM, variable: 'software_name' });
  assert.deepEqual({ catalogVariable: resolved.catalogVariable, variableName: resolved.variableName },
    { catalogVariable: `IO:${NAME_VAR}`, variableName: 'software_name' });
  assert.equal(resolved.ownerMismatch, false);
});

test('IO:<sys_id> and a bare sys_id are accepted without a lookup by name', async () => {
  const { sdk, calls } = sdkFor();
  const a = await resolveCatalogVariable(sdk, { catalogItem: ITEM, variable: `IO:${VENDOR_VAR}` });
  const b = await resolveCatalogVariable(sdk, { catalogItem: ITEM, variable: VENDOR_VAR });
  assert.equal(a.catalogVariable, `IO:${VENDOR_VAR}`);
  assert.equal(b.catalogVariable, `IO:${VENDOR_VAR}`);
  assert.equal(calls.list.filter(c => c.query.includes('^name=')).length, 0, 'no name lookup for an id');
});

test('an unknown name lists what the item does have', async () => {
  const { sdk } = sdkFor();
  await assert.rejects(resolveCatalogVariable(sdk, { catalogItem: ITEM, variable: 'software_vendro' }),
    /No variable named "software_vendro".*[\s\S]*Variables on this item: software_name, software_vendor|software_vendor/);
});

test('a variable that belongs to another item is refused, not written', async () => {
  const { sdk } = sdkFor();
  const resolved = await resolveCatalogVariable(sdk, { catalogItem: ITEM, variable: id('5') });
  assert.equal(resolved.ownerMismatch, true);
});

// ─── commands ───

test('actions create refuses without --yes and uploads nothing', async () => {
  const { run, calls } = handlers();
  await assert.rejects(run('create <policy>', { policy: 'Hide Software Vendor', variable: 'software_vendor' }),
    /Pass --yes to confirm/);
  assert.equal(calls.posts.length, 0);
  assert.equal(calls.create, 0);
});

test('actions create writes the action through the XML import', async () => {
  const { run, calls } = handlers();
  const output = await run('create <policy>', { policy: 'Hide Software Vendor',
    variable: 'software_vendor', visible: 'false', mandatory: 'leave alone', yes: true });
  assert.equal(calls.posts.length, 1, 'one XML import, no Table API create');
  assert.equal(calls.create, 0);
  const xml = await calls.posts[0].opts.body.get('attachFile').text();
  assert.match(xml, new RegExp(`<ui_policy>${POLICY}</ui_policy>`));
  assert.match(xml, new RegExp(`<catalog_variable>IO:${VENDOR_VAR}</catalog_variable>`));
  assert.match(xml, /<variable>software_vendor<\/variable>/);
  assert.match(xml, /<visible>false<\/visible>/);
  assert.match(xml, /<mandatory>ignore<\/mandatory>/);
  assert.match(output.meta.summary, /Added software_vendor to catalog UI policy "Hide Software Vendor"/);
});

test('actions list reports the policy\'s actions', async () => {
  const tables = db({ catalog_ui_policy_action: [{ sys_id: id('7'), ui_policy: POLICY, variable: 'software_vendor' }] });
  const { run } = handlers(tables);
  const output = await run('list <policy>', { policy: 'Hide Software Vendor' });
  assert.equal(output.value.actions.length, 1);
  assert.match(output.meta.summary, /1 action\(s\) on catalog UI policy "Hide Software Vendor"/);
});

// ─── activation guard ───

test('an active policy with no actions warns and names the fix', async () => {
  const { sdk } = sdkFor();
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = chunk => { written.push(String(chunk)); return true; };
  let line;
  try { line = await warnActivePolicyWithoutActions({ sdk }, { sys_id: POLICY, short_description: 'Hide Software Vendor', active: 'true' }); }
  finally { process.stderr.write = original; }
  assert.match(line, /is active with 0 actions/);
  assert.match(line, /service portal crashes/);
  assert.match(written.join(''), /jsn cataloguipolicies actions create/);
});

test('the guard stays quiet when the policy is inactive, has an action, or cannot be read', async () => {
  const withAction = sdkFor(db({ catalog_ui_policy_action: [{ sys_id: id('8'), ui_policy: POLICY }] })).sdk;
  assert.equal(await warnActivePolicyWithoutActions({ sdk: withAction }, { sys_id: POLICY, active: 'true' }), null);
  assert.equal(await warnActivePolicyWithoutActions({ sdk: sdkFor().sdk }, { sys_id: POLICY, active: 'false' }), null);
  const broken = { list: async () => { throw new Error('denied'); } };
  assert.equal(await warnActivePolicyWithoutActions({ sdk: broken }, { sys_id: POLICY, active: 'true' }), null);
});