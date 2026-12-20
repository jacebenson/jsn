import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createYamlWorkflowMock, failure, html } from './helpers/yaml-workflow-mock.js';
import { formatEmailReprocess } from '../src/email-report.js';
import { writesCustomization } from '../src/mutation-context.js';

const id = digit => String(digit).repeat(32);
const MAIL = id(1), IGNORED = id(2), SENT = id(3), INC = id(4), OLD_EVENT = id(5), NEW_EVENT = id(6);
// The shape of the platform's own form action: queue email.read for this row, then make ignored mail eligible.
const ACTION = `var evt = new GlideRecord('sysevent');
evt.name = 'email.read'; evt.parm1 = current.sys_id; evt.insert();
gs.addInfoMessage('queued');
if (current.type == 'received-ignored') { current.type = 'received'; current.update(); }`;
const mail = (sys_id, type, more = {}) => ({ sys_id, type, state: 'processed', user: 'ana@example.com', recipients: 'support@example.com', subject: 'Printer jams', body_text: 'It jams.', headers: 'Subject: Printer jams', receive_type: 'new', target_table: 'incident', instance: INC, message_id: `<${sys_id[0]}@example.com>`, error_string: '', ...more });

async function world(t, { action = [ACTION], script = {}, ...options } = {}) {
  const denied = new Set(), ran = [];
  const mock = await createYamlWorkflowMock(t, {
    ...options,
    tables: {
      sys_email: [mail(MAIL, 'received'), mail(IGNORED, 'received-ignored', { target_table: '', instance: '', receive_type: '' }), mail(SENT, 'sent')],
      incident: [{ sys_id: INC, number: 'INC0010001', short_description: 'Printer jams' }],
      sysevent: [{ sys_id: OLD_EVENT, name: 'email.read', parm1: MAIL, state: 'processed', sys_created_on: '2026-01-02 03:04:05' }],
      syslog_email: [[MAIL, "Processed 'Create incident', created incident :INC0010001"], [MAIL, "Skipping script 'Reply', email is type 'new'"], [MAIL, 'Trigger x email conditions not satisfied, skipping'], [SENT, 'Sent']].map(([email, message], index) => ({ sys_id: id('cdef'[index]), email, message, sys_created_on: '2026-01-02 03:04:06' })),
      sys_ui_action: action.map((source, index) => ({ sys_id: id('abc'[index]), name: 'Reprocess Email', table: 'sys_email', active: 'true', script: source })),
      sys_user: [{ sys_id: id(7), user_name: 'ana', name: 'Ana Silva', email: 'ana@example.com', active: 'true', locked_out: 'false' }],
      sysevent_in_email_action: [{ sys_id: id(8), name: 'Create incident', active: 'true', type: 'new', table: 'incident', order: '100', stop_processing: 'true', event_name: 'email.read', filter_condition: 'headersLIKESubject', script: 'current.insert();' }],
    },
    route: req => {
      if (denied.has(req.pathname.split('/').pop())) return failure(403, 'denied');
      if (req.pathname !== '/sys.scripts.do') return undefined;
      if (req.method === 'GET') return html('<input name="sysparm_ck" type="hidden" value="t">');
      ran.push(new URLSearchParams(req.bodyText).get('script'));
      const printed = script.output ?? execute(mock, ran.at(-1), script);
      return script.status ? failure(script.status, 'Bad gateway') : html(`<PRE>${script.before ?? ''}${printed}</PRE>`);
    },
  });
  return { mock, denied, ran, events: () => mock.table('sysevent').length };
}

/** Enough of the script engine to run the wrapper and the action inside it against the mock's rows. */
function execute(mock, source, { role = true } = {}) {
  const printed = [];
  class GlideRecord {
    constructor(table) { this.table_ = table; }
    get(sysId) { const row = mock.table(this.table_).find(item => item.sys_id === sysId); if (row) Object.assign(this, row); return Boolean(row); }
    getValue(field) { return this[field] ?? null; }
    insert() { const { table_, ...row } = this; mock.add(table_, { sys_id: NEW_EVENT, state: 'ready', sys_created_on: '2026-01-03 03:04:05', ...row }); return NEW_EVENT; }
    update() { const row = mock.table(this.table_).find(item => item.sys_id === this.sys_id); row.type = this.type; }
  }
  vm.runInNewContext(source, { GlideRecord, gs: { print: line => printed.push(`*** Script: ${line}`), addInfoMessage() {}, hasRole: () => role } });
  return printed.join('<BR/>');
}

test('email reprocess shows what a second run would do, and queues it only with --yes', async t => {
  const { mock, ran, events } = await world(t);

  const preview = await mock.run(['email', 'reprocess', MAIL]);
  assert.equal(preview.exit, 0, preview.stdout + preview.stderr);
  assert.equal(preview.data.queued, false);
  assert.deepEqual(preview.data.would_be_taken_by.map(h => h.name), ['Create incident']);
  assert.deepEqual([preview.data.already_produced.record.label, preview.data.already_produced.runs.length], ['INC0010001', 1]);
  assert.deepEqual(preview.data.already_produced.log.map(line => line.message), ["Processed 'Create incident', created incident :INC0010001"], 'what handled it, without the skips');
  assert.match(preview.data.rerun, new RegExp(`jsn email reprocess ${MAIL} --yes`));
  assert.match(formatEmailReprocess(preview.data), /Nothing was queued[\s\S]*INC0010001[\s\S]*Processed 'Create incident'[\s\S]*taken by/);
  assert.deepEqual([mock.writes().length, ran.length, events()], [0, 0, 1]);

  const done = await mock.run(['email', 'reprocess', '<1@example.com>', '--yes']);
  assert.equal(done.exit, 0, done.stdout + done.stderr);
  assert.deepEqual([done.data.queued, done.data.event.sys_id, ran.length], [true, NEW_EVENT, 1]);
  assert.ok(ran[0].includes(ACTION), 'runs the action as it is stored on the instance');
  assert.deepEqual(mock.table('sysevent').at(-1).parm1, MAIL);

  assert.equal(await writesCustomization({}, { _: ['email', 'reprocess', MAIL] }), false, 'queues work, so it needs no update set');

  // Still waiting in the queue: a retry must not handle the message twice.
  const again = await mock.run(['email', 'reprocess', MAIL, '--yes']);
  assert.notEqual(again.exit, 0);
  assert.match(again.stdout + again.stderr, /already waiting/);
  // Once a node takes the event its state is "queued." and the node's id: it is still being worked on.
  mock.table('sysevent').at(-1).state = `queued.${id(9)}`;
  const waiting = await mock.run(['email', 'reprocess', MAIL]);
  assert.deepEqual([waiting.exit, waiting.data.rerun], [0, undefined], 'offers no run that would be refused');
  assert.match(formatEmailReprocess(waiting.data), /--yes would be refused[\s\S]*already waiting/);
  assert.deepEqual([ran.length, events()], [1, 2]);

  // The person reads this before --yes, so what is not certain shows here too.
  Object.assign(mock.table('sys_email').find(row => row.sys_id === IGNORED), { body_text: 'Ref:MSG0000008_aLJc130zDhCV' });
  const doubtful = formatEmailReprocess((await mock.run(['email', 'reprocess', IGNORED])).data);
  assert.match(doubtful, /no line says a flow or action took it \(skips are left out\)[\s\S]*not certain: the watermark or its record was not found/);

  const ignored = await mock.run(['email', 'reprocess', IGNORED, '--yes']);
  assert.deepEqual([ignored.data.queued, mock.table('sys_email').find(row => row.sys_id === IGNORED).type], [true, 'received']);
});

test('email reprocess refuses what it cannot do safely, and never claims a run it cannot see', async t => {
  const profile = { instance_url: 'https://fixture.invalid', auth_method: 'basic', username: 'fixture', skip_confirmations: true };
  const base = await world(t, { profiles: { fixture: { ...profile, read_only: false }, reader: { ...profile, read_only: true } } });
  const refused = async (fixture, args, why) => {
    const result = await fixture.mock.run(['email', 'reprocess', ...args]);
    assert.notEqual(result.exit, 0, args.join(' '));
    assert.match(result.stdout + result.stderr, why);
    assert.deepEqual([fixture.ran.length, fixture.events()], [0, 1], args.join(' '));
  };
  await refused(base, [SENT, '--yes'], /has type .*sent/);
  await refused(base, [id(9), '--yes'], /not found/i);
  // mutations.test.js holds the guard that stops --yes on a read-only profile; --dry-run is the form that profile may use.
  const dry = await base.mock.run(['email', 'reprocess', MAIL, '--dry-run', '--yes'], { profile: 'reader' });
  assert.deepEqual([dry.exit, dry.data.queued, base.ran.length], [0, false, 0]);
  base.denied.add('sysevent');
  await refused(base, [MAIL, '--yes'], /event log/);

  await refused(await world(t, { action: [] }), [MAIL, '--yes'], /Reprocess Email/);
  await refused(await world(t, { action: [ACTION, ACTION] }), [MAIL, '--yes'], /refusing to guess/);

  // The script ran, but nothing shows it queued the message.
  for (const [script, why] of [[{ role: false }, /admin/], [{ output: 'JSN_EMAIL_REPROCESS_RESULT:{"status":"ran"}' }, /no new email\.read event/], [{ output: 'nothing' }, /outcome is unknown/]]) {
    const fixture = await world(t, { script });
    const result = await fixture.mock.run(['email', 'reprocess', MAIL, '--yes']);
    assert.notEqual(result.exit, 0);
    assert.match(result.stdout + result.stderr, why);
    assert.equal(fixture.events(), 1);
  }
  // The write can work and the answer still be bad. The event log settles it.
  for (const [script, error] of [[{ before: 'Evaluator: org.mozilla.javascript.EcmaError: from another rule<BR/>' }, null], [{ status: 502 }, /502/]]) {
    const fixture = await world(t, { script });
    const result = await fixture.mock.run(['email', 'reprocess', MAIL, '--yes']);
    assert.deepEqual([result.data?.queued, fixture.ran.length, fixture.events()], [true, 1, 2], result.stdout + result.stderr);
    if (error) assert.match(result.data.script_error, error); else assert.equal(result.exit, 0);
  }
  const broken = await world(t, { action: [`${ACTION}\nthrow new Error('late');`] });
  const late = await broken.mock.run(['email', 'reprocess', MAIL, '--yes']);
  assert.deepEqual([late.exit, late.data.queued], [1, true]);
  assert.match(formatEmailReprocess(late.data), /late/);
});
