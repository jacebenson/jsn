import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runRequesterCatalog, readEnvironment, findUncertainSubmission, exitCodeFor } from '../scripts/acceptance/requester-catalog.mjs';

const ID = 'a'.repeat(32);
const USER = 'b'.repeat(32);
const VERIFIER = 'e'.repeat(32);
const REQUEST = 'c'.repeat(32);
const RITM = 'd'.repeat(32);
const ADMIN_ROLE = 'f'.repeat(32);

function tempWorkspace(t, variables = { storage: '128', notes: 'hello' }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-requester-e2e-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const variablesFile = path.join(root, 'answers.json');
  fs.writeFileSync(variablesFile, JSON.stringify(variables));
  const cliPath = path.join(root, 'jsn.js');
  fs.writeFileSync(cliPath, '// fixture CLI placeholder\n');
  return { root, variablesFile, cliPath, journal: path.join(root, 'journal.jsonl') };
}

function baseEnv(workspace, extra = {}) {
  return {
    JSN_ACCEPTANCE_REQUESTER_PROFILE: 'abel-profile',
    JSN_ACCEPTANCE_VERIFIER_PROFILE: 'verifier',
    JSN_ACCEPTANCE_REQUESTER_ITEM: 'Standard Laptop',
    JSN_ACCEPTANCE_REQUESTER_VARIABLES_FILE: workspace.variablesFile,
    JSN_ACCEPTANCE_CLI: workspace.cliPath,
    JSN_ACCEPTANCE_REQUESTER_JOURNAL: workspace.journal,
    ...extra,
  };
}

const inspectData = {
  sys_id: ID, name: 'Standard Laptop', variables_source: 'catalog_api', variables_reported: true,
  variables: [
    { name: 'storage', label: 'Choose the storage', mandatory: true, default_value: '128', display_value: '128 GB', choices: [{ value: '128', label: '128 GB' }, { value: '256', label: '256 GB' }] },
    { name: 'acrobat', label: 'Adobe Acrobat', mandatory: false, default_value: false, choices: [] },
    { name: 'notes', label: 'Notes', mandatory: false },
  ],
  required_variables: ['storage'],
};

const ok = data => ({ status: 0, stdout: JSON.stringify({ ok: true, data }), stderr: '' });

function fakeRun({
  orderStatus = 0, orderEnvelope, orderResult, showEnvelope, requestsRead, targetRoles = [],
  targetIncomplete = false, verifierAdmin = true, actorIdentity = 'abel.tuter', localProfiles,
} = {}) {
  const calls = [];
  const run = async (cliPath, args, options) => {
    calls.push({ cliPath, args: [...args], options });
    if (args[0] === 'catalogitems' && args[1] === 'show') return showEnvelope || ok(inspectData);
    if (args[0] === 'catalogitems' && args[1] === 'order' && args.includes('--dry-run')) return ok({ submitted: false, item_id: ID, required_variables: ['storage'] });
    if (args[0] === 'catalogitems' && args[1] === 'order') {
      assert.ok(args.includes('--force'), 'the real catalog order confirmation accepts --force, not --yes');
      if (orderResult) return orderResult;
      if (orderStatus !== 0) return { status: orderStatus, stdout: JSON.stringify({ ok: false, error: 'Synthetic order denial', status: orderStatus }), stderr: '' };
      return { status: 0, stdout: JSON.stringify(orderEnvelope || { ok: true, data: {
        submitted: true, request_id: REQUEST, request_number: 'REQ001',
        requested_items: [{ sys_id: RITM, number: 'RITM001' }],
      } }), stderr: '' };
    }
    if (args[0] === 'rest') {
      if (args.includes('--impersonate') && !args.includes('--impersonate-writes')) {
        return { status: 1, stdout: JSON.stringify({ ok: false, code: 'confirmation_required' }), stderr: '' };
      }
      const profile = args[args.indexOf('--profile') + 1];
      const verifier = profile === 'verifier' || (profile === 'dev506821' && !args.includes('--impersonate'));
      return ok({ result: [{ sys_id: verifier ? VERIFIER : USER, user_name: verifier ? 'verifier' : actorIdentity }] });
    }
    if (args[0] === 'auth' && args[1] === 'status' && args.includes('--local')) {
      return ok({ profiles: localProfiles || [
        { name: 'abel-profile', instance: 'https://example.invalid' },
        { name: 'verifier', instance: 'https://example.invalid' },
      ] });
    }
    if (args[0] === 'auth' && args[1] === 'status') return ok({ profiles: [] });
    if (args[0] === 'records' && args[1] === 'list' && args.includes('sys_user_has_role')) {
      assert.equal(args[args.indexOf('--display-values') + 1], 'both', 'role evidence needs raw identities plus display labels');
      const query = args[args.indexOf('--query') + 1] || '';
      if (query.includes('role.name=admin')) {
        return ok({
          records: verifierAdmin ? [{ sys_id: '1'.repeat(32), user: { value: VERIFIER }, role: { value: ADMIN_ROLE, display_value: 'admin' } }] : [],
          pagination: { total: verifierAdmin ? 1 : 0, hasMore: false },
        });
      }
      return ok({
        records: targetRoles.map((role, index) => ({ sys_id: String(index + 2).repeat(32).slice(0, 32), user: { value: USER }, role: { value: String(index + 3).repeat(32).slice(0, 32), display_value: role } })),
        pagination: { total: targetRoles.length, hasMore: targetIncomplete },
      });
    }
    if (args[0] === 'records' && args[1] === 'get') return ok({ sys_id: REQUEST, number: 'REQ001' });
    if (args[0] === 'requests' && args[1] === 'show') {
      return ok(requestsRead || {
        sys_id: RITM, number: 'RITM001', requested_for: { value: USER, display_value: 'Abel Tuter' },
        _variables: [{ question: 'Choose the storage', value: '128 GB' }, { question: 'Notes', value: 'hello' }],
      });
    }
    throw new Error(`unexpected fixture command: ${args.join(' ')}`);
  };
  return { run, calls };
}

const writes = calls => calls.filter(call => call.args[0] === 'catalogitems' && call.args[1] === 'order' && !call.args.includes('--dry-run'));

test('missing prerequisites block without invoking the candidate CLI', async t => {
  const workspace = tempWorkspace(t);
  const result = await runRequesterCatalog({ env: { JSN_ACCEPTANCE_CLI: workspace.cliPath }, cwd: workspace.root, run: async () => { throw new Error('must not run'); } });
  assert.equal(result.status, 'blocked');
  assert.equal(result.stage, 'prerequisites');
  assert.ok(result.missing.some(item => item.includes('REQUESTER_PROFILE')));
  assert.ok(result.missing.some(item => item.includes('VARIABLES_FILE')));
  assert.notEqual(exitCodeFor(result), 0);
});

test('preview is read-only and write-disabled runs are blocked, never passed', async t => {
  const workspace = tempWorkspace(t);
  const { run, calls } = fakeRun();
  const result = await runRequesterCatalog({ env: baseEnv(workspace), cwd: workspace.root, run });
  assert.equal(result.status, 'blocked');
  assert.equal(result.stage, 'preview');
  assert.equal(writes(calls).length, 0);
  assert.equal(calls.some(call => call.args[0] === 'records'), false);
});

test('definition-sourced inspection is rejected as not requester-accessible', async t => {
  const workspace = tempWorkspace(t);
  const { run, calls } = fakeRun({ showEnvelope: ok({ ...inspectData, variables_source: 'item_option_new' }) });
  const result = await runRequesterCatalog({ env: baseEnv(workspace, { JSN_ACCEPTANCE_REQUESTER_ALLOW_WRITES: '1' }), cwd: workspace.root, run });
  assert.equal(result.status, 'failed');
  assert.equal(result.stage, 'inspect');
  assert.equal(calls.some(call => call.args[1] === 'order'), false);
});

test('profile mode orders as the requester and verifies role and answers with the separate verifier', async t => {
  const workspace = tempWorkspace(t);
  const { run, calls } = fakeRun();
  const result = await runRequesterCatalog({ env: baseEnv(workspace, { JSN_ACCEPTANCE_REQUESTER_ALLOW_WRITES: '1' }), cwd: workspace.root, run });
  assert.equal(result.status, 'passed');
  assert.equal(result.stage, 'verified');
  assert.deepEqual(result.request, { sys_id: REQUEST, number: 'REQ001' });
  assert.deepEqual(result.requested_items, [{ sys_id: RITM, number: 'RITM001' }]);
  assert.equal(result.requested_for, USER);
  assert.deepEqual(result.answers_verified.sort(), ['notes', 'storage']);
  assert.deepEqual(result.retained.map(row => row.table), ['sc_request', 'sc_req_item']);

  for (const call of calls.filter(call => call.args[0] === 'catalogitems' || (call.args[0] === 'rest' && call.args[call.args.indexOf('--profile') + 1] === 'abel-profile'))) {
    assert.equal(call.args.includes('--profile'), true);
    assert.equal(call.args[call.args.indexOf('--profile') + 1], 'abel-profile');
    assert.equal(call.args.includes('--impersonate'), false);
  }
  for (const call of calls.filter(call => call.args[0] === 'records' || (call.args[0] === 'requests' && call.args[1] === 'show'))) {
    assert.equal(call.args[call.args.indexOf('--profile') + 1], 'verifier');
    assert.equal(call.args.includes('--impersonate'), false);
  }
  assert.equal(writes(calls).length, 1);
  assert.equal(calls.filter(call => call.args[0] === 'auth' && call.args.includes('--local')).length, 1);
});

test('actor mode pins the requester and explicitly approves only submission and the identity REST GET', async t => {
  const workspace = tempWorkspace(t);
  const { run, calls } = fakeRun();
  const env = baseEnv(workspace, {
    JSN_ACCEPTANCE_REQUESTER_PROFILE: 'dev506821',
    JSN_ACCEPTANCE_VERIFIER_PROFILE: 'dev506821',
    JSN_ACCEPTANCE_REQUESTER_ACTOR: 'abel.tuter',
    JSN_ACCEPTANCE_REQUESTER_ALLOW_WRITES: '1',
  });
  const result = await runRequesterCatalog({ env, cwd: workspace.root, run });
  assert.equal(result.status, 'passed');
  const requesterCalls = calls.filter(call => ['catalogitems', 'rest'].includes(call.args[0]) && call.args.includes('--impersonate'));
  assert.ok(requesterCalls.length >= 4);
  for (const call of requesterCalls) assert.equal(call.args[call.args.indexOf('--impersonate') + 1], 'abel.tuter');
  const [submit] = writes(calls);
  assert.ok(submit.args.includes('--impersonate-writes'));
  const identityRead = requesterCalls.find(call => call.args[0] === 'rest');
  assert.ok(identityRead.args.includes('--impersonate-writes'));
  assert.equal(identityRead.args[identityRead.args.indexOf('--method') + 1], 'GET');
  assert.equal(calls.filter(call => call.args[0] === 'catalogitems' && call.args[1] === 'order' && call.args.includes('--dry-run')).some(call => call.args.includes('--impersonate-writes')), false);
  for (const call of calls.filter(call => call.args[0] === 'records' || call.args[0] === 'auth')) {
    assert.equal(call.args.includes('--impersonate'), false);
  }
});

test('actor mode blocks when the effective identity is not the requested actor', async t => {
  const workspace = tempWorkspace(t);
  const { run, calls } = fakeRun({ actorIdentity: 'someone.else' });
  const env = baseEnv(workspace, {
    JSN_ACCEPTANCE_REQUESTER_PROFILE: 'dev506821',
    JSN_ACCEPTANCE_VERIFIER_PROFILE: 'dev506821',
    JSN_ACCEPTANCE_REQUESTER_ACTOR: 'abel.tuter',
    JSN_ACCEPTANCE_REQUESTER_ALLOW_WRITES: '1',
  });
  const result = await runRequesterCatalog({ env, cwd: workspace.root, run });
  assert.equal(result.status, 'blocked');
  assert.equal(result.stage, 'identity');
  assert.equal(writes(calls).length, 0);
  assert.equal(fs.existsSync(workspace.journal), false);
});

test('an admin role on the ordering identity blocks, even when the profile name looks non-admin', async t => {
  const workspace = tempWorkspace(t);
  const { run, calls } = fakeRun({ targetRoles: ['itil', 'admin'] });
  const result = await runRequesterCatalog({ env: baseEnv(workspace, { JSN_ACCEPTANCE_REQUESTER_ALLOW_WRITES: '1' }), cwd: workspace.root, run });
  assert.equal(result.status, 'blocked');
  assert.equal(result.stage, 'role');
  assert.equal(writes(calls).length, 0);
});

test('verifier without admin membership evidence or with an incomplete target list blocks', async t => {
  const first = tempWorkspace(t);
  const noAdmin = fakeRun({ verifierAdmin: false });
  const missing = await runRequesterCatalog({ env: baseEnv(first, { JSN_ACCEPTANCE_REQUESTER_ALLOW_WRITES: '1' }), cwd: first.root, run: noAdmin.run });
  assert.equal(missing.status, 'blocked');
  assert.equal(missing.stage, 'role');
  assert.match(missing.error, /verifier profile has no admin membership evidence/);

  const second = tempWorkspace(t);
  const incomplete = fakeRun({ targetRoles: ['itil'], targetIncomplete: true });
  const result = await runRequesterCatalog({ env: baseEnv(second, { JSN_ACCEPTANCE_REQUESTER_ALLOW_WRITES: '1' }), cwd: second.root, run: incomplete.run });
  assert.equal(result.status, 'blocked');
  assert.equal(result.stage, 'role');
  assert.match(result.error, /incomplete/);
});

test('wrong default display label cannot verify a supplied choice', async t => {
  const workspace = tempWorkspace(t, { storage: '256', notes: 'hello' });
  const { run } = fakeRun({
    requestsRead: {
      sys_id: RITM, number: 'RITM001', requested_for: { value: USER },
      _variables: [{ question: 'Choose the storage', value: '128 GB' }, { question: 'Notes', value: 'hello' }],
    },
  });
  const result = await runRequesterCatalog({ env: baseEnv(workspace, { JSN_ACCEPTANCE_REQUESTER_ALLOW_WRITES: '1' }), cwd: workspace.root, run });
  assert.equal(result.status, 'failed');
  assert.equal(result.stage, 'verify');
  assert.match(result.error, /persisted answer for storage did not match/);
  assert.equal(result.do_not_retry, true);
  assert.deepEqual(result.retained.map(row => row.table), ['sc_request', 'sc_req_item']);
});

test('a supplied false checkbox must persist false; true or a missing row fails', async t => {
  const variables = { storage: '128', acrobat: false };
  for (const rows of [
    [{ question: 'Choose the storage', value: '128 GB' }, { question: 'Adobe Acrobat', value: 'true' }],
    [{ question: 'Choose the storage', value: '128 GB' }],
  ]) {
    const workspace = tempWorkspace(t, variables);
    const { run } = fakeRun({ requestsRead: { sys_id: RITM, number: 'RITM001', requested_for: { value: USER }, _variables: rows } });
    const result = await runRequesterCatalog({ env: baseEnv(workspace, { JSN_ACCEPTANCE_REQUESTER_ALLOW_WRITES: '1' }), cwd: workspace.root, run });
    assert.equal(result.status, 'failed');
    assert.match(result.error, /persisted answer for acrobat did not match/);
  }

  const good = tempWorkspace(t, variables);
  const passing = fakeRun({ requestsRead: { sys_id: RITM, number: 'RITM001', requested_for: { value: USER },
    _variables: [{ question: 'Choose the storage', value: '128 GB' }, { question: 'Adobe Acrobat', value: 'false' }] } });
  const result = await runRequesterCatalog({ env: baseEnv(good, { JSN_ACCEPTANCE_REQUESTER_ALLOW_WRITES: '1' }), cwd: good.root, run: passing.run });
  assert.equal(result.status, 'passed');
  assert.ok(result.answers_verified.includes('acrobat'));
});

test('a verifier readback denial fails with retained ids and the next run refuses to resubmit', async t => {
  const workspace = tempWorkspace(t);
  const denied = fakeRun();
  const original = denied.run;
  const run = async (cliPath, args, options) => {
    if (args[0] === 'requests' && args[1] === 'show') return { status: 1, stdout: JSON.stringify({ ok: false, error: 'Access forbidden (HTTP 403)', status: 403 }), stderr: '' };
    return original(cliPath, args, options);
  };
  const first = await runRequesterCatalog({ env: baseEnv(workspace, { JSN_ACCEPTANCE_REQUESTER_ALLOW_WRITES: '1' }), cwd: workspace.root, run });
  assert.equal(first.status, 'failed');
  assert.equal(first.stage, 'verify');
  assert.equal(first.submission_unverified, true);
  assert.deepEqual(first.retained.map(row => [row.table, row.sys_id]), [['sc_request', REQUEST], ['sc_req_item', RITM]]);

  const second = fakeRun();
  const again = await runRequesterCatalog({ env: baseEnv(workspace, { JSN_ACCEPTANCE_REQUESTER_ALLOW_WRITES: '1' }), cwd: workspace.root, run: second.run });
  assert.equal(again.status, 'blocked');
  assert.equal(again.stage, 'journal');
  assert.deepEqual(again.retained.map(row => [row.table, row.sys_id]), [['sc_request', REQUEST], ['sc_req_item', RITM]]);
  assert.equal(writes(second.calls).length, 0);
});

test('timeout or malformed submission leaves the attempt pending so a second run cannot POST again', async t => {
  for (const firstResult of [
    { status: null, timedOut: true, stdout: '', stderr: '' },
    { status: 0, stdout: '<html>not json</html>', stderr: '' },
  ]) {
    const workspace = tempWorkspace(t);
    const first = fakeRun({ orderResult: firstResult });
    const one = await runRequesterCatalog({ env: baseEnv(workspace, { JSN_ACCEPTANCE_REQUESTER_ALLOW_WRITES: '1' }), cwd: workspace.root, run: first.run });
    assert.equal(one.status, 'failed');
    assert.equal(one.stage, 'submit');
    assert.equal(one.submission_uncertain, true);
    assert.equal(writes(first.calls).length, 1);

    const second = fakeRun();
    const two = await runRequesterCatalog({ env: baseEnv(workspace, { JSN_ACCEPTANCE_REQUESTER_ALLOW_WRITES: '1' }), cwd: workspace.root, run: second.run });
    assert.equal(two.status, 'blocked');
    assert.equal(two.stage, 'journal');
    assert.equal(writes(second.calls).length, 0);
  }
});

test('a definitively rejected submission (4xx, no order identity) is the only failure that clears the attempt', async t => {
  const workspace = tempWorkspace(t);
  const rejected = fakeRun({ orderResult: { status: 0, stdout: JSON.stringify({ ok: false, code: 'forbidden', status: 403, error: 'Access forbidden (HTTP 403)' }), stderr: '' } });
  const first = await runRequesterCatalog({ env: baseEnv(workspace, { JSN_ACCEPTANCE_REQUESTER_ALLOW_WRITES: '1' }), cwd: workspace.root, run: rejected.run });
  assert.equal(first.status, 'failed');
  assert.equal(first.stage, 'submit');
  assert.equal(first.submission_uncertain, undefined);
  const journal = fs.readFileSync(workspace.journal, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(journal.map(event => event.event), ['submission_started', 'submission_rejected']);
  assert.equal(findUncertainSubmission(workspace.journal, `abel-profile|||${ID}`), null);
});

test('the role verifier and persisted-answer read use only the verifier profile', async t => {
  const workspace = tempWorkspace(t);
  const { run, calls } = fakeRun();
  await runRequesterCatalog({ env: baseEnv(workspace, { JSN_ACCEPTANCE_REQUESTER_ALLOW_WRITES: '1' }), cwd: workspace.root, run });
  const verifierReads = calls.filter(call => (call.args[0] === 'records' && call.args[1] === 'list') || (call.args[0] === 'requests' && call.args[1] === 'show') || (call.args[0] === 'records' && call.args[1] === 'get'));
  assert.ok(verifierReads.length >= 4);
  for (const call of verifierReads) {
    assert.equal(call.args[call.args.indexOf('--profile') + 1], 'verifier');
    assert.equal(call.args.includes('--impersonate'), false);
  }
});

test('a verifier profile bound to another instance blocks before identity or write', async t => {
  const workspace = tempWorkspace(t);
  const { run, calls } = fakeRun({ localProfiles: [
    { name: 'abel-profile', instance: 'https://example.invalid' },
    { name: 'verifier', instance: 'https://other.invalid' },
  ] });
  const result = await runRequesterCatalog({ env: baseEnv(workspace, { JSN_ACCEPTANCE_REQUESTER_ALLOW_WRITES: '1' }), cwd: workspace.root, run });
  assert.equal(result.status, 'blocked');
  assert.equal(result.stage, 'identity');
  assert.equal(writes(calls).length, 0);
});

test('without cleanup the exact created ids are retained, not deleted', async t => {
  const workspace = tempWorkspace(t);
  const { run, calls } = fakeRun();
  const result = await runRequesterCatalog({ env: baseEnv(workspace, { JSN_ACCEPTANCE_REQUESTER_ALLOW_WRITES: '1' }), cwd: workspace.root, run });
  assert.equal(result.status, 'passed');
  assert.deepEqual(result.retained.map(row => [row.table, row.sys_id]), [['sc_request', REQUEST], ['sc_req_item', RITM]]);
  assert.equal(calls.some(call => call.args[0] === 'records' && call.args[1] === 'delete'), false);
});

test('persisted free-text answers must match case exactly', async t => {
  const workspace = tempWorkspace(t, { storage: '128', notes: 'ExactCase' });
  const { run } = fakeRun({ requestsRead: {
    sys_id: RITM, number: 'RITM001', requested_for: { value: USER },
    _variables: [{ question: 'Choose the storage', value: '128 GB' }, { question: 'Notes', value: 'exactcase' }],
  } });
  const result = await runRequesterCatalog({ env: baseEnv(workspace, { JSN_ACCEPTANCE_REQUESTER_ALLOW_WRITES: '1' }), cwd: workspace.root, run });
  assert.equal(result.status, 'failed');
  assert.equal(result.stage, 'verify');
  assert.match(result.error, /persisted answer for notes did not match/);
});

test('environment parsing validates quantity, JSON object answers and explicit opt-ins', async t => {
  const workspace = tempWorkspace(t, ['not', 'an', 'object']);
  const parsed = readEnvironment(baseEnv(workspace, { JSN_ACCEPTANCE_REQUESTER_QUANTITY: '0' }), { cwd: workspace.root });
  assert.ok(parsed.missing.some(item => item.includes('QUANTITY')));
  assert.ok(parsed.missing.some(item => item.includes('JSON object')));
  assert.equal(parsed.allowWrites, false);
  assert.equal('cleanup' in parsed, false);
});
