// discovery runs: a Discovery run (discovery_status) and the device history it wrote. started and completed on the run are
// counts of probes, not times or devices, and one address can have several history rows in one run.
import { KINDS, SYS_ID, int, malformed, nameArg, pageArgs, raw, read, ref, relatedRows, shown } from './discovery-core.js';
import { errNotFoundHint, errUsage } from './errors.js';

const RUN_FIELDS = 'sys_id,number,state,source,description,discover,dscheduler,started,completed,sys_created_on';
export const DEVICE_FIELDS = 'status,source,cmdb_ci,classified_as,last_state,current_state,issues,sys_created_on';
export const STATES = ['Starting', 'Active', 'Completed', 'Canceled'];

export const describeRun = row => ({ sys_id: raw(row.sys_id), number: raw(row.number), state: raw(row.state), source: shown(row.source), description: shown(row.description), discover: raw(row.discover),
  schedule: ref(row.dscheduler), probes_started: int(row.started), probes_completed: int(row.completed), created: shown(row.sys_created_on) });
/** One device history row. An empty classified_as means not classified and an empty cmdb_ci means no CI. */
export const describeDevice = row => ({ sys_id: raw(row.sys_id), ip: raw(row.source), classified_as: raw(row.classified_as) || null, ci: ref(row.cmdb_ci),
  last_state: shown(row.last_state) || null, ...(shown(row.current_state) ? { current_state: shown(row.current_state) } : {}), issues: int(row.issues) || 0, created: shown(row.sys_created_on) });

export async function listRuns(sdk, { state, query, limit, offset }) {
  const page = pageArgs({ limit, offset });
  if (query !== undefined && (typeof query !== 'string' || /[\r\n]/.test(query))) throw errUsage('--query must be an encoded query on one line.');
  const where = [state && `state=${state}`, query?.trim(), 'ORDERBYDESCsys_created_on^ORDERBYDESCsys_id'].filter(Boolean).join('^');
  const rows = await read(sdk, KINDS.runs.table, where, RUN_FIELDS, page.limit + 1, page.offset);
  const more = rows.length > page.limit;
  return { records: rows.slice(0, page.limit).map(describeRun), pagination: { ...page, has_more: more, ...(more ? { next_offset: page.offset + page.limit } : {}) } };
}

/** One run by number or sys_id. */
export async function resolveRun(sdk, input) {
  const text = nameArg(input, 'The run'), column = SYS_ID.test(text) ? 'sys_id' : 'number';
  const [row] = await read(sdk, KINDS.runs.table, `${column}=${text}`, RUN_FIELDS, 1);
  if (!row) throw errNotFoundHint(KINDS.runs.what, text, 'Give a run number such as DIS0010001, or a sys_id. Recent runs: jsn discovery runs list');
  if (raw(row[column]).toLowerCase() !== text.toLowerCase()) throw malformed(`asked for run ${text}, got ${raw(row.number) || raw(row.sys_id)}`);
  return describeRun(row);
}

export async function showRun(sdk, input, { limit }) {
  const related = relatedRows(sdk, limit), run = await resolveRun(sdk, input);
  const rows = await related.rows('devices', 'discovery_device_history', `status=${run.sys_id}^ORDERBYsource^ORDERBYsys_created_on`, DEVICE_FIELDS, row => raw(row.status) === run.sys_id);
  return { ...run, devices: rows && rows.map(describeDevice), ...related.notes() };
}
