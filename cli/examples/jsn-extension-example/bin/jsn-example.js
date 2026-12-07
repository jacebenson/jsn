#!/usr/bin/env node
import process from 'node:process';
import { spawnSync } from 'node:child_process';

const MIN_JSN_VERSION = [5, 0, 0];

function parseSemver(text) {
  const match = String(text || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function versionAtLeast(actual, minimum) {
  for (let i = 0; i < 3; i++) {
    if (actual[i] > minimum[i]) return true;
    if (actual[i] < minimum[i]) return false;
  }
  return true;
}

function checkJsnVersion() {
  const res = spawnSync('jsn', ['--version'], { encoding: 'utf8' });
  if (res.error || res.status !== 0) {
    process.stderr.write('Error: `jsn` was not found on PATH or failed to report its version.\n');
    process.exit(1);
  }
  const parsed = parseSemver(res.stdout);
  if (!parsed || !versionAtLeast(parsed, MIN_JSN_VERSION)) {
    process.stderr.write(
      `Error: jsn-example requires jsn >= ${MIN_JSN_VERSION.join('.')}, found "${res.stdout.trim()}".\n`,
    );
    process.exit(1);
  }
}

function runJsn(args) {
  const res = spawnSync('jsn', args, { stdio: 'inherit' });
  if (res.error) {
    process.stderr.write(`Error running jsn: ${res.error.message}\n`);
    process.exit(1);
  }
  process.exit(res.status ?? 0);
}

function printUsage() {
  process.stdout.write(
    [
      'Usage: jsn example <read|write> [args]',
      '',
      'Commands:',
      '  read                         List up to 3 incidents via `jsn incidents list --limit 3 --json`',
      '  write [short description]    Create an incident via `jsn incidents create` (refused on read-only profiles)',
      '',
    ].join('\n'),
  );
}

const [subcommand, ...rest] = process.argv.slice(2);

// `jsn find` runs this with no instance, stdin closed and a 2 s limit: answer at once, without calling jsn.
if (subcommand === '--jsn-describe') {
  process.stdout.write(`${JSON.stringify({
    name: 'example',
    describe: 'Example extension: read and create incidents through jsn',
    keywords: ['extension example', 'sample extension'],
    commands: [
      { invocation: 'jsn example read', description: 'List up to 3 incidents as JSON' },
      { invocation: 'jsn example write <short_description>', description: 'Create an incident (refused on read-only profiles)' },
    ],
  })}\n`);
  process.exit(0);
}

if (!subcommand || subcommand === '--help' || subcommand === '-h') {
  printUsage();
  process.exit(0);
}

checkJsnVersion();

if (subcommand === 'read') {
  runJsn(['incidents', 'list', '--limit', '3', '--json']);
} else if (subcommand === 'write') {
  const shortDescription = rest.join(' ').trim() || 'Example incident from jsn-example';
  runJsn(['incidents', 'create', '--field', `short_description=${shortDescription}`, '--json']);
} else {
  process.stderr.write(`Unknown subcommand: ${subcommand}\n`);
  printUsage();
  process.exit(2);
}
