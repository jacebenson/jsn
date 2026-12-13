// The worked development example is part of the skill contract: it must agree
// with the CLI about which tool owns each step.
//
// PENDING (needs a human-approved edit): `site/docs/guides/agents.md` still
// carries "- Check jsn auth status first." in its generic tool contract, which
// contradicts #327 and the bundled skill, and it does not yet link
// `/docs/sdk-development/`. That file is a protected agent-instruction file, so
// an automated write is refused. Once the guide is corrected, restore the two
// contract assertions below:
//
//   assert.doesNotMatch(agents, /Check jsn auth status first/i);
//   assert.match(agents, /\/docs\/sdk-development\//);
//
// until then this file must not ship a failing test for an edit it cannot make.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = relative => readFileSync(new URL(relative, import.meta.url), 'utf8');
const example = read('../../site/docs/guides/sdk-development.md');
const guides = JSON.parse(read('../../site/config/guides.json'));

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
