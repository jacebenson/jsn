#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CHANGELOG_PATH, LOCK_PATH, MARKER_PATH, PACKAGE_PATH,
  bumpVersion, git, parseVersion,
} from './release-contract.mjs';

function generateSection({ cwd, baseVersion, version, date }) {
  const lines = git(cwd, 'log', '--no-merges', '--format=%h %s', `v${baseVersion}..HEAD`)
    .split('\n').map(line => line.trim()).filter(Boolean);
  const entries = lines.length ? lines.map(line => `- ${line}`) : ['- No user-facing commits found since the previous release.'];
  return `## v${version} - ${date}\n\n${entries.join('\n')}\n`;
}

export function prepareRelease({ cwd = process.cwd(), releaseType, date = new Date().toISOString().slice(0, 10) }) {
  if (!['patch', 'minor', 'major'].includes(releaseType)) {
    throw new Error('Release type must be patch, minor or major');
  }
  const packagePath = path.join(cwd, PACKAGE_PATH);
  const lockPath = path.join(cwd, LOCK_PATH);
  const markerPath = path.join(cwd, MARKER_PATH);
  const changelogPath = path.join(cwd, CHANGELOG_PATH);

  const dirty = git(cwd, 'status', '--porcelain');
  if (dirty) throw new Error(`Working tree must be clean before preparing a release:\n${dirty}`);

  const baseSha = git(cwd, 'rev-parse', 'HEAD');
  const pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
  const baseVersion = pkg.version;
  parseVersion(baseVersion, 'cli/package.json version');
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  if (lock.version !== baseVersion || lock.packages?.['']?.version !== baseVersion) {
    throw new Error('cli/package-lock.json version fields do not match cli/package.json');
  }
  try {
    git(cwd, 'rev-parse', '--verify', `refs/tags/v${baseVersion}^{commit}`);
  } catch {
    throw new Error(`Base version tag v${baseVersion} does not exist; cannot generate release notes`);
  }

  const version = bumpVersion(baseVersion, releaseType);
  const tag = `v${version}`;
  const branch = `release/${tag}`;
  const marker = {
    schema: 1,
    version,
    tag,
    bump: releaseType,
    base_version: baseVersion,
    base_sha: baseSha,
    notes_file: CHANGELOG_PATH,
  };

  pkg.version = version;
  lock.version = version;
  lock.packages[''].version = version;
  fs.writeFileSync(packagePath, JSON.stringify(pkg, null, 2) + '\n');
  fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n');

  const section = generateSection({ cwd, baseVersion, version, date });
  const existing = fs.existsSync(changelogPath) ? fs.readFileSync(changelogPath, 'utf8') : '# Changelog\n';
  const changelog = existing.startsWith('# Changelog')
    ? existing.replace(/^# Changelog\r?\n\r?\n?/, `# Changelog\n\n${section}\n`)
    : `# Changelog\n\n${section}\n${existing}`;
  fs.mkdirSync(path.dirname(changelogPath), { recursive: true });
  fs.writeFileSync(changelogPath, changelog);

  fs.mkdirSync(path.dirname(markerPath), { recursive: true });
  fs.writeFileSync(markerPath, JSON.stringify(marker, null, 2) + '\n');
  return { version, tag, branch, baseSha, baseVersion, notesFile: CHANGELOG_PATH };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = prepareRelease({
      releaseType: process.argv[2] || process.env.RELEASE_TYPE,
      date: process.env.RELEASE_DATE || undefined,
    });
    if (process.env.GITHUB_OUTPUT) {
      fs.appendFileSync(process.env.GITHUB_OUTPUT,
        `version=${result.version}\ntag=${result.tag}\nbranch=${result.branch}\nbase_sha=${result.baseSha}\n`);
    }
    console.log(`Prepared ${result.tag} on ${result.branch} from ${result.baseSha}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
