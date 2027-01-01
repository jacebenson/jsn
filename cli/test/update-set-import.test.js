import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import vm from 'node:vm';
import { inspectUpdateSetXML, updateSetFilename } from '../src/update-set-xml.js';
import { SDKClient } from '../src/sdk.js';
import { isMutationCommand } from '../src/mutations.js';
import { needsMutationContext } from '../src/mutation-context.js';
import '../src/cli.js';
import { yargs } from '../src/cli-adapter.js';
import { updateSetsCmd } from '../src/commands/updatesets.js';
import { App } from '../src/app.js';
import { createYamlWorkflowMock, failure, html, json } from './helpers/yaml-workflow-mock.js';
const id = 'a'.repeat(32), source = 'b'.repeat(32), memberID = 'c'.repeat(32);
const xml = `<unload><sys_remote_update_set action="INSERT_OR_UPDATE"><name>Example &amp; test</name><sys_id>${id}</sys_id><remote_sys_id>${source}</remote_sys_id><state>loaded</state></sys_remote_update_set><sys_update_xml action="INSERT_OR_UPDATE"><sys_id>${memberID}</sys_id><name>sys_properties_example</name><remote_update_set>${id}</remote_update_set><action>DELETE</action><target_name>Example</target_name><payload><![CDATA[<record_update><sys_properties action="DELETE"><name>example</name></sys_properties></record_update>]]></payload></sys_update_xml></unload>`;

test('XML inspection decodes fields, reports inert delete payloads, and handles implicit payload tables', () => {
  const result = inspectUpdateSetXML(xml);
  assert.equal(result.name, 'Example & test');
  assert.equal(result.count, 1);
  assert.deepEqual(result.summary, [{ table: 'sys_properties', action: 'DELETE', count: 1 }]);
  assert.equal(result.members[0].target_name, 'Example');
  // Subsidiary payload operations and platform-default actions are listed too.
  const value = xml.replace('</record_update>', '<sys_translated_text action="delete_multiple"/><sys_documentation/></record_update>');
  assert.deepEqual(inspectUpdateSetXML(value).payload_operations, [
    { table: 'sys_properties', action: 'DELETE', count: 1 },
    { table: 'sys_translated_text', action: 'delete_multiple', count: 1 },
    { table: 'sys_documentation', action: 'platform_default', count: 1 },
  ]);
  // A list's own rows and the rows it clears sit inside an element that names the list.
  const withPayload = payload => xml.replace(/<payload>.*?<\/payload>/s, `<payload><![CDATA[${payload}]]></payload>`);
  const wrappedList = (inner, view = '') => withPayload(`<record_update><sys_ui_list table="task" parent="" relationship="" sys_domain="global" view="${view}">${inner}</sys_ui_list></record_update>`);
  const primary = (fields = '') => `<sys_ui_list action="DELETE"><sys_id>${memberID}</sys_id>${fields}</sys_ui_list>`;
  const validList = wrappedList(`<sys_ui_list_element action="delete_multiple"/><sys_ui_list action="DELETE"><sys_id>${memberID}</sys_id><name>task</name></sys_ui_list>`);
  const validInspection = inspectUpdateSetXML(validList);
  assert.deepEqual(validInspection.summary, [{ table: 'sys_ui_list', action: 'DELETE', count: 1 }]);
  assert.deepEqual(validInspection.payload_operations, [
    { table: 'sys_ui_list_element', action: 'delete_multiple', count: 1 },
    { table: 'sys_ui_list', action: 'DELETE', count: 1 },
  ]);
  for (const bad of [
    wrappedList(`<sys_ui_list action="INSERT_OR_UPDATE"><sys_id>${memberID}</sys_id><name>task</name></sys_ui_list>`),
    wrappedList(`<sys_ui_list action="DELETE"><sys_id>${memberID}</sys_id><name>incident</name></sys_ui_list>`),
    wrappedList(`<sys_user action="DELETE"><sys_id>${memberID}</sys_id></sys_user>${primary('<name>task</name>')}`),
    wrappedList(`${primary('<name>task</name>')}${primary('<name>task</name>')}`),
    wrappedList(`<sys_ui_list_element action="delete_multiple"/>`),
  ]) assert.throws(() => inspectUpdateSetXML(bad), /payload|wrapper|action|table/i);
});
for (const [name, transform] of [
  ['malformed XML', s => s.slice(0, -5)],
  ['DTD', s => '<!DOCTYPE unload [<!ENTITY x SYSTEM "file:///etc/passwd">]>' + s],
  ['arbitrary envelope table', s => s.replaceAll('sys_remote_update_set', 'sys_user')],
  ['delete envelope', s => s.replace('action="INSERT_OR_UPDATE"', 'action="DELETE"')],
  ['duplicate sets', s => s.replace('</unload>', s.match(/<sys_remote_update_set.*?<\/sys_remote_update_set>/s)[0] + '</unload>')],
  ['duplicate fields', s => s.replace('<state>', '<name>Other</name><state>')],
  ['committed set', s => s.replace('>loaded<', '>committed<')],
  ['unrelated members', s => s.replace(`<remote_update_set>${id}`, `<remote_update_set>${source}`)],
  ['nested envelope fields', s => s.replace('<name>Example &amp; test</name>', '<name><sys_user/></name>')],
  ['deceptive payload table', s => s.replace('<record_update>', '<record_update table="sys_user">')],
  ['deceptive payload action', s => s.replace('sys_properties action="DELETE"', 'sys_properties action="INSERT_OR_UPDATE"')],
  ['empty payload', s => s.replace(/<record_update>.*?<\/record_update>/s, '<record_update table="sys_properties"/>')],
  ['payload DTD', s => s.replace('<![CDATA[', '<![CDATA[<!DOCTYPE record_update>')],
]) test(`XML inspection refuses ${name}`, () => assert.throws(() => inspectUpdateSetXML(transform(xml))));

test('export filenames cannot escape the destination or be dotfiles', () => {
  assert.equal(updateSetFilename('Digital Helpdesk 0.1.77'), 'Digital-Helpdesk-0.1.77.xml');
  assert.equal(updateSetFilename('../../etc/passwd'), 'etc-passwd.xml');
  assert.equal(updateSetFilename('...'), 'update-set.xml');
  assert.ok(updateSetFilename('x'.repeat(1000)).length <= 184);
});

test('only the declared import preview bypasses mutations; real imports and reopen stay guarded', () => {
  assert.equal(isMutationCommand({ _: ['updatesets', 'import'], dryRun: true }), false);
  assert.equal(isMutationCommand({ _: ['updatesets', 'import'] }), true);
  assert.equal(isMutationCommand({ _: ['updatesets', 'reopen'] }), true);
  assert.equal(isMutationCommand({ _: ['updatesets', 'resolve'] }), true);
  assert.equal(isMutationCommand({ _: ['records', 'delete'], dryRun: true }), true);
  assert.equal(needsMutationContext({ _: ['updatesets', 'import'] }), false);
});

test('usage lines name the confirmation each write takes, and complete says when --notes and --yes are needed', async t => {
  const help = async (...words) => {
    let out = '';
    const write = t.mock.method(process.stdout, 'write', text => { out += text; return true; });
    try { await yargs(['updatesets', ...words, '--help']).command(updateSetsCmd(fn => fn)).parse(); } finally { write.mock.restore(); }
    return out;
  };
  assert.match(await help(), /noninteractive import, retrieve, preview or commit needs --yes/);
  for (const [command, usage] of [['import', 'import <file> --yes'], ['preview', 'preview <name> --yes'], ['retrieve', 'retrieve <set> --source <source> --yes'],
    ['commit', 'commit <name..> --yes'], ['resolve', 'resolve <name> [<problem> (--skip | --accept) [--yes]]'], ['move', 'move --from <set> (--to <set> | --to-default) [--expect-count <n> --yes]'], ['complete', 'complete [name] (--notes <text> | --notes-file <path>) [--yes]']]) {
    assert.equal((await help(command)).split('\n')[0], `Usage: jsn updatesets ${usage} [options]`);
  }
  const complete = await help('complete');
  assert.match(complete, /a noninteractive run needs this or\s+--notes-file/);
  assert.match(complete, /--notes-file +Read the notes from a file, or - for stdin/);
  assert.match(complete, /When someone wrote that Description, a noninteractive run confirms adding to it with --yes .*copies from the name asks for nothing/);
  // Completing a named set selects nothing, so its page does not say that a write does.
  assert.match(complete, /Usage: .*\n\n.*\n\nNoninteractive customization writes need --expect-scope and --expect-update-set\.\n--force does not replace either flag\.\n\nOptions:\n/);
});

test('dry-run works with no configured profile and does not contact an invalid instance', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-import-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'sample.xml'); fs.writeFileSync(file, xml);
  const run = spawnSync(process.execPath, ['bin/jsn.js', 'updatesets', 'import', file, '--dry-run', '--json'], {
    encoding: 'utf8', timeout: 10000,
    env: { ...process.env, XDG_CONFIG_HOME: root, SERVICENOW_INSTANCE_URL: 'http://127.0.0.1:1', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1' },
  });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  assert.equal(JSON.parse(run.stdout).data.dry_run, true);
  // A wrapped list whose inner action disagrees with the member action is refused at the CLI boundary, before any upload.
  const bad = path.join(root, 'bad-list.xml');
  fs.writeFileSync(bad, xml.replace(/<payload>.*?<\/payload>/s,
    `<payload><![CDATA[<record_update><sys_ui_list table="task" parent="" relationship="" sys_domain="global" view=""><sys_ui_list action="INSERT_OR_UPDATE"><sys_id>${memberID}</sys_id><name>task</name></sys_ui_list></sys_ui_list></record_update>]]></payload>`));
  const refused = spawnSync(process.execPath, ['bin/jsn.js', 'updatesets', 'import', bad, '--dry-run', '--json'], {
    encoding: 'utf8', timeout: 10000,
    env: { ...process.env, XDG_CONFIG_HOME: root, SERVICENOW_INSTANCE_URL: 'http://127.0.0.1:1', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1' },
  });
  assert.notEqual(refused.status, 0, refused.stdout + refused.stderr);
  assert.match(refused.stdout + refused.stderr, /action/i);
});

function sdkFixture({ existing = false, mismatch = false, postError = false } = {}) {
  const sdk = new SDKClient('https://example.service-now.com', null);
  const calls = []; let posted = false;
  sdk._warmSession = async () => 'session=test';
  sdk.list = async table => {
    calls.push({ table });
    if (table === 'sys_remote_update_set') return existing || posted ? [{ sys_id: id, name: 'Example & test', state: 'loaded' }] : [];
    if (!posted) return [];
    return mismatch ? [] : [{ sys_id: memberID, name: 'sys_properties_example', action: 'DELETE' }];
  };
  sdk.rawRequest = async (endpoint, opts) => {
    calls.push({ endpoint, opts });
    if (opts.method === 'GET') return '<form action="/sys_upload.do"><input name="sysparm_ck" value="csrf"><input name="attachFile"></form>';
    posted = true;
    if (postError) throw new Error('connection lost');
    return '<html>Uploaded</html>';
  };
  return { sdk, calls };
}

test('native import uploads multipart XML and verifies every member without committing or selecting', async () => {
  const { sdk, calls } = sdkFixture();
  const result = await sdk.importUpdateSet(xml, inspectUpdateSetXML(xml));
  assert.equal(result.count, 1); assert.equal(result.state, 'loaded');
  const posts = calls.filter(call => call.opts?.method === 'POST');
  assert.equal(posts.length, 1);
  assert.match(posts[0].endpoint, /\/sys_upload.do$/);
  assert.equal(posts[0].opts.body.get('sysparm_target'), 'sys_remote_update_set');
  assert.equal(await posts[0].opts.body.get('attachFile').text(), xml);
});

test('an already loaded set with the same content is reported, never uploaded again', async () => {
  const { sdk, calls } = sdkFixture({ existing: true });
  const result = await sdk.importUpdateSet(xml, inspectUpdateSetXML(xml));
  assert.equal(result.already_loaded, true);
  assert.equal(result.sys_id, id);
  assert.equal(calls.some(call => call.endpoint), false, 'no upload form is opened');
});
test('a verification mismatch stays a failure and is never retried', async () => {
  const { sdk, calls } = sdkFixture({ mismatch: true });
  await assert.rejects(sdk.importUpdateSet(xml, inspectUpdateSetXML(xml)), /partially loaded/);
  assert.equal(calls.filter(call => call.opts?.method === 'POST').length, 1);
});

test('a lost upload response is reconciled by reading, never by uploading twice', async () => {
  const { sdk, calls } = sdkFixture({ postError: true });
  const result = await sdk.importUpdateSet(xml, inspectUpdateSetXML(xml));
  assert.equal(result.recovered_after_error, true);
  assert.equal(result.sys_id, id);
  assert.equal(result.members_match_inspection, true);
  assert.equal(calls.filter(call => call.opts?.method === 'POST').length, 1, 'exactly one upload attempt');
});

test('member collisions refuse before opening the upload form', async () => {
  const { sdk, calls } = sdkFixture();
  sdk.list = async table => table === 'sys_update_xml' ? [{ sys_id: memberID }] : [];
  await assert.rejects(sdk.importUpdateSet(xml, inspectUpdateSetXML(xml)), /refusing to overwrite or move/);
  assert.equal(calls.some(call => call.endpoint), false);
});

// Loading is not transactional with the HTTP response that reports it: the
// native upload can commit and still fail in transport. A bare "fetch failed"
// sent agents into a retry of work that had already happened.
const UPLOAD_HTML = '<form action="/sys_upload.do"><input name="sysparm_ck" value="tok"><input name="attachFile" type="file"></form>';
function importableSdk(list) {
  const sdk = new SDKClient('https://example.service-now.com', {});
  const calls = { uploads: 0 };
  sdk._warmSession = async () => 'sid=session';
  sdk.rawRequest = async (url) => {
    if (url.includes('/upload.do')) return UPLOAD_HTML;
    calls.uploads += 1;
    return '';
  };
  sdk.list = async (table, params) => list(table, String(params), calls);
  return { sdk, calls };
}

test('a transport error after a successful upload reports the loaded set instead of failing, and an identity collision with different content is still refused', async () => {
  const loaded = [{ sys_id: id, name: 'Example & test', state: 'loaded' }];
  let setQueries = 0;
  const { sdk } = importableSdk((table, query) => {
    if (table === 'sys_update_xml') return query.includes('remote_update_set') ? [{ sys_id: memberID }] : [];
    setQueries += 1;
    if (setQueries === 2) {
      const error = new Error('fetch failed');
      error.cause = { code: 'ECONNRESET' };
      throw error;
    }
    return setQueries === 1 ? [] : loaded;
  });
  const result = await sdk.importUpdateSet(xml, inspectUpdateSetXML(xml));
  assert.equal(result.recovered_after_error, true);
  assert.equal(result.sys_id, id);
  assert.equal(result.count, 1);
  assert.equal(result.members_match_inspection, true);
  // An identity collision with different content is still refused.
  const collision = importableSdk((table) => (table === 'sys_remote_update_set'
    ? [{ sys_id: 'd'.repeat(32), name: 'Some other set', state: 'loaded' }] : []));
  await assert.rejects(() => collision.sdk.importUpdateSet(xml, inspectUpdateSetXML(xml)), /refusing to overwrite/);
});

test('a failure that left nothing behind names the transport cause and sends the reader to the record list', async () => {
  let setQueries = 0;
  const { sdk } = importableSdk((table) => {
    if (table === 'sys_update_xml') return [];
    setQueries += 1;
    if (setQueries === 2) {
      const error = new Error('fetch failed');
      error.cause = { code: 'ECONNRESET' };
      throw error;
    }
    return [];
  });
  await assert.rejects(() => sdk.importUpdateSet(xml, inspectUpdateSetXML(xml)), (error) => {
    assert.match(error.message, /fetch failed \(ECONNRESET\)/);
    assert.match(error.hint, /Retrieved Update Sets/);
    return true;
  });
});

// The tracker answers Failed for a preview that ran and found problems, so the problems are the result, not an error.
const SET = '5'.repeat(32), UPDATE = '6'.repeat(32), MISSING = '7'.repeat(32);
const labelled = (value, display_value) => ({ value, display_value });
const problem = (digit, fields) => ({ sys_id: digit.repeat(32), remote_update_set: labelled(SET, 'Passes'), status: labelled('', ''), type: labelled('error', 'Error'),
  description: 'Found a local update that is newer than this one', remote_update: labelled(UPDATE, 'sys_script_include_fees'), available_actions: labelled('', ''), ...fields });
const promotionMock = async (t, { problems = [], found = problems, state = 'loaded', tracker = {}, route = () => undefined } = {}) => {
  const mock = await createYamlWorkflowMock(t, {
    tables: { sys_remote_update_set: [{ sys_id: SET, name: 'Passes', state }], sys_update_preview_problem: problems },
    route: req => {
      if (req.method === 'POST' && req.pathname === `/api/sn_cicd/update_set/preview/${SET}`) {
        mock.table('sys_remote_update_set')[0].state = tracker.state ?? 'previewed';
        mock.table('sys_update_preview_problem').splice(0, Infinity, ...found);
        return json({ result: { status: tracker.status ?? '3', status_label: tracker.status ? 'Cancelled' : 'Failed', percent_complete: 100, status_message: 'Preview problems for Passes: 1 Errors | 1 Warnings.' } });
      }
      return route(req, mock);
    },
  });
  return mock;
};

test('a preview that finds problems lists them, a skipped collision counts as resolved, and a preview that did not run still fails', async t => {
  const found = [problem('1'), problem('2', { type: labelled('warning', 'Warning'), description: 'Could not find a record in sysevent_email_template', remote_update: labelled(MISSING, 'sysevent_email_action_mail') }),
    problem('3', { status: labelled('skip_collision', 'Skip (Collision)') })];
  let denied = false;
  const mock = await promotionMock(t, { found, route: (req, app) => {
    if (denied && req.pathname === '/api/now/table/sys_update_preview_xml') return failure(403);
    if (!req.pathname.startsWith('/api/sn_cicd/update_set/commit')) return undefined;
    app.table('sys_remote_update_set')[0].state = 'committed';
    return json({ result: { status: '2', status_label: 'Successful', percent_complete: 100 } });
  } });
  const previewReads = () => mock.requests.filter(req => req.pathname === '/api/now/table/sys_update_preview_xml').length;
  const ok = t.mock.method(App.prototype, 'ok');
  const previewed = await mock.run(['updatesets', 'preview', 'Passes', '--yes']);
  assert.equal(previewed.exit, 0, previewed.stdout);
  assert.deepEqual([previewed.data.state, previewed.data.preview.status, previewed.data.problems, previewed.data.unresolved], ['previewed', 'Failed', 3, 2]);
  assert.deepEqual(previewed.data.problems_detail.map(row => [row.sys_id[0], row.type, row.status, row.resolved, row.remote_update]), [
    ['1', 'error', '', false, 'sys_script_include_fees'], ['2', 'warning', '', false, 'sysevent_email_action_mail'], ['3', 'error', 'skip_collision', true, 'sys_script_include_fees']]);
  // What a terminal prints: one line a problem.
  assert.match(ok.mock.calls[0].arguments[1].summary, /2 unresolved problem\(s\) of 3\n- error: Found a local update that is newer than this one \[sys_script_include_fees\] 1{32}\n- warning: Could not find a record in sysevent_email_template \[sysevent_email_action_mail\] 2{32}$/);
  const refused = await mock.run(['updatesets', 'commit', 'Passes', '--yes']);
  assert.notEqual(refused.exit, 0);
  assert.match(refused.envelope.error, /2 of 3 preview problem\(s\) are unresolved[^]*Running preview again discards/);
  for (const row of mock.table('sys_update_preview_problem')) row.status = labelled('skip_collision', 'Skip (Collision)');
  assert.equal((await mock.run(['updatesets', 'problems', 'Passes'])).data.unresolved, 0);

  // Commit acts on the update, not on the status: a skip the preview does not hold is refused on both commit forms before anything is sent.
  const commits = () => mock.requests.filter(req => req.pathname.startsWith('/api/sn_cicd/update_set/commit')).length;
  const proposes = (...rows) => mock.tables.set('sys_update_preview_xml', rows.map(([remote_update, proposed_action], n) => ({ sys_id: String(n).repeat(32), remote_update, proposed_action })));
  const mail = mock.table('sys_update_preview_problem')[1];
  for (const [rows, error] of [
    [[[UPDATE, 'commit'], [MISSING, 'skip']], /2 preview problem\(s\) read as skipped, but the preview does not show their updates being left out[^]*\[sys_script_include_fees\] 1{32} \(skip_collision\): commit will "commit" it\n[^]* 3{32} \(skip_collision\): commit will "commit" it\n[^]*Proposed action to Skip in ServiceNow, or preview the set again[^]*jsn updatesets resolve <set> <problem sys_id> --skip\.$/],
    [[[UPDATE, 'commit'], [UPDATE, 'skip'], [MISSING, 'skip']], /2 preview problem\(s\) read as skipped/],
    [[[UPDATE, 'skip']], /1 preview problem\(s\) read as skipped[^]* 2{32} \(skip_collision\): jsn could not read what commit will do with it\nWhere jsn could not read it, check that this account can read sys_update_preview_xml, or/],
    [[[UPDATE, 'commit'], [MISSING, '']], /Writing a problem's status does not skip its update[^]*\nWhere jsn could not read it/],
    [Array(500).fill([UPDATE, 'skip']), /list of what commit would do with the skipped updates is truncated/],
  ]) {
    proposes(...rows);
    for (const form of [[], ['--ordered']]) {
      const kept = await mock.run(['updatesets', 'commit', 'Passes', ...form, '--yes']);
      assert.notEqual(kept.exit, 0, JSON.stringify(rows));
      assert.match(kept.envelope.error, error);
    }
  }
  proposes([UPDATE, 'skip'], [MISSING, 'skip_collision'], ['', 'skip']);
  mail.remote_update = '';
  assert.match((await mock.run(['updatesets', 'commit', 'Passes', '--yes'])).envelope.error, /\[no update named\] 2{32}[^\n]*could not read what commit will do/);
  mail.remote_update = labelled(MISSING, 'sysevent_email_action_mail');
  denied = true;
  for (const form of [[], ['--ordered']]) {
    const unread = await mock.run(['updatesets', 'commit', 'Passes', ...form, '--yes']);
    assert.deepEqual([unread.exit === 0, unread.envelope.code === 'usage_error'], [false, false], unread.stdout);
  }
  denied = false;
  assert.equal(commits(), 0);
  // A skip the preview holds still commits, and a set with no skipped problem needs no second read.
  for (const [form, status] of [[[], 'skip_collision'], [['--ordered'], 'skipped'], [[], 'ignored']]) {
    for (const row of mock.table('sys_update_preview_problem')) row.status = labelled(status, status);
    mock.table('sys_remote_update_set')[0].state = 'previewed';
    const before = [commits(), previewReads()];
    const committed = await mock.run(['updatesets', 'commit', 'Passes', ...form, '--yes']);
    assert.equal(committed.exit, 0, committed.stdout);
    assert.deepEqual([commits() - before[0], previewReads() - before[1]], [1, status === 'ignored' ? 0 : 1]);
  }
  // Many skipped updates are read in parts, so no request outgrows its URL.
  const many = Array.from({ length: 101 }, (_, n) => n.toString(16).padStart(32, '0'));
  mock.table('sys_update_preview_problem').splice(0, Infinity, ...many.map(update => problem('4', { status: labelled('skipped', 'Skipped'), remote_update: labelled(update, 'sys_script') })));
  proposes(...many.map(update => [update, 'skip']));
  mock.table('sys_remote_update_set')[0].state = 'previewed';
  const reads = previewReads(), all = await mock.run(['updatesets', 'commit', 'Passes', '--yes']);
  assert.deepEqual([all.exit, previewReads() - reads], [0, 2], all.stdout);

  // A preview that failed for another reason leaves the set unpreviewed, or only the problems an earlier preview found. A cancelled one is never a result.
  for (const options of [{ tracker: { state: 'loaded' } }, { tracker: { status: '4' }, found }, { state: 'previewed', problems: [problem('1')] }, {}]) {
    const failing = await promotionMock(t, options);
    const failed = await failing.run(['updatesets', 'preview', 'Passes', '--yes']);
    assert.equal(failed.exit, 1, failed.stdout);
    assert.match(failed.envelope.error, /^Update set preview did not succeed \((?:Failed|Cancelled)\): Preview problems for Passes/);
  }
});

test('resolve skips or accepts one preview problem through ServiceNow\'s own action, only with --yes or --force, and reads the outcome back', async t => {
  const SKIP = 'd'.repeat(32), ACCEPT = 'f'.repeat(32), [first, second, third] = ['1', '2', '3'].map(digit => digit.repeat(32));
  const actions = labelled(`${ACCEPT},${SKIP}`, 'Accept remote update, Skip remote update');
  const row = (digit, fields) => problem(digit, { available_actions: actions, ...fields });
  // The posted script runs here for real, against just enough of the platform for the two actions.
  const setup = async ({ status = {}, proposed = {}, condition = 'current.status.nil();', crash = false, state = 'previewed', rows } = {}) => {
    const scripts = [];
    const mock = await promotionMock(t, { state, problems: rows ?? [row('1'), row('2'), row('3', { remote_update: labelled(MISSING, 'sys_dictionary_u_fee') })], route: (req, app) => {
      if (req.pathname !== '/sys.scripts.do') return undefined;
      if (req.method === 'GET') return html('<input name="sysparm_ck" type="hidden" value="ck">');
      const script = new URLSearchParams(req.bodyText).get('script'), printed = [];
      scripts.push(script);
      const find = id => app.table('sys_update_preview_problem').find(item => item.sys_id === id);
      vm.runInNewContext(script, {
        gs: { print: line => printed.push(line) },
        GlideRecord: class { get(id) {
          this.row = find(id);
          if (this.row) this.status = { nil: () => !this.row.status.value };
          return Boolean(this.row);
        } getValue(field) { const value = this.row[field]; return (value?.value ?? value) || null; } },
        GlidePreviewProblemAction: class {
          constructor(action, current) { assert.equal(action, null); this.row = current.row; }
          decide(value, action) {
            this.row.status = labelled(status.value ?? value, 'label');
            const update = app.table('sys_update_preview_xml').find(item => item.remote_update === this.row.remote_update.value);
            update.proposed_action = proposed.value ?? action ?? update.proposed_action;
          }
          skipUpdate() { this.decide('skipped', 'skip'); }
          ignoreProblem() { this.decide('ignored'); }
        },
      });
      if (crash) return html('', { status: 502 });
      return html(`<PRE>${printed.map(line => `*** Script: ${line}`).join('<BR/>').replace(/"/g, '&quot;')}<BR/></PRE>`);
    } });
    mock.tables.set('sys_update_preview_xml', [{ sys_id: '8'.repeat(32), remote_update: UPDATE, proposed_action: 'commit' }, { sys_id: '9'.repeat(32), remote_update: MISSING, proposed_action: 'commit' }]);
    mock.tables.set('sys_ui_action', [[SKIP, 'Skip remote update', 'skipUpdate'], [ACCEPT, 'Accept remote update', 'ignoreProblem']].map(([sys_id, name, method]) => (
      { sys_id, name, table: 'sys_update_preview_problem', active: 'true', condition, script: `var ppa = new GlidePreviewProblemAction(action, current);\r\nppa.${method}();` })));
    return { mock, scripts, resolve: (...args) => mock.run(['updatesets', 'resolve', 'Passes', ...args]) };
  };
  const statuses = mock => mock.table('sys_update_preview_problem').map(item => item.status.value);

  const { mock, scripts, resolve } = await setup();
  mock.table('sys_update_preview_problem').push(row('0', { remote_update_set: labelled(source, 'Another set') }));
  const ok = t.mock.method(App.prototype, 'ok');
  const listed = await resolve();
  assert.deepEqual([listed.exit, listed.data.unresolved, listed.data.problems.map(item => item.sys_id)], [0, 3, [first, second, third]]);
  for (const [choice, effect] of [['--skip', /Commit leaves "sys_script_include_fees" out/], ['--accept', /Commit applies the update set's version of "sys_script_include_fees"/]]) {
    const preview = await resolve(first, choice);
    assert.equal(preview.exit, 0, preview.stdout);
    assert.deepEqual([preview.exit, preview.data.dry_run, preview.data.changed, preview.data.same_update.map(item => item.sys_id)], [0, true, false, [second]]);
    assert.match(preview.data.effect, effect);
    assert.equal(preview.data.rerun, `jsn updatesets resolve ${SET} ${first} ${choice} --yes`);
    assert.match(ok.mock.calls.at(-1).arguments[1].summary, /Nothing was changed\. This is your user's decision/);
  }
  // Refused before anything is sent: no decision, both, no problem named, a problem that is not a sys_id, and one that is not in this set.
  for (const [args, error] of [[[first], /Pass --skip/], [[first, '--skip', '--accept', '--yes'], /only one of them/], [['--skip', '--yes'], /one problem at a time/], [['sys_script_include_fees', '--skip', '--yes'], /32-character sys_id/], [['4'.repeat(32), '--skip', '--yes'], /not found/i], [['0'.repeat(32), '--skip', '--yes'], /not found/i]]) {
    const refused = await resolve(...args);
    assert.notEqual(refused.exit, 0, args.join(' '));
    assert.match(refused.envelope.error, error);
  }
  assert.deepEqual([scripts.length, mock.writes().length, statuses(mock)], [0, 0, ['', '', '', '']]);

  const skipped = await resolve(first, '--skip', '--yes');
  assert.equal(skipped.exit, 0, skipped.stdout);
  assert.deepEqual([skipped.exit, skipped.data.changed, skipped.data.problem.status, skipped.data.status, skipped.data.proposed_action, skipped.data.unresolved], [0, true, 'skipped', 'skipped', 'skip', 2], skipped.stdout);
  assert.ok(scripts[0].includes('var ppa = new GlidePreviewProblemAction(action, current);\nppa.skipUpdate();'));
  const accepted = await resolve(third, '--accept', '--force');
  assert.deepEqual([accepted.exit, accepted.data.status, accepted.data.proposed_action, accepted.data.unresolved], [0, 'ignored', 'commit', 1], accepted.stdout);
  assert.deepEqual(statuses(mock), ['skipped', '', 'ignored', '']);
  // Commit acts on the update: a skip on one of its problems wins, so accepting the other is refused before it is recorded.
  for (const flags of [[], ['--yes']]) {
    const beaten = await resolve(second, '--accept', ...flags);
    assert.notEqual(beaten.exit, 0);
    assert.match(beaten.envelope.error, /would not bring "sys_script_include_fees" in: the preview says commit will "skip" it, because another problem on it was skipped\. Nothing was changed/);
  }
  assert.deepEqual((await resolve(second, '--skip')).data.same_update.map(item => [item.sys_id, item.status]), [[first, 'skipped']]);
  assert.match(ok.mock.calls.at(-1).arguments[1].summary, /on the same update, which this decision also affects:\n- error: .* 1{32} \(skipped\)\n/);
  // The same decision again is no change; the other one is refused.
  assert.deepEqual([(await resolve(first, '--skip', '--yes')).data.changed, (await resolve(first, '--accept', '--yes')).exit === 0, scripts.length], [false, false, 2]);

  // Not previewed, no such action offered, or no update named: nothing runs. A condition that says no runs nothing of the action.
  for (const [options, error, ran] of [[{ state: 'loaded' }, /in state "loaded"/, 0], [{ rows: [problem('1')] }, /does not offer one active "Skip remote update"/, 0], [{ rows: [problem('1', { available_actions: labelled(ACCEPT, 'Accept remote update') })] }, /it offers: Accept remote update/, 0], [{ rows: [row('1', { remote_update: '' })] }, /names no update/, 0], [{ condition: 'false' }, /condition on ServiceNow's own action refused it/, 1]]) {
    const other = await setup(options), refused = await other.resolve(first, '--skip', '--yes');
    assert.notEqual(refused.exit, 0);
    assert.match(refused.envelope.error, error);
    assert.deepEqual([other.scripts.length, statuses(other.mock)[0]], [ran, '']);
  }
  // Only the records say it worked: a lost response after the write is a success, and records that disagree are a failure.
  assert.equal((await (await setup({ crash: true })).resolve(first, '--skip', '--yes')).data.status, 'skipped');
  for (const [options, error] of [[{ status: { value: '' } }, /is still undecided/], [{ status: { value: 'ignored' } }, /reads "ignored"/], [{ proposed: { value: 'commit' } }, /the preview says commit will "commit"/]]) {
    const { resolve: again } = await setup(options), wrong = await again(first, '--skip', '--yes');
    assert.equal(wrong.exit, 1, wrong.stdout);
    assert.match(wrong.envelope.error, error);
    // The status alone does not turn the same command into a success the second time.
    assert.notEqual((await again(first, '--skip', '--yes')).exit, 0);
  }
});
