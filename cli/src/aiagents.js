// AI Agent Studio, read-only: agents with their tools, workflows and triggers, agentic workflows, recent executions and
// where each failed, and an audit of broken links. Nothing here runs an agent or calls a model.
//
// Agent, tool, workflow and trigger columns are the ones the ServiceNow SDK's AiAgent and AiAgenticWorkflow writers set:
// sn_aia_agent, sn_aia_agent_config (agent), sn_aia_agent_tool_m2m (agent, tool), sn_aia_tool (type, target_document_table,
// target_document), sn_aia_usecase, sn_aia_team_member (agent, usecase), sn_aia_trigger_configuration (usecase) and
// sn_aia_trigger_agent_usecase_m2m (related_resource_table, related_resource_record, trigger_configuration). The docs name
// the execution tables but not their columns, so those are found in the dictionary: by the table a reference points at,
// and by the labels the docs give (Objective, Execution state, State reason). A missing table means AI Agent Studio
// (com.snc.sn_aia) is not installed, which is said plainly rather than passed on as an HTTP 400.
import { AppError, CodeAmbiguous, CodeAPI, CodeNotFound, errNotFoundHint, errUsage, errUsageHint } from './errors.js';
import { assertSafeExactMatch } from './helpers.js';
import { isSysId } from './resolve-record.js';

export const AIA = 'AI Agent Studio (plugin com.snc.sn_aia)';
const CHILDREN = 500;
const CAP = 2000;
const WINDOW = 500;
const TABLE = /^[a-z][a-z0-9_]*$/;
const FAILED = /fail|error/i;
export const raw = value => String(value && typeof value === 'object' ? value.value ?? '' : value ?? '');
export const shown = value => String(value && typeof value === 'object' ? value.display_value || value.value || '' : value ?? '');
export const isOn = value => ['true', '1'].includes(raw(value));
const int = value => /^-?\d+$/.test(raw(value)) ? Number(raw(value)) : null;
const clip = (text, n = 200) => text.length > n ? `${text.slice(0, n - 1)}…` : text;

export function bounds(limit, offset = 0, max = 200) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > max) throw errUsage(`--limit must be an integer from 1 to ${max}.`);
  if (!Number.isSafeInteger(offset) || offset < 0) throw errUsage('--offset must be a nonnegative integer.');
}
export async function read(sdk, table, query, fields, limit, { offset = 0, display = false, meta } = {}) {
  const params = new URLSearchParams({ sysparm_query: query, sysparm_fields: fields, sysparm_limit: String(limit), sysparm_offset: String(offset), sysparm_display_value: display ? 'all' : 'false', sysparm_exclude_reference_link: 'true' });
  const rows = await sdk.listStrict(table, params, meta ? { responseMetadata: meta } : {});
  if (rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) throw new AppError(CodeAPI, `${table} returned malformed rows.`);
  return rows;
}
export const absent = error => error?.status === 400 && /Invalid table/i.test(error?.message || '');
export const notInstalled = (plugin, table, hint, cause = null) => new AppError(CodeNotFound, `${plugin} is not installed on this instance: the table ${table} does not exist.`, hint, 400, cause);
// The table a command starts from: one that does not exist means the plugin is absent, never an empty list.
async function readMain(sdk, table, ...args) {
  try { return await read(sdk, table, ...args); }
  catch (error) { if (absent(error)) throw notInstalled(AIA, table, 'jsn plugins show com.snc.sn_aia shows whether it can be installed.', error); throw error; }
}
// Rows whose `field` is one of `ids`; a row outside them is the instance misreporting, and a cut read is said.
export async function children(sdk, table, field, ids, fields, warnings, { where = '', order = '', display = false } = {}) {
  const rows = [];
  for (let at = 0; at < ids.length && rows.length <= CHILDREN; at += 100) rows.push(...await read(sdk, table, `${where}${field}IN${ids.slice(at, at + 100).join(',')}${order}`, [...new Set([field, ...fields.split(',')])].join(','), CHILDREN + 1, { display }));
  if (rows.some(row => !ids.includes(raw(row[field])))) throw new AppError(CodeAPI, `${table} returned a row outside the ${field} values asked for.`);
  if (rows.length > CHILDREN) warnings.push(`Only the first ${CHILDREN} ${table} rows were read, so some are missing below.`);
  return rows.slice(0, CHILDREN);
}
const page = (rows, limit, offset) => ({ rows: rows.slice(0, limit), pagination: { limit, offset, has_more: rows.length > limit, next_offset: rows.length > limit ? offset + limit : null } });
// Whole-table read for the audit; `cut` says the table held more than CAP rows.
async function all(sdk, table, query, fields) {
  const rows = await read(sdk, table, query, fields, CAP + 1);
  return { rows: rows.slice(0, CAP), cut: rows.length > CAP };
}
// Whether a table exists, for when the dictionary shows none of its columns: only a missing table is absence.
export async function exists(sdk, table) {
  try { await read(sdk, table, '', 'sys_id', 1); return true; } catch (error) { if (absent(error)) return false; throw error; }
}
// Which of `ids` exist in `table`, by sys_id, 100 at a time.
async function existing(sdk, table, ids) {
  const found = new Set();
  for (let at = 0; at < ids.length; at += 100) for (const row of await read(sdk, table, `sys_idIN${ids.slice(at, at + 100).join(',')}`, 'sys_id', 101)) found.add(raw(row.sys_id));
  return found;
}

// The dictionary's columns per table: name, label, type and the table a reference points at.
export async function dictionary(sdk, query) {
  const rows = await read(sdk, 'sys_dictionary', `${query}^elementISNOTEMPTY`, 'name,element,column_label,internal_type,reference', CAP + 1);
  if (rows.length > CAP) throw new AppError(CodeAPI, `More than ${CAP} dictionary rows match ${query}, so the columns cannot be worked out.`);
  const tables = new Map();
  for (const row of rows) {
    if (!tables.has(raw(row.name))) tables.set(raw(row.name), []);
    tables.get(raw(row.name)).push({ name: raw(row.element), label: raw(row.column_label), type: raw(row.internal_type), reference: raw(row.reference) });
  }
  return tables;
}
// A column by the table it references, else by name, else by label; null when the dictionary has none.
export function column(columns = [], { reference, names = [], label } = {}) {
  if (reference) {
    const refs = columns.filter(c => c.type === 'reference' && (typeof reference === 'string' ? c.reference === reference : reference.test(c.reference)));
    return (refs.find(c => names.includes(c.name)) ?? refs[0])?.name ?? null;
  }
  return (names.map(n => columns.find(c => c.name === n)).find(Boolean) ?? (label ? columns.find(c => label.test(c.label)) : null))?.name ?? null;
}

// ---- finding an agent or a workflow

async function find(sdk, table, kind, identifier, fields, hint) {
  const value = String(identifier ?? '').trim();
  if (!value) throw errUsage(`Name the ${kind} by sys_id, name or internal name.`);
  try { assertSafeExactMatch(value); } catch (error) { throw errUsageHint(error.message, `Name the ${kind} by its sys_id instead.`); }
  for (const field of isSysId(value) ? ['sys_id'] : ['name', 'internal_name']) {
    const rows = await readMain(sdk, table, `${field}=${value}`, fields, 21);
    if (rows.length > 1) throw new AppError(CodeAmbiguous, `${rows.length > 20 ? 'More than 20' : rows.length} ${kind}s match "${value}". Name one by sys_id.`, rows.slice(0, 20).map(row => `${raw(row.sys_id)}  ${raw(row.name)}`).join('\n'));
    if (rows.length && raw(rows[0][field]).toLowerCase() !== value.toLowerCase()) throw new AppError(CodeAPI, `${table} returned ${raw(rows[0][field]) || 'a row'} when asked for ${field} ${value}.`);
    if (rows.length) return rows[0];
  }
  throw errNotFoundHint(kind[0].toUpperCase() + kind.slice(1), value, hint);
}
const AGENT_FIELDS = 'sys_id,name,description,role,instructions,active,agent_type,channel,external,advanced_mode,internal_name,sys_scope,sys_updated_on';
export const findAgent = (sdk, identifier) => find(sdk, 'sn_aia_agent', 'AI agent', identifier, AGENT_FIELDS, 'jsn aiagents list --all lists them.');
const WORKFLOW_FIELDS = 'sys_id,name,description,active,execution_mode,team,internal_name,sys_scope';
export const findWorkflow = (sdk, identifier) => find(sdk, 'sn_aia_usecase', 'agentic workflow', identifier, WORKFLOW_FIELDS, 'jsn aiagents workflows --all lists them.');

const configView = rows => rows.length ? { active: rows.some(row => isOn(row.active)), public: rows.some(row => isOn(row.public)), run_as_user: raw(rows[0].run_as_user) || null } : null;

// ---- list

export async function listAgents(sdk, { all: every = false, limit = 50, offset = 0 } = {}) {
  bounds(limit, offset);
  const { rows, pagination } = page(await readMain(sdk, 'sn_aia_agent', `${every ? '' : 'active=true^'}ORDERBYname^ORDERBYsys_id`, 'sys_id,name,description,active,agent_type,channel,external,internal_name', limit + 1, { offset }), limit, offset);
  const ids = rows.map(row => raw(row.sys_id)), warnings = [];
  const links = await children(sdk, 'sn_aia_agent_tool_m2m', 'agent', ids, 'tool,active', warnings);
  const members = await children(sdk, 'sn_aia_team_member', 'agent', ids, 'usecase', warnings);
  const configs = await children(sdk, 'sn_aia_agent_config', 'agent', ids, 'active,public,run_as_user', warnings);
  const activeTools = new Set((await children(sdk, 'sn_aia_tool', 'sys_id', [...new Set(links.map(link => raw(link.tool)).filter(isSysId))], 'active', warnings)).filter(t => isOn(t.active)).map(t => raw(t.sys_id)));
  const agents = rows.map(row => {
    const id = raw(row.sys_id), mine = (list, field = 'agent') => list.filter(link => raw(link[field]) === id);
    return { sys_id: id, name: raw(row.name), description: raw(row.description), active: isOn(row.active), type: raw(row.agent_type) || 'internal', channel: raw(row.channel), external: isOn(row.external),
      config: configView(mine(configs)), tools: mine(links).filter(link => isOn(link.active) && activeTools.has(raw(link.tool))).length, workflows: new Set(mine(members).map(m => raw(m.usecase)).filter(Boolean)).size };
  });
  return { counts: { agents: agents.length, active: agents.filter(a => a.active).length, without_tools: agents.filter(a => a.active && !a.tools).length }, agents, warnings, pagination };
}

export function formatList(data) {
  const lines = data.agents.map(a => `${a.name} [${a.sys_id}]: ${a.active ? 'active' : 'inactive'}${a.config && !a.config.active ? ' (its config is inactive)' : ''}, ${a.type}, ${a.tools} tool(s), ${a.workflows} workflow(s)`);
  if (!lines.length) lines.push('No AI agents match.');
  return [...lines, ...data.warnings.map(text => `! ${text}`), '', `${data.counts.agents} agent(s), ${data.counts.active} active, ${data.counts.without_tools} active with no tools${data.pagination.has_more ? `; more from --offset ${data.pagination.next_offset}` : ''}.`].join('\n');
}

// ---- show

const triggerView = row => ({ sys_id: raw(row.sys_id), name: raw(row.name), active: isOn(row.active), table: raw(row.target_table), channel: raw(row.channel), condition: raw(row.condition), run_as: raw(row.run_as), schedule: raw(row.trigger_strategy) || raw(row.run_period) || null });
const TRIGGER_FIELDS = 'sys_id,name,active,target_table,channel,condition,run_as,trigger_strategy,run_period,usecase';

export async function showAgent(sdk, identifier) {
  const row = await findAgent(sdk, identifier);
  const id = raw(row.sys_id), warnings = [];
  const agent = { sys_id: id, name: raw(row.name), description: raw(row.description), role: raw(row.role), instructions: raw(row.instructions), active: isOn(row.active), type: raw(row.agent_type) || 'internal',
    channel: raw(row.channel), external: isOn(row.external), advanced_mode: isOn(row.advanced_mode), internal_name: raw(row.internal_name), scope: raw(row.sys_scope), updated: raw(row.sys_updated_on) };
  const config = configView(await children(sdk, 'sn_aia_agent_config', 'agent', [id], 'active,public,run_as_user', warnings));

  const links = await children(sdk, 'sn_aia_agent_tool_m2m', 'agent', [id], 'sys_id,name,tool,active,execution_mode,max_auto_executions,display_output', warnings, { order: '^ORDERBYname' });
  const toolRows = await children(sdk, 'sn_aia_tool', 'sys_id', [...new Set(links.map(link => raw(link.tool)).filter(isSysId))], 'sys_id,name,type,active,target_document_table,target_document', warnings);
  const tools = links.map(link => {
    const tool = toolRows.find(t => raw(t.sys_id) === raw(link.tool));
    const base = { link: raw(link.sys_id), name: raw(link.name), active: isOn(link.active), execution_mode: raw(link.execution_mode), max_auto_executions: int(link.max_auto_executions), display_output: isOn(link.display_output) };
    if (!tool) { warnings.push(`The tool link ${base.link}${base.name ? ` (${base.name})` : ''} points at ${raw(link.tool) || 'no tool'}, which was not found or cannot be read.`); return { ...base, tool: { sys_id: raw(link.tool), missing: true } }; }
    if (base.active && !isOn(tool.active)) warnings.push(`${base.name || raw(tool.name)} is linked but the tool itself is inactive.`);
    return { ...base, name: base.name || raw(tool.name), tool: { sys_id: raw(tool.sys_id), name: raw(tool.name), type: raw(tool.type), active: isOn(tool.active), target_table: raw(tool.target_document_table), target: raw(tool.target_document) } };
  });

  const members = await children(sdk, 'sn_aia_team_member', 'agent', [id], 'usecase,team', warnings);
  const usecaseIds = [...new Set(members.map(m => raw(m.usecase)).filter(isSysId))];
  const usecases = await children(sdk, 'sn_aia_usecase', 'sys_id', usecaseIds, 'sys_id,name,active,execution_mode', warnings);
  const flowTriggers = await children(sdk, 'sn_aia_trigger_configuration', 'usecase', usecaseIds, TRIGGER_FIELDS, warnings);
  const workflows = usecaseIds.map(uid => {
    const usecase = usecases.find(u => raw(u.sys_id) === uid);
    if (!usecase) { warnings.push(`This agent is a member of workflow ${uid}, which was not found or cannot be read.`); return { sys_id: uid, missing: true }; }
    return { sys_id: uid, name: raw(usecase.name), active: isOn(usecase.active), execution_mode: raw(usecase.execution_mode), triggers: flowTriggers.filter(t => raw(t.usecase) === uid).map(triggerView) };
  });

  const maps = await children(sdk, 'sn_aia_trigger_agent_usecase_m2m', 'related_resource_record', [id], 'sys_id,trigger_configuration,active', warnings, { where: 'related_resource_table=sn_aia_agent^' });
  const triggerRows = await children(sdk, 'sn_aia_trigger_configuration', 'sys_id', [...new Set(maps.map(m => raw(m.trigger_configuration)).filter(isSysId))], TRIGGER_FIELDS, warnings);
  const triggers = maps.map(map => {
    const trigger = triggerRows.find(t => raw(t.sys_id) === raw(map.trigger_configuration));
    if (!trigger) { warnings.push(`Trigger link ${raw(map.sys_id)} points at ${raw(map.trigger_configuration) || 'no trigger'}, which was not found or cannot be read.`); return { sys_id: raw(map.trigger_configuration), missing: true }; }
    return { ...triggerView(trigger), active: isOn(map.active) && isOn(trigger.active) };
  });

  if (!agent.active) warnings.unshift('This agent is inactive.');
  else if (config && !config.active) warnings.unshift('This agent is active but its AI Agent config (sn_aia_agent_config) is inactive.');
  if (agent.active && !tools.some(t => t.active && t.tool.active)) warnings.push('This agent has no active tool.');
  return { agent, config, tools, workflows, triggers, warnings, runs: `jsn aiagents runs --agent ${id}` };
}

export function formatShow(data) {
  const a = data.agent, c = data.config;
  const lines = [`${a.name} [${a.sys_id}]`, `  ${a.active ? 'Active' : 'Inactive'}, ${a.type}${a.external ? ', external' : ''}, channel ${a.channel || '-'}${a.internal_name ? `, internal name ${a.internal_name}` : ''}; updated ${a.updated || '?'} UTC`];
  if (c) lines.push(`  Config: ${c.active ? 'active' : 'inactive'}, ${c.public ? 'public' : 'not public'}${c.run_as_user ? `, runs as ${c.run_as_user}` : ''}`);
  if (a.description) lines.push(`  ${clip(a.description)}`);
  if (a.role) lines.push(`  Role: ${clip(a.role)}`);
  lines.push(...data.warnings.map(text => `! ${text}`), '', `Tools (${data.tools.length})`);
  for (const t of data.tools) lines.push(t.tool.missing ? `  ${t.name || t.link}: missing tool ${t.tool.sys_id}` : `  ${t.name} (${t.tool.type}${t.tool.target_table && t.tool.target_table !== 'sn_aia_tool' ? ` ${t.tool.target_table} ${t.tool.target}` : ''})${t.active ? '' : ', link inactive'}${t.tool.active ? '' : ', tool inactive'}, ${t.execution_mode || 'autopilot'}`);
  lines.push(`Workflows (${data.workflows.length})`);
  for (const w of data.workflows) {
    lines.push(w.missing ? `  ${w.sys_id}: not found` : `  ${w.name} [${w.sys_id}]${w.active ? '' : ', inactive'}`);
    for (const t of w.triggers || []) lines.push(`    Trigger ${t.name} [${t.sys_id}]${t.active ? '' : ' (inactive)'}: ${t.table || t.channel || t.schedule || '-'}${t.condition ? ` where ${t.condition}` : ''}`);
  }
  lines.push(`Triggers on the agent (${data.triggers.length})`);
  for (const t of data.triggers) lines.push(t.missing ? `  ${t.sys_id}: not found` : `  ${t.name}${t.active ? '' : ' (inactive)'}: ${t.table || t.channel || t.schedule || '-'}${t.condition ? ` where ${t.condition}` : ''}`);
  lines.push('', `Recent runs: ${data.runs}`);
  return lines.join('\n');
}

// ---- workflows

export async function listWorkflows(sdk, { all: every = false, limit = 50, offset = 0 } = {}) {
  bounds(limit, offset);
  const { rows, pagination } = page(await readMain(sdk, 'sn_aia_usecase', `${every ? '' : 'active=true^'}ORDERBYname^ORDERBYsys_id`, WORKFLOW_FIELDS, limit + 1, { offset }), limit, offset);
  const ids = rows.map(row => raw(row.sys_id)), warnings = [];
  const members = await children(sdk, 'sn_aia_team_member', 'usecase', ids, 'agent', warnings);
  const agentRows = await children(sdk, 'sn_aia_agent', 'sys_id', [...new Set(members.map(m => raw(m.agent)).filter(isSysId))], 'sys_id,name,active', warnings);
  const triggers = await children(sdk, 'sn_aia_trigger_configuration', 'usecase', ids, TRIGGER_FIELDS, warnings);
  const workflows = rows.map(row => {
    const id = raw(row.sys_id), notes = [];
    const agents = members.filter(m => raw(m.usecase) === id).map(m => {
      const agent = agentRows.find(a => raw(a.sys_id) === raw(m.agent));
      if (!agent) notes.push(`Its member agent ${raw(m.agent) || '(empty)'} was not found or cannot be read.`);
      return agent ? { sys_id: raw(agent.sys_id), name: raw(agent.name), active: isOn(agent.active) } : { sys_id: raw(m.agent), missing: true };
    });
    if (isOn(row.active) && !agents.some(a => a.active)) notes.push('It is active and has no active agent.');
    return { sys_id: id, name: raw(row.name), description: raw(row.description), active: isOn(row.active), execution_mode: raw(row.execution_mode), agents, triggers: triggers.filter(t => raw(t.usecase) === id).map(triggerView), notes };
  });
  return { counts: { workflows: workflows.length, active: workflows.filter(w => w.active).length, with_notes: workflows.filter(w => w.notes.length).length }, workflows, warnings, pagination };
}

export function formatWorkflows(data) {
  const lines = [];
  for (const w of data.workflows) {
    lines.push(`${w.name} [${w.sys_id}]: ${w.active ? 'active' : 'inactive'}, ${w.execution_mode || '-'}`);
    lines.push(`  Agents: ${w.agents.map(a => a.missing ? `${a.sys_id} (missing)` : `${a.name}${a.active ? '' : ' (inactive)'}`).join(', ') || 'none'}`);
    for (const t of w.triggers) lines.push(`  Trigger ${t.name}${t.active ? '' : ' (inactive)'}: ${t.table || t.channel || t.schedule || '-'}${t.condition ? ` where ${t.condition}` : ''}`);
    for (const note of w.notes) lines.push(`  ! ${note}`);
  }
  if (!data.workflows.length) lines.push('No agentic workflows match.');
  lines.push(...data.warnings.map(text => `! ${text}`), '', `${data.counts.workflows} workflow(s), ${data.counts.active} active${data.pagination.has_more ? `; more from --offset ${data.pagination.next_offset}` : ''}.`);
  return lines.join('\n');
}

// ---- runs

const RUN_TABLES = ['sn_aia_execution_plan', 'sn_aia_execution_task', 'sn_aia_tools_execution'];
const stateOf = cols => column(cols, { names: ['state', 'status', 'execution_state'], label: /^(execution )?(state|status)$/i });
const reasonOf = cols => column(cols, { names: ['state_reason', 'reason', 'error', 'error_message'], label: /reason|error/i });
async function runColumns(sdk) {
  const dict = await dictionary(sdk, `nameIN${RUN_TABLES.join(',')}`);
  if (!dict.has('sn_aia_execution_plan')) {
    if (!await exists(sdk, 'sn_aia_execution_plan')) throw notInstalled(AIA, 'sn_aia_execution_plan', 'jsn plugins show com.snc.sn_aia shows whether it can be installed.');
    throw new AppError(CodeAPI, 'sys_dictionary returned no columns for sn_aia_execution_plan, which exists, so its state and links cannot be found.', 'Reading the dictionary takes admin or personalize_dictionary.');
  }
  const [plan, task = [], tool = []] = RUN_TABLES.map(t => dict.get(t));
  return {
    plan: { state: stateOf(plan), reason: reasonOf(plan), objective: column(plan, { names: ['objective'], label: /objective/i }), workflow: column(plan, { reference: 'sn_aia_usecase', names: ['usecase'] }) },
    task: { plan: column(task, { reference: 'sn_aia_execution_plan', names: ['execution_plan', 'plan'] }), agent: column(task, { reference: 'sn_aia_agent', names: ['agent'] }), state: stateOf(task), reason: reasonOf(task) },
    tool: { plan: column(tool, { reference: 'sn_aia_execution_plan', names: ['execution_plan', 'plan'] }), task: column(tool, { reference: 'sn_aia_execution_task', names: ['execution_task', 'task'] }),
      tool: column(tool, { reference: 'sn_aia_tool', names: ['tool'] }), state: stateOf(tool), reason: reasonOf(tool) },
  };
}
const fieldList = (...names) => ['sys_id', 'sys_created_on', ...names].filter(Boolean).join(',');
const failedState = (row, col) => !!col && FAILED.test(`${raw(row[col])} ${shown(row[col])}`);

export async function listRuns(sdk, { agent, workflow, failed = false, limit = 20 } = {}) {
  bounds(limit, 0, 100);
  if (agent !== undefined && workflow !== undefined) throw errUsage('Give --agent or --workflow, not both.');
  const agentRow = agent !== undefined ? await findAgent(sdk, agent) : null;
  const workflowRow = workflow !== undefined ? await findWorkflow(sdk, workflow) : null;
  const cols = await runColumns(sdk), warnings = [];
  for (const [table, set, keys] of [['sn_aia_execution_plan', cols.plan, ['state', 'objective']], ['sn_aia_execution_task', cols.task, ['plan', 'agent', 'state']], ['sn_aia_tools_execution', cols.tool, ['state']]]) {
    const unfound = keys.filter(key => !set[key]);
    if (unfound.length) warnings.push(`The dictionary has no ${unfound.join(', ')} column on ${table}, so ${unfound.length > 1 ? 'they are' : 'it is'} not shown.`);
  }
  const want = failed ? WINDOW : limit;
  const planFields = fieldList(cols.plan.state, cols.plan.reason, cols.plan.objective, cols.plan.workflow);
  let plans;
  if (agentRow) {
    if (!cols.task.agent || !cols.task.plan) throw new AppError(CodeAPI, 'sn_aia_execution_task has no reference to both sn_aia_agent and sn_aia_execution_plan in the dictionary, so runs cannot be found by agent.');
    const tasks = await read(sdk, 'sn_aia_execution_task', `${cols.task.agent}=${raw(agentRow.sys_id)}^ORDERBYDESCsys_created_on`, `${cols.task.plan},${cols.task.agent}`, WINDOW + 1);
    if (tasks.some(t => raw(t[cols.task.agent]) !== raw(agentRow.sys_id))) throw new AppError(CodeAPI, 'sn_aia_execution_task returned a task for another agent.');
    const ids = [...new Set(tasks.slice(0, WINDOW).map(t => raw(t[cols.task.plan])).filter(isSysId))].slice(0, want + 1);
    if (tasks.length > WINDOW) warnings.push(`Only this agent's newest ${WINDOW} execution tasks were read.`);
    plans = (await children(sdk, 'sn_aia_execution_plan', 'sys_id', ids, planFields, warnings, { display: true })).sort((x, y) => raw(y.sys_created_on).localeCompare(raw(x.sys_created_on)));
  } else {
    if (workflowRow && !cols.plan.workflow) throw new AppError(CodeAPI, 'sn_aia_execution_plan has no reference to sn_aia_usecase in the dictionary, so runs cannot be found by workflow.');
    plans = await read(sdk, 'sn_aia_execution_plan', `${workflowRow ? `${cols.plan.workflow}=${raw(workflowRow.sys_id)}^` : ''}ORDERBYDESCsys_created_on`, planFields, want + 1, { display: true });
  }
  if (failed) {
    if (!cols.plan.state) throw new AppError(CodeAPI, 'sn_aia_execution_plan has no state column in the dictionary, so failed runs cannot be told apart.');
    if (plans.length > WINDOW) warnings.push(`--failed looked at the newest ${WINDOW} runs only.`);
    plans = plans.slice(0, WINDOW).filter(p => failedState(p, cols.plan.state));
  }
  const has_more = plans.length > limit;
  plans = plans.slice(0, limit);
  const ids = plans.map(p => raw(p.sys_id));
  const tasks = cols.task.plan ? await children(sdk, 'sn_aia_execution_task', cols.task.plan, ids, fieldList(cols.task.agent, cols.task.state, cols.task.reason), warnings, { order: '^ORDERBYsys_created_on', display: true }) : [];
  const toolKey = cols.tool.plan || cols.tool.task, toolIds = cols.tool.plan ? ids : tasks.map(t => raw(t.sys_id));
  const execs = toolKey ? await children(sdk, 'sn_aia_tools_execution', toolKey, toolIds, fieldList(cols.tool.task, cols.tool.tool, cols.tool.state, cols.tool.reason), warnings, { order: '^ORDERBYsys_created_on', display: true }) : [];
  const ref = value => ({ sys_id: raw(value), name: shown(value) });
  const runs = plans.map(p => {
    const id = raw(p.sys_id);
    const mine = tasks.filter(t => raw(t[cols.task.plan]) === id);
    const steps = mine.map(t => ({ sys_id: raw(t.sys_id), agent: cols.task.agent ? ref(t[cols.task.agent]) : null, state: cols.task.state ? shown(t[cols.task.state]) : null, reason: cols.task.reason ? shown(t[cols.task.reason]) : '', failed: failedState(t, cols.task.state) }));
    const taskIds = mine.map(t => raw(t.sys_id));
    const toolRuns = execs.filter(e => cols.tool.plan ? raw(e[cols.tool.plan]) === id : taskIds.includes(raw(e[cols.tool.task]))).map(e => {
      const step = steps.find(s => cols.tool.task && s.sys_id === raw(e[cols.tool.task]));
      return { sys_id: raw(e.sys_id), tool: cols.tool.tool ? ref(e[cols.tool.tool]) : null, agent: step?.agent ?? null, state: cols.tool.state ? shown(e[cols.tool.state]) : null, reason: cols.tool.reason ? shown(e[cols.tool.reason]) : '', failed: failedState(e, cols.tool.state) };
    });
    const run = { sys_id: id, created: raw(p.sys_created_on), state: cols.plan.state ? shown(p[cols.plan.state]) : null, reason: cols.plan.reason ? shown(p[cols.plan.reason]) : '', objective: cols.plan.objective ? shown(p[cols.plan.objective]) : '',
      workflow: cols.plan.workflow && raw(p[cols.plan.workflow]) ? ref(p[cols.plan.workflow]) : null, failed: failedState(p, cols.plan.state), tasks: steps, tools: toolRuns };
    const badTool = toolRuns.find(t => t.failed), badTask = steps.find(s => s.failed);
    run.failed_at = badTool ? `tool ${badTool.tool?.name || badTool.tool?.sys_id || '?'}${badTool.agent ? ` in agent ${badTool.agent.name || badTool.agent.sys_id}` : ''}: ${badTool.state}${badTool.reason ? `, ${badTool.reason}` : ''}`
      : badTask ? `agent ${badTask.agent?.name || badTask.agent?.sys_id || '?'}: ${badTask.state}${badTask.reason ? `, ${badTask.reason}` : ''}`
        : run.failed ? `the plan itself: ${run.state}${run.reason ? `, ${run.reason}` : ''}` : null;
    return run;
  });
  return { filter: { agent: agentRow ? { sys_id: raw(agentRow.sys_id), name: raw(agentRow.name) } : null, workflow: workflowRow ? { sys_id: raw(workflowRow.sys_id), name: raw(workflowRow.name) } : null, failed },
    columns: cols, counts: { runs: runs.length, failed: runs.filter(r => r.failed || r.failed_at).length }, runs, warnings, has_more };
}

export function formatRuns(data) {
  const lines = [];
  for (const r of data.runs) {
    lines.push(`${r.created} UTC  ${r.state ?? '?'}  [${r.sys_id}]${r.workflow ? `  ${r.workflow.name || r.workflow.sys_id}` : ''}`);
    if (r.objective) lines.push(`  Objective: ${clip(r.objective.replace(/\s+/g, ' '), 160)}`);
    if (r.failed_at) lines.push(`  Failed at ${r.failed_at}`);
    if (r.tasks.length) lines.push(`  Agents: ${r.tasks.map(t => `${t.agent?.name || t.agent?.sys_id || '?'} ${t.state ?? ''}`.trim()).join('; ')}`);
  }
  if (!data.runs.length) lines.push(data.filter.failed ? 'No failed runs among those read.' : 'No runs found.');
  lines.push(...data.warnings.map(text => `! ${text}`), '', `${data.counts.runs} run(s), ${data.counts.failed} with a failure${data.has_more ? '; more exist, raise --limit' : ''}. Times are UTC.`);
  return lines.join('\n');
}

// ---- audit

const TARGETED = new Set(['sys_hub_action_type_definition', 'sys_hub_flow', 'sn_nowassist_skill_config', 'sc_cat_item', 'sys_cs_topic']);
export async function auditAgents(sdk) {
  const warnings = [], findings = [], skipped = [];
  const add = (type, subject, message) => findings.push({ type, ...subject, message });
  const agents = await (async () => { try { return await all(sdk, 'sn_aia_agent', 'ORDERBYname', 'sys_id,name,active'); } catch (error) { if (absent(error)) throw notInstalled(AIA, 'sn_aia_agent', 'jsn plugins show com.snc.sn_aia shows whether it can be installed.', error); throw error; } })();
  const [links, tools, configs, workflows, members, triggers, maps] = await Promise.all([
    all(sdk, 'sn_aia_agent_tool_m2m', 'ORDERBYsys_id', 'sys_id,agent,tool,active,name'),
    all(sdk, 'sn_aia_tool', 'ORDERBYname', 'sys_id,name,type,active,target_document_table,target_document'),
    all(sdk, 'sn_aia_agent_config', 'ORDERBYsys_id', 'sys_id,agent,active'),
    all(sdk, 'sn_aia_usecase', 'ORDERBYname', 'sys_id,name,active'),
    all(sdk, 'sn_aia_team_member', 'ORDERBYsys_id', 'sys_id,agent,usecase'),
    all(sdk, 'sn_aia_trigger_configuration', 'active=true^ORDERBYname', 'sys_id,name,usecase,active'),
    all(sdk, 'sn_aia_trigger_agent_usecase_m2m', 'active=true^related_resource_table=sn_aia_agent', 'sys_id,trigger_configuration,related_resource_record,active'),
  ]);
  for (const [table, set] of Object.entries({ sn_aia_agent: agents, sn_aia_agent_tool_m2m: links, sn_aia_tool: tools, sn_aia_agent_config: configs, sn_aia_usecase: workflows, sn_aia_team_member: members, sn_aia_trigger_configuration: triggers, sn_aia_trigger_agent_usecase_m2m: maps })) {
    if (set.cut) warnings.push(`${table} holds more than ${CAP} rows; only the first ${CAP} were read.`);
  }
  const byId = rows => new Map(rows.map(row => [raw(row.sys_id), row]));
  const agentById = byId(agents.rows), toolById = byId(tools.rows), workflowById = byId(workflows.rows);
  // A referenced id not in a whole-table read is looked up by sys_id before it is called missing.
  const present = async (table, map, cut, ids) => { const unseen = [...new Set(ids.filter(id => isSysId(id) && !map.has(id)))]; return new Set([...map.keys(), ...(cut && unseen.length ? await existing(sdk, table, unseen) : [])]); };
  const toolIds = await present('sn_aia_tool', toolById, tools.cut, links.rows.map(l => raw(l.tool)));
  const agentIds = await present('sn_aia_agent', agentById, agents.cut, [...members.rows.map(m => raw(m.agent)), ...maps.rows.map(m => raw(m.related_resource_record))]);
  const workflowIds = await present('sn_aia_usecase', workflowById, workflows.cut, [...members.rows.map(m => raw(m.usecase)), ...triggers.rows.map(t => raw(t.usecase))]);

  for (const link of links.rows) {
    const agent = agentById.get(raw(link.agent));
    if (!toolIds.has(raw(link.tool))) add('missing_tool', { agent: agent ? raw(agent.name) : raw(link.agent), link: raw(link.sys_id) }, `Tool link ${raw(link.name) || raw(link.sys_id)} points at ${raw(link.tool) || 'no tool'}, which was not found or cannot be read.`);
    else if (agent && isOn(agent.active) && isOn(link.active) && toolById.has(raw(link.tool)) && !isOn(toolById.get(raw(link.tool)).active)) add('inactive_tool', { agent: raw(agent.name), tool: raw(toolById.get(raw(link.tool)).name) }, `${raw(agent.name)} links ${raw(toolById.get(raw(link.tool)).name)}, which is inactive.`);
  }
  if (links.cut || tools.cut) skipped.push('agent_without_tools');
  else for (const agent of agents.rows.filter(a => isOn(a.active))) {
    if (!links.rows.some(l => raw(l.agent) === raw(agent.sys_id) && isOn(l.active) && isOn(toolById.get(raw(l.tool))?.active))) add('agent_without_tools', { agent: raw(agent.name), sys_id: raw(agent.sys_id) }, `${raw(agent.name)} is active and has no active tool.`);
  }
  if (configs.cut) skipped.push('config_inactive');
  else for (const agent of agents.rows.filter(a => isOn(a.active))) {
    const mine = configs.rows.filter(c => raw(c.agent) === raw(agent.sys_id));
    if (mine.length && !mine.some(c => isOn(c.active))) add('config_inactive', { agent: raw(agent.name), sys_id: raw(agent.sys_id) }, `${raw(agent.name)} is active but its AI Agent config is inactive.`);
  }
  for (const member of members.rows) {
    if (raw(member.agent) && !agentIds.has(raw(member.agent))) add('missing_agent', { workflow: raw(workflowById.get(raw(member.usecase))?.name) || raw(member.usecase), member: raw(member.sys_id) }, `A team member points at agent ${raw(member.agent)}, which was not found or cannot be read.`);
    if (raw(member.usecase) && !workflowIds.has(raw(member.usecase))) add('missing_workflow', { member: raw(member.sys_id) }, `A team member points at workflow ${raw(member.usecase)}, which was not found or cannot be read.`);
  }
  if (members.cut || agents.cut) skipped.push('workflow_without_agents');
  else for (const workflow of workflows.rows.filter(w => isOn(w.active))) {
    if (!members.rows.some(m => raw(m.usecase) === raw(workflow.sys_id) && isOn(agentById.get(raw(m.agent))?.active))) add('workflow_without_agents', { workflow: raw(workflow.name), sys_id: raw(workflow.sys_id) }, `${raw(workflow.name)} is active and has no active agent.`);
  }
  for (const trigger of triggers.rows.filter(t => raw(t.usecase))) {
    const workflow = workflowById.get(raw(trigger.usecase));
    if (!workflowIds.has(raw(trigger.usecase))) add('trigger_on_missing', { trigger: raw(trigger.name) }, `Active trigger ${raw(trigger.name)} starts workflow ${raw(trigger.usecase)}, which was not found or cannot be read.`);
    else if (workflow && !isOn(workflow.active)) add('trigger_on_inactive', { trigger: raw(trigger.name), workflow: raw(workflow.name) }, `Active trigger ${raw(trigger.name)} starts ${raw(workflow.name)}, which is inactive.`);
  }
  for (const map of maps.rows) {
    const agent = agentById.get(raw(map.related_resource_record));
    if (!agentIds.has(raw(map.related_resource_record))) add('trigger_on_missing', { link: raw(map.sys_id) }, `An active agent trigger points at agent ${raw(map.related_resource_record)}, which was not found or cannot be read.`);
    else if (agent && !isOn(agent.active)) add('trigger_on_inactive', { agent: raw(agent.name), link: raw(map.sys_id) }, `An active trigger starts ${raw(agent.name)}, which is inactive.`);
  }
  // A tool built on an action, subflow, skill, catalog item or topic needs that record.
  const targets = new Map();
  for (const tool of tools.rows) {
    const table = raw(tool.target_document_table), target = raw(tool.target_document);
    if (!TARGETED.has(table) && !(TABLE.test(table) && table !== 'sn_aia_tool' && isSysId(target))) continue;
    if (!isSysId(target)) { if (isOn(tool.active)) add('missing_target', { tool: raw(tool.name), sys_id: raw(tool.sys_id) }, `${raw(tool.name)} (${raw(tool.type)}) names no ${table} record.`); continue; }
    if (!targets.has(table)) targets.set(table, []);
    targets.get(table).push(tool);
  }
  for (const [table, rows] of targets) {
    let found;
    try { found = await existing(sdk, table, [...new Set(rows.map(t => raw(t.target_document)))]); }
    catch (error) {
      if (absent(error)) { for (const tool of rows) add('missing_target', { tool: raw(tool.name), sys_id: raw(tool.sys_id) }, `${raw(tool.name)} is built on ${table}, a table that does not exist here.`); continue; }
      if ([403, 404].includes(error?.status)) { warnings.push(`${table} could not be read, so whether ${rows.length} tool target(s) exist is unknown.`); continue; }
      throw error;
    }
    for (const tool of rows.filter(t => !found.has(raw(t.target_document)))) add('missing_target', { tool: raw(tool.name), sys_id: raw(tool.sys_id) }, `${raw(tool.name)} is built on ${table} ${raw(tool.target_document)}, which was not found or cannot be read.`);
  }
  const mcpTools = tools.rows.filter(t => raw(t.type) === 'mcp' && isOn(t.active));
  if (mcpTools.length) {
    const property = await read(sdk, 'sys_properties', 'name=sn_aia.enable_mcp_tool', 'name,value', 1).catch(error => { if ([403, 404].includes(error?.status)) return null; throw error; });
    if (property === null) warnings.push('sn_aia.enable_mcp_tool could not be read, so whether MCP tools are switched on is unknown.');
    else if (!isOn(property[0]?.value)) add('mcp_tools_disabled', { tools: mcpTools.length }, `${mcpTools.length} active MCP tool(s) exist, but sn_aia.enable_mcp_tool is ${property.length ? raw(property[0].value) || 'empty' : 'not set (false by default)'}, which the docs say must be true to use them.`);
  }
  for (const check of skipped) warnings.push(`The ${check} check was skipped because a table it needs was cut.`);
  const counts = { agents: agents.rows.length, tools: tools.rows.length, workflows: workflows.rows.length, findings: findings.length };
  return { counts, findings, warnings, skipped };
}

export function formatAudit(data) {
  const lines = data.findings.map(f => `${f.type}: ${f.message}`);
  if (!lines.length) lines.push('No problems found.');
  const c = data.counts;
  return [...lines, ...data.warnings.map(text => `! ${text}`), '', `Audited ${c.agents} agent(s), ${c.tools} tool(s) and ${c.workflows} workflow(s): ${c.findings} finding(s).`].join('\n');
}
