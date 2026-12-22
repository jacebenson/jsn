import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const root = fileURLToPath(new URL('../../', import.meta.url));
const SKILL_MAX_LINES = 50;
const SKILL_MAX_BYTES = 3000;
const SKILL_ALLOWED_COMMANDS = new Set(['--help', '<command>', 'find', 'docs', 'auth', 'preferences']);
const repositoryFiles = () => execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
  cwd: root, encoding: 'utf8',
}).split('\0').filter(file => file && existsSync(path.join(root, file)));

// Repository ownership contract: only .github/, cli/, and site/ belong at
// the root. Documentation belongs under site/, not a separate docs/ tree.
test('tracked root directories are limited to .github, cli, and site, and task evidence and blocker reports stay out of the repository', () => {
  const files = repositoryFiles();
  const allowed = new Set(['.github', 'cli', 'site']);
  const unexpected = [...new Set(files.filter(file => file.includes('/'))
    .map(file => file.split('/')[0]))].filter(dir => !allowed.has(dir)).sort();
  assert.deepEqual(unexpected, [],
    `Only .github/, cli/, and site/ are allowed at the repository root. Move content out of: ${unexpected.join(', ')}`);
  // Run results and blockers belong in the PR or CI artifacts.
  const reports = files.filter(file => {
    const parts = file.split('/');
    return parts.slice(0, -1).some(part => /^\.?(?:task[-_])?(?:evidence|blockers?)(?:$|[-_])/i.test(part))
      || /^\.?(?:evidence|blockers?)(?:[-_].*)?\.(?:mdx?|txt|json|html)$/i.test(parts.at(-1));
  }).sort();
  assert.deepEqual(reports, [],
    `Do not commit evidence or blockers folders/reports. Put run results and blockers in the PR or CI artifacts; keep durable knowledge in normal docs. Remove: ${reports.join(', ')}`);

  // Keep the packaged CLI skill minimal: only core discovery/meta commands belong here.
  const skillPath = path.join(root, 'cli', 'skills', 'servicenow', 'SKILL.md');
  if (existsSync(skillPath)) {
    const content = readFileSync(skillPath, 'utf8');
    const lines = content.split(/\r?\n/).length;
    const bytes = Buffer.byteLength(content, 'utf8');
    assert.ok(lines <= SKILL_MAX_LINES, `cli/skills/servicenow/SKILL.md has ${lines} lines (max ${SKILL_MAX_LINES}). Keep the skill minimal; rely on \`jsn find\` and \`--help\`.`);
    assert.ok(bytes <= SKILL_MAX_BYTES, `cli/skills/servicenow/SKILL.md is ${bytes} bytes (max ${SKILL_MAX_BYTES}). Keep the skill minimal; rely on \`jsn find\` and \`--help\`.`);
    const disallowed = [...new Set([...content.matchAll(/`jsn\s+([^\s`]+)/g)].map(m => m[1]).filter(cmd => !SKILL_ALLOWED_COMMANDS.has(cmd)))].sort();
    assert.deepEqual(disallowed, [],
      `cli/skills/servicenow/SKILL.md references feature-specific jsn command(s): ${disallowed.join(', ')}. Keep only core discovery/meta commands (${[...SKILL_ALLOWED_COMMANDS].join(', ')}) in SKILL.md.`);
  }
});
