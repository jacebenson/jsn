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

function fixture({ identity = { sys_id: ABEL, user_name: 'abel.tuter' }, verifier = { sys_id: ADMIN, user_name: 'verifier.admin' }, owner = ABEL, initial = 'requested', persisted = 'approved', output = '', actorRoles = [], verifierIsAdmin = true } = {}) {
  const calls = [];
  let state = initial;
  let journalAtDecision = '';
  const command = (args, overrides = {}) => {
    calls.push({ args, overrides });
    if (args[0] === 'rest') {
      const who = overrides.profile === 'verifier' ? verifier : identity;
      return { exitCode: 0, json: { ok: true, data: { result: { user_sys_id: who.sys_id, user_name: who.user_name } } } };
    }
    if (args[0] === 'records' && args[1] === 'list') {
      const query = args[args.indexOf('--query') + 1] || '';
      if (query.includes('role.name=admin')) {
        const proof = overrides.profile === 'verifier' ? verifierIsAdmin : false;
        return { exitCode: 0, json: { ok: true, data: { records: proof ? [{ sys_id: 'd'.repeat(32), user: { value: verifier.sys_id }, role: { display_value: 'admin', value: 'f'.repeat(32) } }] : [], pagination: { total: proof ? 1 : 0, hasMore: false } } } };
      }
      return { exitCode: 0, json: { ok: true, data: { records: actorRoles, pagination: { total: actorRoles.length, hasMore: false } } } };
    }
    if (args[0] !== 'approvals') return { exitCode: 1, json: null };
    if (args[1] === 'list') {
      const suffix = `--profile pdi${overrides.impersonate ? ` --impersonate ${overrides.impersonate}` : ''}`;
      return { exitCode: 0, json: { ok: true, data: { records: [{ approval_id: APPROVAL, commands: { approve: `jsn approvals approve ${APPROVAL} ${suffix}`, reject: `jsn approvals reject ${APPROVAL} ${suffix}` } }], context: { instance_url: INSTANCE } } } };
    }
    if (args[1] === 'show') {
      const suffix = `--profile pdi${overrides.impersonate ? ` --impersonate ${overrides.impersonate}` : ''}`;
      return { exitCode: 0, json: { ok: true, data: { approval: { sys_id: APPROVAL, state, approver_sys_id: owner, updated_by: identity.user_name }, target: { number: 'RITM0010001' }, commands: { approve: `jsn approvals approve ${APPROVAL} ${suffix}`, reject: `jsn approvals reject ${APPROVAL} ${suffix}` } } } };
    }
    if (args[1] === 'approve' || args[1] === 'reject') {
      const file = path.join(output, 'requester-approvals-journal.jsonl');
      journalAtDecision = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      state = persisted;
      return { exitCode: 0, json: { ok: true, data: { state: args[1] === 'approve' ? 'approved' : 'rejected' } } };
    }
    return { exitCode: 1, json: null };
  };
  return { calls, command, journalAtDecision: () => journalAtDecision };
}

const baseOptions = (overrides = {}) => ({ profile: 'pdi', impersonate: '', verifierProfile: 'verifier', actor: 'abel.tuter', target: '', output: tempOutput(), approve: APPROVAL, reject: '', confirmWrites: true, ...overrides });

test('parseArgs requires profile/actor/raw IDs/out-of-repo output and accepts impersonation plus verifier', () => {
  const output = tempOutput();
  const options = parseArgs(['--profile', 'pdi', '--impersonate', 'abel.tuter', '--verifier-profile', 'verifier', '--actor', 'abel.tuter', '--approve', APPROVAL, '--reject', ADMIN, '--output', output, '--confirm-writes']);
  assert.equal(options.approve, APPROVAL);
  assert.equal(options.reject, ADMIN);
  assert.equal(options.impersonate, 'abel.tuter');
  assert.equal(options.verifierProfile, 'verifier');
  assert.equal(options.confirmWrites, true);
  assert.throws(() => parseArgs(['--profile', 'pdi', '--actor', 'abel.tuter', '--approve', 'bad', '--output', output]), Blocked);
  assert.throws(() => parseArgs(['--profile', 'pdi', '--actor', 'abel.tuter', '--approve', APPROVAL]), Blocked);
});

test('identity, ownership and admin-role gates block before any decision', async () => {
  assert.equal(actorMatches({ sys_id: ABEL, user_name: 'abel.tuter' }, 'abel.tuter'), true);
  assert.equal(actorMatches({ sys_id: ABEL, user_name: 'abel.tuter' }, 'other.user'), false);
  assert.throws(() => assertOwnPending({ approval: { sys_id: APPROVAL, state: 'requested', approver_sys_id: ADMIN } }, { sys_id: ABEL }, APPROVAL), /another user/);
  assert.throws(() => assertOwnPending({ approval: { sys_id: ADMIN, state: 'requested', approver_sys_id: ABEL } }, { sys_id: ABEL }, APPROVAL), /not requested/);

  const other = fixture({ owner: ADMIN });
  await assert.rejects(runRequesterApprovals({ options: baseOptions(), command: other.command }), /another user/);
  assert.equal(other.calls.some(call => call.args[1] === 'approve'), false);

  const wrongActor = fixture({ identity: { sys_id: ADMIN, user_name: 'root' }, actorRoles: [{ role: { display_value: 'admin' } }] });
  await assert.rejects(runRequesterApprovals({ options: baseOptions(), command: wrongActor.command }), /not the requested actor/);
});

test('a verifier proves admin and attests the actor role list is non-admin', async () => {
  const f = fixture();
  const report = await runRequesterApprovals({ options: baseOptions({ impersonate: 'abel.tuter', verifierProfile: 'verifier' }), command: f.command });
  assert.equal(report.status, 'passed');
  assert.ok(f.calls.some(call => call.args[0] === 'records' && call.args.some(arg => String(arg).includes('role.name=admin')) && call.overrides.profile === 'verifier'));
  const identityRead = f.calls.find(call => call.args[0] === 'rest' && call.overrides.profile !== 'verifier');
  assert.ok(identityRead.args.includes('--impersonate-writes'));
  assert.equal(identityRead.args[identityRead.args.indexOf('--method') + 1], 'GET');
  assert.ok(f.calls.find(call => call.args[1] === 'approve').args.includes('--impersonate-writes'));
  for (const call of f.calls.filter(call => call.args[0] === 'records')) {
    assert.equal(call.args[call.args.indexOf('--display-values') + 1], 'both');
  }
});

test('role proof requires a verifier and does not confuse scoped admin roles with full admin', async () => {
  const missing = fixture();
  await assert.rejects(runRequesterApprovals({ options: baseOptions({ verifierProfile: '' }), command: missing.command }), /verifier-profile/);
  assert.equal(missing.calls.some(call => call.args[1] === 'approve'), false);
  const scoped = fixture({ actorRoles: [{ role: { display_value: 'catalog_admin' } }] });
  const report = await runRequesterApprovals({ options: baseOptions(), command: scoped.command });
  assert.equal(report.status, 'passed');
});

test('an admin actor role blocks even with a non-admin-sounding user name', async () => {
  const f = fixture({ identity: { sys_id: ADMIN, user_name: 'root' }, actorRoles: [{ role: { display_value: 'admin' } }] });
  await assert.rejects(runRequesterApprovals({ options: baseOptions({ actor: 'root' }), command: f.command }), /holds the admin role/);
});

test('approve journals the exact ID before mutation and verifies the persisted row', async () => {
  const output = tempOutput();
  const f = fixture({ output });
  const report = await runRequesterApprovals({
    options: baseOptions({ output, impersonate: 'abel.tuter' }),
    command: f.command,
  });
  assert.equal(report.status, 'passed');
  assert.equal(report.results[0].state, 'approved');
  assert.match(f.journalAtDecision(), new RegExp(`"event":"prepared".*"approval_id":"${APPROVAL}"`));
  const journal = fs.readFileSync(path.join(output, 'requester-approvals-journal.jsonl'), 'utf8');
  assert.match(journal, /"event":"verified"/);
  assert.equal(report.retained[0].sys_id, APPROVAL);
});

test('a persisted-state mismatch fails without a second decision and a dirty journal is refused', async () => {
  const f = fixture({ persisted: 'requested' });
  await assert.rejects(runRequesterApprovals({ options: baseOptions(), command: f.command }), /persisted state is requested/);
  assert.equal(f.calls.filter(call => call.args[1] === 'approve').length, 1);

  const output = tempOutput();
  fs.writeFileSync(path.join(output, 'requester-approvals-journal.jsonl'), '{"event":"prepared"}\n');
  const dirty = fixture();
  await assert.rejects(runRequesterApprovals({ options: baseOptions({ output }), command: dirty.command }), /already has an approval run/);
});
