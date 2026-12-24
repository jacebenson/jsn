import { it, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as helpers from '../src/helpers.js';
import { declareCapabilities } from '../src/capabilities.js';
import { createYamlWorkflowMock, IDS, json, text } from './helpers/yaml-workflow-mock.js';
mock.module('../src/helpers.js', { namedExports: { ...helpers, canUsePicker: app => !!app.interactive } });
const { forceConfirms, guardMutationContext, needsMutationContext } = await import('../src/mutation-context.js');
declareCapabilities('fixture', { mutationSubcommands: ['create', 'delete'] });
const scopeId = 'a'.repeat(32), setId = 'b'.repeat(32);
function fixture({ scope = 'global', name = 'Default', application = scopeId, state = 'in progress', missingScope = false } = {}) {
  const calls = [];
  const app = { config: {}, session: { profileName: 'p' }, sdk: {
    baseURL: 'https://fixture.invalid',
    list: async (table, params) => {
      calls.push(table);
      if (table === 'sys_user') return [{ sys_id: 'user', user_name: 'fixture' }];
      if (table === 'sys_scope') return [{ sys_id: scopeId, scope }];
      if (table === 'sys_update_set') return [{ sys_id: setId, name }];
      if (params.get('sysparm_query').includes('apps.current_app')) return missingScope ? [] : [{ value: scopeId, user: 'user' }];
      return [{ value: setId, user: 'user' }];
    },
    get: async table => table === 'sys_scope' ? { scope } : { name, application, state },
    request: async endpoint => ({ result: { current: endpoint.endsWith('/application') ? scopeId : { sysId: setId } } }),
  } };
  return { app, calls };
}
const argv = { _: ['fixture', 'create'], expectScope: scopeId, expectUpdateSet: setId };
it('requires informed Global+Default approval even with independent expectations', async () => {
  const { app } = fixture();
  await assert.rejects(guardMutationContext(app, argv), error => {
    assert.equal(error.code, 'confirmation_required'); assert.equal(error.context.approval_required, true); return true;
  });
});
it('interactive Global+Default approval continues; declining refuses', async () => {
  const { app } = fixture(); app.interactive = true;
  await assert.rejects(guardMutationContext(app, argv, { ask: async () => false }), { code: 'confirmation_required' });
  assert.equal((await guardMutationContext(app, argv, { ask: async () => true })).approved, true);
});
it('force approves only verified Global+Default with supplied intent', async () => {
  const { app } = fixture();
  assert.equal((await guardMutationContext(app, { ...argv, force: true })).approved, true);
  await assert.rejects(guardMutationContext(app, { _: argv._, force: true }), /require intended/);
});
it('interactive missing intent requires confirmation of fresh named context', async () => {
  const { app } = fixture({ name: 'Feature' }); app.interactive = true;
  let asked = false;
  const context = await guardMutationContext(app, { _: argv._ }, { ask: async question => { asked = true; assert.equal(question.default, false); return true; } });
  assert.equal(asked, true); assert.equal(context.verified, true);
});
it('named context with explicit intent does not ask an unnecessary question', async () => {
  const { app } = fixture({ name: 'Feature' }); app.interactive = true;
  assert.equal((await guardMutationContext(app, argv, { ask: async () => assert.fail('unnecessary prompt') })).approval_required, false);
});
it('refuses unknown, mismatched or incomplete context with force', async () => {
  for (const settings of [{ missingScope: true }, { application: 'other' }, { state: 'complete' }, { state: '' }]) {
    const { app } = fixture(settings);
    await assert.rejects(guardMutationContext(app, { ...argv, force: true }), { code: 'usage_error' }, JSON.stringify(settings));
  }
});
it('context management and runtime operation metadata exemptions are deliberate', async () => {
  // Force Kill is its own decision: --force never sends a kill that --yes did not confirm.
  await import('../src/command-families.js');
  for (const [words, yes] of [[['transactions', 'kill'], undefined], [['choices', 'delete'], true]]) {
    const argv = { _: words, force: true }; forceConfirms(argv); assert.equal(argv.yes, yes, words.join(' '));
  }
  await import('../src/commands/updatesets.js'); await import('../src/commands/scopes.js'); await import('../src/commands/rest.js');
  for (const path of [['updatesets', 'create'], ['updatesets', 'set'], ['scopes', 'set']]) assert.equal(needsMutationContext({ _: path }), false);
  assert.equal(needsMutationContext({ _: ['scopes', 'create'] }), true);
  assert.equal(needsMutationContext({ _: ['rest'], method: 'GET' }), false);
  assert.equal(needsMutationContext({ _: ['rest'], method: 'POST' }), true);
});
it('a command that is itself the write needs the flags on every run but its declared reads, and its page names those runs', async t => {
  declareCapabilities('readonly-probe', { mutationSubcommands: [''], mutationContextReadOnlyFlags: ['sandbox'] });
  assert.equal(needsMutationContext({ _: ['readonly-probe'], sandbox: true }), false);
  // The exemption is the declared flag's exact truthiness, not a truthy-ish value.
  assert.equal(needsMutationContext({ _: ['readonly-probe'], sandbox: false }), true);
  assert.equal(needsMutationContext({ _: ['readonly-probe'] }), true);
  assert.equal(needsMutationContext({ _: ['readonly-probe'], sandbox: 'yes' }), true);
  const [execution, recorded, progress] = ['1', '2', '3'].map(digit => digit.repeat(32));
  const signedIn = { instance_url: 'https://fixture.invalid', auth_method: 'basic', username: 'fixture' };
  const mock = await createYamlWorkflowMock(t, {
    profiles: { fixture: signedIn, locked: { ...signedIn, read_only: true }, unset: { auth_method: 'basic' } },
    tables: {
      sys_script_execution_history: [{ sys_id: execution, rollback_context: recorded }],
      sys_rollback_context: [{ sys_id: recorded, number: 'BAK1', state: 'recorded', type: 'scripts_bg' }],
      sys_user_has_role: [{ sys_id: '4'.repeat(32), user: IDS.user, 'role.name': 'admin' }],
      sys_execution_tracker: [{ sys_id: progress, state: '2' }],
    },
    route: req => {
      if (req.pathname === '/api/now/stats/sys_rollback_sequence') return json({ result: [{ groupby_fields: [{ field: 'target_class_name', value: 'incident' }, { field: 'operation', value: 'UPDATE' }], stats: { count: '1' } }] });
      if (req.pathname !== '/xmlhttp.do') return undefined;
      mock.table('sys_rollback_context')[0].state = 'rolled_back';
      return text(`<xml answer="${progress}"/>`);
    },
  });
  const page = async words => {
    let text = '';
    const write = t.mock.method(process.stdout, 'write', chunk => { text += chunk; return true; });
    try { await mock.run([...words, '--help']); } finally { write.mock.restore(); }
    return text;
  };
  for (const [words, note, refused] of [
    [['rest'], 'Every noninteractive POST, PUT, PATCH or DELETE needs', ['POST', 'PUT', 'PATCH', 'DELETE'].map(method => ['/api/x_fixture/stock/run', '-X', method])],
    // --sandbox needs neither flag, but it prints nothing: naming it here would offer it as the way to run a script without them.
    [['eval'], 'Every noninteractive run needs', [['--script', 'gs.print(1)']]],
    // Its preview is a read. --force counts as a write, as --yes does, and half the intent is not enough.
    [['eval', 'rollback'], 'Every noninteractive run with --yes needs', [[execution, '--yes'], [execution, '--force'], [execution, '--yes', '--expect-scope', 'global']]],
    [['graphql'], 'Every noninteractive run needs', [['{ GlideRecord_Query { incident { _rowCount } } }']]],
    // Any other page is about its customization writes: a table that is not sys_metadata needs neither flag.
    [['records', 'create'], 'Noninteractive customization writes need', []],
  ]) {
    assert.ok((await page(words)).includes(`\n\n${note} --expect-scope and --expect-update-set.\njsn selects both first and leaves them selected.\n--force does not replace either flag.\n\n`), `${words.join(' ')} --help says: ${note}`);
    for (const args of refused) assert.equal((await mock.run([...words, ...args])).envelope.error, 'Noninteractive customization writes require intended scope and update set.', [...words, ...args].join(' '));
  }
  for (const profile of ['fixture', 'locked']) {
    const preview = await mock.run(['eval', 'rollback', execution], { profile });
    assert.deepEqual([preview.exit, preview.data?.rolled_back, preview.data?.total], [0, false, 1], `${profile}: ${preview.stdout}`);
  }
  for (const flag of ['--yes', '--force']) {
    const printed = [];
    const stdout = t.mock.method(process.stdout, 'write', chunk => printed.push(chunk)), exit = t.mock.method(process, 'exit', code => { throw new Error(`exit ${code}`); });
    await assert.rejects(mock.run(['eval', 'rollback', execution, flag], { profile: 'locked' }), { message: 'exit 1' }).finally(() => { stdout.mock.restore(); exit.mock.restore(); });
    assert.equal(JSON.parse(printed.join('')).code, 'read_only', flag);
  }
  assert.match((await mock.run(['eval', 'rollback', execution], { profile: 'unset' })).envelope.error, /^Instance URL required/);
  assert.deepEqual(mock.writes(), []);
  const done = await mock.run(['eval', 'rollback', execution, '--yes', '--expect-scope', 'global', '--expect-update-set', 'Fixture Set']);
  assert.deepEqual([done.data?.rolled_back, mock.writes().map(req => req.searchParams.get('sysparm_processor'))], [true, ['AJAXRollbackWorker']], `with both flags it runs: ${done.stdout}`);
  assert.equal((await mock.run(['rest', '/api/now/table/sys_scope'])).exit, 0, 'a GET needs neither flag');
  assert.equal(needsMutationContext({ _: ['eval'], sandbox: true }), false);
});
// The missing-intent refusal names the selection a retry would have to match, from one bounded read, and never adopts it.
const SELECTION_QUERY = "sys_id=javascript:gs.getPreference('sys_update_set')";
const GENERIC_HINT = 'Supply --expect-scope and --expect-update-set from the task; when another scope or update set is selected, the write selects the named pair first and leaves it selected. --force never overrides missing or mismatched intent.';
function selectionFixture(reply) {
  const calls = [];
  const record = (method, args) => { calls.push({ method, args }); };
  const sdk = { baseURL: 'https://fixture.invalid',
    listStrict: async (table, params, opts) => { record('listStrict', [table, Object.fromEntries(params), opts]); return reply(); },
    list: async (...args) => { record('list', args); return []; }, get: async (...args) => { record('get', args); return null; },
    request: async (...args) => { record('request', args); return {}; },
    create: async (...args) => record('create', args), update: async (...args) => record('update', args), delete: async (...args) => record('delete', args) };
  return { app: { config: {}, session: { profileName: 'p' }, sdk }, calls };
}
const missingIntent = { _: ['fixture', 'create'] };
it('a noninteractive write with no intent names the current selection and the exact flags, and reads once and writes nothing', async () => {
  for (const extra of [{}, { force: true }]) {
    const { app, calls } = selectionFixture(() => [{ name: 'snbench lane 1', state: 'in progress', 'application.scope': 'global' }]);
    await assert.rejects(guardMutationContext(app, { ...missingIntent, ...extra }), error => {
      assert.equal(error.code, 'usage_error');
      assert.equal(error.message, 'Noninteractive customization writes require intended scope and update set.');
      assert.equal(error.hint, `Current selection: scope global, update set "snbench lane 1". If the task intends that selection, rerun with --expect-scope global --expect-update-set 'snbench lane 1'. ${GENERIC_HINT}`);
      return true;
    });
    assert.deepEqual(calls, [{ method: 'listStrict', args: ['sys_update_set',
      { sysparm_query: SELECTION_QUERY, sysparm_limit: '2', sysparm_fields: 'name,state,application.scope', sysparm_display_value: 'false' },
      { readOnly: true, timeout: 10000 }] }], JSON.stringify(extra));
  }
});
it('the selection is named without flags when it cannot capture, needs approval, or the task gave half its intent', async () => {
  for (const [row, args, named] of [
    [{ name: 'Old work', state: 'complete', 'application.scope': 'x_app' }, {}, 'scope x_app, update set "Old work" (complete), which cannot capture a write.'],
    [{ name: 'Default', state: 'in progress', 'application.scope': 'global' }, {}, 'scope global, update set "Default", which needs approval for each write.'],
    [{ name: 'Feature', state: 'in progress', 'application.scope': 'global' }, { expectScope: 'x_app' }, 'scope global, update set "Feature".'],
  ]) {
    const { app } = selectionFixture(() => [row]);
    await assert.rejects(guardMutationContext(app, { ...missingIntent, ...args }), { code: 'usage_error', hint: `Current selection: ${named} ${GENERIC_HINT}` });
  }
});
it('a script run with no intent points at the reads first, then says how to go ahead as a write, and writes nothing; a rollback refuses the --sandbox that would skip the check', async t => {
  await import('../src/command-families.js');
  const { app, calls } = selectionFixture(() => [{ name: 'snbench lane 1', state: 'in progress', 'application.scope': 'global' }]);
  await assert.rejects(guardMutationContext(app, { _: ['eval'], script: 'gs.nowNoTZ()' }), error => {
    assert.equal(error.message, 'Noninteractive customization writes require intended scope and update set.');
    assert.equal(error.hint, `Only reading? jsn records list and jsn records references read records, jsn flows executions gives each run's age on the instance's clock, and jsn platform time prints that clock; none runs a script. Current selection: scope global, update set "snbench lane 1". If the task intends that selection, rerun with --expect-scope global --expect-update-set 'snbench lane 1'. ${GENERIC_HINT}`);
    return true;
  });
  assert.deepEqual(calls.map(call => call.method), ['listStrict']);
  // eval's --sandbox writes nothing, so it needs no intent. Its rollback writes with or without it.
  const [execution, recorded, progress] = ['1', '2', '3'].map(digit => digit.repeat(32));
  const instance = await createYamlWorkflowMock(t, {
    tables: {
      sys_script_execution_history: [{ sys_id: execution, rollback_context: recorded }],
      sys_rollback_context: [{ sys_id: recorded, number: 'BAK1', state: 'recorded', type: 'scripts_bg' }],
      sys_user_has_role: [{ sys_id: '4'.repeat(32), user: IDS.user, 'role.name': 'admin' }],
      sys_execution_tracker: [{ sys_id: progress, state: '2' }],
    },
    route: req => {
      if (req.pathname === '/api/now/stats/sys_rollback_sequence') return json({ result: [{ groupby_fields: [{ field: 'target_class_name', value: 'incident' }, { field: 'operation', value: 'UPDATE' }], stats: { count: '1' } }] });
      if (req.pathname !== '/xmlhttp.do') return undefined;
      instance.table('sys_rollback_context')[0].state = 'rolled_back';
      return text(`<xml answer="${progress}"/>`);
    },
  });
  for (const args of [['rollback', execution, '--yes', '--sandbox'], ['--sandbox', 'rollback', execution, '--yes'], ['rollback', execution, '--yes', '--sandbox', '--expect-scope', 'global', '--expect-update-set', 'Not The Current Set']]) {
    const printed = [], exits = [];
    const stdout = t.mock.method(process.stdout, 'write', chunk => printed.push(chunk)), exit = t.mock.method(process, 'exit', code => { exits.push(code); throw new Error('exit'); });
    await assert.rejects(instance.run(['eval', ...args]), { message: 'exit' }, args.join(' ')).finally(() => { stdout.mock.restore(); exit.mock.restore(); });
    assert.deepEqual([JSON.parse(printed.join('')).error, exits], ['Unknown option: --sandbox. This command takes <execution>, --yes.', [2]]);
  }
  assert.deepEqual(instance.requests, [], 'refused before anything is sent');
  const done = await instance.run(['eval', 'rollback', execution, '--yes', '--expect-scope', 'global', '--expect-update-set', 'Fixture Set']);
  assert.equal(done.data?.rolled_back, true, done.stdout);
  assert.deepEqual(instance.writes().map(req => req.searchParams.get('sysparm_processor')), ['AJAXRollbackWorker'], 'this fixture can run a rollback, so the empty list above is the refusal');
});
it('when the selection cannot be read the refusal stays as before', async () => {
  for (const reply of [() => { throw new Error('HTTP 500'); }, () => [], () => [{ name: 'A', state: 'in progress', 'application.scope': 'global' }, { name: 'B', state: 'in progress', 'application.scope': 'global' }], () => [{ name: 'A', state: 'in progress' }], () => [{ state: 'in progress', 'application.scope': 'global' }]]) {
    const { app, calls } = selectionFixture(reply);
    await assert.rejects(guardMutationContext(app, missingIntent), { code: 'usage_error', message: 'Noninteractive customization writes require intended scope and update set.', hint: GENERIC_HINT });
    assert.deepEqual(calls.map(call => call.method), ['listStrict']);
  }
});
// A write that names a readable in-progress pair other than the current selection selects it first, says so and leaves it selected;
// a pair that would be refused once selected is refused before anything is switched.
it('a write naming another in-progress scope and update set selects them, writes once and keeps them selected; an unfit pair switches nothing', async t => {
  const appId = 'd'.repeat(32), laneId = 'c'.repeat(32), appDefault = '5'.repeat(32), meta = '7'.repeat(32);
  const mock = await createYamlWorkflowMock(t, { tables: {
    sys_db_object: [{ sys_id: '6'.repeat(32), name: 'sys_script', super_class: meta }, { sys_id: meta, name: 'sys_metadata', super_class: '' }],
    sys_scope: [{ sys_id: appId, scope: 'x_snb_app', name: 'Snb App' }],
    sys_update_set: [{ sys_id: laneId, name: 'snbench lane 2', state: 'in progress', application: appId },
      { sys_id: '9'.repeat(32), name: 'Old lane', state: 'complete', application: appId },
      { sys_id: '8'.repeat(32), name: 'Default', state: 'in progress', application: 'global' },
      { sys_id: appDefault, name: 'Default', state: 'in progress', application: appId },
      ...['3', '4'].map(id => ({ sys_id: id.repeat(32), name: 'Twice', state: 'in progress', application: appId })),
      ...['1', '2'].map(id => ({ sys_id: id.repeat(32), name: 'Elsewhere', state: 'in progress', application: `x_other_${id}` }))],
  } });
  const lane = ['--expect-scope', appId, '--expect-update-set', 'snbench lane 2'];
  const write = (intent, command = ['records', 'create', '--table', 'sys_script', '--data', '{"name":"fixture"}']) => mock.run([...command, ...intent]);
  for (const [intent, error, command, hint = /./] of [
    // An app scope with a Global set: the refusal says where the set belongs and names the scope's own in-progress sets.
    [['--expect-scope', appId, '--expect-update-set', 'Fixture Set'], /^Intended scope x_snb_app and update set "Fixture Set" belong to different applications: "Fixture Set" belongs to Global\. A write in x_snb_app is captured in an update set of that application, such as "snbench lane 2" \(c{32}\), "Default" \(5{32}\), "Twice" \(3{32}\)\.$/, undefined, /^Rerun with --expect-scope global to keep "Fixture Set", or with --expect-update-set/],
    // Global with the app's set: the hint offers the set's own scope first and lists no Global set.
    [['--expect-scope', 'global', '--expect-update-set', 'snbench lane 2'], /^Intended scope global and update set "snbench lane 2" belong to different applications: "snbench lane 2" belongs to Snb App\.$/, undefined, /^Rerun with --expect-scope x_snb_app to keep "snbench lane 2", or with --expect-update-set naming an in-progress update set of global/],
    [['--expect-scope', appId, '--expect-update-set', 'Old lane'], /not in progress/],
    // Every application has its own Default: the name is looked up in the scope the intent gives.
    [['--expect-scope', 'global', '--expect-update-set', 'Default', '--force'], /Global \+ Default/],
    [['--expect-scope', appId, '--expect-update-set', 'Twice'], /^"Twice" matches more than one sys_update_set in x_snb_app: 3{32} \(Twice\), 4{32} \(Twice\)\. Pass the sys_id instead\.$/],
    [['--expect-scope', appId, '--expect-update-set', 'Elsewhere'], /^"Elsewhere" names update sets of other applications, and none of x_snb_app\.$/],
    [lane, /transaction scope differs/, ['flows', 'create', '--data', '{}', '--scope', 'global']],
  ]) {
    const refused = await write(intent, command);
    assert.notEqual(refused.exit, 0, refused.stdout); assert.match(refused.envelope.error, error); assert.match(refused.envelope.hint, hint);
    assert.deepEqual(mock.writes(), [], refused.stdout);
  }
  // The saved preference already names the lane's set (another session of this user saved it); the session still captures into Fixture Set.
  mock.table('sys_user_preference').find(row => row.name === 'sys_update_set').value = laneId;
  const created = await write(lane);
  assert.equal(created.exit, 0, created.stdout + created.stderr);
  assert.deepEqual(mock.writes().map(req => `${req.method} ${req.pathname}`), ['PUT /api/now/ui/concoursepicker/application', 'PUT /api/now/ui/concoursepicker/updateset', 'POST /api/now/table/sys_script']);
  const { mutation } = created.envelope.context;
  assert.deepEqual([mutation.application_id, mutation.update_set.sys_id], [appId, laneId]);
  assert.deepEqual(mutation.diagnostics.map(item => [item.code, item.switch_back]), [['selection_switched', `jsn updatesets set ${IDS.updateSet}`]]);
  assert.match(created.stderr, /^Selected scope x_snb_app and update set "snbench lane 2" for this write, the pair its intent names\. They stay selected; "Fixture Set" was selected before/);
  const again = await write(lane);
  assert.equal(again.exit, 0, again.stdout + again.stderr);
  assert.deepEqual(mock.writes().slice(3).map(req => `${req.method} ${req.pathname}`), ['POST /api/now/table/sys_script']);
  assert.deepEqual(again.envelope.context.mutation.diagnostics, []);
  // The session keeps the lane's set but the preference names another, as after an app uninstall: the picker refuses a PUT naming its own set, so the preference is saved.
  mock.table('sys_user_preference').find(row => row.name === 'sys_update_set').value = IDS.updateSet;
  const stale = await write(lane);
  assert.equal(stale.exit, 0, stale.stdout + stale.stderr);
  assert.deepEqual(mock.writes().slice(4).map(req => `${req.method} ${req.pathname}`), ['PUT /api/now/ui/concoursepicker/application', `PUT /api/now/table/sys_user_preference/${'1'.repeat(32)}`, 'POST /api/now/table/sys_script']);
  assert.equal(stale.envelope.context.mutation.update_set.sys_id, laneId);
  const [note] = stale.envelope.context.mutation.diagnostics;
  assert.deepEqual([note.code, note.update_set.sys_id, 'previous_update_set' in note, 'switch_back' in note], ['selection_switched', laneId, false, false], 'the set just selected is not named as the one before it');
  assert.match(stale.stderr, /for this write, the pair its intent names\. They stay selected\.$/m);
  const inDefault = await write(['--expect-scope', appId, '--expect-update-set', 'Default']);
  assert.equal(inDefault.exit, 0, inDefault.stdout + inDefault.stderr);
  assert.equal(inDefault.envelope.context.mutation.update_set.sys_id, appDefault);

  // --yes and --force confirm alike, and the first refusal carries the intent and the confirmation together.
  const rows = ['5', '4'].map(digit => ({ sys_id: digit.repeat(32), name: 'fixture', sys_scope: 'global' }));
  const tables = { sys_script: rows, sys_hub_flow: [{ sys_id: '8'.repeat(32), name: 'Intake', sys_scope: 'global' }], sys_db_object: [{ sys_id: '6'.repeat(32), name: 'sys_script', super_class: meta }, { sys_id: meta, name: 'sys_metadata', super_class: '' }],
    sys_dictionary: [{ sys_id: '3'.repeat(32), name: 'sys_script', element: 'name', internal_type: 'string', reference: '' }] };
  const profiles = { fixture: { instance_url: 'https://fixture.invalid', auth_method: 'basic', username: 'fixture', read_only: false } };
  const named = set => ['--expect-scope', 'global', '--expect-update-set', set];
  const changed = fixtureMock => fixtureMock.writes().splice(0).map(req => req.method);
  const asking = await createYamlWorkflowMock(t, { tables, profiles });
  const remove = row => ['records', 'delete', '--table', 'sys_script', '--sys-id', row.sys_id];
  const many = ['records', 'update-many', '--table', 'sys_script', '--data', JSON.stringify([{ sys_id: rows[1].sys_id, name: 'changed' }])];
  const bare = await asking.run(remove(rows[0]));
  assert.ok(bare.envelope.hint.includes(`for your user to approve:\n  jsn --profile fixture ${remove(rows[0]).join(' ')} `), bare.envelope.hint);
  assert.ok(bare.envelope.hint.endsWith(" --expect-scope global --expect-update-set 'Fixture Set' --yes"), bare.envelope.hint);
  // After `--` an added flag would be an argument, so no command is offered to paste.
  assert.doesNotMatch((await asking.run([...remove(rows[0]), '--'])).envelope.hint, /The whole command/);
  // A value that may be a secret is never repeated; the flags are still offered.
  const change = ['records', 'update', '--table', 'sys_script', '--sys-id', rows[0].sys_id];
  const secret = (await asking.run([...change, '-f', 'password=hunter2'])).envelope.hint;
  assert.match(secret, /rerun with --expect-scope global --expect-update-set 'Fixture Set'/);
  assert.doesNotMatch(secret, /hunter2|The whole command/);
  // A confirmation only one mode of a command asks for is reported in that mode.
  assert.match((await asking.run([...change, '-f', 'name=x', '--write-mode', 'metadata'])).envelope.hint, /add --yes once your user approves.* --yes$/s);
  assert.match((await asking.run([...change, '-f', 'name=x'])).envelope.hint, / --expect-update-set 'Fixture Set'$/);
  // A table given before the record is the table the guard classifies, and the command to paste keeps the words as typed.
  const worded = ['records', 'update', 'sys_script', rows[0].sys_id, '-f', 'name=x'];
  const unguarded = await asking.run(worded);
  assert.equal(unguarded.exit, 2, unguarded.stdout);
  assert.ok(unguarded.envelope.hint.includes(`\n  jsn --profile fixture ${worded.join(' ')} `), unguarded.envelope.hint);
  // Words that do not name one table and one record are refused before any request.
  const before = asking.requests.length;
  for (const [words, error] of [
    [['incident', 'INC1', 'state=2'], /^Unexpected argument: state=2\. This command takes <table> <record>, or <record> with --table\./],
    [['incident', 'INC1', '--table', 'incident'], /^Unexpected argument: INC1\./],
    [['INC1'], /^Missing required argument: --table$/], [['--identifier', 'INC1'], /^Missing required argument: --table$/],
  ]) {
    const printed = [], exits = [];
    const stdout = t.mock.method(process.stdout, 'write', text => printed.push(text)), exit = t.mock.method(process, 'exit', code => { exits.push(code); throw new Error('exit'); });
    await assert.rejects(asking.run(['records', 'update', ...words, '-f', 'state=2']), { message: 'exit' }).finally(() => { stdout.mock.restore(); exit.mock.restore(); });
    const refused = JSON.parse(printed.join(''));
    assert.match(refused.error, error); assert.deepEqual([refused.code, exits], ['usage_error', [2]]);
    if (/Missing/.test(refused.error)) assert.equal(refused.hint, 'Example: jsn records update incident INC0010001 -f state=2');
  }
  // The flag stays declared as required, so what `jsn find` suggests still names the table.
  assert.deepEqual((await asking.run(['find', 'records', 'update'])).data.results[0].args, ['records', 'update', '--table', '<table>']);
  assert.equal(asking.requests.length, before);
  const unconfirmed = await asking.run([...remove(rows[0]), ...named('Fixture Set')]);
  assert.equal(unconfirmed.envelope.code, 'confirmation_required');
  // A Flow Designer command repeats the flow and data it was given.
  const flow = await asking.run(['flows', 'update', 'Intake', '--data', '{"trigger":{}}', ...named('Fixture Set')]);
  assert.match(flow.envelope.hint, /flows update Intake --data '\{"trigger":\{\}\}' .*--expect-update-set 'Fixture Set'.* --yes$/);
  assert.deepEqual(changed(asking), []);
  for (const [index, flag] of ['--yes', '--force'].entries()) {
    const updated = await asking.run([...many, ...named('Fixture Set'), flag]);
    assert.deepEqual([updated.exit, asking.writes().length], [0, index * 2 + 1], updated.stdout + updated.stderr);
    const deleted = await asking.run([...remove(rows[index]), ...named('Fixture Set'), flag]);
    assert.deepEqual([deleted.exit, asking.writes().length], [0, index * 2 + 2], deleted.stdout + deleted.stderr);
  }
  // In Global + Default --yes never approves the capture, and --force approves only that: a command that previews still previews.
  const guarded = await createYamlWorkflowMock(t, { tables, profiles, context: { updateSetName: 'Default' } });
  const yes = await guarded.run([...remove(rows[0]), ...named('Default'), '--yes']);
  assert.equal(yes.envelope.code, 'confirmation_required');
  assert.match(yes.envelope.hint, /--yes does not approve this.*\n {2}jsn --profile fixture records delete .* --yes.* --force$/s);
  const preview = await guarded.run([...many, ...named('Default'), '--force']);
  assert.equal(preview.envelope.data?.dry_run, true, preview.stdout + preview.stderr);
  assert.deepEqual(changed(guarded), []);
  const written = await guarded.run(['records', 'update', 'sys_script', rows[0].sys_id, '-f', 'name=y', ...named('Default'), '--force']);
  assert.equal(written.exit, 0, written.stdout + written.stderr);
  assert.deepEqual(guarded.writes().map(req => `${req.method} ${req.pathname}`), [`PUT /api/now/table/sys_script/${rows[0].sys_id}`]);
});
