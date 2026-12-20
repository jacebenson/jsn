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
      { name: 'glide.email.reply_subject_prefix', value: 're:,aw:' }, { name: 'glide.email.forward_subject_prefix', value: 'fw:,fwd:' },
      { name: 'glide.email.read.active', value: 'true' }, { name: 'glide.user.trusted_domain', value: 'example.com' },
    ],
    sys_user: [{ sys_id: ANA, user_name: 'ana', name: 'Ana Silva', email: 'ana@customer.test', active: 'true', locked_out: 'false' }],
    sys_number: [{ prefix: 'INC', category: 'incident' }, { prefix: 'PRB', category: 'problem' }],
    incident: [{ sys_id: INC, number: 'INC0010001', short_description: 'Printer jams' }],
    problem: [{ sys_id: PRB, number: 'PRB0040001', short_description: 'Toner' }],
    sys_watermark: [{ number: 'MSG0000008_aLJc130zDhCV', source_table: 'incident', source_id: INC, email: id(2) }],
    sys_email: [{ sys_id: id(2), message_id: '<sent=1@example.com>' }],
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

  // Only the start of a number counts: what follows it does not matter, and the prefix must be in its own case.
  for (const [subject, type] of [['RE:INC0010001 jams', 'reply'], ['re: INC0010001: jams', 'reply'], ['re: about INC0010001abc', 'reply'], ['re: "INC0010001"', 'new'], ['re: jams/INC0010001', 'new'], ['re: inc0010001', 'new']]) {
    const { classification } = (await ask(mock, subject)).data;
    assert.deepEqual([classification.type, classification.certain, classification.record?.sys_id], [type, true, type === 'reply' ? INC : undefined], subject);
  }
  assert.match((await ask(mock, 're: inc0010001')).data.classification.reason, /prefix is INC, in that case/);

  const marked = await ask(mock, 'Printer', ['--body', 'Thanks\nRef:MSG0000008_aLJc130zDhCV']);
  assert.deepEqual([marked.data.classification.type, marked.data.classification.matched_by], ['reply', 'watermark']);
  const threaded = await ask(mock, 'Printer', ['--in-reply-to', '<sent=1@example.com>']);
  assert.deepEqual([threaded.data.classification.matched_by, threaded.data.classification.record.sys_id], ['in_reply_to', INC]);
  const disagree = (await ask(mock, 'Re: PRB0040001', ['--in-reply-to', '<sent=1@example.com>'])).data;
  assert.deepEqual([disagree.classification.matched_by, disagree.classification.certain, outcome(disagree)['Update incident'], outcome(disagree)['Update problem']], ['in_reply_to', false, 'may_run', 'may_run']);
  assert.match(disagree.classification.doubts.join(), /PRB0040001/);
  assert.equal((await ask(mock, 'Re: INC0010001', ['--in-reply-to', '<elsewhere@example.com>'])).data.taken_by[0]?.name, 'Update incident', 'a message nobody here sent leaves the number');
  const forwarded = await ask(mock, 'FW: INC0010001', ['--body', 'From: bo@example.com\nRef:MSG0000008_aLJc130zDhCV']);
  assert.deepEqual([forwarded.data.classification.type, forwarded.data.taken_by], ['forward', []]);
  assert.deepEqual((await ask(mock, 'Fwd: Printer')).data.classification.possible_types, ['forward'], 'needs no quoted From: line');

  // Two that share an order: ServiceNow may evaluate every action then, even past one that stops processing.
  Object.assign(mock.table('sysevent_in_email_action').find(row => row.name === 'Late catch all'), { order: '50' });
  mock.table('sysevent_in_email_action').push(action('f', 'Last', { order: '999' }));
  const tied = await ask(mock, 'Printer jams');
  assert.deepEqual(outcome(tied.data), { 'Supplier mail': 'no_match', 'Old rule': 'no_match', 'Update incident': 'no_match', 'Update problem': 'no_match', 'Create support incident': 'may_run', 'Late catch all': 'may_run', Last: 'may_run' });
  assert.match(reason(tied.data, 'Late catch all'), /same order as "Create support incident"/);

  // A flow whose draft was moved to another trigger is still found by its published copy; the same snapshot in the old table changes nothing.
  mock.table('sys_hub_trigger_instance_v2').shift();
  mock.tables.set('sys_hub_trigger_instance', [{ sys_id: id(0), flow: SNAP, trigger_type: 'email' }]);
  mock.table('sys_hub_flow').push({ sys_id: id(1), name: 'Second flow', active: 'true', status: 'published', master_snapshot: id(2) });
  mock.table('sys_hub_trigger_instance_v2').push({ sys_id: 'f'.repeat(32), flow: id(2), trigger_type: 'email', trigger_inputs: gzip({ email_conditions: '', order: '10' }) });
  assert.equal(outcome((await ask(mock, 'Printer jams')).data)['Second flow'], 'runs');
  const both = outcome((await ask(mock, 'Where is my order')).data);
  assert.deepEqual([both['Supplier mail'], both['Second flow']], ['may_run', 'may_run'], 'one has no order, so which goes first is not known');
  assert.equal(mock.writes().length, 0);
});

test('email test says what it cannot tell, and asks nothing when the input is wrong', async t => {
  const mock = await createYamlWorkflowMock(t, {
    tables: world({
      sysevent_in_email_action: [
        action('a', 'Scripted', { order: '10', condition_script: 'answer = look(email);' }),
        action('b', 'Case', { order: '20', filter_condition: 'subjectLIKEPRINTER', stop_processing: 'false' }),
        action('c', 'Header', { order: '30', filter_condition: 'headersLIKEX-Spam' }),
        action('d', 'Either', { order: '40', filter_condition: 'headersLIKEX-Spam^ORsubjectLIKEjams', stop_processing: 'false' }),
        action('e', 'For Bo', { order: '50', from: id(1) }),
        action('f', 'Staff', { order: '60', required_roles: 'itil,agent' }),
      ],
      sys_hub_flow: [], sys_hub_trigger_instance_v2: [], sys_user_has_role: [{ user: ANA, 'role.name': 'itil' }],
    }),
    route: req => denied.has(req.pathname.split('/').pop()) ? failure(403, 'denied') : undefined,
  });
  const denied = new Set();

  const unsure = await ask(mock, 'Printer jams');
  assert.deepEqual(outcome(unsure.data), { Scripted: 'may_run', Case: 'may_run', Header: 'may_run', Either: 'may_run', 'For Bo': 'no_match', Staff: 'no_match' });
  assert.deepEqual(unsure.data.taken_by, []);
  assert.match(reason(unsure.data, 'Scripted'), /condition script, which jsn does not run/);
  assert.equal(reason(unsure.data, 'Case'), 'only if "Scripted" does not stop it first', 'filters ignore case');
  assert.match(reason(unsure.data, 'Header'), /headers/);
  assert.equal(unsure.data.handlers.find(h => h.name === 'Either').reasons.length, 1);
  assert.match(reason(unsure.data, 'Either'), /only if "Scripted" or "Header" does not stop it first/);
  assert.match(reason(unsure.data, 'Staff'), /needs the sender to have itil, agent/);

  mock.table('sys_user_has_role').push({ user: ANA, 'role.name': 'admin' });
  assert.match(reason((await ask(mock, 'Printer jams')).data, 'Staff'), /has admin instead/);

  // An unknown sender is a doubt, not an answer.
  const stranger = await mock.run(['email', 'test', '--from', 'x@elsewhere.test', '--subject', 'Printer jams']);
  assert.match(reason(stranger.data, 'Either'), /no active user/);

  // A field nobody gave, a limit whose user is gone and a hidden active flag are not answers either; a certain stop still ends the walk.
  mock.tables.set('sysevent_in_email_action', [
    action('a', 'Copied', { order: '1', filter_condition: 'copiedISEMPTY' }), action('b', 'Gone', { order: '2', from: { value: id(9), display_value: '' } }), action('c', 'Hidden', { order: '3', active: undefined }),
    action('d', 'To', { order: '4', filter_condition: `recipients=${BOX}` }), action('e', 'After', { order: '5' }),
  ]);
  const named = await mock.run(['email', 'test', '--from', 'ana@customer.test', '--to', `Support <${BOX}>`, '--subject', 'Printer jams']);
  assert.deepEqual(outcome(named.data), { Copied: 'may_run', Gone: 'may_run', Hidden: 'may_run', To: 'may_run', After: 'not_reached' });

  // Which record a reply belongs to is a doubt when there are two numbers, or when the watermark leads nowhere this user can see.
  mock.tables.set('sysevent_in_email_action', [action('a', 'New'), action('c', 'Update incident', { type: 'reply', order: '10' }), action('d', 'Update problem', { type: 'reply', order: '20', table: 'problem' })]);
  const mixed = { New: 'may_run', 'Update incident': 'may_run', 'Update problem': 'may_run' }, incidentOnly = { ...mixed, 'Update problem': 'no_match' };
  assert.deepEqual(outcome((await ask(mock, 'Re: INC0010001 and PRB0040001')).data), mixed);
  const missing = (await ask(mock, 'Re: INC0010001 and PRB0049999')).data;
  assert.deepEqual([outcome(missing), missing.classification.certain], [incidentOnly, false]);
  assert.match(missing.classification.doubts.join(), /more than one record number \(INC0010001, PRB0049999\)/);
  const MARK = ['--body', 'Ref:MSG0000008_aLJc130zDhCV\nOur Ref: PO12345'];
  assert.deepEqual(outcome((await ask(mock, 'Printer', MARK)).data), { New: 'no_match', 'Update incident': 'runs', 'Update problem': 'no_match' });
  // An everyday reference is no watermark, and one number written twice is one number.
  assert.deepEqual(outcome((await ask(mock, 'Printer', ['--body', 'Our Ref: PO12345'])).data), { New: 'runs', 'Update incident': 'no_match', 'Update problem': 'no_match' });
  assert.equal(outcome((await ask(mock, 'Re: INC0010001 update on INC0010001')).data)['Update incident'], 'runs');
  assert.equal(outcome((await ask(mock, 'fw: Printer', MARK)).data).New, 'no_match', 'a watermark makes it a reply unless it is a forward');
  assert.match((await ask(mock, 'Re: INC0099999')).data.notes.join(' '), /If it exists and you cannot see it, this is a reply/);
  denied.add('incident');
  assert.deepEqual(outcome((await ask(mock, 'Printer', MARK)).data), incidentOnly);
  denied.clear();
  const incidents = mock.table('incident').splice(0);
  assert.deepEqual((await ask(mock, 'Printer', MARK)).data.classification.possible_types, ['new', 'reply']);
  mock.table('incident').push(...incidents);

  // A handler on a parent table does not take the reply, and a flow with a target table takes only mail matched to a record there.
  mock.table('sysevent_in_email_action').push(action('b', 'Any task', { type: 'reply', table: 'task', order: '1' }));
  mock.tables.set('sys_hub_flow', [{ sys_id: FLOW, name: 'Task mail', active: 'true', status: 'published', master_snapshot: SNAP }]);
  mock.tables.set('sys_hub_trigger_instance_v2', [{ sys_id: LIVE_TRIGGER, flow: SNAP, trigger_type: 'email', trigger_inputs: gzip({ target_table: 'task' }) }]);
  const parent = outcome((await ask(mock, 'Re: INC0010001')).data);
  assert.deepEqual([parent['Any task'], parent['Task mail']], ['no_match', 'no_match']);
  mock.table('sys_hub_trigger_instance_v2')[0].trigger_inputs = gzip({ target_table: 'incident' });
  const targeted = async subject => outcome((await ask(mock, subject)).data)['Task mail'];
  assert.deepEqual([await targeted('Re: INC0010001'), await targeted('Printer'), await targeted('Re: INC0010001 and INC0099999'), await targeted('Re: INC0099999 and PRB0040001')], ['may_run', 'no_match', 'may_run', 'no_match']);
  assert.equal(outcome((await ask(mock, 'Printer', ['--body', 'Ref:MSG0000009_aLJc130zDhCV'])).data)['Task mail'], 'may_run', 'it could be a reply to a record nobody here can see');
  assert.match(reason((await ask(mock, 'Re: INC0010001')).data, 'Task mail'), /the sender can open incident INC0010001/);
  for (const table of ['sys_hub_flow', 'sys_hub_trigger_instance_v2']) mock.tables.set(table, []);

  // The watermark and the header go before the number, so when either lookup fails the number does not settle which record it is.
  mock.tables.set('sysevent_in_email_action', [action('a', 'New'), action('c', 'Update incident', { type: 'reply', order: '10' }), action('d', 'Update problem', { type: 'reply', order: '20', table: 'problem' }), action('b', 'Targeted', { type: 'reply', order: '1', table: '', stop_processing: 'false', filter_condition: 'target_table=problem' })]);
  assert.equal(outcome((await ask(mock, 'Re: PRB0040001')).data).Targeted, 'runs');
  const unsettled = { New: 'no_match', 'Update incident': 'may_run', 'Update problem': 'may_run', Targeted: 'may_run' }, REPLIED = ['--in-reply-to', '<sent=1@example.com>'];
  for (const [table, more] of [['sys_watermark', MARK], ['sys_watermark', REPLIED], ['sys_email', REPLIED]]) {
    denied.add(table);
    assert.deepEqual(outcome((await ask(mock, 'Re: PRB0040001', more)).data), unsettled, `${table} ${more[0]}`);
    denied.clear();
  }

  // ServiceNow ships prefixes and inbound actions, so none at all means they are hidden.
  const properties = mock.table('sys_properties').splice(0);
  assert.deepEqual((await ask(mock, 'SV: INC0010001 jams')).data.classification.possible_types, ['new', 'forward', 'reply']);
  mock.table('sys_properties').push(...properties);
  mock.tables.set('sysevent_in_email_action', []);
  const hidden = await ask(mock, 'Printer jams');
  assert.deepEqual([hidden.data.complete, /ServiceNow ships some/.test(hidden.data.warnings)], [false, true]);

  // An unknown sender at a trusted domain runs as guest, if guest is let in.
  mock.tables.set('sysevent_in_email_action', [action('a', 'New')]);
  const asGuest = () => mock.run(['email', 'test', '--from', 'x@example.com', '--subject', 'Hello']);
  assert.equal(outcome((await asGuest()).data).New, 'may_run');
  mock.table('sys_user').push({ sys_id: id(8), user_name: 'guest', locked_out: 'false' });
  assert.equal(outcome((await asGuest()).data).New, 'runs');
  denied.add('sys_hub_trigger_instance');
  const partial = await asGuest();
  assert.deepEqual([partial.data.complete, outcome(partial.data).New], [false, 'may_run']);
  denied.clear();

  // A locked out sender reaches neither the flows nor the actions.
  mock.tables.set('sys_hub_flow', [{ sys_id: FLOW, name: 'All mail', active: 'true', status: 'published', master_snapshot: SNAP }]);
  mock.tables.set('sys_hub_trigger_instance_v2', [{ sys_id: LIVE_TRIGGER, flow: SNAP, trigger_type: 'email', trigger_inputs: gzip({ email_conditions: '' }) }]);
  assert.deepEqual(outcome((await asGuest()).data), { 'All mail': 'runs', New: 'not_reached' });
  assert.equal(outcome((await mock.run(['email', 'test', '--from', 'x@elsewhere.test', '--subject', 'Hello'])).data)['All mail'], 'runs', 'a flow runs as guest for a sender nobody knows');
  mock.table('sys_user')[0].locked_out = 'true';
  const locked = await ask(mock, 'Printer jams');
  assert.deepEqual(outcome(locked.data), { 'All mail': 'no_match', New: 'no_match' });
  assert.match(reason(locked.data, 'All mail'), /ana is locked out/);
  mock.table('sys_user')[0].locked_out = 'false';
  mock.table('sys_user').at(-1).locked_out = 'true';
  for (const from of ['x@example.com', 'x@elsewhere.test']) assert.equal(outcome((await mock.run(['email', 'test', '--from', from, '--subject', 'Hello'])).data)['All mail'], 'may_run', 'guest is locked out');
  mock.table('sys_user').at(-1).locked_out = 'false';
  denied.add('sys_user');
  assert.equal(outcome((await ask(mock, 'Printer jams')).data)['All mail'], 'may_run', 'the sender could be locked out');
  denied.clear();
  for (const table of ['sys_hub_flow', 'sys_hub_trigger_instance_v2']) mock.tables.set(table, []);

  // Flows run first, so flows that cannot be read leave every action unproved.
  denied.add('sys_hub_trigger_instance_v2');
  const blind = await ask(mock, 'Printer jams');
  assert.equal(outcome(blind.data).New, 'may_run');
  assert.match(blind.data.unavailable.map(u => u.table).join(), /sys_hub_trigger_instance_v2/);
  assert.match(formatEmailTest(blind.data), /flows go first and not all of them could be read/);
  denied.clear();
  denied.add('sysevent_in_email_action');
  const none = await ask(mock, 'Printer jams');
  assert.deepEqual([none.data.complete, none.data.handlers], [false, []]);
  assert.match(formatEmailTest(none.data), /Taken by: not certain/);

  const asked = mock.requests.length;
  for (const args of [['--from', 'nobody', '--subject', 'x'], ['--from', 'a@b.test', '--to', 'nobody', '--subject', 'x'], ['--from', 'a@b.test^active=true', '--subject', 'x'], ['--from', 'a@b.test', '--subject', 'x', '--in-reply-to', 'javascript:gs.log(1)@x']]) {
    const refused = await mock.run(['email', 'test', ...args]);
    assert.notEqual(refused.exit, 0, args.join(' '));
  }
  assert.equal(mock.requests.slice(asked).filter(req => req.pathname.startsWith('/api/now/table/')).length, 0);
});
