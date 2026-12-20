// `jsn email queue` / `why` / `test` / `reprocess` — sys_email
// commands bolted onto the existing inbound-email-action command group.
//
// The email group itself is a record profile command (sysevent_in_email_action);
// queue, why and test only read. reprocess queues one received email
// again, and only with --yes. The builder wrapper mirrors `tables behavior`.

import { buildEmailQueue, buildEmailWhy } from '../email-analysis.js';
import { buildEmailTest } from '../email-match.js';
import { formatEmailQueue, formatEmailReprocess, formatEmailTest, formatEmailWhy } from '../email-report.js';
import { planEmailReprocess, runEmailReprocess } from '../email-reprocess.js';
import { buildRerunCommand } from '../helpers.js';

function attachView(data, view) {
  Object.defineProperty(data, '_formatted', { value: view, enumerable: false });
  return data;
}

export function withEmailExtras(command, wrap) {
  const originalBuilder = command.builder;
  command.builder = (yargs) => originalBuilder(yargs)
    .command({
      command: 'queue',
      describe: 'Read-only email queue health: counts by type/state/mailbox over a window, oldest send-ready age, mail accounts and email switches',
      builder: (y) => y
        .option('since', {
          type: 'string', default: '7d',
          describe: 'Count window: relative (30m, 24h, 7d, 4w) or absolute date (YYYY-MM-DD[ HH:MM[:SS]])',
        })
        .epilogue([
          'Read-only: Stats API aggregates over the whole window, plus bounded Table API reads for the oldest send-ready row, switches and mail accounts.',
          'Counts are provider aggregates, never a sample of one page. A table that cannot be read is reported as unavailable, not as zero.',
          'send-ready rows accumulate when outbound mail is off (glide.email.smtp.active=false).',
          'A --since date is compared as UTC, and m is minutes, as on logs list.',
          'Run "jsn email why <sys_id>" to explain one message.',
        ].join('\n')),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await buildEmailQueue(app.sdk, { since: argv.since });
        const instance = app.getEffectiveInstance();
        const summary = data.total === null
          ? `Email queue window ${data.window.since}: total unavailable`
          : `Email queue window ${data.window.since}: ${data.total} email(s)${data.oldest_send_ready?.age ? `, oldest send-ready ${data.oldest_send_ready.age}` : ''}`;
        app.ok(attachView(data, formatEmailQueue(data, { instance })), {
          summary,
          breadcrumbs: [
            { action: 'why', cmd: 'jsn email why <sys_id>', description: 'Explain one email (watermark, inbound actions, log lines)' },
            { action: 'list', cmd: 'jsn email list', description: 'Back to inbound email actions' },
          ],
        });
      }),
    })
    .command({
      command: 'why <identifier>',
      describe: 'Read-only explanation of one sys_email: type/state, watermark source record, inbound action candidates and log evidence',
      builder: (y) => y
        .positional('identifier', { type: 'string', describe: 'sys_email sys_id (32 hex) or exact message_id' })
        .epilogue([
          'Read-only. Inbound skip reasons are not stored on sys_email: candidate actions come from sysevent_in_email_action filtered by the type value (New/Reply) and are configuration evidence, not proof of what ran.',
          'syslog_email is often ACL-restricted; when it cannot be read it is reported as unavailable, not as an absence of log lines.',
          'Notification recipient inclusion/exclusion belongs to notification analysis, not this command.',
        ].join('\n')),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await buildEmailWhy(app.sdk, argv.identifier);
        const instance = app.getEffectiveInstance();
        const email = data.email;
        app.ok(attachView(data, formatEmailWhy(data, { instance })), {
          summary: `Email ${email.sys_id}: ${email.type || 'unknown type'} / ${email.state || 'unknown state'}`,
          breadcrumbs: [
            { action: 'queue', cmd: 'jsn email queue', description: 'Queue health and oldest send-ready mail' },
            { action: 'records', cmd: `jsn records get --table sys_email --sys-id ${email.sys_id}`, description: 'Raw email row' },
          ],
        });
      }),
    })
    .command({
      command: 'test',
      describe: 'Say which inbound email flow or inbound action would take a message, in order, and why the others would not (read-only)',
      builder: (y) => y
        .strict()
        .option('from', { type: 'string', demandOption: true, describe: 'Sender address, as ana@example.com or "Ana <ana@example.com>"' })
        .option('to', { type: 'string', describe: 'Recipient address the message was sent to' })
        .option('subject', { type: 'string', demandOption: true, describe: 'Subject line, with its Re: or Fw: prefix' })
        .option('body', { type: 'string', describe: 'Plain text of the message, with any Ref:MSG watermark' })
        .option('in-reply-to', { type: 'string', describe: 'Message-ID from the In-Reply-To header, when there is one' })
        .epilogue([
          'Read-only: no message is created or sent. It follows ServiceNow\'s documented order: forward, reply or new; then active flows with an inbound email trigger; then inbound actions from the lowest order up.',
          'A condition script is never run. Anything that rests on one, on a field the sample does not set, or on upper or lower case is reported as "may take it" with the reason.',
          'Example: jsn email test --from ana@example.com --to support@example.com --subject "Re: INC0010001 Printer jams" --body "Still jams"',
        ].join('\n')),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await buildEmailTest(app.sdk, argv);
        const { classification, taken_by: taken, may_be_taken_by: may } = data, record = classification.record;
        const verdict = taken.length ? `taken by ${taken.map(handler => handler.name).join(', then ')}` : may.length ? `${may.length} flow(s) or action(s) may take it` : data.complete ? 'nothing would take it' : 'not certain, because some flows or actions could not be read';
        app.ok(attachView(data, formatEmailTest(data, { instance: app.getEffectiveInstance() })), {
          summary: `Classed as ${classification.possible_types.join(' or ')}${record ? ` to ${record.label || record.sys_id}` : ''}: ${verdict}`,
          breadcrumbs: [
            { action: 'show', cmd: 'jsn email show <name>', description: 'One inbound action, with its conditions and script' },
            { action: 'why', cmd: 'jsn email why <sys_id>', description: 'Explain a message that has already arrived' },
          ],
        });
      }),
    })
    .command({
      command: 'reprocess <identifier>',
      describe: 'Put one received email through inbound processing again, with ServiceNow\'s own Reprocess Email action; preview by default',
      builder: (y) => y
        .strict()
        .positional('identifier', { type: 'string', describe: 'sys_email sys_id or message_id' })
        .option('yes', { type: 'boolean', default: false, describe: 'Queue it; without --yes, preview only' })
        .option('dry-run', { type: 'boolean', default: false, describe: 'Preview only, whatever else is passed; the form a read-only profile may use' })
        .epilogue([
          'Without --yes, reads the email and shows the record it made or updated, what would take it this time, and writes nothing.',
          'With --yes, runs the script of the instance\'s own Reprocess Email action on sys_email, in a session with the admin role, and looks for the email.read event it queues. ServiceNow works through that queue in its own time, so jsn can say the email is queued and never that it was handled.',
          'The inbound flows and actions run again: that can create a second record, add the same reply again and send mail.',
          'Only mail of type received or received-ignored is accepted, and an email already waiting in the queue is refused.',
          'Example: jsn email reprocess 46f2c2a1b3c4d5e6f708192a3b4c5d6e',
        ].join('\n')),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const plan = await planEmailReprocess(app.sdk, argv.identifier), go = argv.yes === true && argv.dryRun !== true;
        const data = go ? await runEmailReprocess(app.sdk, plan) : plan, id = data.email.sys_id;
        const { script, ...action } = data.action;
        data.action = { ...action, script_characters: script.length };
        // --json prints the data alone, so the command that goes ahead is in it.
        if (!go && !data.refusal) data.rerun = buildRerunCommand(argv, { rerun: ['email', 'reprocess', id, '--yes'] });
        app.ok(attachView(data, formatEmailReprocess(data, { instance: app.getEffectiveInstance() })), {
          summary: !go && data.refusal ? `Preview: --yes would be refused. ${data.refusal}` : !go ? `Preview: would queue email ${id} for inbound processing again; nothing was queued` : `Queued email ${id} for inbound processing again${data.script_error ? ', but the run reported a problem' : ''}`,
          breadcrumbs: go ? [{ action: 'why', cmd: `jsn email why ${id}`, description: 'See what came of it, once the queue has run' }]
            : data.rerun ? [{ action: 'reprocess', cmd: data.rerun, description: 'Queue it, once your user approves' }] : [],
        });
        if (data.script_error) process.exitCode = 1;
      }),
    });
  if (Array.isArray(command.discovery?.benefits)) {
    command.discovery.benefits.push('Read-only queue and why analysis over sys_email (provider aggregates and bounded evidence reads)');
  }
  return command;
}
