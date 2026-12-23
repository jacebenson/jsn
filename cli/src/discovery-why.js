// discovery runs why: what the records of a run say about the devices it missed. One address often has several history rows
// in a run, some with a CI and some without, so every row is reported and the summary is over all of them. A row is given
// a cause only when a record names that row; a pattern run nothing ties to a row is reported without one.
import { isIP } from 'node:net';
import { QUEUE_FIELDS, clip, decodeRow, describeAnswer, requestParameters, succeeded } from './discovery-answer.js';
import { malformed, nameArg, raw, read, relatedRows, shown } from './discovery-core.js';
import { DEVICE_FIELDS, describeDevice, resolveRun } from './discovery-runs.js';
import { decodeXml } from './commands/midservers.js';
import { errNotFoundHint } from './errors.js';

const HISTORY = 'discovery_device_history', HISTORY_ROWS = 100, PATTERN_RUNS = 10, LINKS = 100, WITH_CI = 1000, TOPIC = 'HorizontalDiscoveryProbe';
// Either can be too large to read in time, or closed to a user who may read runs: the rest is still an answer.
const OPTIONAL = { slow: true, denied: true };
const LOG_FIELDS = 'status,device_history,device_history.source,level,message,short_message,sensor,sys_created_on';
const ECC_FIELDS = 'agent_correlator,source,queue,topic,name,state,error_string,response_to,sys_created_on';
const RUNNING = ['Starting', 'Active'];
const LEVELS = { 1: 'warning', 2: 'error', 3: 'fatal' };
const list = values => values.join(', ');
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const event = ip => row => ({ sys_id: raw(row.sys_id), created: raw(row.sys_created_on), queue: raw(row.queue), topic: raw(row.topic), name: raw(row.name), ...(ip ? {} : { ip: raw(row.source) || null }), state: raw(row.state),
  ...(raw(row.error_string) ? { error: clip(raw(row.error_string)) } : {}) });

/** The newest pattern runs against one address in a run, decoded; one that cannot be read is said to be unread. */
async function patternRuns(sdk, related, run, ip) {
  const answers = await related.rows('patterns', 'ecc_queue', `agent_correlator=${run}^source=${ip}^topic=${TOPIC}^queue=input^ORDERBYDESCsys_created_on`, `agent_correlator,${QUEUE_FIELDS}`,
    row => raw(row.agent_correlator) === run && raw(row.source) === ip, { ...OPTIONAL, most: PATTERN_RUNS });
  if (!answers?.length) return answers;
  const asked = answers.map(row => raw(row.response_to)).filter(Boolean);
  const requests = asked.length ? await related.rows('pattern_requests', 'ecc_queue', `sys_idIN${asked.join(',')}`, QUEUE_FIELDS, row => asked.includes(raw(row.sys_id)), { ...OPTIONAL, most: PATTERN_RUNS }) ?? [] : [];
  const runs = await Promise.all(answers.map(async answer => {
    const request = requests.find(row => raw(row.sys_id) === raw(answer.response_to)) ?? null, parameters = requestParameters(request?.payload) ?? {};
    const about = { answer: raw(answer.sys_id), request: raw(answer.response_to) || null, pattern: parameters.pattern || parameters.patternId || null, created: raw(answer.sys_created_on) };
    try {
      const decoded = await decodeRow(sdk, answer), { status, message, items, failed_steps } = describeAnswer({ request, answer, decoded });
      return { ...about, status, ...(message ? { message } : {}), items, failed_steps, unread: decoded.unread };
    } catch (error) {
      if (error.code === 'midserver_probe_failed') return { ...about, status: 'DID NOT RUN', message: error.message, items: null, failed_steps: [] };
      related.warn(`Pattern answer ${about.answer} was not read: ${error.message}${/ attachment /.test(error.message) ? ". Discovery's sensors delete an attached answer once they have processed it." : ''}`);
      return { ...about, status: null, items: null, failed_steps: null };
    }
  }));
  // The probe splits a large answer over rows with one request between them, and not every part need carry the step log.
  return runs.map(({ unread, ...entry }) => {
    const parts = runs.filter(other => entry.request && other.request === entry.request);
    if (unread && !parts.some(other => other.failed_steps)) related.warn(`Pattern answer ${entry.answer}: steps not shown, ${unread}.`);
    return { ...entry, ...(parts.length > 1 ? { parts: parts.length } : {}) };
  });
}

const attribute = (tag, name) => tag.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1] ?? '';
const child = (xml, name) => xml.match(new RegExp(`<${name}>([^<]*)</${name}>`))?.[1] ?? '';

/** What this run's port scan (the Shazzam probe) got back from one address: null when it was not read, false when no row left says.
    The answer has a line for a port that is open or that refused. A port it asked for and has no line for sent nothing back, as when a firewall drops the traffic; only the request shows that one. */
async function portScan(related, run, ip) {
  const named = `ip_address="${ip}"`, answers = await related.rows('port_scan', 'ecc_queue', `agent_correlator=${run}^topic=Shazzam^queue=input^payloadLIKE${named}^ORDERBYDESCsys_created_on`, 'agent_correlator,response_to,payload',
    row => raw(row.agent_correlator) === run && raw(row.payload).includes(named), { ...OPTIONAL, most: 1 });
  if (!answers?.length) return answers && false;
  const asked = raw(answers[0].response_to), [request] = asked ? await related.rows('port_scan_request', 'ecc_queue', `sys_id=${asked}`, 'payload', row => raw(row.sys_id) === asked, { ...OPTIONAL, most: 1 }) ?? [] : [];
  const [, body = ''] = raw(answers[0].payload).split(/<result\s/).find(part => part.slice(0, part.indexOf('>')).includes(named))?.match(/>([^]*)/) ?? [];
  const ports = [...body.matchAll(/<scanner\s[^>]*>/g)].map(([tag]) => ({ port: `${attribute(tag, 'port')} ${attribute(tag, 'service')}`, result: attribute(tag, 'result') })).sort((a, b) => parseInt(a.port, 10) - parseInt(b.port, 10)), having = wanted => ports.filter(p => p.result === wanted).map(p => p.port);
  // A conditional port probe is sent only when another one asks for it, so having no line for it says nothing.
  const probes = [...decodeXml(raw(request?.payload).match(/<parameter name="port_probe_spec" value="([^"]*)"/)?.[1] ?? '').matchAll(/<portprobe>([^]*?)<\/portprobe>/g)].map(([, xml]) => xml);
  const sent = probes.filter(xml => child(xml, 'conditional') !== 'true').flatMap(xml => [...xml.matchAll(/<service>([^]*?)<\/service>/g)].map(([, service]) => `${child(service, 'port')} ${child(service, 'name')}`));
  return { answer: raw(answers[0].sys_id), open: having('open'), no_answer: probes.length ? sent.filter(port => !ports.some(p => p.port === port)) : null, refused: having('refused') };
}

/** Which history row each pattern run worked on, as the run's log records it: a log row holds both the ECC row and the device. */
async function tieToRows(related, run, devices, patterns) {
  if (!patterns?.length) return patterns;
  if (devices.length === 1) return patterns.map(p => ({ row: 1, ...p }));
  const ids = devices.map(d => d.sys_id), ecc = patterns.flatMap(p => [p.answer, p.request]).filter(Boolean);
  const links = await related.rows('pattern_links', 'discovery_log', `status=${run}^device_historyIN${ids.join(',')}^sensorIN${ecc.join(',')}^ORDERBYsys_created_on`, 'status,device_history,sensor',
    row => ids.includes(raw(row.device_history)) && ecc.includes(raw(row.sensor)), { ...OPTIONAL, most: LINKS }) ?? [];
  return patterns.map(p => {
    const rows = new Set(links.filter(row => [p.answer, p.request].includes(raw(row.sensor))).map(row => ids.indexOf(raw(row.device_history)) + 1));
    return { row: rows.size === 1 ? [...rows][0] : null, ...p };
  });
}

/** The pattern runs that did not succeed, one per request: an answer split over rows is one run, told by the part that has its steps. */
const failedRuns = patterns => [...Map.groupBy((patterns ?? []).filter(p => p.status && !succeeded(p.status)), p => p.request ?? p.answer).values()].map(parts => parts.find(p => p.failed_steps?.length) ?? parts[0]);
const failure = p => {
  // A parent ends as its child did and gives no reason, so the step that gives one says what happened.
  const step = p.failed_steps?.find(entry => entry.reason) ?? p.failed_steps?.[0];
  return step ? `"${step.name}": ${step.reason ?? step.status}` : p.message || p.status;
};
const place = d => ({ ...(d.row ? { row: d.row } : {}), sys_id: d.sys_id, ip: d.ip, ...(d.last_state ? { last_state: d.last_state } : {}) });

/** Everything the records say went wrong, a line and its evidence each. missed is every device row whose address got no CI, or every row without one when one address is asked about. */
function findings({ run, ip, devices, missed, anyDevice, logs, errors, patterns, unanswered, eccLeft, cut }) {
  const found = [], add = (code, evidence, explanation) => evidence.length && found.push({ code, explanation, evidence });
  const atLeast = cut('devices') ? 'at least ' : '', who = rows => ip ? `row${rows.length === 1 ? '' : 's'} ${list(rows.map(d => d.row))}` : `${atLeast}${plural(new Set(rows.map(d => d.ip)).size, 'address', 'addresses')}`;
  const running = RUNNING.includes(run.state), about = [{ sys_id: run.sys_id, number: run.number, state: run.state }], other = ip && devices?.some(d => d.ci) ? ' Another row of this address has a CI.' : '';
  if (running) add('still_running', about, `Still running: the run is ${run.state}, so what it has not reached yet is not a fault.`);
  if (run.state === 'Canceled') add('canceled', about, 'Canceled: the run was stopped before it finished.');
  if (anyDevice === false && !running) add('no_devices', about, 'No devices found: the run has no device history.');
  // ServiceNow's docs give the label, "IP addresses", and not the stored value.
  if (missed.length && /^ip/i.test(run.discover)) add('ip_scan_only', about, 'IP scan only: this run looks for IP addresses and updates no CIs, so an address without a class or a CI is not a fault.');
  const unclassified = missed.filter(d => !d.classified_as), noCi = missed.filter(d => d.classified_as), issues = (devices ?? []).filter(d => d.issues);
  add('not_classified', unclassified.map(place), `Not classified: ${who(unclassified)} got no class.${other}`);
  add('no_ci', noCi.map(d => ({ ...place(d), classified_as: d.classified_as })), `No CI: ${who(noCi)} got a class but no CI.${other}`);
  add('issues_recorded', issues.map(d => ({ ...place(d), issues: d.issues })), `Issues recorded: ${atLeast}${issues.reduce((sum, d) => sum + d.issues, 0)} on ${who(issues)}.`);
  const failed = failedRuns(patterns).map(p => ({ row: p.row, answer: p.answer, pattern: p.pattern, status: p.status, reason: failure(p) }));
  add('pattern_not_success', failed, `Pattern did not succeed: ${plural(failed.length, 'run')}${cut('patterns') ? ` in the newest ${PATTERN_RUNS} answers, and there are more` : ''}, the newest ${failed[0]?.reason}`);
  if (!running) add('pattern_not_answered', unanswered, `Not answered: ${plural(unanswered.length, 'pattern request')} the MID Server sent nothing back for.`);
  for (const [code, text, wanted] of [['log_error', 'error', log => log.level !== 'warning'], ['log_warning', 'warning', log => log.level === 'warning']]) {
    const rows = (logs ?? []).filter(wanted);
    add(code, rows, `Log ${text}s: ${rows.length}${cut('log') ? ' read, and the log has more' : ''}, such as "${rows[0]?.message}"`);
  }
  add('ecc_error', errors ?? [], `ECC Queue errors: ${errors?.length}${cut('ecc_errors') ? ' read, and the queue has more' : ''}, the first ${errors?.[0]?.topic}: ${errors?.[0]?.error ?? 'state error'}`);
  if (eccLeft === false && !running) add('no_ecc_rows', about, 'No ECC Queue rows are left for this run, so what its probes and patterns returned is unknown. The queue keeps rows for 7 days by default.');
  if (ip && eccLeft && !running) add('address_not_in_ecc', about, 'No ECC Queue row of this run names this address, though the run has others: no probe or pattern sent to it is on record.');
  return found;
}

/** What is known to have stopped one row: a pattern run or log entry recorded against that row, never one of another row. */
function cause(row, { patterns, logs }) {
  // The first entry of the worst level is what went wrong; the later ones say what was then skipped for it.
  const pattern = failedRuns(patterns).find(p => p.row === row), mine = (logs ?? []).filter(log => log.row === row), entry = mine.findLast(log => log.level === mine[0].level);
  return pattern ? { code: 'pattern_not_success', text: failure(pattern) } : entry ? { code: entry.level === 'warning' ? 'log_warning' : 'log_error', text: `"${entry.message}"` } : null;
}

/** What was not read: --limit bounds some lists, and the rest is out of its reach, so naming --limit for that would send a reader in circles. */
function leftOut({ truncated = [], ...rest }, run, ip) {
  const fixed = { patterns: `Only the newest ${PATTERN_RUNS} pattern answers were decoded. All: jsn records list --table ecc_queue --query "agent_correlator=${run.sys_id}^source=${ip}^topic=${TOPIC}^queue=input"`,
    port_scan: 'Only the newest port scan answer that names this address was read.',
    pattern_links: `Only the first ${LINKS} log entries that tie pattern runs to rows were read, so a run may have no row.`,
    addresses_with_a_ci: `Only the first ${WITH_CI} rows with a CI were read, so an address counted as missed may have one.`, ...(ip ? { devices: `Only the first ${HISTORY_ROWS} history rows of this address were read.` } : {}) };
  const limited = truncated.filter(key => !fixed[key]), unread = [...(ip ? [] : ['Pattern runs were not checked. They are read for one address, in its newest run: jsn discovery runs why <ip>']), ...truncated.map(key => fixed[key]).filter(Boolean)];
  return { ...(limited.length ? { truncated: limited } : {}), ...(unread.length ? { not_read: unread } : {}), ...rest };
}

export async function whyRun(sdk, input, { limit }) {
  const related = relatedRows(sdk, limit), text = nameArg(input, 'The run or IP address'), ip = isIP(text) ? text : null;
  let wanted = text;
  if (ip) {
    const [newest] = await read(sdk, HISTORY, `source=${ip}^statusISNOTEMPTY^ORDERBYDESCsys_created_on`, 'sys_id,status,source', 1);
    if (!newest) throw errNotFoundHint('Discovery device history', ip, 'No run here has a record of scanning that address; old runs are cleaned up. Runs: jsn discovery runs list');
    if (raw(newest.source) !== ip) throw malformed(`asked for the device history of ${ip}, got ${raw(newest.source)}`);
    wanted = raw(newest.status);
  }
  const run = await resolveRun(sdk, wanted), id = run.sys_id, here = ip ? `^source=${ip}` : '';
  const inRun = row => raw(row.status) === id && (!ip || raw(row.source) === ip), queued = row => raw(row.agent_correlator) === id && (!ip || raw(row.source) === ip);
  const rows = await related.rows('devices', HISTORY, `status=${id}${here}${ip ? '' : '^cmdb_ciISEMPTY^ORclassified_asISEMPTY^ORissues>0^ORDERBYsource'}^ORDERBYsys_created_on`, DEVICE_FIELDS, inRun, ip ? { most: HISTORY_ROWS } : {});
  if (ip && !rows?.length) throw malformed(`the run's history rows for ${ip} did not come back`);
  let devices = rows?.map((row, index) => ({ ...(ip ? { row: index + 1 } : {}), ...describeDevice(row) })) ?? null, anyDevice;
  if (!ip && devices) {
    // A run is judged by address too: a row without a CI is no miss when another row of its address has one.
    const addresses = [...new Set(devices.map(d => d.ip).filter(Boolean))];
    const done = addresses.length ? await related.rows('addresses_with_a_ci', HISTORY, `status=${id}^sourceIN${addresses.join(',')}^cmdb_ciISNOTEMPTY`, 'status,source,cmdb_ci', inRun, { most: WITH_CI }) : [];
    const has = new Set(done.map(row => raw(row.source)));
    devices = devices.map(d => !d.ci && has.has(d.ip) ? { ...d, ci_on_another_row: true } : d);
    anyDevice = devices.length > 0 || (await read(sdk, HISTORY, `status=${id}`, 'sys_id', 1)).length > 0;
  }
  const mine = devices?.map(d => d.sys_id) ?? [];
  const [logRows, errorRows, timeline, answers, ports] = await Promise.all([
    related.rows('log', 'discovery_log', `status=${id}${ip ? `^device_historyIN${mine.join(',')}` : ''}^levelIN1,2,3^ORDERBYDESClevel^ORDERBYDESCsys_created_on`, LOG_FIELDS, row => raw(row.status) === id && (!ip || mine.includes(raw(row.device_history))), OPTIONAL),
    related.rows('ecc_errors', 'ecc_queue', `agent_correlator=${id}${here}^state=error^ORerror_stringISNOTEMPTY^ORDERBYsys_created_on`, ECC_FIELDS, queued, OPTIONAL),
    ip ? related.rows('ecc', 'ecc_queue', `agent_correlator=${id}${here}^ORDERBYsys_created_on`, ECC_FIELDS, queued, OPTIONAL) : undefined,
    ip ? patternRuns(sdk, related, id, ip) : undefined,
    ip ? portScan(related, id, ip) : undefined,
  ]);
  // A cleaned-up queue reads the same as a run whose probes all worked, or as an address nothing was sent to, so the run is then asked for any row at all.
  const eccLeft = (ip ? timeline : errorRows)?.length === 0 ? await read(sdk, 'ecc_queue', `agent_correlator=${id}`, 'sys_id', 1).then(found => found.length > 0, error => { related.warn(`ecc_queue was not read: ${error.message}`); return null; }) : null;
  const answered = new Set([...(timeline ?? []).map(row => raw(row.response_to)), ...(answers ?? []).map(p => p.request)]);
  const unanswered = related.cut('ecc') ? [] : (timeline ?? []).filter(row => raw(row.queue) === 'output' && raw(row.topic) === TOPIC && raw(row.state) !== 'error' && !answered.has(raw(row.sys_id))).map(event(ip));
  const patterns = ip ? await tieToRows(related, id, devices, answers) : undefined;
  const logs = logRows?.map(row => ({ ...(ip ? { row: mine.indexOf(raw(row.device_history)) + 1 } : { ip: raw(row['device_history.source']) || null }), sys_id: raw(row.sys_id), level: LEVELS[raw(row.level)] ?? raw(row.level),
    message: clip(shown(row.message) || shown(row.short_message)), created: raw(row.sys_created_on) })) ?? null;
  const missed = (devices ?? []).filter(d => !d.ci && !d.ci_on_another_row), kept = (devices ?? []).filter(d => d.ci), running = RUNNING.includes(run.state) ? ' so far' : '';
  const cut = related.cut('devices') ? 'at least ' : '';
  const summary = !devices ? 'The device history was not read.' : ip
    ? `${kept.length ? `CI ${list([...new Set(kept.map(d => d.ci.name ?? d.ci.sys_id))])} from row${kept.length === 1 ? '' : 's'} ${list(kept.map(d => d.row))}` : `no CI from any of ${plural(devices.length, 'row')}`}${kept.length && missed.length ? `; ${cut}${plural(missed.length, 'row')} ended without a CI` : ''}${running}`
    : `${anyDevice ? `${cut}${plural(new Set(missed.map(d => d.ip)).size, 'address', 'addresses')} without a CI on any row` : 'no devices'}${running}`;
  if (ip) devices = devices.map(d => ({ ...d, ...(!d.ci && cause(d.row, { patterns, logs }) ? { cause: cause(d.row, { patterns, logs }) } : {}) }));
  return { run, ...(ip ? { ip } : {}), summary, ...(ip ? { devices, ports } : {}), findings: findings({ run, ip, devices, missed, anyDevice, logs, errors: errorRows?.map(event(ip)) ?? null, patterns, unanswered, eccLeft, cut: related.cut }),
    ...(ip ? { patterns, ecc: timeline?.map(event(ip)) ?? null } : {}), ...leftOut(related.notes(), run, ip) };
}
