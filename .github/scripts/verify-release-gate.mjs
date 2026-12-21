#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { assertSha } from './release-contract.mjs';

export const RELEASE_VALIDATION_CHECK = 'Release validation';
export const RELEASE_GATE_WORKFLOW_PATH = '.github/workflows/release-pr-gate.yml';

export function releaseGateTitle(sha, pr) {
  return `${RELEASE_VALIDATION_CHECK} ${sha} PR ${pr}`;
}

export function normalizePrNumber(pr) {
  const value = String(pr ?? '');
  if (!/^[1-9]\d*$/.test(value)) throw new Error('Release pull request number must be a positive integer');
  return Number(value);
}

function defaultApi(endpoint) {
  let output;
  try {
    output = execFileSync('gh', ['api', endpoint], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });
  } catch (error) {
    const detail = String(error.stderr || error.message || '').trim();
    throw new Error(`GitHub API request failed for ${endpoint}: ${detail}`);
  }
  try {
    return JSON.parse(output);
  } catch (error) {
    throw new Error(`GitHub API returned invalid JSON for ${endpoint}: ${error.message}`);
  }
}

function validateCheckRun(check, sha, expectedRepo) {
  if (check.name !== RELEASE_VALIDATION_CHECK) throw new Error(`check run name must be ${RELEASE_VALIDATION_CHECK}`);
  if (check.head_sha !== sha) throw new Error(`check run head SHA does not match candidate ${sha}`);
  if (check.status !== 'completed') throw new Error('check run must be completed');
  if (check.conclusion !== 'success') throw new Error('check run conclusion must be success');
  if (check.app?.slug !== 'github-actions') throw new Error('check run must come from GitHub Actions');
  const runId = String(check.external_id ?? '');
  if (!/^[1-9]\d*$/.test(runId)) throw new Error('check run external_id must be the workflow run id');
  const expectedDetails = `https://github.com/${expectedRepo}/actions/runs/${runId}`;
  if (check.details_url !== expectedDetails) {
    throw new Error(`check run details_url must point to the exact workflow run ${expectedDetails}`);
  }
  return runId;
}

function validateGateRun(run, { runId, sha, pr }) {
  if (!run || typeof run !== 'object' || String(run.id) !== runId) {
    throw new Error(`GitHub workflow run ${runId} metadata does not match the release validation check run`);
  }
  if (run.path !== RELEASE_GATE_WORKFLOW_PATH) {
    throw new Error(`Release validation workflow run path must be ${RELEASE_GATE_WORKFLOW_PATH}`);
  }
  if (run.event !== 'workflow_dispatch') throw new Error('Release validation workflow event must be workflow_dispatch');
  if (run.head_branch !== 'main') throw new Error('Release validation workflow must run from main');
  if (run.status !== 'completed') throw new Error('Release validation workflow run must be completed');
  if (run.conclusion !== 'success') throw new Error('Release validation workflow run conclusion must be success');
  const expectedTitle = releaseGateTitle(sha, pr);
  if (run.display_title !== expectedTitle) {
    throw new Error(`Release validation workflow display_title must match the exact candidate and pull request title: ${expectedTitle}`);
  }
}

export async function verifyReleaseGate({
  repo = 'jacebenson/jsn', sha, pr, api = defaultApi, expectedRepo = 'jacebenson/jsn',
}) {
  if (repo !== expectedRepo) throw new Error(`Release validation must be verified against canonical repository ${expectedRepo}`);
  assertSha(sha, 'Candidate SHA');
  const prNumber = normalizePrNumber(pr);
  const checkRunsResponse = await api(
    `repos/${repo}/commits/${sha}/check-runs?check_name=${encodeURIComponent(RELEASE_VALIDATION_CHECK)}&filter=latest&per_page=100`,
  );
  if (!checkRunsResponse || !Array.isArray(checkRunsResponse.check_runs)) {
    throw new Error('GitHub check-runs response is missing a check_runs array');
  }
  const matching = checkRunsResponse.check_runs.filter(check => check?.name === RELEASE_VALIDATION_CHECK);
  if (!matching.length) {
    throw new Error(`Missing ${RELEASE_VALIDATION_CHECK} check run for candidate ${sha}`);
  }
  const failures = [];
  for (const check of matching) {
    try {
      const runId = validateCheckRun(check, sha, expectedRepo);
      const run = await api(`repos/${repo}/actions/runs/${runId}`);
      validateGateRun(run, { runId, sha, pr: prNumber });
      return { sha, pr: prNumber, runId: Number(runId), checkRunId: check.id };
    } catch (error) {
      failures.push(error.message);
    }
  }
  throw new Error(`Release validation for candidate ${sha} PR ${prNumber} is not successful: ${failures.join('; ')}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await verifyReleaseGate({
      repo: process.env.GITHUB_REPOSITORY || 'jacebenson/jsn',
      sha: process.argv[2] || process.env.RELEASE_SHA,
      pr: process.argv[3] || process.env.PR_NUMBER,
    });
    console.log(`Verified release validation run ${result.runId} for candidate ${result.sha} PR #${result.pr}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
