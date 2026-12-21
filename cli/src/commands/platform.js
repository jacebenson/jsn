import { deferredFamilyDefinition } from '../command-families.js';
import { formatCommandList } from '../helpers.js';
import { boundedReads } from '../bounded-reads.js';
import { AppError, CodeAPI } from '../errors.js';
import { instanceClock, utcStamp } from '../flow-context.js';
import { addBusinessHours, checkUserName, convertZone, durationString, MAX_DATE_VALUES, PLATFORM_DEFAULT_ZONE, readDateValues, readSystemFormats, readUserFormats, resolveSchedule } from '../platform-dates.js';

function numberOrString(value) {
  const n = Number(value);
  return value !== '' && Number.isFinite(n) ? n : value;
}

function tagText(xml, tag) {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = xml.match(new RegExp(`<${escaped}>([^<]*)</${escaped}>`));
  return match ? match[1].trim() : undefined;
}

function tagAttributes(xml, tag) {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = xml.match(new RegExp(`<${escaped}\\b([^>]*)\\/>`));
  if (!match) return undefined;
  const attrs = {};
  for (const [, key, value] of match[1].matchAll(/([\w.-]+)="([^"]*)"/g)) attrs[key] = numberOrString(value);
  return attrs;
}

function statsForWindow(xml, parent, window) {
  const parentMatch = xml.match(new RegExp(`<${parent}>([\\s\\S]*?)</${parent}>`));
  if (!parentMatch) return undefined;
  return tagAttributes(parentMatch[1], window);
}

export const XMLSTATS_MAX_BYTES = 4 * 1024 * 1024;

function metric(value) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return { value: null, availability: 'unavailable' };
  }
  return { value: numberOrString(String(value).trim()), availability: 'available' };
}

function firstNestedText(xml, parent, child) {
  const parentMatch = xml.match(new RegExp(`<${parent}\\b[^>]*>([\\s\\S]*?)</${parent}>`));
  return parentMatch ? tagText(parentMatch[1], child) : undefined;
}

function allowlistedStats(xml) {
  const unavailable = [];
  const add = (path, value) => {
    const result = metric(value);
    if (result.availability === 'unavailable') unavailable.push(path);
    return result;
  };

  const cluster = xml.match(/<cluster\.status\b[^>]*>([\s\S]*?)<\/cluster\.status>/);
  const nodeXml = cluster?.[1]?.match(/<node\b[^>]*>([\s\S]*?)<\/node>/)?.[1] || '';
  const daily = statsForWindow(xml, 'all_transactions', 'daily') || {};
  const semaphores = [];
  for (const match of xml.matchAll(/<semaphores([^>]*)\/>/g)) {
    const attrs = {};
    for (const [, key, value] of match[1].matchAll(/([\w.-]+)="([^"]*)"/g)) attrs[key] = value;
    if (!attrs.name && !attrs.available && !attrs.borrowed && !attrs.maximum_concurrency && !attrs.queue_depth) continue;
    semaphores.push({
      name: attrs.name || 'unnamed',
      available: add(`semaphores[${attrs.name || 'unnamed'}].available`, attrs.available),
      borrowed: add(`semaphores[${attrs.name || 'unnamed'}].borrowed`, attrs.borrowed),
      maximum: add(`semaphores[${attrs.name || 'unnamed'}].maximum`, attrs.maximum_concurrency),
      queue_depth: add(`semaphores[${attrs.name || 'unnamed'}].queue_depth`, attrs.queue_depth),
    });
  }
  if (semaphores.length === 0) unavailable.push('semaphores');

  return {
    node: {
      status: add('node.status', tagText(nodeXml, 'status')),
      type: add('node.type', firstNestedText(nodeXml, 'node_type', 'name')),
    },
    queue: {
      length: add('queue.length', tagText(xml, 'queue.length')),
      age: add('queue.age', tagText(xml, 'queue.age')),
    },
    active_sessions: add('active_sessions', tagText(xml, 'servlet.active.sessions')),
    memory_pressure: add('memory_pressure', tagText(xml, 'memory_pressure')),
    semaphores,
    transactions: {
      daily: {
        count: add('transactions.daily.count', daily.count),
        mean: add('transactions.daily.mean', daily.mean),
        median: add('transactions.daily.median', daily.median),
        ninetypercent: add('transactions.daily.ninetypercent', daily.ninetypercent),
        max: add('transactions.daily.max', daily.max),
      },
    },
    unavailable,
  };
}

export function parsePlatformStatsXml(xml) {
  const source = String(xml || '');
  if (Buffer.byteLength(source) > XMLSTATS_MAX_BYTES) throw new Error('xmlstats response exceeds the bounded size limit');
  if (!/^\s*(?:<\?xml[\s\S]*?\?>\s*)?<xmlstats\b[^>]*>/i.test(source)
    || !/<\/xmlstats>\s*$/i.test(source)) {
    throw new Error('Malformed XML: expected an xmlstats document');
  }
  const stack = [];
  for (const match of source.matchAll(/<\/?([A-Za-z][\w.:-]*)(?:\s[^>]*)?>/g)) {
    const token = match[0];
    const name = match[1];
    if (/^<\//.test(token)) {
      if (stack.pop() !== name) throw new Error('Malformed XML: mismatched tags');
    } else if (!/\/\s*>$/.test(token)) {
      stack.push(name);
    }
  }
  if (stack.length !== 0) throw new Error('Malformed XML: unclosed tags');
  return allowlistedStats(source);
}

async function readBoundedResponse(response, maxBytes = XMLSTATS_MAX_BYTES) {
  if (!response.body?.getReader) {
    const text = await response.text();
    return Buffer.byteLength(text) > maxBytes ? { tooLarge: true, bytes: Buffer.byteLength(text) } : { text, bytes: Buffer.byteLength(text) };
  }
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel();
      return { tooLarge: true, bytes };
    }
    chunks.push(value);
  }
  const body = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(body), bytes };
}

function looksLikeLoginHtml(response, body) {
  const contentType = response.headers?.get?.('content-type') || '';
  return /text\/html/i.test(contentType) || /^\s*<(?:!doctype\s+html|html\b)/i.test(body);
}

export async function collectPlatformStats(sdk, instance) {
  let response;
  try {
    response = await sdk.fetchResponse(`${instance}/xmlstats.do`, {
      method: 'GET',
      headers: { Accept: 'application/xml,text/xml' },
    });
  } catch (error) {
    const message = String(error?.message || '').toLowerCase();
    return { status: /timeout|timed out/.test(message) ? 'timeout' : 'unavailable', reason: /timeout|timed out/.test(message) ? 'request timed out' : 'request failed' };
  }

  if (response.status === 401 || response.status === 403) return { status: 'permission_denied', reason: `HTTP ${response.status}` };
  if (response.status === 404 || response.status === 405) return { status: 'unsupported', reason: `HTTP ${response.status}` };
  if (!response.ok) return { status: 'unavailable', reason: `HTTP ${response.status}` };

  const body = await readBoundedResponse(response);
  if (body.tooLarge) return { status: 'too_large', reason: `response exceeded ${XMLSTATS_MAX_BYTES} bytes`, bytes: body.bytes };
  if (looksLikeLoginHtml(response, body.text)) return { status: 'login_redirect', reason: 'received HTML instead of xmlstats XML', bytes: body.bytes };

  try {
    const metrics = parsePlatformStatsXml(body.text);
    const status = metrics.unavailable.length > 0 ? 'partial' : 'success';
    return {
      status,
      reason: status === 'partial' ? 'some allowlisted metrics were unavailable' : null,
      bytes: body.bytes,
      metrics,
    };
  } catch {
    return { status: 'malformed_xml', reason: 'response was not a valid xmlstats document', bytes: body.bytes };
  }
}

function metricText(item) {
  return item?.availability === 'available' ? String(item.value) : 'unavailable';
}

export function formatPlatformStats(result) {
  const lines = [`STATUS: ${result.status}`];
  if (result.reason) lines.push(`REASON: ${result.reason}`);
  const m = result.metrics;
  if (!m) return `${lines.join('\n')}\n`;
  lines.push(`NODE: ${metricText(m.node.status)} / ${metricText(m.node.type)}`);
  lines.push(`QUEUE: ${metricText(m.queue.length)} length, ${metricText(m.queue.age)} age`);
  lines.push(`SESSIONS: ${metricText(m.active_sessions)}`);
  lines.push(`MEMORY PRESSURE: ${metricText(m.memory_pressure)}`);
  lines.push(`TRANSACTIONS DAILY: ${metricText(m.transactions.daily.count)} count, ${metricText(m.transactions.daily.mean)} mean, ${metricText(m.transactions.daily.ninetypercent)} p90, ${metricText(m.transactions.daily.max)} max`);
  if (m.semaphores.length === 0) lines.push('SEMAPHORES: unavailable');
  else for (const semaphore of m.semaphores) {
    lines.push(`SEMAPHORE ${semaphore.name}: ${metricText(semaphore.available)} available, ${metricText(semaphore.borrowed)} borrowed, ${metricText(semaphore.maximum)} maximum, ${metricText(semaphore.queue_depth)} queue`);
  }
  return `${lines.join('\n')}\n`;
}

export function parseNodeStatsXml(xml) {
  const source = String(xml || '');
  const result = {};
  const root = source.match(/<xmlstats\b([^>]*)>/);
  const rootAttrs = {};
  for (const [, key, value] of (root?.[1] || '').matchAll(/([\w.-]+)="([^"]*)"/g)) rootAttrs[key] = value;
  if (rootAttrs.created) result.created = rootAttrs.created;

  const queueLength = tagText(source, 'queue.length');
  const queueAge = tagText(source, 'queue.age');
  if (queueLength !== undefined || queueAge !== undefined) {
    result.queue = {};
    if (queueLength !== undefined) result.queue.length = numberOrString(queueLength);
    if (queueAge !== undefined) result.queue.age = numberOrString(queueAge);
  }

  const activeSessions = tagText(source, 'servlet.active.sessions');
  if (activeSessions !== undefined) result.active_sessions = numberOrString(activeSessions);
  const memoryPressure = tagText(source, 'memory_pressure');
  if (memoryPressure !== undefined) result.memory_pressure = memoryPressure;

  result.semaphores = [];
  for (const match of source.matchAll(/<semaphores\b([^>]*)\/>/g)) {
    const attrs = {};
    for (const [, key, value] of match[1].matchAll(/([\w.-]+)="([^"]*)"/g)) {
      if (['name', 'available', 'borrowed', 'queue_depth', 'queue_depth_limit', 'maximum_concurrency'].includes(key)) attrs[key] = numberOrString(value);
    }
    if (attrs.name) result.semaphores.push(attrs);
  }

  const daily = statsForWindow(source, 'all_transactions', 'daily');
  if (daily) {
    result.transactions = { daily: {} };
    for (const key of ['count', 'mean', 'median', 'ninetypercent', 'max']) {
      if (daily[key] !== undefined) result.transactions.daily[key] = daily[key];
    }
  }
  return result;
}

function displayValue(value) {
  if (value && typeof value === 'object') return value.display_value ?? value.value ?? '';
  return value ?? '';
}

function valueOf(value) {
  return value && typeof value === 'object' ? value.value : value;
}

export function selectClusterRows(rows, nodeId, allNodes) {
  if (!nodeId || allNodes) return rows;
  return rows.filter(row => valueOf(row.sys_id) === nodeId);
}

const ZONE_SOURCES = {
  user: 'your time zone',
  system: 'the system time zone, which your user record does not override',
  platform_default: 'the platform default: neither your user record nor glide.sys.default.tz names a zone',
};

// A date's wall clock in a zone, stamped as the Table API stamps a date-time, and that zone's UTC offset then.
export function zonedClock(date, timeZone) {
  let parts;
  try {
    parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(date).map(part => [part.type, part.value]));
  } catch {
    return null;
  }
  const minutes = Math.round((Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - date.getTime()) / 60000);
  const hhmm = `${String(Math.floor(Math.abs(minutes) / 60)).padStart(2, '0')}:${String(Math.abs(minutes) % 60).padStart(2, '0')}`;
  return { local: `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`, offset: `${minutes < 0 ? '-' : '+'}${hhmm}` };
}

// The instance's clock is the Date header of a Table API response; the zone is the session user's, as the platform picks it.
export async function readInstanceTime(sdk) {
  const receipt = {};
  const [user] = await sdk.listStrict('sys_user', { sysparm_query: 'user_name=javascript:gs.getUserName()', sysparm_fields: 'user_name,time_zone', sysparm_limit: '1' }, { responseClock: receipt });
  const now = instanceClock(receipt.date);
  if (!now) throw new AppError(CodeAPI, 'The instance sent no Date header, so its clock could not be read.', 'Read a date-time the instance stamped instead, such as a record\'s sys_updated_on with --display-values raw.');
  const warnings = [];
  let zone = null;
  let source = null;
  if (!user) warnings.push('Your user record could not be read, so your time zone is unknown.');
  else if (user.time_zone) [zone, source] = [user.time_zone, 'user'];
  else {
    const property = await sdk.listStrict('sys_properties', { sysparm_query: 'name=glide.sys.default.tz', sysparm_fields: 'value', sysparm_limit: '1' })
      .then(([row]) => row, error => { if (error?.status === 403) return undefined; throw error; });
    if (!property) warnings.push('Your user record names no time zone and the system time zone (glide.sys.default.tz) could not be read, so your time zone is unknown.');
    else [zone, source] = property.value ? [property.value, 'system'] : [PLATFORM_DEFAULT_ZONE, 'platform_default'];
  }
  const clock = zone && zonedClock(now, zone);
  if (zone && !clock) warnings.push(`This machine cannot convert the time zone ${zone}.`);
  return {
    utc: utcStamp(now),
    time_zone: zone,
    time_zone_source: source,
    local: clock?.local ?? null,
    utc_offset: clock?.offset ?? null,
    user: user?.user_name ?? null,
    ...(warnings.length && { warnings }),
  };
}

function formatHealth(nodes) {
  const lines = ['NODE STATUS  TYPE             QUEUE  AGE  SESSIONS  DEFAULT SEM  DB'];
  lines.push('-----------  ---------------  -----  ---  --------  -----------  --');
  for (const node of nodes) {
    const stats = node.stats || {};
    const sem = stats.semaphores?.find(s => s.name === 'Default');
    const db = stats.transactions?.daily;
    lines.push(`${String(displayValue(node.status) || '?').padEnd(11)}  ${String(displayValue(node.node_type) || '?').padEnd(15)}  ${String(stats.queue?.length ?? '-').padStart(5)}  ${String(stats.queue?.age ?? '-').padStart(3)}  ${String(stats.active_sessions ?? '-').padStart(8)}  ${sem ? `${sem.borrowed}/${sem.maximum_concurrency}`.padStart(11) : '-'.padStart(11)}  ${db ? `${db.mean} ms` : '-'}`);
  }
  if (nodes.length === 0) lines.push('(no nodes)');
  const unreadable = nodes.filter(node => node.stats_unavailable);
  if (unreadable.length > 0) {
    lines.push(`⚠ Node stats unreadable for: ${unreadable.map(node => node.sys_id || '(unknown)').join(', ')}`);
  }
  return `${lines.join('\n')}\n`;
}

export function platformCmd(wrap) {

  return {
    ...deferredFamilyDefinition('platform'),
    // Parent discovery. This parent had no handler, so `jsn platform` and
    // `jsn platform --json` exited 0 with no output at all — silent success.
    // Children come from the registry, not a second hand-written list.
    handler: wrap(async (argv, app) => {
      const subcommands = argv.subcommands || [];
      const summary = "Inspect read-only platform health, node statistics, the instance's current time and how it reads dates.";
      app.ok({
        command: 'platform',
        subcommands,
        _formatted: formatCommandList({
          title: summary,
          commands: subcommands,
          footer: 'Run "jsn platform <command> --help" for details.',
        }),
      }, { summary });
    }),
    builder: (y) => y.command({
      command: 'health',
      describe: 'Show cluster, queue, semaphore, and node health',
      builder: (y) => y
        .option('node', {
          type: 'string',
          describe: 'Inspect one sys_cluster_state record by sys_id',
        })
        .option('all-nodes', {
          type: 'boolean',
          default: false,
          describe: 'Explicitly inspect every cluster node (the default)',
        }),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const cluster = await app.sdk.list('sys_cluster_state', {
          sysparm_fields: 'sys_id,status,node_type,node_stats',
          sysparm_limit: '100',
        });
        const targets = selectClusterRows(cluster, argv.node, argv.allNodes)
          .map(row => ({
            row,
            id: typeof row.node_stats === 'object' ? row.node_stats.value : row.node_stats,
          }))
          .filter(target => target.id);
        // Node stats records are independent reads, so they share the bounded
        // pool. Results are assembled by index, which keeps the cluster row
        // order, and one unreadable node is reported as that node's own
        // failure instead of hiding every readable node behind one error.
        const reads = await boundedReads(targets, async ({ id }) => {
          try {
            return { record: await app.sdk.get('sys_cluster_node_stats', id) };
          } catch (error) {
            return { error };
          }
        });
        const nodes = targets.map(({ row }, index) => {
          const read = reads[index];
          const node = {
            sys_id: valueOf(row.sys_id),
            status: row.status,
            node_type: row.node_type,
            stats: read.error ? null : parseNodeStatsXml(read.record?.stats || ''),
          };
          if (read.error) {
            node.stats_unavailable = true;
            node.stats_error = read.error.message;
          }
          return node;
        });
        const statsUnavailable = nodes.filter(node => node.stats_unavailable).length;
        const summary = `Platform health: ${nodes.length} node(s)${statsUnavailable ? `, ${statsUnavailable} with unreadable stats` : ''}`;
        app.ok({
          table: 'sys_cluster_state',
          node_count: nodes.length,
          nodes,
          stats_unavailable: statsUnavailable,
          _formatted: formatHealth(nodes),
          security: { raw_xml: 'excluded', sensitive_fields: 'excluded' },
          context: { instance_url: app.getEffectiveInstance() },
        }, { summary });
      }),
    }).command({
      command: 'stats',
      describe: 'Show bounded, read-only platform statistics from xmlstats.do',
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const result = await collectPlatformStats(app.sdk, app.getEffectiveInstance());
        result._formatted = formatPlatformStats(result);
        app.ok(result, { summary: `Platform stats: ${result.status}` });
      }),
    }).command({
      command: 'time',
      describe: "Show the instance's current time in UTC and in your time zone, read from its clock without a script",
      builder: (y) => y.option('user', { type: 'string', describe: "Also show this user's time zone, date and time formats and wall clock, and the system's (a user_name)" }),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        if (argv.user !== undefined) checkUserName(String(argv.user));
        const time = await readInstanceTime(app.sdk);
        let named = {};
        if (argv.user !== undefined) {
          const system = await readSystemFormats(app.sdk);
          const user = await readUserFormats(app.sdk, String(argv.user), system);
          const clock = user.time_zone && zonedClock(new Date(`${time.utc.replace(' ', 'T')}Z`), user.time_zone);
          named = { system, named_user: { ...user, local: clock?.local ?? null, utc_offset: clock?.offset ?? null } };
          if (!system) named.warnings = [...(time.warnings || []), 'sys_properties could not be read, so the system time zone and formats are unknown.'];
        }
        const user = named.named_user;
        app.ok({ ...time, ...named, context: { instance_url: app.getEffectiveInstance(), clock: 'instance' } }, {
          summary: `Instance time ${time.utc} UTC${time.local ? `; ${time.local} in ${time.time_zone} (UTC${time.utc_offset}), ${ZONE_SOURCES[time.time_zone_source]}` : ''}${user?.local ? `; ${user.local} for ${user.user} in ${user.time_zone} (UTC${user.utc_offset}), shown as ${user.date_format} ${user.time_format}` : ''}`,
        });
      }),
    }).command({
      command: 'date <values..>',
      describe: 'Show what date-time strings become as a GlideDateTime, or what gs.* relative dates resolve to now, in UTC and as displayed, run by the platform without a script',
      builder: (y) => y
        .positional('values', { type: 'string', array: true, describe: `Up to ${MAX_DATE_VALUES} literals such as "2031-02-03 04:05:06", or relative dates such as gs.daysAgoStart(2)` })
        .option('user', { type: 'string', describe: "Also show each value in this user's time zone and formats (a user_name)" })
        .option('from-user', { type: 'boolean', default: false, describe: "Read each value as --user's wall clock (yyyy-MM-dd HH:mm:ss) and give its UTC value" })
        .epilogue('Flags: time_dropped (ISO 8601 with a T keeps only the date), not_parsed, day_month_order. Relative dates are the gs.*Ago*, beginningOf* and endOf* functions list filters use.'),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const values = (argv.values || []).map(String);
        const result = await readDateValues(app.sdk, values, { user: argv.user === undefined ? undefined : String(argv.user), fromUser: argv.fromUser === true });
        const flagged = result.values.filter(value => value.flags.length).length;
        app.ok({ ...result, context: { instance_url: app.getEffectiveInstance(), evaluated_by: argv.fromUser ? 'TimeSpanScheduler (GlideAjax)' : 'query parser (GET /api/now/ui/query_parse)' } }, {
          summary: result.values.map(value => `${value.input} -> ${value.utc ?? '(none)'} UTC${value.display ? `, ${value.display} displayed` : ''}${value.user_local ? `, ${value.user_local} for ${result.named_user.user}` : ''}${value.flags.length ? ` [${value.flags.map(flag => flag.code).join(', ')}]` : ''}`).join('; ') + (flagged ? `. ${flagged} value(s) flagged; see flags.` : ''),
        });
      }),
    }).command({
      command: 'business-hours <schedule>',
      describe: 'Show when a number of hours on a schedule, starting now, ends: GlideSchedule.add with its entries and holidays, run by the platform without a script',
      builder: (y) => y
        .positional('schedule', { type: 'string', describe: 'A cmn_schedule sys_id or exact name' })
        .option('hours', { type: 'number', demandOption: true, describe: 'Hours of schedule time to add, in whole minutes (7.5 is 7 hours 30 minutes)' }),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const hours = Number(argv.hours);
        durationString(hours);
        const schedule = await resolveSchedule(app.sdk, String(argv.schedule));
        const time = await readInstanceTime(app.sdk);
        const added = await addBusinessHours(app.sdk, schedule, hours);
        const endsUtc = added.ends_display && time.time_zone ? await convertZone(app.sdk, added.ends_display, time.time_zone, 'UTC') : null;
        const warnings = [...(time.warnings || []), ...(endsUtc ? [] : ['The end time could not be read as yyyy-MM-dd HH:mm:ss in a known zone; message has the platform\'s words.'])];
        app.ok({
          schedule, hours, duration: added.duration, starts_utc: time.utc, ends_utc: endsUtc, ends_display: added.ends_display, time_zone: time.time_zone,
          ...(!schedule.time_zone && { note: `The schedule names no time zone, so it runs in the session's zone (${time.time_zone || 'unknown'}).` }),
          message: added.message, ...(warnings.length && { warnings }),
          context: { instance_url: app.getEffectiveInstance(), evaluated_by: 'SLADefinitionAJAX (GlideAjax)', clock: 'instance' },
        }, { summary: `${hours} hour(s) on ${schedule.name} from ${time.utc} UTC end ${endsUtc ? `${endsUtc} UTC (${added.ends_display} in ${time.time_zone})` : `per the platform: ${added.message}`}` });
      }),
    }),
  };
}
