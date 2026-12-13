// The agent guide and its worked development example are part of the skill
// contract: they must agree with the CLI and must not restore the mandatory
// auth preflight that #327 removed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = relative => readFileSync(new URL(relative, import.meta.url), 'utf8');
const agents = read('../../site/docs/guides/agents.md');
const example = read('../../site/docs/guides/sdk-development.md');
const guides = JSON.parse(read('../../site/config/guides.json'));

test('the generic agent contract does not restore a mandatory auth preflight', () => {
  assert.doesNotMatch(agents, /Check jsn auth status first/i,
    'the generic contract must not require auth status before every operation');
  assert.match(agents, /Invoke instance commands directly/);
  assert.match(agents, /JSN handles authentication at the point of use/);
});

test('the agent guide links the registered worked development example', () => {
  assert.equal(guides['sdk-development'], 'guides/sdk-development.md');
  assert.match(agents, /\/docs\/sdk-development\//);
});

test('the worked example names the tool that owns each step and its limits', () => {
  assert.match(example, /Now SDK \(Fluent\)[^\n]*compil/i);
  assert.match(example, /now-sdk build/);
  assert.match(example, /jsn app convert/);
  assert.match(example, /jsn updatesets import/);
  assert.match(example, /scoped (?:or|and) global/i);
  assert.match(example, /read (?:the change )?back|readback/i);
  assert.match(example, /only when the human explicitly asks/i);
});

test('the worked example separates local verification from unrun live checks', () => {
  assert.match(example, /verified locally/i);
  assert.match(example, /(?:not run|unrun|not executed)[^\n]*(?:instance|live)/i,
    'the example must say which instance steps were not executed for this change');
});
