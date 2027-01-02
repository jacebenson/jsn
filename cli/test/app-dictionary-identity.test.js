// Issue #1349 — dictionary rows installed by SDK bootstrap descriptors keep
// platform-assigned sys_ids. The live fixture below is derived from the
// sanitized dev366743 probe readback (x_8821_idr_plain field + collection):
// every field value/ID is from that evidence; the host is replaced with
// fixture.invalid. These are CLI-boundary outcomes through the real command
// wrapper and SDK transport, with only fetch controlled here.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createYamlWorkflowMock, json, html, failure } from './helpers/yaml-workflow-mock.js';
import { writeAppProject } from './support/app-project-fixtures.js';

const APP_ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const SCOPE = 'x_8821_idr';
const TABLE = 'x_8821_idr_plain';
const NOTE_UPLOAD = '7c9e7e3e888e4ed6a7867d1bd4eb0abf';
const NOTE_ACTUAL = 'd4b1b0159325179016c8fd18dd03d6a8';
const COLLECTION_UPLOAD = 'f3da1070db0c447f9ab40721b92a3d9b';
const COLLECTION_ACTUAL = '9cb1b0159325179016c8fd18dd03d6a0';
const TRACKER = 'ffa1b0159325179016c8fd18dd03d601';
const DB_UPLOAD = '5a6b7c8d9e0f112233445566778899aa';
const DB_ACTUAL = '6b7c8d9e0f112233445566778899aabb';

const NOTE_FIELDS = {
  name: TABLE,
  element: 'note',
  internal_type: 'string',
  attributes: '',
  default_value: '',
  column_label: 'Note',
  max_length: '40',
  mandatory: 'false',
  read_only: 'false',
  active: 'true',
  reference: '',
};
const COLLECTION_FIELDS = {
  name: TABLE,
  element: '',
  internal_type: 'collection',
  attributes: '',
  default_value: '',
  column_label: '',
  max_length: '40',
  mandatory: 'false',
  read_only: 'false',
  active: 'true',
  reference: '',
};

const SCHEMA_COLUMNS = [
  ['name', 'string'],
  ['element', 'string'],
  ['internal_type', 'string'],
  ['attributes', 'string'],
  ['default_value', 'string'],
  ['column_label', 'string'],
  ['max_length', 'integer'],
  ['mandatory', 'boolean'],
  ['read_only', 'boolean'],
  ['active', 'boolean'],
  ['reference', 'string'],
];
const DB_OBJECT_COLUMNS = [
  ['name', 'string'],
  ['super_class', 'string'],
  ['label', 'string'],
  ['active', 'boolean'],
];
const SCHEMA_ROWS = [
  ...SCHEMA_COLUMNS.map(([element, type], index) => ({ name: 'sys_dictionary', element, type, index })),
  ...DB_OBJECT_COLUMNS.map(([element, type], index) => ({ name: 'sys_db_object', element, type, index: SCHEMA_COLUMNS.length + index })),
].map(({ name, element, type, index }) => ({
  sys_id: (index + 1).toString(16).padStart(32, '0'),
  name,
  element,
  internal_type: type,
  active: 'true',
  reference: '',
}));

const APP_ROW = {
  sys_id: APP_ID,
  name: '1349 Identity Research',
  scope: SCOPE,
  version: '1.0.0',
  active: 'true',
  js_level: 'es_latest',
  licensable: 'true',
  vendor_prefix: '8821',
  private: 'false',
  source: SCOPE,
  trackable: 'true',
};
const SCOPE_ROW = { sys_id: APP_ID, scope: SCOPE, name: '1349 Identity Research' };

function actualRows() {
  return [
    { ...NOTE_FIELDS, sys_id: NOTE_ACTUAL, sys_scope: APP_ID, sys_update_name: `sys_dictionary_${NOTE_ACTUAL}` },
    { ...COLLECTION_FIELDS, sys_id: COLLECTION_ACTUAL, sys_scope: APP_ID, sys_update_name: `sys_dictionary_${COLLECTION_ACTUAL}` },
  ];
}

function writeDictionaryProject(t, { note = NOTE_FIELDS, collection = COLLECTION_FIELDS } = {}) {
  return writeAppProject(t, {
    appYaml: `export default ${JSON.stringify({
      version: 1,
      app: { name: '1349 Identity Research', scope: SCOPE, sys_id: APP_ID, version: '1.0.0' },
      backend: 'package',
    }, null, 2)};\n`,
    records: {
      'sys_dictionary/plain-note': { sys_id: NOTE_UPLOAD, table: 'sys_dictionary', fields: note },
      'sys_dictionary/plain-collection': { sys_id: COLLECTION_UPLOAD, table: 'sys_dictionary', fields: collection },
    },
  });
}

async function fixture(t, { dictionaryRows = actualRows(), dbObjectRows = [], appInstalled = true, fail = null } = {}) {
  let mock;
  mock = await createYamlWorkflowMock(t, {
    context: { scope: SCOPE, scopeName: '1349 Identity Research' },
    tables: {
      sys_dictionary: [...SCHEMA_ROWS, ...dictionaryRows],
      sys_db_object: dbObjectRows,
      sys_scope: [SCOPE_ROW],
      sys_app: appInstalled ? [APP_ROW] : [],
      sys_properties: [{ sys_id: '1'.repeat(32), name: 'sn_appauthor.all_company_keys', value: '8821' }],
    },
    route: req => {
      if (req.pathname === '/api/now/appcreator/app/vendorprefix') return json({ result: 'x_8821_' });
      if (req.pathname === '/upload.do') {
        return html('<form action="/sys_upload.do" method="post"><input name="sysparm_ck" type="hidden" value="fixture-csrf"><input type="file" name="attachFile"></form>');
      }
      if (req.pathname === '/sn_appclient_upload_processor.do' && req.method === 'POST') {
        mock.tables.set('sys_app', [APP_ROW]);
        return json({ executionTracker: TRACKER });
      }
      if (req.pathname.startsWith('/api/sn_cicd/progress/')) {
        return json({ result: { status: '2', status_label: 'Successful', percent_complete: 100, status_message: 'Application installed successfully' } });
      }
      if (fail && req.method === 'GET' && req.pathname === `/api/now/table/${fail.table}` && req.query === fail.query) {
        return fail.response;
      }
      return undefined;
    },
  });
  return mock;
}

const fastDeploy = app => {
  app._deployOptions = {
    ...(app._deployOptions ?? {}),
    tracker: { ...(app._deployOptions?.tracker ?? {}), wait: async () => {} },
  };
};

const MATCHED_BY_KEY = [
  `sys_dictionary/${NOTE_UPLOAD} is sys_dictionary/${NOTE_ACTUAL} (name=${TABLE}^element=note)`,
  `sys_dictionary/${COLLECTION_UPLOAD} is sys_dictionary/${COLLECTION_ACTUAL} (name=${TABLE}^elementISEMPTY)`,
].sort();

test('platform-assigned dictionary IDs verify by (name, element), and plan and deploy agree with matched_by_key', async t => {
  const root = writeDictionaryProject(t);
  const live = await fixture(t);

  const plan = await live.run(['app', 'deploy', '--dir', root, '--plan']);
  assert.equal(plan.exit, 0, plan.stdout + plan.stderr);
  assert.equal(plan.data.plan, true);
  assert.equal(plan.data.written_to_instance, false);
  assert.deepEqual(plan.data.adds, []);
  assert.deepEqual(plan.data.changes, []);
  assert.deepEqual(plan.data.unmanaged, []);
  assert.deepEqual(plan.data.problems, []);
  assert.equal(plan.data.counts.unchanged, 3);
  assert.deepEqual([...(plan.data.matched_by_key ?? [])].sort(), MATCHED_BY_KEY);
  assert.deepEqual(live.writes(), [], 'the preview writes nothing');

  const fresh = await fixture(t, { appInstalled: false, dictionaryRows: [] });
  const created = await fresh.run(['app', 'deploy', '--dir', root, '--plan']);
  assert.equal(created.exit, 0, created.stdout + created.stderr);
  assert.deepEqual(created.data.adds.map(row => `${row.table}/${row.sys_id}`).sort(), [
    `sys_app/${APP_ID}`,
    `sys_dictionary/${NOTE_UPLOAD}`,
    `sys_dictionary/${COLLECTION_UPLOAD}`,
  ].sort());
  assert.deepEqual(created.data.changes, []);
  assert.deepEqual(created.data.problems, []);
  assert.deepEqual(fresh.writes(), [], 'a create plan writes nothing');

  const unconfirmed = await fixture(t);
  const refused = await unconfirmed.run(['app', 'deploy', '--dir', root]);
  assert.equal(refused.exit, 1, refused.stdout + refused.stderr);
  assert.equal(refused.envelope.code, 'confirmation_required');
  assert.deepEqual(unconfirmed.requests, [], 'an unconfirmed deploy makes no request');

  const deployed = await live.run(['app', 'deploy', '--dir', root, '--yes'], { setupApp: fastDeploy });
  assert.equal(deployed.exit, 0, deployed.stdout + deployed.stderr);
  assert.equal(deployed.envelope.ok, true);
  assert.deepEqual(deployed.data.records, { verified: 2, total: 2 });
  assert.deepEqual([...deployed.data.matched_by_key].sort(), MATCHED_BY_KEY);

  const queries = live.requests
    .filter(req => req.method === 'GET' && req.pathname === '/api/now/table/sys_dictionary')
    .map(req => req.query);
  for (const expected of [
    `sys_id=${NOTE_UPLOAD}`,
    `name=${TABLE}^element=note`,
    `sys_id=${COLLECTION_UPLOAD}`,
    `name=${TABLE}^elementISEMPTY`,
  ]) assert.ok(queries.includes(expected), `missing table read ${expected}`);
});

test('duplicate dictionary natural-key rows are refused by plan and deploy', async t => {
  const root = writeDictionaryProject(t);
  const duplicate = { ...COLLECTION_FIELDS, sys_id: 'e'.repeat(32), sys_scope: APP_ID };
  const mock = await fixture(t, { dictionaryRows: [...actualRows(), duplicate] });

  const plan = await mock.run(['app', 'deploy', '--dir', root, '--plan']);
  assert.equal(plan.exit, 1, plan.stdout + plan.stderr);
  assert.deepEqual(plan.data.problems, [
    `sys_dictionary/${COLLECTION_UPLOAD}: the instance holds 2 rows for name=${TABLE}^elementISEMPTY; `
      + 'the deploy\'s readback requires exactly one',
  ]);
  assert.equal(plan.data.adds.some(row => row.sys_id === COLLECTION_UPLOAD), false);
  assert.equal(plan.data.changes.length, 0);
  assert.equal((plan.data.matched_by_key ?? []).some(line => line.includes(COLLECTION_UPLOAD)), false);
  assert.deepEqual(mock.writes(), [], 'the refused preview writes nothing');

  const deployed = await mock.run(['app', 'deploy', '--dir', root, '--yes'], { setupApp: fastDeploy });
  assert.equal(deployed.exit, 1, deployed.stdout + deployed.stderr);
  assert.equal(deployed.envelope.ok, false);
  assert.equal(deployed.envelope.code, 'api_error');
  assert.match(deployed.envelope.error,
    new RegExp(`sys_dictionary/${COLLECTION_UPLOAD}: expected exactly one record, the instance returned 2 `
      + `\\(none by sys_id, 2 for name=${TABLE}\\^elementISEMPTY\\)`));
});

test('a matched dictionary row still fails on scope, attributes, type or default differences', async t => {
  const root = writeDictionaryProject(t);
  const scenarios = [
    {
      label: 'unrelated scope',
      actual: COLLECTION_ACTUAL,
      uploaded: COLLECTION_UPLOAD,
      field: 'sys_scope',
      patch: { sys_scope: 'global' },
      planExit: 1,
      planDifference: { field: 'sys_scope', code: false, package_value: APP_ID, instance_value: 'global' },
      planProblem: `sys_dictionary/${COLLECTION_UPLOAD}: the row for name=${TABLE}^elementISEMPTY belongs to scope global on the instance, `
        + 'so the deploy\'s readback would fail on sys_scope.',
      deployMatch: new RegExp(`sys_dictionary/${COLLECTION_UPLOAD} sys_scope: uploaded "${APP_ID}", instance has "global"`),
    },
    {
      label: 'attributes',
      actual: NOTE_ACTUAL,
      uploaded: NOTE_UPLOAD,
      field: 'attributes',
      patch: { attributes: 'edge_encryption_enabled=true' },
      planExit: 0,
      planDifference: { field: 'attributes', code: false, package_value: '', instance_value: 'edge_encryption_enabled=true' },
      deployMatch: new RegExp(`sys_dictionary/${NOTE_UPLOAD} attributes: uploaded "", instance has "edge_encryption_enabled=true"`),
    },
    {
      label: 'internal type',
      actual: NOTE_ACTUAL,
      uploaded: NOTE_UPLOAD,
      field: 'internal_type',
      patch: { internal_type: 'integer' },
      planExit: 0,
      planDifference: { field: 'internal_type', code: false, package_value: 'string', instance_value: 'integer' },
      deployMatch: new RegExp(`sys_dictionary/${NOTE_UPLOAD} internal_type: uploaded "string", instance has "integer"`),
    },
    {
      label: 'default value',
      actual: NOTE_ACTUAL,
      uploaded: NOTE_UPLOAD,
      field: 'default_value',
      patch: { default_value: 'false' },
      planExit: 0,
      planDifference: { field: 'default_value', code: false, package_value: '', instance_value: 'false' },
      deployMatch: new RegExp(`sys_dictionary/${NOTE_UPLOAD} default_value: uploaded "", instance has "false"`),
    },
  ];

  for (const scenario of scenarios) {
    const rows = actualRows().map(row => (row.sys_id === scenario.actual ? { ...row, ...scenario.patch } : row));
    const mock = await fixture(t, { dictionaryRows: rows });

    const plan = await mock.run(['app', 'deploy', '--dir', root, '--plan']);
    assert.equal(plan.exit, scenario.planExit, `${scenario.label}: ${plan.stdout}${plan.stderr}`);
    assert.equal(plan.data.adds.some(row => row.sys_id === scenario.uploaded), false, `${scenario.label}: not an add`);
    const change = plan.data.changes.find(row => row.table === 'sys_dictionary' && row.sys_id === scenario.uploaded);
    assert.ok(change, `${scenario.label}: expected a change, got ${JSON.stringify(plan.data.changes)}`);
    assert.deepEqual(change.fields.find(field => field.field === scenario.field), scenario.planDifference,
      `${scenario.label}: change detail`);
    if (scenario.planProblem) assert.deepEqual(plan.data.problems, [scenario.planProblem]);
    else assert.deepEqual(plan.data.problems, []);
    assert.deepEqual(mock.writes(), [], `${scenario.label}: the preview writes nothing`);

    const deployed = await mock.run(['app', 'deploy', '--dir', root, '--yes'], { setupApp: fastDeploy });
    assert.equal(deployed.exit, 1, `${scenario.label}: ${deployed.stdout}${deployed.stderr}`);
    assert.equal(deployed.envelope.ok, false, scenario.label);
    assert.equal(deployed.envelope.code, 'api_error', scenario.label);
    assert.match(deployed.envelope.error, scenario.deployMatch, scenario.label);
  }
});

test('plan matched_by_key omits a keyed row whose reference field was not shown', async t => {
  const root = writeAppProject(t, {
    appYaml: `export default ${JSON.stringify({
      version: 1,
      app: { name: '1349 Identity Research', scope: SCOPE, sys_id: APP_ID, version: '1.0.0' },
      backend: 'package',
    }, null, 2)};\n`,
    records: {
      'sys_db_object/plain': {
        sys_id: DB_UPLOAD,
        table: 'sys_db_object',
        fields: { name: TABLE, super_class: 'task', label: 'Plain', active: 'true' },
      },
    },
  });
  const mock = await fixture(t, {
    dictionaryRows: [],
    dbObjectRows: [{
      sys_id: DB_ACTUAL, name: TABLE, super_class: 'task', label: 'Plain', active: 'true',
      sys_scope: APP_ID, sys_update_name: `sys_db_object_${DB_ACTUAL}`,
    }],
  });

  const plan = await mock.run(['app', 'deploy', '--dir', root, '--plan']);
  assert.equal(plan.exit, 0, plan.stdout + plan.stderr);
  assert.deepEqual(plan.data.problems, []);
  assert.deepEqual(plan.data.adds, []);
  assert.deepEqual(plan.data.changes, []);
  assert.ok(plan.data.unverified_fields.some(line => line.includes('super_class.name')), JSON.stringify(plan.data.unverified_fields));
  assert.equal((plan.data.matched_by_key ?? []).some(line => line.includes(DB_UPLOAD)), false,
    `a row with an unread reference must not be reported matched by key: ${JSON.stringify(plan.data.matched_by_key)}`);
  assert.deepEqual(mock.writes(), [], 'the preview writes nothing');
});

test('dictionary key reads preserve readback errors and invalid keys are never queried', async t => {
  const root = writeDictionaryProject(t);
  const keyQuery = `name=${TABLE}^element=note`;
  const mock = await fixture(t, {
    fail: { table: 'sys_dictionary', query: keyQuery, response: failure(403, 'ACL Restricted') },
  });

  const plan = await mock.run(['app', 'deploy', '--dir', root, '--plan']);
  assert.equal(plan.exit, 1, plan.stdout + plan.stderr);
  assert.equal(plan.data.problems.length, 1, JSON.stringify(plan.data.problems));
  assert.match(plan.data.problems[0],
    new RegExp(`sys_dictionary/${NOTE_UPLOAD}: the instance's row could not be read`));
  assert.match(plan.data.problems[0], /ACL Restricted|403/);
  assert.equal(plan.data.adds.some(row => row.sys_id === NOTE_UPLOAD), false, 'a failed read is not an add');
  assert.deepEqual(plan.data.changes, []);
  assert.deepEqual(mock.writes(), [], 'the failed preview writes nothing');

  const deployed = await mock.run(['app', 'deploy', '--dir', root, '--yes'], { setupApp: fastDeploy });
  assert.equal(deployed.exit, 1, deployed.stdout + deployed.stderr);
  assert.equal(deployed.envelope.ok, false);
  assert.equal(deployed.envelope.code, 'forbidden');
  assert.equal(deployed.envelope.status, 403);
  assert.match(deployed.envelope.error, /ACL Restricted|Access forbidden/);
  assert.doesNotMatch(deployed.envelope.error, /does not hold what was uploaded/);

  const invalidRoot = writeDictionaryProject(t, {
    note: { ...NOTE_FIELDS, element: 'note^sys_scope=global' },
  });
  const invalidMock = await fixture(t, {
    dictionaryRows: actualRows().filter(row => row.element === ''),
  });
  const invalidPlan = await invalidMock.run(['app', 'deploy', '--dir', invalidRoot, '--plan']);
  assert.equal(invalidPlan.exit, 0, invalidPlan.stdout + invalidPlan.stderr);
  assert.ok(invalidPlan.data.adds.some(row => row.table === 'sys_dictionary' && row.sys_id === NOTE_UPLOAD),
    JSON.stringify(invalidPlan.data.adds));
  assert.equal(invalidMock.requests.some(req =>
    req.method === 'GET'
    && req.pathname === '/api/now/table/sys_dictionary'
    && req.query.includes('element=note^')), false, 'an invalid element key is never queried');
  assert.deepEqual(invalidMock.writes(), [], 'the preview writes nothing');

  // A row already carrying the authored sys_id is the row, even with the wrong
  // natural key: it fails field comparison and never falls back to the key.
  const occupied = await fixture(t, {
    dictionaryRows: [
      { ...NOTE_FIELDS, element: 'other', sys_id: NOTE_UPLOAD, sys_scope: APP_ID },
      actualRows().find(row => row.element === ''),
    ],
  });
  const occupiedPlan = await occupied.run(['app', 'deploy', '--dir', root, '--plan']);
  const occupiedChange = occupiedPlan.data.changes.find(row => row.sys_id === NOTE_UPLOAD);
  assert.ok(occupiedChange, JSON.stringify(occupiedPlan.data.changes));
  assert.deepEqual(occupiedChange.fields.find(field => field.field === 'element'),
    { field: 'element', code: false, package_value: 'note', instance_value: 'other' });
  assert.equal((occupiedPlan.data.matched_by_key ?? []).some(line => line.includes(NOTE_UPLOAD)), false);
  const occupiedDeploy = await occupied.run(['app', 'deploy', '--dir', root, '--yes'], { setupApp: fastDeploy });
  assert.equal(occupiedDeploy.exit, 1, occupiedDeploy.stdout + occupiedDeploy.stderr);
  assert.match(occupiedDeploy.envelope.error,
    new RegExp(`sys_dictionary/${NOTE_UPLOAD} element: uploaded "note", instance has "other"`));
});
