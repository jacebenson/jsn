import test from 'node:test';
import assert from 'node:assert/strict';
import { notificationsCmd } from '../src/commands/notifications.js';

const id = n => String(n).padStart(32, '0');
const pair = (value, display = value) => ({ value, display_value: display });
const NOTIFICATION = id(1);
const RECORD = id(20);
const USER = id(30);
const MAILBOX = id(100);
const BOTH = id(101);
const NO_ADDRESS = id(102);

const notification = overrides => ({
  sys_id: pair(NOTIFICATION), name: pair('Incident assigned to team'), collection: pair('incident', 'Incident'),
  generation_type: pair('engine', 'Record inserted or updated'), active: pair('true'), weight: pair('0'),
  action_insert: pair('true'), action_update: pair('true'), event_name: pair(''), condition: pair('assignment_groupVALCHANGES'),
  advanced_condition: pair(''), content_type: pair('text/html', 'HTML only'), template: pair(''), message_html: pair('<p>${number}</p>'),
  message_text: pair(''), recipient_users: pair(''), recipient_groups: pair(''), recipient_fields: pair(''),
  event_parm_1: pair('false'), event_parm_2: pair('false'), send_self: pair('false'), exclude_delegates: pair('false'),
  sys_scope: pair('global', 'Global'), ...overrides,
});
const groups = () => [
  { sys_id: pair(MAILBOX), name: pair('Snbx Network'), email: pair('snbx-network@example.com'), include_members: pair('false') },
  { sys_id: pair(BOTH), name: pair('Snbx Network Operations'), email: pair('snbx-netops@example.com'), include_members: pair('true') },
  { sys_id: pair(NO_ADDRESS), name: pair('Snbx Desk'), email: pair(''), include_members: pair('false') },
];

// A read-only fake instance: exact sys_id/number/user_name and sys_idIN lookups, every other query returns the table.
function fakeSdk(tables, { deny = [] } = {}) {
  const calls = [];
  const read = async (table, params) => {
    const query = params.get('sysparm_query') || '';
    calls.push({ table, query, fields: params.get('sysparm_fields') });
    if (deny.includes(table)) throw Object.assign(new Error('Access forbidden (HTTP 403).'), { status: 403 });
    const exact = query.match(/^(sys_id|number|user_name)=([^^]+)$/), within = query.match(/^sys_idIN([^^]+)$/);
    const rows = (tables[table] || []).filter(row => exact ? row[exact[1]]?.value === exact[2] : within ? within[1].split(',').includes(row.sys_id.value) : true);
    const display = params.get('sysparm_display_value');
    return display === 'all' ? rows : rows.map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, display === 'true' ? value.display_value : value.value])));
  };
  return { calls, list: read, listStrict: read, async aggregateCount() { return 0; } };
}

async function run(verb, argv, sdk) {
  const commands = [];
  notificationsCmd(fn => fn).builder({ command(c) { commands.push(c); return this; } });
  let result;
  await commands.find(c => c.command.startsWith(verb)).handler(argv, { sdk, requireInstance() {}, ok(data, meta) { result = { data, meta }; } });
  return result;
}

test('show says which recipient group has Include members off, in one read of the groups', async () => {
  const sdk = fakeSdk({ sysevent_email_action: [notification({ recipient_groups: pair(`${MAILBOX},${BOTH},${NO_ADDRESS}`, 'Snbx Network, Snbx Network Operations, Snbx Desk') })], sys_user_group: groups() });
  const { data, meta } = await run('show', { identifier: NOTIFICATION }, sdk);
  assert.deepEqual(data.recipients.include_members, { status: 'available', off: [{ sys_id: MAILBOX, name: 'Snbx Network', email: 'snbx-network@example.com', via: 'recipient_groups' }],
    note: "Include members is off on Snbx Network (recipient_groups): only snbx-network@example.com is emailed, not the group's members." });
  assert.match(meta.summary, /\n {2}Include members is off on Snbx Network \(recipient_groups\): only snbx-network@example\.com is emailed, not the group's members\.$/);
  assert.deepEqual(sdk.calls.filter(call => call.table === 'sys_user_group'),
    [{ table: 'sys_user_group', query: `sys_idIN${MAILBOX},${BOTH},${NO_ADDRESS}`, fields: 'sys_id,name,email,include_members' }]);
});

test('show reads no groups when there are none, and never claims Include members it could not read', async () => {
  const none = fakeSdk({ sysevent_email_action: [notification({ recipient_fields: pair('assignment_group') })], sys_user_group: groups() });
  const plain = await run('show', { identifier: NOTIFICATION }, none);
  assert.equal(plain.data.recipients.include_members, undefined);
  assert.doesNotMatch(plain.meta.summary, /Include members/);
  assert.ok(none.calls.every(call => call.table !== 'sys_user_group'));

  const denied = fakeSdk({ sysevent_email_action: [notification({ recipient_groups: pair(MAILBOX, 'Snbx Network') })] }, { deny: ['sys_user_group'] });
  const unread = await run('show', { identifier: NOTIFICATION }, denied);
  assert.equal(unread.data.recipients.include_members.status, 'unavailable');
  assert.match(unread.data.recipients.include_members.reason, /Could not read the recipient groups: Access forbidden/);
  assert.match(unread.meta.summary, /\n {2}Include members: unavailable\. Could not read the recipient groups: Access forbidden/);

  const GONE = id(103);
  const missing = fakeSdk({ sysevent_email_action: [notification({ recipient_groups: pair(`${MAILBOX},${GONE}`) })], sys_user_group: groups() });
  const partial = (await run('show', { identifier: NOTIFICATION }, missing)).data.recipients.include_members;
  assert.deepEqual([partial.off.map(group => group.sys_id), partial.unread], [[MAILBOX], [GONE]], 'a group the read does not return is unknown, not on');
  assert.match(partial.note, new RegExp(`Recipient group\\(s\\) ${GONE} could not be read \\(deleted or hidden\\), so their Include members is unknown\\.$`));

  const labels = fakeSdk({ sysevent_email_action: [notification({ recipient_groups: pair(MAILBOX, 'Snbx Network') })], sys_user_group: groups() });
  const hidden = await run('show', { identifier: NOTIFICATION, displayValues: 'display' }, labels);
  assert.deepEqual(hidden.data.recipients.include_members, { status: 'unavailable', reason: 'Display values hide the group sys_ids; run show without --display-values display.' });

  const approvals = fakeSdk({ sysevent_email_action: [notification({ collection: pair('sysapproval_group', 'Group approval'), recipient_groups: pair(MAILBOX, 'Snbx Network') })], sys_user_group: groups() });
  assert.equal((await run('show', { identifier: NOTIFICATION }, approvals)).data.recipients.include_members, undefined, 'approvals reach every member');
  assert.ok([labels, approvals].every(sdk => sdk.calls.every(call => call.table !== 'sys_user_group')));
});

test('why says when the record\'s assignment group has Include members off, reading groups once and writing nothing', async () => {
  const sdk = fakeSdk({
    sysevent_email_action: [notification({ recipient_groups: pair(BOTH, 'Snbx Network Operations'), recipient_fields: pair('assignment_group,watch_list') })],
    incident: [{ sys_id: pair(RECORD), number: pair('INC0010007'), name: pair(''), short_description: pair('Switch down'),
      assignment_group: pair(MAILBOX, 'Snbx Network'), watch_list: pair(`${USER},someone@example.com`, 'Abel Tuter, someone@example.com') }],
    sys_user: [{ sys_id: pair(USER), user_name: pair('abel.tuter'), name: pair('Abel Tuter'), email: pair('abel.tuter@example.com'), active: pair('true'), notification: pair('2', 'Enable') }],
    sys_user_group: groups(),
  });
  const { data } = await run('why', { table: 'incident', identifier: 'INC0010007', user: 'abel.tuter' }, sdk);
  const [only] = data.notifications;
  assert.deepEqual(only.recipients.include_members, { status: 'available', off: [{ sys_id: MAILBOX, name: 'Snbx Network', email: 'snbx-network@example.com', via: 'assignment_group' }],
    note: "Include members is off on Snbx Network (assignment_group): only snbx-network@example.com is emailed, not the group's members." });
  assert.match(data._formatted, /\n {4}Include members is off on Snbx Network \(assignment_group\): only snbx-network@example\.com is emailed, not the group's members\.\n/);
  assert.deepEqual(sdk.calls.filter(call => call.table === 'sys_user_group'),
    [{ table: 'sys_user_group', query: `sys_idIN${BOTH},${MAILBOX},${USER}`, fields: 'sys_id,name,email,include_members' }]);

  const denied = fakeSdk({
    sysevent_email_action: [notification({ recipient_groups: pair(MAILBOX, 'Snbx Network') })],
    incident: [{ sys_id: pair(RECORD), number: pair('INC0010007'), name: pair(''), short_description: pair('Switch down') }],
    sys_user: [{ sys_id: pair(USER), user_name: pair('abel.tuter'), name: pair('Abel Tuter'), email: pair(''), active: pair('true'), notification: pair('2') }],
  }, { deny: ['sys_user_group'] });
  const unread = await run('why', { table: 'incident', identifier: 'INC0010007', user: 'abel.tuter' }, denied);
  assert.equal(unread.data.notifications[0].recipients.include_members.status, 'unavailable');
  assert.ok(unread.data.gaps.some(gap => /^Include members is unknown: Could not read the recipient groups: Access forbidden/.test(gap)));
  assert.doesNotMatch(unread.data._formatted, /Include members is off/);
});
