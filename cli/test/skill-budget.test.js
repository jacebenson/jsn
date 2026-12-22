import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const SKILL_PATH = fileURLToPath(new URL('../skills/servicenow/SKILL.md', import.meta.url));

// Keep the packaged skill minimal: only core discovery/meta commands belong here.
// Feature-specific commands belong in `jsn find` and `jsn <command> --help`.
const MAX_LINES = 50;
const MAX_BYTES = 3000;
const ALLOWED_COMMANDS = new Set(['--help', '<command>', 'find', 'docs', 'auth', 'preferences']);

function validateSkillContent(content) {
  const errors = [];
  const bytes = Buffer.byteLength(content, 'utf8');
  const lines = content.split(/\r?\n/).length;

  if (lines > MAX_LINES) {
    errors.push(`SKILL.md has ${lines} lines (max ${MAX_LINES}). Keep the skill minimal; rely on \`jsn find\` and \`--help\`.`);
  }
  if (bytes > MAX_BYTES) {
    errors.push(`SKILL.md is ${bytes} bytes (max ${MAX_BYTES}). Keep the skill minimal; rely on \`jsn find\` and \`--help\`.`);
  }

  const disallowed = new Set();
  for (const match of content.matchAll(/`jsn\s+([^\s`]+)/g)) {
    const token = match[1];
    if (!ALLOWED_COMMANDS.has(token)) {
      disallowed.add(token);
    }
  }
  if (disallowed.size > 0) {
    errors.push(
      `SKILL.md references feature-specific jsn command(s): ${[...disallowed].sort().join(', ')}. ` +
      `Only core discovery/meta commands (${[...ALLOWED_COMMANDS].join(', ')}) belong in SKILL.md; ` +
      `agents discover feature commands via \`jsn find\` and \`jsn <command> --help\`.`,
    );
  }

  return errors;
}

test('packaged cli/skills/servicenow/SKILL.md stays minimal and avoids command catalog bloat', () => {
  const content = fs.readFileSync(SKILL_PATH, 'utf8');
  const errors = validateSkillContent(content);
  assert.deepEqual(errors, [], errors.join('\n'));
});

test('skill budget guard rejects oversized skills and feature-specific command additions', () => {
  const bloated = 'line\n'.repeat(MAX_LINES + 5);
  assert.ok(validateSkillContent(bloated).some((e) => e.includes('lines (max')));

  const withFeatureCmd = '# Skill\nUse `jsn pa scores <id>` or `jsn spwidgets update`.\n';
  const featureErrors = validateSkillContent(withFeatureCmd);
  assert.ok(featureErrors.some((e) => e.includes('pa') && e.includes('spwidgets')));
});
