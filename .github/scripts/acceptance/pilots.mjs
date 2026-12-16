// Tiny suite 9 executor for the readable command array in suite9-scenario.mjs.
// Only suite 9 is implemented. Suites 1 and 8 are reported blocked (no live writes).
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { executeCli } from './requester-catalog.mjs';
import { suite9Commands } from './suite9-scenario.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const ID = /^[a-f0-9]{32}$/i;
const raw = v => (v && typeof v === 'object' ? v.value ?? v.sys_id ?? v : v);
const safe = args => ({
  command: String(args[0] || ''), action: String(args[1] || ''),
  ...(args.includes('--table') ? { table: args[args.indexOf('--table') + 1] } : {}),
  ...(args.includes('--sys-id') ? { sys_id: args[args.indexOf('--sys-id') + 1] } : {}),
});
export function parsePilotArgs(argv) {
  const flags = { '--suite': 'suite', '--profile': 'profile', '--target-profile': 'targetProfile', '--target': 'target', '--output': 'output', '--cli': 'cliPath' };
  const o = { confirmWrites: false, cliPath: path.join(ROOT, 'cli/bin/jsn.js') };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--confirm-writes') { o.confirmWrites = true; continue; }
    if (!Object.hasOwn(flags, argv[i]) || !argv[i + 1] || argv[i + 1].startsWith('--')) throw Error(`Invalid argument: ${argv[i]}`);
    o[flags[argv[i]]] = argv[++i];
  }
  if (o.suite !== '9') throw Error('Only --suite 9 is implemented; suites 1 and 8 are explicitly blocked.');
  if (!o.profile || !o.targetProfile || o.profile === o.targetProfile) throw Error('Pass distinct --profile and --target-profile.');
  if (!/^[a-z][a-z0-9-]{0,30}$/.test(o.target || '')) throw Error('Pass a lowercase safe --target label.');
  if (!o.output || !path.isAbsolute(o.output)) throw Error('Pass an absolute --output outside the repository.');
  o.output = path.resolve(o.output);
  if (o.output === ROOT || o.output.startsWith(`${ROOT}${path.sep}`)) throw Error('Choose --output outside the repository.');
  return o;
}
export function pilotExitCode(r) { return r?.status === 'passed' ? 0 : String(r?.status || '').startsWith('blocked') ? 2 : 1; }
function argsFor(profile, args) {
  const out = [...args];
  if (!out.includes('--profile')) out.push('--profile', profile);
  if (!out.includes('--json')) out.push('--json');
  return out;
}
async function exec(cliPath, args, timeoutMs = 180000) {
  const env = { ...process.env, CI: 'true', NONINTERACTIVE: 'true', JSN_NO_PROMPTS: '1', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_DOCS_CHECK: '1' };
  const r = await executeCli(cliPath, args, { env, timeoutMs });
  let json = null;
  try { json = JSON.parse(r.stdout.trim()); } catch { /* closed fields only */ }
  return { exitCode: r.timedOut ? 124 : r.status ?? 1, timedOut: Boolean(r.timedOut), ok: !r.timedOut && r.status === 0 && json?.ok === true,
    json, data: json?.data ?? {}, status: Number(json?.status || 0), message: String(json?.error?.message || json?.code || r.stderr || '').slice(0, 240) };
}
export async function runSuite9(options) {
  fs.mkdirSync(path.dirname(options.output), { recursive: true, mode: 0o700 });
  try { fs.mkdirSync(options.output, { mode: 0o700 }); } catch { return { suite: '9', status: 'blocked-prerequisite', stage: 'output', reason: 'Output directory must be fresh.', cleanup: { verified: false, failures: [] } }; }
  const journalFile = path.join(options.output, 'pilot-journal.jsonl');
  fs.writeFileSync(journalFile, '', { mode: 0o600 });
  const journal = event => fs.appendFileSync(journalFile, JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n', { mode: 0o600 });
  if (!options.confirmWrites) return { suite: '9', status: 'blocked-approval', stage: 'writes', reason: 'Pass --confirm-writes for the approved live run; no provider calls were made.', writesAttempted: 0, cleanup: { verified: false, failures: [] } };
  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '_' + randomBytes(4).toString('hex');
  const marker = `jsn_acc_s9_${runId}`;
  const ctx = {
    cliPath: options.cliPath, source: options.profile, target: options.targetProfile,
    fixture: { marker, propertyName: `${marker}_property`, captureName: `${marker}_capture`, xmlFile: path.join(options.output, 'owned-update-set.xml'),
      initialData: { name: `${marker}_property`, value: `${marker}_initial`, description: marker, type: 'string' },
      updated: { value: `${marker}_updated`, description: `${marker}_updated_description` } },
    ids: {}, snapshots: {}, writesAttempted: 0, unresolved: '', sourceCompleted: false, commitSucceeded: false, localUnreconciled: false,
  };
  let error = null, errorStep = '';
  const steps = suite9Commands();
  try {
    for (const step of steps) {
      if (ctx.unresolved) break;
      errorStep = step.label;
      const args = step.argv(ctx);
      const started = Date.now();
      if (step.write) { ctx.writesAttempted++; journal({ event: 'write-intent', label: step.label, argv: safe(args) }); }
      const r = await exec(ctx.cliPath, args);
      if (step.expectFailure) {
        journal({ event: 'refusal-probe', label: step.label, refused: !r.ok });
        if (r.ok) throw Error('command unexpectedly succeeded without confirmation');
        continue;
      }
      if (!r.ok) {
        const refused = !r.timedOut && r.status >= 400 && r.status < 500 && ![408, 409, 425, 429].includes(r.status);
        if (step.write) journal({ event: 'write-result', label: step.label, status: refused ? 'refused' : 'unresolved' });
        if (step.write && !refused) { ctx.unresolved = step.label; journal({ event: 'unresolved', label: step.label }); break; }
        throw Error(r.message || `exit ${r.exitCode}`);
      }
      let id;
      try {
        if (step.save) { id = step.save(r.data, ctx); if (step.identity && !(typeof id === 'string' && ID.test(id))) { ctx.unresolved = step.label; journal({ event: 'unresolved', label: step.label, reason: 'invalid-create-identity' }); break; } }
        if (step.write) journal({ event: 'write-result', label: step.label, status: 'succeeded', ms: Date.now() - started, ...(id ? { id } : {}) });
        if (step.assert) step.assert(r.data, ctx);
      } catch (e) {
        if (step.write) ctx.unresolved = step.label;
        throw e;
      }
      if (!step.write) journal({ event: 'read-ok', label: step.label, ms: Date.now() - started });
    }
  } catch (e) { error = e; }
  const failures = [];
  const retained = [];
  const list = async (profile, table, query, limit = 100) => {
    const r = await exec(ctx.cliPath, argsFor(profile, ['records', 'list', '--table', table, '--query', query, '--columns', 'sys_id', '--limit', String(limit), '--display-values', 'raw']), 120000);
    const rows = r.data.records;
    if (!r.ok || !Array.isArray(rows) || rows.length >= limit) throw Error(`readback failed/truncated for ${table}`);
    return rows;
  };
  const write = async (profile, label, args) => {
    journal({ event: 'write-intent', label, argv: safe(args) });
    const r = await exec(ctx.cliPath, argsFor(profile, args));
    journal({ event: 'write-result', label, status: r.ok ? 'succeeded' : r.timedOut ? 'unresolved' : 'failed' });
    return r;
  };
  const deleteRecord = async (profile, table, id, expectSet) => {
    const before = await list(profile, table, `sys_id=${id}`, 3);
    if (!before.length) return true;
    if (before.length !== 1) return false;
    const r = await write(profile, `cleanup ${table} record`, ['records', 'delete', '--table', table, '--sys-id', id, '--force',
      '--expect-scope', 'global', '--expect-update-set', expectSet]);
    return r.ok && (await list(profile, table, `sys_id=${id}`, 3)).length === 0;
  };
  const cleanupRows = async (profile, query, expectSet, markerText) => {
    const rows = await list(profile, 'sys_update_xml', query, 200);
    if (!rows.length) return true;
    const ids = rows.map(x => String(raw(x.sys_id)));
    if (ids.some(x => !ID.test(x))) return false;
    const script = `(function(){var ids=${JSON.stringify(ids)};var n=0,s=0;for(var i=0;i<ids.length;i++){var g=new GlideRecord('sys_update_xml');if(!g.get(ids[i])){s++;continue;}g.deleteRecord();n++;}gs.info('${markerText} deleted='+n+' skipped='+s);})();`;
    const r = await write(profile, `cleanup rows ${markerText}`, ['eval', '--script', script, '--scope', 'global',
      '--expect-scope', 'global', '--expect-update-set', expectSet, '--no-rollback']);
    const m = new RegExp(`${markerText} deleted=(\\d+) skipped=(\\d+)`).exec(String(r.data.output || ''));
    return r.ok && m && Number(m[1]) === ids.length && Number(m[2]) === 0 && (await list(profile, 'sys_update_xml', query, 200)).length === 0;
  };
  const makeSet = async (profile, name) => {
    const r = await write(profile, 'create cleanup capture set', ['updatesets', 'create', '--name', name, '--scope', 'global']);
    const id = String(raw(r.data.sys_id) || '');
    if (!r.ok || !ID.test(id)) return '';
    const cur = await exec(ctx.cliPath, argsFor(profile, ['updatesets', 'current']), 120000);
    return cur.ok && cur.data.scope_sys_id === 'global' && String(raw(cur.data.update_set?.sys_id)) === id ? id : '';
  };
  const restore = async (profile, snap, label) => {
    if (!snap) return false;
    const a = await write(profile, `restore ${label} scope`, ['scopes', 'set', snap.application]);
    const b = await write(profile, `restore ${label} update set`, ['updatesets', 'set', snap.updateset]);
    const cur = await exec(ctx.cliPath, argsFor(profile, ['updatesets', 'current']), 120000);
    return a.ok && b.ok && cur.ok && cur.data.scope_sys_id === snap.application && String(raw(cur.data.update_set?.sys_id)) === snap.updateset
      && cur.data.session?.scope_sys_id === snap.application && cur.data.session?.update_set_sys_id === snap.updateset
      && String(cur.data.update_set?.name || '') === snap.name && String(cur.data.update_set?.application || '') === snap.application;
  };
  const pendingSets = [];
  try {
    if (ctx.unresolved) {
      failures.push(`unresolved-write:${ctx.unresolved}`);
      for (const [table, id] of [['sys_properties', ctx.ids.sourceRecordId], ['sys_update_set', ctx.ids.sourceCapture],
        ['sys_remote_update_set', ctx.ids.targetRemoteSet], ['sys_update_set', ctx.ids.targetLocalSet]]) if (id) retained.push({ table, id });
    } else {
      const sourceCapture = ctx.ids.sourceCapture;
      let sourceCleanup = null;
      if (sourceCapture) {
        let expectSet = ctx.fixture.captureName;
        if (ctx.sourceCompleted) {
          const id = await makeSet(ctx.source, `${ctx.fixture.captureName}_source_cleanup`);
          if (id) { sourceCleanup = { id, name: `${ctx.fixture.captureName}_source_cleanup` }; expectSet = sourceCleanup.name; }
          else failures.push('source-cleanup-set-create');
        }
        if (!ctx.sourceCompleted || sourceCleanup) {
          if (ctx.ids.sourceRecordId && !(await deleteRecord(ctx.source, 'sys_properties', ctx.ids.sourceRecordId, expectSet))) failures.push('cleanup-source-record');
          if (!(await cleanupRows(ctx.source, `update_set=${sourceCapture}`, expectSet, 'JSN_SUITE9_SOURCE'))) failures.push('cleanup-source-rows');
          if (sourceCleanup && !(await cleanupRows(ctx.source, `update_set=${sourceCleanup.id}`, expectSet, 'JSN_SUITE9_SOURCE_CTX'))) failures.push('cleanup-source-cleanup-rows');
          pendingSets.push({ profile: ctx.source, table: 'sys_update_set', id: sourceCapture }, ...(sourceCleanup ? [{ profile: ctx.source, table: 'sys_update_set', id: sourceCleanup.id }] : []));
        } else {
          retained.push({ table: 'sys_update_set', id: sourceCapture });
          failures.push('source-artifacts-retained');
        }
      }
      const targetArtifacts = ctx.ids.targetRemoteSet || ctx.ids.targetLocalSet || (ctx.commitSucceeded && ctx.ids.sourceRecordId);
      if (targetArtifacts) {
        const cleanupName = `${ctx.fixture.captureName}_target_cleanup`;
        const cleanupId = await makeSet(ctx.target, cleanupName);
        if (cleanupId) {
          if (ctx.commitSucceeded && ctx.ids.sourceRecordId && !(await deleteRecord(ctx.target, 'sys_properties', ctx.ids.sourceRecordId, cleanupName))) failures.push('cleanup-target-record');
          if (ctx.ids.targetLocalSet && !(await cleanupRows(ctx.target, `update_set=${ctx.ids.targetLocalSet}`, cleanupName, 'JSN_SUITE9_TARGET_LOCAL'))) failures.push('cleanup-target-local-rows');
          if (ctx.ids.targetRemoteSet && !(await cleanupRows(ctx.target, `remote_update_set=${ctx.ids.targetRemoteSet}`, cleanupName, 'JSN_SUITE9_TARGET_REMOTE'))) failures.push('cleanup-target-remote-rows');
          if (!(await cleanupRows(ctx.target, `update_set=${cleanupId}`, cleanupName, 'JSN_SUITE9_TARGET_CTX'))) failures.push('cleanup-target-cleanup-rows');
          pendingSets.push({ profile: ctx.target, table: 'sys_update_set', id: cleanupId }, ...(ctx.ids.targetLocalSet ? [{ profile: ctx.target, table: 'sys_update_set', id: ctx.ids.targetLocalSet }] : []),
            ...(ctx.ids.targetRemoteSet ? [{ profile: ctx.target, table: 'sys_remote_update_set', id: ctx.ids.targetRemoteSet }] : []));
        } else {
          failures.push('target-cleanup-set-create');
          for (const [table, id] of [['sys_remote_update_set', ctx.ids.targetRemoteSet], ['sys_update_set', ctx.ids.targetLocalSet],
            ['sys_properties', ctx.commitSucceeded ? ctx.ids.sourceRecordId : '']]) if (id) retained.push({ table, id });
        }
      }
      if (ctx.localUnreconciled) failures.push('local-update-set-unreconciled');
    }
  } catch { failures.push('cleanup-exception'); }
  let sourceRestored = false, targetRestored = false;
  try { sourceRestored = await restore(ctx.source, ctx.snapshots.source, 'source'); } catch { sourceRestored = false; }
  if (!sourceRestored) failures.push('source-context-restore-unverified');
  try { targetRestored = await restore(ctx.target, ctx.snapshots.target, 'target'); } catch { targetRestored = false; }
  if (!targetRestored) failures.push('target-context-restore-unverified');
  if (!ctx.unresolved) {
    for (const item of pendingSets) {
      const restored = item.profile === ctx.source ? sourceRestored : targetRestored;
      if (!restored) { retained.push(item); failures.push('set-retained-context-unverified'); continue; }
      const r = await write(item.profile, `delete owned ${item.table}`, ['records', 'delete', '--table', item.table, '--sys-id', item.id, '--force']);
      let absent = false;
      try { absent = r.ok && (await list(item.profile, item.table, `sys_id=${item.id}`, 3)).length === 0; } catch { absent = false; }
      if (!absent) { retained.push(item); failures.push('owned-set-retained'); }
    }
  }
  const cleanup = { verified: failures.length === 0 && !ctx.unresolved, failures: [...new Set(failures)] };
  const status = error || !cleanup.verified ? (error ? 'failed' : 'failed') : 'passed';
  if (!error && !cleanup.verified && !ctx.unresolved) errorStep = 'cleanup';
  const reason = error?.message || (!cleanup.verified ? `Cleanup or context restoration unverified: ${cleanup.failures.join(', ')}` : null);
  const report = { suite: '9', status, stage: error || !cleanup.verified ? errorStep : 'verified', reason, ...(ctx.unresolved ? { unresolved: ctx.unresolved } : {}),
    writesAttempted: ctx.writesAttempted, cleanup, residue: { retained_artifacts: retained, platform_history_note: 'Platform audit/version/update-history rows are not deleted; private report/journal are never published.' } };
  journal({ event: 'run-finished', status: report.status, stage: report.stage });
  fs.writeFileSync(path.join(options.output, 'pilot-report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  return report;
}
async function runPilot(options) { return runSuite9(options); }
export async function pilotMain(argv = process.argv.slice(2)) {
  let options;
  try { options = parsePilotArgs(argv); } catch (e) { console.error(JSON.stringify({ ok: false, status: 'blocked-prerequisite', stage: 'options', reason: e.message })); return 2; }
  const result = await runPilot(options);
  console.log(JSON.stringify({ ok: result.status === 'passed', suite: result.suite, status: result.status, stage: result.stage,
    reason: result.reason || null, report: path.join(options.output, 'pilot-report.json'), cleanup: result.cleanup || {}, residue: result.residue || {} }, null, 2));
  return pilotExitCode(result);
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) pilotMain().then(code => { process.exitCode = code; });
