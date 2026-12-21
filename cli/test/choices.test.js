// `jsn choices`: read a field's choices through the shared columns-show
// resolver, and change one with every safeguard a jsn write carries.
//
// These tests inject a fixture transport. The request log decides the safety
// claims: a refused or previewed write issues zero mutating requests, and the
// successful path reads the row back from the transport it just wrote to.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { choicesCmd } from '../src/commands/choices.js';
import { CHOICE_FIELDS_WITH_ID, CHOICE_LIMIT } from '../src/choices.js';
import { mutationPaths } from '../src/capabilities.js';
import { isMutationCommand } from '../src/mutations.js';

const TASK = 'a'.repeat(32), INCIDENT = 'b'.repeat(32), PRIORITY = 'c'.repeat(32);
const APP = 'e'.repeat(32), OTHER_APP = 'f'.repeat(32);
const ref = (value, display_value = value) => ({ value, display_value });
const raw = (value) => String((value && typeof value === 'object' ? value.value : value) ?? '');

const DICTIONARY = {
  sys_id: ref(PRIORITY), sys_class_name: ref('sys_dictionary', 'Dictionary Entry'),
  name: ref('task'), element: ref('priority'), choice: ref('1', 'Dropdown'),
  choice_table: ref(''), choice_field: ref(''), sys_scope: ref(APP, 'My App'),
};

const choice = (name, value, extra = {}) => ({
  sys_id: `${name === 'task' ? '1' : '2'}${value}${'0'.repeat(29)}`, name, element: 'priority',
  value, label: `Label ${value}`, sequence: value, dependent_value: '', inactive: 'false', ...extra,
});

const HIERARCHY = {
  'sys_db_object?name=incident': [{ sys_id: ref(INCIDENT), name: ref('incident'), label: ref('Incident'), super_class: ref(TASK, 'Task') }],
  [`sys_db_object?sys_id=${TASK}`]: [{ sys_id: ref(TASK), name: ref('task'), label: ref('Task'), super_class: ref('') }],
  'sys_db_object?name=task': [{ sys_id: ref(TASK), name: ref('task'), label: ref('Task'), super_class: ref('') }],
  'sys_dictionary?nameINincident,task^element=priority': [{ ...DICTIONARY }],
};

const CHOICE_QUERY = (name) => `name=${name}^element=priority^language=en^ORDERBYdependent_value^ORDERBYsequence`;

function fixture({ sets = {}, dictionary = DICTIONARY, deny = () => false, scope = null, applyWrites = true, readbackError = false } = {}) {
  const calls = [];
  const rows = new Map(Object.entries(sets).map(([name, list]) => [name, list.map((row) => ({ ...row }))]));
  const all = (name) => rows.get(name) || [];
  const chosen = (query) => {
    const name = query.match(/^name=([a-zA-Z0-9_]+)/)?.[1];
    const value = query.match(/\^value=([^^]*)/)?.[1];
    return all(name).filter((row) => value === undefined || row.value === value);
  };
  const written = () => calls.some((call) => call.method !== 'GET');
  const read = async (table, params) => {
    const query = params.get('sysparm_query');
    calls.push({ method: 'GET', table, query, fields: params.get('sysparm_fields'), limit: params.get('sysparm_limit') });
    if (deny(table)) throw Object.assign(new Error(`Forbidden: ${table}`), { status: 403 });
    if (table === 'sys_choice' && readbackError && written()) throw Object.assign(new Error('Forbidden: sys_choice'), { status: 403 });
    if (table === 'sys_choice') return structuredClone(chosen(query));
    if (table === 'sys_dictionary' && /^nameIN/.test(query)) {
      const names = query.slice('nameIN'.length).split('^element=')[0].split(',');
      return names.includes(raw(dictionary.name)) && query.endsWith('^element=priority') ? [structuredClone(dictionary)] : [];
    }
    if (table === 'sys_user') return [{ sys_id: ref('u'.repeat(32)), user_name: ref('abel.tuter'), name: ref('Abel') }];
    if (table === 'sys_user_preference') return scope ? [{ value: ref(scope.application) }] : [];
    return structuredClone({ ...HIERARCHY, [`sys_dictionary?nameINincident,task^element=priority`]: [dictionary] }[`${table}?${query}`] || []);
  };
  const sdk = {
    list: read,
    listStrict: read,
    get: async (table, id) => {
      calls.push({ method: 'GET', table, id });
      if (table === 'sys_scope') return { sys_id: ref(id), scope: id === APP ? 'x_current' : 'x_other' };
      return null;
    },
    create: async (table, body) => {
      calls.push({ method: 'POST', table, body });
      const row = { sys_id: '9'.repeat(32), inactive: 'false', dependent_value: '', sequence: '0', ...body };
      if (applyWrites) rows.set(body.name, [...all(body.name), row]);
      return { ...row };
    },
    update: async (table, id, body) => {
      calls.push({ method: 'PUT', table, id, body });
      if (applyWrites) {
        for (const list of rows.values()) {
          const row = list.find((candidate) => candidate.sys_id === id);
          if (row) Object.assign(row, body);
        }
      }
      return { sys_id: id, ...body };
    },
    delete: async (table, id) => {
      calls.push({ method: 'DELETE', table, id });
      if (applyWrites) for (const [name, list] of rows) rows.set(name, list.filter((row) => row.sys_id !== id));
    },
  };
  return { calls, sdk };
}

function commands() {
  const list = [];
  const yargs = { command: (definition) => { list.push(definition); return yargs; }, epilogue: () => yargs };
  choicesCmd((handler) => handler).builder(yargs);
  return list;
}

const command = (path) => {
  const found = commands().find((definition) => definition.command.startsWith(`${path} `));
  assert.ok(found, `choices exposes ${path}`);
  return found;
};

async function run(path, argv, fixtureOptions) {
  const { calls, sdk } = fixture(fixtureOptions);
  const results = [];
  const app = {
    sdk,
    mutationContext: null,
    output: { getFormat: () => 'json' },
    requireInstance() {},
    getEffectiveInstance: () => 'https://fixture.invalid',
    ok: (data, opts) => results.push({ data, opts }),
  };
  let error;
  try { await command(path).handler({ _: ['choices', path, argv.table, argv.field, ...(argv.value ? [argv.value] : [])], ...argv }, app); }
  catch (err) { error = err; }
  return { calls, results, error, data: results[0]?.data, opts: results[0]?.opts };
}

const writes = (calls) => calls.filter((call) => call.method !== 'GET');

describe('jsn choices list', () => {
  it('marks the owned and inherited sets, names each update name, and writes nothing', async () => {
    const { calls, data, error } = await run('list', { table: 'incident', field: 'priority' }, {
      sets: { incident: [], task: [choice('task', '1'), choice('task', '5', { label: 'Planning', inactive: 'true' })] },
    });
    assert.equal(error, undefined);
    assert.equal(data.column, 'task.priority');
    assert.equal(data.source, 'task');
    assert.deepEqual(data.searched, ['incident', 'task']);
    assert.deepEqual(data.update_names, { incident: 'sys_choice_incident_priority', task: 'sys_choice_task_priority' });
    assert.deepEqual(data.sets.map((set) => [set.name, set.owned, set.inherited, set.active]), [
      ['incident', true, false, false], ['task', false, true, true]]);
    assert.deepEqual(data.sets[1].choices.map((row) => [row.value, row.label, row.inactive]), [
      ['1', 'Label 1', false], ['5', 'Planning', true]]);
    assert.deepEqual(writes(calls), []);
    assert.deepEqual(calls.filter((call) => call.table === 'sys_choice').map((call) => call.query),
      [CHOICE_QUERY('incident'), CHOICE_QUERY('task')]);
    assert.ok(calls.filter((call) => call.table === 'sys_choice').every((call) => call.fields === CHOICE_FIELDS_WITH_ID));
  });

  it('reports the most specific active set as the effective source when a parent also has active choices', async () => {
    const { data, error, calls } = await run('list', { table: 'incident', field: 'priority' }, {
      sets: { incident: [choice('incident', '1')], task: [choice('task', '2')] },
    });
    assert.equal(error, undefined);
    assert.equal(data.source, 'incident');
    assert.equal(data.searched.join(','), 'incident,task');
    assert.deepEqual(data.sets.map((set) => [set.name, set.active]), [['incident', true], ['task', true]]);
    assert.deepEqual(writes(calls), []);
  });

  it('reports a denied read as unavailable rather than as no choices', async () => {
    const { data, error, calls } = await run('list', { table: 'incident', field: 'priority' }, {
      sets: { task: [choice('task', '1')] }, deny: (table) => table === 'sys_choice',
    });
    assert.equal(error, undefined);
    assert.match(data.error, /Forbidden: sys_choice/);
    assert.equal(data.source, null);
    assert.equal(data.sets[0].error, 'Forbidden: sys_choice');
    assert.deepEqual(writes(calls), []);
  });

  it('refuses an unknown table or column before reading choices', async () => {
    const missing = await run('list', { table: 'incident', field: 'nope' }, {});
    assert.equal(missing.error.code, 'not_found');
    assert.ok(!missing.calls.some((call) => call.table === 'sys_choice'));
  });

  it('names the choice table instead of reading sys_choice when the field defers to one', async () => {
    const { error, calls } = await run('list', { table: 'incident', field: 'priority' }, {
      dictionary: { ...DICTIONARY, choice_table: ref('cmdb_ci_service'), choice_field: ref('used_for') },
    });
    assert.equal(error.code, 'usage_error');
    assert.match(error.hint, /jsn choices list cmdb_ci_service used_for/);
    assert.ok(!calls.some((call) => call.table === 'sys_choice'));
  });
});

describe('jsn choices update', () => {
  const leased = () => ({ sets: { incident: [], task: [choice('task', '1'), choice('task', '5', { label: 'Planning' })] } });

  it('refuses to edit an inherited choice without naming its set, and writes nothing', async () => {
    const { error, calls } = await run('update', { table: 'incident', field: 'priority', value: '5', label: 'X', yes: true }, leased());
    assert.equal(error.code, 'usage_error');
    assert.match(error.message, /inherits this choice from task/);
    assert.match(error.hint, /--set task/);
    assert.deepEqual(writes(calls), []);
  });

  it('refuses a value defined on more than one set instead of guessing', async () => {
    const { error, calls } = await run('update', { table: 'incident', field: 'priority', value: '3', label: 'X', yes: true }, {
      sets: { incident: [choice('incident', '3')], task: [choice('task', '3')] },
    });
    assert.equal(error.code, 'usage_error');
    assert.match(error.message, /more than one choice set: incident, task/);
    assert.deepEqual(writes(calls), []);
  });

  it('previews without --yes, naming the set, update name and rerun, and writes nothing', async () => {
    const { data, error, calls } = await run('update', { table: 'task', field: 'priority', value: '5', label: 'Planning+' }, {
      sets: { task: [choice('task', '5', { label: 'Planning' })] },
    });
    assert.equal(error, undefined);
    assert.equal(data.dry_run, true);
    assert.deepEqual(data.write, { label: 'Planning+' });
    assert.equal(data.choice_set.name, 'task');
    assert.equal(data.choice_set.update_name, 'sys_choice_task_priority');
    assert.match(data.rerun.join(' '), /jsn choices update task priority 5 --label Planning\+ --yes/);
    assert.deepEqual(writes(calls), []);
  });

  it('writes with --yes and reads the row back', async () => {
    const { data, error, calls } = await run('update', { table: 'task', field: 'priority', value: '5', label: 'Planning+', sequence: 500, yes: true }, {
      sets: { task: [choice('task', '5', { label: 'Planning' })] },
    });
    assert.equal(error, undefined);
    assert.deepEqual(writes(calls), [{ method: 'PUT', table: 'sys_choice', id: choice('task', '5').sys_id, body: { label: 'Planning+', sequence: '500' } }]);
    assert.deepEqual(data.readback.map((row) => [row.value, row.label, row.sequence]), [['5', 'Planning+', '500']]);
    assert.equal(data.verified, true);
    const readback = calls.filter((call) => call.method === 'GET' && call.table === 'sys_choice' && call.query.includes('^value=5')).at(-1);
    assert.equal(readback.query, 'name=task^element=priority^language=en^value=5');
  });

  it('reports a read-back that disagrees and exits 1', async () => {
    const before = process.exitCode;
    try {
      const { data, calls } = await run('update', { table: 'task', field: 'priority', value: '5', label: 'Planning+', yes: true }, {
        sets: { task: [choice('task', '5', { label: 'Planning' })] }, applyWrites: false,
      });
      assert.equal(writes(calls).length, 1, 'the write was attempted');
      assert.equal(data.verified, false);
      assert.deepEqual(data.readback.map((row) => row.label), ['Planning']);
      assert.equal(process.exitCode, 1);
    } finally { process.exitCode = before; }
  });

  it('reports a read-back that cannot be read as unverified, not as success', async () => {
    const before = process.exitCode;
    try {
      const { data } = await run('update', { table: 'task', field: 'priority', value: '5', label: 'Planning+', yes: true }, {
        sets: { task: [choice('task', '5', { label: 'Planning' })] }, readbackError: true,
      });
      assert.equal(data.verified, false);
      assert.match(data.verification_error, /Forbidden: sys_choice/);
      assert.equal(process.exitCode, 1);
    } finally { process.exitCode = before; }
  });

  it('writes nothing when the requested values already match, and reactivates with --no-inactive', async () => {
    const { data, calls } = await run('update', { table: 'task', field: 'priority', value: '5', label: 'Planning', yes: true }, {
      sets: { task: [choice('task', '5', { label: 'Planning' })] },
    });
    assert.equal(data.already, true);
    assert.deepEqual(writes(calls), []);

    // --no-inactive reactivates
    const { data: reactivated, calls: reactivating } = await run('update', { table: 'task', field: 'priority', value: '5', inactive: false, yes: true }, {
      sets: { task: [choice('task', '5', { inactive: 'true' })] },
    });
    assert.deepEqual(writes(reactivating)[0].body, { inactive: 'false' });
    assert.equal(reactivated.readback[0].inactive, false);
  });

  it('reports the verified update set the write landed in', async () => {
    const { calls, results } = await (async () => {
      const built = fixture({ sets: { task: [choice('task', '5')] } });
      const results = [];
      const app = {
        sdk: built.sdk,
        mutationContext: { verified: true, update_set: { sys_id: 'd'.repeat(32), name: 'My Feature' } },
        output: { getFormat: () => 'json' }, requireInstance() {},
        ok: (data, opts) => results.push({ data, opts }),
      };
      await command('update').handler({ _: ['choices', 'update', 'task', 'priority', '5'], table: 'task', field: 'priority', value: '5', label: 'New', yes: true }, app);
      return { ...built, results };
    })();
    assert.deepEqual(results[0].data.update_set, { name: 'My Feature', sys_id: 'd'.repeat(32) });
    assert.ok(writes(calls).length === 1);
  });

  it('refuses a change to a dictionary row in another scope, with no write', async () => {
    const { error, calls } = await run('update', { table: 'task', field: 'priority', value: '5', label: 'X', yes: true }, {
      sets: { task: [choice('task', '5')] },
      dictionary: { ...DICTIONARY, sys_scope: ref(OTHER_APP, 'Other App') },
      scope: { application: APP },
    });
    assert.match(error.message, /record is in scope 'x_other', but your current scope is 'x_current'/);
    assert.deepEqual(writes(calls), []);
  });

  it('refuses an update when a set was truncated and a second matching row could be hidden', async () => {
    const rows = Array.from({ length: CHOICE_LIMIT }, (_, index) => choice('task', `v${index}`, { label: `Label v${index}` }));
    rows[0] = choice('task', '5', { label: 'Five' });
    rows.push(choice('task', '5', { label: 'Five duplicate' }));
    const { error, calls } = await run('update', { table: 'task', field: 'priority', value: '5', label: 'X', yes: true }, {
      sets: { task: rows },
    });
    assert.equal(error.code, 'usage_error');
    assert.match(error.message, /task\.priority has more than the 100 choice rows jsn reads/);
    assert.match(error.hint, /jsn records list --table sys_choice/);
    assert.deepEqual(writes(calls), []);
  });

  it('writes in a non-Global scope when the raw dictionary sys_scope is a sys_id', async () => {
    const { data, error, calls } = await run('update', { table: 'task', field: 'priority', value: '5', label: 'Planning+', yes: true }, {
      sets: { task: [choice('task', '5', { label: 'Planning' })] },
      dictionary: { ...DICTIONARY, sys_scope: APP },
      scope: { application: APP },
    });
    assert.equal(error, undefined);
    assert.deepEqual(writes(calls).map((call) => call.method), ['PUT']);
    assert.equal(data.verified, true);
  });

  it('still refuses a raw sys_scope that resolves to another scope, with no write', async () => {
    const { error, calls } = await run('update', { table: 'task', field: 'priority', value: '5', label: 'X', yes: true }, {
      sets: { task: [choice('task', '5')] },
      dictionary: { ...DICTIONARY, sys_scope: OTHER_APP },
      scope: { application: APP },
    });
    assert.match(error.message, /record is in scope 'x_other', but your current scope is 'x_current'/);
    assert.deepEqual(writes(calls), []);
  });

  it('rejects a malformed request before any request at all', async () => {
    for (const argv of [
      { table: 'task', field: 'priority', value: '5', label: 'X', sequence: 'not-a-number' },
      { table: 'task', field: 'priority', value: '5', label: '   ' },
      { table: 'task', field: 'priority', value: '5' },
      { table: 'task', field: 'priority', value: 'a^b', label: 'X' },
    ]) {
      const { error, calls } = await run('update', { ...argv, yes: true }, { sets: { task: [] } });
      assert.equal(error.code, 'usage_error', JSON.stringify(argv));
      assert.deepEqual(calls, [], `${JSON.stringify(argv)} sent a request`);
    }
  });
});

describe('jsn choices create', () => {
  it('previews without --yes and refuses to choose a set silently when the field inherits', async () => {
    const preview = await run('create', { table: 'task', field: 'priority', value: '9', label: 'Nine', sequence: 900 }, {
      sets: { task: [choice('task', '1')] },
    });
    assert.equal(preview.data.dry_run, true);
    assert.deepEqual(preview.data.write, { name: 'task', element: 'priority', value: '9', label: 'Nine', language: 'en', sequence: '900' });
    assert.deepEqual(writes(preview.calls), []);

    const inherited = await run('create', { table: 'incident', field: 'priority', value: '9', label: 'Nine', yes: true }, {
      sets: { incident: [], task: [choice('task', '1')] },
    });
    assert.equal(inherited.error.code, 'usage_error');
    assert.match(inherited.error.message, /inherits its choices from task/);
    assert.match(inherited.error.hint, /--set task/);
    assert.deepEqual(writes(inherited.calls), []);
  });

  it('writes with --yes on an owned set and reads the new row back', async () => {
    const { data, error, calls } = await run('create', { table: 'task', field: 'priority', value: '9', label: 'Nine', sequence: 900, yes: true }, {
      sets: { task: [choice('task', '1')] },
    });
    assert.equal(error, undefined);
    assert.deepEqual(writes(calls), [{ method: 'POST', table: 'sys_choice',
      body: { name: 'task', element: 'priority', value: '9', label: 'Nine', language: 'en', sequence: '900' } }]);
    assert.deepEqual(data.readback.map((row) => [row.value, row.label, row.sequence]), [['9', 'Nine', '900']]);
    assert.equal(data.verified, true);
    assert.equal(data.choice_set.update_name, 'sys_choice_task_priority');
  });

  it('adds to the named inherited set when --set names it', async () => {
    const { data, calls } = await run('create', { table: 'incident', field: 'priority', value: '9', label: 'Nine', set: 'task', yes: true }, {
      sets: { incident: [], task: [choice('task', '1')] },
    });
    assert.deepEqual(writes(calls)[0].body.name, 'task');
    assert.equal(data.choice_set.inherited, true);
    assert.equal(data.choice_set.update_name, 'sys_choice_task_priority');
  });

  it('refuses a duplicate value and a set outside the hierarchy, with no write', async () => {
    const duplicate = await run('create', { table: 'task', field: 'priority', value: '1', label: 'One', yes: true }, {
      sets: { task: [choice('task', '1')] },
    });
    assert.match(duplicate.error.message, /already has a choice with value "1"/);
    assert.deepEqual(writes(duplicate.calls), []);

    const outside = await run('create', { table: 'task', field: 'priority', value: '9', label: 'Nine', set: 'problem', yes: true }, {
      sets: { task: [choice('task', '1')] },
    });
    assert.match(outside.error.message, /not in this field's choice hierarchy/);
    assert.deepEqual(writes(outside.calls), []);
  });

  it('adds to the owned set when the table and its parent both have active choices', async () => {
    const { data, error, calls } = await run('create', { table: 'incident', field: 'priority', value: '9', label: 'Nine', yes: true }, {
      sets: { incident: [choice('incident', '1')], task: [choice('task', '2')] },
    });
    assert.equal(error, undefined);
    assert.equal(data.choice_set.name, 'incident');
    assert.equal(data.choice_set.inherited, false);
    assert.deepEqual(writes(calls).map((call) => call.body.name), ['incident']);
    assert.equal(data.verified, true);
  });

  it('refuses a create when the target set was truncated, with no write', async () => {
    const rows = Array.from({ length: CHOICE_LIMIT }, (_, index) => choice('task', `v${index}`, { label: `Label v${index}` }));
    rows.push(choice('task', 'hidden', { label: 'Hidden duplicate' }));
    const { error, calls } = await run('create', { table: 'task', field: 'priority', value: 'hidden', label: 'Hidden', yes: true }, {
      sets: { task: rows },
    });
    assert.equal(error.code, 'usage_error');
    assert.match(error.message, /task\.priority has more than the 100 choice rows jsn reads/);
    assert.deepEqual(writes(calls), []);
  });
});

describe('jsn choices delete', () => {
  it('previews without --yes and writes nothing, then deletes with --yes and proves the row is gone by reading it back', async () => {
    const preview = await run('delete', { table: 'task', field: 'priority', value: '5' }, {
      sets: { task: [choice('task', '5')] },
    });
    assert.equal(preview.data.dry_run, true);
    assert.equal(preview.data.choice_set.update_name, 'sys_choice_task_priority');
    assert.deepEqual(writes(preview.calls), []);

    const { data, error, calls } = await run('delete', { table: 'task', field: 'priority', value: '5', yes: true }, {
      sets: { task: [choice('task', '5')] },
    });
    assert.equal(error, undefined);
    assert.deepEqual(writes(calls), [{ method: 'DELETE', table: 'sys_choice', id: choice('task', '5').sys_id }]);
    assert.deepEqual(data.readback, []);
    assert.equal(data.verified, true);
  });

  it('refuses an inherited delete without --set', async () => {
    const { error, calls } = await run('delete', { table: 'incident', field: 'priority', value: '5', yes: true }, {
      sets: { incident: [], task: [choice('task', '5')] },
    });
    assert.match(error.message, /inherits this choice from task/);
    assert.deepEqual(writes(calls), []);
  });
});

describe('jsn choices write classification', () => {
  it('registers create, update and delete as mutations so read-only profiles refuse them', () => {
    const paths = mutationPaths().map((path) => path.join(' '));
    for (const path of ['choices create', 'choices update', 'choices delete']) assert.ok(paths.includes(path), `${path} is not a declared mutation`);
    assert.equal(isMutationCommand({ _: ['choices', 'list', 'incident', 'priority'] }), false);
  });
});
