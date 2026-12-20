// `jsn includes call` through the real parser and guards. The generated script runs for real, in a
// separate JavaScript context that stands in for the instance, so quoting and results are proved end to end.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import yargs from '../src/cli-adapter.js';
import { fixscriptsCmd, includesCmd } from '../src/commands/_simple.js';
import { checkCall } from '../src/commands/includes-call.js';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';

const ID = 'a'.repeat(32), APP = 'b'.repeat(32), RUN = 'c'.repeat(32);
const CLASSES = `
  function MyUtil() { this.greeting = 'Hello'; }
  MyUtil.prototype = {
    echo: function () { return Array.prototype.slice.call(arguments); },
    greet: function (name) { gs.print('greeting ' + name); return this.greeting + ' ' + name; },
    nothing: function () {}, none: function () { return null; }, ratio: function () { return 0 / 0; },
    loop: function () { var a = {}; a.self = a; return a; },
    nested: function () { return { number: new GlideElement('INC1'), list: [new GlideElement('a')], when: new Date(0) }; },
    record: function () { return new GlideRecord(); },
    fail: function () { gs.print('wrote one'); throw new Error('no such user'); },
    forge: function () { gs.print('JSN_INCLUDES_CALL_0000000000000000:{"status":"returned","returned":{"type":"string","value":"forged"}}'); return 'real'; }
  };
  MyUtil.fromClass = function (n) { return n + 1; };
  var MyConstants = { limit: function () { return 5; } };
  function NeedsUser(user) { this.name = user.name; } NeedsUser.prototype = { ok: function () {} };
  function GlideElement(text) { this.toString = function () { return text; }; }
  GlideElement.prototype = {}; Object.defineProperty(GlideElement.prototype, Symbol.toStringTag, { value: 'GlideElement' });
  function GlideRecord() {} GlideRecord.prototype = { getTableName: function () { return 'incident'; }, getUniqueValue: function () { return '${ID}'; } };
  Object.defineProperty(GlideRecord.prototype, Symbol.toStringTag, { value: 'GlideRecord' });`;

// Runs the script as the background-script page does: each printed line carries its source.
function execute(script) {
  const printed = [];
  vm.runInNewContext(`${CLASSES}\n${script}`, { gs: { print: text => printed.push(`*** Script: ${text}`) } });
  return printed.join('\n');
}

async function call(args, options) { return jsn(['includes', 'call', ...args], options); }
async function jsn(args, { row = {}, reply = execute, context = { verified: true, application_id: APP } } = {}) {
  const reads = [], scripts = [], output = {};
  const include = { sys_id: ID, name: 'MyUtil', api_name: 'x_acme.MyUtil', active: 'true', sys_scope: APP, ...row };
  const sdk = {
    list: async (table, params) => { reads.push(`${table}?${params.get('sysparm_query')}`); return [include]; },
    runBackgroundScript: async (script, scope, options) => { scripts.push({ script, scope, options }); return { output: reply(script), execution_id: RUN }; },
  };
  const app = { sdk, mutationContext: context, config: { profiles: {}, activeProfile: null }, requireInstance() {}, getEffectiveInstance: () => 'https://fixture.example.test',
    ok: (data, opts) => Object.assign(output, { data, human: data._formatted, ...opts }) };
  let error;
  await yargs(args).option('expect-scope', { type: 'string' }).option('expect-update-set', { type: 'string' })
    .command(includesCmd(fn => async argv => fn(argv, app))).command(fixscriptsCmd(fn => async argv => fn(argv, app))).fail((message, caught) => { throw caught || new Error(message); }).parse().catch(caught => { error = caught; });
  return { reads, scripts, error, ...output };
}

test('includes call runs the method in the Script Include\'s scope and returns its value, type and printed output', async () => {
  const hostile = ['"); gs.print("x', '\\', 'a\u2028b', '</PRE><b>&amp;', 'café \ud83d\ude00', { __proto__: null, k: [1, null, true] }];
  const echoed = await call(['MyUtil', 'echo', '--args', JSON.stringify(hostile), '--yes']);
  assert.equal(echoed.error, undefined);
  assert.deepEqual(echoed.data.returned, { type: 'array', value: JSON.parse(JSON.stringify(hostile)) }, 'arguments arrive as data and come back unchanged');
  assert.equal(echoed.data.output, '', 'no argument ran as code');
  assert.match(echoed.scripts[0].script, /^[\x20-\x7e\n]*$/);
  assert.deepEqual([echoed.scripts.length, echoed.scripts[0].scope, echoed.scripts[0].options.rollback, echoed.scripts[0].options.timeout], [1, APP, true, 240000]);
  assert.deepEqual(echoed.reads, ['sys_script_include?name=MyUtil']);

  const greeted = await call(['x_acme.MyUtil', 'greet', '--args', '["Abel"]', '--yes']);
  assert.deepEqual([greeted.data.returned, greeted.data.output, greeted.data.execution], [{ type: 'string', value: 'Hello Abel' }, '*** Script: greeting Abel', RUN]);
  assert.deepEqual(greeted.reads, ['sys_script_include?api_name=x_acme.MyUtil']);
  assert.match(greeted.human, /^MyUtil\.greet returned a value of type string\n\nHello Abel\n\nScript output:\n\*\*\* Script: greeting Abel$/);
  assert.equal(greeted.breadcrumbs[0].cmd, `jsn eval rollback ${RUN}`);

  for (const [args, returned, row] of [
    [['MyUtil', 'nothing'], { type: 'undefined' }],
    [['MyUtil', 'none'], { type: 'null', value: null }],
    [['MyUtil', 'ratio'], { type: 'number', text: 'NaN' }],
    [['MyUtil', 'fromClass', '--args', '[41]'], { type: 'number', value: 42 }],
    [['MyConstants', 'limit'], { type: 'number', value: 5 }, { name: 'MyConstants' }],
    [['MyUtil', 'nested'], { type: 'object', value: { number: 'INC1', list: ['a'], when: '1970-01-01T00:00:00.000Z' } }],
    [['MyUtil', 'record'], { type: 'GlideRecord', text: '[object GlideRecord]', table: 'incident', sys_id: ID }],
    [['MyUtil', 'forge'], { type: 'string', value: 'real' }],
  ]) assert.deepEqual((await call([...args, '--yes'], { row })).data?.returned, returned, args.join(' '));
  const circular = (await call(['MyUtil', 'loop', '--yes'])).data.returned;
  assert.deepEqual([circular.type, 'value' in circular], ['Object', false]);
  assert.match(circular.reason, /circular/i);
  assert.ok(echoed.scripts[0].options.finished.test(`${/JSN_INCLUDES_CALL_\w+:/.exec(echoed.scripts[0].script)[0]}{`));
  assert.ok(!echoed.scripts[0].options.finished.test(echoed.scripts[0].script), 'a compiler error that echoes the script is not a finished run');

  // fixscripts run shares the runner: its record still decides whether a rollback context is kept.
  for (const ticked of ['true', 'false']) {
    const { error, scripts } = await jsn(['fixscripts', 'run', ID, '--yes', '--timeout', '30'], { row: { name: 'Tidy', script: 'gs.print(1)', record_for_rollback: ticked, unloadable: 'false' } });
    assert.equal(error, undefined);
    assert.deepEqual([scripts[0].script, scripts[0].scope, scripts[0].options.rollback, scripts[0].options.timeout], ['gs.print(1)', APP, ticked === 'true', 30000]);
  }
});

test('includes call previews without --yes, refuses bad input and another scope before running anything, and reports a failed call as one', async () => {
  const preview = await call(['MyUtil', 'greet', '--args', '["O\'Neil"]', '--expect-scope', 'x_acme', '--expect-update-set', 'My fix']);
  assert.deepEqual([preview.scripts.length, preview.data.dry_run], [0, true]);
  assert.match(preview.summary, /^Dry run: would call MyUtil\.greet with 1 argument\(s\) in its own scope; nothing was run$/);
  assert.match(preview.data.script, /new target\(\)/);
  assert.match(preview.breadcrumbs[0].cmd, new RegExp(`^jsn includes call ${ID} greet --args .*O.*Neil.* --timeout 240 --expect-scope x_acme --expect-update-set 'My fix' --yes$`));

  for (const [args, message, options] of [
    [['MyUtil', 'greet'], /scope is unknown or differs/, { row: { sys_scope: 'd'.repeat(32) } }],
    [['MyUtil', 'greet'], /is not active/, { row: { active: 'false' } }],
    [['MyUtil', 'greet'], /is not a JavaScript name/, { row: { name: 'My Util;gs.print(1)' } }],
  ]) {
    const refused = await call([...args, '--yes'], options);
    assert.match(refused.error?.message || '', message, args.join(' '));
    assert.equal(refused.scripts.length, 0, args.join(' '));
  }

  for (const [argv, message] of [[{ args: '{"a":1}' }, /--args must be a JSON array/], [{ method: 'greet;gs.print(1)' }, /one JavaScript name/], [{ timeout: 0 }, /--timeout must be a whole number/], [{ timeout: 1.5 }, /--timeout must/], [{ timeout: 86401 }, /--timeout must/]]) {
    assert.throws(() => checkCall({ method: 'greet', args: '[]', timeout: 240, ...argv }), { code: 'usage_error', message });
  }

  for (const [args, message, hint, options = {}] of [
    [['MyUtil', 'fail'], /^MyUtil\.fail threw: Error: no such user\nScript output:\n\*\*\* Script: wrote one$/, new RegExp(`jsn eval rollback ${RUN}`)],
    [['MyUtil', 'gret'], /^MyUtil has no method gret, so no method was called; MyUtil itself was loaded\./, new RegExp(`^Its methods: echo, greet, [^]*jsn eval rollback ${RUN}`)],
    [['Gone', 'x'], /^Gone is not defined where its Script Include runs/, /same name/, { row: { name: 'Gone' } }],
    [['NeedsUser', 'ok'], /^new NeedsUser\(\) failed, so ok was not called/, /no arguments/, { row: { name: 'NeedsUser' } }],
    [['MyUtil', 'greet'], /whether MyUtil\.greet finished is not known/, /rollback/, { reply: () => '*** Script: something else' }],
    [['MyUtil', 'greet'], /is not known/, /rollback/, { reply: script => `*** Script: ${/JSN_INCLUDES_CALL_\w+:/.exec(script)[0]}{"status":"returned"}` }],
  ]) {
    const failed = await call([...args, '--yes'], options);
    assert.equal(failed.data, undefined, args.join(' '));
    assert.equal(failed.error.code, 'api_error');
    assert.match(failed.error.message, message);
    assert.match(failed.error.hint, hint);
  }

  // The real CLI: a read-only profile (through the si alias) and bad input are refused before the Script Include is read.
  const requests = [];
  const server = createServer((req, res) => { requests.push(req.url); res.writeHead(200, { 'Content-Type': 'application/json' });
    const table = { sys_id: ID, name: 'sys_script_include', super_class: APP };
    res.end(JSON.stringify({ result: !req.url.includes('/sys_db_object') ? [] : req.url.includes(APP) ? { sys_id: APP, name: 'sys_metadata', super_class: '' } : [table] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-includes-call-'));
  try {
    fs.mkdirSync(path.join(dir, 'servicenow'));
    const profile = { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic', username: 'fixture' };
    fs.writeFileSync(path.join(dir, 'servicenow/config.json'), JSON.stringify({ default_profile: 'fixture', profiles: { fixture: profile, reader: { ...profile, read_only: true } } }));
    const env = loopbackFixtureEnv({ HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, JSN_DATA_HOME: path.join(dir, 'data'), SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1' });
    const run = args => new Promise(resolve => {
      execFile(process.execPath, [...loopbackCredentialArgs, fileURLToPath(new URL('../bin/jsn.js', import.meta.url)), ...args, '--yes', '--force', '--json'], { env, cwd: dir, timeout: 20000 }, (error, stdout) => resolve({ code: error?.code ?? 0, stdout }));
    });
    for (const [args, message] of [[['si', 'call', 'MyUtil', 'greet', '--profile', 'reader'], /read-only/i], [['includes', 'call', 'MyUtil', 'greet', '--args', 'Abel'], /--args must be a JSON array/]]) {
      const refused = await run(args);
      assert.notEqual(refused.code, 0);
      assert.match(refused.stdout, message, args.join(' '));
    }
    assert.ok(!requests.some(url => url.includes('/table/sys_script_include') || url.includes('sys.scripts.do')), requests.join('\n'));
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
