// Human-readable styled views for `jsn email queue`, `jsn email why`, `jsn email test` and `jsn email reprocess`.
//
// These renderers only read the data envelopes built by email-analysis.js.
// JSON output keeps the same data without these strings (`_formatted` is
// attached non-enumerably by the command), so scripting is unaffected.

function section(title) {
  return ['', title];
}

function table(rows, { indent = 2, labelWidth = 26 } = {}) {
  return rows.map(([label, value]) => `${' '.repeat(indent)}${String(label).padEnd(labelWidth)}${value}`);
}

function unavailableLines(data) {
  if (!Array.isArray(data.unavailable) || data.unavailable.length === 0) return [];
  return section('Unavailable evidence (not counted as zero)')
    .concat(data.unavailable.map(entry => `  ${entry.table}${entry.source ? ` (${entry.source})` : ''}: ${entry.error}`));
}

function noteLines(data) {
  if (!Array.isArray(data.notes) || data.notes.length === 0) return [];
  return section('Notes').concat(data.notes.map(note => `  • ${note}`));
}

function warningLines(data) {
  if (!Array.isArray(data.warnings) || data.warnings.length === 0) return [];
  return section('Warnings').concat(data.warnings.map(warning => `  ⚠ ${warning}`));
}

function windowLabel(window) {
  if (!window) return 'unknown';
  const base = window.kind === 'relative' ? `last ${window.since}` : `since ${window.since}`;
  return `${base} (${window.query}; ${window.resolution})`;
}

export function formatEmailQueue(data, { instance } = {}) {
  const lines = [];
  lines.push(`Email queue${instance ? ` — ${instance}` : ''}`);
  lines.push(`Window: ${windowLabel(data.window)}`);
  lines.push('');

  if (data.total === null || data.total === undefined) {
    lines.push('Total: unavailable');
  } else {
    lines.push(`Total in window: ${data.total}`);
  }

  if (Array.isArray(data.by_type)) {
    lines.push(...section('By type (provider aggregate)'));
    if (data.by_type.length === 0) lines.push('  (no messages in window)');
    lines.push(...table(data.by_type.map(entry => [entry.value || '(blank)', entry.count])));
    if (Array.isArray(data.zero_types_in_window) && data.zero_types_in_window.length > 0) {
      lines.push(`  zero in window: ${data.zero_types_in_window.join(', ')}`);
    }
  }

  if (Array.isArray(data.by_state)) {
    lines.push(...section('By state (provider aggregate)'));
    if (data.by_state.length === 0) lines.push('  (no messages in window)');
    lines.push(...table(data.by_state.map(entry => [entry.value || '(blank)', entry.count])));
  }

  if (Array.isArray(data.by_mailbox)) {
    lines.push(...section('By mailbox (provider aggregate)'));
    if (data.by_mailbox.length === 0) lines.push('  (no messages in window)');
    lines.push(...table(data.by_mailbox.map(entry => [
      `${entry.mailbox || '(blank)'}${entry.name && entry.name !== entry.mailbox ? ` (${entry.name})` : ''}`,
      entry.count,
    ])));
  }

  const oldest = data.oldest_send_ready;
  lines.push(...section('Oldest send-ready'));
  if (!oldest) {
    lines.push('  none returned');
  } else {
    lines.push(...table([
      ['sys_created_on', `${oldest.sys_created_on} UTC`],
      ['age', oldest.age ?? 'unknown'],
      ['sys_id', oldest.sys_id ?? '—'],
      ['recipient', oldest.recipient ?? '—'],
      ['subject', oldest.subject ?? '—'],
    ]));
  }

  if (data.switches) {
    lines.push(...section('Email switches'));
    lines.push(...table(Object.entries(data.switches)
      .filter(([key]) => key !== 'source')
      .map(([key, value]) => [key, value === null ? 'unknown' : String(value)])));
  }

  if (data.email_accounts) {
    const accounts = data.email_accounts;
    lines.push(...section('Mail accounts (sys_email_account)'));
    lines.push(...table([
      ['total / active', `${accounts.total ?? 'unknown'} / ${accounts.active ?? 'unknown'}`],
      ...accounts.rows.map(row => [row.name || row.sys_id, `${row.type ?? '—'}${row.server ? ` @ ${row.server}` : ''}${row.from ? ` from ${row.from}` : ''}`]),
    ]));
    if (accounts.rows_complete === false) {
      lines.push('  active rows returned do not match the active count; the row list is partial');
    }
  }

  lines.push(...warningLines(data));
  lines.push(...unavailableLines(data));
  lines.push(...noteLines(data));
  return lines.join('\n');
}

export function formatEmailWhy(data, { instance } = {}) {
  const email = data.email || {};
  const lines = [];
  lines.push(`Email ${email.sys_id}${instance ? ` — ${instance}` : ''}`);
  lines.push(`${email.type || 'unknown type'} / ${email.state || 'unknown state'}${email.status ? ` / ${email.status}` : ''} (${email.direction})`);
  lines.push('');
  lines.push(...table([
    ['matched on', data.identifier?.matched_on ?? '—'],
    ['subject', email.subject ?? '—'],
    ['from', email.direct ?? '—'],
    ['recipients', email.recipients ?? '—'],
    ['mailbox', email.mailbox ?? '—'],
    ['error_string', email.error_string ?? '—'],
    ['message_id', email.message_id ?? '—'],
    ['receive/notification', `${email.receive_type ?? '—'} / ${email.notification_type ?? '—'}`],
    ['created', email.sys_created_on ? `${email.sys_created_on} (${email.age ?? 'age unknown'} ago)` : '—'],
  ]));

  if (Array.isArray(data.watermarks)) {
    lines.push(...section('Watermark (sys_watermark)'));
    if (data.watermarks.length === 0) {
      lines.push('  no watermark references this email');
    }
    for (const watermark of data.watermarks) {
      const source = watermark.source;
      const sourceText = source
        ? `${source.table} ${source.sys_id}${source.label ? ` — ${source.label}` : ''}${source.error ? ` (unavailable: ${source.error})` : ''}`
        : '—';
      lines.push(`  number        ${watermark.number ?? '—'}`);
      lines.push(`  source        ${sourceText}`);
    }
    if (data.watermarks_truncated) {
      lines.push(`  showing ${data.watermarks.length} of ${data.watermarks_total}; narrow the question to the message you need`);
    }
  }

  if (data.inbound_actions) {
    lines.push(...section(`Inbound action candidates (expected type: ${data.inbound_actions.expected_type})`));
    const candidates = data.inbound_actions.candidates || [];
    if (candidates.length === 0) lines.push('  none returned');
    for (const action of candidates) {
      const marker = action.matches_message_type ? '*' : ' ';
      lines.push(`  ${marker} ${action.name || action.sys_id} [type ${action.type || '—'}, active ${action.active === null ? 'unknown' : action.active}]`);
    }
    lines.push('  * matches the message type; this is configuration evidence, not proof the action ran');
  } else if (email.direction === 'outbound') {
    lines.push(...section('Inbound actions'));
    lines.push('  not applicable: outbound email');
  }

  if (Array.isArray(data.email_log)) {
    lines.push(...section('Notification log (sys_email_log)'));
    if (data.email_log.length === 0) lines.push('  no rows reference this email');
    for (const row of data.email_log) {
      const notification = row.notification ? `${row.notification.name || row.notification.sys_id}` : '—';
      const event = row.event ? `${row.event.name || row.event.sys_id}${row.event.state ? ` [${row.event.state}]` : ''}` : '—';
      lines.push(`  ${row.sys_created_on || '—'}  ${notification}  event ${event}`);
    }
    if (data.email_log_truncated) {
      lines.push(`  showing ${data.email_log.length} of ${data.email_log_total} rows`);
    }
  }

  if (data.syslog_email) {
    lines.push(...section('syslog_email'));
    if (!data.syslog_email.available) {
      lines.push(`  unavailable: ${data.syslog_email.error}`);
    } else {
      lines.push(`  ${data.syslog_email.rows.length} row(s); row meaning is unconfirmed`);
    }
  }

  lines.push(...unavailableLines(data));
  lines.push(...noteLines(data));
  return lines.join('\n');
}

const RESULTS = { runs: 'takes it', may_run: 'may take it', not_reached: 'not reached', no_match: 'does not take it' };
const handlerName = handler => `${handler.kind === 'flow' ? 'flow' : 'inbound action'} "${handler.name}"`;

export function formatEmailTest(data, { instance } = {}) {
  const { message, classification } = data, record = classification.record;
  const lines = [`Email test${instance ? ` — ${instance}` : ''}`, ...table([['from', message.from], ['to', message.to ?? '(not given)'], ['subject', message.subject || '(empty)']])];
  lines.push('', `Classed as: ${classification.possible_types.join(', or ')}${record ? `, matched to ${record.table} ${record.label || record.sys_id} by ${classification.matched_by.replaceAll('_', ' ')}` : ', matched to no record'}`, `  ${classification.reason}`);
  lines.push(...classification.doubts.map(doubt => `  not certain: ${doubt}`));
  if (data.sender.note) lines.push(`  not certain: ${data.sender.note}`);
  lines.push('', `Taken by: ${data.taken_by.map(handlerName).join(', then ') || (data.may_be_taken_by.length || !data.complete ? 'not certain' : 'nothing')}`);
  if (data.may_be_taken_by.length) lines.push(`May be taken by: ${data.may_be_taken_by.map(handlerName).join(', ')}`);
  lines.push(...section('In order (flows first, then inbound actions)'));
  if (!data.handlers.length) lines.push('  none found');
  data.handlers.forEach((handler, index) => {
    const detail = [handler.type, handler.table, handler.order === null ? null : `order ${handler.order}`, handler.stops_processing === false ? 'lets others run' : handler.stops_processing ? 'stops processing' : 'may stop processing'].filter(Boolean).join(', ');
    lines.push(`  ${index + 1}. ${handlerName(handler)} (${detail}): ${RESULTS[handler.result]}`, ...handler.reasons.map(reason => `       ${reason}`));
  });
  lines.push(...warningLines(data), ...unavailableLines(data), ...noteLines(data));
  return lines.join('\n');
}

export function formatEmailReprocess(data, { instance } = {}) {
  const { email, already_produced: produced, classification, event } = data, record = produced.record;
  const lines = [`Email reprocess${instance ? ` — ${instance}` : ''}`, ...table([['email', email.sys_id], ['from', email.from || '—'], ['subject', email.subject || '(empty)'], ['type/state', `${email.type} / ${email.state || '—'}`], ['error', email.error || '—']])];
  lines.push('', event ? `Queued as event ${event.sys_id} (${event.state}). ServiceNow handles it when its event queue runs.` : `Nothing was queued. This is a preview${data.refusal ? ', and --yes would be refused' : ''}.`);
  if (data.script_error) lines.push(`The run reported a problem all the same: ${data.script_error}`);
  lines.push(...section('So far'), ...table([
    ['classed as', produced.classed_as || '—'],
    ['record made or updated', !record ? 'none named on the email' : `${record.table} ${record.label || record.sys_id}${record.found === false ? ' (not found)' : record.found === null ? ` (unavailable: ${record.error})` : ''}`],
    ['earlier runs', produced.runs ? `${produced.runs.length} email.read event(s) still in the event log${produced.runs[0] ? `, last ${produced.runs[0].created} (${produced.runs[0].state})` : ''}` : 'unavailable'],
    ['email log', produced.log ? produced.log.length ? 'newest first, skips left out' : 'no line says a flow or action took it (skips are left out)' : 'unavailable'],
  ]), ...(produced.log || []).map(line => `  ${line.created}  ${line.message}`));
  lines.push(...section('This time'));
  if (!classification) lines.push('  could not be worked out');
  else {
    lines.push(...table([['classed as', classification.possible_types.join(', or ')], ['taken by', data.would_be_taken_by.map(handlerName).join(', then ') || (data.may_be_taken_by.length || !data.complete ? 'not certain' : 'nothing')]]));
    lines.push(...classification.doubts.map(doubt => `  not certain: ${doubt}`));
    for (const handler of data.handlers.filter(item => item.result === 'may_run')) lines.push(`  may be taken by ${handlerName(handler)}: ${handler.reasons.join('; ')}`);
  }
  lines.push(...warningLines(data), ...unavailableLines(data), ...noteLines(data));
  return lines.join('\n');
}
