import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { inspectUpdateSetXML, updateSetFilename } from '../src/update-set-xml.js';
import { SDKClient } from '../src/sdk.js';
import { isMutationCommand } from '../src/mutations.js';
import { needsMutationContext } from '../src/mutation-context.js';
import '../src/cli.js';
import { yargs } from '../src/cli-adapter.js';
import { updateSetsCmd } from '../src/commands/updatesets.js';
import { App } from '../src/app.js';
import { createYamlWorkflowMock, json } from './helpers/yaml-workflow-mock.js';
const id = 'a'.repeat(32), source = 'b'.repeat(32), memberID = 'c'.repeat(32);
const xml = `<unload><sys_remote_update_set action="INSERT_OR_UPDATE"><name>Example &amp; test</name><sys_id>${id}</sys_id><remote_sys_id>${source}</remote_sys_id><state>loaded</state></sys_remote_update_set><sys_update_xml action="INSERT_OR_UPDATE"><sys_id>${memberID}</sys_id><name>sys_properties_example</name><remote_update_set>${id}</remote_update_set><action>DELETE</action><target_name>Example</target_name><payload><![CDATA[<record_update><sys_properties action="DELETE"><name>example</name></sys_properties></record_update>]]></payload></sys_update_xml></unload>`;

test('XML inspection decodes fields, reports inert delete payloads, and handles implicit payload tables', () => {
  const result = inspectUpdateSetXML(xml);
  assert.equal(result.name, 'Example & test');
  assert.equal(result.count, 1);
  assert.deepEqual(result.summary, [{ table: 'sys_properties', action: 'DELETE', count: 1 }]);
  assert.equal(result.members[0].target_name, 'Example');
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
  assert.equal(isMutationCommand({ _: ['records', 'delete'], dryRun: true }), true);
  assert.equal(needsMutationContext({ _: ['updatesets', 'import'] }), false);
});

test('usage lines name the confirmation each write takes, and complete says when --notes and --force are needed', async t => {
  const help = async (...words) => {
    let out = '';
    const write = t.mock.method(process.stdout, 'write', text => { out += text; return true; });
    try { await yargs(['updatesets', ...words, '--help']).command(updateSetsCmd(fn => fn)).parse(); } finally { write.mock.restore(); }
    return out;
  };
  assert.match(await help(), /noninteractive import, retrieve, preview or commit needs --yes/);
  for (const [command, usage] of [['import', 'import <file> --yes'], ['preview', 'preview <name> --yes'], ['retrieve', 'retrieve <set> --source <source> --yes'],
    ['commit', 'commit <name..> --yes'], ['move', 'move --from <set> (--to <set> | --to-default) [--expect-count <n> --yes]'], ['complete', 'complete [name] (--notes <text> | --notes-file <path>) [--force]']]) {
    assert.equal((await help(command)).split('\n')[0], `Usage: jsn updatesets ${usage} [options]`);
  }
  const complete = await help('complete');
  assert.match(complete, /a noninteractive run needs this or\s+--notes-file/);
  assert.match(complete, /--notes-file +Read the notes from a file, or - for stdin/);
  assert.match(complete, /updatesets create always gives it one\).*--force/);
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

test('inspection includes subsidiary payload operations and platform-default actions', () => {
  const value = xml.replace('</record_update>', '<sys_translated_text action="delete_multiple"/><sys_documentation/></record_update>');
  assert.deepEqual(inspectUpdateSetXML(value).payload_operations, [
    { table: 'sys_properties', action: 'DELETE', count: 1 },
    { table: 'sys_translated_text', action: 'delete_multiple', count: 1 },
    { table: 'sys_documentation', action: 'platform_default', count: 1 },
  ]);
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

test('a transport error after a successful upload reports the loaded set instead of failing', async () => {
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
});

test('an identity collision with different content is still refused', async () => {
  const { sdk } = importableSdk((table) => (table === 'sys_remote_update_set'
    ? [{ sys_id: 'd'.repeat(32), name: 'Some other set', state: 'loaded' }] : []));
  await assert.rejects(() => sdk.importUpdateSet(xml, inspectUpdateSetXML(xml)), /refusing to overwrite/);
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
  const mock = await promotionMock(t, { found });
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

  // A preview that failed for another reason leaves the set unpreviewed, or only the problems an earlier preview found. A cancelled one is never a result.
  for (const options of [{ tracker: { state: 'loaded' } }, { tracker: { status: '4' }, found }, { state: 'previewed', problems: [problem('1')] }, {}]) {
    const failing = await promotionMock(t, options);
    const failed = await failing.run(['updatesets', 'preview', 'Passes', '--yes']);
    assert.equal(failed.exit, 1, failed.stdout);
    assert.match(failed.envelope.error, /^Update set preview did not succeed \((?:Failed|Cancelled)\): Preview problems for Passes/);
  }
});
