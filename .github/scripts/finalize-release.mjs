#!/usr/bin/env node
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  CHANGELOG_PATH, PRODUCTION_TAG_PATTERN, assertSha, git,
} from './release-contract.mjs';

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
  assertSha(sha, 'Release SHA');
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

export function extractReleaseNotes({ cwd = process.cwd(), sha, tag }) {
  assertSha(sha, 'Release SHA');
  if (!PRODUCTION_TAG_PATTERN.test(tag ?? '')) throw new Error(`Invalid production tag: ${tag}`);
  const lines = git(cwd, 'show', `${sha}:${CHANGELOG_PATH}`).split('\n');
  const start = lines.findIndex(line => line === `## ${tag}` || line.startsWith(`## ${tag} `));
  if (start < 0) throw new Error(`${CHANGELOG_PATH} at ${sha} has no notes section for ${tag}`);
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^## v/.test(lines[index])) { end = index; break; }
  }
  const notes = lines.slice(start, end).join('\n').trimEnd();
  if (!notes) throw new Error(`${CHANGELOG_PATH} at ${sha} has empty notes for ${tag}`);
  return `${notes}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const action = process.argv[2];
    if (action === 'ensure-tag') {
      const result = ensureTag({
        tag: process.env.RELEASE_TAG,
        sha: process.env.RELEASE_SHA,
        remote: process.env.RELEASE_REMOTE || 'origin',
      });
      if (process.env.GITHUB_OUTPUT) {
        fs.appendFileSync(process.env.GITHUB_OUTPUT, `created=${result.created}\n`);
      }
      console.log(`${result.created ? 'Created' : 'Reused'} immutable tag ${result.tag} at ${result.sha}`);
    } else if (action === 'notes') {
      process.stdout.write(extractReleaseNotes({
        sha: process.env.RELEASE_SHA,
        tag: process.env.RELEASE_TAG,
      }));
    } else {
      throw new Error('Usage: finalize-release.mjs ensure-tag|notes');
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
