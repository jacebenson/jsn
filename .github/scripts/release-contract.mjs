import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

export const MARKER_PATH = '.github/release-intent.json';
export const CHANGELOG_PATH = 'cli/CHANGELOG.md';
export const PACKAGE_PATH = 'cli/package.json';
export const LOCK_PATH = 'cli/package-lock.json';
export const ALLOWED_RELEASE_PATHS = [MARKER_PATH, PACKAGE_PATH, LOCK_PATH, CHANGELOG_PATH];
export const RELEASE_BRANCH_PATTERN = /^release\/(v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*))$/;
export const RELEASE_REF_PATTERN = /^refs\/heads\/release\/v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export const BOT_LOGIN = 'github-actions[bot]';
export const PRODUCTION_TAG_PATTERN = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export function assertSha(sha, label = 'commit SHA') {
  if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha)) {
    throw new Error(`${label} must be a full 40-character lowercase hex commit SHA`);
  }
  return sha;
}

export function parseVersion(version, label = 'version') {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version ?? '');
  if (!match) throw new Error(`${label} must be a semver MAJOR.MINOR.PATCH without leading zeroes`);
  return match.slice(1).map(Number);
}

export function bumpVersion(version, releaseType) {
  const [major, minor, patch] = parseVersion(version);
  if (releaseType === 'patch') return `${major}.${minor}.${patch + 1}`;
  if (releaseType === 'minor') return `${major}.${minor + 1}.0`;
  if (releaseType === 'major') return `${major + 1}.0.0`;
  throw new Error('Release type must be patch, minor or major');
}

export function expectedBump(baseVersion, nextVersion) {
  const [baseMajor, baseMinor, basePatch] = parseVersion(baseVersion, 'base version');
  const [major, minor, patch] = parseVersion(nextVersion, 'next version');
  if (major === baseMajor + 1 && minor === 0 && patch === 0) return 'major';
  if (major === baseMajor && minor === baseMinor + 1 && patch === 0) return 'minor';
  if (major === baseMajor && minor === baseMinor && patch === basePatch + 1) return 'patch';
  return null;
}

export function validateMarker(marker) {
  if (!marker || typeof marker !== 'object' || Array.isArray(marker)) {
    throw new Error('Release marker must be a JSON object');
  }
  const expectedKeys = ['base_sha', 'base_version', 'bump', 'notes_file', 'schema', 'tag', 'version'];
  assert.deepEqual(Object.keys(marker).sort(), expectedKeys, 'Release marker fields are invalid');
  if (marker.schema !== 1) throw new Error('Release marker schema must be 1');
  parseVersion(marker.version, 'Release marker version');
  parseVersion(marker.base_version, 'Release marker base_version');
  assertSha(marker.base_sha, 'Release marker base_sha');
  if (marker.tag !== `v${marker.version}`) throw new Error('Release marker tag does not match its version');
  if (marker.notes_file !== CHANGELOG_PATH) throw new Error(`Release marker notes_file must be ${CHANGELOG_PATH}`);
  const bump = expectedBump(marker.base_version, marker.version);
  if (!bump || marker.bump !== bump) {
    throw new Error(`Release marker version ${marker.version} is not a valid ${marker.bump} bump from ${marker.base_version}`);
  }
  return marker;
}

export function readJsonAt(cwd, sha, file) {
  return JSON.parse(git(cwd, 'show', `${sha}:${file}`));
}

export function readMarkerAt(cwd, sha) {
  let marker;
  try {
    marker = readJsonAt(cwd, sha, MARKER_PATH);
  } catch (error) {
    throw new Error(`Release marker ${MARKER_PATH} is missing from ${sha}: ${error.message}`);
  }
  return validateMarker(marker);
}

export function assertAncestor(cwd, ancestor, descendant, label) {
  assertSha(ancestor, `${label} ancestor`);
  assertSha(descendant, `${label} descendant`);
  try {
    git(cwd, 'merge-base', '--is-ancestor', ancestor, descendant);
  } catch {
    throw new Error(`${label} ${ancestor} is not an ancestor of ${descendant}`);
  }
}

function withoutVersion(pkg) {
  const copy = structuredClone(pkg);
  delete copy.version;
  return copy;
}

function withoutLockVersions(lock) {
  const copy = structuredClone(lock);
  delete copy.version;
  if (copy.packages && Object.hasOwn(copy.packages, '')) delete copy.packages[''].version;
  return copy;
}

export function assertAllowedReleaseChanges({ cwd, fromSha, toSha, marker }) {
  assertSha(fromSha, 'base SHA');
  assertSha(toSha, 'candidate SHA');
  validateMarker(marker);
  const rows = git(cwd, 'diff', '--name-status', '--no-renames', fromSha, toSha)
    .split('\n').filter(Boolean).map(line => {
      const [status, file] = line.split('\t');
      return { status, file };
    });
  for (const row of rows) {
    if (row.status.startsWith('D') || row.status.startsWith('R') || row.status.startsWith('C') || row.status === 'T') {
      throw new Error(`Release changes may not delete, rename or retype ${row.file}`);
    }
  }
  const names = rows.map(row => row.file).sort();
  const unexpected = names.filter(file => !ALLOWED_RELEASE_PATHS.includes(file));
  if (unexpected.length) {
    throw new Error(`Release changes must touch only ${ALLOWED_RELEASE_PATHS.join(', ')}; unexpected: ${unexpected.join(', ')}`);
  }
  const missing = ALLOWED_RELEASE_PATHS.filter(file => !names.includes(file));
  if (missing.length) {
    throw new Error(`Release changes are incomplete; missing: ${missing.join(', ')}`);
  }

  const oldPkg = readJsonAt(cwd, fromSha, PACKAGE_PATH);
  const newPkg = readJsonAt(cwd, toSha, PACKAGE_PATH);
  try {
    assert.deepEqual(withoutVersion(newPkg), withoutVersion(oldPkg));
  } catch {
    throw new Error('cli/package.json may change only its version field in a release');
  }
  if (newPkg.version !== marker.version) {
    throw new Error(`cli/package.json version ${newPkg.version} does not match release marker ${marker.version}`);
  }
  if (oldPkg.version !== marker.base_version) {
    throw new Error(`Release changes are stale: base cli/package.json version ${oldPkg.version} does not match marker base_version ${marker.base_version}`);
  }
  const bump = expectedBump(oldPkg.version, newPkg.version);
  if (!bump || bump !== marker.bump) {
    throw new Error(`cli/package.json version ${newPkg.version} is not the declared ${marker.bump} bump from ${oldPkg.version}`);
  }

  const oldLock = readJsonAt(cwd, fromSha, LOCK_PATH);
  const newLock = readJsonAt(cwd, toSha, LOCK_PATH);
  try {
    assert.deepEqual(withoutLockVersions(newLock), withoutLockVersions(oldLock));
  } catch {
    throw new Error('cli/package-lock.json may change only its top-level and root package version fields in a release');
  }
  if (oldLock.version !== oldPkg.version || oldLock.packages?.['']?.version !== oldPkg.version) {
    throw new Error('Base cli/package-lock.json version does not match base cli/package.json');
  }
  if (newLock.version !== newPkg.version || newLock.packages?.['']?.version !== newPkg.version) {
    throw new Error('cli/package-lock.json version fields do not match cli/package.json');
  }

  const notes = git(cwd, 'show', `${toSha}:${CHANGELOG_PATH}`);
  if (!new RegExp(`^## ${marker.tag.replace(/\./g, '\\.')}(?:\\s|$)`, 'm').test(notes)) {
    throw new Error(`${CHANGELOG_PATH} does not contain release notes for ${marker.tag}`);
  }

  assertAncestor(cwd, marker.base_sha, toSha, `Release marker base_sha for ${marker.tag}`);
  assertAncestor(cwd, marker.base_sha, fromSha, `Release marker base_sha behind ${fromSha}`);
  const basePkg = readJsonAt(cwd, marker.base_sha, PACKAGE_PATH);
  if (basePkg.version !== marker.base_version) {
    throw new Error(`Release marker base_version ${marker.base_version} does not match cli/package.json at base_sha (${basePkg.version})`);
  }
  return { oldPkg, newPkg, oldLock, newLock };
}
