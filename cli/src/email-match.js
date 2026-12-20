// `jsn email test`: which inbound email flow or inbound action would take a message, and why the rest would not.
//
// The order is ServiceNow's documented one: the message is classed as forward, reply or new; active
// flows with an inbound email trigger see it first; then inbound actions run from the lowest order up
// until one stops processing. Reads are GET only.
//
// Every check has three answers. A condition script, a field a sample message does not carry or a table
// this user cannot read is "cannot tell", and what depends on it is reported as may_run. It is never
// turned into a yes or a no.
//
// Where the documentation is silent or differs, this follows what an instance did with real messages:
// prefixes and filters ignore case, a forward needs no "From:" line, anything may follow a record number,
// and the In-Reply-To header goes before the number in the subject.

import { attempt, displayValue, isTrue, rawValue, readSourceRecord, tableParams } from './email-analysis.js';
import { errUsage } from './errors.js';
import { decodeGzipJson } from './sdk.js';

const ACTION_LIMIT = 200, TRIGGER_LIMIT = 2000, CHUNK = 100;
// Used only where the instance has no row for the property: ServiceNow's documented defaults.
const DEFAULTS = { 'glide.email.reply_subject_prefix': 're:,aw:,r:,Accepted:,Tentative:,Declined:', 'glide.email.forward_subject_prefix': 'fw:,fwd:', 'glide.user.trusted_domain': 'servicenow.com', 'glide.pop3.process_locked_out': 'false', 'glide.pop3readerjob.create_caller': 'false' };
const PROPERTIES = [...Object.keys(DEFAULTS), 'glide.email.read.active', 'glide.inbound.email.classify.by.thread_index'];
const CLAUSE = /^([a-z0-9_.]+?)(ISNOTEMPTY|ISEMPTY|STARTSWITH|ENDSWITH|NOT LIKE|NOT IN|LIKE|IN|!=|=)([\s\S]*)$/;
const WATERMARK = /Ref:\s*([A-Za-z][A-Za-z0-9]*\d(?:[A-Za-z0-9]*_\s?[A-Za-z0-9]+)?)/g;
// No ^ , or : so neither can carry query syntax or a javascript: value.
const ADDRESS = /^[\w.!#$%&'*+/?`{|}~-]+@[\w.-]+$/, MESSAGE_ID = /^<?([^\s<>^,:()]+@[^\s<>^,:()]+)>?$/;
const NUMBER = /^([A-Za-z][A-Za-z_-]*)(\d+)/;

const text = value => String(rawValue(value) ?? '');
const list = value => String(value || '').split(',').map(item => item.trim()).filter(Boolean);
const names = items => items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} or ${items.at(-1)}`;
const pass = { ok: true }, fail = reason => ({ ok: false, reason }), unsure = reason => ({ ok: null, reason });
const chunks = (items, size = CHUNK) => Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));

/** One address from `Name <a@b>` or `a@b`; anything else is refused before a request is made. */
function address(value, flag = '--from') {
  const given = String(value ?? '').trim(), found = (/<([^<>]*)>\s*$/.exec(given)?.[1] ?? given).trim();
  if (!ADDRESS.test(found)) throw errUsage(`${flag} must be one email address, such as ana@example.com. Got: ${given || '(empty)'}`);
  return found;
}

function clause(token, fields) {
  const found = CLAUSE.exec(token);
  if (!found) return unsure(`"${token}" uses an operator jsn does not evaluate`);
  const [, field, operator] = found, wanted = found[3].replaceAll('^^', '^');
  if (/javascript:/i.test(wanted)) return unsure(`"${token}" runs a script, which jsn does not run`);
  const value = fields[field];
  // ServiceNow stores the body as HTML, so only whether it holds some plain text can be judged from a sample.
  if (value === undefined || (field === 'body' && (!/LIKE|EMPTY/.test(operator) || /[<>&"']/.test(wanted)))) return unsure(`"${token}" depends on ${field}, which this sample does not settle`);
  if (operator === 'ISEMPTY') return value ? fail(`"${token}" is not met`) : pass;
  if (operator === 'ISNOTEMPTY') return value ? pass : fail(`"${token}" is not met`);
  const negative = /^(NOT|!)/.test(operator);
  if (negative && !value) return unsure(`"${token}" is compared with an empty ${field}`);
  const test = (have, want) => {
    if (operator.endsWith('LIKE')) return have.includes(want);
    if (operator === 'STARTSWITH') return have.startsWith(want);
    if (operator === 'ENDSWITH') return have.endsWith(want);
    return (operator.endsWith('IN') ? want.split(',') : [want]).includes(have);
  };
  return test(value.toLowerCase(), wanted.toLowerCase()) !== negative ? pass : fail(`"${token}" is not met`);
}

const every = results => results.find(r => r.ok === false) || results.find(r => r.ok === null) || pass;
const some = results => results.find(r => r.ok) || results.find(r => r.ok === null) || fail(results.map(r => r.reason).join(', and '));

/** An encoded query against a message: ^OR binds to the term before it, ^NQ starts another set. */
function condition(query, fields) {
  const sets = String(query || '').split('^NQ').map(set => {
    const groups = [];
    for (const token of set.split(/(?<!\^)\^(?!\^)/)) {
      if (!token || token === 'EQ' || /^ORDERBY/.test(token)) continue;
      const or = token.startsWith('OR') && groups.length;
      if (or) groups.at(-1).push(clause(token.slice(2), fields));
      else groups.push([clause(token, fields)]);
    }
    return every(groups.map(some));
  });
  return some(sets);
}

/** The prefix the subject starts with, whatever its case. */
const prefixed = (subject, prefixes) => prefixes.find(prefix => subject.trimStart().toLowerCase().startsWith(prefix.toLowerCase()));

async function readProperties(ctx) {
  const rows = await ctx.read('email properties', 'sys_properties', ['name', 'value'], `nameIN${PROPERTIES.join(',')}`, PROPERTIES.length);
  const stored = Object.fromEntries((rows || []).map(row => [text(row.name), text(row.value)]));
  // ServiceNow ships these, so none at all means this user cannot see them.
  return { known: Boolean(rows?.length), get: name => stored[name] || DEFAULTS[name] || '' };
}

async function recordByNumber(ctx, subject, doubts) {
  const tokens = subject.split(/\s+/), numbers = tokens.map(token => NUMBER.exec(token)).filter(Boolean);
  const glued = tokens.find(token => !NUMBER.test(token) && /[A-Za-z]{2,}\d{4,}/.test(token));
  let hint = glued && `${glued} is not read as a record number, because ServiceNow needs a space before it`;
  if (!numbers.length) return { why: hint || 'the subject has no record number' };
  const prefixes = [...new Set(numbers.flatMap(found => [found[1], found[1].toUpperCase()]))];
  const rows = await ctx.read('record number prefixes', 'sys_number', ['prefix', 'category'], `prefixIN${prefixes.join(',')}`, 100);
  if (!rows) { doubts.push('record number prefixes could not be read'); return { why: 'the record number could not be looked up' }; }
  const tables = prefix => [...new Set(rows.filter(row => text(row.prefix) === prefix).map(row => text(row.category)).filter(name => /^[a-z][a-z0-9_]*$/.test(name)))];
  const other = numbers.find(([, prefix]) => !tables(prefix).length && rows.some(row => text(row.prefix).toLowerCase() === prefix.toLowerCase()));
  if (other) hint ||= `${other[0]} is not read as a record number, because the prefix is ${other[1].toUpperCase()}, in that case`;
  const known = [...new Map(numbers.map(found => [found[0], found])).values()].filter(([, prefix]) => tables(prefix).length), records = [];
  for (const [number, prefix] of known) {
    for (const table of tables(prefix)) {
      const found = await ctx.read('quoted record', table, ['sys_id', 'number', 'short_description'], `number=${number}`, 2);
      if (!found) { ctx.lost = true; doubts.push(`${number} could not be looked up in ${table}`); continue; }
      if (found.length !== 1) continue;
      records.push({ table, sys_id: text(found[0].sys_id), label: number });
    }
  }
  if (records.length && known.length > 1) doubts.push(`the subject has more than one record number (${known.map(found => found[0]).join(', ')}), and ServiceNow does not say which it uses`);
  return records.length ? { records, several: known.length > 1 } : { why: `no record has the number ${names(numbers.map(found => found[0]))}${hint ? `, and ${hint}` : ''}` };
}

async function watermarkRecord(ctx, query, doubts) {
  const rows = await ctx.read('watermark', 'sys_watermark', ['number', 'source_table', 'source_id'], query, 1);
  if (!rows) { ctx.lost = true; doubts.push('watermarks could not be read'); return null; }
  // Business mail is full of "Our Ref: PO12345", so only a mark with the random part raises a doubt when it leads nowhere.
  const unseen = () => { if (!/^number=[^_]*$/.test(query)) { ctx.lost = true; doubts.push('the watermark or its record was not found, or you cannot see it'); } return null; };
  if (!rows.length) return unseen();
  const source = await readSourceRecord(ctx.sdk, { source_table: text(rows[0].source_table), source_id: text(rows[0].source_id) });
  if (!source || source.found === false) return unseen();
  if (source.found === null) doubts.push(`the record behind the watermark could not be read: ${source.error}`);
  return { table: source.table, sys_id: source.sys_id, label: source.label, ...(source.found === null ? { unread: true } : {}) };
}

/** Forward, reply or new, in ServiceNow's documented order, with every type it could still be. */
async function classify(ctx, message, properties) {
  const possible = new Set(), doubts = [], subject = message.subject, body = message.body ?? '';
  const settle = (type, reason, more = {}) => {
    possible.add(type);
    return { type, certain: possible.size === 1 && !doubts.length, possible_types: [type, ...[...possible].filter(other => other !== type)], reason, matched_by: null, record: null, ...more, doubts };
  };
  if (!properties.known) {
    doubts.push('the subject prefixes set on this instance could not be read, so ServiceNow\'s defaults were used');
    if (/^\s*[^\s:]{1,12}\s*:/.test(subject)) for (const type of ['forward', 'reply', 'new']) possible.add(type);
  }

  if (prefixed(subject, list(properties.get('glide.email.forward_subject_prefix')))) return settle('forward', 'the subject starts with a forward prefix');

  // The last watermark counts when a message has several. "Our Ref: PO12345" is one only in the old form, without the random part.
  const found = [...`${subject}\n${body}`.matchAll(WATERMARK)].map(match => match[1].replace(/\s/g, '')), random = found.filter(mark => mark.includes('_'));
  const marks = random.length ? random : found;
  const replyTo = ({ unread, ...record }, reason, matched_by, { mayBeNew = unread, records = [record], unsettled = false } = {}) => {
    if (mayBeNew) { possible.add('reply'); possible.add('new'); }
    return settle('reply', reason, { matched_by, record, records, unsettled });
  };
  let why = '';
  if (marks.length) {
    const record = await watermarkRecord(ctx, `number=${marks.at(-1)}`, doubts);
    if (record) return replyTo(record, `the watermark ${marks.at(-1)} belongs to it`, 'watermark');
    if (random.length) why = `the watermark ${marks.at(-1)} does not lead to a record here; `;
  }
  const reply = prefixed(subject, list(properties.get('glide.email.reply_subject_prefix')));
  // A lookup that fails could have named another record, and the watermark goes before the header, the header before the number.
  const markLost = ctx.lost, quoted = reply ? await recordByNumber(ctx, subject.trimStart().slice(reply.length), doubts) : {};
  if (message.in_reply_to) {
    const mails = await ctx.read('message replied to', 'sys_email', ['sys_id'], `message_id=<${message.in_reply_to}>^NQmessage_id=${message.in_reply_to}`, 2);
    if (!mails) { ctx.lost = true; doubts.push('the message replied to could not be looked up'); }
    for (const mail of mails || []) {
      const record = await watermarkRecord(ctx, `email=${text(mail.sys_id)}`, doubts);
      if (!record) continue;
      // The documentation looks at the number first; an instance given both took the header.
      const others = (quoted.records || []).filter(other => other.sys_id !== record.sys_id);
      if (others.length) doubts.push(`the subject names ${others[0].label} and the message replied to is about ${record.label || record.sys_id}, and ServiceNow's documentation puts the subject first`);
      return replyTo(record, 'it replies to a message this instance sent about that record', 'in_reply_to', { records: [record, ...others], unsettled: markLost });
    }
  }
  if (quoted.records) return replyTo(quoted.records[0], `the subject has a reply prefix and the number ${quoted.records[0].label}`, 'record_number', { mayBeNew: quoted.several, records: quoted.records, unsettled: ctx.lost });
  const unread = ctx.unavailable.some(entry => ['sys_watermark', 'sys_number', 'sys_email'].includes(entry.table)) || doubts.some(doubt => /could not be looked up|cannot see it/.test(doubt));
  const result = settle('new', `${why}${reply ? `the subject has a reply prefix, but ${quoted.why}` : 'the subject has no reply prefix'}`);
  return unread ? { ...result, certain: false, possible_types: [...new Set([...result.possible_types, 'reply'])] } : result;
}

async function readSender(ctx, from, properties) {
  const rows = await ctx.read('sender', 'sys_user', ['sys_id', 'user_name', 'name', 'active', 'locked_out'], `email=${from}`, 20);
  if (!rows) { const gate = unsure('the sender\'s user record could not be read'); return { address: from, users: null, gate, flowGate: gate }; }
  const users = rows.filter(row => isTrue(row.active) !== false).map(row => ({ sys_id: text(row.sys_id), user_name: text(row.user_name), name: text(row.name), locked_out: isTrue(row.locked_out) }));
  const sender = { address: from, users, gate: pass, flowGate: pass };
  const domain = from.split('@')[1].toLowerCase(), domains = list(properties.get('glide.user.trusted_domain')).map(item => item.toLowerCase()), trusted = domains.includes('*') || domains.includes(domain);
  if (!users.length && !(trusted && properties.get('glide.pop3readerjob.create_caller') === 'true')) {
    const guest = await ctx.read('guest user', 'sys_user', ['locked_out'], 'user_name=guest', 1);
    if (isTrue(guest?.[0]?.locked_out) !== false) sender.gate = sender.flowGate = unsure(`no active user has the address ${from}, so ServiceNow runs it as guest, who is locked out or cannot be read`);
  }
  if (!users.length && !trusted) sender.gate = unsure(`no active user has the address ${from} and ${domain} is not a trusted domain, so ServiceNow may run it as guest or ignore the message as untrusted`);
  else if (users.length && users.every(user => user.locked_out) && properties.get('glide.pop3.process_locked_out') !== 'true') sender.gate = sender.flowGate = properties.known ? fail(`the sender ${users[0].user_name} is locked out`) : unsure(`the sender ${users[0].user_name} is locked out`);
  return sender;
}

async function readFlows(ctx) {
  const triggers = [];
  let complete = true;
  for (const table of ['sys_hub_trigger_instance_v2', 'sys_hub_trigger_instance']) {
    // Flows last saved on an old release keep their trigger in the second table; a release without it is not a gap.
    const rows = await ctx.read('inbound email triggers', table, ['sys_id', 'flow'], 'trigger_type=email', TRIGGER_LIMIT, { optional: table === 'sys_hub_trigger_instance' });
    if (!rows && table === 'sys_hub_trigger_instance_v2') return null;
    if (ctx.unavailable.some(entry => entry.table === table)) complete = false;
    for (const row of rows || []) if (!triggers.some(known => known.sys_id === text(row.sys_id))) triggers.push({ table, sys_id: text(row.sys_id), flow: text(row.flow) });
  }
  const byFlow = new Map(triggers.toReversed().map(trigger => [trigger.flow, trigger])), flows = [];
  for (const ids of chunks([...byFlow.keys()].filter(Boolean), CHUNK / 2)) {
    const rows = await ctx.read('flows', 'sys_hub_flow', ['sys_id', 'name', 'active', 'status', 'master_snapshot'], `sys_idIN${ids.join(',')}^NQmaster_snapshotIN${ids.join(',')}`, CHUNK);
    if (!rows) return null;
    // The published copy is what runs, so its trigger counts and not the draft's.
    for (const row of rows) if (!flows.some(flow => text(flow.row.sys_id) === text(row.sys_id))) flows.push({ row, published: byFlow.get(text(row.master_snapshot)), draft: byFlow.get(text(row.sys_id)) });
  }
  const wanted = flows.map(flow => flow.published || flow.draft).filter(trigger => trigger.table === 'sys_hub_trigger_instance_v2'), inputs = new Map();
  for (const ids of chunks(wanted.map(trigger => trigger.sys_id))) {
    const rows = await ctx.read('inbound email trigger conditions', 'sys_hub_trigger_instance_v2', ['sys_id', 'trigger_inputs'], `sys_idIN${ids.join(',')}`, CHUNK);
    for (const row of rows || []) {
      const decoded = decodeGzipJson(text(row.trigger_inputs));
      if (Array.isArray(decoded)) inputs.set(text(row.sys_id), Object.fromEntries(decoded.filter(input => input?.name).map(input => [input.name, String(input.value ?? '')])));
    }
  }
  const found = flows.map(({ row, published, draft }) => {
    const values = inputs.get((published || draft).sys_id);
    return {
      kind: 'flow', sys_id: text(row.sys_id), name: displayValue(row.name), active: isTrue(row.active), order: values?.order ? Number(values.order) : null,
      table: values?.target_table || null, condition: values?.email_conditions ?? null, stops: values ? !/^(false|0)$/i.test(values.stop_condition_evaluation ?? '') : null,
      unread: !values ? 'its trigger could not be decoded, so its conditions are unknown' : published ? null : 'only its draft trigger could be read, and the published one is what runs',
    };
  }).sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.name.localeCompare(b.name));
  return { found, complete };
}

async function readActions(ctx) {
  const rows = await ctx.read('inbound actions', 'sysevent_in_email_action', ['sys_id', 'name', 'active', 'type', 'table', 'order', 'stop_processing', 'filter_condition', 'condition_script', 'from', 'required_roles', 'script'], 'event_name=email.read^ORDERBYorder', ACTION_LIMIT);
  return rows?.map(row => ({
    kind: 'inbound_action', sys_id: text(row.sys_id), name: displayValue(row.name), active: isTrue(row.active), order: text(row.order) === '' ? null : Number(text(row.order)),
    type: text(row.type).toLowerCase(), table: text(row.table) || null, condition: text(row.filter_condition), scripted: Boolean(text(row.condition_script).trim()),
    from: text(row.from) ? { sys_id: text(row.from), name: displayValue(row.from) } : null, roles: list(text(row.required_roles)),
    // event.state="stop_processing" in the script does what the checkbox does, when the script gets that far.
    stops: isTrue(row.stop_processing) ? true : /stop_processing/.test(text(row.script)) ? null : false,
  })).sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.name.localeCompare(b.name));
}

/** ServiceNow wants the record's own table: an action or a flow on a parent of it is skipped. */
function tableCheck(table, records, unsettled) {
  if (!table) return pass;
  if (unsettled) return unsure(`it works on ${table}, and which record this reply belongs to is not settled`);
  if (records.every(record => record.table === table)) return pass;
  if (records.some(record => record.table === table)) return unsure(`it works on ${table}, and only one of the records in the subject is there`);
  return fail(`it works on ${table}; the reply belongs to ${records[0].table} ${records[0].label || records[0].sys_id}`);
}

async function rolesHeld(ctx, actions, sender) {
  const roles = [...new Set(actions.flatMap(action => action.roles))];
  if (!roles.length || sender.users?.length !== 1) return new Set();
  const rows = await ctx.read('sender roles', 'sys_user_has_role', ['role.name'], `user=${sender.users[0].sys_id}^role.nameIN${[...roles, 'admin'].join(',')}`, 500);
  return rows && new Set(rows.map(row => text(row['role.name'])));
}

function roleCheck(action, sender, held) {
  if (!action.roles.length) return pass;
  const needed = `it needs the sender to have ${action.roles.join(', ')}`;
  if (held === null || sender.users === null || sender.users.length > 1) return unsure(needed);
  if (action.roles.every(role => held.has(role))) return pass;
  return held.has('admin') ? unsure(`${needed}, and the sender has admin instead`) : fail(needed);
}

function senderCheck(action, sender) {
  if (!action.from) return pass;
  if (!action.from.name) return unsure('it is limited to a user who was not found, and ServiceNow drops the limit when that user is deleted');
  const only = `it takes mail only from ${action.from.name}`;
  if (sender.users === null) return unsure(only);
  if (!sender.users.some(user => user.sys_id === action.from.sys_id)) return fail(only);
  return sender.users.length === 1 ? pass : unsure(`${only}, and ${sender.users.length} active users share this address`);
}

const label = handler => `"${handler.name}"`;

/** Walk one kind of handler in order, turning each fit into what happens given who stops first. */
function settleOrder(handlers, state) {
  for (const handler of handlers) {
    if (handler.fit === false) { handler.result = 'no_match'; continue; }
    if (state.stopped) {
      handler.result = 'not_reached';
      handler.reasons = [`${state.stopped.kind === 'flow' && handler.kind !== 'flow' ? 'flow ' : ''}${label(state.stopped)} stops processing first`];
      continue;
    }
    // With a shared order ServiceNow may evaluate every action, even past one that stops processing.
    const tied = handlers.filter(other => other !== handler && other.fit !== false && (other.order === handler.order || other.order === null || handler.order === null));
    const rivals = tied.filter(other => other.stops !== false), doubtful = state.doubtful.filter(other => !tied.includes(other));
    if (doubtful.length) handler.reasons.push(`only if ${names(doubtful.map(label))} does not stop it first`);
    if (state.unread) handler.reasons.push(state.unread);
    if (rivals.length) handler.reasons.push(`it has the same order as ${names(rivals.map(label))}, or one has none, so which goes first is not certain`);
    handler.result = handler.fit && !doubtful.length && !state.unread && !rivals.length ? 'runs' : 'may_run';
    if (handler.fit && handler.stops && !tied.length) state.stopped = handler;
    else if (handler.stops !== false) state.doubtful.push(handler);
  }
}

/** The whole answer for one message. `stored` carries further sys_email fields when the message is a real row. */
export async function buildEmailTest(sdk, input) {
  const message = { from: address(input.from), to: input.to === undefined ? null : String(input.to).split(',').map(part => address(part, '--to')).join(','), subject: String(input.subject ?? ''), body: input.body === undefined ? null : String(input.body), in_reply_to: null };
  if (input.inReplyTo !== undefined) {
    message.in_reply_to = MESSAGE_ID.exec(String(input.inReplyTo).trim())?.[1];
    if (!message.in_reply_to) throw errUsage('--in-reply-to must be one Message-ID, such as "<abc123@mail.example.com>".');
  }
  const unavailable = [], truncated = [];
  const ctx = {
    sdk, unavailable, lost: false,
    async read(source, table, fields, query, limit, { optional = false } = {}) {
      const result = await attempt(source, table, () => sdk.listStrict(table, tableParams(fields, { query, limit: limit + 1 })));
      if (!result.ok) { if (!(optional && [400, 404].includes(result.unavailable.status))) unavailable.push(result.unavailable); return null; }
      if (result.value.length > limit) truncated.push({ table, message: `Only the first ${limit} ${source} were read, so something later may be missing.` });
      return result.value.slice(0, limit);
    },
  };

  const properties = await readProperties(ctx);
  const classification = await classify(ctx, message, properties);
  const [sender, flowRead, actions] = await Promise.all([readSender(ctx, message.from, properties), readFlows(ctx), readActions(ctx)]);
  const flows = flowRead?.found, held = await rolesHeld(ctx, actions || [], sender), { records = [], unsettled = false, ...classed } = classification, record = classed.record;

  const fields = { type: 'received', user: message.from, subject: message.subject };
  if (message.to !== null) fields.recipients = fields.direct = message.to;
  if (message.body !== null) fields.body = fields.body_text = message.body;
  Object.assign(fields, input.stored);
  if (classification.possible_types.length === 1) Object.assign(fields, { receive_type: classification.type, ...(unsettled || records.length > 1 ? {} : { target_table: record?.table ?? '' }) });

  const types = classification.possible_types;
  for (const handler of [...(flows || []), ...(actions || [])]) {
    const flow = handler.kind === 'flow', checks = [handler.active === false ? fail('it is inactive') : handler.active === null ? unsure('whether it is active could not be read') : pass];
    if (flow) {
      // A locked out sender stops a flow too. One nobody knows does not: the flow runs as guest.
      checks.push(sender.flowGate);
      if (handler.unread) checks.push(unsure(handler.unread));
      if (handler.table && record) {
        const match = tableCheck(handler.table, records, unsettled);
        // ServiceNow also skips the flow when the sender has no access to the record, which is for its access rules to say.
        checks.push(match.ok ? unsure(`it runs only if the sender can open ${record.table} ${record.label || record.sys_id}, which jsn does not check`) : match);
      }
      // Without a record there, ServiceNow skips a flow that names a target table.
      if (handler.table && (!record || types.length > 1)) checks.push((types.length > 1 ? unsure : fail)(`its target table is ${handler.table}, and this message ${types.length > 1 ? 'may not be' : 'is not'} matched to a record`));
    } else {
      const takes = `it takes ${handler.type || 'an unset type of'} mail; this is ${types.join(' or ')}`;
      checks.push(types.includes(handler.type) ? (types.length === 1 ? pass : unsure(takes)) : handler.type ? fail(takes) : unsure(takes));
      if (handler.type === 'reply' && record) checks.push(tableCheck(handler.table, records, unsettled));
      checks.push(sender.gate, senderCheck(handler, sender), roleCheck(handler, sender, held));
      if (handler.scripted) checks.push(unsure('it has a condition script, which jsn does not run'));
    }
    if (handler.condition) checks.push(condition(handler.condition, fields));
    const failed = checks.filter(check => check.ok === false), unknown = checks.filter(check => check.ok === null);
    handler.fit = failed.length ? false : unknown.length ? null : true;
    handler.reasons = (failed.length ? failed : unknown).map(check => check.reason);
  }

  const state = { stopped: null, doubtful: [], unread: null };
  settleOrder(flows || [], state);
  // Flows go first, so one that was not seen could still take the message.
  const flowsRead = flowRead?.complete && !truncated.some(entry => entry.table.startsWith('sys_hub_'));
  if (!flowsRead) state.unread = 'inbound email flows go first and not all of them could be read';
  settleOrder(actions || [], state);

  const handlers = [...(flows || []), ...(actions || [])].map(({ kind, sys_id, name, order, type, table, condition: filter, stops, result, reasons }) => ({ kind, sys_id, name, order, ...(type === undefined ? {} : { type }), table, condition: filter || null, stops_processing: stops, result, reasons }));
  const pick = result => handlers.filter(handler => handler.result === result).map(({ kind, name, sys_id }) => ({ kind, name, sys_id }));
  const warnings = truncated.map(entry => entry.message);
  if (actions && !actions.length) warnings.push('No inbound actions were returned. ServiceNow ships some, so this user may not be able to read them.');
  const notes = ['Not checked: system address filters, email filters, ignored headers and subjects. Any of them can drop a real message before this point.'];
  if (message.to === null) notes.push('No --to was given, so conditions on the recipient could not be tested.');
  if (message.body === null) notes.push('No --body was given, so conditions on the body could not be tested and it was searched for no watermark.');
  if (flowRead?.complete && !flows.length) notes.push('No flow with an inbound email trigger was found. A user who cannot read flows sees none either.');
  if (classed.type === 'new' && classed.certain && (message.in_reply_to || /no record has the number/.test(classed.reason))) notes.push('The record number or the message replied to was not found. If it exists and you cannot see it, this is a reply.');
  if (properties.get('glide.email.read.active') === 'false') notes.push('glide.email.read.active is false: this instance is not reading its mailbox.');
  if (properties.get('glide.inbound.email.classify.by.thread_index') === 'true' && classification.type === 'new') notes.push('glide.inbound.email.classify.by.thread_index is true: a real Outlook reply could still be matched by its thread-index.');
  return {
    message, classification: classed, sender: { address: sender.address, users: sender.users, note: sender.gate.reason ?? null }, handlers,
    taken_by: pick('runs'), may_be_taken_by: pick('may_run'), complete: Boolean(flowsRead && actions?.length && !truncated.length), unavailable, warnings, notes, read_only: true,
  };
}
