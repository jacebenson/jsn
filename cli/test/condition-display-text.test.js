// A conditions field such as contract_sla.start_condition reads back, in jsn's
// default display output, as prose: "Active = true .and. Priority = 1 - Critical".
// The Table API stores that prose as the condition, which then matches nothing,
// and the write-back check passes because the stored text equals what was sent.
//
// Contract under test:
//   * records create/update and the generic factory refuse a conditions value
//     that is display text, before any write, and name the raw form
//   * an encoded query in the same field is written unchanged
//   * a field that is not a conditions field takes prose as before
//   * when the dictionary cannot be read, nothing is refused
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { recordsCmd } from '../src/commands/records.js';
import { buildProfileCommand } from '../src/record-profiles.js';
import { captureCommands, findHandler } from './support/command-test-helpers.js';
import { makeApp } from './support/app-test-helpers.js';

before(() => { process.env.XDG_CACHE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-cond-')); });

const SLA = 'a'.repeat(32);
const SHOWN = 'Active = true .and. Priority = 1 - Critical .and. Assignment group is not empty';
const ENCODED = 'active=true^priority=1^assignment_groupISNOTEMPTY^EQ';

function appFor(table, fields, { dictionary = true } = {}) {
  const writes = [];
  const app = makeApp({ sdk: {
    list: async (name, params, opts = {}) => {
      if (name === 'sys_db_object') { if (opts.responseMetadata) opts.responseMetadata.total = 1; return [{ sys_id: 'f'.repeat(32), name: table, super_class: '' }]; }
      if (name === 'sys_dictionary') {
        if (!dictionary) throw Object.assign(new Error('denied'), { status: 403 });
        const rows = Object.entries(fields).map(([element, type], i) => ({ sys_id: String(i).repeat(32), name: table, element, internal_type: type, reference: '' }));
        if (opts.responseMetadata) opts.responseMetadata.total = rows.length;
        return rows;
      }
      return [{ sys_id: { value: SLA, display_value: SLA }, name: { value: 'P1 response', display_value: 'P1 response' } }];
    },
    create: async (name, body) => { writes.push(body); return { sys_id: SLA, ...body }; },
    update: async (name, id, body) => { writes.push(body); return { sys_id: id, ...body }; },
  } });
  return { app, writes };
}

const SLA_FIELDS = { name: 'string', start_condition: 'conditions', stop_condition: 'conditions' };

test('records update and create refuse a condition\'s display text and write nothing', async () => {
  const commands = captureCommands(recordsCmd(fn => fn));
  for (const [command, argv] of [['update', { table: 'contract_sla', 'sys-id': SLA }], ['create', { table: 'contract_sla' }]]) {
    const run = appFor('contract_sla', SLA_FIELDS);
    await assert.rejects(findHandler(commands, command)({ ...argv, field: ['name=P1 response', `start_condition=${SHOWN}`] }, run.app), error => {
      assert.equal(error.code, 'usage_error');
      assert.match(error.message, /start_condition/);
      assert.match(error.message, /display text/);
      assert.match(error.hint, /--display-values raw/);
      return true;
    });
    assert.equal(run.writes.length, 0, `${command} wrote after refusing`);
  }

  const single = appFor('contract_sla', SLA_FIELDS);
  await assert.rejects(findHandler(commands, 'update')({ table: 'contract_sla', 'sys-id': SLA, data: JSON.stringify({ stop_condition: 'State = Resolved' }) }, single.app), /stop_condition/);
  assert.equal(single.writes.length, 0, 'a one-term display condition is refused too');
  const dotted = appFor('contract_sla', SLA_FIELDS);
  await assert.rejects(findHandler(commands, 'update')({ table: 'contract_sla', 'sys-id': SLA, field: ['start_condition=Caller.Department = Finance'] }, dotted.app), /start_condition/);
  assert.equal(dotted.writes.length, 0, 'a dot-walked label is display text too');
});

test('an encoded query, a non-condition field and an unreadable dictionary are written as before', async () => {
  const commands = captureCommands(recordsCmd(fn => fn));
  const encoded = appFor('contract_sla', SLA_FIELDS);
  await findHandler(commands, 'update')({ table: 'contract_sla', 'sys-id': SLA, field: [`start_condition=${ENCODED}`] }, encoded.app);
  assert.deepEqual(encoded.writes, [{ start_condition: ENCODED }]);
  for (const query of ['short_descriptionSTARTSWITHATF SLA Incident^EQ', 'GOTOnameLIKEcore switch', 'Incident']) {
    const spaced = appFor('contract_sla', SLA_FIELDS);
    await findHandler(commands, 'update')({ table: 'contract_sla', 'sys-id': SLA, field: [`stop_condition=${query}`] }, spaced.app);
    assert.deepEqual(spaced.writes, [{ stop_condition: query }], `${query} is not display text`);
  }

  const prose = appFor('contract_sla', SLA_FIELDS);
  await findHandler(commands, 'update')({ table: 'contract_sla', 'sys-id': SLA, field: [`name=${SHOWN}`] }, prose.app);
  assert.deepEqual(prose.writes, [{ name: SHOWN }]);

  const denied = appFor('contract_sla', SLA_FIELDS, { dictionary: false });
  await findHandler(commands, 'update')({ table: 'contract_sla', 'sys-id': SLA, field: [`start_condition=${SHOWN}`] }, denied.app);
  assert.deepEqual(denied.writes, [{ start_condition: SHOWN }], 'no dictionary, no opinion');
});

test('the generic factory refuses a condition\'s display text before its write', async () => {
  const commands = captureCommands(buildProfileCommand('uipolicies', fn => fn));
  const run = appFor('sys_ui_policy', { short_description: 'string', conditions: 'conditions' });
  await assert.rejects(findHandler(commands, 'update')({ identifier: SLA, field: ['conditions=Category = Network .or. Priority = 1 - Critical'] }, run.app), /conditions/);
  assert.equal(run.writes.length, 0);
});
