#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import {
  RELEASE_REF_PATTERN, assertAllowedReleaseChanges, assertSha, git, readMarkerAt,
} from './release-contract.mjs';

export function verifyReleaseBranch({
  cwd = process.cwd(), sha, ref, remote = 'https://github.com/jacebenson/jsn.git',
}) {
  assertSha(sha, 'Candidate SHA');
  const match = RELEASE_REF_PATTERN.exec(ref ?? '');
  if (!match) throw new Error('Live acceptance dispatch ref must be refs/heads/main or a release/vMAJOR.MINOR.PATCH branch');
  const branch = ref.slice('refs/heads/'.length);
  const branchTag = `v${match.slice(1).join('.')}`;
  try {
    git(cwd, 'fetch', '--force', '--no-tags', remote,
      '+refs/heads/main:refs/remotes/origin/main',
      `+refs/heads/${branch}:refs/remotes/origin/${branch}`);
  } catch (error) {
    throw new Error(`Could not fetch release branch ${branch}: ${error.message}`);
  }
  const mainSha = assertSha(git(cwd, 'rev-parse', '--verify', 'refs/remotes/origin/main'), 'Canonical main SHA');
  const branchHead = git(cwd, 'rev-parse', '--verify', `refs/remotes/origin/${branch}`);
  if (branchHead !== sha) {
    throw new Error(`Candidate SHA ${sha} is not the head of release branch ${branch} (${branchHead})`);
  }
  try {
    git(cwd, 'merge-base', '--is-ancestor', mainSha, sha);
  } catch {
    throw new Error('Release branch does not include current main');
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
    const result = verifyReleaseBranch({
      sha: process.argv[2] || process.env.CANDIDATE_SHA,
      ref: process.env.GITHUB_REF,
      remote: process.env.RELEASE_REMOTE || 'https://github.com/jacebenson/jsn.git',
    });
    console.log(`Verified release branch candidate ${result.tag} at ${result.sha}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
