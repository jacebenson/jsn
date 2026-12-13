// The worked development example is part of the skill contract: it must agree
// with the CLI about which tool owns each step.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = relative => readFileSync(new URL(relative, import.meta.url), 'utf8');
const agents = read('../../site/docs/guides/agents.md');
const example = read('../../site/docs/guides/sdk-development.md');
const guides = JSON.parse(read('../../site/config/guides.json'));

test('the generic agent contract relies on point-of-use authentication', () => {
  assert.doesNotMatch(agents, /Check jsn auth status first/i);
  assert.match(agents, /\/docs\/sdk-development\//);
});

test('the worked development example is registered as a guide', () => {
  assert.equal(guides['sdk-development'], 'guides/sdk-development.md');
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
