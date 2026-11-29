// The intent flags are global options, so a command's own Options list never
// shows them. Every page whose writes need capture context must name them:
// two independent agent sessions hit that wall before finding the flags
// (issue #752). Reads and context-exempt writes must not gain the note.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const CLI = path.resolve('bin/jsn.js');
const ENV = {
  ...process.env,
  JSN_NO_VERSION_CHECK: '1',
  JSN_NO_SKILL_CHECK: '1',
};

function help(args) {
  const result = spawnSync('node', [CLI, ...args, '--help'], { encoding: 'utf8', env: ENV, input: '' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

describe('intent flags on mutating command help', () => {
  for (const command of [
    ['tables', 'create'],
    ['columns', 'create'],
    ['records', 'create'],
    ['scopes', 'create'],
    ['eval'],
  ]) {
    it(`jsn ${command.join(' ')} --help names --expect-scope and --expect-update-set`, () => {
      const text = help(command);
      assert.match(text, /--expect-scope/);
      assert.match(text, /--expect-update-set/);
      assert.match(text, /--force never overrides/);
    });
  }

  it('a read page does not advertise a capture requirement', () => {
    assert.doesNotMatch(help(['records', 'list']), /--expect-scope/);
  });

  it('a context-exempt write does not advertise it either', () => {
    // Creating an update set happens before a capture context can be asserted.
    assert.doesNotMatch(help(['updatesets', 'create']), /--expect-scope/);
  });
});
