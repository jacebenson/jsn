// Opt-in live requester-approval scenario.
//
// This is deliberately separate from the pinned acceptance producer: the
// producer must stay byte-identical, and this workflow mutates one approval
// that the operator already seeded for the named non-admin actor. It never
// creates or deletes fixtures, never impersonates, and never decides as admin.
//
// Usage:
//   node .github/scripts/acceptance/requester-approvals.mjs \
//     --profile <profile> --actor <user_name|sys_id> \
//     --approve <sys_id> [--reject <sys_id>] --output <dir> --confirm-writes
//
// The candidate CLI is the only instance entrypoint; no URL or credential is
// embedded here. Every mutation is journalled before it is sent, and the
// persisted approval is read back through the candidate `approvals show`.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const SYS_ID = /^[0-9a-f]{32}$/i;
const ACTIONS = { approve: 'approved', reject: 'rejected' };
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

export class Blocked extends Error {
  constructor(message) {
    super(message);
    this.status = 'blocked-prerequisite';
  }
}

export function parseArgs(args) {
  const options = { profile: '', actor: '', target: '', output: '', approve: '', reject: '', confirmWrites: false };
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === '--confirm-writes') { options.confirmWrites = true; continue; }
    if (!['--profile', '--actor', '--target', '--output', '--approve', '--reject'].includes(key)) throw new Blocked(`Unknown argument: ${key}`);
    const value = args[++i];
    if (!value || value.startsWith('--')) throw new Blocked(`Missing value for ${key}`);
    options[key.slice(2)] = value;
  }
  if (!options.profile) throw new Blocked('profile: pass --profile <name>');
  if (!options.actor) throw new Blocked('actor: pass the non-admin approver user_name or sys_id');
  if (!options.output) throw new Blocked('output: pass --output <directory outside the repository>');
  if (!SYS_ID.test(options.approve) && !SYS_ID.test(options.reject)) throw new Blocked('fixture: pass --approve <sys_id> and/or --reject <sys_id>');
  if (SYS_ID.test(options.approve) === false && options.approve) throw new Blocked('fixture: --approve must be a raw 32-character sys_id');
  if (SYS_ID.test(options.reject) === false && options.reject) throw new Blocked('fixture: --reject must be a raw 32-character sys_id');
  if (options.target) {
    let parsed;
    try { parsed = new URL(options.target); } catch { throw new Blocked('target: --instance must be an http(s) URL'); }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Blocked('target: --instance must be an http(s) URL');
  }
  const output = path.resolve(options.output);
  if (output === ROOT || output.startsWith(`${ROOT}${path.sep}`)) throw new Blocked('output: choose a directory outside the repository');
  options.output = output;
  return options;
}

export function actorMatches(identity, actor) {
  if (!identity || !actor) return false;
  if (SYS_ID.test(actor)) return identity.sys_id?.toLowerCase() === actor.toLowerCase();
  return identity.user_name?.toLowerCase() === actor.toLowerCase();
}

export function assertOwnPending(show, identity) {
  const approval = show?.approval;
  if (!approval || !SYS_ID.test(approval.sys_id || '')) throw new Blocked('show: candidate did not return the exact approval sys_id');
  if (approval.state !== 'requested') throw new Blocked(`show: approval ${approval.sys_id} is ${approval.state || 'unknown'}, not requested`);
  if (approval.approver_sys_id !== identity.sys_id) throw new Blocked(`show: approval ${approval.sys_id} belongs to another user`);
  return show;
}

function defaultCommand(options) {
  const cli = path.join(ROOT, 'cli/bin/jsn.js');
  return (args) => {
    const full = [cli, '--profile', options.profile, ...(options.target ? ['--instance', options.target] : []), ...args];
    const result = spawnSync(process.execPath, full, {
      cwd: ROOT, encoding: 'utf8', timeout: 60000,
      env: { ...process.env, JSN_NO_PROMPTS: '1', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1' },
    });
    let json = null;
    try { json = JSON.parse(result.stdout || 'null'); } catch { /* reported below */ }
    return { exitCode: result.status ?? 1, json, stderr: result.stderr || '' };
  };
}

function success(result, label) {
  if (result.exitCode !== 0 || result.json?.ok !== true) {
    throw new Blocked(`${label}: candidate exited ${result.exitCode}${result.json?.error ? ` (${result.json.error.code || 'error'})` : ''}`);
  }
  return result.json.data;
}

function journalAppend(file, entry) {
  fs.appendFileSync(file, JSON.stringify(entry) + '\n', { mode: 0o600 });
}

async function runOne({ action, approvalId, options, command, journal, identity, now }) {
  const expected = ACTIONS[action];
  const initial = success(command(['approvals', 'show', approvalId, '--json']), `${action} show`);
  assertOwnPending(initial, identity);
  if (initial.commands?.[action] !== `jsn approvals ${action} ${approvalId}`) {
    throw new Blocked(`${action}: candidate did not expose the expected decision command for ${approvalId}`);
  }
  const listed = success(command(['approvals', 'list', '--mine', '--json', '--limit', '50']), `${action} discovery`);
  const record = listed.records?.find(row => row.approval_id === approvalId);
  if (!record) throw new Blocked(`${action}: ${approvalId} is not in this actor's approvals list --mine`);
  if (record.commands?.[action] !== `jsn approvals ${action} ${approvalId}`) throw new Blocked(`${action}: list did not expose the decision command`);

  journalAppend(journal, { event: 'prepared', action, approval_id: approvalId, actor: identity.user_name, at: now() });
  const decided = success(command(['approvals', action, approvalId, '--force', '--json']), `${action} decision`);
  if (decided?.state?.value !== expected) throw new Blocked(`${action}: candidate output did not report ${expected}`);

  const persisted = success(command(['approvals', 'show', approvalId, '--json']), `${action} readback`);
  if (persisted.approval?.state !== expected) throw new Blocked(`${action}: persisted state is ${persisted.approval?.state || 'unknown'}, not ${expected}`);
  if (String(persisted.approval?.updated_by || '').toLowerCase() !== identity.user_name.toLowerCase()) {
    throw new Blocked(`${action}: persisted sys_updated_by is ${persisted.approval?.updated_by || 'empty'}, not ${identity.user_name}`);
  }
  journalAppend(journal, { event: 'verified', action, approval_id: approvalId, state: expected, actor: identity.user_name, at: now() });
  return { action, approval_id: approvalId, state: expected, target: initial.target?.number || initial.target?.sys_id || '' };
}

export async function runRequesterApprovals({ options, command = defaultCommand(options), now = () => new Date().toISOString() }) {
  if (!options.confirmWrites) throw new Blocked('writes: pass --confirm-writes only after the actor and seeded approval IDs are approved');
  fs.mkdirSync(options.output, { recursive: true, mode: 0o700 });
  const journal = path.join(options.output, 'requester-approvals-journal.jsonl');
  const reportFile = path.join(options.output, 'requester-approvals-report.json');

  const session = success(command(['rest', '/api/now/ui/user/current_user', '--json']), 'identity');
  const identity = { sys_id: session?.result?.user_sys_id, user_name: session?.result?.user_name };
  if (!SYS_ID.test(identity.sys_id || '') || !identity.user_name) throw new Blocked('identity: the candidate could not resolve the session user');
  if (!actorMatches(identity, options.actor)) throw new Blocked(`identity: session is ${identity.user_name} (${identity.sys_id}), not the requested actor`);
  if (/^admin$/i.test(identity.user_name)) throw new Blocked('identity: refusing to decide as admin; run this as the approver');

  const results = [];
  for (const [action, id] of [['approve', options.approve], ['reject', options.reject]]) {
    if (id) results.push(await runOne({ action, approvalId: id, options, command, journal, identity, now }));
  }

  const report = {
    status: 'passed',
    actor: identity,
    results,
    journal,
    retained: results.map(result => ({ table: 'sysapproval_approver', sys_id: result.approval_id, reason: 'seeded approval retained; this harness does not delete fixtures' })),
    cleanup: 'not attempted; no fixture was created by this run',
  };
  fs.writeFileSync(reportFile, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  return report;
}

export async function main(args = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(args);
    const report = await runRequesterApprovals({ options });
    console.log(JSON.stringify({ ok: true, report }, null, 2));
    return 0;
  } catch (error) {
    if (options?.output && fs.existsSync(options.output)) {
      fs.writeFileSync(path.join(options.output, 'requester-approvals-blocked.json'), JSON.stringify({ status: error.status || 'failed', message: error.message }, null, 2) + '\n', { mode: 0o600 });
    }
    console.error(JSON.stringify({ ok: false, status: error.status || 'failed', message: error.message }));
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().then(code => { process.exitCode = code; });
}
