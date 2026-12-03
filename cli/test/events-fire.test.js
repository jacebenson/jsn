// The mutating surface of `jsn events fire`.
//
// The command fires registered names only, refuses a missing record before any
// write, passes every value to the script as data, finds the new sysevent row
// before reporting success, and stays inert under --dry-run.

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { captureSubcommands, findCommand, wrapHandler } from './support/command-test-helpers.js';
import { eventsCmd } from '../src/commands/events.js';
import { isMutationCommand } from '../src/mutations.js';
import { isLocalPreview } from '../src/capabilities.js';
import { FIRE_RESULT_MARKER, buildFireScript, executeFire, parseFireOutput, planFire, waitForEvent } from '../src/events-fire.js';

const RECORD_ID = 'a1'.repeat(16);
const OLD_EVENT = 'b2'.repeat(16);
const NEW_EVENT = 'c3'.repeat(16);
const NAME = 'x_acme.order.dispatch';
const queued = `${FIRE_RESULT_MARKER}{"status":"queued"}`;

function makeSdk({ scriptOutput = queued, registered = true, recordExists = true, newRows = [NEW_EVENT], states = ['processed'], waitThrows = false } = {}) {
  const calls = [];
  const writes = [];
  let fired = false;
  const eventRow = (id, state = 'ready') => ({ sys_id: id, name: NAME, instance: RECORD_ID, state, queue: '' });
  const sdk = {
    calls,
    writes,
    async list(table, params = {}) {
      calls.push({ op: 'list', table, params });
      const query = String(params.sysparm_query || '');
      if (table === 'sysevent_register') return registered ? [{ sys_id: 'd4'.repeat(16), event_name: NAME, table: 'x_acme_order', queue: '' }] : [];
      if (table === 'x_acme_order') return recordExists ? [{ sys_id: RECORD_ID }] : [];
      if (table === 'sysevent_script_action') return [{ sys_id: 'e5'.repeat(16), event_name: NAME, active: 'true', condition_script: '' }, { sys_id: 'f6'.repeat(16), event_name: NAME, active: 'false', condition_script: '' }];
      if (table === 'sysevent_email_action') return [];
      if (table === 'sysevent' && query.startsWith('sys_id=') && waitThrows) throw new Error('HTTP 502 from the load balancer');
      if (table === 'sysevent' && query.startsWith('sys_id=')) return [eventRow(NEW_EVENT, states.shift() ?? 'processed')];
      if (table === 'sysevent') return [eventRow(OLD_EVENT, 'processed'), ...(fired ? newRows.map(id => eventRow(id)) : [])];
      return [];
    },
    async executeScript(script, scope, opts) {
      calls.push({ op: 'executeScript', script, scope, opts });
      writes.push(['executeScript', script]);
      fired = true;
      return scriptOutput;
    },
    async create(...args) { writes.push(['create', args]); throw new Error('create must not be used'); },
    async update(...args) { writes.push(['update', args]); throw new Error('update must not be used'); },
    async delete(...args) { writes.push(['delete', args]); throw new Error('delete must not be used'); },
  };
  return sdk;
}

function appFor(sdk) {
  return {
    sdk,
    config: { profiles: {}, activeProfile: null },
    requireInstance() {},
    getEffectiveInstance: () => 'https://dev.example.service-now.com',
    ok(data, opts) { this.lastOk = { data, opts }; },
  };
}

const fireCommand = () => findCommand(captureSubcommands(eventsCmd(wrapHandler)), 'fire <name>');
const argv = extra => ({ name: NAME, table: 'x_acme_order', record: RECORD_ID, ...extra });

describe('events fire declaration', () => {
  it('is a mutation a read-only profile refuses, with a local preview', () => {
    assert.ok(isMutationCommand({ _: ['events', 'fire', NAME] }));
    assert.ok(isLocalPreview({ _: ['events', 'fire'], dryRun: true }));
  });
});

describe('events fire refusals write nothing', () => {
  for (const [label, input, pattern] of [
    ['a name that is not a plain name', argv({ name: 'javascript:gs.getUserName()' }), /letters, digits/],
    ['a table that is not a table name', argv({ table: 'incident^ORactive=true' }), /--table/],
    ['a record that is not a sys_id', argv({ record: 'INC0010001' }), /32-hex/],
  ]) {
    it(`refuses ${label} before any request`, async () => {
      const sdk = makeSdk();
      await assert.rejects(planFire(sdk, input), pattern);
      assert.strictEqual(sdk.calls.length, 0);
    });
  }

  it('refuses an unregistered name and a missing record', async () => {
    for (const [options, pattern] of [[{ registered: false }, /No event named x_acme\.order\.dispatch is registered/], [{ recordExists: false }, /No x_acme_order record/]]) {
      const sdk = makeSdk(options);
      const app = appFor(sdk);
      await assert.rejects(fireCommand().handler({ app, ...argv({ force: true }) }), pattern);
      assert.strictEqual(sdk.writes.length, 0);
    }
  });

  it('refuses an unattended fire without --force', async () => {
    const sdk = makeSdk();
    await assert.rejects(fireCommand().handler({ app: appFor(sdk), ...argv() }), error => error.code === 'confirmation_required');
    assert.strictEqual(sdk.writes.length, 0);
  });

  it('prints the registry entry and consumers and writes nothing with --dry-run', async () => {
    const sdk = makeSdk();
    const app = appFor(sdk);
    await fireCommand().handler({ app, ...argv({ dryRun: true }) });
    assert.strictEqual(sdk.writes.length, 0);
    assert.strictEqual(app.lastOk.data.writes_performed, false);
    assert.match(app.lastOk.data._formatted, /SCRIPT ACTIONS LISTENING: 1 active of 2/);
    assert.match(app.lastOk.data._formatted, /Nothing has been written/);
    assert.match(app.lastOk.opts.summary, /1 active script action/);
  });
});

describe('events fire script and result', () => {
  it('passes every value to gs.eventQueue as a string literal', () => {
    const script = buildFireScript({ name: NAME, table: 'x_acme_order', record: RECORD_ID, parm1: '"); gs.print("x', parm2: null, queue: 'acme' });
    assert.match(script, /new GlideRecord\("x_acme_order"\)/);
    assert.ok(script.includes(`gs.eventQueue("${NAME}", jsnRecord, "\\"); gs.print(\\"x", "", "acme")`));
    const noQueue = buildFireScript({ name: NAME, table: 'x_acme_order', record: RECORD_ID });
    assert.ok(noQueue.includes(`gs.eventQueue("${NAME}", jsnRecord, "", "")`), 'no queue argument means the platform default');
  });

  it('refuses to claim an outcome without the result marker', () => {
    assert.strictEqual(parseFireOutput(`noise\n${queued}`).status, 'queued');
    assert.throws(() => parseFireOutput('no marker'), /returned no JSN_EVENTS_FIRE_RESULT: line/);
    assert.throws(() => parseFireOutput(`${FIRE_RESULT_MARKER}{bad`), /malformed/);
  });

  it('finds the new row before counting the event as queued', async () => {
    const sdk = makeSdk();
    const result = await executeFire(sdk, await planFire(sdk, argv()));
    assert.strictEqual(result.verified, true);
    assert.deepStrictEqual(result.events.map(event => event.sys_id), [NEW_EVENT]);
    assert.deepStrictEqual(sdk.writes.map(entry => entry[0]), ['executeScript']);
  });

  it('reports a queued event with no new row as a failure, and refuses a record gone at run time', async () => {
    const app = appFor(makeSdk({ newRows: [] }));
    await fireCommand().handler({ app, ...argv({ force: true }) });
    assert.strictEqual(app.lastOk.data.verified, false);
    assert.strictEqual(process.exitCode, 1);
    process.exitCode = 0;

    const gone = appFor(makeSdk({ scriptOutput: `${FIRE_RESULT_MARKER}{"status":"not_found"}` }));
    await assert.rejects(fireCommand().handler({ app: gone, ...argv({ force: true }) }), /not there when it ran\. Nothing was queued/);
    assert.strictEqual(gone.lastOk, undefined);
  });

  it('asks approval for the exact command typed, flags and all', async () => {
    const sdk = makeSdk();
    const input = argv({ parm1: 'hello', queue: 'acme' });
    Object.defineProperty(input, '_rawArgs', { value: ['events', 'fire', NAME, '--table', 'x_acme_order', '--record', RECORD_ID, '--parm1', 'hello', '--queue', 'acme'] });
    await assert.rejects(fireCommand().handler({ app: appFor(sdk), ...input, _rawArgs: input._rawArgs }), error => /--parm1 hello --queue acme --force/.test(error.hint));
    assert.strictEqual(sdk.writes.length, 0);
  });

  it('still reports the queued event when following it fails', async () => {
    const app = appFor(makeSdk({ waitThrows: true }));
    await fireCommand().handler({ app, ...argv({ force: true, wait: true }) });
    assert.strictEqual(app.lastOk.data.events[0].sys_id, NEW_EVENT);
    assert.match(app.lastOk.data.wait_error, /502/);
    assert.match(app.lastOk.data._formatted, /queued, but following it failed/);
    assert.strictEqual(process.exitCode, 1);
    process.exitCode = 0;
  });

  it('waits until the event leaves ready, and stops at the deadline', async () => {
    let clock = 0;
    const tick = { sleep: async ms => { clock += ms; }, now: () => clock };
    assert.strictEqual((await waitForEvent(makeSdk({ states: ['ready', 'ready', 'processed'] }), NEW_EVENT, 60, tick)).state, 'processed');
    clock = 0;
    assert.strictEqual((await waitForEvent(makeSdk({ states: Array(10).fill('ready') }), NEW_EVENT, 4, tick)).state, 'ready');
  });

  it('exits nonzero when --wait ends with the event still ready', async () => {
    const app = appFor(makeSdk({ states: Array(3).fill('ready') }));
    await fireCommand().handler({ app, ...argv({ force: true, wait: true, timeout: 1 }) });
    assert.strictEqual(app.lastOk.data.verified, true);
    assert.strictEqual(app.lastOk.data.waited.state, 'ready');
    assert.strictEqual(process.exitCode, 1);
    process.exitCode = 0;
  });
});
