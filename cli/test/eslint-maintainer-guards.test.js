import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const eslint = new ESLint({ cwd });

test('ESLint rejects console.log in new CLI source files while allowing app.output and console.error', async () => {
  const [rejected] = await eslint.lintText("console.log('hi');\n", { filePath: 'src/commands/new-command.js' });
  const ruleIds = rejected.messages.map(m => m.ruleId);
  assert.ok(ruleIds.includes('no-restricted-properties'), JSON.stringify(rejected.messages));

  const [allowed] = await eslint.lintText("console.error('diagnostic');\n", { filePath: 'src/commands/new-command.js' });
  assert.deepEqual(allowed.messages, []);
});

test('ESLint rejects focused .only test calls while allowing normal tests and conditional skips', async () => {
  for (const snippet of [
    "import { describe, it, test } from 'node:test';\ndescribe.only('x', () => {});\n",
    "import { it } from 'node:test';\nit.only('x', () => {});\n",
    "import { test } from 'node:test';\ntest.only('x', () => {});\n",
  ]) {
    const [result] = await eslint.lintText(snippet, { filePath: 'test/sample.test.js' });
    assert.ok(
      result.messages.some(m => m.ruleId === 'no-restricted-properties'),
      `expected no-restricted-properties for ${snippet}, got ${JSON.stringify(result.messages)}`,
    );
  }

  const [valid] = await eslint.lintText(
    "import { test } from 'node:test';\ntest('x', { skip: process.platform === 'win32' }, () => {});\n",
    { filePath: 'test/sample.test.js' },
  );
  assert.deepEqual(valid.messages, []);
});
