// Issue #1054: a browser-session (gck) profile already carries the captured
// cookies and X-UserToken. A background script must reuse that session, never
// fall through to the password sign-in path in _initializeSession. A capture
// that has no cookies or no token is unusable and must refuse with a recapture
// hint before any authentication request is sent.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { SDKClient } from '../src/sdk.js';
import { cataloguipoliciesCmd } from '../src/commands/cataloguipolicies.js';
import { captureCommands, findHandler, wrapHandler } from './support/command-test-helpers.js';

const BASE = 'https://gck-session-fixture.invalid';
const COOKIE = 'JSESSIONID=fixture-browser-session';
const TOKEN = 'fixture-browser-token';
const id = n => String(n).padStart(32, '0');
const ITEM = id(1), TYPE = id(10), POLICY = id(90);
const ACTION = id(200);
const ACTION_ROW = { sys_id: ACTION, catalog_variable: `IO:${TYPE}`, visible: 'true', mandatory: 'ignore', disabled: 'ignore', cleared: 'false' };

const credentials = overrides => ({
  getCredentials: async () => ({ auth_method: 'gck', access_token: TOKEN, cookies: COOKIE, ...overrides }),
});

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
});
const html = text => new Response(text, { status: 200, headers: { 'Content-Type': 'text/html' } });

/** Records every request and answers the cataloguipolicies add-action surface. */
function addActionInstance(t) {
  const requests = [];
  let posted = false;
  t.mock.method(globalThis, 'fetch', async request => {
    requests.push(request);
    const url = new URL(request.url);
    const query = url.searchParams.get('sysparm_query') || '';
    if (url.pathname === '/sys.scripts.do' && request.method === 'GET') {
      return html('<input name="sysparm_ck" type="hidden" value="fixture-csrf">');
    }
    if (url.pathname === '/sys.scripts.do' && request.method === 'POST') {
      posted = true;
      return html('<PRE>*** Script: JSN_CATALOG_UI_POLICY_RESULT:{"policy":"' + POLICY
        + '","actions":["' + ACTION + '"],"failed":null}</PRE>');
    }
    if (url.pathname === '/api/now/table/catalog_ui_policy_action') {
      return json({ result: posted ? [ACTION_ROW] : [] });
    }
    if (url.pathname === '/api/now/table/catalog_ui_policy') {
      return json({ result: [{ sys_id: POLICY, short_description: 'Asset tag for hardware', applies_to: 'item', catalog_item: ITEM }] });
    }
    if (url.pathname === '/api/now/table/io_set_item') return json({ result: [] });
    if (url.pathname === '/api/now/table/item_option_new') {
      return json({ result: [{ sys_id: TYPE, name: 'asset_tag', cat_item: ITEM }] });
    }
    // Any sign-in/refresh endpoint is a defect for a captured browser session.
    assert.fail(`unexpected request ${request.method} ${url.pathname}?${query}`);
  });
  return { requests };
}

function appFor(client) {
  return {
    sdk: client,
    config: {},
    mutationContext: undefined,
    requireInstance() {},
    getEffectiveInstance: () => BASE,
    lastOk: null,
    ok(data, opts = {}) { this.lastOk = { data, opts }; },
  };
}

const commands = captureCommands(cataloguipoliciesCmd(wrapHandler));
const add = findHandler(commands, 'add-action');

afterEach(() => { process.exitCode = undefined; });

describe('browser-session background scripts', () => {
  it('add-action reuses captured gck cookies and token, with no sign-in request', async t => {
    const { requests } = addActionInstance(t);
    const app = appFor(new SDKClient(BASE, credentials()));
    await add({ app, policy: 'Asset tag for hardware', variable: 'asset_tag', set: 'visible', yes: true, _: ['cataloguipolicies', 'add-action'] });

    const posts = requests.filter(r => new URL(r.url).pathname === '/sys.scripts.do' && r.method === 'POST');
    assert.equal(posts.length, 1, 'one background script POST');
    assert.equal(posts[0].headers.get('Cookie'), COOKIE);
    assert.equal(posts[0].headers.get('X-UserToken'), TOKEN);
    assert.equal(posts[0].headers.get('Authorization'), null);
    assert.equal(requests.filter(r => new URL(r.url).pathname === '/angular.do').length, 0,
      'a captured browser session must never run the password sign-in flow');
    assert.equal(app.lastOk.data.verified, true);
    assert.notEqual(process.exitCode, 1);
  });

  for (const [label, overrides] of [
    ['cookies', { cookies: '' }],
    ['user token', { access_token: '' }],
  ]) {
    it(`a gck capture without ${label} refuses with a recapture hint and zero auth requests`, async t => {
      const calls = [];
      t.mock.method(globalThis, 'fetch', async request => { calls.push(request); return json({ result: [] }); });
      const client = new SDKClient(BASE, credentials(overrides));
      await assert.rejects(client.executeScript('gs.print(1)', 'global'), error => {
        assert.equal(error.code, 'auth_error');
        assert.match(error.message, /browser-session|browser session/i);
        assert.match(error.hint, /jsn auth login --browser|jsn auth refresh .*--browser/);
        return true;
      });
      assert.deepEqual(calls, [], 'refusal happens before any HTTP request, including a password sign-in');
    });
  }

  for (const [label, answer] of [
    ['a 401', () => new Response('unauthorized', { status: 401 })],
    ['a login page', () => html('<html><body><a href="/login.do">Log in</a></body></html>')],
  ]) {
    it(`a complete but expired gck capture answered by ${label} refuses with a recapture hint, not success`, async t => {
      const calls = [];
      t.mock.method(globalThis, 'fetch', async request => {
        calls.push(request);
        const url = new URL(request.url);
        if (url.pathname === '/sys.scripts.do') return answer();
        assert.fail(`unexpected request ${request.method} ${url.pathname}`);
      });
      const client = new SDKClient(BASE, credentials());
      await assert.rejects(client.executeScript('gs.print(1)', 'global'), error => {
        assert.equal(error.code, 'auth_error');
        assert.match(error.message, /captured browser session is no longer accepted|expired/i);
        assert.match(error.hint, /jsn auth login --browser|jsn auth refresh .*--browser/);
        return true;
      });
      assert.equal(calls.filter(r => new URL(r.url).pathname === '/angular.do').length, 0,
        'an expired capture must not be repaired by a password sign-in');
    });
  }
});
