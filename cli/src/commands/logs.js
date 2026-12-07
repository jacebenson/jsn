import { deferredFamilyDefinition } from '../command-families.js';

import { formatRecordForDisplay, interactiveList, getStringField, quoteShellArg, lookaheadLimit, cutList } from '../helpers.js';
import { CodeNetwork, errUsage } from '../errors.js';
import { createLogFollower } from '../log-follow.js';
import { zoneWarnings } from '../records-engine.js';

// syslog.level stores these numbers; the names are its choice labels.
const LOG_LEVELS = { trace: -2, debug: -1, information: 0, warning: 1, error: 2, fatal: 3 };
// RELATIVE queries spell days dayofweek; @day@ matches no row.
const SINCE_UNITS = { m: 'minute', h: 'hour', d: 'dayofweek' };
const ABSOLUTE_SINCE_RE = /^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2})?)?$/;

// --until reads the same values and takes everything on or before the time.
export function logSinceClause(since, option = 'since') {
  if (since === undefined || since === null) return '';
  const raw = String(since).trim();
  const before = option === 'until';
  const invalid = `--${option} must be a relative window (e.g. 30m, 2h, 7d) or a UTC date/time (YYYY-MM-DD or "YYYY-MM-DD HH:MM:SS").`;
  if (!raw) throw errUsage(invalid);
  const relative = /^(\d+)([mhd])$/i.exec(raw);
  if (relative) {
    const amount = Number(relative[1]);
    if (!Number.isSafeInteger(amount) || amount < 1) {
      throw errUsage(`--${option} relative windows must be a positive integer followed by m, h, or d (e.g. 30m, 2h, 7d).`);
    }
    const unit = SINCE_UNITS[relative[2].toLowerCase()];
    return `sys_created_onRELATIVE${before ? 'LE' : 'GE'}@${unit}@ago@${amount}`;
  }
  if (ABSOLUTE_SINCE_RE.test(raw)) {
    const value = raw.replace('T', ' ');
    // A date alone is read as its first second, so --until takes the whole day.
    return `sys_created_on${before ? '<=' : '>='}${before && value.length === 10 ? `${value} 23:59:59` : value}`;
  }
  throw errUsage(invalid);
}

export function buildLogsQuery({ since, query } = {}) {
  const clause = logSinceClause(since);
  const trimmed = String(query || '').trim();
  if (!clause) return trimmed;
  if (!trimmed) return clause;
  // Place the sys_created_on filter before user predicates in each ^NQ branch
  // so ServiceNow narrows syslog by time before scanning unindexed columns.
  return trimmed.split('^NQ').map(branch => `${clause}^${branch}`).join('^NQ');
}

function addTimeoutSinceHint(error, argv) {
  if (!argv.since && error?.code === CodeNetwork && /did not answer within|timed out/i.test(error.message || '')) {
    const queryFlag = argv.query ? ` --query ${quoteShellArg(argv.query)}` : '';
    error.hint = `syslog is large; narrow the time window with --since (for example: jsn logs list --since 30m${queryFlag}).`;
  }
  return error;
}

function logIcon(level) {
  level = (level || '').toLowerCase();
  if (level === 'error') return '❌';
  if (level === 'warning') return '⚠️';
  if (level === 'information' || level === 'info') return 'ℹ️';
  return '📝';
}

export function logsCmd(wrap) {
  return {
    ...deferredFamilyDefinition('logs'),
    builder: (yargs) => {
      return yargs
        .command({
          command: 'list',
          aliases: ['ls'],
          describe: 'List system logs',
          builder: (y) => y
            .option('since', { type: 'string', describe: 'Only include logs since a relative window (30m, 2h, 7d) or UTC date/time (YYYY-MM-DD[ HH:MM:SS])' })
            .option('query', { type: 'string', describe: 'Encoded query (e.g. "level=2" for errors, or "sourceLIKEscript")' })
            .option('columns', { alias: ['c', 'fields'], type: 'string', describe: 'Comma-separated columns' })
            .option('limit', { alias: 'l', type: 'number', default: 50, describe: 'Max records' })
            .epilogue([
              'syslog is often very large; combine --since with --query so ServiceNow filters on sys_created_on first.',
              'Listed times are in the user\'s time zone, and --since takes UTC; a warning names the offset when they differ.',
              'Example: jsn logs list --since 30m --query "source=my-script" --limit 20 --json',
              'Example: jsn logs list --since 2h --query "level=2" --json',
            ].join('\n')),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const columns = argv.columns ? argv.columns.split(',') : ['level', 'message', 'source', 'sys_created_on', 'sys_id', 'context_map'];
            const query = buildLogsQuery({ since: argv.since, query: argv.query });

            let picked;
            try {
              picked = await interactiveList({
                app, table: 'syslog', singular: 'log entry', columns, limit: argv.limit, query, labelField: 'message',
                formatLabel: r => {
                  const level = getStringField(r, 'level') || '';
                  const msg = (getStringField(r, 'message') || '').substring(0, 80);
                  const src = getStringField(r, 'source') || '';
                  return `${logIcon(level)} ${msg}${src ? `  [${src}]` : ''}`;
                },
              });
            } catch (error) {
              throw addTimeoutSinceHint(error, argv);
            }
            if (picked === undefined) return;
            if (picked) {
              const sysID = getStringField(picked, 'sys_id') || '';
              // Fetch full record for rich display (like jsn logs show)
              const full = await app.sdk.get('syslog', sysID) || picked;
              full._context = { instance_url: app.getEffectiveInstance(), table: 'syslog' };
              // Parse and pretty-print context_map JSON (SN API may return as string or object)
              const cm = full.context_map;
              if (cm) {
                try {
                  const parsed = typeof cm === 'string' ? JSON.parse(cm) : cm;
                  full.context_map = Object.entries(parsed).map(([k, v]) => `${k}: ${v}`).join('\n');
                } catch { /* leave as-is */ }
              }
              const level = getStringField(full, 'level') || '?';
              const instance = app.getEffectiveInstance();
              return app.ok(full, {
                summary: `${logIcon(level)} ${level}: ${(getStringField(full, 'message') || '').substring(0, 80)}`,
                breadcrumbs: [
                  { action: 'list', cmd: 'jsn logs list', description: 'Back to all logs' },
                  { action: 'view', cmd: `jsn logs show ${sysID}`, description: 'View full details' },
                  ...(instance && sysID ? [{ action: 'open', label: `${instance}/syslog_list.do?sysparm_query=sys_id=${sysID}`, description: 'Open in ServiceNow' }] : []),
                ],
              });
            }

            // Fall back to text/table
            const params = new URLSearchParams();
            params.set('sysparm_limit', String(lookaheadLimit(argv.limit)));
            params.set('sysparm_display_value', 'all');
            params.set('sysparm_fields', ['sys_id', ...columns].join(','));
            const q = query ? query + '^ORDERBYDESCsys_created_on' : 'ORDERBYDESCsys_created_on';
            params.set('sysparm_query', q);
            let rows;
            try {
              rows = await app.sdk.list('syslog', params);
            } catch (error) {
              throw addTimeoutSinceHint(error, argv);
            }
            const { records, cut, more } = cutList(rows, argv.limit);
            const warnings = [...(cut.warnings || []), ...zoneWarnings(records, `For UTC: jsn records list --table syslog --query ${quoteShellArg(q)} --columns ${quoteShellArg(columns.join(','))} --limit ${argv.limit} --display-values raw`)];
            app.ok({
              table: 'syslog',
              count: records.length,
              columns,
              ...cut,
              records: records.map(r => formatRecordForDisplay(r, columns)),
              context: { instance_url: app.getEffectiveInstance() },
              ...(warnings.length ? { warnings } : {}),
            }, { summary: `${records.length} log entry(s)${more}` });
          }),
        })
        .command({
          command: 'show <sys_id>',
          aliases: ['get'],
          describe: 'Show a log entry by sys_id',
          handler: wrap(async (argv, app) => {
            const record = await app.sdk.get('syslog', argv.sys_id);
            if (!record) {
              throw new Error(`Log entry not found: ${argv.sys_id}`);
            }
            const level = getStringField(record, 'level') || '?';
            app.ok(record, { summary: `${logIcon(level)} ${level}: ${(getStringField(record, 'message') || '').substring(0, 80)}` });
          }),
        })
        .command({
          command: 'follow',
          describe: 'Tail system logs in real time (Ctrl+C to stop)',
          builder: (y) => y
            .option('query', { type: 'string', describe: 'Additional encoded query filter (e.g. "sourceLIKEscript")' })
            .option('level', { type: 'string', choices: Object.keys(LOG_LEVELS), describe: 'Filter by level' })
            .option('source', { type: 'string', describe: 'Filter by source' })
            .option('tail', { type: 'number', default: 0, describe: 'Show the last N existing entries first, then follow' })
            .option('interval', { type: 'number', default: 2000, describe: 'Poll interval in ms (min 500)' }),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const filters = [argv.query || ''];
            if (argv.level) filters.push(`level=${LOG_LEVELS[argv.level]}`);
            if (argv.source) filters.push(`sourceLIKE${argv.source}`);
            const base = filters.filter(Boolean).join('^');
            const intervalMs = Math.max(500, argv.interval || 2000);

            const formatRow = (r) => {
              const ts = getStringField(r, 'sys_created_on');
              const level = getStringField(r, 'level');
              const src = getStringField(r, 'source');
              const msg = getStringField(r, 'message');
              return `${ts} ${logIcon(level).padEnd(2)} [${src}] ${msg}`;
            };

            // The polling engine owns the watermark, dedupe and single-flight
            // rules; this handler only formats what it emits.
            // sys_created_on> comparisons run in UTC, and the engine's `>=`
            // continuation plus its same-second sys_id set keeps a row from
            // being lost or printed twice.
            const follower = createLogFollower({
              list: (params) => app.sdk.listStrict('syslog', params),
              write: (record) => process.stdout.write(formatRow(record) + '\n'),
              warn: (err) => process.stderr.write(`⚠ poll error: ${err.message}\n`),
              baseQuery: base,
              intervalMs,
            });

            // Start at the newest row, printing the last --tail rows first.
            // Without that start point the first poll reads from the oldest row.
            const started = await follower.backfill(argv.tail);
            if (started.failed) throw started.error;

            follower.start();
            process.stdout.write(`\n[jsn logs follow] watching syslog every ${intervalMs}ms — Ctrl+C to stop\n`);
            const stop = () => {
              follower.stop();
              process.off('SIGINT', stop);
              process.off('SIGTERM', stop);
              process.exit(0);
            };
            process.on('SIGINT', stop);
            process.on('SIGTERM', stop);
          }),
        });
    },
    handler: () => {
      console.log('View system logs from the syslog table.');
      console.log('');
      console.log('Available subcommands:');
      console.log('  list                List log entries');
      console.log('  show <sys_id>       Show a log entry by sys_id');
      console.log('');
      console.log('Run "jsn logs <command> --help" for details.');
    },
  };
}
