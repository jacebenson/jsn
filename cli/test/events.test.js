// `jsn events show` and `jsn events fire`, run through the real parser over a fake SDK.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import yargs from '../src/cli-adapter.js';
import { eventsCmd } from '../src/commands/events.js';

const id = n => n.toString(16).padStart(32, '0');
const EVENT = id(1), RECORD = id(2), FIRED = id(3);
const NAME = 'x_acme.order.dispatch', TABLE = 'x_acme_order';
const display = value => ({ value, display_value: value });
const eventRow = (overrides = {}) => Object.fromEntries(Object.entries({ sys_id: EVENT, name: NAME, queue: '', state: 'error', table: TABLE, instance: RECORD, parm1: '', parm2: '', ...overrides }).map(([key, value]) => [key, display(value)]));

// tables: name -> rows, or an Error to throw. Every call is recorded; scripts are the only writes.
async function run(args, tables = {}, { onScript } = {}) {
  const calls = [], scripts = [], output = {};
  const read = async (table, params) => {
    calls.push({ table, query: params.sysparm_query });
    const rows = typeof tables[table] === 'function' ? tables[table](params.sysparm_query, scripts.length) : tables[table] ?? [];
    if (rows instanceof Error) throw rows;
    return rows;
  };
  const sdk = { list: read, listStrict: read, async executeScript(script) { scripts.push(script); return onScript ?? 'JSN_EVENTS_FIRE_RESULT:{"status":"queued"}'; } };
  const app = { sdk, config: { profiles: {}, activeProfile: null }, requireInstance() {}, getEffectiveInstance: () => 'https://fixture.example.test', output: { getFormat: () => 'json', isInteractive: () => false },
    ok(data, opts) { Object.assign(output, { data, summary: opts.summary, human: data._formatted }); } };
  const exitCode = process.exitCode;
  let error;
  await yargs(['events', ...args]).option('force', { type: 'boolean' }).command(eventsCmd(fn => async argv => fn(argv, app))).parse().catch(caught => { error = caught; });
  const exited = process.exitCode;
  process.exitCode = exitCode;
  return { calls, scripts, error, exited, ...output };
}

test('events show says when the record an event is about is gone, and never calls an unreadable one deleted', async () => {
  const deletedRow = { sys_id: display(id(9)), tablename: display(TABLE), documentkey: display(RECORD), sys_created_on: { value: '2026-12-01 01:00:00', display_value: '2026-12-01 12:00:00' }, sys_created_by: display('abel.tuter') };
  const deleted = await run(['show', EVENT], { sysevent: [eventRow()], sys_audit_delete: [deletedRow] });
  assert.deepEqual(deleted.calls.filter(call => [TABLE, 'sys_audit_delete'].includes(call.table)),
    [{ table: TABLE, query: `sys_id=${RECORD}` }, { table: 'sys_audit_delete', query: `tablename=${TABLE}^documentkey=${RECORD}^ORDERBYDESCsys_created_on` }]);
  assert.deepEqual(deleted.data.record_status, { status: 'deleted', deleted_on: '2026-12-01 12:00:00', deleted_by: 'abel.tuter', deleted_from: TABLE });
  assert.match(deleted.human, new RegExp(`record: +${TABLE} / ${RECORD} \\(no longer exists\\)`));
  assert.match(deleted.human, /The record this event is about no longer exists: .* was deleted 2026-12-01 12:00:00 by abel\.tuter\. The platform does not record whether that is why the event ended in error\./);
  assert.match(deleted.summary, /; its record no longer exists$/);

  // An event on a parent table: the exact lookup finds nothing, then the sys_id alone finds the record under its own table.
  const child = await run(['show', EVENT], { sysevent: [eventRow()], sys_audit_delete: query => (query.startsWith('tablename=') ? [] : [{ ...deletedRow, tablename: display('x_acme_child') }]) });
  assert.equal(child.calls.at(-1).query, `documentkey=${RECORD}^ORDERBYDESCsys_created_on`);
  assert.equal(child.data.record_status.deleted_from, 'x_acme_child');
  assert.match(child.human, /was deleted 2026-12-01 12:00:00 by abel\.tuter \(filed there under x_acme_child\)\./);

  const cases = [
    [{ [TABLE]: [{ sys_id: RECORD }] }, 'found', null],
    [{}, 'not_found', /was not found: .* It was deleted, or it is hidden from you\. Deleted Records shows you no row for it\./],
    [{ sys_audit_delete: new Error('Access forbidden (HTTP 403).') }, 'not_found', /was not found: .* Deleted Records could not be read: Access forbidden \(HTTP 403\)\.(?!\.)/],
    [{ sys_audit_delete: [{ ...deletedRow, documentkey: display(id(8)) }] }, 'not_found', /was not found/],
    [{ [TABLE]: new Error('Access forbidden (HTTP 403).') }, 'unchecked', /could not check .*HTTP 403\)\.(?!\.)/],
    [{ [TABLE]: [{ sys_id: id(8) }] }, 'unchecked', /different record/],
    [{ sysevent: [eventRow({ state: 'processed', table: '', instance: '' })] }, 'none', null],
    [{ sysevent: [eventRow({ state: 'processed', table: 'incident^ORactive=true' })] }, 'unchecked', /does not name a table/],
  ];
  for (const [tables, status, note] of cases) {
    const shown = await run(['show', EVENT], { sysevent: [eventRow({ state: 'processed' })], ...tables });
    assert.equal(shown.data.record_status.status, status);
    assert.ok(!shown.calls.some(call => call.table.includes('^')));
    if (note) assert.match(shown.data.notes.join('\n'), note); else assert.doesNotMatch(shown.data.notes.join('\n'), /record this event is about/);
    assert.doesNotMatch(shown.human, /no longer exists|ended in error/);
  }
});

test('events fire --no-record queues a registered event with a null record, and every refusal writes nothing', async () => {
  const registry = { sysevent_register: [{ sys_id: id(4), event_name: NAME, table: TABLE, queue: '' }] };
  const log = { sysevent: (query, fired) => (fired ? [eventRow({ sys_id: FIRED, state: 'ready', table: '', instance: '' })] : []) };
  const fired = await run(['fire', NAME, '--no-record', '--parm1', '"); gs.print("x', '--force'], { ...registry, ...log });
  assert.equal(fired.error, undefined);
  assert.deepEqual(fired.scripts, [`gs.eventQueue("${NAME}", null, "\\"); gs.print(\\"x", "");\ngs.print("JSN_EVENTS_FIRE_RESULT:" + JSON.stringify({ status: "queued" }));`]);
  assert.deepEqual(fired.calls.filter(call => call.table === 'sysevent').map(call => call.query), Array(2).fill(`name=${NAME}^instanceISEMPTY^ORDERBYDESCsys_created_on`));
  assert.deepEqual([fired.data.verified, fired.data.events[0].sys_id, fired.data.event.record, fired.exited], [true, FIRED, null, undefined]);

  const preview = await run(['fire', NAME, '--no-record', '--dry-run'], { ...registry, ...log });
  assert.equal(preview.scripts.length, 0);
  assert.match(preview.human, /Fire preview: x_acme\.order\.dispatch with no record[\s\S]*registered for x_acme_order; fired with no record, its script actions get no current record/);

  const unseen = await run(['fire', NAME, '--no-record', '--force'], registry);
  assert.deepEqual([unseen.data.verified, unseen.exited], [false, 1], 'a queued event with no new row is not reported as verified');

  const crowded = await run(['fire', NAME, '--no-record', '--wait', '--force'], { ...registry, sysevent: (query, fired) => (fired ? [FIRED, id(7)].map(sysId => eventRow({ sys_id: sysId, state: 'ready', table: '', instance: '' })) : []) });
  assert.match(crowded.data.wait_error, /^2 new x_acme\.order\.dispatch rows appeared, so jsn cannot tell which is this one and followed none$/);
  assert.deepEqual([crowded.data.waited, crowded.exited], [undefined, 1]);

  for (const [args, message] of [
    [[NAME, '--force'], /--no-record for an event that has none/],
    [[NAME, '--table', TABLE, '--force'], /--record needs the 32-hex/],
    [[NAME, '--no-record', '--table', TABLE, '--force'], /leave out --table and --record/],
    [[NAME, '--no-record', '--record', RECORD, '--force'], /leave out --table and --record/],
  ]) {
    const refused = await run(['fire', ...args], { ...registry, ...log });
    assert.match(refused.error.message, message);
    assert.deepEqual([refused.calls.length, refused.scripts.length], [0, 0], args.join(' '));
  }
  for (const [args, tables, message] of [
    [[NAME, '--no-record'], registry, /confirmation required|--force/i],
    [['x_acme.unknown', '--no-record', '--force'], {}, /No event named x_acme\.unknown is registered/],
    [[NAME, '--table', TABLE, '--record', RECORD, '--force'], registry, /No x_acme_order record has sys_id/],
  ]) {
    const refused = await run(['fire', ...args], tables);
    assert.match(refused.error.message, message);
    assert.equal(refused.scripts.length, 0, args.join(' '));
  }
  const onRecord = await run(['fire', NAME, '--table', TABLE, '--record', RECORD, '--force'], { ...registry, ...log, [TABLE]: [{ sys_id: RECORD }] });
  assert.match(onRecord.scripts[0], new RegExp(`new GlideRecord\\("${TABLE}"\\)[\\s\\S]*get\\("${RECORD}"\\)\\) \\{ gs\\.eventQueue\\("${NAME}", jsnRecord, "", ""\\)`));
});
