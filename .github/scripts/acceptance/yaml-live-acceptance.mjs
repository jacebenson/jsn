#!/usr/bin/env node
// Runs the complete unattended YAML suite against the canonical protected vendor-2
// using the same in-memory OAuth refresh and isolated profile seeding patterns
// as the existing acceptance lane. Secrets and instance origin are never logged
// or uploaded; only scrubbed aggregate/report artifacts leave the runner.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { environmentOAuth } from '../oauth-environment.mjs';
import { seedProfile } from './ci.mjs';
import { producerEnvironment } from './config.mjs';
import { captureSourceState, parseExpectedSHA } from './source-identity.mjs';
import { evaluateYamlGate } from './gate.mjs';
import { writeSanitizedArtifacts } from './sanitize.mjs';

export function liveConfiguration(env) {
  if (env.JSN_VERIFY_ENABLED !== 'true') throw new Error('YAML live acceptance NOT CONFIGURED: JSN_VERIFY_ENABLED must be true');
  let origin;
  try {
    const url = new URL(env.SERVICENOW_INSTANCE_URL || '');
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash || url.port) throw new Error();
    origin = url.origin;
  } catch {
    throw new Error('YAML live acceptance NOT CONFIGURED: invalid instance origin');
  }
  if (!env.SERVICENOW_OAUTH_TOKEN && !env.SERVICENOW_OAUTH_REFRESH_TOKEN) {
    throw new Error('YAML live acceptance NOT CONFIGURED: OAuth token or refresh token required');
  }
  const sha = parseExpectedSHA(env.CANDIDATE_SHA);
  if (!sha) throw new Error('YAML live acceptance requires CANDIDATE_SHA full 40-character hex SHA');
  return { origin, sha };
}

function appendOutput(key, value) {
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
}

function closedError(error) {
  const message = String(error?.message || error || 'YAML live acceptance failed');
  if (/SECRET|TOKEN|password|authorization/i.test(message) && !/NOT CONFIGURED|refresh token required|OAuth token/i.test(message)) return 'YAML live acceptance refused';
  return message;
}

export async function main() {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const config = liveConfiguration(process.env);
  const source = captureSourceState(root);
  if (!source.head || source.head !== config.sha || source.clean !== true) {
    throw new Error(`Candidate checkout is not the exact clean SHA ${config.sha}: head=${source.head || 'unknown'} clean=${source.clean}`);
  }
  const auth = await environmentOAuth(process.env);
  console.log(JSON.stringify({ authSource: auth.source }));
  const runnerTemp = process.env.RUNNER_TEMP || os.tmpdir();
  const privateRoot = fs.mkdtempSync(path.join(runnerTemp, 'jsn-yaml-live-'));
  fs.chmodSync(privateRoot, 0o700);
  const outRoot = process.env.YAML_LIVE_OUT
    ? path.resolve(process.env.YAML_LIVE_OUT)
    : fs.mkdtempSync(path.join(runnerTemp, 'jsn-yaml-live-out-'));
  const reportDir = path.join(outRoot, 'run');
  const artifactDir = path.join(outRoot, 'sanitized');
  fs.mkdirSync(reportDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(artifactDir, { recursive: true, mode: 0o700 });
  const secrets = [auth.accessToken, process.env.SERVICENOW_OAUTH_TOKEN, process.env.SERVICENOW_OAUTH_REFRESH_TOKEN].filter(Boolean);
  try {
    const configHome = await seedProfile(privateRoot, { profile: { instance_url: config.origin, read_only: false } });
    const env = {
      ...producerEnvironment(process.env, privateRoot, configHome),
      SERVICENOW_OAUTH_TOKEN: auth.accessToken,
    };
    const args = [
      path.join(root, '.github/scripts/acceptance/yaml-demo/run-all.mjs'),
      '--profile', 'acceptance-ci',
      '--expect-instance', config.origin,
      '--require-admin',
      '--out', reportDir,
      '--expect-sha', config.sha,
    ];
    const result = spawnSync(process.execPath, args, {
      cwd: root, env, encoding: 'utf8', timeout: 100 * 60 * 1000, maxBuffer: 32 * 1024 * 1024,
    });
    const suiteExit = result.error ? 1 : (result.status ?? 1);
    let aggregate = null;
    try { aggregate = JSON.parse(fs.readFileSync(path.join(reportDir, 'aggregate.json'), 'utf8')); } catch { /* gate fails below */ }
    let gate = evaluateYamlGate(aggregate, { expectedSHA: config.sha });
    if (result.error) gate = { ...gate, ok: false, errors: [...gate.errors, `run-all could not complete: ${result.error.message}`] };
    else if (suiteExit !== 0 && gate.ok) gate = { ...gate, ok: false, errors: [...gate.errors, `run-all exited ${suiteExit}`] };
    if (!aggregate) gate = { ok: false, errors: ['aggregate.json is missing or unreadable'], counts: null, blocked: [], source: null };
    writeSanitizedArtifacts({ sourceDir: reportDir, targetDir: artifactDir, origin: config.origin, secrets, gate });
    appendOutput('artifact_dir', artifactDir);
    const summary = aggregate?.aggregate || {};
    const sourceIdentity = aggregate?.source || {};
    const markdown = [
      `### YAML live acceptance: ${gate.ok ? 'PASS' : 'FAIL'}`,
      `Tested commit: \`${sourceIdentity.git_head_sha || 'unknown'}\`; clean worktree: ${sourceIdentity.clean_worktree === true}; evidence: ${sourceIdentity.evidence_valid === true ? 'VALID' : 'INVALID'}.`,
      `Counts: PASS=${summary.pass ?? 0}, FAIL=${summary.fail ?? 0}, BLOCKED=${summary.blocked ?? 0}.`,
      `Gate: ${gate.ok ? 'PASS' : `FAIL — ${scrubGateErrors(gate.errors, config.origin, secrets)}`}.`,
    ].join('\n');
    if (process.env.GITHUB_STEP_SUMMARY) {
      const scrubbedAggregate = path.join(artifactDir, 'aggregate.md');
      const body = fs.existsSync(scrubbedAggregate) ? fs.readFileSync(scrubbedAggregate, 'utf8') : '';
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n\n${body}\n`);
    }
    console.log(JSON.stringify({
      suiteExit,
      gateOk: gate.ok,
      gitHeadSHA: sourceIdentity.git_head_sha || null,
      cleanWorktree: sourceIdentity.clean_worktree === true,
      evidenceValid: sourceIdentity.evidence_valid === true,
      counts: { pass: summary.pass ?? 0, fail: summary.fail ?? 0, blocked: summary.blocked ?? 0 },
      artifacts: artifactDir,
    }));
    return suiteExit === 0 && gate.ok ? 0 : 1;
  } finally {
    fs.rmSync(privateRoot, { recursive: true, force: true });
  }
}

function scrubGateErrors(errors, origin, secrets) {
  let text = (errors || []).join('; ');
  for (const secret of secrets) if (secret) text = text.split(secret).join('[secret]');
  if (origin) text = text.split(origin).join('[instance-origin]');
  return text || 'gate failed';
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().then(code => { process.exitCode = code; }).catch(error => {
    console.error(closedError(error));
    process.exitCode = 1;
  });
}