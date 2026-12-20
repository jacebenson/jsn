import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createYamlWorkflowMock, json } from './helpers/yaml-workflow-mock.js';

const id = character => character.repeat(32);

test('cataloguipolicies list shows where each policy applies: the order form, requested items and catalog tasks', async t => {
  const ITEM = id('1');
  const SET = id('2');
  const policy = (sysId, name, target, [catalog, requestedItem, task]) => ({ sys_id: sysId, short_description: name, catalog_item: '', variable_set: '', ...target,
    applies_catalog: catalog, applies_req_item: requestedItem, applies_sc_task: task, active: 'true', sys_scope: 'global' });
  const mock = await createYamlWorkflowMock(t, {
    tables: {
      sc_cat_item: [{ sys_id: ITEM, name: 'Standard Laptop' }],
      io_set_item: [{ sys_id: id('3'), sc_cat_item: ITEM, variable_set: SET, 'variable_set.title': 'Delivery' }],
    },
    // As the Table API does, answer with the fields asked for and no others.
    route: req => {
      if (req.method !== 'GET' || req.pathname !== '/api/now/table/catalog_ui_policy') return undefined;
      const fields = req.searchParams.get('sysparm_fields').split(',');
      return json({ result: [policy(id('4'), 'Hide cost', { catalog_item: ITEM }, ['true', 'true', 'true']), policy(id('5'), 'Hide notes', { variable_set: SET }, ['true', 'false', 'false'])]
        .map(row => Object.fromEntries(Object.entries(row).filter(([field]) => fields.includes(field)))) });
    },
  });

  const listed = await mock.run(['cataloguipolicies', 'list', '--item', 'Standard Laptop']);
  assert.equal(listed.exit, 0, listed.stdout + listed.stderr);
  assert.deepEqual(listed.data.columns, ['short_description', 'catalog_item', 'variable_set', 'applies_catalog', 'applies_req_item', 'applies_sc_task', 'active', 'sys_scope']);
  assert.deepEqual(listed.data.records.map(row => [row.short_description, row.applies_catalog, row.applies_req_item, row.applies_sc_task]),
    [['Hide cost', 'true', 'true', 'true'], ['Hide notes', 'true', 'false', 'false']]);
  assert.equal(listed.data.missing_columns, undefined);
  // Still one read of the policies, and --columns still decides when given.
  assert.equal(mock.requestsTo('GET', '/api/now/table/catalog_ui_policy').length, 1);
  const asked = await mock.run(['cataloguipolicies', 'list', '--item', ITEM, '--columns', 'short_description']);
  assert.deepEqual(asked.data.records[0], { sys_id: id('4'), short_description: 'Hide cost' });
  assert.deepEqual(mock.writes(), []);
});
