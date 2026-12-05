import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateFlowManifest } from '../src/flow-create.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const JSN_BIN = path.resolve(__dirname, '../bin/jsn.js');

function runJsn(args) {
  return execFileSync(process.execPath, [JSN_BIN, ...args], {
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
  });
}

test('jsn flows --help surfaces subflows <action>', () => {
  const out = runJsn(['flows', '--help']);
  assert.match(out, /subflows <action>/);
});

test('jsn flows create --help points to jsn flows subflows create', () => {
  const out = runJsn(['flows', 'create', '--help']);
  assert.match(out, /jsn flows subflows create/);
});

test('jsn flows subflows --help and subflows create --help are self-documenting', () => {
  const subHelp = runJsn(['flows', 'subflows', '--help']);
  assert.match(subHelp, /create/);

  const createHelp = runJsn(['flows', 'subflows', 'create', '--help']);
  assert.match(createHelp, /--data/);
  assert.match(createHelp, /--data-file/);
  assert.match(createHelp, /forbid `trigger`/i);
  assert.match(createHelp, /inputs.*outputs/i);
  assert.match(createHelp, /\{\{subflow\.<inputName>\}\}/);
  assert.match(createHelp, /--expect-scope/);
  assert.match(createHelp, /--expect-update-set/);
});

test('subflow manifest validation rejects trigger and accepts inputs/outputs', () => {
  assert.throws(
    () => validateFlowManifest({
      name: 'Bad Subflow',
      type: 'subflow',
      scope: 'global',
      trigger: { type: 'record_create', table: 'incident' },
    }),
    /trigger/i
  );

  assert.doesNotThrow(() => validateFlowManifest({
    name: 'Valid Subflow',
    type: 'subflow',
    scope: 'global',
    inputs: [{ name: 'record_id', type: 'string' }],
    outputs: [{ name: 'result', type: 'string' }],
  }));
});
