#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { runPreflight } from './preflight.mjs';
import { withCatalogActors } from './catalog-actors.mjs';
import { captureSourceState, evaluateSourceIdentity, parseExpectedSHA } from '../source-identity.mjs';

const here = dirname(fileURLToPath(import.meta.url)), root = resolve(here, '../../../..');
const cli = process.env.JSN_YAML_DEMO_CLI || join(root, 'cli/bin/jsn.js');
const flags = {}, argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const name = argv[i].startsWith('--') ? argv[i].slice(2) : '';
  if (name === 'require-admin') flags.requireAdmin = true;
  else if (['profile', 'expect-instance', 'expect-user', 'out', 'expect-sha'].includes(name) && argv[i + 1] && !argv[i + 1].startsWith('--')) flags[name] = argv[++i];
  else throw new Error(`Unknown or incomplete option: ${argv[i]}`);
}
if (!flags.profile || !flags['expect-instance']) throw new Error('Usage: run-all.mjs --profile NAME --expect-instance URL [--expect-user NAME] [--require-admin] [--out DIR] [--expect-sha FULL_SHA]');
const expectedSHA = parseExpectedSHA(flags['expect-sha']);
const sourceStart = captureSourceState(root);
const env = { ...process.env, JSN_NO_VERSION_CHECK: process.env.JSN_NO_VERSION_CHECK ?? '1', JSN_NO_SKILL_CHECK: process.env.JSN_NO_SKILL_CHECK ?? '1' };
const outDir = flags.out ? resolve(flags.out) : mkdtempSync(join(tmpdir(), 'jsn-yaml-run-all-'));
mkdirSync(outDir, { recursive: true });
const ms = start => Math.round(Number(process.hrtime.bigint() - start) / 1e3) / 1000;
function cliCall(args) {
  const full = ['--profile', flags.profile, ...args, '--json'];
  const r = spawnSync(process.execPath, [cli, ...full], { cwd: root, env, encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024 });
  let body = null; try { body = JSON.parse(r.stdout || ''); } catch { /* reported by caller */ }
  return { argv: full, exit: r.status, body, stderr: (r.stderr || '').trim(), error: r.error?.message || null };
}
function need(label, args) {
  const r = cliCall(args);
  if (r.exit !== 0 || r.body?.ok !== true) throw new Error(`${label} failed: exit=${r.exit} ${r.body?.error || r.stderr || r.error || ''}`);
  return r;
}
const sameContext = (a, o) => Boolean(a && o) && a.scope === o.scope && a.scope_sys_id === o.scope_sys_id && a.user === o.user
  && a.update_set?.sys_id === o.update_set.sys_id && a.update_set?.name === o.update_set.name
  && a.session?.update_set_sys_id === o.session.update_set_sys_id && a.session?.scope_sys_id === o.session.scope_sys_id;
const parallel = ['5-import-transform-dedup', 'group-lifecycle', 'change-authorization-lifecycle', 'inbound-rest-automation', 'inbound-email-reply-notification', '6-flow-author-revision', '7-incident-routing-sla'];
const serial = ['11-knowledge-attachment-search', 'catalog-approval-lifecycle', '9-update-set-promotion'];
function runScenario(test, extraArgs = []) {
  return new Promise(done => {
    const started = process.hrtime.bigint();
    const child = spawn(process.execPath, [join(here, 'run.mjs'), join(here, test, 'scenario.yaml'), '--profile', flags.profile, '--expect-instance', flags['expect-instance'], ...(flags['expect-user'] ? ['--expect-user', flags['expect-user']] : []), ...(flags.requireAdmin ? ['--require-admin'] : []), ...extraArgs], { cwd: root, env: { ...env, JSN_YAML_CONTEXT_LOCK: join(outDir, 'context.lock') } });
    let stdout = '', stderr = ''; child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', exit => {
      let report = null; try { report = JSON.parse(stdout || ''); } catch { /* failure recorded below */ }
      const reportPath = join(outDir, `report-${test}.json`);
      if (report) writeFileSync(reportPath, JSON.stringify(report, null, 2));
      let exportPath = null;
      if (test === '9-update-set-promotion' && report?.run_name && existsSync(join(root, `${report.run_name}.xml`))) { exportPath = join(outDir, `${report.run_name}.xml`); renameSync(join(root, `${report.run_name}.xml`), exportPath); }
      if (stderr) writeFileSync(join(outDir, `stderr-${test}.txt`), stderr);
      const failed = report?.outcomes?.find(outcome => outcome.status !== 'passed');
      done({ test, status: exit === 0 && report?.ok === true ? 'PASS' : 'FAIL', exit, wall_ms: ms(started), runner_ms: report?.summary?.duration_ms ?? null, cli_calls: report?.summary?.cli_calls ?? null, report_path: report ? reportPath : null, export_path: exportPath, error: report?.ok === true ? null : (report?.error || failed?.error || failed?.mismatch || stderr.trim() || 'runner produced no JSON report') });
    });
  });
}
const aggregate = { command: ['node', fileURLToPath(import.meta.url), ...argv], profile: flags.profile, origin: flags['expect-instance'], expected_user: flags['expect-user'] ?? null, require_admin: flags.requireAdmin === true, report_dir: outDir, results: [], blocked: [], aggregate: null, cleanup: null, actor_provisioning: null, actor_cleanup: null };
let original = null, owned = null, failure = null;
try {
  const preflight = runPreflight({ cli, profile: flags.profile, expectInstance: flags['expect-instance'], expectUser: flags['expect-user'], requireAdmin: flags.requireAdmin === true });
  if (!preflight.ok) throw new Error(`orchestrator preflight refused: ${preflight.error}`);
  aggregate.runtime_user = preflight.vars['runtime.user'];
  original = need('snapshot original context', ['scopes', 'current']).body.data;
  aggregate.original_context = original;
  if (original.user !== aggregate.runtime_user) throw new Error(`original context user ${original.user} != runtime user ${aggregate.runtime_user}`);
  const check = {
    '8-scoped-app-lifecycle': { args: ['records', 'list', '--table', 'sys_app', '--query', 'name=jsn Acceptance Fixture^scopeSTARTSWITHx_', '--limit', '1'], confirmed: r => r.exit === 0 && r.body?.data?.count === 0, reason: 'Fresh disposable scoped app fixture absent; uninstall/reset unsupported' },
    '10-mid-ecc-discovery-ire': { args: ['midservers', 'list', '--query', 'status=Up^validated=true', '--limit', '1'], confirmed: r => r.exit === 0 && r.body?.data?.count === 0, reason: 'No Up+validated MID Server' },
  };
  for (const [test, spec] of Object.entries(check)) {
    const r = cliCall(spec.args);
    const confirmed = spec.confirmed(r);
    aggregate.blocked.push({ test, status: 'BLOCKED', reason: spec.reason, confirmed, check: { argv: r.argv, exit: r.exit, ok: r.body?.ok ?? null, error: r.body?.error || r.stderr || r.error || null, count: r.body?.data?.count ?? null } });
  }
  const name = `jsn-all-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
  const created = need('create owned update set', ['updatesets', 'create', '--name', name, '--description', `Run-all owned capture set ${name}`, '--scope', original.scope]).body.data;
  owned = { name, sys_id: created.sys_id };
  aggregate.owned_update_set = owned;
  const selected = need('verify owned update set selected', ['scopes', 'current']).body.data;
  if (selected.scope_sys_id !== original.scope_sys_id || selected.update_set?.sys_id !== owned.sys_id || selected.session?.update_set_sys_id !== owned.sys_id || selected.update_set?.state !== 'in progress') throw new Error(`owned update set is not the selected in-progress context: ${JSON.stringify(selected)}`);
  aggregate.results.push(...await Promise.all(parallel.map(test => runScenario(test))));
  for (const test of serial) {
    if (test === 'catalog-approval-lifecycle') {
      let actorContext = null, actorResult = null, actorError = null, actorEvidence = null;
      try {
        await withCatalogActors({
          cli, profile: flags.profile, expectInstance: flags['expect-instance'],
          expectUser: flags['expect-user'], requireAdmin: flags.requireAdmin === true,
        }, async ctx => {
          actorContext = ctx;
          actorResult = await runScenario(test, ['--actors-file', ctx.actorsFile]);
          return actorResult;
        });
      } catch (error) {
        actorError = error.message;
        actorEvidence = error?.catalogActorEvidence || null;
      }
      if (!actorResult) actorResult = { test, status: 'FAIL', exit: null, wall_ms: null, runner_ms: null, cli_calls: null, report_path: null, error: actorError || 'catalog actor setup failed' };
      else if (actorError && actorResult.status === 'PASS') { actorResult.status = 'FAIL'; actorResult.error = actorError; }
      const evidence = actorEvidence || actorContext?.evidence || null;
      aggregate.actor_provisioning = evidence?.provisioning ?? null;
      aggregate.actor_cleanup = evidence?.cleanup ?? actorContext?.cleanup ?? null;
      aggregate.results.push(actorResult);
    } else aggregate.results.push(await runScenario(test));
  }
} catch (error) { failure = error.message; }
let finalContext = null, contextRestored = false, cleanupError = null, captureRowsRemaining = null, setAbsent = null;
try {
  if (original) {
    need('restore original application scope', ['scopes', 'set', original.scope_sys_id]);
    need('restore original update set', ['updatesets', 'set', original.update_set.sys_id]);
    finalContext = need('verify restored context', ['scopes', 'current']).body.data;
    contextRestored = sameContext(finalContext, original);
    if (!contextRestored) throw new Error(`restored context differs from original: ${JSON.stringify({ original, finalContext })}`);
    if (owned) {
      const rows = need('list owned capture rows', ['records', 'list', '--table', 'sys_update_xml', '--query', `update_set=${owned.sys_id}`, '--columns', 'sys_id', '--limit', '200']).body.data;
      if (rows.count > 200) throw new Error(`owned capture rows exceed bounded cleanup query: ${rows.count}`);
      if (rows.count > 0) need('delete owned capture rows', ['records', 'delete-many', '--table', 'sys_update_xml', '--query', `update_set=${owned.sys_id}`, '--expect-count', String(rows.count), '--yes', '--expect-scope', original.scope_sys_id, '--expect-update-set', original.update_set.name]);
      captureRowsRemaining = need('verify owned capture rows absent', ['records', 'list', '--table', 'sys_update_xml', '--query', `update_set=${owned.sys_id}`, '--columns', 'sys_id', '--limit', '1']).body.data.count;
      need('delete owned update set', ['records', 'delete', '--table', 'sys_update_set', '--sys-id', owned.sys_id, '--force', '--expect-scope', original.scope_sys_id, '--expect-update-set', original.update_set.name]);
      setAbsent = need('verify owned update set absent', ['records', 'list', '--table', 'sys_update_set', '--query', `sys_id=${owned.sys_id}`, '--limit', '1']).body.data.count;
      const after = need('verify final context', ['scopes', 'current']).body.data;
      finalContext = after; contextRestored = sameContext(after, original);
      if (!contextRestored || captureRowsRemaining !== 0 || setAbsent !== 0) throw new Error(`cleanup verification failed: contextRestored=${contextRestored} captureRowsRemaining=${captureRowsRemaining} setAbsent=${setAbsent}`);
    }
  }
} catch (error) { cleanupError = error.message; }
const sourceEnd = captureSourceState(root);
const source = evaluateSourceIdentity({ start: sourceStart, end: sourceEnd, expectedSHA });
aggregate.source = source;
const passed = aggregate.results.filter(r => r.status === 'PASS').length, failed = aggregate.results.filter(r => r.status === 'FAIL').length;
const blockedOk = aggregate.blocked.every(item => item.confirmed === true);
const cleanupOk = contextRestored && !cleanupError && (!owned || (captureRowsRemaining === 0 && setAbsent === 0));
aggregate.final_context = finalContext;
aggregate.cleanup = { ok: cleanupOk, context_restored: contextRestored, capture_rows_remaining: captureRowsRemaining, owned_set_absent: setAbsent === 0, error: cleanupError };
aggregate.aggregate = { paths_total: passed + failed + aggregate.blocked.length, pass: passed, fail: failed, blocked: aggregate.blocked.length, blocked_confirmed: blockedOk, cli_calls: aggregate.results.reduce((sum, r) => sum + (r.cli_calls || 0), 0), runner_ms: aggregate.results.reduce((sum, r) => sum + (r.runner_ms || 0), 0), wall_ms: aggregate.results.reduce((sum, r) => sum + (r.wall_ms || 0), 0) };
aggregate.ok = !failure && failed === 0 && passed === aggregate.results.length && blockedOk && cleanupOk && aggregate.blocked.length === 2 && source.evidence_valid;
aggregate.status = aggregate.ok ? 'PASS' : 'FAIL';
if (failure) aggregate.error = failure;
writeFileSync(join(outDir, 'aggregate.json'), JSON.stringify(aggregate, null, 2));
const table = [...aggregate.results.map(r => `| ${r.test} | ${r.status} | ${r.cli_calls ?? '-'} | ${r.runner_ms ?? '-'} | ${r.wall_ms} | ${r.error || 'actual assertions exit 0'} |`), ...aggregate.blocked.map(r => `| ${r.test} | BLOCKED | - | - | - | ${r.reason} |`)].join('\n');
const sourceLine = source.evidence_valid
  ? `Source: tested commit \`${source.git_head_sha}\`; clean worktree: true; evidence: **VALID**${source.expected_sha ? ` (matches expected ${source.expected_sha})` : ''}.`
  : `Source: tested commit \`${source.git_head_sha || 'unknown'}\`; clean worktree: ${source.clean_worktree}; evidence: **INVALID** — ${source.invalid_reasons.join('; ')}.`;
writeFileSync(join(outDir, 'aggregate.md'), `# jsn YAML run-all\n\nCommand: \`${aggregate.command.join(' ')}\`\n\nStatus: **${aggregate.status}**${source.evidence_valid ? '' : ' — STALE OR DIRTY EVIDENCE (INVALID)'}\n\n${sourceLine}\n\n| Test | Outcome | CLI calls | Runner ms | Wall ms | Error / reason |\n|---|---:|---:|---:|---:|---|\n${table}\n\nAggregate: ${aggregate.aggregate.paths_total} paths = ${passed} PASS, ${failed} FAIL, ${aggregate.blocked.length} BLOCKED; cleanup ok=${cleanupOk}; context restored=${contextRestored}.\n\nOriginal context: \`${original?.update_set?.name}\` / \`${original?.update_set?.sys_id}\`; owned set \`${owned?.name || '-'}\` / \`${owned?.sys_id || '-'}\`.\n`);
console.log(JSON.stringify(aggregate, null, 2));
process.exitCode = aggregate.ok ? 0 : 1;
