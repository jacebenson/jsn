#!/usr/bin/env node
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  BOT_LOGIN, MARKER_PATH, RELEASE_BRANCH_PATTERN, assertAllowedReleaseChanges, assertSha,
  git, readMarkerAt,
} from './release-contract.mjs';

export function detectReleaseCommit({ cwd = process.cwd(), sha }) {
  assertSha(sha, 'Candidate SHA');
  let parent;
  try {
    parent = git(cwd, 'rev-parse', '--verify', `${sha}^1`);
  } catch {
    throw new Error(`Candidate release commit ${sha} has no parent commit`);
  }
  const changed = git(cwd, 'diff', '--name-only', parent, sha).split('\n').filter(Boolean);
  return { release: changed.includes(MARKER_PATH), parent };
}

export function verifyReleaseMerge({
  cwd = process.cwd(), sha, eventName, eventRef, eventSha, prs,
  remote = 'https://github.com/jacebenson/jsn.git', expectedRepo = 'jacebenson/jsn',
}) {
  assertSha(sha, 'Candidate SHA');
  if (eventName === 'workflow_dispatch') {
    if (eventRef !== 'refs/heads/main') throw new Error('Dispatch release publishing from main');
  } else if (eventName === 'push') {
    if (eventRef !== 'refs/heads/main') throw new Error('Release publishing expects a push to main');
    if (!/^[a-f0-9]{40}$/.test(eventSha ?? '') || eventSha !== sha) {
      throw new Error('Push event SHA does not match candidate push SHA');
    }
  } else {
    throw new Error('Unsupported production release event');
  }

  try {
    git(cwd, 'fetch', '--force', '--no-tags', remote,
      '+refs/heads/main:refs/remotes/origin/main');
  } catch (error) {
    throw new Error(`Could not fetch canonical main: ${error.message}`);
  }
  assertSha(git(cwd, 'rev-parse', '--verify', 'refs/remotes/origin/main'), 'Canonical main SHA');
  try {
    git(cwd, 'cat-file', '-e', `${sha}^{commit}`);
  } catch {
    throw new Error(`Candidate release commit ${sha} is not available in canonical history`);
  }
  try {
    git(cwd, 'merge-base', '--is-ancestor', sha, 'refs/remotes/origin/main');
  } catch {
    throw new Error(`Candidate release commit ${sha} is not an ancestor of canonical main`);
  }

  const detected = detectReleaseCommit({ cwd, sha });
  if (!detected.release) throw new Error(`Commit ${sha} does not change the generated release marker`);

  const candidates = Array.isArray(prs) ? prs : [];
  const merged = candidates.filter(pr =>
    pr && pr.merged_at && pr.base?.ref === 'main' && pr.merge_commit_sha === sha);
  if (merged.length !== 1) {
    throw new Error(`Expected exactly one merged pull request for release commit ${sha}; found ${merged.length}`);
  }
  const pr = merged[0];
  if (pr.state !== 'closed') throw new Error('Release pull request must be merged and closed');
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
  assertSha(pr.head?.sha, 'Pull request head SHA');
  const marker = readMarkerAt(cwd, sha);
  if (pr.head.ref !== `release/${marker.tag}`) {
    throw new Error(`Release marker tag ${marker.tag} does not match pull request branch ${pr.head.ref}`);
  }

  try {
    git(cwd, 'fetch', '--force', '--no-tags', remote,
      `+refs/pull/${pr.number}/head:refs/release-pr/head`);
  } catch (error) {
    throw new Error(`Could not fetch approved pull request head for #${pr.number}: ${error.message}`);
  }
  const approvedHead = git(cwd, 'rev-parse', '--verify', 'refs/release-pr/head');
  if (approvedHead !== pr.head.sha) {
    throw new Error('Approved pull request head does not match metadata; cannot verify the approved tree');
  }
  const mergedTree = git(cwd, 'rev-parse', `${sha}^{tree}`);
  let expectedTree;
  try {
    expectedTree = git(cwd, 'merge-tree', '--write-tree', '--no-messages', detected.parent, approvedHead)
      .split('\n')[0].trim();
  } catch (error) {
    throw new Error(`Approved pull request head ${approvedHead} does not integrate with merged parent ${detected.parent}: ${error.message}`);
  }
  if (mergedTree !== expectedTree) {
    throw new Error('Merged release commit tree does not match the expected integration of the approved pull request head');
  }

  assertAllowedReleaseChanges({ cwd, fromSha: detected.parent, toSha: sha, marker });
  return {
    release: true, tag: marker.tag, sha, approvedSha: pr.head.sha,
    version: marker.version, marker, pr: pr.number,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const prs = JSON.parse(fs.readFileSync(process.env.PRS_FILE || '', 'utf8'));
    const result = verifyReleaseMerge({
      sha: process.argv[2] || process.env.CANDIDATE_SHA,
      eventName: process.env.GITHUB_EVENT_NAME,
      eventRef: process.env.GITHUB_REF,
      eventSha: process.env.GITHUB_SHA,
      prs,
      remote: process.env.RELEASE_REMOTE || 'https://github.com/jacebenson/jsn.git',
    });
    if (process.env.GITHUB_OUTPUT) {
      fs.appendFileSync(process.env.GITHUB_OUTPUT,
        `release=true\ntag=${result.tag}\nsha=${result.sha}\napproved_sha=${result.approvedSha}\nversion=${result.version}\npr=${result.pr}\n`);
    }
    console.log(`Verified merged release ${result.tag} at ${result.sha} from PR #${result.pr}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
