import { it } from 'node:test';
import assert from 'node:assert/strict';
import { setCurrentApplication, setCurrentUpdateSet, alignUpdateSetCapture } from '../src/context.js';
import { SDKClient } from '../src/sdk.js';
import { updateSetsCmd, DATA_RECORDS_NOTE } from '../src/commands/updatesets.js';

function command(name) {
  const commands = [];
  const cli = { epilogue() { return cli; }, command(value) { commands.push(value); return cli; } };
  updateSetsCmd(fn => fn).builder(cli);
  return commands.find(value => value.command.split(' ')[0] === name);
}

function commandApp(sdk) {
  const request = sdk.request.bind(sdk);
  sdk.request = async (endpoint, options) => {
    const path = new URL(endpoint).pathname;
    if (path === '/api/now/table/sys_update_set') return { result: [{ sys_id: 'named-set', name: 'Named', state: 'in progress', application: 'scope-id' }] };
    if (path === '/api/now/table/sys_user') return { result: [{ sys_id: 'user' }] };
    return request(endpoint, options);
  };
  return { sdk, ok() { this.succeeded = true; } };
}

it('selects scope before the set through the actual set handler', async () => {
  const { sdk, state } = provider();
  const app = commandApp(sdk);
  await command('set').handler({ name: 'Named' }, app);
  assert.equal(app.succeeded, true);
  assert.equal(state.current, 'named-set');
  assert.deepEqual(state.calls.filter(call => call.method === 'PUT' && call.path.includes('/concoursepicker/')).map(call => call.path), [
    '/api/now/ui/concoursepicker/application', '/api/now/ui/concoursepicker/updateset',
  ]);
  // The scope selection is saved too, so the next invocation starts where this
  // one was told to work (#564).
  assert.equal(state.appPreference, 'scope-id');
});

it('does not report success or select the set after scope selection fails', async () => {
  const { sdk, state } = provider();
  const app = commandApp(sdk);
  const request = sdk.request.bind(sdk);
  sdk.request = async (endpoint, options) => {
    if (endpoint.endsWith('/concoursepicker/application')) throw new Error('scope denied');
    return request(endpoint, options);
  };
  await assert.rejects(() => command('set').handler({ name: 'Named' }, app), /scope denied/);
  assert.equal(app.succeeded, undefined);
  assert.equal(state.current, 'default');
});

it('says a selected update set does not capture data records', async () => {
  const { sdk } = provider();
  const app = commandApp(sdk);
  let output;
  app.ok = (data, options) => { output = { data, ...options }; };
  await command('set').handler({ name: 'Named' }, app);
  assert.equal(output.data.note, DATA_RECORDS_NOTE);
  assert.equal(output.summary, `Current update set: Named — scope switched to scope-id\n${DATA_RECORDS_NOTE}`);
});

it('reports a created update set even when auto-selection fails, with an explicit warning', async () => {
  const { sdk } = provider();
  const app = commandApp(sdk);
  const request = sdk.request.bind(sdk);
  sdk.request = async (endpoint, options) => {
    if (new URL(endpoint).pathname === '/api/now/table/sys_update_set' && options?.method === 'POST') return { result: { sys_id: 'created-set' } };
    if (endpoint.endsWith('/concoursepicker/updateset')) throw new Error('picker denied');
    return request(endpoint, options);
  };
  let output;
  app.ok = (data, options) => { output = { data, ...options }; };
  await command('create').handler({ name: 'Named' }, app);
  assert.equal(output.data.sys_id, 'created-set');
  assert.match(output.summary, /Created update set: Named; not selected as current: picker denied/);
  assert.match(output.summary, /jsn updatesets set "Named"/);
});

// Models the live #288 reproduction: preference CRUD leaves an already-warmed
// session's effective picker selection unchanged.
// #564: the application picker is session-only, so the saved preference stays
// on the previous scope until it is written; `appPreferencePersists: false`
// models an instance that drops the write.
function provider({ ineffective = false, appPreferencePersists = true, appPreferenceExists = true, appPreference = 'global' } = {}) {
  const state = { stored: 'default', current: 'default', scope: 'global', appPreference, calls: [], captures: [] };
  let appRowExists = appPreferenceExists;
  const sdk = new SDKClient('https://test.service-now.com', {});
  sdk.request = async (endpoint, opts = {}) => {
    const url = new URL(endpoint);
    const path = url.pathname;
    const method = opts.method || 'GET';
    const data = opts.body ? JSON.parse(opts.body) : null;
    state.calls.push({ path, method, data });
    if (path.endsWith('/concoursepicker/application')) {
      if (method === 'PUT') { state.scope = data.app_id; state.current = state.stored = 'default'; }
      return { result: { current: state.scope } };
    }
    if (path.endsWith('/concoursepicker/updateset')) {
      if (method === 'PUT' && !ineffective) state.current = state.stored = data.sysId;
      return { result: { current: { sysId: state.current, name: state.current } } };
    }
    if (path.includes('/table/sys_user_preference')) {
      // One row per preference name, addressed by sys_id on writes, as the
      // table behaves. `apps.current_app` is the row under test.
      const name = ((url.searchParams.get('sysparm_query') || '').match(/name=([^&^]+)/) || [])[1] || '';
      if (method === 'GET') {
        if (name === 'apps.current_app') {
          return appRowExists ? { result: [{ sys_id: 'app-preference', value: state.appPreference }] } : { result: [] };
        }
        return { result: [{ sys_id: 'preference', value: state.stored }] };
      }
      if (method === 'POST') {
        if (data.name === 'apps.current_app' && appPreferencePersists) { state.appPreference = data.value; appRowExists = true; }
        return { result: { sys_id: `${data.name}-row` } };
      }
      const target = path.split('/').pop();
      if (target === 'app-preference') {
        if (appPreferencePersists) state.appPreference = data.value;
      } else if (target === 'preference') {
        state.stored = data.value;
      }
      return { result: { sys_id: target, value: data.value } };
    }
    state.captures.push({ method, set: state.current });
    return { result: { sys_id: 'owned-record' } };
  };
  return { sdk, state };
}

it('updates the effective warmed session before create, update and delete captures', async () => {
  const { sdk, state } = provider();
  await setCurrentUpdateSet(sdk, 'user', 'named-set');
  await sdk.create('sc_cat_item', { name: 'probe' });
  await sdk.update('sys_hub_flow', 'owned-record', { name: 'probe' });
  await sdk.delete('sc_cat_item', 'owned-record');
  assert.equal(state.stored, 'named-set');
  assert.deepEqual(state.captures, ['POST', 'PUT', 'DELETE'].map(method => ({ method, set: 'named-set' })));
  assert.equal(state.calls.some(call => call.path.includes('/table/sys_user_preference') && call.method !== 'GET'), false);
});

// #295: the persisted preference (what reporting reads) and a fresh
// invocation's effective session selection can disagree. Content writes must
// not proceed until both agree.
it('refuses a fresh session mismatch without automatically switching context', async () => {
  const { sdk, state } = provider();
  state.stored = 'new-set'; state.current = 'previous-set';
  await assert.rejects(alignUpdateSetCapture(sdk, { name: 'New', sys_id: 'new-set' }), /No context was switched/);
  assert.equal(state.current, 'previous-set');
  assert.equal(state.calls.some(call => call.method !== 'GET'), false);
});

it('leaves the session alone when it already matches the persisted set', async () => {
  const { sdk, state } = provider();
  state.stored = state.current = 'new-set';
  const report = await alignUpdateSetCapture(sdk, { name: 'New', sys_id: 'new-set' });
  assert.equal(report.aligned, true);
  assert.equal(report.action, 'none');
  assert.equal(state.calls.some(call => call.path.endsWith('/concoursepicker/updateset') && call.method === 'PUT'), false);
});

it('refuses content writes when the session cannot be aligned', async () => {
  const { sdk, state } = provider({ ineffective: true });
  state.stored = 'new-set';
  state.current = 'previous-set';
  await assert.rejects(alignUpdateSetCapture(sdk, { name: 'New', sys_id: 'new-set' }),
    error => /No context was switched/.test(error.message));
  assert.equal(state.captures.length, 0);
});

it('refuses an unreadable effective capture context instead of proceeding unverified', async () => {
  const sdk = { baseURL: 'https://fixture.invalid', request: async () => { throw new Error('picker unavailable'); } };
  await assert.rejects(alignUpdateSetCapture(sdk, { name: 'New', sys_id: 'new-set' }), /picker unavailable/);
});

it('switches application through the session-aware picker', async () => {
  const { sdk, state } = provider();
  await setCurrentApplication(sdk, 'user', 'scope-id');
  assert.equal(state.scope, 'scope-id');
  assert.deepEqual(state.calls[0], { path: '/api/now/ui/concoursepicker/application', method: 'PUT', data: { app_id: 'scope-id' } });
});

// #564: the application picker changes the warmed session only. Without a saved
// preference, the next command starts in the previous scope and the write guard
// rejects the very command the selection was made for.
it('saves the application selection so the next invocation reads it back', async () => {
  const { sdk, state } = provider();
  await setCurrentApplication(sdk, 'user', 'scope-id');
  assert.equal(state.appPreference, 'scope-id');
  const picker = state.calls.findIndex(call => call.path.endsWith('/concoursepicker/application') && call.method === 'PUT');
  const saved = state.calls.findIndex(call => call.path.includes('/table/sys_user_preference') && call.method !== 'GET');
  assert.ok(picker >= 0 && saved > picker, 'the picker must be applied before the preference is saved');
});

it('creates the preference when the user has never selected a scope', async () => {
  const { sdk, state } = provider({ appPreferenceExists: false });
  await setCurrentApplication(sdk, 'user', 'scope-id');
  const created = state.calls.find(call => call.path.includes('/table/sys_user_preference') && call.method === 'POST');
  assert.deepEqual(created.data, { user: 'user', name: 'apps.current_app', value: 'scope-id' });
  assert.equal(state.appPreference, 'scope-id');
});

// #561: ServiceNow represents Global as the absence of the row; inventing one
// would change how the write guard reads a Global selection.
it('keeps a Global selection represented by absence', async () => {
  const { sdk, state } = provider({ appPreferenceExists: false });
  await setCurrentApplication(sdk, 'user', 'global');
  assert.equal(state.calls.some(call => call.path.includes('/table/sys_user_preference') && call.method !== 'GET'), false);
});

it('keeps an existing preference row in sync when Global is selected', async () => {
  const { sdk, state } = provider({ appPreference: 'x_other' });
  await setCurrentApplication(sdk, 'user', 'global');
  assert.equal(state.appPreference, 'global');
});

it('refuses to report success when the application selection cannot be saved', async () => {
  const { sdk, state } = provider({ appPreferencePersists: false });
  await assert.rejects(() => setCurrentApplication(sdk, 'user', 'scope-id'), /could not be saved/);
  assert.equal(state.appPreference, 'global');
});

it('does not write a scope preference when the picker refuses the switch', async () => {
  const { sdk, state } = provider();
  const request = sdk.request.bind(sdk);
  sdk.request = async (endpoint, options) => {
    if (endpoint.endsWith('/concoursepicker/application')) throw new Error('scope denied');
    return request(endpoint, options);
  };
  await assert.rejects(() => setCurrentApplication(sdk, 'user', 'scope-id'), /scope denied/);
  assert.equal(state.calls.some(call => call.path.includes('/table/sys_user_preference')), false);
});

for (const [name, select] of [['update set', setCurrentUpdateSet], ['application', setCurrentApplication]]) {
  it(`rejects an ineffective ${name} selection instead of reporting success`, async () => {
    const sdk = { baseURL: 'https://test.service-now.com', request: async () => ({ result: { current: { sysId: 'wrong' } } }) };
    await assert.rejects(() => select(sdk, 'user', 'requested'), /selection.*not applied/i);
  });
  it(`propagates a denied ${name} picker write without falling back to preference CRUD`, async () => {
    const denied = new Error('403 forbidden');
    const sdk = { baseURL: 'https://test.service-now.com', request: async () => { throw denied; } };
    await assert.rejects(() => select(sdk, 'user', 'requested'), error => error === denied);
  });
}
