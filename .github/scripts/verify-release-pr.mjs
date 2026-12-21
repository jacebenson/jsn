#!/usr/bin/env node
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  BOT_LOGIN, RELEASE_BRANCH_PATTERN, assertAllowedReleaseChanges, assertSha,
  git, readMarkerAt,
} from './release-contract.mjs';

function validatePrShape({ pr, sha, ref, expectedRepo }) {
  if (!pr || typeof pr !== 'object') throw new Error('Pull request metadata is required');
  if (pr.state !== 'open') throw new Error('Release pull request must still be open');
  if (pr.merged_at) throw new Error('Release pull request must not already be merged');
  if (pr.base?.ref !== 'main') throw new Error('Release pull request base must be main');
  if (pr.base?.repo?.full_name !== expectedRepo) {
    throw new Error('Release pull request base must be the canonical repository');
  }
  if (pr.head?.repo?.full_name !== expectedRepo) {
    throw new Error('Release pull request must come from the canonical repository, not a fork');
  }
  if (pr.user?.login !== BOT_LOGIN) {
    throw new Error(`Release pull request must be authored by ${BOT_LOGIN}`);
  }
  const branchMatch = RELEASE_BRANCH_PATTERN.exec(pr.head?.ref ?? '');
  if (!branchMatch) throw new Error('Release pull request head branch must be release/vMAJOR.MINOR.PATCH');
  if (pr.head?.sha !== sha) {
    throw new Error('Pull request head SHA does not match the candidate release commit');
  }
  if (ref !== `refs/heads/${pr.head.ref}`) {
    throw new Error(`Release validation ref ${ref} does not match the release branch`);
  }
  return { branch: pr.head.ref, branchTag: branchMatch[1] };
}

export function verifyReleasePr({
  cwd = process.cwd(), sha, ref, pr, remote = 'https://github.com/jacebenson/jsn.git',
  expectedRepo = 'jacebenson/jsn',
}) {
  assertSha(sha, 'Candidate SHA');
  const { branch, branchTag } = validatePrShape({ pr, sha, ref, expectedRepo });
  try {
    git(cwd, 'fetch', '--force', '--no-tags', remote,
      '+refs/heads/main:refs/remotes/origin/main',
      `+refs/heads/${branch}:refs/remotes/origin/${branch}`);
  } catch (error) {
    throw new Error(`Could not fetch release branch ${branch} from canonical origin: ${error.message}`);
  }
  const mainSha = assertSha(git(cwd, 'rev-parse', '--verify', 'refs/remotes/origin/main'), 'Canonical main SHA');
  const branchHead = git(cwd, 'rev-parse', '--verify', `refs/remotes/origin/${branch}`);
  if (branchHead !== sha) {
    throw new Error(`Candidate SHA ${sha} is not the head of the release branch ${branch} (${branchHead})`);
  }
  try {
    git(cwd, 'merge-base', '--is-ancestor', 'refs/remotes/origin/main', sha);
  } catch {
    throw new Error('Release branch does not include current main; update the release branch before merging');
  }
  const marker = readMarkerAt(cwd, sha);
  if (marker.tag !== branchTag) {
    throw new Error(`Release marker tag ${marker.tag} does not match release branch ${branch}`);
  }
  assertAllowedReleaseChanges({ cwd, fromSha: mainSha, toSha: sha, marker });
  return { tag: marker.tag, sha, version: marker.version, marker };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const pr = process.env.PR_JSON ? JSON.parse(fs.readFileSync(process.env.PR_JSON, 'utf8'))
      : JSON.parse(fs.readFileSync(process.env.PR_METADATA || '', 'utf8'));
    const result = verifyReleasePr({
      sha: process.argv[2] || process.env.CANDIDATE_SHA,
      ref: process.env.GITHUB_REF,
      pr,
      remote: process.env.RELEASE_REMOTE || 'https://github.com/jacebenson/jsn.git',
    });
    if (process.env.GITHUB_OUTPUT) {
      fs.appendFileSync(process.env.GITHUB_OUTPUT, `tag=${result.tag}\nsha=${result.sha}\n`);
    }
    console.log(`Verified release pull request for ${result.tag} at ${result.sha}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
