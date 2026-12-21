#!/usr/bin/env node
// Trusted-dispatch guard for the reusable YAML live-acceptance workflow.
// It is loaded from canonical main before checking out candidate code. It
// accepts only commits reachable from a canonical origin branch (main or a
// same-repository branch head). Fork pull-request commits are not present in
// canonical origin branch refs and are refused.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export function validateCandidate({ cwd, sha, repo, ref, defaultBranch = 'main', expectedRepo = 'jacebenson/jsn' }) {
  if (repo !== expectedRepo) throw new Error('Repository guard refused non-canonical repository');
  const isMain = ref === `refs/heads/${defaultBranch}`;
  const isReleaseBranch = /^refs\/heads\/release\/v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(ref ?? '');
  if (!isMain && !isReleaseBranch) {
    throw new Error('Dispatch guard requires canonical default branch or release/vMAJOR.MINOR.PATCH ref');
  }
  if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha)) throw new Error('Candidate SHA must be a full 40-character lowercase hex commit SHA');
  try {
    execFileSync('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd, stdio: 'ignore' });
  } catch {
    throw new Error('Candidate SHA is not a commit available from canonical history');
  }
  let containing;
  try {
    containing = execFileSync('git', ['for-each-ref', '--format=%(refname)', '--contains', sha, 'refs/remotes/origin/'], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).split('\n').map(line => line.trim()).filter(name => name && name !== 'refs/remotes/origin/HEAD');
  } catch {
    throw new Error('Could not inspect canonical origin branches for candidate SHA');
  }
  if (!containing.length) throw new Error('Candidate SHA is not reachable from a canonical repository branch (fork PR heads are not accepted)');
  return { sha, containing };
}

function main(argv = process.argv.slice(2)) {
  const [sha] = argv;
  const defaultBranch = process.env.DEFAULT_BRANCH || 'main';
  const result = validateCandidate({
    cwd: process.env.GITHUB_WORKSPACE || process.cwd(),
    sha,
    repo: process.env.GITHUB_REPOSITORY,
    ref: process.env.GITHUB_REF,
    defaultBranch,
    expectedRepo: process.env.EXPECTED_REPOSITORY || 'jacebenson/jsn',
  });
  const out = process.env.GITHUB_OUTPUT;
  if (out) fs.appendFileSync(out, `sha=${result.sha}\n`);
  console.log(JSON.stringify({ accepted: true, sha: result.sha, branches: result.containing.length }));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { main(); } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
