// AI Agent Studio writes: create and update agents, tools, an agent's tool links, agentic workflows and their triggers.
// Each previews by default and writes with --yes, through the Table API, the records the ServiceNow SDK's AiAgent and
// AiAgenticWorkflow writers make: an agent with its config (sn_aia_agent_config) and a version (sn_aia_version) holding
// its instructions; a workflow (sn_aia_usecase) with its team (sn_aia_team), team members and a version; a tool
// (sn_aia_tool) built on an action, subflow, skill, catalog item or topic; a tool link (sn_aia_agent_tool_m2m); and a
// workflow trigger (sn_aia_trigger_configuration). Every input is checked before the first write, every write is read
// back, and a step that fails or does not read back stops the rest and exits 1 naming what was written. An active flag
// goes where the release keeps it (see shape in aiagents.js): on the config always, and on the record only where the
// dictionary has the column. Nothing here runs an agent, and the access ACL AI Agent Studio adds to a new agent or
// workflow is not created.
import fs from 'node:fs';
import { AppError, CodeAPI, errUsage } from './errors.js';
import { AIA, absent, findAgent, findWorkflow, isOn, notInstalled, raw, read, shape } from './aiagents.js';
import { isSysId } from './resolve-record.js';
import { assertSafeExactMatch, buildRerunCommand } from './helpers.js';

const NOTHING = 'Nothing was written.';
const PLUGIN_HINT = 'jsn plugins show com.snc.sn_aia shows whether it can be installed.';
// The strategies the SDK sets: ReAct for agents, and the one it gives every agentic workflow.
const AGENT_STRATEGY = 'f0bff21f9f13c6108f431597d90a1c74';
const WORKFLOW_STRATEGY = 'b264c470ff1022106c36ffffffffff67';
// Tool types and the table each one's target_document lives in, as the SDK maps them.
export const TOOL_TARGETS = { action: 'sys_hub_action_type_definition', subflow: 'sys_hub_flow', capability: 'sn_nowassist_skill_config', catalog: 'sc_cat_item', topic: 'sys_cs_topic', topic_block: 'sys_cs_topic' };
const TABLE = /^[a-z][a-z0-9_]*$/;
// The channel the SDK gives a trigger when none is named: the Now Assist Panel.
const NOW_ASSIST_PANEL = 'b023fcb3537321106167ddeeff7b12a8';
// Record triggers; scheduled ones need a schedule and are set up in AI Agent Studio.
export const TRIGGER_WHEN = ['record_create', 'record_update', 'record_create_or_update'];
// The SDK's internal name: domain, scope, name.
const internalName = (scope, name) => `global.${scope || 'global'}.${name}`;

const text = (value, flag, { required = false } = {}) => {
  if (value === undefined) { if (required) throw errUsage(`${flag} is required. ${NOTHING}`); return undefined; }
  const s = String(value).trim();
  if (!s) throw errUsage(`${flag} cannot be empty. ${NOTHING}`);
  return s;
};
const safe = (value, flag) => { try { assertSafeExactMatch(value); } catch (error) { throw errUsage(`${flag}: ${error.message} ${NOTHING}`); } return value; };
export function fileText(path, flag, readFile = fs.readFileSync) {
  if (path === undefined) return undefined;
  if (typeof path !== 'string' || !path.trim()) throw errUsage(`${flag} needs a path. ${NOTHING}`);
  let body;
  try { body = String(readFile(path, 'utf8')); } catch (error) { throw errUsage(`Cannot read ${flag} ${path}: ${error.code || error.message}. ${NOTHING}`); }
  if (!body.trim()) throw errUsage(`${flag} ${path} is empty. ${NOTHING}`);
  return body;
}
// The command as typed, with --yes: the raw tokens keep the guard's --expect-scope and --expect-update-set and any
// --elevate, which a list of the command's own flags would drop. Through MCP there are no raw tokens.
export function rerunWithYes(argv, fallback) {
  const raw = Array.isArray(argv._rawArgs) && argv._rawArgs.length ? argv._rawArgs.filter(token => token !== '--yes' && token !== '--no-yes') : null;
  return buildRerunCommand(argv, { rerun: [...(raw ?? fallback), '--yes'] });
}
const nameOf = (value, flag, options) => { const s = text(value, flag, options); return s === undefined ? s : safe(s, flag); };
function bound(value) {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 1 || value > 100)) throw errUsage(`--max-auto-executions must be an integer from 1 to 100. ${NOTHING}`);
  return value;
}
// New instructions go to the published version; with none published, the newest version is published with them,
// and with no version at all a V1 is made, so the instructions an agent runs are never left behind.
async function versionSteps(sdk, targetTable, id, instructions) {
  const versions = await read(sdk, 'sn_aia_version', `target_id=${id}^ORDERBYDESCversion_number`, 'sys_id,target_id,state,version_number', 21);
  if (versions.some(v => raw(v.target_id) !== id)) throw new AppError(CodeAPI, `sn_aia_version returned a version of another record. ${NOTHING}`);
  const published = versions.filter(v => raw(v.state) === 'published');
  if (published.length) return published.map(v => ({ table: 'sn_aia_version', what: 'published version', id: raw(v.sys_id), write: { instructions } }));
  const newest = [...versions].sort((a, b) => Number(raw(b.version_number)) - Number(raw(a.version_number)))[0];
  if (newest) return [{ table: 'sn_aia_version', what: 'newest version, now published', id: raw(newest.sys_id), write: { instructions, state: 'published' } }];
  return [{ table: 'sn_aia_version', what: 'version V1', write: { target_table: targetTable, target_id: id, version_name: 'V1', version_number: '1', instructions, state: 'published' } }];
}
const flag = value => value === undefined ? undefined : value ? 'true' : 'false';
const defined = object => Object.fromEntries(Object.entries(object).filter(([, v]) => v !== undefined));
// Plugin absent on the first read means not installed, said plainly.
async function first(sdk, table, ...args) {
  try { return await read(sdk, table, ...args); }
  catch (error) { if (absent(error)) throw notInstalled(AIA, table, PLUGIN_HINT, error); throw error; }
}
async function byId(sdk, table, id, fields) {
  const [row] = await read(sdk, table, `sys_id=${id}`, fields, 1);
  return row && raw(row.sys_id) === id ? row : null;
}
async function choices(sdk, table, element, fallback) {
  const rows = await read(sdk, 'sys_choice', `name=${table}^element=${element}^inactive=false`, 'value', 51).catch(() => []);
  return rows.length ? rows.map(row => raw(row.value)) : fallback;
}
async function oneOf(sdk, table, element, value, fallback, name) {
  if (value === undefined) return undefined;
  const allowed = await choices(sdk, table, element, fallback);
  if (!allowed.includes(value)) throw errUsage(`${name} must be one of ${allowed.join(', ')}. ${NOTHING}`);
  return value;
}

// Runs the planned steps in order. A step's write may use the sys_ids of the steps before it.
async function apply(sdk, steps) {
  const done = [], ids = {};
  for (const step of steps) {
    const write = typeof step.write === 'function' ? step.write(ids) : step.write;
    let sysId;
    try {
      const result = step.id ? await sdk.update(step.table, step.id, write, { method: 'PATCH' }) : await sdk.create(step.table, write);
      sysId = step.id || raw(result?.sys_id);
      if (!isSysId(sysId)) throw new AppError(CodeAPI, `The insert on ${step.table} returned no sys_id.`);
    } catch (error) {
      return { done, failed: { table: step.table, step: step.what, error: error.message, note: done.length ? 'The records in steps were written before it and were not undone.' : 'Nothing was written.' } };
    }
    if (step.as) ids[step.as] = sysId;
    const row = await byId(sdk, step.table, sysId, ['sys_id', ...Object.keys(write)].join(','));
    const mismatches = row ? Object.entries(write).filter(([key, value]) => raw(row[key]) !== String(value)).map(([key]) => key) : ['the record could not be read back'];
    done.push({ table: step.table, what: step.what, sys_id: sysId, ...(mismatches.length ? { mismatches } : {}) });
    // A record that did not hold stops the rest, so nothing more is built on it.
    if (mismatches.length) return { done, failed: null, left: steps.length - done.length };
  }
  return { done, failed: null, left: 0 };
}
async function plan(sdk, steps, yes, extra = {}) {
  const preview = steps.map(step => ({ table: step.table, what: step.what, ...(step.id ? { sys_id: step.id } : {}), write: typeof step.write === 'function' ? step.write(new Proxy({}, { get: (_, key) => `<${String(key)}>` })) : step.write }));
  if (!yes) return { dry_run: true, writes_performed: false, ...extra, steps: preview };
  const { done, failed, left } = await apply(sdk, steps);
  const verified = !failed && done.every(step => !step.mismatches);
  return { dry_run: false, writes_performed: done.length > 0, ...extra, steps: done, verified, ...(failed ? { failed } : {}), ...(left ? { not_written: left } : {}) };
}

// The active flag on a record's configs: each that differs changes, and a record with none gets one.
async function configSteps(sdk, table, key, id, on, extra = {}) {
  const rows = await read(sdk, table, `${key}=${id}`, `sys_id,${key},active`, 21);
  if (rows.some(row => raw(row[key]) !== id)) throw new AppError(CodeAPI, `${table} returned a config for another record. ${NOTHING}`);
  if (!rows.length) return [{ table, what: 'config', write: { [key]: id, active: on, ...extra } }];
  return rows.filter(row => raw(row.active) !== on).map(row => ({ table, what: 'config', id: raw(row.sys_id), write: { active: on } }));
}

// ---- agents

async function freeName(sdk, table, name, what) {
  const rows = await first(sdk, table, `name=${safe(name, '--name')}`, 'sys_id', 1);
  if (rows.length) throw errUsage(`An ${what} named ${name} already exists (${raw(rows[0].sys_id)}). ${NOTHING}`);
}

export async function createAgent(sdk, { name, description, role, instructionsFile, active = true, scope, yes = false, readFile } = {}) {
  const agentName = nameOf(name, '--name', { required: true });
  const instructions = fileText(instructionsFile, '--instructions-file', readFile);
  const fields = defined({ description: text(description, '--description'), role: text(role, '--role') });
  await freeName(sdk, 'sn_aia_agent', agentName, 'AI agent');
  const own = await shape(sdk);
  const steps = [
    { table: 'sn_aia_agent', what: 'agent', as: 'agent', write: defined({ name: agentName, internal_name: internalName(scope, agentName), ...fields, instructions, record_type: 'template', agent_type: 'internal', channel: 'nap_and_va', strategy: AGENT_STRATEGY, active: own.agent ? flag(active) : undefined }) },
    { table: 'sn_aia_agent_config', what: 'agent config', write: ids => ({ agent: ids.agent, active: flag(active), public: 'false' }) },
    { table: 'sn_aia_version', what: 'version V1', write: ids => ({ target_table: 'sn_aia_agent', target_id: ids.agent, version_name: 'V1', version_number: '1', instructions: instructions ?? '', state: instructions ? 'published' : 'draft' }) },
  ];
  return plan(sdk, steps, yes, { name: agentName });
}

export async function updateAgent(sdk, identifier, { name, description, role, instructionsFile, active, yes = false, readFile } = {}) {
  const instructions = fileText(instructionsFile, '--instructions-file', readFile);
  const change = defined({ name: nameOf(name, '--name'), description: text(description, '--description'), role: text(role, '--role'), instructions });
  const on = flag(active);
  if (!Object.keys(change).length && on === undefined) throw errUsage(`Give at least one of --name, --description, --role, --instructions-file or --active. ${NOTHING}`);
  const own = await shape(sdk);
  const row = await findAgent(sdk, identifier);
  const id = raw(row.sys_id);
  const write = Object.fromEntries(Object.entries({ ...change, ...(own.agent && on !== undefined ? { active: on } : {}) }).filter(([key, value]) => raw(row[key]) !== value));
  if (write.name) await freeName(sdk, 'sn_aia_agent', write.name, 'AI agent');
  const steps = Object.keys(write).length ? [{ table: 'sn_aia_agent', what: 'agent', id, write }] : [];
  if (on !== undefined) steps.push(...await configSteps(sdk, 'sn_aia_agent_config', 'agent', id, on, { public: 'false' }));
  // The agent's instructions are its published version's, so that version changes with them.
  if (write.instructions !== undefined) steps.push(...await versionSteps(sdk, 'sn_aia_agent', id, write.instructions));
  if (!steps.length) throw errUsage(`${raw(row.name)} already has those values. ${NOTHING}`);
  return plan(sdk, steps, yes, { agent: { sys_id: id, name: raw(row.name) } });
}

// ---- tools and links

async function findTool(sdk, identifier) {
  const value = safe(text(identifier, 'The tool', { required: true }), 'The tool');
  const rows = await first(sdk, 'sn_aia_tool', `${isSysId(value) ? 'sys_id' : 'name'}=${value}`, 'sys_id,name,type,active,description', 21);
  if (rows.length > 1) throw errUsage(`${rows.length} AI agent tools are named ${value}; name one by sys_id. ${NOTHING}`);
  if (!rows.length) throw errUsage(`No AI agent tool ${value} was found (jsn aiagents show <agent> lists an agent's tools). ${NOTHING}`);
  return rows[0];
}

export async function createTool(sdk, { name, type, target, description, active = true, yes = false } = {}) {
  const toolName = nameOf(name, '--name', { required: true });
  const kind = text(type, '--type', { required: true });
  if (!TOOL_TARGETS[kind]) throw errUsage(`--type must be one of ${Object.keys(TOOL_TARGETS).join(', ')}. ${NOTHING}`);
  const targetId = text(target, '--target', { required: true });
  if (!isSysId(targetId)) throw errUsage(`--target must be the sys_id of the ${TOOL_TARGETS[kind]} record the tool runs. ${NOTHING}`);
  await freeName(sdk, 'sn_aia_tool', toolName, 'AI agent tool');
  const table = TOOL_TARGETS[kind];
  if (!TABLE.test(table) || !await byId(sdk, table, targetId, 'sys_id').catch(error => { if (absent(error) || [403, 404].includes(error?.status)) return null; throw error; })) {
    throw errUsage(`No ${table} record ${targetId} was found or can be read. ${NOTHING}`);
  }
  return plan(sdk, [{ table: 'sn_aia_tool', what: 'tool', write: defined({ name: toolName, description: text(description, '--description'), type: kind, target_document_table: table, target_document: targetId, record_type: 'template', input_schema: '[]', active: flag(active) }) }], yes, { name: toolName });
}

export async function updateTool(sdk, identifier, { name, description, active, yes = false } = {}) {
  const change = defined({ name: nameOf(name, '--name'), description: text(description, '--description'), active: flag(active) });
  if (!Object.keys(change).length) throw errUsage(`Give at least one of --name, --description or --active. ${NOTHING}`);
  const row = await findTool(sdk, identifier);
  const write = Object.fromEntries(Object.entries(change).filter(([key, value]) => raw(row[key]) !== value));
  if (!Object.keys(write).length) throw errUsage(`${raw(row.name)} already has those values. ${NOTHING}`);
  if (write.name) await freeName(sdk, 'sn_aia_tool', write.name, 'AI agent tool');
  return plan(sdk, [{ table: 'sn_aia_tool', what: 'tool', id: raw(row.sys_id), write }], yes, { tool: { sys_id: raw(row.sys_id), name: raw(row.name) } });
}

// The link's execution modes as the platform's choice list holds them: the instance's own list decides, and this one is
// what --help shows and what is used when that list cannot be read.
export const MODES = ['copilot', 'autopilot'];
async function linkOptions(sdk, { executionMode, maxAutoExecutions, displayOutput }) {
  return defined({ execution_mode: await oneOf(sdk, 'sn_aia_agent_tool_m2m', 'execution_mode', executionMode, MODES, '--execution-mode'),
    max_auto_executions: maxAutoExecutions === undefined ? undefined : String(maxAutoExecutions), display_output: flag(displayOutput) });
}
async function links(sdk, agentId, toolId) {
  const rows = await read(sdk, 'sn_aia_agent_tool_m2m', `agent=${agentId}^tool=${toolId}`, 'sys_id,agent,tool,active,execution_mode,max_auto_executions,display_output,name', 21);
  if (rows.some(row => raw(row.agent) !== agentId || raw(row.tool) !== toolId)) throw new AppError(CodeAPI, `sn_aia_agent_tool_m2m returned a link for another agent or tool. ${NOTHING}`);
  return rows;
}

export async function addTool(sdk, agentIdentifier, { tool, name, executionMode, maxAutoExecutions, displayOutput, yes = false } = {}) {
  const options = { executionMode: text(executionMode, '--execution-mode'), maxAutoExecutions: bound(maxAutoExecutions), displayOutput };
  const agent = await findAgent(sdk, agentIdentifier);
  const toolRow = await findTool(sdk, tool);
  const [agentId, toolId] = [raw(agent.sys_id), raw(toolRow.sys_id)];
  const existing = await links(sdk, agentId, toolId);
  if (existing.length) throw errUsage(`${raw(agent.name)} already links ${raw(toolRow.name)} (${raw(existing[0].sys_id)}); change it with jsn aiagents update-tool-link. ${NOTHING}`);
  const write = { agent: agentId, tool: toolId, name: text(name, '--name') ?? raw(toolRow.name), active: 'true', execution_mode: 'autopilot', max_auto_executions: '10', display_output: 'false', tool_attributes: '{}', ...await linkOptions(sdk, options) };
  if (raw(toolRow.description)) write.description = raw(toolRow.description);
  return plan(sdk, [{ table: 'sn_aia_agent_tool_m2m', what: 'tool link', write }], yes, { agent: { sys_id: agentId, name: raw(agent.name) }, tool: { sys_id: toolId, name: raw(toolRow.name), active: isOn(toolRow.active) } });
}

export async function updateToolLink(sdk, agentIdentifier, { tool, active, executionMode, maxAutoExecutions, displayOutput, yes = false } = {}) {
  const options = { executionMode: text(executionMode, '--execution-mode'), maxAutoExecutions: bound(maxAutoExecutions), displayOutput };
  if (active === undefined && Object.values(options).every(v => v === undefined)) throw errUsage(`Give at least one of --active, --execution-mode, --max-auto-executions or --display-output. ${NOTHING}`);
  const agent = await findAgent(sdk, agentIdentifier);
  const toolRow = await findTool(sdk, tool);
  const existing = await links(sdk, raw(agent.sys_id), raw(toolRow.sys_id));
  if (existing.length !== 1) throw errUsage(`${raw(agent.name)} has ${existing.length} links to ${raw(toolRow.name)}; ${existing.length ? 'change them in AI Agent Studio' : 'add one with jsn aiagents add-tool'}. ${NOTHING}`);
  const change = { ...await linkOptions(sdk, options), ...defined({ active: flag(active) }) };
  const write = Object.fromEntries(Object.entries(change).filter(([key, value]) => raw(existing[0][key]) !== value));
  if (!Object.keys(write).length) throw errUsage(`That link already has those values. ${NOTHING}`);
  return plan(sdk, [{ table: 'sn_aia_agent_tool_m2m', what: 'tool link', id: raw(existing[0].sys_id), write }], yes, { agent: { sys_id: raw(agent.sys_id), name: raw(agent.name) }, tool: { sys_id: raw(toolRow.sys_id), name: raw(toolRow.name) } });
}

// ---- workflows

const FLOW_MODES = ['copilot', 'autopilot'];
async function agentList(sdk, value) {
  const names = String(value ?? '').split(',').map(s => s.trim()).filter(Boolean);
  if (!names.length) throw errUsage(`--agents needs at least one agent. ${NOTHING}`);
  const agents = [];
  for (const name of names) agents.push(await findAgent(sdk, name));
  const ids = agents.map(a => raw(a.sys_id));
  if (new Set(ids).size !== ids.length) throw errUsage(`--agents names the same agent twice. ${NOTHING}`);
  return agents;
}

export async function createWorkflow(sdk, { name, description, instructionsFile, agents, executionMode, active = true, scope, yes = false, readFile } = {}) {
  const flowName = nameOf(name, '--name', { required: true });
  const instructions = fileText(instructionsFile, '--instructions-file', readFile);
  const desc = text(description, '--description');
  const mode = await oneOf(sdk, 'sn_aia_usecase', 'execution_mode', text(executionMode, '--execution-mode'), FLOW_MODES, '--execution-mode') ?? 'copilot';
  await freeName(sdk, 'sn_aia_usecase', flowName, 'agentic workflow');
  const members = await agentList(sdk, agents);
  const own = await shape(sdk);
  const steps = [
    { table: 'sn_aia_team', what: 'team', as: 'team', write: defined({ name: flowName, description: desc ?? '', active: own.team ? 'true' : undefined }) },
    { table: 'sn_aia_usecase', what: 'workflow', as: 'usecase', write: ids => defined({ name: flowName, internal_name: internalName(scope, flowName), description: desc, team: ids.team, base_plan: instructions, execution_mode: mode, strategy: WORKFLOW_STRATEGY, record_type: 'template', active: own.workflow ? flag(active) : undefined }) },
    { table: 'sn_aia_usecase_config_override', what: 'workflow config', write: ids => ({ usecase_configuration: ids.usecase, active: flag(active) }) },
    ...members.map(agent => ({ table: 'sn_aia_team_member', what: `member ${raw(agent.name)}`, write: ids => defined({ agent: raw(agent.sys_id), usecase: own.memberUsecase ? ids.usecase : undefined, team: ids.team }) })),
    { table: 'sn_aia_version', what: 'version V1', write: ids => ({ target_table: 'sn_aia_usecase', target_id: ids.usecase, version_name: 'V1', version_number: '1', instructions: instructions ?? '', state: instructions ? 'published' : 'draft' }) },
  ];
  return plan(sdk, steps, yes, { name: flowName, agents: members.map(a => ({ sys_id: raw(a.sys_id), name: raw(a.name) })) });
}

export async function updateWorkflow(sdk, identifier, { name, description, instructionsFile, addAgents, executionMode, active, yes = false, readFile } = {}) {
  const instructions = fileText(instructionsFile, '--instructions-file', readFile);
  const change = defined({ name: nameOf(name, '--name'), description: text(description, '--description'), base_plan: instructions,
    execution_mode: await oneOf(sdk, 'sn_aia_usecase', 'execution_mode', text(executionMode, '--execution-mode'), FLOW_MODES, '--execution-mode') });
  const on = flag(active);
  if (!Object.keys(change).length && on === undefined && addAgents === undefined) throw errUsage(`Give at least one of --name, --description, --instructions-file, --execution-mode, --active or --add-agents. ${NOTHING}`);
  const row = await findWorkflow(sdk, identifier);
  const own = await shape(sdk);
  const id = raw(row.sys_id), team = raw(row.team);
  if (own.workflow && on !== undefined) change.active = on;
  // The plan is long, so only a change to it reads it.
  if (instructions !== undefined) {
    const [current] = await read(sdk, 'sn_aia_usecase', `sys_id=${id}`, 'sys_id,base_plan', 1);
    if (!current || raw(current.sys_id) !== id) throw new AppError(CodeAPI, `sn_aia_usecase did not return ${id}. ${NOTHING}`);
    row.base_plan = current.base_plan;
  }
  const write = Object.fromEntries(Object.entries(change).filter(([key, value]) => raw(row[key]) !== value));
  if (write.name) await freeName(sdk, 'sn_aia_usecase', write.name, 'agentic workflow');
  const steps = Object.keys(write).length ? [{ table: 'sn_aia_usecase', what: 'workflow', id, write }] : [];
  if (on !== undefined) steps.push(...await configSteps(sdk, 'sn_aia_usecase_config_override', 'usecase_configuration', id, on));
  // A workflow's agents are its team's members.
  if (addAgents !== undefined) {
    if (!isSysId(team)) throw errUsage(`${raw(row.name)} has no team, so its members cannot be read or added. ${NOTHING}`);
    const rows = await read(sdk, 'sn_aia_team_member', `team=${team}`, 'agent,team', 201);
    if (rows.some(m => raw(m.team) !== team)) throw new AppError(CodeAPI, `sn_aia_team_member returned a member of another team. ${NOTHING}`);
    if (rows.length > 200) throw new AppError(CodeAPI, `${raw(row.name)}'s team has more than 200 members, so a repeat cannot be ruled out. ${NOTHING}`);
    const current = new Set(rows.map(m => raw(m.agent)));
    for (const agent of await agentList(sdk, addAgents)) {
      if (current.has(raw(agent.sys_id))) throw errUsage(`${raw(agent.name)} is already in ${raw(row.name)}. ${NOTHING}`);
      steps.push({ table: 'sn_aia_team_member', what: `member ${raw(agent.name)}`, write: defined({ agent: raw(agent.sys_id), team, usecase: own.memberUsecase ? id : undefined }) });
    }
  }
  if (write.base_plan !== undefined) steps.push(...await versionSteps(sdk, 'sn_aia_usecase', id, write.base_plan));
  if (!steps.length) throw errUsage(`${raw(row.name)} already has those values. ${NOTHING}`);
  return plan(sdk, steps, yes, { workflow: { sys_id: id, name: raw(row.name) } });
}

// ---- triggers

async function checkTable(sdk, table) {
  if (!TABLE.test(table)) throw errUsage(`--table must be a table name. ${NOTHING}`);
  const rows = await read(sdk, 'sys_db_object', `name=${table}`, 'sys_id,name', 1);
  if (!rows.length || raw(rows[0].name) !== table) throw errUsage(`No table named ${table} exists. ${NOTHING}`);
}

const whenOf = value => {
  if (value !== undefined && !TRIGGER_WHEN.includes(value)) throw errUsage(`--when must be one of ${TRIGGER_WHEN.join(', ')}; scheduled triggers are set up in AI Agent Studio. ${NOTHING}`);
  return value;
};

// A trigger and its mapping row, as the SDK writes them; inactive unless --active, as the SDK leaves it.
export async function createTrigger(sdk, { workflow, name, table, condition, when, channel, active = false, scope, yes = false } = {}) {
  const triggerName = nameOf(name, '--name', { required: true });
  const target = text(table, '--table', { required: true });
  const query = text(condition, '--condition', { required: true });
  const kind = whenOf(text(when, '--when', { required: true }));
  const via = text(channel, '--channel') ?? NOW_ASSIST_PANEL;
  if (!isSysId(via)) throw errUsage(`--channel must be a channel sys_id. ${NOTHING}`);
  await checkTable(sdk, target);
  const flow = await findWorkflow(sdk, text(workflow, '--workflow', { required: true }));
  const flowId = raw(flow.sys_id);
  const same = await read(sdk, 'sn_aia_trigger_configuration', `usecase=${flowId}^name=${triggerName}`, 'sys_id', 1);
  if (same.length) throw errUsage(`${raw(flow.name)} already has a trigger named ${triggerName} (${raw(same[0].sys_id)}). ${NOTHING}`);
  return plan(sdk, [
    { table: 'sn_aia_trigger_configuration', what: 'trigger', as: 'trigger', write: { name: triggerName, internal_name: internalName(scope, triggerName), usecase: flowId, target_table: target, condition: query, trigger_flow_definition_type: kind, channel: via, active: flag(active) } },
    { table: 'sn_aia_trigger_agent_usecase_m2m', what: 'trigger mapping', write: ids => ({ trigger_configuration: ids.trigger, related_resource_table: 'sn_aia_usecase', related_resource_record: flowId, active: 'false' }) },
  ], yes, { workflow: { sys_id: flowId, name: raw(flow.name) } });
}

export async function updateTrigger(sdk, identifier, { name, table, condition, when, active, yes = false } = {}) {
  const change = defined({ name: nameOf(name, '--name'), target_table: text(table, '--table'), condition: text(condition, '--condition'), trigger_flow_definition_type: whenOf(text(when, '--when')), active: flag(active) });
  if (!Object.keys(change).length) throw errUsage(`Give at least one of --name, --table, --condition, --when or --active. ${NOTHING}`);
  const id = text(identifier, 'The trigger', { required: true });
  if (!isSysId(id)) throw errUsage(`Name the trigger by its sys_id (jsn aiagents workflows lists each with its sys_id). ${NOTHING}`);
  if (change.target_table) await checkTable(sdk, change.target_table);
  const row = await (async () => { try { return await byId(sdk, 'sn_aia_trigger_configuration', id, 'sys_id,name,target_table,condition,trigger_flow_definition_type,active,usecase'); } catch (error) { if (absent(error)) throw notInstalled(AIA, 'sn_aia_trigger_configuration', PLUGIN_HINT, error); throw error; } })();
  if (!row) throw errUsage(`No AI agent trigger ${id} was found. ${NOTHING}`);
  const write = Object.fromEntries(Object.entries(change).filter(([key, value]) => raw(row[key]) !== value));
  if (!Object.keys(write).length) throw errUsage(`That trigger already has those values. ${NOTHING}`);
  return plan(sdk, [{ table: 'sn_aia_trigger_configuration', what: 'trigger', id, write }], yes, { trigger: { sys_id: id, name: raw(row.name) } });
}

export function formatWrite(data) {
  const lines = [];
  if (data.dry_run) {
    lines.push('Preview: nothing was changed. Would write:');
    for (const step of data.steps) lines.push(`  ${step.sys_id ? 'update' : 'create'} ${step.what} (${step.table}${step.sys_id ? ` ${step.sys_id}` : ''}): ${Object.entries(step.write).map(([key, value]) => `${key}=${String(value).length > 60 ? `${String(value).slice(0, 59)}…` : value}`).join(', ')}`);
    if (data.rerun) lines.push(`Rerun with --yes to write it: ${data.rerun}`);
    return lines.join('\n');
  }
  for (const step of data.steps) lines.push(`${step.mismatches ? '!' : 'Wrote'} ${step.what} ${step.table} ${step.sys_id}${step.mismatches ? `: ${step.mismatches.join(', ')} did not read back as sent` : ''}`);
  if (data.failed) lines.push(`Stopped: the ${data.failed.step} write on ${data.failed.table} failed: ${data.failed.error}. ${data.failed.note}`);
  if (data.not_written) lines.push(`Stopped: ${data.not_written} later step(s) were not written. The records above were not undone.`);
  return lines.join('\n');
}
