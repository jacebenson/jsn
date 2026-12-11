import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs, actorMatches, assertOwnPending, runRequesterApprovals, Blocked } from '../scripts/acceptance/requester-approvals.mjs';

const ABEL = 'a'.repeat(32);
const ADMIN = 'b'.repeat(32);
const APPROVAL = 'c'.repeat(32);
const INSTANCE = 'https://synthetic.invalid';

function tempOutput() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'requester-approvals-'));
}

function fixture({ identity = { sys_id: ABEL, user_name: 'abel.tuter' }, owner = ABEL, initial = 'requested', persisted = 'approved', output = '' } = {}) {
  const calls = [];
  let state = initial;
  let journalAtDecision = '';
  const command = (args) => {
    calls.push(args);
    if (args[0] === 'rest') return { exitCode: 0, json: { ok: true, data: { result: { user_sys_id: identity.sys_id, user_name: identity.user_name } } } };
    if (args[0] !== 'approvals') return { exitCode: 1, json: null };
    if (args[1] === 'list') return { exitCode: 0, json: { ok: true, data: { records: [{ approval_id: APPROVAL, commands: { approve: `jsn approvals approve ${APPROVAL}`, reject: `jsn approvals reject ${APPROVAL}` } }] } } };
    if (args[1] === 'show') return { exitCode: 0, json: { ok: true, data: { approval: { sys_id: APPROVAL, state, approver_sys_id: owner, updated_by: identity.user_name }, target: { number: 'RITM0010001' }, commands: { approve: `jsn approvals approve ${APPROVAL}`, reject: `jsn approvals reject ${APPROVAL}` } } } };
    if (args[1] === 'approve' || args[1] === 'reject') {
      const file = path.join(output, 'requester-approvals-journal.jsonl');
      journalAtDecision = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      state = persisted;
      return { exitCode: 0, json: { ok: true, data: { state: { value: args[1] === 'approve' ? 'approved' : 'rejected' } } } };
    }
    return { exitCode: 1, json: null };
  };
  return { calls, command, journalAtDecision: () => journalAtDecision };
}

test('parseArgs requires a profile, non-admin actor, raw approval IDs, and an out-of-repo output', () => {
  const output = tempOutput();
  const options = parseArgs(['--profile', 'pdi', '--actor', 'abel.tuter', '--approve', APPROVAL, '--reject', ADMIN, '--output', output, '--confirm-writes']);
  assert.equal(options.approve, APPROVAL);
  assert.equal(options.reject, ADMIN);
  assert.equal(options.confirmWrites, true);
  assert.throws(() => parseArgs(['--profile', 'pdi', '--actor', 'abel.tuter', '--approve', 'bad', '--output', output]), Blocked);
  assert.throws(() => parseArgs(['--profile', 'pdi', '--actor', 'abel.tuter', '--approve', APPROVAL]), Blocked);
});

test('identity and ownership gates block before any decision', async () => {
  assert.equal(actorMatches({ sys_id: ABEL, user_name: 'abel.tuter' }, 'abel.tuter'), true);
  assert.equal(actorMatches({ sys_id: ABEL, user_name: 'abel.tuter' }, 'other.user'), false);
  assert.throws(() => assertOwnPending({ approval: { sys_id: APPROVAL, state: 'requested', approver_sys_id: ADMIN } }, { sys_id: ABEL }), /another user/);

  const other = fixture({ owner: ADMIN });
  await assert.rejects(runRequesterApprovals({ options: { profile: 'pdi', actor: 'abel.tuter', target: '', output: tempOutput(), approve: APPROVAL, reject: '', confirmWrites: true }, command: other.command }), /another user/);
  assert.equal(other.calls.some(call => call[1] === 'approve'), false);

  const wrongActor = fixture({ identity: { sys_id: ADMIN, user_name: 'admin' } });
  await assert.rejects(runRequesterApprovals({ options: { profile: 'pdi', actor: 'abel.tuter', target: '', output: tempOutput(), approve: APPROVAL, reject: '', confirmWrites: true }, command: wrongActor.command }), /not the requested actor/);
});

test('approve journals the exact ID before mutation and verifies the persisted row', async () => {
  const output = tempOutput();
  const f = fixture({ output });
  const report = await runRequesterApprovals({
    options: { profile: 'pdi', actor: 'abel.tuter', target: '', output, approve: APPROVAL, reject: '', confirmWrites: true },
    command: f.command,
  });
  assert.equal(report.status, 'passed');
  assert.equal(report.results[0].state, 'approved');
  assert.match(f.journalAtDecision(), new RegExp(`"event":"prepared".*"approval_id":"${APPROVAL}"`));
  const journal = fs.readFileSync(path.join(output, 'requester-approvals-journal.jsonl'), 'utf8');
  assert.match(journal, /"event":"verified"/);
  assert.equal(report.retained[0].sys_id, APPROVAL);
});

test('a persisted-state mismatch fails without a second decision', async () => {
  const f = fixture({ persisted: 'requested' });
  await assert.rejects(runRequesterApprovals({
    options: { profile: 'pdi', actor: 'abel.tuter', target: '', output: tempOutput(), approve: APPROVAL, reject: '', confirmWrites: true },
    command: f.command,
  }), /persisted state is requested/);
  assert.equal(f.calls.filter(call => call[1] === 'approve').length, 1);
});
