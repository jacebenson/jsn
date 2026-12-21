import { errUsage } from './errors.js';
import { RUN_AS, runAsOf } from './flow-run-notes.js';

const TABLE = 'sys_flow_execution_setting';
// The table's choice values. An empty field leaves the instance-wide property in force.
const LEVELS = { reporting: ['OFF', 'BASIC', 'FULL', 'TRACE'], logging: ['DEBUG', 'INFO', 'WARN', 'ERROR'] };
const raw = value => value && typeof value === 'object' ? String(value.value ?? '') : String(value ?? '');
const shown = level => level || 'not set';
const describe = (changes, from) => Object.entries(changes).map(([field, level]) => from ? `${field} ${shown(from[field])} -> ${level}` : `${field} ${level}`).join(', ');

export function requestedLevels(argv) {
  const requested = {};
  for (const [field, levels] of Object.entries(LEVELS)) {
    if (argv[field] === undefined) continue;
    const level = typeof argv[field] === 'string' ? argv[field].trim().toUpperCase() : '';
    if (!levels.includes(level)) throw errUsage(`--${field} must be one of ${levels.join(', ')}.`);
    requested[field] = level;
  }
  return requested;
}

export function requestedRunAs(argv) {
  const value = argv['run-as'] ?? argv.runAs;
  if (value === undefined) return undefined;
  const runAs = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!['user', 'system'].includes(runAs)) throw errUsage('--run-as must be user or system.');
  return runAs;
}

const one = async (sdk, table, id, fields) => {
  const rows = await sdk.listStrict(table, new URLSearchParams({ sysparm_query: `sys_id=${id}`, sysparm_fields: fields, sysparm_limit: '1', sysparm_display_value: 'false' }));
  if (!rows[0] || raw(rows[0].sys_id) !== id) throw new Error(`${table} did not return ${id}.`);
  return rows[0];
};
// The flow record holds the value Flow Designer edits; a published flow runs its master snapshot, which keeps its own.
async function readRunAs(sdk, id) {
  const flow = await one(sdk, 'sys_hub_flow', id, 'sys_id,run_as,master_snapshot');
  const snapshot = raw(flow.master_snapshot) || null;
  const published = snapshot ? runAsOf((await one(sdk, 'sys_hub_flow_snapshot', snapshot, 'sys_id,run_as')).run_as) : null;
  return { value: runAsOf(flow.run_as), published, snapshot };
}
const runAsNote = ({ value, published }, flow) => (!published ? `The ${flow.type} is not published, so this takes effect when it is.`
  : published === value ? `The published ${flow.type} runs as ${RUN_AS[value]}.`
    : `The published ${flow.type} still runs as ${RUN_AS[published]}. Publishing again with no other change keeps that: the platform applies this the next time the ${flow.type}'s steps are saved (flows update or Flow Designer) and it is published.`);

async function readSetting(sdk, source, sourceType) {
  const rows = await sdk.listStrict(TABLE, new URLSearchParams({ sysparm_query: `source=${source}^source_type=${sourceType}`, sysparm_fields: 'sys_id,source,source_type,reporting,logging', sysparm_limit: '2', sysparm_display_value: 'false' }));
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) throw Object.assign(new Error(`Malformed table response for ${TABLE}`), { code: 'malformed_response' });
  if (rows.some(row => raw(row.source) !== source || raw(row.source_type) !== sourceType)) throw new Error(`${TABLE} returned a row for a different source.`);
  if (rows.length > 1) throw errUsage(`More than one ${TABLE} row exists for ${source}; remove the extra one in Workflow Studio first. Nothing was written.`);
  return rows[0] ? { sys_id: raw(rows[0].sys_id), reporting: raw(rows[0].reporting), logging: raw(rows[0].logging) } : null;
}

// flow: { sys_id, name, type, table } where table is sys_hub_flow or sys_hub_action_type_definition.
export async function setFlowSettings(sdk, { flow, requested, runAs, write, rerunFlags = [] }) {
  const setting = await readSetting(sdk, flow.sys_id, flow.table);
  const who = flow.table === 'sys_hub_flow' ? await readRunAs(sdk, flow.sys_id) : null;
  const changes = Object.fromEntries(Object.entries(requested).filter(([field, level]) => setting?.[field] !== level));
  const runAsChange = runAs && who.value !== runAs ? runAs : null;
  const note = flow.type === 'subflow' || flow.type === 'action' ? `When this ${flow.type} runs from a flow, the parent flow's setting applies.` : null;
  const runAsData = who && { before: who.value, ...(runAs ? { requested: runAs } : {}), published: who.published, snapshot: who.snapshot,
    ...(!runAsChange && who.published && who.published !== who.value ? { note: runAsNote(who, flow) } : {}) };
  const base = { flow, table: TABLE, setting, requested, changes, note, ...(runAsData ? { run_as: runAsData } : {}) };
  const pending = Object.keys(changes).length;
  if (!write || !(pending || runAsChange)) {
    const flags = [...Object.entries(changes).flatMap(([field, level]) => [`--${field}`, level]), ...(runAsChange ? ['--run-as', runAsChange] : [])];
    const rerun = flags.length ? ['jsn', 'flows', 'settings', flow.sys_id, ...rerunFlags, ...flags, '--yes'].join(' ') : null;
    return { ...base, written: false, verified: null, after: null, rerun };
  }
  if (setting && pending) await sdk.update(TABLE, setting.sys_id, changes);
  else if (pending) await sdk.create(TABLE, { source: flow.sys_id, source_type: flow.table, ...changes });
  if (runAsChange) await sdk.update('sys_hub_flow', flow.sys_id, { run_as: runAsChange });
  // The write happened; a failed read-back is reported as unverified, never thrown away as an error.
  let after = null, whoAfter = null, verificationError;
  try {
    after = await readSetting(sdk, flow.sys_id, flow.table);
    if (runAsChange) whoAfter = await readRunAs(sdk, flow.sys_id);
  } catch (error) { verificationError = error.message; }
  const verified = (!pending || (Boolean(after) && Object.entries(changes).every(([field, level]) => after[field] === level))) && (!runAsChange || whoAfter?.value === runAsChange);
  const ranAs = runAsChange ? { ...runAsData, after: whoAfter?.value ?? null, ...(whoAfter ? { published: whoAfter.published, note: runAsNote(whoAfter, flow) } : {}) } : runAsData;
  return { ...base, ...(ranAs ? { run_as: ranAs } : {}), written: true, verified, after, rerun: null, ...(verificationError ? { verification_error: verificationError } : {}) };
}

// The run_as part of a summary: what changes, or what it is.
const runAsPart = ({ run_as: who }, from) => (!who ? '' : who.requested && who.requested !== who.before ? `run_as ${from ? `${who.before} -> ` : ''}${who.requested}` : '');

export function flowSettingsSummary(data) {
  const { flow, setting, requested, changes, written, verified, after, run_as: who } = data;
  const name = `${flow.type} "${flow.name}"`;
  const Name = `${name[0].toUpperCase()}${name.slice(1)}`;
  const parts = from => [Object.keys(changes).length ? describe(changes, from) : '', runAsPart(data, from)].filter(Boolean).join(', ');
  if (written) return verified ? `Set ${parts()} on ${name}${Object.keys(changes).length ? ` in ${TABLE} ${after.sys_id}` : ''}; read back and verified` : `Wrote ${parts()} for ${name} but the read-back did not confirm it`;
  if (parts()) return `Preview for ${name}: ${parts(setting || {})}; nothing written`;
  if (Object.keys(requested).length || who?.requested) return `${Name} already has ${[Object.keys(requested).length ? describe(requested) : '', who?.requested ? `run_as ${who.requested}` : ''].filter(Boolean).join(', ')}; nothing written`;
  const levels = setting ? `reporting ${shown(setting.reporting)}, logging ${shown(setting.logging)} in ${TABLE} ${setting.sys_id}` : `no readable ${TABLE} row, so the instance-wide levels apply`;
  return `${Name}: ${levels}${who ? `; runs as ${RUN_AS[who.before]}` : ''}`;
}

export function formatFlowSettings(data) {
  const { flow, setting, changes, written, verified, after, note, rerun, run_as: who } = data;
  // After a write the row as read back is the truth; before one, the change is what would be written.
  const current = written ? after : setting;
  const lines = [`${flow.name} (${flow.type} ${flow.sys_id}): ${current ? `${TABLE} ${current.sys_id}` : written && Object.keys(changes).length ? `${TABLE} row not read back` : `no readable ${TABLE} row, so the instance-wide levels apply`}`];
  for (const field of Object.keys(LEVELS)) {
    const from = shown(setting?.[field]), to = written ? after && shown(after[field]) : changes[field];
    lines.push(`  ${field[0].toUpperCase()}${field.slice(1)}: ${from}${to && to !== from ? ` -> ${to}` : ''}`);
  }
  if (who) {
    const to = written ? who.after : who.requested;
    lines.push(`  Run as: ${RUN_AS[who.before]}${to && to !== who.before ? ` -> ${RUN_AS[to]}` : to === null ? ' -> not read back' : ''}`);
  }
  if (['FULL', 'TRACE'].includes(changes.reporting)) lines.push('Full and Trace keep every step input and output value. ServiceNow advises them for debugging on non-production instances only; lower the level again when done.');
  if (note) lines.push(note);
  if (who?.note) lines.push(who.note);
  if (rerun) lines.push('', `Preview only; nothing written. To write: ${rerun}`);
  else if (written) lines.push('', verified ? `Written and read back${Object.keys(changes).length ? `: ${TABLE} ${after.sys_id}` : ''}.` : `Written, but the read-back does not show what was asked${data.verification_error ? ` (${data.verification_error})` : ''}. Check ${TABLE} for source ${flow.sys_id}${who?.requested ? ` and sys_hub_flow ${flow.sys_id} run_as` : ''}.`);
  else if (Object.keys(data.requested).length || who?.requested) lines.push('', 'Already as requested; nothing written.');
  return lines.join('\n');
}
