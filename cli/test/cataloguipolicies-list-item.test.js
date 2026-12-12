import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cataloguipoliciesCmd } from '../src/commands/cataloguipolicies.js';
import '../src/command-families.js';
import { makeApp } from './support/app-test-helpers.js';
import { captureCommands, findHandler, wrapHandler } from './support/command-test-helpers.js';

// cataloguipolicies list --item: a variable set's policies have variable_set and no catalog_item, yet apply on every
// item that includes the set (io_set_item), so the item's list carries them, each showing its set.
const handler = findHandler(captureCommands(cataloguipoliciesCmd(wrapHandler)), 'list');
const id = n => String(n).padStart(32, '0');
const ITEM = id(1), BARE = id(2), SET = id(3), LINK = id(4), OWN = id(10), FROM_SET = id(11);
const ref = (value, display_value) => ({ value, display_value });
const policies = [
  { sys_id: ref(OWN, OWN), short_description: ref('Justification only for Other', 'Justification only for Other'), catalog_item: ref(ITEM, 'Laptop request'), variable_set: ref('', ''), active: ref('true', 'true'), sys_scope: ref('global', 'Global') },
  { sys_id: ref(FROM_SET, FROM_SET), short_description: ref('Home address only for Home', 'Home address only for Home'), catalog_item: ref('', ''), variable_set: ref(SET, 'Delivery'), active: ref('true', 'true'), sys_scope: ref('global', 'Global') },
];

function fakeApp({ links = null, deny = false, stray = false, query = '' } = {}) {
  const calls = [];
  const read = async (table, params) => {
    const q = params.get('sysparm_query');
    calls.push([table, q, params.get('sysparm_limit')]);
    if (table === 'sc_cat_item') return q === 'name=Laptop request' || q === `sys_id=${ITEM}` ? [{ sys_id: ITEM, name: 'Laptop request' }] : q === 'name=Bare item' ? [{ sys_id: BARE, name: 'Bare item' }] : [];
    if (table === 'io_set_item') {
      if (deny) throw Object.assign(new Error('denied'), { status: 403 });
      if (links) return links;
      return q.startsWith(`sc_cat_item=${ITEM}^`) ? [{ sys_id: ref(LINK, LINK), sc_cat_item: ref(ITEM, 'Laptop request'), variable_set: ref(SET, 'Delivery'), 'variable_set.title': ref('Delivery', 'Delivery') }] : [];
    }
    if (table === 'catalog_ui_policy' && stray && q.startsWith('variable_setIN')) return [{ sys_id: id(98), variable_set: id(99) }];
    if (table === 'catalog_ui_policy') return policies.filter(p => q.includes(`catalog_item=${p.catalog_item.value}`) && p.catalog_item.value || q.includes(`variable_setIN${SET}`) && p.variable_set.value === SET);
    return [];
  };
  const app = makeApp({ sdk: { list: read, listStrict: read }, queryValidation: query ? { state: 'valid', table: 'catalog_ui_policy', query, diagnostics: [] } : undefined });
  return { app, calls };
}
const list = (app, extra = {}) => handler({ limit: 50, _: ['cataloguipolicies', 'list'], app, ...extra });
const policyQuery = calls => calls.find(call => call[0] === 'catalog_ui_policy' && call[1].includes('ORDERBYDESCsys_updated_on'))?.[1];

describe('cataloguipolicies list --item', () => {
  it('lists the item\'s policies and those on its variable sets, each showing the set it came from', async () => {
    const { app, calls } = fakeApp();
    await list(app, { item: 'Laptop request' });
    assert.equal(policyQuery(calls), `catalog_item=${ITEM}^ORvariable_setIN${SET}^ORDERBYDESCsys_updated_on^ORDERBYDESCsys_id`);
    const sets = calls.find(call => call[0] === 'io_set_item');
    assert.deepEqual(sets, ['io_set_item', `sc_cat_item=${ITEM}^variable_setISNOTEMPTY^ORDERBYorder`, '51']);
    const { data } = app.lastOk;
    assert.deepEqual(data.item, { sys_id: ITEM, name: 'Laptop request' });
    assert.deepEqual(data.variable_sets, [{ sys_id: SET, title: 'Delivery' }]);
    assert.equal(data.note, 'Policies on the variable set "Delivery" are listed too: Laptop request includes it, so they apply on the item as well.');
    assert.deepEqual(data.records.map(row => [row.short_description, row.catalog_item, row.variable_set]), [
      ['Justification only for Other', 'Laptop request', ''], ['Home address only for Home', '', 'Delivery']]);

    const filtered = fakeApp({ query: 'active=true' });
    await list(filtered.app, { item: ITEM, query: 'active=true' });
    assert.equal(policyQuery(filtered.calls), `catalog_item=${ITEM}^ORvariable_setIN${SET}^active=true^ORDERBYDESCsys_updated_on^ORDERBYDESCsys_id`);
  });

  it('counts the sets in the note past three, and says when more than 50 are left unread', async () => {
    const links = Array.from({ length: 51 }, (_, n) => ({ sys_id: ref(id(200 + n), ''), sc_cat_item: ref(ITEM, 'Laptop request'), variable_set: ref(id(100 + n), `Set ${n}`) }));
    const { app, calls } = fakeApp({ links });
    await list(app, { item: 'Laptop request' });
    assert.equal(policyQuery(calls).split('^')[1].split(',').length, 50);
    assert.equal(app.lastOk.data.note, 'Policies on the 50 variable sets in variable_sets are listed too: Laptop request includes them, so they apply on the item as well.');
    assert.deepEqual(app.lastOk.data.warnings, ['Laptop request includes more than 50 variable sets; policies on those past the first 50 are not listed.']);
  });

  it('lists only the item\'s own policies when it includes no variable set', async () => {
    const { app, calls } = fakeApp();
    await list(app, { item: 'Bare item' });
    assert.equal(policyQuery(calls), `catalog_item=${BARE}^ORDERBYDESCsys_updated_on^ORDERBYDESCsys_id`);
    assert.deepEqual(app.lastOk.data.variable_sets, []);
    assert.equal(app.lastOk.data.note, undefined);
  });

  it('refuses a malformed --item, or one with catalog_item in --query, before any request', async () => {
    for (const extra of [{ item: '' }, { item: 'a^b' }, { item: 'Laptop request', query: `catalog_item=${ITEM}` }, { item: 'Laptop request', query: 'active=true^catalog_item.name=Laptop request' }, { item: 'Laptop request', query: 'active=true^ORactive=false' }]) {
      const { app, calls } = fakeApp();
      await assert.rejects(list(app, extra), /--item|OR, NQ/, JSON.stringify(extra));
      assert.deepEqual(calls, [], JSON.stringify(extra));
    }
  });

  it('never lists the item alone as if complete when its variable sets cannot be read', async () => {
    for (const [options, pattern] of [[{ deny: true }, /denied/], [{ links: [{ sys_id: ref(LINK, LINK), sc_cat_item: ref(BARE, 'Bare item'), variable_set: ref(SET, 'Delivery') }] }, /another item/],
      [{ links: [{ sys_id: ref(LINK, LINK), sc_cat_item: ref(ITEM, 'Laptop request'), variable_set: ref('', '') }] }, /no variable set/]]) {
      const { app, calls } = fakeApp(options);
      await assert.rejects(list(app, { item: 'Laptop request' }), pattern);
      assert.equal(policyQuery(calls), undefined);
      assert.equal(app.lastOk, undefined);
    }
  });

  it('warns what a --query pinned on catalog_item leaves out, and only then', async () => {
    const pinned = `catalog_item=${ITEM}^active=true`;
    const { app, calls } = fakeApp({ query: pinned });
    await list(app, { query: pinned });
    assert.equal(policyQuery(calls), `${pinned}^ORDERBYDESCsys_updated_on^ORDERBYDESCsys_id`);
    assert.deepEqual(calls.find(call => call[0] === 'catalog_ui_policy' && call[1].startsWith('variable_setIN')), ['catalog_ui_policy', `variable_setIN${SET}^active=true`, '100']);
    assert.deepEqual(app.lastOk.data.warnings, [`Left out: 1 catalog UI policy on the variable set "Delivery", which this item includes, so it applies on the item too. List both with jsn cataloguipolicies list --item ${ITEM}, leaving catalog_item=${ITEM} out of --query.`]);

    const unknown = `Only policies on the item itself are listed. If it includes variable sets, their policies are left out. List both with jsn cataloguipolicies list --item ${ITEM}, leaving catalog_item=${ITEM} out of --query.`;
    for (const options of [{ deny: true }, { stray: true }]) {
      const fallback = fakeApp({ ...options, query: `catalog_item=${ITEM}` });
      await list(fallback.app, { query: `catalog_item=${ITEM}` });
      assert.deepEqual(fallback.app.lastOk.data.warnings, [unknown], JSON.stringify(options));
    }

    const dynamic = `catalog_item=${ITEM}^sys_updated_on>javascript:gs.daysAgoStart(7)`;
    const script = fakeApp({ query: dynamic });
    await list(script.app, { query: dynamic });
    assert.match(script.app.lastOk.data.warnings[0], new RegExp(`leaving catalog_item=${ITEM} and clauses that are not field, operator and literal value out of --query\\.$`));

    for (const query of [`catalog_item=${BARE}`, 'active=true', `catalog_item=${ITEM}^ORactive=false`]) {
      const other = fakeApp({ query });
      await list(other.app, { query });
      assert.equal(other.app.lastOk.data.warnings, undefined, query);
      if (query !== `catalog_item=${BARE}`) assert.equal(other.calls.some(call => call[0] === 'io_set_item'), false, query);
    }
  });
});
