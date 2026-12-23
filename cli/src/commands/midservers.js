import { midserversCmdDefinition } from '../command-families.js';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { input, password as passwordPrompt, select, confirm } from '../prompts.js';
import { confirmDelete, CONFIRM_FLAG, isConfirmed, buildRerunCommand, formatRecordForDisplay, getStringField, interactiveList, canPrompt, assertSafeExactMatch, lookaheadLimit, cutList, parseFieldPairs } from '../helpers.js';
import { AppError, errConfirmationRequired } from '../errors.js';
import { prepareRemoteMidServer, installRemoteMidServer, startRemoteMidServer, stopRemoteMidServer, logsRemoteMidServer, followRemoteMidServer, removeRemoteMidServer } from '../midserver-remote.js';
import { prepareWindowsRemoteMidServer, installWindowsRemoteMidServer, startWindowsRemoteMidServer, stopWindowsRemoteMidServer, logsWindowsRemoteMidServer, removeWindowsRemoteMidServer } from '../midserver-windows-remote.js';
import { prepareLinuxRemoteMidServer, installLinuxRemoteMidServer, startLinuxRemoteMidServer, stopLinuxRemoteMidServer, logsLinuxRemoteMidServer, removeLinuxRemoteMidServer } from '../midserver-linux-remote.js';
import { downloadRemoteMidRecipe } from '../midserver-remote-recipe.js';
import { FormatAuto, FormatJSON } from '../output.js';
import { clip } from '../out-file.js';
import { resolveRecord, unwrapSysId } from '../resolve-record.js';
import { detectDocker, defaultRun, installDockerMidServer, midInstallDirectory, normalizeMidName, validateMidCredentials } from '../midserver-install.js';
import { detectDirectPlatform, followDirectLog, installDirectMidServer, readDirectInstallation, removeDirectInstallation, resolveDirectLogFile, runDirectInstallation } from '../midserver-direct.js';
import { buildInputErrorQuery, buildWaitingQuery, formatQueueReport, midNameFromAgent, parseOlderThan, parseQueueGroups, routingAgentForName, sortQueueRows, summarizeAgents, totalCounts, validateLimit, DEFAULT_LIMIT, OLDEST_FIELDS, DEFAULT_OLDER_THAN } from '../midserver-queue.js';
import { errUsage } from '../errors.js';

import { diagnoseMidAccount, validateMidInstallDirectory } from '../midserver-setup.js';
import { assertMidInstallationLocationAvailable, registerMidInstallationDirectory, resolveMidInstallationDirectory, forgetMidInstallationDirectory, retireMidReceipt } from '../midserver-locations.js';
const AGENT_TABLE = 'ecc_agent';
const QUEUE_TABLE = 'ecc_queue';
const LIST_FIELDS = ['sys_id', 'name', 'status', 'host_name', 'ip_address', 'version', 'validated', 'last_heartbeat', 'sys_updated_on'];
const DEFAULT_TIMEOUT = 120000;
const DEFAULT_INTERVAL = 2000;
// The name a Discovery instance showed, and the name the platform's own RESTECCResponse reads.
const ATTACHED_ANSWER = ['ecc_queue.xml', 'payload'];
// shortcut: an answer is held in memory and printed whole, so a larger one is refused with a download hint; raise it if real answers need more.
const ATTACHMENT_MARKER = /^(?:<\?xml[^>]*\?>\s*)?<see_attachment\s*\/>$/i;
const MAX_ATTACHED_ANSWER_BYTES = 10 * 1024 * 1024;
// The most of an answer's stdout, stderr or error text a short reply carries, so that all three still fit in 1 KB.
const SHORT_TEXT = 150;



function agentName(record) {
  const name = getStringField(record, 'name');
  return `mid.server.${name}`;
}

function queueValue(value) {
  return value && typeof value === 'object' ? (value.value || value.display_value || '') : String(value || '');
}

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll("'", '&apos;')
    // A literal line break in an attribute reaches the MID Server as a space.
    .replace(/[\t\n\r]/g, char => `&#${char.charCodeAt(0)};`);
}

export function buildCommandPayload(command, parameters = {}) {
  const entries = Object.entries({ ...(command && { name: command }), ...parameters });
  return `<parameters>${entries.map(([name, value]) => `<parameter name="${escapeXml(name)}" value="${escapeXml(value)}"/>`).join('')}</parameters>`;
}

function decodeXml(value) {
  return String(value || '')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replace(/&#(?:x([\da-f]{1,5})|(\d{1,6}));/gi, (_, hex, digits) => String.fromCodePoint(hex ? parseInt(hex, 16) : Number(digits)))
    .replaceAll('&amp;', '&');
}

export function parseCommandResult(payload) {
  if (!payload) return { stdout: '', stderr: '' };
  const result = payload.match(/<result\b[^>]*>([\s\S]*?)<\/result>/i)?.[1] || payload;
  const stdout = result.match(/<stdout\b[^>]*>([\s\S]*?)<\/stdout>/i)?.[1] || '';
  const stderr = result.match(/<stderr\b[^>]*>([\s\S]*?)<\/stderr>/i)?.[1] || '';
  return { stdout: decodeXml(stdout), stderr: decodeXml(stderr) };
}

// The row's error_string and state also record that the instance failed to process a good answer, such as "No sensors defined".
function probeOutcome(response) {
  const payload = queueValue(response.payload).trim();
  const processing = queueValue(response.error_string) || (queueValue(response.state) === 'error' ? 'ECC Queue state is error' : '');
  const attribute = decodeXml(payload.match(/<results?\b[^>]*\serror="([^"]+)"/i)?.[1]);
  const answered = payload.match(/<result\b[^>]*>([\s\S]*?)<\/result>/i)?.[1].trim();
  const failure = attribute || (answered ? '' : processing);
  const unread = !payload ? 'its answer has no payload' : '';
  return { failure, unread, processing };
}

// A payload too large for its row is stored as an attachment on it, with <see_attachment/> left in its place.
async function readQueueAttachment(sdk, rowSysId, hint, { what = "The MID Server's answer", row = 'ECC input', gone } = {}) {
  const params = new URLSearchParams({ sysparm_query: `table_name=${QUEUE_TABLE}^table_sys_id=${rowSysId}^file_nameIN${ATTACHED_ANSWER}`, sysparm_limit: '1' });
  const reply = await sdk.request(`${sdk.baseURL}/api/now/attachment?${params}`, { method: 'GET' });
  if (!Array.isArray(reply?.result)) throw new AppError('malformed_response', `ServiceNow returned no attachment list for ${row} ${rowSysId}`, hint);
  const [attachment] = reply.result;
  if (!attachment) throw new AppError('midserver_result_unread', `${what} is in an attachment, but ${row} ${rowSysId} has no ${ATTACHED_ANSWER.join(' or ')} attachment this user can read`, [hint, gone].filter(Boolean).join('\n'));
  const id = getStringField(attachment, 'sys_id'), name = getStringField(attachment, 'file_name');
  if (!/^[0-9a-f]{32}$/.test(id) || getStringField(attachment, 'table_sys_id') !== rowSysId || !ATTACHED_ANSWER.includes(name)) {
    throw new AppError('malformed_response', `ServiceNow returned another record's attachment for ${row} ${rowSysId}`, hint);
  }
  const tooLarge = () => new AppError('midserver_result_too_large', `${what} is a ${name} attachment over the ${MAX_ATTACHED_ANSWER_BYTES}-byte limit`, `Save it with: jsn attachments download ${id} --out ${name}`);
  if (Number(getStringField(attachment, 'size_bytes')) > MAX_ATTACHED_ANSWER_BYTES) throw tooLarge();
  const bytes = await sdk.getAttachment(id, { maxBytes: MAX_ATTACHED_ANSWER_BYTES });
  if (bytes.length > MAX_ATTACHED_ANSWER_BYTES) throw tooLarge();
  return { name, text: bytes.toString('utf8') };
}

async function readAttachedAnswer(sdk, inputSysId, hint, skipSensor) {
  // Discovery sensors delete an input's attachments once they have processed it.
  const { name, text } = await readQueueAttachment(sdk, inputSysId, hint, { gone: !skipSensor && 'Sensors may have processed the answer and deleted its attachment. A run with --skip-sensor keeps the next answer, and queues the probe again.' });
  // A cut-off file would otherwise parse as an empty answer.
  if (!/<result\b[^>]*>[\s\S]*?<\/result>|<results?\b[^>]*\serror="/i.test(text)) throw new AppError('malformed_response', `The ${name} attachment on ECC input ${inputSysId} holds no complete <result> element`, hint);
  return text;
}

async function readOutputRow(sdk, sysId) {
  const [row] = await sdk.list(QUEUE_TABLE, new URLSearchParams({ sysparm_query: `sys_id=${sysId}^queue=output`, sysparm_limit: '1', sysparm_display_value: 'false', sysparm_fields: 'sys_id,agent,topic,name,source,payload' }));
  if (!row || unwrapSysId(row) !== sysId) throw new AppError('not_found', `No ECC output row ${sysId}`, 'Copy the sys_id of an ecc_queue row whose queue is output');
  return row;
}

// --from copies an earlier output row exactly, so a payload that is more than name and value parameters is refused, not cut down.
async function readEarlierOutput(sdk, sysId) {
  const row = await readOutputRow(sdk, sysId);
  // The platform builds payloads with XMLDocument, whose text starts with an XML declaration.
  const body = queueValue(row.payload).trim().replace(/^<\?xml[^>]*\?>\s*/, '').match(/^<parameters\/>$|^<parameters>([\s\S]*)<\/parameters>$/);
  const parameters = {};
  const rest = (body?.[1] || '').replace(/<parameter\s+name="([^"]*)"\s+value="([^"]*)"\s*\/>/g, (_, name, value) => { parameters[decodeXml(name)] = decodeXml(value); return ''; });
  if (!body || rest.trim()) throw errUsage(`ECC output row ${sysId} holds more than name and value parameters, so --from cannot copy it exactly`);
  return { agent: queueValue(row.agent), topic: queueValue(row.topic), name: queueValue(row.name), source: queueValue(row.source), parameters };
}

// A probe's answer is often kilobytes of pattern XML, and whatever ran jsn reads a piped reply whole. Text that does not fit is
// left out and its size given, because cut-off stdout would read as the command's own.
function shortAnswer({ payload, url, ...data }) {
  for (const key of ['stdout', 'stderr']) if (data[key].length > SHORT_TEXT) { data[`${key}_bytes`] = Buffer.byteLength(data[key]); delete data[key]; }
  return { ...data, error: clip(data.error, SHORT_TEXT), payload_bytes: Buffer.byteLength(payload), url };
}

// Shared by execute and result: reads an attached answer, refuses a failed or empty one, and reports the compact result.
async function reportAnswer(app, argv, { midServer, topic, source, outputSysId, response, skipSensor }) {
  const responseSysId = unwrapSysId(response);
  const responseURL = responseSysId
    ? new URL(`/ecc_queue.do?sys_id=${encodeURIComponent(responseSysId)}`, app.getEffectiveInstance()).href
    : '';
  const attached = ATTACHMENT_MARKER.test(queueValue(response.payload).trim());
  if (attached) {
    response = { ...response, payload: await readAttachedAnswer(app.sdk, responseSysId, responseURL && `ECC input: ${responseURL}`, skipSensor) };
  }
  const payload = queueValue(response.payload);
  const result = parseCommandResult(payload);
  const { failure, unread, processing } = probeOutcome(response);
  if (failure) {
    throw new AppError('midserver_probe_failed', [`MID Server ${topic} probe failed: ${failure}`, result.stdout, result.stderr].filter(Boolean).join('\n'),
      responseURL && `ECC ${responseSysId === outputSysId ? 'output' : 'input'}: ${responseURL}`);
  }
  if (unread) throw new AppError('midserver_result_unread', `MID Server ${topic} probe answered, but ${unread}${processing && ` (instance error: ${processing})`}`, responseURL && `ECC input: ${responseURL}`);
  const summary = `${topic === 'Command' ? 'Executed command' : `Ran ${topic} probe`} on MID Server '${midServer}'`;
  const lines = [summary, '', argv.full ? payload : result.stdout || (topic === 'Command' ? '(no stdout)' : `Payload: ${Buffer.byteLength(payload)} bytes, not shown; --full prints it, --json --out <file> saves it`)];
  if (processing) lines.push('', `Instance could not process the result: ${processing}${skipSensor ? '' : ' (--skip-sensor keeps sensors off it)'}`);
  if (skipSensor) lines.push('', 'Sensors: asked to skip this result (skip_sensor=true)');
  if (result.stderr) lines.push('', 'stderr:', result.stderr);
  if (responseURL) lines.push('', `ECC input: ${responseURL}`);
  const data = {
    mid_server: midServer,
    topic,
    source: source || '',
    output_sys_id: outputSysId,
    input_sys_id: responseSysId,
    state: queueValue(response.state),
    error: processing,
    stdout: result.stdout,
    stderr: result.stderr,
    payload,
    url: responseURL,
  };
  // Piped with no format option. The notice names result, which only reads: execute --out would run the probe again.
  // An attached answer that sensors may delete is sent whole, because this read can be the only one that finds it.
  if (topic !== 'Command' && (!attached || skipSensor) && app.output.getFormat() === FormatAuto && app.output.effectiveFormat() === FormatJSON && !app.output.wantsAll()) {
    return app.ok(shortAnswer(data), { summary, notice: `Whole answer: ${buildRerunCommand(argv, { rerun: `jsn midservers result ${outputSysId} --out <file>` })}` });
  }
  // The text view stays out of the JSON envelope.
  Object.defineProperty(data, '_formatted', { value: `${lines.join('\n')}\n`, enumerable: false });
  app.ok(data, { summary });
}

async function waitForCommandResult(sdk, outputSysId, timeoutMs, intervalMs) {
  const started = Date.now();
  // The last sleep ends at the deadline, and one more read follows it whatever the timer's jitter.
  for (let last = false; ;) {
    const params = new URLSearchParams({
      sysparm_query: `sys_id=${outputSysId}^NQresponse_to=${outputSysId}^queue=input`,
      sysparm_limit: '2',
      sysparm_display_value: 'false',
      sysparm_fields: 'sys_id,state,error_string,payload,name,topic,queue,agent,created_on,processed',
    });
    const records = await sdk.list(QUEUE_TABLE, params);
    const answer = records.find(record => unwrapSysId(record) !== outputSysId);
    if (answer) return answer;
    // A MID that cannot run the topic marks the output row and sends no answer.
    const refused = records.find(record => queueValue(record.state) === 'error');
    if (refused) return refused;
    const left = timeoutMs - (Date.now() - started);
    if (last || left <= 0) break;
    last = left <= intervalMs;
    await new Promise(resolve => setTimeout(resolve, Math.min(intervalMs, left)));
  }
  const error = new Error(`Timed out waiting for MID Server response to ECC Queue record ${outputSysId}`);
  error.code = 'midserver_timeout';
  throw error;
}

async function resolveMidServer(sdk, identifier, { partial } = {}) {
  try {
    return await resolveRecord(sdk, {
      table: AGENT_TABLE,
      identifier,
      matchField: 'name',
      resource: 'MID Server',
      partial,
    });
  } catch (error) {
    if (error.code !== 'not_found' || identifier.startsWith('mid.server.')) throw error;
    return resolveRecord(sdk, {
      table: AGENT_TABLE,
      identifier: `mid.server.${identifier}`,
      matchField: 'name',
      resource: 'MID Server',
      partial,
    });
  }
}

async function showMidDiagnostics(app, argv, kind) {
  app.requireInstance();
  let mid;
  if (argv.identifier) {
    mid = await resolveMidServer(app.sdk, argv.identifier);
  } else {
    if (!canPrompt() || app.output.getFormat() !== FormatAuto) {
      throw new Error('An identifier is required outside an interactive terminal');
    }
    mid = await interactiveList({
      app, table: AGENT_TABLE, singular: 'MID Server', columns: LIST_FIELDS,
      limit: 50, labelField: 'name', message: `Select a MID Server for ${kind}`,
      formatLabel: record => `${getStringField(record, 'name')} [${getStringField(record, 'status')}]`,
    });
    if (!mid) return;
  }
  const name = getStringField(mid, 'name');
  const sysId = unwrapSysId(mid);
  assertSafeExactMatch(name);
  assertSafeExactMatch(sysId);
  const issues = kind === 'issues';
  const table = issues ? 'ecc_agent_issue' : 'mid_server_event';
  const columns = issues
    ? ['sys_id', 'state', 'source', 'message', 'last_detected']
    : ['sys_id', 'event', 'source', 'message', 'sys_created_on'];
  const query = issues
    ? `mid_server=${sysId}${argv.all ? '' : '^state!=resolved'}^ORDERBYDESClast_detected`
    : `agent=${name}^ORDERBYDESCsys_created_on`;
  const limit = argv.limit ?? 50;
  const offset = argv.offset ?? 0;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000 || !Number.isInteger(offset) || offset < 0) {
    throw new Error('Use --limit between 1 and 1000 and a nonnegative --offset');
  }
  const { records, cut, more } = cutList(await app.sdk.list(table, new URLSearchParams({
    sysparm_query: query, sysparm_fields: columns.join(','), sysparm_display_value: 'all',
    sysparm_limit: String(lookaheadLimit(limit)), sysparm_offset: String(offset),
  })), limit);
  const instanceURL = app.getEffectiveInstance();
  const url = new URL(`/${table}_list.do`, instanceURL);
  url.searchParams.set('sysparm_query', query);
  const rows = records.map(record => ({
    ...record,
    url: new URL(`/${table}.do?sys_id=${encodeURIComponent(unwrapSysId(record))}`, instanceURL).href,
  }));
  const label = issues ? (argv.all ? 'issues' : 'unresolved issues') : 'lifecycle events';
  const warnings = more ? [`More ${label} exist; use --offset ${offset + limit} for the next page.`] : undefined;
  const summary = rows.length
    ? `Showing ${rows.length} ${label} for MID Server '${name}' (offset ${offset})${more}`
    : `No ${label} returned for MID Server '${name}' (offset ${offset})`;
  const lines = [summary, ''];
  for (const record of rows) {
    lines.push(`${getStringField(record, issues ? 'last_detected' : 'sys_created_on')}  ${getStringField(record, issues ? 'state' : 'event')}`);
    const source = getStringField(record, 'source');
    const message = getStringField(record, 'message');
    if (source) lines.push(`  ${source}`);
    if (message) lines.push(`  ${message}`);
    lines.push(`  ${record.url}`, '');
  }
  if (warnings) lines.push(...warnings, '');
  lines.push(`View in ServiceNow: ${url.href}`);
  app.ok({
    mid_server: name, sys_id: sysId, table, count: rows.length, records: rows,
    pagination: { limit, offset, ...cut.pagination }, ...(warnings && { warnings }), url: url.href, context: { instance_url: instanceURL },
    _formatted: `${lines.join('\n')}\n`,
  }, { summary });
}

function midDiagnosticsCommand(kind, wrap) {
  return {
    command: `${kind} [identifier]`,
    describe: kind === 'issues' ? 'Show MID Server issues (unresolved by default)' : 'Show MID Server lifecycle history',
    builder: b => {
      b.option('limit', { alias: 'l', type: 'number', default: 50, describe: 'Max records (1-1000)' })
        .option('offset', { type: 'number', default: 0, describe: 'Result offset' });
      if (kind === 'issues') b.option('all', { type: 'boolean', default: false, describe: 'Include resolved issues' });
      return b;
    },
    handler: wrap(async (argv, app) => showMidDiagnostics(app, argv, kind)),
  };
}

// Progress for long, otherwise-silent direct-install phases. Human terminals
// only, and on stderr, so the stdout envelope and --json output stay clean.
export function directProgress(app) {
  const human = app.output?.getFormat() === FormatAuto && (canPrompt() || process.stderr.isTTY === true);
  if (!human) return () => {};
  const mib = bytes => (Number(bytes || 0) / (1024 * 1024)).toFixed(0);
  return event => {
    if (event.phase === 'download-start') {
      process.stderr.write(`Downloading the official MID ZIP from ServiceNow (about 532 MiB).\n  ${event.archiveURL}\n`);
    } else if (event.phase === 'download') {
      const percent = event.total ? ` (${Math.floor((event.received / event.total) * 100)}%)` : '';
      process.stderr.write(`\r  ${mib(event.received)} MiB${percent} downloaded...`);
      if (event.done) process.stderr.write('\n');
    } else if (event.phase === 'extract-start') {
      process.stderr.write(`Extracting ${event.entries} files into ${event.installDir}...\n`);
    } else if (event.phase === 'extract-done') {
      process.stderr.write('Extraction complete. Configuring the MID Server...\n');
    }
  };
}

// A registration wait is minutes of silence otherwise; report elapsed progress.
export function registrationProgress(app, timeoutMs) {
  const human = app.output?.getFormat() === FormatAuto && (canPrompt() || process.stderr.isTTY === true);
  if (!human) return undefined;
  const seconds = Math.round(timeoutMs / 1000);
  let lastReport = 0;
  return elapsedMs => {
    if (elapsedMs - lastReport < 15000) return;
    lastReport = elapsedMs;
    process.stderr.write(`Waiting for ServiceNow to register the MID Server... ${Math.round(elapsedMs / 1000)}s of ${seconds}s\n`);
  };
}

async function listAgents(app, argv) {
  const columns = argv.columns
    ? [...new Set(argv.columns.split(',').map(column => column.trim()).filter(Boolean))]
    : LIST_FIELDS;
  const query = argv.query || '';

  if (canPrompt() && app.output.getFormat() === FormatAuto && !query) {
    const picked = await interactiveList({
      app,
      table: AGENT_TABLE,
      singular: 'MID Server',
      columns,
      limit: argv.limit,
      labelField: 'name',
      message: 'Select a MID Server',
      formatLabel: (record) => {
        const name = getStringField(record, 'name') || getStringField(record, 'sys_id');
        const status = getStringField(record, 'status');
        return status ? `${name} [${status}]` : name;
      },
    });
    if (picked === undefined || picked === null) return;
    picked._context = { instance_url: app.getEffectiveInstance(), table: AGENT_TABLE };
    app.ok(picked, {
      summary: `MID Server: ${getStringField(picked, 'name') || getStringField(picked, 'sys_id')}`,
      breadcrumbs: [{ action: 'list', cmd: 'jsn midservers list', description: 'Back to all MID Servers' }],
    });
    return;
  }

  const params = new URLSearchParams({
    sysparm_limit: String(lookaheadLimit(argv.limit)),
    sysparm_display_value: 'all',
    sysparm_fields: ['sys_id', ...columns.filter(column => column !== 'sys_id')].join(','),
    sysparm_query: query ? `${query}^ORDERBYDESCsys_updated_on` : 'ORDERBYname',
  });
  const { records, cut, more } = cutList(await app.sdk.list(AGENT_TABLE, params), argv.limit);
  app.ok({
    table: AGENT_TABLE,
    count: records.length,
    columns,
    ...cut,
    records: records.map(record => formatRecordForDisplay(record, columns)),
    context: { instance_url: app.getEffectiveInstance() },
  }, { summary: `${records.length} MID Server(s)${more}` });
}

export function assertMidServerUp(record) {
  const name = getStringField(record, 'name') || getStringField(record, 'sys_id') || 'MID Server';
  const status = getStringField(record, 'status');
  if (status.toLowerCase() !== 'up') {
    const error = new Error(`MID Server '${name}' is not Up (status: ${status || 'unknown'}). Start or install it before executing a command.`);
    error.code = 'midserver_not_up';
    throw error;
  }
}

export function assertMidServerReady(record) {
  assertMidServerUp(record);
  const name = getStringField(record, 'name') || getStringField(record, 'sys_id') || 'MID Server';
  const validated = queueValue(record.validated).toLowerCase();
  if (validated !== 'true') {
    const error = new Error(`MID Server '${name}' is not validated yet (validation: ${validated || 'unknown'}). Use the manual Validate action in ServiceNow before executing a command.`);
    error.code = 'midserver_not_validated';
    throw error;
  }
}

export async function chooseMidInstallDirectory(app, argv, name, { prompt = input, interactive = canPrompt() && app.output.getFormat() === FormatAuto, homeDirectory } = {}) {
  const proposed = argv.directory || midInstallDirectory(app.getEffectiveInstance(), name);
  const directory = interactive ? await prompt({ message: argv.ssh ? 'Local remote-ownership metadata directory:' : 'MID installation directory:', default: proposed, validate: candidate => { try { validateMidInstallDirectory(candidate); return true; } catch (error) { return error.message; } } }) : proposed;
  const resolved = validateMidInstallDirectory(directory);
  assertMidInstallationLocationAvailable(app.getEffectiveInstance(), name, resolved, { target: argv.ssh || '', homeDirectory });
  process.stderr.write(`${argv.ssh ? 'Local MID ownership metadata' : 'MID installation'} directory: ${resolved}\n`);
  return resolved;
}

async function promptMidCredentials(app, argv) {
  if (argv.passwordStdin) {
    if (!argv.username) throw new Error('--password-stdin requires --username');
    const password = fs.readFileSync(0, 'utf8').replace(/\r?\n$/, '');
    if (!password || Buffer.byteLength(password) > 65536 || password.includes('\0')) throw new Error('Invalid password input');
    const validation = await validateMidCredentials(app.getEffectiveInstance(), argv.username, password);
    return { username: argv.username, password, releaseName: validation.releaseName };
  }
  if (!canPrompt()) throw new Error('MID Server installation is interactive. Run it from a terminal.');
  let username = argv.username || '';
  while (true) {
    username = username || (await input({
      message: 'MID Server username:',
      validate: value => value.trim() ? true : 'Username is required',
    })).trim();
    const password = await passwordPrompt({
      message: 'MID Server password:',
      mask: '*',
      validate: value => value ? true : 'Password is required',
    });
    try {
      const validation = await validateMidCredentials(app.getEffectiveInstance(), username, password);
      return { username, password, releaseName: validation.releaseName };
    } catch (error) {
      await input({ message: `${error.message}. Press Enter to retry or Esc to cancel:` });
      username = argv.username || '';
    }
  }
}

export async function waitForMidServerUp(app, name, timeoutMs, intervalMs, onWait) {
  const started = Date.now();
  const fullName = name;
  while (Date.now() - started <= timeoutMs) {
    onWait?.(Date.now() - started);
    const params = new URLSearchParams({
      sysparm_query: `name=${fullName}`,
      sysparm_limit: '1',
      sysparm_display_value: 'all',
      sysparm_fields: 'sys_id,name,status,validated,host_name,version,last_heartbeat',
    });
    const records = await app.sdk.list(AGENT_TABLE, params);
    if (records[0] && getStringField(records[0], 'status').toLowerCase() === 'up') return records[0];
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error(`MID Server '${fullName}' did not report Up within ${timeoutMs}ms`);
}

function removeLocalMidServer(instanceURL, name, directory) {
  const direct = readDirectInstallation(instanceURL, name, directory);
  if (direct) { removeDirectInstallation(direct); return true; }
  const installDir = directory || midInstallDirectory(instanceURL, name);
  const composePath = path.join(installDir, 'docker-compose.yaml');
  const envPath = path.join(installDir, '.env');
  if (!fs.existsSync(composePath)) {
    if (fs.existsSync(path.join(installDir, 'agent'))) throw new Error('Native MID directory exists without trustworthy ownership metadata; refusing removal');
    return false;
  }
  const composeArgs = ['compose', ...(fs.existsSync(envPath) ? ['--env-file', envPath] : []), '-f', composePath, 'down'];
  try {
    defaultRun('docker', composeArgs, { cwd: installDir });
  } catch {
    defaultRun('sudo', ['systemctl', 'start', 'docker']);
    defaultRun('sudo', ['docker', ...composeArgs], { cwd: installDir });
  }
  try {
    fs.rmSync(installDir, { recursive: true, force: true });
  } catch {
    defaultRun('sudo', ['rm', '-rf', '--', installDir]);
  }
  return true;
}

function remoteReceipt(app, argv, name) {
  const directory = resolveMidInstallationDirectory(app.getEffectiveInstance(), name, { directory: argv.directory, target: argv.ssh || '' });
  const file = ['.jsn-mid-windows-remote.json', '.jsn-mid-linux-remote.json', '.jsn-mid-remote.json'].find(name => fs.existsSync(path.join(directory, name)));
  if (!file) throw new Error('No owned remote MID metadata found');
  const metadata = JSON.parse(fs.readFileSync(path.join(directory, file), 'utf8'));
  if (metadata.target !== argv.ssh || metadata.instanceURL !== app.getEffectiveInstance().replace(/\/$/, '') || metadata.name !== name) {
    throw new Error('Remote MID target, instance or name does not match owned local metadata');
  }
  return { directory, metadata };
}
const remoteDirectory = (app, argv, name) => remoteReceipt(app, argv, name).directory;

function nativeRemote(directory) {
  if (fs.existsSync(path.join(directory, '.jsn-mid-windows-remote.json'))) return { start: startWindowsRemoteMidServer, stop: stopWindowsRemoteMidServer, logs: logsWindowsRemoteMidServer, remove: removeWindowsRemoteMidServer };
  if (fs.existsSync(path.join(directory, '.jsn-mid-linux-remote.json'))) return { start: startLinuxRemoteMidServer, stop: stopLinuxRemoteMidServer, logs: logsLinuxRemoteMidServer, remove: removeLinuxRemoteMidServer };
  return null;
}

async function showMidServerLogs(app, identifier, argv) {
  if (argv.ssh) {
    const directory = remoteDirectory(app, argv, identifier);
    if (argv.follow && nativeRemote(directory)) throw new Error('Remote native logs currently support bounded --tail only');
    if (argv.follow) return followRemoteMidServer({ directory, tail: argv.tail });
    const text = (nativeRemote(directory)?.logs || logsRemoteMidServer)({ directory, tail: argv.tail });
    return app.ok({ target: argv.ssh, text, _formatted: text }, { summary: 'Remote MID logs' });
  }
  const installDir = resolveMidInstallationDirectory(app.getEffectiveInstance(), identifier, { directory: argv.directory });
  const direct = readDirectInstallation(app.getEffectiveInstance(), identifier, installDir);
  if (direct) {
    if (!Number.isInteger(argv.tail) || argv.tail < 1 || argv.tail > 10000) throw new Error('Use --tail between 1 and 10000');
    const logfile = resolveDirectLogFile(installDir);
    if (!logfile) throw new Error('No MID agent log yet; the installation may only be prepared');
    const stat = fs.lstatSync(logfile);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Untrusted MID log path');
    const fd = fs.openSync(logfile, 'r');
    let text;
    try {
      const length = Math.min(stat.size, 1024 * 1024);
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, stat.size - length);
      const all = buffer.toString('utf8').split('\n');
      if (all.length && all[all.length - 1] === '') all.pop();
      text = all.slice(-argv.tail).join('\n');
    } finally { fs.closeSync(fd); }
    if (argv.follow) {
      // Following streams new lines directly; the JSON envelope would be unreachable.
      process.stdout.write(`Tailing ${logfile} (Ctrl+C to stop)\n${text}\n`);
      return followDirectLog(installDir);
    }
    app.ok({ installation: 'direct', logfile, text, _formatted: `${text}\n` }, { summary: 'Local MID agent log (last 1 MiB maximum)' });
    return;
  }
  const composePath = path.join(installDir, 'docker-compose.yaml');
  const envPath = path.join(installDir, '.env');
  if (!fs.existsSync(composePath)) throw new Error(`No local Compose installation found for MID Server '${identifier}'`);
  const args = ['compose', ...(fs.existsSync(envPath) ? ['--env-file', envPath] : []), '-f', composePath, 'logs', '--tail', String(argv.tail)];
  if (argv.follow) args.push('--follow');
  try {
    defaultRun('docker', args, { cwd: installDir });
  } catch {
    defaultRun('sudo', ['systemctl', 'start', 'docker']);
    defaultRun('sudo', ['docker', ...args], { cwd: installDir });
  }
}

const QUEUE_AGENT_FIELDS = ['sys_id', 'name', 'status', 'validated', 'host_name'];

// Encoded-query values built from provider data still must not change query
// semantics. A value we cannot prove safe is reported as unknown, not queried.
function safeQueryValue(value) {
  return typeof value === 'string' && value.length > 0 && !/[,^=<>~!*]/.test(value);
}

async function readWaitingGroups(app, query) {
  try {
    return { groups: parseQueueGroups(await app.sdk.aggregate(QUEUE_TABLE, { query, groupBy: ['agent', 'topic'], count: true })), topics: true };
  } catch (error) {
    // Older or narrowed providers may not expose `topic`; the direction and
    // state fields are the contract, so retry by agent only and mark topics
    // unavailable rather than failing the whole view.
    try {
      return { groups: parseQueueGroups(await app.sdk.aggregate(QUEUE_TABLE, { query, groupBy: ['agent'], count: true }), ['agent']), topics: false };
    } catch {
      throw error;
    }
  }
}

async function oldestWaitingRow(app, agent, older, includeTopic) {
  const fields = includeTopic ? OLDEST_FIELDS : OLDEST_FIELDS.filter(field => field !== 'topic');
  const records = await app.sdk.listStrict(QUEUE_TABLE, new URLSearchParams({
    sysparm_query: `${buildWaitingQuery(older, agent)}^ORDERBYASCsys_created_on`,
    sysparm_fields: fields.join(','),
    sysparm_display_value: 'all',
    sysparm_limit: '1',
  }));
  const record = records[0];
  if (!record) return null;
  return {
    sys_id: unwrapSysId(record),
    topic: getStringField(record, 'topic'),
    name: getStringField(record, 'name'),
    state: getStringField(record, 'state'),
    priority: getStringField(record, 'priority'),
    sys_created_on: getStringField(record, 'sys_created_on'),
  };
}

// Read-only snapshot of ECC output work waiting per MID Server. Nothing here
// writes, and aggregate counts are reported as observed rather than converted
// into a health verdict.
async function showQueue(app, argv) {
  const older = parseOlderThan(argv.olderThan);
  const limit = validateLimit(argv.limit);
  const identifier = String(argv.identifier || '').trim();
  if (identifier) {
    try { assertSafeExactMatch(identifier); } catch (error) { throw errUsage(error.message); }
  }
  app.requireInstance();

  let midRecord = null;
  let agentFilter = '';
  if (identifier) {
    try {
      midRecord = await resolveMidServer(app.sdk, identifier);
    } catch (error) {
      // A sys_id that resolves to nothing is a bad identifier. A name without
      // an ecc_agent row is exactly the stale-routing case this view exists
      // for, so keep it as an agent filter.
      if (error.code !== 'not_found' || /^[0-9a-f]{32}$/i.test(identifier)) throw error;
    }
    agentFilter = routingAgentForName(getStringField(midRecord, 'name') || identifier);
    try { assertSafeExactMatch(agentFilter); } catch (error) { throw errUsage(error.message); }
  }

  const waitingQuery = buildWaitingQuery(older, agentFilter);
  const errorQuery = buildInputErrorQuery(older, agentFilter);
  const { groups, topics } = await readWaitingGroups(app, waitingQuery);
  const [inputAggregate, waitingCount, inputCount] = await Promise.allSettled([
    app.sdk.aggregate(QUEUE_TABLE, { query: errorQuery, groupBy: ['agent'], count: true }),
    app.sdk.aggregateCount(QUEUE_TABLE, waitingQuery),
    app.sdk.aggregateCount(QUEUE_TABLE, errorQuery),
  ]);

  const inputGroups = inputAggregate.status === 'fulfilled' ? parseQueueGroups(inputAggregate.value, ['agent']) : null;
  const waitingProviderCount = waitingCount.status === 'fulfilled' ? waitingCount.value : null;
  const inputProviderCount = inputCount.status === 'fulfilled' ? inputCount.value : null;
  const groupedWaiting = totalCounts(groups);
  const groupedInput = inputGroups ? totalCounts(inputGroups) : null;
  const inputByAgent = new Map();
  for (const group of inputGroups || []) {
    inputByAgent.set(group.agent, (inputByAgent.get(group.agent) || 0) + group.count);
  }

  const allRows = summarizeAgents(groups).map(entry => ({
    agent: entry.agent,
    mid_server: midNameFromAgent(entry.agent),
    sys_id: null,
    status: '',
    validated: '',
    host_name: '',
    waiting: entry.waiting,
    topics: topics ? entry.topics : [],
    oldest: null,
    input_errors: inputGroups ? (inputByAgent.get(entry.agent) || 0) : null,
  }));

  const lookupNames = [...new Set(allRows.filter(row => row.mid_server && safeQueryValue(row.mid_server)).map(row => row.mid_server))];
  const midRecords = new Map();
  let midLookupError = '';
  if (lookupNames.length) {
    try {
      const records = await app.sdk.list(AGENT_TABLE, new URLSearchParams({
        sysparm_query: `nameIN${lookupNames.join(',')}`,
        sysparm_fields: QUEUE_AGENT_FIELDS.join(','),
        sysparm_display_value: 'all',
        sysparm_limit: String(Math.min(lookupNames.length, 1000)),
      }));
      for (const record of records) midRecords.set(getStringField(record, 'name'), record);
    } catch {
      midLookupError = 'ecc_agent lookup failed';
    }
  }
  for (const row of allRows) {
    if (!row.mid_server) {
      row.mid_error = row.agent === 'mid.server.*'
        ? 'broadcast routing value (mid.server.*)'
        : 'not a mid.server.<name> routing value';
      continue;
    }
    if (!safeQueryValue(row.mid_server)) {
      row.mid_error = 'routing value could not be used for an exact lookup';
      continue;
    }
    const record = midRecords.get(row.mid_server);
    if (!record) {
      row.mid_error = midLookupError || 'no ecc_agent row for this routing value';
      continue;
    }
    row.sys_id = unwrapSysId(record);
    row.status = getStringField(record, 'status');
    row.validated = getStringField(record, 'validated');
    row.host_name = getStringField(record, 'host_name');
  }

  const candidates = [...allRows].sort((a, b) => b.waiting - a.waiting || a.agent.localeCompare(b.agent));
  const shown = candidates.slice(0, limit);
  await Promise.all(shown.map(async row => {
    try {
      row.oldest = await oldestWaitingRow(app, row.agent, older, topics);
    } catch {
      row.oldest = null;
      row.oldest_error = 'oldest row read failed';
    }
  }));
  const agents = sortQueueRows(shown);

  const instanceURL = app.getEffectiveInstance();
  const url = new URL('/ecc_queue_list.do', instanceURL);
  url.searchParams.set('sysparm_query', waitingQuery);
  const inputComplete = inputGroups && inputProviderCount !== null ? inputProviderCount === groupedInput : null;
  const data = {
    table: QUEUE_TABLE,
    older_than: older.text,
    cutoff: `gs.minutesAgoStart(${older.minutes})`,
    agent_filter: agentFilter || null,
    count: agents.length,
    agents,
    totals: {
      agents_total: allRows.length,
      agents_shown: agents.length,
      waiting_total: waitingProviderCount === null ? groupedWaiting : waitingProviderCount,
      waiting_shown: agents.reduce((total, row) => total + row.waiting, 0),
      waiting_grouped: groupedWaiting,
      input_errors: inputGroups ? (inputProviderCount === null ? groupedInput : inputProviderCount) : null,
      input_errors_grouped: groupedInput,
    },
    complete: {
      waiting: waitingProviderCount === null ? null : waitingProviderCount === groupedWaiting,
      input_errors: inputComplete,
      topics,
      mid_lookup: midLookupError ? 'failed' : 'ok',
    },
    pagination: { limit, shown: agents.length, total: allRows.length },
    url: url.href,
    context: { instance_url: instanceURL },
  };
  const summary = agents.length
    ? `${agents.length} agent(s), ${data.totals.waiting_shown} waiting output row(s) older than ${older.text}`
    : `No ECC output rows waiting older than ${older.text}${agentFilter ? ` for ${agentFilter}` : ''}`;
  Object.defineProperty(data, '_formatted', { value: formatQueueReport(data), enumerable: false });
  app.ok(data, { summary });
}

export function midserversCmd(wrap) {
  return {
    ...midserversCmdDefinition,
    builder: (y) => y
      .command(midDiagnosticsCommand('issues', wrap))
      .command(midDiagnosticsCommand('events', wrap))
      .command({
        command: 'queue [identifier]',
        describe: 'Show ECC output work waiting for each MID Server (read-only)',
        builder: (b) => b
          .option('older-than', { type: 'string', default: DEFAULT_OLDER_THAN, describe: 'Only rows older than this window: 15m, 2h or 1d' })
          .option('limit', { alias: 'l', type: 'number', default: DEFAULT_LIMIT, describe: `Max agents to show (1-200)` }),
        handler: wrap(async (argv, app) => {
          await showQueue(app, argv);
        }),
      })
      .command({
        command: 'list',
        aliases: ['ls'],
        describe: 'List MID Servers',
        builder: (b) => b
          .option('query', { type: 'string', describe: 'Encoded query against ecc_agent' })
          .option('columns', { type: 'string', describe: 'Comma-separated fields' })
          .option('limit', { alias: 'l', type: 'number', default: 50, describe: 'Max records' }),
        handler: wrap(async (argv, app) => {
          await listAgents(app, argv);
        }),
      })
      .command({
        command: 'show <identifier>',
        aliases: ['get'],
        describe: 'Show a MID Server by name or sys_id',
        handler: wrap(async (argv, app) => {
          const record = await resolveMidServer(app.sdk, argv.identifier);
          record._context = { instance_url: app.getEffectiveInstance(), table: AGENT_TABLE };
          app.ok(record, { summary: `MID Server: ${getStringField(record, 'name') || argv.identifier}` });
        }),
      })
      .command({
        command: 'logs <identifier>',
        describe: 'Show local native or Docker Compose MID logs',
        builder: (b) => b
          .option('tail', { type: 'number', default: 100, describe: 'Number of log lines' })
          .option('follow', { type: 'boolean', default: false, describe: 'Follow the logs' })
          .option('directory', { type: 'string', describe: 'Local installation metadata directory override' })
          .option('ssh', { type: 'string', describe: 'Configured SSH alias for the remote MID target' }),
        handler: wrap(async (argv, app) => {
          await showMidServerLogs(app, argv.identifier, argv);
        }),
      })
      .command({
        command: '<identifier> logs',
        describe: 'Show local native or Docker Compose MID logs',
        builder: (b) => b
          .option('tail', { type: 'number', default: 100, describe: 'Number of log lines' })
          .option('follow', { type: 'boolean', default: false, describe: 'Follow the logs' })
          .option('directory', { type: 'string', describe: 'Local installation metadata directory override' })
          .option('ssh', { type: 'string', describe: 'Configured SSH alias for the remote MID target' }),
        handler: wrap(async (argv, app) => {
          await showMidServerLogs(app, argv.identifier, argv);
        }),
      })
      .command({
        command: 'start <identifier>',
        describe: 'Start an owned MID locally or over SSH (remote Windows uses a service)',
        builder: b => b.option('directory', { type: 'string', describe: 'Installation directory override' })
          .option('ssh', { type: 'string', describe: 'Configured SSH alias for the remote MID target' }),
        handler: wrap(async (argv, app) => {
          if (argv.ssh) { const directory = remoteDirectory(app, argv, argv.identifier); return app.ok((nativeRemote(directory)?.start || startRemoteMidServer)({ directory }), { summary: 'Remote MID start command completed' }); }
          const directory = resolveMidInstallationDirectory(app.getEffectiveInstance(), argv.identifier, { directory: argv.directory });
          const metadata = readDirectInstallation(app.getEffectiveInstance(), argv.identifier, directory);
          if (!metadata) throw new Error('No owned direct MID installation found');
          const result = await runDirectInstallation(metadata, 'start');
          app.ok(result, { summary: result.platform === 'windows' ? (result.interrupted ? `Windows MID console stopped after ${result.interrupted}; owned runtime exit verified; ready to start again` : 'Windows MID console exited; owned runtime exit verified; no service was registered') : 'MID start command completed; registration and manual validation must be checked in ServiceNow' });
        }),
      })
      .command({
        command: 'stop <identifier>',
        describe: 'Stop an owned MID locally or over SSH (local Windows console uses Ctrl+C)',
        builder: b => b.option('directory', { type: 'string', describe: 'Installation directory override' })
          .option('ssh', { type: 'string', describe: 'Configured SSH alias for the remote MID target' }),
        handler: wrap(async (argv, app) => {
          if (argv.ssh) { const directory = remoteDirectory(app, argv, argv.identifier); return app.ok((nativeRemote(directory)?.stop || stopRemoteMidServer)({ directory }), { summary: 'Remote MID stop command completed' }); }
          const directory = resolveMidInstallationDirectory(app.getEffectiveInstance(), argv.identifier, { directory: argv.directory });
          const metadata = readDirectInstallation(app.getEffectiveInstance(), argv.identifier, directory);
          if (!metadata) throw new Error('No owned direct MID installation found');
          app.ok(runDirectInstallation(metadata, 'stop'), { summary: 'Owned native MID stop command completed' });
        }),
      })
      .command({
        command: 'add',
        describe: 'Install and verify a MID Server',
        builder: (b) => b
          .option('name', { type: 'string', describe: 'MID Server name (prompted when omitted)' })
          .option('username', { type: 'string', describe: 'MID Server username' })
          .option('password-stdin', { type: 'boolean', describe: 'Read MID password from stdin instead of a terminal prompt' })
          .option('ssh', { type: 'string', describe: 'Install MID on a configured SSH target (Docker, native Windows service or Linux background process)' })
          .option('native-platform', { type: 'string', choices: ['windows', 'linux'], default: 'windows', describe: 'Remote direct ZIP platform (Linux uses a user background process and needs Python 3)' })
          .option('install-method', { type: 'string', choices: ['docker', 'direct'], describe: 'Installation method (prompted when omitted)' })
          .option('directory', { type: 'string', describe: 'Local install directory, or controller metadata directory with --ssh (must not exist)' })
          .option('remote-directory', { type: 'string', describe: 'Absolute native runtime directory on the SSH target; resolved and validated there before writing' })
          .option('wait-timeout', { type: 'number', default: 300000, describe: 'How long to wait for the MID Server to report Up' })
          .option('wait-interval', { type: 'number', default: 3000, describe: 'MID Server status polling interval in milliseconds' }),
        handler: wrap(async (argv, app) => {
          app.requireInstance();
          if (!argv.ssh && (argv.remoteDirectory || argv['remote-directory'])) throw new Error('--remote-directory requires --ssh and --install-method direct');
          if (argv.ssh) {
            if (!argv.name) throw new Error('Remote installation requires --name');
            const name = normalizeMidName(argv.name);
            const existing = await app.sdk.list(AGENT_TABLE, new URLSearchParams({ sysparm_query: `name=${name}`, sysparm_limit: '1', sysparm_fields: 'sys_id' }));
            if (existing.length) throw new Error('MID name already exists; refusing to adopt an existing MID');
            const directory = await chooseMidInstallDirectory(app, argv, name);
            const native = (argv.installMethod || argv['install-method']) === 'direct';
            if (!native && (argv.remoteDirectory || argv['remote-directory'])) throw new Error('--remote-directory applies only to native SSH installs; remote Docker uses owned named volumes, not a target compose directory');
            const prepare = argv.nativePlatform === 'linux' ? prepareLinuxRemoteMidServer : prepareWindowsRemoteMidServer;
            let targetDirectory;
            if (native) {
              const options = { target: argv.ssh, instanceURL: app.getEffectiveInstance(), name, directory, dryRun: true };
              let report = prepare({ ...options, remoteDirectory: argv.remoteDirectory || argv['remote-directory'] });
              if (!report?.remoteDirectory) throw new Error('Remote preflight returned no target directory; no files written');
              targetDirectory = report.remoteDirectory;
              if (canPrompt() && app.output.getFormat() === FormatAuto) targetDirectory = await input({ message: `MID runtime directory on SSH target ${argv.ssh}:`, default: targetDirectory });
              if (targetDirectory !== report.remoteDirectory) report = prepare({ ...options, remoteDirectory: targetDirectory });
              if (report.remoteDirectory !== targetDirectory) throw new Error('Remote target directory validation mismatch');
              process.stderr.write(`Remote MID runtime directory (${argv.ssh}): ${targetDirectory}\n`);
            } else {
              process.stderr.write(`Remote Docker target ${argv.ssh}: owned named export volume; no target filesystem directory or bind mount. --directory is controller metadata only.\n`);
            }
            const credentials = await promptMidCredentials(app, argv);
            await diagnoseMidAccount(app.sdk, app.getEffectiveInstance(), credentials.username);
            let installation;
            if (native) {
              const linux = argv.nativePlatform === 'linux';
              const install = linux ? installLinuxRemoteMidServer : installWindowsRemoteMidServer;
              const start = linux ? startLinuxRemoteMidServer : startWindowsRemoteMidServer;
              const prepared = prepare({ target: argv.ssh, instanceURL: app.getEffectiveInstance(), name, directory, remoteDirectory: targetDirectory });
              if (prepared?.remoteDirectory) process.stderr.write(`Remote MID installation directory (${argv.ssh}): ${prepared.remoteDirectory}\n`);
              install({ directory, releaseName: credentials.releaseName, username: credentials.username, password: credentials.password });
              installation = start({ directory });
            } else {
              prepareRemoteMidServer({ target: argv.ssh, instanceURL: app.getEffectiveInstance(), name, directory });
              const context = await downloadRemoteMidRecipe(credentials.releaseName);
              installation = installRemoteMidServer({ directory, context, username: credentials.username, password: credentials.password });
            }
            registerMidInstallationDirectory(app.getEffectiveInstance(), name, directory, { target: argv.ssh });
            const kind = native ? (argv.nativePlatform === 'linux' ? 'remote-linux-background' : 'remote-windows-service') : 'remote-docker';
            let record;
            try { record = await waitForMidServerUp(app, name, Math.max(1, argv.waitTimeout), Math.max(500, argv.waitInterval)); }
            catch { return app.ok({ installation: kind, target: argv.ssh, directory, name, registration: 'pending' }, { summary: 'Remote MID started; registration is pending. Runtime and ownership metadata retained for logs or explicit teardown.' }); }
            return app.ok({ installation: kind, target: argv.ssh, directory, name, registration: 'up', validated: queueValue(record.validated) === 'true', record, runtime_state: installation.state }, { summary: 'Remote MID is Up; validation is a separate explicit operation' });
          }
          const name = argv.name || (await input({
            message: 'MID Server name:',
            validate: value => value.trim() ? true : 'MID Server name is required',
          })).trim();
          normalizeMidName(name);
          const directory = await chooseMidInstallDirectory(app, argv, name);
          const credentials = await promptMidCredentials(app, argv);
          await diagnoseMidAccount(app.sdk, app.getEffectiveInstance(), credentials.username);
          const dockerStatus = detectDocker();
          const dockerAvailable = dockerStatus.available;
          const installMethod = argv['install-method'] || await select({
            message: dockerAvailable
              ? 'Docker and Docker Compose are ready. How should the MID Server be installed?'
              : dockerStatus.installed && dockerStatus.compose
                ? 'Docker is installed, but this user cannot access the Docker daemon. How should the MID Server be installed?'
                : 'Docker was not detected. How should the MID Server be installed?',
            choices: dockerAvailable
              ? [
                { name: 'Docker (recommended)', value: 'docker' },
                { name: 'Direct ZIP install (native user-owned runtime)', value: 'direct' },
              ]
              : dockerStatus.installed && dockerStatus.compose
                ? [
                  { name: 'Run with sudo', value: 'sudo' },
                  { name: 'Prepare files now, run Docker later', value: 'prepare' },
                  { name: 'Direct ZIP install (native user-owned runtime)', value: 'direct' },
                ]
              : [
                { name: 'Prepare files now, run Docker later', value: 'prepare' },
                { name: 'Direct ZIP install (native user-owned runtime)', value: 'direct' },
              ],
          });
          if (installMethod === 'direct') {
            const native = detectDirectPlatform();
            const decision = await select({
              message: native === 'linux' ? 'No system service or elevation will be used. Choose runtime:' : 'Windows console runtime only; native service registration is not supported. Choose:',
              choices: [
                ...(native === 'linux' ? [{ name: 'Start user-owned background MID', value: 'start' }] : []),
                { name: 'Prepare private files only (do not start)', value: 'prepare' },
                { name: 'Cancel without downloading', value: 'cancel' },
              ],
            });
            if (decision === 'cancel') return;
            const shortName = normalizeMidName(name);
            const existing = await app.sdk.list(AGENT_TABLE, new URLSearchParams({ sysparm_query: `name=${shortName}`, sysparm_fields: 'sys_id,name', sysparm_limit: '1' }));
            if (existing.length) throw new Error(`MID '${shortName}' already exists in ServiceNow; choose a new name. Existing runtime and record were not changed.`);
            const installation = await installDirectMidServer({
              instanceURL: app.getEffectiveInstance(), ...credentials, name, directory,
              runNow: decision === 'start', onProgress: directProgress(app),
            });
            registerMidInstallationDirectory(app.getEffectiveInstance(), name, installation.installDir);
            if (installation.state === 'prepared') {
              app.ok(installation, { summary: `Prepared native MID '${installation.name}' in ${installation.installDir}; not started or registered. Start with jsn midservers start ${installation.name}${argv.directory ? ' --directory ' + JSON.stringify(installation.installDir) : ''}. Windows start runs in the foreground console; no service is installed.` });
              return;
            }
            let record;
            const directWait = Math.max(1, argv['wait-timeout']);
            const directInterval = Math.max(500, argv['wait-interval']);
            const onWait = registrationProgress(app, directWait);
            const started = Date.now();
            try {
              record = await waitForMidServerUp(app, installation.name, directWait, directInterval, onWait);
              onWait?.(directWait);
            }
            catch {
              onWait?.(Math.max(directWait, Date.now() - started));
              app.ok({ ...installation, registration: 'pending', validated: false }, { summary: `Native MID start command completed; registration is pending. Runtime retained for diagnostics at ${installation.installDir}; no forced teardown.` });
              return;
            }
            const validated = queueValue(record.validated).toLowerCase() === 'true';
            const url = new URL(`/ecc_agent.do?sys_id=${encodeURIComponent(unwrapSysId(record))}`, app.getEffectiveInstance()).href;
            app.ok({ ...installation, registration: 'up', validated, record, url }, { summary: validated ? `MID '${installation.name}' is Up and manually validated` : `MID '${installation.name}' is Up but pending manual validation. Use Validate in ServiceNow: ${url}` });
            return;
          }

          const installation = await installDockerMidServer({
            instanceURL: app.getEffectiveInstance(),
            username: credentials.username,
            password: credentials.password,
            name,
            releaseName: credentials.releaseName,
            directory,
            runNow: false,
          });
          registerMidInstallationDirectory(app.getEffectiveInstance(), name, installation.installDir);
          if (installMethod === 'sudo') {
            defaultRun('sudo', ['systemctl', 'start', 'docker']);
            defaultRun('sudo', ['docker', 'compose', '--env-file', path.join(installation.installDir, '.env'), '-f', installation.composePath, 'up', '-d'], { cwd: installation.installDir });
            installation.prepared = false;
          }
          if (installation.prepared) {
            app.ok(installation, { summary: `Prepared MID Server files in ${installation.installDir}. Run: ${installation.runCommand}` });
            return;
          }
          console.log('MID Server container started. ServiceNow may take a few minutes to register it and report Up.');
          let record;
          try {
            record = await waitForMidServerUp(app, installation.name, Math.max(1, argv['wait-timeout']), Math.max(500, argv['wait-interval']));
          } catch (error) {
            try { installation.rollback(); } catch { /* preserve the verification error */ }
            throw error;
          }
          app.ok({
            installation: 'docker',
            directory: installation.installDir,
            release: installation.releaseName,
            record,
          }, { summary: `Installed MID Server '${installation.name}' and verified it is Up` });
        }),
      })
      .command({
        command: 'remove [identifier]',
        aliases: ['delete'],
        describe: 'Remove a MID Server record (interactive when no identifier is given)',
        builder: (b) => b.option('yes', CONFIRM_FLAG)
          .option('directory', { type: 'string', describe: 'Local installation metadata directory override' })
          .option('ssh', { type: 'string', describe: 'Configured SSH alias for the remote MID target' }),
        handler: wrap(async (argv, app) => {
          if (argv.ssh) {
            if (!argv.identifier) throw new Error('Remote removal requires the owned MID name');
            const { directory, metadata } = remoteReceipt(app, argv, argv.identifier);
            await confirmDelete(app, argv, `Remove owned MID '${argv.identifier}' from SSH target '${argv.ssh}' and delete its MID record`);
            // A receipt says removed only after a verified teardown, so a run whose record delete failed picks up from there.
            const removed = metadata.state === 'removed' ? metadata : (nativeRemote(directory)?.remove || removeRemoteMidServer)({ directory });
            if (removed.state !== 'removed') throw new Error('Remote teardown unverified; record and location mapping retained');
            const records = await app.sdk.list(AGENT_TABLE, new URLSearchParams({ sysparm_query: `name=${argv.identifier}`, sysparm_limit: '2', sysparm_fields: 'sys_id,name' }));
            if (records.length > 1) throw new Error('Remote runtime removed; multiple MID records match. Inspect records before deleting any.');
            if (records.length) await app.sdk.delete(AGENT_TABLE, unwrapSysId(records[0]));
            forgetMidInstallationDirectory(app.getEffectiveInstance(), argv.identifier, { target: argv.ssh, directory });
            const receipt = retireMidReceipt(directory, removed.owner);
            return app.ok({ name: argv.identifier, target: argv.ssh, remote_runtime_removed: removed.state === 'removed', record_deleted: records.length === 1, metadata_directory: receipt }, { summary: 'Owned remote MID runtime removed; nonsecret ownership receipt retained' });
          }
          let record;
          if (argv.identifier) {
            try {
              record = await resolveMidServer(app.sdk, argv.identifier, { partial: false });
            } catch (error) {
              if (error.code !== 'not_found') throw error;
              const localDir = resolveMidInstallationDirectory(app.getEffectiveInstance(), argv.identifier, { directory: argv.directory });
              if (!readDirectInstallation(app.getEffectiveInstance(), argv.identifier, localDir) && !fs.existsSync(path.join(localDir, 'docker-compose.yaml'))) throw error;
              record = null;
            }
          } else {
            if (!canPrompt() || app.output.getFormat() !== FormatAuto) {
              throw new Error('An identifier is required outside an interactive terminal');
            }
            record = await interactiveList({
              app,
              table: AGENT_TABLE,
              singular: 'MID Server',
              columns: LIST_FIELDS,
              limit: 50,
              labelField: 'name',
              message: 'Select a MID Server to remove',
              formatLabel: (candidate) => {
                const name = getStringField(candidate, 'name') || getStringField(candidate, 'sys_id');
                const status = getStringField(candidate, 'status');
                return status ? `${name} [${status}]` : name;
              },
            });
            if (!record) return;
          }
          const sysId = record ? unwrapSysId(record) : null;
          const name = getStringField(record, 'name') || argv.identifier || sysId;
          await confirmDelete(app, argv, `Remove MID Server '${name}'`);
          const directory = resolveMidInstallationDirectory(app.getEffectiveInstance(), name, { directory: argv.directory });
          const direct = readDirectInstallation(app.getEffectiveInstance(), name, directory);
          const localRemoved = removeLocalMidServer(app.getEffectiveInstance(), name, directory);
          if (localRemoved) forgetMidInstallationDirectory(app.getEffectiveInstance(), name, { directory });
          if (record) await app.sdk.delete(AGENT_TABLE, sysId);
          app.ok({ name, sys_id: sysId, deleted: Boolean(record), local_compose_removed: localRemoved && !direct, local_installation_removed: localRemoved, local_installation_type: direct ? 'direct' : 'docker' }, { summary: `Removed MID Server '${name}'${localRemoved ? ' and its owned local runtime' : ''}` });
        }),
      })
      .command({
        command: 'validate <identifier>',
        describe: 'Explicitly trust a MID through the platform Validate action; never writes the validated flag directly',
        builder: b => b.option('timeout', { type: 'number', default: 300000, describe: 'Validation verification timeout in milliseconds' }).option('yes', CONFIRM_FLAG),
        handler: wrap(async (argv, app) => {
          const record = await resolveMidServer(app.sdk, argv.identifier, { partial: false });
          assertMidServerUp(record);
          if (!isConfirmed(argv)) {
            const question = `Trust MID '${getStringField(record, 'name')}' using the platform Validate action?`;
            if (!canPrompt() || app.output.getFormat() !== FormatAuto) throw errConfirmationRequired(question, buildRerunCommand(argv), { destructive: false });
            if (!await confirm({ message: question, default: false })) return;
          }
          const cookies = await app.sdk._warmSession(), csrf = await app.sdk._getScriptsPageCSRF(cookies);
          await app.sdk.rawRequest(`${app.sdk.baseURL}/xmlhttp.do`, { method: 'POST', headers: { Cookie: cookies, 'X-UserToken': csrf }, body: new URLSearchParams({ sysparm_processor: 'MIDServerAjax', sysparm_name: 'validateMID', sysparm_agent: unwrapSysId(record), sysparm_ck: csrf }).toString() });
          const started = Date.now();
          while (Date.now() - started < argv.timeout) {
            const current = await resolveMidServer(app.sdk, argv.identifier);
            if (queueValue(current.validated) === 'true') return app.ok({ name: getStringField(current, 'name'), validated: true }, { summary: 'MID trust validation verified' });
            await new Promise(resolve => setTimeout(resolve, 2000));
          }
          throw new Error('MID validation was requested but not verified; inspect MID issues before retrying');
        }),
      })
      .command({
        command: 'execute [identifier]',
        describe: 'Execute a shell command, or a named ECC probe, through a MID Server',
        builder: (b) => b
          .option('command', { alias: 'c', type: 'string', describe: 'Command line to execute on the MID Server host; with --topic, the ECC Queue name' })
          .option('topic', { type: 'string', describe: 'Probe to run (ECC Queue topic), such as Powershell, SSHCommand or JavascriptProbe; default Command' })
          .option('source', { type: 'string', describe: 'Probe target (ECC Queue source), usually an IP address' })
          .option('param', { type: 'string', array: true, describe: 'Probe parameter as name=value, or name=@file (@@ for a literal @); repeatable' })
          .option('skip-sensor', { type: 'boolean', default: false, describe: 'Test the probe without its sensors: send skip_sensor=true so they do not process the result' })
          .option('from', { type: 'string', describe: 'Queue the same probe as an earlier ECC output row (its sys_id): topic, name, source, MID Server and parameters; --param overrides a parameter' })
          .option('full', { type: 'boolean', default: false, describe: 'Print the whole payload, not only its stdout or size, in the text view and in piped output; --json always carries it' })
          .option('wait', { type: 'boolean', default: true, describe: 'Wait for the answer; --no-wait returns once the row is queued, and jsn midservers result collects it' })
          .option('timeout', { type: 'number', default: DEFAULT_TIMEOUT, describe: 'Response timeout in milliseconds' })
          .option('interval', { type: 'number', default: DEFAULT_INTERVAL, describe: 'Polling interval in milliseconds' }),
        handler: wrap(async (argv, app) => {
          if ([argv.topic, argv.source].some(value => value !== undefined && !value.trim())) throw errUsage('--topic and --source need a value');
          if (argv.from !== undefined && !/^[0-9a-f]{32}$/.test(argv.from)) throw errUsage('--from takes the 32-character sys_id of an ECC output row');
          if (argv.from && [argv.topic, argv.command, argv.source].some(value => value !== undefined)) throw errUsage('--from copies the topic, command and source of the earlier row; change its parameters with --param');
          const overrides = { ...parseFieldPairs({ field: argv.param }, '--param', 'name'), ...(argv.skipSensor && { skip_sensor: 'true' }) };
          if (!argv.from && (argv.command || (argv.topic || 'Command') === 'Command') && 'name' in overrides) throw errUsage('--command sends the name parameter; use it instead of --param name=');
          const earlier = argv.from && await readEarlierOutput(app.sdk, argv.from);
          if (earlier?.topic === 'Command' && 'name' in overrides) throw errUsage('--param name= would change the command but not the row\'s name; run the new command with --command instead');
          const topic = earlier ? earlier.topic : argv.topic || 'Command';
          const source = earlier ? earlier.source : argv.source;
          const parameters = { ...earlier?.parameters, ...overrides };
          let record;
          if (argv.identifier || earlier) {
            const identifier = argv.identifier || midNameFromAgent(earlier.agent);
            if (!identifier) throw errUsage(`ECC output row ${argv.from} was sent to ${earlier.agent || 'no agent'}, not one MID Server; name the MID Server to run it on`);
            record = await resolveMidServer(app.sdk, identifier, { partial: false });
          } else {
            if (!canPrompt() || app.output.getFormat() !== FormatAuto) {
              throw new Error('An identifier and --command are required outside an interactive terminal');
            }
            record = await interactiveList({
              app,
              table: AGENT_TABLE,
              singular: 'MID Server',
              columns: LIST_FIELDS,
              limit: 50,
              labelField: 'name',
              message: 'Select a MID Server to execute on',
              formatLabel: (candidate) => {
                const name = getStringField(candidate, 'name') || getStringField(candidate, 'sys_id');
                const status = getStringField(candidate, 'status');
                return status ? `${name} [${status}]` : name;
              },
            });
            if (!record) return;
          }
          const command = earlier ? '' : argv.command || (topic !== 'Command' ? '' : await input({
            message: 'Command to execute:',
            validate: value => value.trim() ? true : 'Command is required',
          }));
          assertMidServerReady(record);
          const agent = agentName(record);
          const output = await app.sdk.create(QUEUE_TABLE, {
            agent,
            topic,
            queue: 'output',
            name: earlier ? earlier.name : command,
            ...(source && { source }),
            payload: buildCommandPayload(command, parameters),
          });
          const outputSysId = unwrapSysId(output);
          if (!outputSysId) throw new Error('ServiceNow did not return the ECC Queue sys_id for the command');
          if (argv.wait === false) {
            const url = new URL(`/ecc_queue.do?sys_id=${outputSysId}`, app.getEffectiveInstance()).href;
            const summary = `Queued ${topic} on MID Server '${getStringField(record, 'name')}'; it was not waited for`;
            const data = { mid_server: getStringField(record, 'name'), topic, source: source || '', output_sys_id: outputSysId, input_sys_id: '', state: queueValue(output.state), error: '', stdout: '', stderr: '', payload: '', url };
            const collect = `jsn midservers result ${outputSysId} --wait 120000`;
            Object.defineProperty(data, '_formatted', { value: `${summary}\n\nCollect the answer: ${collect}\n`, enumerable: false });
            return app.ok(data, { summary, notice: `Collect the answer: ${collect}`, breadcrumbs: [{ action: 'result', cmd: collect, description: 'Collect the answer' }] });
          }
          const response = await waitForCommandResult(app.sdk, outputSysId, Math.max(1, argv.timeout), Math.max(250, argv.interval)).catch(error => {
            throw error.code === 'midserver_timeout' ? new AppError('midserver_timeout', error.message, `Collect it later: jsn midservers result ${outputSysId} --wait 120000`) : error;
          });
          await reportAnswer(app, argv, { midServer: getStringField(record, 'name'), topic, source, outputSysId, response, skipSensor: argv.skipSensor });
        }),
      })
      .command({
        command: 'result <output_sys_id>',
        describe: 'Collect the answer to an ECC output row, such as one execute --no-wait queued',
        builder: (b) => b
          .positional('output_sys_id', { type: 'string', describe: 'sys_id of the ECC output row' })
          .option('wait', { type: 'number', default: 0, describe: 'Milliseconds to wait for the answer; 0 checks once' })
          .option('interval', { type: 'number', default: DEFAULT_INTERVAL, describe: 'Polling interval in milliseconds' })
          .option('full', { type: 'boolean', default: false, describe: 'Print the whole payload, not only its stdout or size, in the text view and in piped output; --json always carries it' }),
        handler: wrap(async (argv, app) => {
          const id = argv.output_sys_id;
          if (!/^[0-9a-f]{32}$/.test(id || '')) throw errUsage('result takes the 32-character sys_id of an ECC output row');
          if (!(argv.wait >= 0)) throw errUsage('--wait takes milliseconds, 0 or more');
          const row = await readOutputRow(app.sdk, id);
          const response = await waitForCommandResult(app.sdk, id, argv.wait, Math.max(250, argv.interval)).catch(error => {
            throw error.code === 'midserver_timeout' ? new AppError('midserver_timeout', `No answer yet to ECC output row ${id}`, `Check again: jsn midservers result ${id} --wait ${argv.wait || 120000}`) : error;
          });
          const agent = queueValue(row.agent);
          await reportAnswer(app, argv, { midServer: midNameFromAgent(agent) || agent, topic: queueValue(row.topic), source: queueValue(row.source), outputSysId: id, response,
            skipSensor: /<parameter name="skip_sensor" value="true"\/>/.test(queueValue(row.payload)) });
        }),
      }),
    handler: () => {
      console.log('Manage ServiceNow MID Servers and execute commands through them.');
      console.log('');
      console.log('Available subcommands:');
      console.log('  list                         List MID Servers');
      console.log('  issues [name_or_sys_id]       Show unresolved issues (--all includes resolved)');
      console.log('  events [name_or_sys_id]       Show lifecycle history');
      console.log('  queue [name_or_sys_id]        Show ECC output work waiting per MID Server');
      console.log('  show <name_or_sys_id>        Show a MID Server');
      console.log('  add --name <name>             Install a MID Server (Docker or direct ZIP)');
      console.log('  remove <name_or_sys_id>       Remove a MID Server record');
      console.log('  execute <name_or_sys_id>      Execute a shell command or ECC probe');
      console.log('  result <output_sys_id>        Collect the answer to a queued probe');
      console.log('');
      console.log('Run "jsn midservers <command> --help" for details.');
    },
  };
}

export { ATTACHMENT_MARKER, decodeXml, probeOutcome, readAttachedAnswer, readQueueAttachment, resolveMidServer, waitForCommandResult };
