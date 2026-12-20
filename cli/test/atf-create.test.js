import { it } from 'node:test';
import assert from 'node:assert/strict';
import { atfCmd } from '../src/commands/atf.js';
import { findHandler } from './support/command-test-helpers.js';
import { makeApp } from './support/app-test-helpers.js';

const TEST = 'a'.repeat(32), CONFIG = 'c'.repeat(32);
const NEW = ['d'.repeat(32), 'e'.repeat(32)];

// An instance that keeps what it is sent, unless `stored` says what it saved for a step instead.
function sdk(sent, stored) {
  const rows = {
    sys_atf_step_config: [{ sys_id: CONFIG, name: 'Run Server Side Script' }],
    atf_input_variable: [],
    sys_atf_step: sent.map((step, index) => ({ sys_id: NEW[index], test: TEST, order: String(index + 1), active: 'true', step_config: { value: CONFIG, display_value: 'Run Server Side Script' }, description: step.description ?? '', notes: step.notes ?? '', ...stored[index] })),
    sys_variable_value: [],
  };
  return {
    listStrict: async (table, params) => table === 'sys_atf_test' ? params.get('sysparm_query') === `sys_id=${TEST}` ? [{ sys_id: TEST, name: 'Rates', active: 'true' }] : [] : rows[table],
    executeScript: async () => `JSN_ATF_CREATE_RESULT:${JSON.stringify({ test: TEST, steps: NEW.slice(0, sent.length), suite_member: '', failed: null })}`,
  };
}

async function create(sent, stored = []) {
  const app = makeApp({ sdk: sdk(sent, stored) }), before = process.exitCode;
  try {
    process.exitCode = 0;
    await findHandler(atfCmd(fn => fn), 'create')({ data: JSON.stringify({ name: 'Rates', steps: sent.map(step => ({ step_config: CONFIG, ...step })) }) }, app);
    const [{ data, opts }] = app.outputCalls;
    return { verified: data.verified, mismatches: data.mismatches, replaced: data.replaced_descriptions, exitCode: process.exitCode, summary: opts.summary, text: data._formatted };
  } finally { process.exitCode = before; }
}

it('atf create names the step descriptions the instance replaced, and fails on notes it did not keep', async () => {
  const steps = [{ description: 'Check each rate band', notes: 'See the rate card\r\nand its bands' }, { description: 'Second\r\nstep' }];
  const kept = await create(steps, [{ notes: 'See the rate card\nand its bands' }, { description: 'Second\nstep' }]);
  assert.deepEqual([kept.verified, kept.mismatches, kept.replaced, kept.exitCode, kept.summary], [true, [], [], 0, `Created and read back Rates (${TEST}) with 2 step(s)`]);

  const replaced = await create(steps, [{ description: 'Run Server Side Validation Script' }, { description: '' }]);
  assert.deepEqual([replaced.verified, replaced.mismatches, replaced.exitCode], [true, [], 0]);
  assert.deepEqual(replaced.replaced, [{ step: 1, sent: 'Check each rate band', stored: 'Run Server Side Validation Script' }, { step: 2, sent: 'Second\r\nstep', stored: '' }]);
  assert.equal(replaced.summary, `${kept.summary}; the instance replaced the description given for step 1, 2`);
  assert.match(replaced.text, /Step 1 does not keep the description you gave; the instance stored "Run Server Side Validation Script"/);

  for (const [stored, said] of [['Other', 'as "Other"'], ['', 'unset']]) {
    const lost = await create(steps, [{ notes: stored }]);
    assert.deepEqual([lost.verified, lost.mismatches, lost.exitCode], [false, [`step 1 notes reads back ${said}`], 1]);
  }
  // Text the instance writes where none was given is no difference.
  const given = await create([{}], [{ description: 'Run Server Side Validation Script', notes: 'Generated' }]);
  assert.deepEqual([given.verified, given.replaced], [true, []]);
});
