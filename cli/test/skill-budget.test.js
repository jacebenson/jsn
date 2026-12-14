import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildCLI } from '../src/cli.js';

// The skill is installed into every agent harness as one file, so it is a
// router: it says which command to reach for and what safety rule applies.
// Flags, examples and edge cases live in `--help`, which is always current.
// Twenty feature PRs each added a paragraph here before this budget existed.
// The cap is a ceiling, not a target: the file earns its place by saying which
// command to reach for, never by restating a flag.
const MAX_LINES = 72;
const MAX_WORDS = 600;

// Git checks Markdown out with CRLF on Windows; budgets and frontmatter are
// about content, not the checkout's line-ending convention.
const read = () => readFileSync(new URL('../skills/servicenow/SKILL.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

test('the bundled skill stays a router rather than a command reference', () => {
  const text = read();
  const lines = text.replace(/\n$/, '').split('\n').length;
  const words = text.trim().split(/\s+/).length;
  assert.ok(lines <= MAX_LINES,
    `SKILL.md is ${lines} lines, over the ${MAX_LINES}-line budget. Add a pointer to the command, not its flags or its history; --help carries those.`);
  assert.ok(words <= MAX_WORDS,
    `SKILL.md is ${words} words, over the ${MAX_WORDS}-word budget. Cut an existing sentence before adding a new one; every harness installs this file whole.`);
});

test('the skill declares a version the installer can compare', () => {
  const text = read();
  assert.match(text, /^---\n[\s\S]*?version: "\d+\.\d+\.\d+"[\s\S]*?\n---\n/, 'frontmatter must carry a quoted semantic version');
});

test('every command the skill names exists in the registry', () => {
  const registry = buildCLI().commandRegistry().commands;
  const known = new Set(registry.flatMap(command => [command.name, ...(command.aliases || [])]));
  const named = new Set([...read().matchAll(/`jsn ([a-z][a-z0-9-]*)/g)].map(match => match[1]));
  const missing = [...named].filter(name => !known.has(name));
  assert.deepEqual(missing, [], `the skill names commands the CLI does not register: ${missing.join(', ')}`);
});

test('the skill gives the round trip for a large field', () => {
  const line = read().split('\n').find(text => text.includes('--field <name> --out <file>'));
  assert.ok(line, 'the skill names --field <name> --out <file> for script, XML and other large fields');
  assert.match(line, /records update [^\n]*-f <name>=@<file>/);
});

test('the skill routes Fluent compilation to the Now SDK and keeps JSN operational', () => {
  const text = read();
  assert.match(text, /Now SDK \(Fluent\)/,
    'the skill must name the Now SDK as the Fluent compiler');
  assert.match(text, /now-sdk build/, 'the skill must leave compilation to now-sdk build');
  assert.match(text, /jsn app convert/, 'the skill must route SDK build output through jsn app convert');
  assert.match(text, /jsn updatesets import/, 'the skill must promote a converted project through update sets');
  assert.doesNotMatch(text, /jsn (?:compiles|replaces) (?:the )?(?:Fluent|Now SDK)/i,
    'the skill must not claim JSN replaces the Fluent compiler');
});

test('the skill checks release and scoped/global documentation before writing an API', () => {
  const text = read();
  assert.match(text, /jsn docs releases/);
  assert.match(text, /jsn docs [^\n]*--release/s);
  assert.match(text, /scoped (?:or|and) global/i);
  assert.match(text, /(?:missing|no) documentation[^\n]*(?:uncertainty|stop)/i,
    'missing documentation must stop the agent rather than invite an invented method');
});

test('the skill defers update-set completion to an explicit human request', () => {
  const text = read();
  assert.match(text, /(?:complete|completing)[^\n]*(?:only when|explicitly asks)/i);
  assert.doesNotMatch(text, /complete the update set with notes when finished/i,
    'completion must not be presented as an automatic end to development');
});

test('the skill links the worked SDK and JSN development example', () => {
  assert.match(read(), /https:\/\/jsn\.jace\.pro\/docs\/sdk-development\//);
});

test('the skill keeps one rule per line, with no repeated bullet', () => {
  const bullets = read().split('\n').filter(line => line.startsWith('- '));
  const seen = new Map();
  for (const bullet of bullets) {
    const key = bullet.slice(2).toLowerCase();
    assert.equal(seen.has(key), false, `duplicated bullet: ${bullet}`);
    seen.set(key, true);
  }
});
