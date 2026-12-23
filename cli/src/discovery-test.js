// discovery patterns test: one pattern run against one host with skip_sensor=true, which asks the instance not to process
// the answer into CIs. The request copies the newest one Discovery sent that host for the pattern, or for any pattern when
// there is none; the probe and credential it was tied to are dropped, so the MID Server picks a credential as in a run.
import { isIP } from 'node:net';
import { ATTACHMENT_MARKER, assertMidServerReady, buildCommandPayload, readQueueAttachment, resolveMidServer } from './commands/midservers.js';
import { requestParameters } from './discovery-answer.js';
import { SYS_ID, malformed, raw, read, resolve, shown } from './discovery-core.js';
import { AppError, CodeNetwork, errNotFoundHint, errUsage } from './errors.js';
import { midNameFromAgent } from './midserver-queue.js';

const TOPIC = 'HorizontalDiscoveryProbe', SENT = `queue=output^topic=${TOPIC}`, NEWEST = '^ORDERBYDESCsys_created_on^ORDERBYDESCsys_id';
// A test's own request is never the one to copy: it may have been made from another pattern's.
const BY_DISCOVERY = `${SENT}^payloadNOT LIKEname="skip_sensor" value="true"`;
const REQUESTS = 100, HOSTS = 50, CIS = 200;
const DROPPED = /^source_?probe$|credential/i;

/** The pattern to run; a shared library only runs inside another pattern. */
async function runnable(sdk, input) {
  const row = await resolve(sdk, 'patterns', input, 'active,cpattern_type,ci_type');
  const type = shown(row.cpattern_type);
  if (/shared|library/i.test(type)) throw errUsage(`"${shown(row.name)}" is a shared library (type ${type}), which cannot run on its own. Test a pattern that uses it.`);
  return { sys_id: raw(row.sys_id), name: shown(row.name), active: raw(row.active) !== 'false', ci_type: raw(row.ci_type) };
}

// Organisations word these their own way, so anything unrecognised is unknown, and any word for production wins.
function tier(text) {
  if (/non.?prod|pre.?prod/i.test(text)) return 'non-production';
  if (/prod|prd|\blive\b|disaster|\bdr\b/i.test(text)) return 'production';
  return /dev|test|\bqa\b|quality|\buat\b|\bsit\b|stag|train|demo|sandbox|\blab\b/i.test(text) ? 'non-production' : 'unknown';
}
const RANK = { 'non-production': 0, unknown: 1, production: 2 };

/** What each address is, from the CIs Discovery linked to it and the CIs that hold it; a production CI outranks any other. */
async function describeHosts(sdk, ips) {
  const about = row => prefix => {
    // used_for is Production by default on a server, so it only counts when environment is empty.
    const field = ['environment', 'used_for'].find((name, index) => shown(row[`${prefix}${index ? 'ref_cmdb_ci_server.' : ''}${name}`]));
    const cell = field && row[`${prefix}${field === 'used_for' ? 'ref_cmdb_ci_server.' : ''}${field}`];
    return { ...(field ? { [field]: shown(cell) } : {}), tier: field ? tier(`${raw(cell)} ${shown(cell)}`) : 'unknown' };
  };
  const [history, addressed] = await Promise.all([
    read(sdk, 'discovery_device_history', `sourceIN${ips}^cmdb_ciISNOTEMPTY${NEWEST}`, 'sys_id,source,cmdb_ci,cmdb_ci.environment,cmdb_ci.ref_cmdb_ci_server.used_for', CIS + 1),
    read(sdk, 'cmdb_ci', `ip_addressIN${ips}^ORDERBYsys_id`, 'sys_id,name,ip_address,environment,ref_cmdb_ci_server.used_for', CIS + 1),
  ]);
  const found = [...history.map(row => ({ ip: raw(row.source), ci: { sys_id: raw(row.cmdb_ci), name: shown(row.cmdb_ci) }, ...about(row)('cmdb_ci.') })),
    ...addressed.map(row => ({ ip: raw(row.ip_address), ci: { sys_id: raw(row.sys_id), name: shown(row.name) }, ...about(row)('') }))];
  if (found.some(({ ip }) => !ips.includes(ip))) throw malformed('a CI is not for an address that was asked for');
  const strength = { production: 0, 'non-production': 1, unknown: 2 };
  // History is read newest first, so it is only short of an address that has no row in what was read.
  return { cut: addressed.length > CIS || (history.length > CIS && ips.some(ip => !history.some(row => raw(row.source) === ip))),
    of: ip => found.filter(row => row.ip === ip).sort((a, b) => strength[a.tier] - strength[b.tier])[0] || { ip, ci: null, tier: 'unknown' } };
}

const sentTo = (sdk, where) => read(sdk, 'ecc_queue', `${BY_DISCOVERY}^${where}${NEWEST}`, 'sys_id,source,agent,sys_created_on', REQUESTS + 1);
const addresses = rows => [...new Set(rows.map(row => raw(row.source)).filter(isIP))].slice(0, HOSTS);

/** Hosts this pattern was sent to, or its CI type was found on, that still have a request to copy: non-production first. */
async function candidates(sdk, pattern, limit) {
  let basis = 'pattern', requests = await sentTo(sdk, `payloadLIKE${pattern.sys_id}`);
  if (!addresses(requests).length && /^\w+$/.test(pattern.ci_type) && !SYS_ID.test(pattern.ci_type)) {
    basis = 'ci_type';
    const ips = addresses(await read(sdk, 'discovery_device_history', `cmdb_ci.sys_class_name=${pattern.ci_type}^sourceISNOTEMPTY${NEWEST}`, 'sys_id,source', REQUESTS));
    requests = ips.length ? await sentTo(sdk, `sourceIN${ips}`) : [];
  }
  const ips = addresses(requests);
  if (!ips.length) throw errNotFoundHint('Request to copy for pattern', pattern.name, 'The ECC Queue holds no Discovery request for this pattern or its CI type. Run Discovery against a test host first, or name a host with --target <ip>.');
  const hosts = await describeHosts(sdk, ips);
  const rows = ips.map(ip => {
    const last = requests.find(row => raw(row.source) === ip);
    return { ...hosts.of(ip), last_run: raw(last.sys_created_on), mid_server: midNameFromAgent(raw(last.agent)) || raw(last.agent) || null };
  }).sort((a, b) => RANK[a.tier] - RANK[b.tier]);
  return { basis, rows: rows.slice(0, limit), total: rows.length, cut: requests.length > REQUESTS || ips.length === HOSTS || rows.length > limit, unread: hosts.cut };
}

/** The request a run would queue: the newest one sent to this host, for this pattern if there is one, since what a request carries depends on its pattern. */
async function plan(sdk, pattern, ip) {
  const newest = where => read(sdk, 'ecc_queue', `${BY_DISCOVERY}^source=${ip}${where}${NEWEST}`, 'sys_id,queue,topic,name,source,agent,payload,sys_created_on', 1);
  const sent = (await newest(`^payloadLIKE${pattern.sys_id}`))[0] ?? (await newest(''))[0];
  if (!sent) throw errNotFoundHint('Discovery request to', ip, 'A test copies the newest pattern request Discovery sent to the host, and the ECC Queue holds none. Run Discovery against it first.');
  const id = raw(sent.sys_id), hint = `The request: jsn records show --table ecc_queue ${id}`;
  if (raw(sent.source) !== ip || raw(sent.queue) !== 'output' || raw(sent.topic) !== TOPIC) throw malformed(`ECC row ${id} is not a pattern request to ${ip}`);
  const attached = ATTACHMENT_MARKER.test(raw(sent.payload).trim());
  const before = requestParameters(attached ? (await readQueueAttachment(sdk, id, hint, { what: 'The request to copy', row: 'ECC output' })).text : sent.payload);
  if (!before || !Object.keys(before).length) throw new AppError('unsupported_template', `The newest request to ${ip} is not a list of name and value parameters, so it cannot be copied.`, hint);
  const mid = midNameFromAgent(raw(sent.agent));
  if (!mid) throw new AppError('unsupported_template', `The newest request to ${ip} went to ${raw(sent.agent) || 'no agent'}, not to one MID Server.`, hint);
  const agent = await resolveMidServer(sdk, mid, { partial: false });
  let blocked = null;
  try { assertMidServerReady(agent); } catch (error) { blocked = error; }
  const set = { pattern: pattern.name, patternId: pattern.sys_id, skip_sensor: 'true' }, names = Object.keys(before);
  const removed = names.filter(name => DROPPED.test(name));
  const host = await describeHosts(sdk, [ip]);
  return {
    unread: host.cut, blocked, borrowed: before.patternId !== pattern.sys_id,
    shown: { target: host.of(ip), mid_server: mid, copied_from: { sys_id: id, sent: raw(sent.sys_created_on), pattern: before.pattern ?? null }, parameters: { kept: names.filter(name => !(name in set) && !removed.includes(name)), replaced: names.filter(name => name in set), removed, added: Object.keys(set).filter(name => !names.includes(name)) } },
    row: { agent: raw(sent.agent), topic: TOPIC, queue: 'output', name: raw(sent.name), source: ip,
      payload: buildCommandPayload('', { ...Object.fromEntries(Object.entries(before).filter(([name]) => !removed.includes(name))), ...set }) },
  };
}

/** What a test would do. With no target it ranks the hosts it could use, and plans the first only when it is known not to be production. */
export async function planTest(sdk, input, { target, limit = 10 } = {}) {
  if (target !== undefined && !isIP(target)) throw errUsage(`--target takes one IP address, not "${target}".`);
  if (!Number.isInteger(limit) || limit < 1 || limit > HOSTS) throw errUsage(`--limit must be an integer from 1 to ${HOSTS}.`);
  const pattern = await runnable(sdk, input);
  const list = target === undefined ? await candidates(sdk, pattern, limit) : null;
  if (target !== undefined) return { pattern, list, plan: await plan(sdk, pattern, target) };
  if (list.rows[0].tier !== 'non-production') return { pattern, list, plan: null };
  // A first host that cannot be planned, for example when its MID Server is gone, must not hide the others.
  try { return { pattern, list, plan: await plan(sdk, pattern, list.rows[0].ip) }; } catch (error) { return { pattern, list, plan: null, unplanned: error.message }; }
}

/** Queue the planned request, once, and return its sys_id and the parameters the instance added to it. */
export async function queueTest(sdk, { row, blocked, shown: { copied_from } }) {
  if (blocked) throw blocked;
  const unsure = why => new AppError('discovery_test_unknown', `${why}, so the request may or may not be queued.`,
    `Look before running it again. A row created just now is this request: jsn records list --table ecc_queue --query "${SENT}^source=${row.source}^sys_id!=${copied_from.sys_id}${NEWEST}" --fields sys_created_on,name,state --limit 1`);
  let saved;
  try { saved = await sdk.create('ecc_queue', row); } catch (error) {
    // A 4xx is the instance's refusal; a timeout, dropped connection, 5xx or unreadable 2xx may follow a row it inserted.
    if (error instanceof AppError && error.code !== CodeNetwork && !(error.status >= 500) && !(error.status >= 200 && error.status < 300)) throw error;
    throw unsure(`The insert failed (${error.message.replace(/\.$/, '')})`);
  }
  const id = raw(saved?.sys_id);
  if (!SYS_ID.test(id)) throw unsure('ServiceNow did not return the sys_id of the queued request');
  // A field ACL or a business rule can change what is stored, and the row runs as stored. ServiceNow's own rule adds credential affinities, so a parameter it added is reported, not refused.
  const asked = requestParameters(row.payload), stored = requestParameters(saved.payload) || {};
  const changed = [...['agent', 'topic', 'queue', 'source'].filter(field => raw(saved[field]) !== row[field]), ...Object.keys(asked).filter(name => asked[name] !== stored[name]).map(name => `parameter ${name}`)];
  if (changed.length) throw new AppError('discovery_test_changed', `ECC request ${id} was queued, but ServiceNow stored something else in: ${changed.join(', ')}. It is not the test that was asked for.`, `What was stored: jsn records show --table ecc_queue ${id}`);
  return { request: id, added: Object.keys(stored).filter(name => !(name in asked)) };
}
