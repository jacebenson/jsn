import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runRequesterCatalog, readEnvironment, findUncertainSubmission, exitCodeFor } from '../scripts/acceptance/requester-catalog.mjs';

const ID = 'a'.repeat(32);
const USER = 'b'.repeat(32);
const REQUEST = 'c'.repeat(32);
const RITM = 'd'.repeat(32);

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
    JSN_ACCEPTANCE_REQUESTER_PROFILE: 'abel',
    JSN_ACCEPTANCE_REQUESTER_ITEM: 'Standard Laptop',
    JSN_ACCEPTANCE_REQUESTER_VARIABLES_FILE: workspace.variablesFile,
    JSN_ACCEPTANCE_CLI: workspace.cliPath,
    JSN_ACCEPTANCE_REQUESTER_JOURNAL: workspace.journal,
    ...extra,
  };
}

const inspectData = {
  sys_id: ID, name: 'Standard Laptop', variables_reported: true,
  variables: [
    { name: 'storage', label: 'Choose the storage', mandatory: true, default_value: '128', choices: [{ value: '128', label: '128 GB' }, { value: '256', label: '256 GB' }] },
    { name: 'notes', label: 'Notes', mandatory: false },
  ],
  required_variables: ['storage'],
};

function fakeRun({ orderStatus = 0, orderEnvelope, ritmDenied = false, showEnvelope, requestsRead, deleteDenied = false } = {}) {
  const calls = [];
  const run = async (cliPath, args, options) => {
    calls.push({ cliPath, args: [...args], options });
    const json = data => ({ status: 0, stdout: JSON.stringify({ ok: true, data }), stderr: '' });
    if (args[0] === 'catalogitems' && args[1] === 'show') return showEnvelope || json(inspectData);
    if (args[0] === 'catalogitems' && args[1] === 'order' && args.includes('--dry-run')) return json({ submitted: false, item_id: ID, required_variables: ['storage'] });
    if (args[0] === 'catalogitems' && args[1] === 'order') {
      if (orderStatus !== 0) return { status: orderStatus, stdout: '', stderr: 'Synthetic order denial' };
      return { status: 0, stdout: JSON.stringify(orderEnvelope || { ok: true, data: {
        submitted: true, request_id: REQUEST, request_number: 'REQ001',
        requested_items: [{ sys_id: RITM, number: 'RITM001' }],
      } }), stderr: '' };
    }
    if (args[0] === 'auth' && args[1] === 'status') return json({ context: { user: { sys_id: USER, user_name: 'abel.tuter' } } });
    if (args[0] === 'records' && args[1] === 'get') return json({ sys_id: REQUEST, number: 'REQ001' });
    if (args[0] === 'requests' && args[1] === 'show') {
      if (ritmDenied) return { status: 1, stdout: JSON.stringify({ ok: false, error: 'Access forbidden (HTTP 403)' }), stderr: '' };
      return json(requestsRead || {
        sys_id: RITM, number: 'RITM001', requested_for: { value: USER, display_value: 'Abel Tuter' },
        _variables: [{ question: 'Choose the storage', value: '128 GB' }, { question: 'Notes', value: 'hello' }],
      });
    }
    if (args[0] === 'records' && args[1] === 'delete') {
      if (deleteDenied) return { status: 1, stdout: JSON.stringify({ ok: false, error: 'Access forbidden (HTTP 403)' }), stderr: '' };
      return json({ sys_id: args[args.indexOf('--sys-id') + 1], deleted: true });
    }
    throw new Error(`unexpected fixture command: ${args.join(' ')}`);
  };
  return { run, calls };
}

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
  assert.equal(calls.some(call => call.args[1] === 'order' && !call.args.includes('--dry-run')), false);
  assert.equal(fs.existsSync(workspace.journal), false);
});

test('inspection, preview, exactly one submission, persisted answers and requested-for all verify', async t => {
  const workspace = tempWorkspace(t);
  const { run, calls } = fakeRun();
  const result = await runRequesterCatalog({ env: baseEnv(workspace, { JSN_ACCEPTANCE_REQUESTER_ALLOW_WRITES: '1', JSN_ACCEPTANCE_REQUESTER_CLEANUP: '1' }), cwd: workspace.root, run });
  assert.equal(result.status, 'passed');
  assert.equal(result.stage, 'verified');
  assert.deepEqual(result.item, { sys_id: ID, name: 'Standard Laptop' });
  assert.deepEqual(result.request, { sys_id: REQUEST, number: 'REQ001' });
  assert.deepEqual(result.requested_items, [{ sys_id: RITM, number: 'RITM001' }]);
  assert.equal(result.requested_for, USER);
  assert.deepEqual(result.answers_verified.sort(), ['notes', 'storage']);
  assert.equal(result.cleanup.attempted, true);
  assert.deepEqual(result.cleanup.deleted.map(row => row.table), ['sc_req_item', 'sc_request']);

  const orderCalls = calls.filter(call => call.args[0] === 'catalogitems' && call.args[1] === 'order' && !call.args.includes('--dry-run'));
  assert.equal(orderCalls.length, 1);
  assert.ok(orderCalls[0].args.includes('--yes'));
  assert.equal(orderCalls[0].args.includes('--requested-for'), false);
  const journal = fs.readFileSync(workspace.journal, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(journal.map(event => event.event), ['submission_started', 'submitted']);
  assert.equal(journal[0].variable_names.sort().join(','), 'notes,storage');
  assert.equal(JSON.stringify(journal[0]).includes('hello'), false);
});

test('a denied requester inspection fails before any preview or write', async t => {
  const workspace = tempWorkspace(t);
  const { run, calls } = fakeRun({ showEnvelope: { status: 1, stdout: '', stderr: 'Access forbidden (HTTP 403): Synthetic denial' } });
  const result = await runRequesterCatalog({ env: baseEnv(workspace, { JSN_ACCEPTANCE_REQUESTER_ALLOW_WRITES: '1' }), cwd: workspace.root, run });
  assert.equal(result.status, 'failed');
  assert.equal(result.stage, 'inspect');
  assert.equal(calls.some(call => call.args[1] === 'order'), false);
  assert.equal(fs.existsSync(workspace.journal), false);
});

test('an unreported variable list is a failure, not an empty successful inspection', async t => {
  const workspace = tempWorkspace(t);
  const { run, calls } = fakeRun({ showEnvelope: { status: 0, stdout: JSON.stringify({ ok: true, data: { sys_id: ID, name: 'Standard Laptop', variables: [], variables_reported: false } }), stderr: '' } });
  const result = await runRequesterCatalog({ env: baseEnv(workspace, { JSN_ACCEPTANCE_REQUESTER_ALLOW_WRITES: '1' }), cwd: workspace.root, run });
  assert.equal(result.status, 'failed');
  assert.equal(result.stage, 'inspect');
  assert.equal(calls.some(call => call.args[1] === 'order'), false);
});

test('missing required answers and invalid choice values block before the journal or POST', async t => {
  const workspace = tempWorkspace(t, { notes: 'only optional' });
  const { run, calls } = fakeRun();
  const required = {
    ...inspectData,
    variables: [
      { name: 'storage', label: 'Choose the storage', mandatory: true, choices: [{ value: '128', label: '128 GB' }, { value: '256', label: '256 GB' }] },
      { name: 'notes', label: 'Notes', mandatory: false },
    ],
  };
  const missingCalls = [];
  const missingRun = async (cliPath, args, options) => {
    missingCalls.push(args);
    if (args[0] === 'catalogitems' && args[1] === 'show') return { status: 0, stdout: JSON.stringify({ ok: true, data: required }), stderr: '' };
    return run(cliPath, args, options);
  };
  const missing = await runRequesterCatalog({ env: baseEnv(workspace, { JSN_ACCEPTANCE_REQUESTER_ALLOW_WRITES: '1' }), cwd: workspace.root, run: missingRun });
  assert.equal(missing.status, 'blocked');
  assert.deepEqual(missing.missing_answers, ['storage']);
  assert.equal(missingCalls.some(args => args[1] === 'order'), false);
  assert.equal(calls.length, 0);

  const bad = tempWorkspace(t, { storage: '999', notes: 'x' });
  const second = fakeRun();
  const invalid = await runRequesterCatalog({ env: baseEnv(bad, { JSN_ACCEPTANCE_REQUESTER_ALLOW_WRITES: '1' }), cwd: bad.root, run: second.run });
  assert.equal(invalid.status, 'blocked');
  assert.deepEqual(invalid.invalid_choices, [{ name: 'storage', value: '999', allowed: ['128', '256'] }]);
  assert.equal(second.calls.some(call => call.args[1] === 'order'), false);
});

test('an uncertain prior submission blocks replay before a second POST', async t => {
  const workspace = tempWorkspace(t);
  const key = `abel||${ID}`;
  fs.writeFileSync(workspace.journal, JSON.stringify({ event: 'submission_started', attempt: 'previous', key }) + '\n');
  assert.deepEqual(findUncertainSubmission(workspace.journal, key), { key, attempt: 'previous', reason: 'a prior submission did not record an outcome' });
  const { run, calls } = fakeRun();
  const result = await runRequesterCatalog({ env: baseEnv(workspace, { JSN_ACCEPTANCE_REQUESTER_ALLOW_WRITES: '1' }), cwd: workspace.root, run });
  assert.equal(result.status, 'blocked');
  assert.equal(result.stage, 'journal');
  assert.equal(calls.some(call => call.args[1] === 'order' && !call.args.includes('--dry-run')), false);
});

test('a failed or non-confirming submission is reported as uncertain and never replayed', async t => {
  for (const failure of [{ orderStatus: 1 }, { orderEnvelope: { ok: true, data: { submitted: false } } }]) {
    const workspace = tempWorkspace(t);
    const { run, calls } = fakeRun(failure);
    const result = await runRequesterCatalog({ env: baseEnv(workspace, { JSN_ACCEPTANCE_REQUESTER_ALLOW_WRITES: '1' }), cwd: workspace.root, run });
    assert.equal(result.status, 'failed');
    assert.equal(result.stage, 'submit');
    assert.equal(result.submission_uncertain, true);
    assert.equal(result.do_not_retry, true);
    assert.equal(calls.filter(call => call.args[0] === 'catalogitems' && call.args[1] === 'order' && !call.args.includes('--dry-run')).length, 1);
    const journal = fs.readFileSync(workspace.journal, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(journal.map(event => event.event), ['submission_started', 'submission_failed']);
  }
});

test('a denied requested-item readback fails verification but keeps the placed request ids for follow-up', async t => {
  const workspace = tempWorkspace(t);
  const { run } = fakeRun({ ritmDenied: true });
  const result = await runRequesterCatalog({ env: baseEnv(workspace, { JSN_ACCEPTANCE_REQUESTER_ALLOW_WRITES: '1' }), cwd: workspace.root, run });
  assert.equal(result.status, 'failed');
  assert.equal(result.stage, 'verify');
  assert.equal(result.request_id, REQUEST);
  assert.deepEqual(result.requested_items, [{ sys_id: RITM, number: 'RITM001' }]);
  assert.equal(result.do_not_retry, true);
});

test('without cleanup opt-in the exact created ids are retained, not deleted', async t => {
  const workspace = tempWorkspace(t);
  const { run, calls } = fakeRun();
  const result = await runRequesterCatalog({ env: baseEnv(workspace, { JSN_ACCEPTANCE_REQUESTER_ALLOW_WRITES: '1' }), cwd: workspace.root, run });
  assert.equal(result.status, 'passed');
  assert.equal(result.cleanup.attempted, false);
  assert.deepEqual(result.cleanup.retained.map(row => [row.table, row.sys_id]), [['sc_request', REQUEST], ['sc_req_item', RITM]]);
  assert.equal(calls.some(call => call.args[0] === 'records' && call.args[1] === 'delete'), false);
});

test('a denied opt-in cleanup still passes verification and retains the exact ids it created', async t => {
  const workspace = tempWorkspace(t);
  const { run } = fakeRun({ deleteDenied: true });
  const result = await runRequesterCatalog({ env: baseEnv(workspace, { JSN_ACCEPTANCE_REQUESTER_ALLOW_WRITES: '1', JSN_ACCEPTANCE_REQUESTER_CLEANUP: '1' }), cwd: workspace.root, run });
  assert.equal(result.status, 'passed');
  assert.equal(result.cleanup.attempted, true);
  assert.deepEqual(result.cleanup.deleted, []);
  assert.deepEqual(result.cleanup.retained.map(row => [row.table, row.sys_id]), [['sc_req_item', RITM], ['sc_request', REQUEST]]);
});

test('environment parsing validates quantity, JSON object answers and explicit opt-ins', async t => {
  const workspace = tempWorkspace(t, ['not', 'an', 'object']);
  const parsed = readEnvironment(baseEnv(workspace, { JSN_ACCEPTANCE_REQUESTER_QUANTITY: '0' }), { cwd: workspace.root });
  assert.ok(parsed.missing.some(item => item.includes('QUANTITY')));
  assert.ok(parsed.missing.some(item => item.includes('JSON object')));
  assert.equal(parsed.allowWrites, false);
  assert.equal(parsed.cleanup, false);
});
