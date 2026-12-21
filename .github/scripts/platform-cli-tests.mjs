#!/usr/bin/env node
// Explicit focused offline CLI tests for the macOS and Windows platform lanes.
// Ordinary PR/main CI runs the full suite on Ubuntu and only these files on the
// self-hosted platform runners. Manual CLI validation and release/publish
// validation ask cli.yml for full_suite instead.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
const TEST_ROOT = path.join(REPO_ROOT, 'cli', 'test');

// Chosen for path handling/quoting, real subprocesses, credential backends and
// application packaging: failures that mocked single-OS tests cannot prove.
const BASE_PLATFORM_TESTS = [
  'cli/test/app-add.test.js',
  'cli/test/app-build-update-set.test.js',
  'cli/test/cli-e2e.test.js',
  'cli/test/config-trust-persistence.test.js',
  'cli/test/credential-storage-platform.test.js',
  'cli/test/credential-storage-relative-path.test.js',
  'cli/test/credential-store.test.js',
  'cli/test/credential-transport-security.test.js',
  'cli/test/docs-root-containment.test.js',
  'cli/test/extensions.test.js',
  'cli/test/session-cache-cli.test.js',
  'cli/test/session-cache-e2e.test.js',
];

// auth-escape drives a POSIX PTY through python3 and is skipped on win32.
export const PLATFORM_TESTS = {
  macos: [...BASE_PLATFORM_TESTS, 'cli/test/auth-escape.test.js'].sort(),
  windows: [...BASE_PLATFORM_TESTS].sort(),
};

function validateTest(root, file) {
  if (typeof file !== 'string' || !file) throw new Error(`invalid selected test entry: ${JSON.stringify(file)}`);
  if (!file.startsWith('cli/test/') || !file.endsWith('.test.js')) {
    throw new Error(`platform test must be a .test.js under cli/test: ${file}`);
  }
  const absolute = path.resolve(root, file);
  const relative = path.relative(path.join(root, 'cli', 'test'), absolute);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`platform test escapes cli/test: ${file}`);
  }
  if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) {
    throw new Error(`platform test does not exist: ${file}`);
  }
  return `${path.relative(root, absolute).split(path.sep).join('/')}`;
}

export function selectPlatformTests(platform, root = REPO_ROOT) {
  if (!Object.hasOwn(PLATFORM_TESTS, platform)) {
    throw new Error(`unsupported platform: ${JSON.stringify(platform)} (expected macos or windows)`);
  }
  const tests = PLATFORM_TESTS[platform];
  if (!Array.isArray(tests) || tests.length === 0) throw new Error(`no platform tests configured for ${platform}`);
  const selected = [...new Set(tests.map(file => validateTest(root, file)))].sort();
  if (selected.length === 0) throw new Error(`empty platform selection for ${platform}`);
  return selected;
}

export function writePlatformSelection({ platform, outFile, root = REPO_ROOT, log = console.log }) {
  const selected = selectPlatformTests(platform, root);
  if (!outFile) throw new Error('an output selection file is required (--out or JSN_SELECTED_TESTS_FILE)');
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, `${JSON.stringify({ selected }, null, 2)}\n`);
  log(`Selected ${selected.length} platform-specific CLI test files for ${platform}:`);
  for (const file of selected) log(`  ${file}`);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) fs.appendFileSync(summary, `Platform-specific CLI test files (${platform}): ${selected.length}\n`);
  return selected;
}

function parseArgs(argv) {
  const parsed = { platform: undefined, outFile: process.env.JSN_SELECTED_TESTS_FILE };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--platform' || arg === '--out') {
      const value = argv[++index];
      if (!value || value.startsWith('--')) throw new Error(`missing value for ${arg}`);
      if (arg === '--platform') parsed.platform = value;
      else parsed.outFile = value;
    } else throw new Error(`unknown argument: ${arg}`);
  }
  if (!parsed.platform) throw new Error('missing required --platform');
  if (!parsed.outFile) throw new Error('missing required --out');
  return parsed;
}

function main() {
  try {
    writePlatformSelection(parseArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(`platform-cli-tests: ${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
