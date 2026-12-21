#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

export const PRODUCTION_TAG_PATTERN = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function readRemoteTag(cwd, tag, remote) {
  const output = git(cwd, 'ls-remote', '--tags', remote, `refs/tags/${tag}`, `refs/tags/${tag}^{}`);
  if (!output) return null;
  const refs = new Map(output.split('\n').filter(Boolean).map(line => {
    const [sha, ref] = line.split(/\s+/);
    return [ref, sha];
  }));
  const ref = `refs/tags/${tag}`;
  return refs.get(`${ref}^{}`) || refs.get(ref) || null;
}

export function ensureTag({ cwd = process.cwd(), tag, sha, remote = 'origin' }) {
  if (!PRODUCTION_TAG_PATTERN.test(tag ?? '')) {
    throw new Error(`Production tag must be vMAJOR.MINOR.PATCH without leading zeroes: ${tag}`);
  }
  if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha)) {
    throw new Error('Release SHA must be a full 40-character lowercase hex commit SHA');
  }
  const existing = readRemoteTag(cwd, tag, remote);
  if (existing) {
    if (existing !== sha) {
      throw new Error(`Tag ${tag} already points to ${existing}, expected ${sha}`);
    }
    return { tag, sha, created: false };
  }
  git(cwd, 'tag', '-f', tag, sha);
  git(cwd, 'push', remote, `refs/tags/${tag}`);
  const published = readRemoteTag(cwd, tag, remote);
  if (published !== sha) {
    throw new Error(`Tag ${tag} did not resolve to ${sha} after push (got ${published})`);
  }
  return { tag, sha, created: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv[2] !== 'ensure-tag') throw new Error('Usage: finalize-release.mjs ensure-tag');
    const result = ensureTag({
      tag: process.env.RELEASE_TAG,
      sha: process.env.RELEASE_SHA,
      remote: process.env.RELEASE_REMOTE || 'origin',
    });
    if (process.env.GITHUB_OUTPUT) {
      fs.appendFileSync(process.env.GITHUB_OUTPUT, `created=${result.created}\n`);
    }
    console.log(`${result.created ? 'Created' : 'Reused'} immutable tag ${result.tag} at ${result.sha}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
