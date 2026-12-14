// --expect-scope Global was refused as "missing, unreadable or ambiguous" on an instance where a
// custom application also reports scope=global: the value read matched two rows. Any casing of
// Global now reads the canonical record by sys_id, and a refusal says which failure it is.
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { declareCapabilities } from '../src/capabilities.js';
import { guardMutationContext } from '../src/mutation-context.js';

declareCapabilities('scope-fixture', { mutationSubcommands: ['create'] });
const GLOBAL = { sys_id: 'global', scope: 'global', name: 'Global' };
const SAME_VALUE = { sys_id: 'c'.repeat(32), scope: 'global', name: 'TEST_APP_CHECK' };
const APP = { sys_id: 'a'.repeat(32), scope: 'x_snb_app', name: 'Snb App' };
const TWIN = { sys_id: 'b'.repeat(32), scope: 'x_snb_twin', name: 'x_snb_app' };
const SET = { sys_id: 'd'.repeat(32), name: 'snbench lane 3', application: 'global', state: 'in progress' };

// Global and "snbench lane 3" are selected. sys_scope reads match `field=value` terms joined by
// ^OR case-insensitively, as the instance's collation does; the ORDERBYscope read is the
// suggestion read, and `page` is what it returns. Nothing here can write, so a refusal provably wrote nothing.
function instance(scopes = [GLOBAL, SAME_VALUE, APP], page = scopes) {
  const scopeQueries = [];
  const limit = params => Number(params.get('sysparm_limit'));
  const app = { config: {}, session: { profileName: 'p' }, sdk: {
    baseURL: 'https://fixture.invalid',
    list: async (table, params) => {
      const query = params.get('sysparm_query');
      if (table === 'sys_user') return [{ sys_id: 'user', user_name: 'fixture' }];
      if (table === 'sys_user_preference') return query.includes('apps.current_app') ? [{ value: 'global', user: 'user' }] : [{ value: SET.sys_id, user: 'user' }];
      if (table === 'sys_update_set') return [SET];
      assert.equal(table, 'sys_scope');
      scopeQueries.push(query);
      if (query === 'ORDERBYscope') return page.slice(0, limit(params));
      const terms = query.split('^OR').map(term => term.split('='));
      return scopes.filter(row => terms.some(([field, value]) => String(row[field]).toLowerCase() === value.toLowerCase())).slice(0, limit(params));
    },
    get: async table => table === 'sys_scope' ? GLOBAL : SET,
    request: async endpoint => ({ result: { current: endpoint.endsWith('/application') ? 'global' : { sysId: SET.sys_id } } }),
  } };
  return { app, scopeQueries };
}
const write = expectScope => ({ _: ['scope-fixture', 'create'], expectScope, expectUpdateSet: SET.name });

for (const value of ['Global', 'GLOBAL', 'global']) {
  it(`--expect-scope ${value} verifies Global when another app also reports scope=global`, async () => {
    const { app, scopeQueries } = instance();
    const context = await guardMutationContext(app, write(value));
    assert.equal(context.verified, true);
    assert.equal(context.application_id, 'global');
    assert.deepEqual(scopeQueries, ['sys_id=global']);
  });
}

it('a value that matches no scope says so and names the nearest scope', async () => {
  const { app, scopeQueries } = instance();
  await assert.rejects(guardMutationContext(app, write('Gloabl')), error => {
    assert.equal(error.code, 'usage_error');
    assert.equal(error.message, '"Gloabl" matches no readable scope on this instance; did you mean "global"?');
    assert.match(error.hint, /jsn scopes list/);
    return true;
  });
  assert.equal(scopeQueries.length, 2);
});

it('a value far from every scope gets no guess', async () => {
  await assert.rejects(guardMutationContext(instance().app, write('customer_service_management')),
    { code: 'usage_error', message: '"customer_service_management" matches no readable scope on this instance.' });
});

it('a value that matches two scopes names both and asks for the sys_id', async () => {
  await assert.rejects(guardMutationContext(instance([GLOBAL, APP, TWIN]).app, write('x_snb_app')),
    { code: 'usage_error', message: `"x_snb_app" matches more than one sys_scope: ${APP.sys_id} (Snb App), ${TWIN.sys_id} (x_snb_app). Pass the sys_id instead.` });
});

it('Global is suggested even when the suggestion page is cut before its row', async () => {
  await assert.rejects(guardMutationContext(instance([GLOBAL, APP], [APP]).app, write('Gloabl')),
    { message: '"Gloabl" matches no readable scope on this instance; did you mean "global"?' });
});
