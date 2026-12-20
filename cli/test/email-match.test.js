import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { createYamlWorkflowMock, failure } from './helpers/yaml-workflow-mock.js';
import { formatEmailTest } from '../src/email-report.js';

const id = digit => String(digit).repeat(32);
const ANA = id(3), INC = id(4), PRB = id(5), FLOW = id(6), SNAP = id(7), DRAFT_TRIGGER = id(8), LIVE_TRIGGER = id(9);
const BOX = 'support@example.com';
const gzip = inputs => gzipSync(JSON.stringify(Object.entries(inputs).map(([name, value]) => ({ name, value })))).toString('base64');
const action = (sys_id, name, more = {}) => ({ sys_id: id(sys_id), name, active: 'true', type: 'new', table: 'incident', order: '100', stop_processing: 'true', event_name: 'email.read', filter_condition: '', condition_script: '', from: '', required_roles: '', script: 'current.insert();', action: 'record_action', ...more });

function world(more = {}) {
  return {
    sys_properties: [
      { name: 'glide.email.reply_subject_prefix', value: 're:,Re:,aw:' }, { name: 'glide.email.forward_subject_prefix', value: 'fw:,fwd:,FW:' },
      { name: 'glide.email.read.active', value: 'true' }, { name: 'glide.user.trusted_domain', value: 'example.com' },
    ],
    sys_user: [{ sys_id: ANA, user_name: 'ana', name: 'Ana Silva', email: 'ana@customer.test', active: 'true', locked_out: 'false' }],
    sys_number: [{ prefix: 'INC', category: 'incident' }, { prefix: 'PRB', category: 'problem' }],
    incident: [{ sys_id: INC, number: 'INC0010001', short_description: 'Printer jams' }],
    problem: [{ sys_id: PRB, number: 'PRB0040001', short_description: 'Toner' }],
    sys_watermark: [{ number: 'MSG0000008_aLJc130zDhCV', source_table: 'incident', source_id: INC, email: id(2) }],
    sys_email: [{ sys_id: id(2), message_id: '<sent-1@example.com>' }],
    sysevent_in_email_action: [
      action('a', 'Late catch all', { order: '900' }),
      action('b', 'Create support incident', { order: '50', filter_condition: `recipientsLIKEsales@example.com^NQrecipientsLIKE${BOX}^subjectISNOTEMPTY^EQ` }),
      action('c', 'Update incident', { type: 'reply', order: '10' }),
      action('d', 'Update problem', { type: 'reply', order: '20', table: 'problem' }),
      action('e', 'Old rule', { order: '1', active: 'false' }),
    ],
    sys_hub_flow: [{ sys_id: FLOW, name: 'Supplier mail', active: 'true', status: 'published', master_snapshot: SNAP }],
    // The draft was mended and never published: the published copy still takes every message about an order.
    sys_hub_trigger_instance_v2: [
      { sys_id: DRAFT_TRIGGER, flow: FLOW, trigger_type: 'email', trigger_inputs: gzip({ email_conditions: 'userENDSWITH@supplies.test' }) },
      { sys_id: LIVE_TRIGGER, flow: SNAP, trigger_type: 'email', trigger_inputs: gzip({ email_conditions: 'subjectLIKEorder^EQ', stop_condition_evaluation: '1' }) },
    ],
    ...more,
  };
}
const ask = (mock, subject, more = []) => mock.run(['email', 'test', '--from', 'Ana Silva <ana@customer.test>', '--to', BOX, '--subject', subject, ...(more.includes('--body') ? [] : ['--body', 'It still jams.']), ...more]);
const outcome = data => Object.fromEntries(data.handlers.map(h => [h.name, h.result]));
const reason = (data, name) => data.handlers.find(h => h.name === name).reasons.join(' ');

test('email test names what takes a message, in order, and why each of the others does not', async t => {
  const mock = await createYamlWorkflowMock(t, { tables: world() });

  const fresh = await ask(mock, 'Printer jams');
  assert.equal(fresh.exit, 0, fresh.stdout + fresh.stderr);
  assert.equal(fresh.data.classification.type, 'new');
  assert.deepEqual(fresh.data.handlers.map(h => [h.name, h.result]), [
    ['Supplier mail', 'no_match'], ['Old rule', 'no_match'], ['Update incident', 'no_match'],
    ['Update problem', 'no_match'], ['Create support incident', 'runs'], ['Late catch all', 'not_reached'],
  ]);
  assert.deepEqual(fresh.data.taken_by.map(h => h.name), ['Create support incident']);
  assert.match(reason(fresh.data, 'Supplier mail'), /subjectLIKEorder/);
  assert.match(reason(fresh.data, 'Old rule'), /inactive/);
  assert.match(reason(fresh.data, 'Update incident'), /takes reply mail; this is new/);
  assert.match(reason(fresh.data, 'Late catch all'), /"Create support incident" stops processing first/);
  assert.match(formatEmailTest(fresh.data), /Taken by: inbound action "Create support incident"/);

  // The published trigger decides, and a flow goes before every inbound action.
  const order = await ask(mock, 'Where is my order');
  assert.equal(outcome(order.data)['Supplier mail'], 'runs');
  assert.equal(outcome(order.data)['Create support incident'], 'not_reached');
  assert.match(reason(order.data, 'Create support incident'), /flow "Supplier mail" stops processing first/);

  const numbered = await ask(mock, 'Re: INC0010001 Printer jams');
  assert.deepEqual([numbered.data.classification.type, numbered.data.classification.matched_by, numbered.data.classification.record.sys_id], ['reply', 'record_number', INC]);
  assert.deepEqual(numbered.data.taken_by.map(h => h.name), ['Update incident']);
  assert.match(reason(numbered.data, 'Update problem'), /works on problem; the reply belongs to incident/);

  const bracketed = await ask(mock, 'Re: [INC0010001] Printer jams');
  assert.equal(bracketed.data.classification.type, 'new');
  assert.match(bracketed.data.classification.reason, /\[INC0010001\].*space before/);
  assert.deepEqual(bracketed.data.taken_by.map(h => h.name), ['Create support incident']);

  const marked = await ask(mock, 'Printer', ['--body', 'Thanks\nRef:MSG0000008_aLJc130zDhCV']);
  assert.deepEqual([marked.data.classification.type, marked.data.classification.matched_by], ['reply', 'watermark']);
  const threaded = await ask(mock, 'Printer', ['--in-reply-to', '<sent-1@example.com>']);
  assert.deepEqual([threaded.data.classification.matched_by, threaded.data.classification.record.sys_id], ['in_reply_to', INC]);
  const forwarded = await ask(mock, 'FW: INC0010001', ['--body', 'From: bo@example.com\nRef:MSG0000008_aLJc130zDhCV']);
  assert.deepEqual([forwarded.data.classification.type, forwarded.data.taken_by], ['forward', []]);

  // Two that stop at one order: ServiceNow does not say which goes first, but nothing after them runs.
  Object.assign(mock.table('sysevent_in_email_action').find(row => row.name === 'Late catch all'), { order: '50' });
  mock.table('sysevent_in_email_action').push(action('f', 'Last', { order: '999' }));
  const tied = await ask(mock, 'Printer jams');
  assert.deepEqual(outcome(tied.data), { 'Supplier mail': 'no_match', 'Old rule': 'no_match', 'Update incident': 'no_match', 'Update problem': 'no_match', 'Create support incident': 'may_run', 'Late catch all': 'may_run', Last: 'not_reached' });
  assert.match(reason(tied.data, 'Late catch all'), /same order as "Create support incident"/);
  assert.equal(mock.writes().length, 0);
});

test('email test says what it cannot tell, and asks nothing when the input is wrong', async t => {
  const mock = await createYamlWorkflowMock(t, {
    tables: world({
      sysevent_in_email_action: [
        action('a', 'Scripted', { order: '10', condition_script: 'answer = look(email);' }),
        action('b', 'Case', { order: '20', filter_condition: 'subjectLIKEPRINTER' }),
        action('c', 'Header', { order: '30', filter_condition: 'headersLIKEX-Spam' }),
        action('d', 'Either', { order: '40', filter_condition: 'headersLIKEX-Spam^ORsubjectLIKEjams', stop_processing: 'false' }),
        action('e', 'For Bo', { order: '50', from: id(1) }),
        action('f', 'Staff', { order: '60', required_roles: 'itil' }),
      ],
      sys_hub_flow: [], sys_hub_trigger_instance_v2: [], sys_user_has_role: [],
    }),
    route: req => denied.has(req.pathname.split('/').pop()) ? failure(403, 'denied') : undefined,
  });
  const denied = new Set();

  const unsure = await ask(mock, 'Printer jams');
  assert.deepEqual(outcome(unsure.data), { Scripted: 'may_run', Case: 'may_run', Header: 'may_run', Either: 'may_run', 'For Bo': 'no_match', Staff: 'no_match' });
  assert.deepEqual(unsure.data.taken_by, []);
  assert.match(reason(unsure.data, 'Scripted'), /condition script, which jsn does not run/);
  assert.match(reason(unsure.data, 'Case'), /only if case is ignored/);
  assert.match(reason(unsure.data, 'Header'), /headers/);
  assert.equal(unsure.data.handlers.find(h => h.name === 'Either').reasons.length, 1);
  assert.match(reason(unsure.data, 'Either'), /only if "Scripted", "Case" or "Header" does not stop it first/);
  assert.match(reason(unsure.data, 'Staff'), /itil/);

  // An unknown sender and a reply prefix in another case are doubts, not answers.
  const stranger = await mock.run(['email', 'test', '--from', 'x@elsewhere.test', '--subject', 'RE: INC0010001']);
  assert.deepEqual(stranger.data.classification.possible_types, ['reply', 'new']);
  assert.match(reason(stranger.data, 'Either'), /no active user/);

  // Flows run first, so flows that cannot be read leave every action unproved.
  denied.add('sys_hub_trigger_instance_v2');
  const blind = await ask(mock, 'Printer jams');
  assert.equal(outcome(blind.data).Either, 'may_run');
  assert.match(blind.data.unavailable.map(u => u.table).join(), /sys_hub_trigger_instance_v2/);
  assert.match(formatEmailTest(blind.data), /flows go first and not all of them could be read/);
  denied.clear();
  denied.add('sysevent_in_email_action');
  const none = await ask(mock, 'Printer jams');
  assert.deepEqual([none.data.complete, none.data.handlers], [false, []]);
  assert.match(formatEmailTest(none.data), /Taken by: not certain/);

  const asked = mock.requests.length;
  for (const args of [['--from', 'nobody', '--subject', 'x'], ['--from', 'a@b.test^active=true', '--subject', 'x'], ['--from', 'a@b.test', '--subject', 'x', '--in-reply-to', 'javascript:gs.log(1)@x']]) {
    const refused = await mock.run(['email', 'test', ...args]);
    assert.notEqual(refused.exit, 0, args.join(' '));
  }
  assert.equal(mock.requests.slice(asked).filter(req => req.pathname.startsWith('/api/now/table/')).length, 0);
});
