// The answer a MID Server sends to a HorizontalDiscoveryProbe: <results> XML around JSON, whose log is the pattern's step
// tree in base64 gzip. That text never reaches a reply. An answer that cannot be decoded is an error, and a log that
// cannot be decoded is said to be unread, never shown as a run with no failed steps.
import { gunzipSync } from 'node:zlib';
import { ATTACHMENT_MARKER, decodeXml, probeOutcome, readAttachedAnswer, waitForCommandResult } from './commands/midservers.js';
import { SYS_ID, malformed, raw } from './discovery-core.js';
import { AppError, errNotFoundHint, errUsage } from './errors.js';
import { midNameFromAgent } from './midserver-queue.js';

// gzip can shrink repeated text a thousandfold, so a small answer could otherwise fill memory.
const MAX_LOG_BYTES = 32 * 1024 * 1024;
const FAILED = 20, WARNINGS = 10, ROWS = 500, TEXT = 300, PARTS = 100;
export const QUEUE_FIELDS = 'sys_id,queue,topic,name,source,agent,state,error_string,payload,response_to,sys_created_on';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const clip = text => { const line = text.replace(/\s+/g, ' ').trim(); return line.length > TEXT ? `${line.slice(0, TEXT)}…` : line; };
// A run that worked is SUCCEED, and a step that did is SUCCESS.
export const succeeded = status => /^succe(ss|ed)$/i.test(status);
// NOP is a step its condition skipped; MIXED is a parent whose children ended differently, and the child says what failed.
const stopped = status => !succeeded(status) && !/^(nop|mixed)$/i.test(status);
const count = names => Object.fromEntries(Object.entries(names.reduce((sum, name) => ({ ...sum, [name]: (sum[name] || 0) + 1 }), {})).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));

/** The text of the first <name> element, its CDATA sections as they are and its entities decoded; null when it is absent or cut off. */
function elementText(xml, name) {
  const open = new RegExp(`<${name}\\b[^>]*>`, 'i').exec(xml);
  if (!open) return null;
  if (open[0].endsWith('/>')) return '';
  let text = '';
  for (let at = open.index + open[0].length; ;) {
    const next = xml.indexOf('<', at);
    if (next < 0) return null;
    text += decodeXml(xml.slice(at, next));
    if (xml.slice(next, next + name.length + 2).toLowerCase() === `</${name}`) return text;
    const end = xml.startsWith('<![CDATA[', next) ? xml.indexOf(']]>', next) : next;
    if (end < 0) return null;
    text += end === next ? '<' : xml.slice(next + 9, end);
    at = end === next ? next + 1 : end + 3;
  }
}

function decodeLog(value) {
  if (value === undefined || value === null || value === '') return { log: null, unread: 'the answer carries no step log' };
  try {
    const packed = typeof value === 'string' ? value.trim() : null;
    const text = packed === null || /^[{[]/.test(packed) ? packed : gunzipSync(Buffer.from(packed, 'base64'), { maxOutputLength: MAX_LOG_BYTES }).toString('utf8');
    const log = text === null ? value : JSON.parse(text);
    if (!isObject(log) || !Array.isArray(log.children)) return { log: null, unread: 'the step log is not a tree of steps, so it was not read' };
    return { log };
  } catch (error) {
    return { log: null, unread: error.code === 'ERR_BUFFER_TOO_LARGE' ? `the step log expands past ${MAX_LOG_BYTES / 1024 / 1024} MB, so it was not read` : 'the step log is not base64 gzip JSON, so it was not read' };
  }
}

/** { result_code, probe_ms, output, log, unread }: output is the answer's JSON with its packed log taken out. */
export function decodeAnswer(payload) {
  const text = elementText(payload, 'output');
  let output;
  try { output = JSON.parse(text); } catch { /* refused below */ }
  if (!isObject(output)) throw malformed('its <output> is not JSON, so this is not a pattern run\'s answer');
  if (typeof output.status !== 'string' || !output.status) throw malformed('the pattern run\'s answer has no status');
  const { log: lower, LOG: upper, ...rest } = output;
  const attribute = name => payload.match(new RegExp(`<results?\\b[^>]*\\s${name}="(\\d+)"`, 'i'))?.[1];
  const number = name => attribute(name) === undefined ? null : Number(attribute(name));
  return { result_code: number('result_code'), probe_ms: number('probe_time'), output: rest, ...decodeLog(lower ?? upper) };
}

/** Every node of a step tree, parents first; depth 0 is the tree's root, which holds the run's own messages and is not a step. */
function walk(log) {
  const nodes = [], stack = [{ node: log, depth: 0 }];
  while (stack.length) {
    const { node, depth } = stack.pop();
    const messages = (Array.isArray(node.messages) ? node.messages : []).filter(isObject)
      .map(({ message, severity }) => ({ text: String(message ?? '').replace(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d:\s*/, '').trim(), severity: String(severity ?? '').toUpperCase() }));
    nodes.push({ depth, name: String(node.name ?? ''), status: String(node.status ?? '') || 'NO STATUS', messages });
    if (Array.isArray(node.children)) for (const child of node.children.filter(isObject).reverse()) stack.push({ node: child, depth: depth + 1 });
  }
  return nodes;
}
function reason({ messages }) {
  const exit = messages.map(({ text }) => text.match(/Pattern exit because[\s\S]*/i)?.[0]).find(Boolean);
  return clip(exit || messages.filter(({ severity, text }) => severity !== 'DEBUG' && text).at(-1)?.text || '');
}

/** What a run did, short enough to print: items by class, and only the steps that failed or ended early, unless every step is asked for. */
export function describeAnswer({ request, answer, decoded, parts }, { steps: every = false } = {}) {
  const { output, log, unread, probe_ms } = decoded, parameters = requestParameters(request?.payload) || {}, warnings = [];
  const nodes = log ? walk(log) : [], steps = nodes.slice(1), bad = steps.filter(step => stopped(step.status));
  const items = Array.isArray(output.results?.items) ? output.results.items : null, relations = output.results?.relations;
  const notes = nodes.flatMap(node => node.messages.filter(({ severity, text }) => /^(WARN|WARNING|ERROR|FATAL)$/.test(severity) && !(bad.includes(node) && clip(text) === reason(node)))
    .map(({ text, severity }) => ({ step: node.depth ? node.name : null, severity, message: clip(text) })));
  if (unread) warnings.push(`Steps not shown: ${unread}.`);
  if (parts?.length) warnings.push(`The MID Server split this run's answer over ${parts.length > PARTS ? `more than ${PARTS}` : parts.length} ECC rows and only one is shown, so items, relations and steps may be missing. Read the others: jsn discovery patterns results <sys_id>, for each of answers.`);
  if (bad.length > FAILED) warnings.push(`${bad.length} steps failed or ended early; the first ${FAILED} are shown. --full --out <file> saves them all.`);
  if (notes.length > WARNINGS) warnings.push(`The log has ${notes.length} warnings and errors; the first ${WARNINGS} are shown. --full --out <file> saves them all.`);
  if (every && steps.length > ROWS) warnings.push(`The log has ${steps.length} steps; the first ${ROWS} are shown. --full --out <file> saves them all.`);
  const mid = nodes.flatMap(node => node.messages).map(({ text }) => text.match(/Task is running on MID server:?\s+(.+?)\.?$/i)?.[1]).find(Boolean);
  return {
    request: request ? raw(request.sys_id) : raw(answer.response_to) || null, answer: raw(answer.sys_id), ...(parts?.length ? { answers: parts.slice(0, PARTS) } : {}),
    ...(parameters.pattern || parameters.patternId ? { pattern: { sys_id: parameters.patternId || null, name: parameters.pattern || null } } : { pattern: null, pattern_note: request ? 'its request does not name one' : 'its request is gone' }),
    target: raw(request?.source) || raw(answer.source) || null, mid_server: mid || midNameFromAgent(raw(answer.agent)) || null,
    status: output.status, message: clip(String(output.message ?? '')), probe_ms,
    items: items && count(items.map(item => String(item?.className || 'no class'))), relations: Array.isArray(relations) ? relations.length : null,
    steps: log && { total: steps.length, by_status: count(steps.map(step => step.status)),
      ...(every ? { rows: steps.slice(0, ROWS).map(step => {
        const ms = step.messages.map(({ text }) => text.match(/Execution time:\s*(\d+)\s*ms/i)?.[1]).find(Boolean);
        const note = succeeded(step.status) ? notes.filter(entry => entry.step === step.name && step.messages.some(({ text }) => clip(text) === entry.message)).at(-1)?.message : reason(step);
        return { depth: step.depth, name: step.name, status: step.status, ms: ms === undefined ? null : Number(ms), ...(note ? { note } : {}) };
      }) } : {}) },
    failed_steps: log && bad.slice(0, FAILED).map(step => ({ name: step.name, status: step.status, reason: reason(step) || null })),
    log_warnings: log && notes.slice(0, WARNINGS),
    ...(decoded.processing ? { instance_error: clip(decoded.processing) } : {}), ...(warnings.length ? { warnings } : {}),
  };
}

/** A request's name and value parameters; null when the payload holds anything else, so a caller never works from part of it. */
export function requestParameters(payload) {
  const body = raw(payload).trim().replace(/^<\?xml[^>]*\?>\s*/, '').match(/^<parameters\/>$|^<parameters>([\s\S]*)<\/parameters>$/);
  const parameters = {};
  const rest = (body?.[1] || '').replace(/<parameter\s+name="([^"]*)"\s+value="([^"]*)"\s*\/>/g, (_, name, value) => { parameters[decodeXml(name)] = decodeXml(value); return ''; });
  return body && !rest.trim() ? parameters : null;
}

async function queueRow(sdk, sysId) {
  const [row] = await sdk.listStrict('ecc_queue', new URLSearchParams({ sysparm_query: `sys_id=${sysId}`, sysparm_fields: QUEUE_FIELDS, sysparm_limit: '1', sysparm_display_value: 'false' }));
  if (row && raw(row.sys_id) !== sysId) throw malformed(`asked for ECC row ${sysId}, got ${raw(row.sys_id) || 'a row with no sys_id'}`);
  return row || null;
}

/** The answer in one ECC input row, decoded; an answer the MID Server attached is read from its file. */
export async function decodeRow(sdk, answer) {
  const sysId = raw(answer.sys_id), hint = `The row: jsn records show --table ecc_queue ${sysId}`;
  const payload = ATTACHMENT_MARKER.test(raw(answer.payload).trim()) ? await readAttachedAnswer(sdk, sysId, `Discovery's sensors delete an attached answer once they have processed it. ${hint}`, true) : raw(answer.payload);
  const { failure, unread, processing } = probeOutcome({ ...answer, payload });
  if (failure) throw new AppError('midserver_probe_failed', `The pattern did not run: ${clip(failure)}`, hint);
  if (unread) throw new AppError('midserver_result_unread', `The MID Server answered, but ${unread}.`, hint);
  try { return { ...decodeAnswer(payload), processing }; } catch (error) { throw Object.assign(error, { hint }); }
}

/** Every ECC row that answers a request, when there are several: the probe splits a large answer over rows. */
async function answerParts(sdk, request, answer) {
  const rows = await sdk.listStrict('ecc_queue', new URLSearchParams({ sysparm_query: `response_to=${request}^queue=input^ORDERBYsys_created_on`, sysparm_fields: 'sys_id,response_to', sysparm_limit: String(PARTS + 1), sysparm_display_value: 'false' }));
  const ids = rows.map(row => raw(row.sys_id));
  if (rows.some(row => raw(row.response_to) !== request) || (ids.length <= PARTS && !ids.includes(answer))) throw malformed(`asked for the answers to ECC request ${request}, got others`);
  return ids.length > 1 ? ids : [];
}

/** A pattern run by the sys_id of its request or of its answer: { request, answer, decoded, parts }, where parts names every row of a split answer. */
export async function readRun(sdk, sysId, waitSeconds = 0) {
  if (!SYS_ID.test(sysId || '')) throw errUsage('Give the 32-character sys_id of the ECC Queue request or of its answer.');
  if (!(waitSeconds >= 0 && waitSeconds <= 3600)) throw errUsage('--wait takes seconds, 0 to 3600.');
  const row = await queueRow(sdk, sysId);
  if (!row) throw errNotFoundHint('ECC Queue row', sysId, 'The queue is cleaned up regularly, so an old run may be gone. Recent rows: jsn records list --table ecc_queue --query "topic=HorizontalDiscoveryProbe^ORDERBYDESCsys_created_on"');
  if (raw(row.queue) !== 'output') {
    const asked = raw(row.response_to);
    return { request: SYS_ID.test(asked) ? await queueRow(sdk, asked) : null, answer: row, decoded: await decodeRow(sdk, row), parts: SYS_ID.test(asked) ? await answerParts(sdk, asked, sysId) : [] };
  }
  const answer = await waitForCommandResult(sdk, sysId, waitSeconds * 1000, 2000).catch(error => {
    throw error.code === 'midserver_timeout' ? new AppError(error.code, `No answer yet to ECC request ${sysId}.`, `Check again: jsn discovery patterns results ${sysId} --wait ${waitSeconds || 120}`) : error;
  });
  const parts = raw(answer.sys_id) === sysId ? [] : await answerParts(sdk, sysId, raw(answer.sys_id));
  return { request: row, answer: raw(answer.sys_id) === sysId ? row : { ...answer, response_to: sysId }, decoded: await decodeRow(sdk, answer), parts };
}
