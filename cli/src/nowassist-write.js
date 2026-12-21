// jsn nowassist activate, deactivate, in-product and set. Each previews unless --yes and reads back what it wrote.
//
// activate, deactivate and set make the call AI Admin Hub's own pages make: a POST to its scripted REST operation
// (sn_nowassist_admin now_assist_admin_console_api/util) with ACTIVATE_SKILL_CONFIG, DEACTIVATE_SKILL_CONFIG or
// UPDATE_SKILL_CONFIG_VAR_SET. Behind it NAASkilConfigActivateToggler keeps the status row, In Product and In Mobile,
// the Now Assist panel applicability and the guardrails in step, and NAASkillConfigVarUtil sets the var set's variables
// with gr.vars. Those script includes are private to AI Admin Hub's scope, and a background script cannot run in that
// scope, so the REST operation is the only way in. in-product sets In Product Active (or In Mobile Active) on the
// skill's status row with the Table API, the field ServiceNow's docs tell an admin to tick on that record.
// The status row and var sets are application files, so every write needs the scope and update set guard.
// Nothing here runs a skill or calls an LLM.
import { AppError, CodeAPI, errUsage, errUsageHint } from './errors.js';
import { findSkill, isOn, raw, read, SKILL_STATES } from './nowassist.js';

const NOTHING = 'Nothing was changed.';
const STATUS = 'sn_nowassist_skill_config_status';
const VAR_SET = 'sn_nowassist_skill_config_var_set';
const ADMIN_API = '/api/sn_nowassist_admin/now_assist_admin_console_api/util';
const SYS_ID = /^[0-9a-f]{32}$/;
const skillName = row => `${raw(row.name)} [${raw(row.sys_id)}]`;

// The operation answers 200 on success and 401, 422 or 400 with { data } or { error } when it refuses.
async function adminCall(sdk, body) {
  try {
    await sdk.request(`${sdk.baseURL}${ADMIN_API}`, { method: 'POST', body: JSON.stringify(body) });
    return null;
  } catch (error) {
    // AI Admin Hub answers 401 when the user may not edit the skill, which reads like a rejected sign-in.
    if (error?.status === 401) return 'HTTP 401. AI Admin Hub answers 401 when the profile\'s user may not edit this skill, as well as when the sign-in is rejected.';
    return error?.message || String(error);
  }
}

async function statusOf(sdk, id) {
  const rows = await read(sdk, STATUS, `skill_config=${id}`, 'sys_id,skill_config,active,in_product_active,in_mobile_active,sys_scope', 2);
  if (rows.some(r => raw(r.skill_config) !== id)) throw new AppError(CodeAPI, `${STATUS} returned a row for another skill. ${NOTHING}`);
  if (rows.length > 1) throw errUsage(`The skill has more than one ${STATUS} row. ${NOTHING}`);
  return rows[0] ?? null;
}
const snap = (row, status) => status
  ? { status: true, on: isOn(status.active), in_product: isOn(status.in_product_active), in_mobile: isOn(status.in_mobile_active) }
  : { status: false, on: isOn(row.active), in_product: null, in_mobile: null };

// The status row and a var set are application files, so the platform captures each write in the selected update set.
// The write guard has verified the selection; this checks it is the scope of the record written.
async function assertScope(sdk, context, scopeId, what) {
  if (context?.verified && context.application_id === scopeId) return;
  const [scopeRow] = scopeId ? await read(sdk, 'sys_scope', `sys_id=${scopeId}`, 'sys_id,scope', 1) : [];
  const name = scopeId === 'global' ? 'global' : raw(scopeRow?.scope) || scopeId;
  throw errUsageHint(`${what} belongs to scope ${name}${context?.scope ? `, not the selected ${context.scope}` : ''}. ${NOTHING}`,
    `Select that scope and an update set in it, then rerun with --expect-scope ${name} --expect-update-set <its update set>.`);
}

// ---- activate and deactivate

export async function toggleSkill(sdk, context, verb, { skill, yes = false } = {}) {
  const activate = verb === 'activate';
  const row = await findSkill(sdk, skill);
  const id = raw(row.sys_id), state = SKILL_STATES[raw(row.state)] ?? raw(row.state);
  if (!SYS_ID.test(id)) throw new AppError(CodeAPI, `The skill read back with no sys_id. ${NOTHING}`);
  if (activate && state !== 'published') throw errUsageHint(`${skillName(row)} is ${state}; AI Admin Hub activates only published skills. ${NOTHING}`, 'A custom skill is published from AI Skill Kit.');
  const status = await statusOf(sdk, id);
  const before = snap(row, status);
  // AI Admin Hub's Activate passes whether the skill has var sets: with none it also turns on In Product.
  const sets = await read(sdk, VAR_SET, `skill_config=${id}`, 'sys_id,skill_config', 1);
  const hasVarSet = sets.some(s => raw(s.skill_config) === id);
  const base = { action: verb, skill: { sys_id: id, name: raw(row.name), state }, has_var_sets: hasVarSet, before };
  if (before.on === activate) return { ...base, dry_run: !yes, writes_performed: false, unchanged: true };
  // With no status row the platform makes one in global.
  await assertScope(sdk, context, status ? raw(status.sys_scope) : 'global', `The status row of ${skillName(row)}`);
  if (!yes) return { ...base, dry_run: true, writes_performed: false };
  const refused = await adminCall(sdk, activate ? { operation: 'ACTIVATE_SKILL_CONFIG', skillConfigId: id, hasVarSet } : { operation: 'DEACTIVATE_SKILL_CONFIG', skillConfigId: id });
  const [again] = await read(sdk, 'sn_nowassist_skill_config', `sys_id=${id}`, 'sys_id,active', 1);
  const after = snap(again ?? row, await statusOf(sdk, id));
  return { ...base, dry_run: false, writes_performed: true, after, ok: !refused && after.on === activate, ...(refused ? { error: refused } : {}) };
}

const flags = s => `on ${s.on ? 'yes' : 'no'}, in product ${s.in_product === null ? '?' : s.in_product ? 'yes' : 'no'}, in mobile ${s.in_mobile === null ? '?' : s.in_mobile ? 'yes' : 'no'}${s.status ? '' : ' (no status row)'}`;
export function formatToggle(data) {
  const name = `${data.skill.name} [${data.skill.sys_id}]`;
  if (data.unchanged) return `${name} is already ${data.action === 'activate' ? 'on' : 'off'} (${flags(data.before)}). ${NOTHING}`;
  if (data.dry_run) {
    return [`Preview: would ${data.action} ${name} (${flags(data.before)}) through AI Admin Hub's REST API. ${NOTHING}`,
      data.action === 'deactivate' ? 'Deactivating also clears In Product Active and In Mobile Active.'
        : data.has_var_sets ? 'It has var sets, so In Product Active is left as it is; AI Admin Hub sets it in the skill\'s guided setup.' : 'It has no var sets, so activating also sets In Product Active, as AI Admin Hub does.',
      ...(data.rerun ? [`Rerun with --yes to ${data.action} it: ${data.rerun}`] : [])].join('\n');
  }
  const head = data.ok ? `${data.action === 'activate' ? 'Activated' : 'Deactivated'} ${name}: ${flags(data.after)}.` : `${data.action} did not take on ${name}: ${flags(data.after)}.`;
  return data.error ? `${head}\nAI Admin Hub refused: ${data.error}` : head;
}

// ---- in-product

export async function setInProduct(sdk, context, { skill, value, mobile = false, yes = false } = {}) {
  if (!['on', 'off'].includes(value)) throw errUsage(`Say on or off. ${NOTHING}`);
  const want = value === 'on', field = mobile ? 'in_mobile_active' : 'in_product_active', label = mobile ? 'In Mobile Active' : 'In Product Active';
  const row = await findSkill(sdk, skill);
  const id = raw(row.sys_id);
  const status = await statusOf(sdk, id);
  if (!status) throw errUsageHint(`${skillName(row)} has no ${STATUS} row, so it has no ${label} to set. ${NOTHING}`, `AI Admin Hub makes that row when it activates the skill: jsn nowassist activate ${id}`);
  const statusId = raw(status.sys_id), before = isOn(status[field]);
  const base = { action: 'in-product', field, skill: { sys_id: id, name: raw(row.name) }, status: statusId, on: isOn(status.active), before, want };
  if (before === want) return { ...base, dry_run: !yes, writes_performed: false, unchanged: true };
  await assertScope(sdk, context, raw(status.sys_scope), `The status row of ${skillName(row)}`);
  if (!yes) return { ...base, dry_run: true, writes_performed: false };
  await sdk.update(STATUS, statusId, { [field]: String(want) }, { method: 'PATCH' });
  const after = await statusOf(sdk, id);
  const stored = after && raw(after.sys_id) === statusId ? isOn(after[field]) : null;
  return { ...base, dry_run: false, writes_performed: true, after: stored, ok: stored === want };
}

export function formatInProduct(data) {
  const name = `${data.skill.name} [${data.skill.sys_id}]`, label = data.field === 'in_mobile_active' ? 'In Mobile Active' : 'In Product Active', word = v => v ? 'on' : 'off';
  if (data.unchanged) return `${name} already has ${label} ${word(data.want)}. ${NOTHING}`;
  if (data.dry_run) return [`Preview: would set ${label} ${word(data.want)} for ${name} on its status row [${data.status}]. ${NOTHING}`,
    ...(data.want && !data.on ? ['The skill is off, so it will not appear until it is activated.'] : []), ...(data.rerun ? [`Rerun with --yes to set it: ${data.rerun}`] : [])].join('\n');
  return data.ok ? `Set ${label} ${word(data.want)} for ${name}.` : `${label} for ${name} read back as ${data.after === null ? 'unreadable' : word(data.after)}, not ${word(data.want)}.`;
}

// ---- set

export function parseAssignments(list) {
  const pairs = (Array.isArray(list) ? list : [list]).filter(item => item !== undefined).map(String);
  if (!pairs.length) throw errUsage(`Give at least one name=value. ${NOTHING}`);
  const out = new Map();
  for (const pair of pairs) {
    const at = pair.indexOf('=');
    const name = at > 0 ? pair.slice(0, at).trim() : '';
    if (!/^[a-z_][a-z0-9_]*$/i.test(name)) throw errUsage(`"${pair}" is not name=value with a variable name of letters, digits and underscores. ${NOTHING}`);
    if (out.has(name)) throw errUsage(`${name} is given twice. ${NOTHING}`);
    out.set(name, pair.slice(at + 1));
  }
  return out;
}

async function storedValues(sdk, setId, vars) {
  const rows = await read(sdk, 'sys_variable_value', `document=${VAR_SET}^document_key=${setId}`, 'sys_id,document,document_key,variable,value', 501);
  if (rows.some(r => raw(r.document_key) !== setId)) throw new AppError(CodeAPI, `sys_variable_value returned a value of another record. ${NOTHING}`);
  const byVar = new Map(rows.map(r => [raw(r.variable), raw(r.value)]));
  const value = name => byVar.has(raw(vars.get(name).sys_id)) ? byVar.get(raw(vars.get(name).sys_id)) : null;
  value.all = byVar;
  return value;
}

const same = (change, stored) => stored !== null && (change.type === 'boolean' ? isOn(stored) === (change.value === 'true') : stored === change.value);

export async function setVariables(sdk, context, { skill, varSet, assignments, yes = false } = {}) {
  const values = parseAssignments(assignments);
  const wanted = varSet === undefined ? undefined : String(varSet).trim();
  if (wanted !== undefined && (!wanted || /[\^,\p{Cc}]/u.test(wanted))) throw errUsage(`--var-set must be a var set name, title or sys_id without ^, commas or line breaks. ${NOTHING}`);
  const row = await findSkill(sdk, skill);
  const id = raw(row.sys_id);
  const sets = await read(sdk, VAR_SET, `skill_config=${id}^ORDERBYorder`, 'sys_id,name,title,config_type,skill_config,sys_scope,step_completed', 101);
  if (sets.some(s => raw(s.skill_config) !== id)) throw new AppError(CodeAPI, `${VAR_SET} returned a row for another skill. ${NOTHING}`);
  const label = s => `${raw(s.title) || raw(s.name)} [${raw(s.sys_id)}]`;
  if (!sets.length) throw errUsage(`${skillName(row)} has no var sets, so it has no variables to set. ${NOTHING}`);
  const matches = wanted === undefined ? sets : sets.filter(s => [raw(s.sys_id), raw(s.name).toLowerCase(), raw(s.title).toLowerCase()].includes(wanted.toLowerCase()));
  if (matches.length !== 1) {
    throw errUsageHint(`${wanted === undefined ? `${skillName(row)} has ${sets.length} var sets; name one with --var-set.` : matches.length ? `${matches.length} var sets match "${wanted}"; name one by sys_id.` : `No var set of ${skillName(row)} matches "${wanted}".`} ${NOTHING}`,
      sets.map(label).join('\n'));
  }
  const set = matches[0], setId = raw(set.sys_id), setScope = raw(set.sys_scope);
  const defs = await read(sdk, 'sn_nowassist_skill_config_var', `model=${raw(set.config_type)}^active=true`, 'sys_id,element,label,internal_type,model', 501);
  const vars = new Map(defs.filter(v => raw(v.model) === raw(set.config_type)).map(v => [raw(v.element), v]));
  const unknown = [...values.keys()].filter(name => !vars.has(name));
  if (unknown.length) throw errUsageHint(`${label(set)} has no variable ${unknown.join(', ')}. ${NOTHING}`, `Its variables: ${[...vars.keys()].join(', ') || '(none)'}`);
  await assertScope(sdk, context, setScope || 'unknown', label(set));
  // A boolean is stored as 1 or 0, so it is sent as true or false and compared as a boolean.
  for (const [name, value] of values) {
    if (raw(vars.get(name).internal_type) !== 'boolean') continue;
    const word = value.trim().toLowerCase();
    if (!['true', 'false', '1', '0'].includes(word)) throw errUsage(`${name} is a boolean: give true or false. ${NOTHING}`);
    values.set(name, String(['true', '1'].includes(word)));
  }
  const was = await storedValues(sdk, setId, vars);
  const changes = [...values].map(([name, value]) => ({ name, label: raw(vars.get(name).label), type: raw(vars.get(name).internal_type), before: was(name), value }));
  const base = { action: 'set', skill: { sys_id: id, name: raw(row.name) }, var_set: { sys_id: setId, name: raw(set.title) || raw(set.name), scope: context.scope }, update_set: context.update_set?.name ?? null, changes };
  if (changes.every(c => same(c, c.before))) return { ...base, dry_run: !yes, writes_performed: false, unchanged: true };
  if (!yes) return { ...base, dry_run: true, writes_performed: false };
  // step_completed goes back as it is, so AI Admin Hub's guided setup keeps the step's state.
  const refused = await adminCall(sdk, { operation: 'UPDATE_SKILL_CONFIG_VAR_SET', skillConfigId: id, skillConfigVarSetId: setId,
    skillConfigVarSetData: { props: Object.fromEntries(values), step_completed: isOn(set.step_completed) } });
  const now = await storedValues(sdk, setId, vars);
  for (const change of changes) change.after = now(change.name);
  // The variables not named must come back as they were.
  const named = new Set(changes.map(c => raw(vars.get(c.name).sys_id)));
  const others = [...vars].filter(([, v]) => !named.has(raw(v.sys_id)) && was.all.get(raw(v.sys_id)) !== now.all.get(raw(v.sys_id)))
    .map(([name, v]) => ({ name, before: was.all.get(raw(v.sys_id)) ?? null, after: now.all.get(raw(v.sys_id)) ?? null }));
  return { ...base, dry_run: false, writes_performed: true, ok: !refused && !others.length && changes.every(c => same(c, c.after)), ...(others.length ? { others_changed: others } : {}), ...(refused ? { error: refused } : {}) };
}

export function formatSet(data) {
  const lines = [`${data.dry_run ? 'Preview: ' : ''}${data.var_set.name} of ${data.skill.name} [${data.var_set.sys_id}], scope ${data.var_set.scope}, update set ${data.update_set ?? '?'}`];
  for (const c of data.changes) lines.push(`  ${c.name}: ${JSON.stringify(c.before)} -> ${JSON.stringify(c.value)}${c.after === undefined ? '' : same(c, c.after) ? ' (read back)' : ` (read back as ${JSON.stringify(c.after)})`}`);
  if (data.unchanged) lines.push(`Every value is already set. ${NOTHING}`);
  else if (data.dry_run) lines.push(NOTHING, ...(data.rerun ? [`Rerun with --yes to set them: ${data.rerun}`] : []));
  else if (!data.ok) {
    for (const o of data.others_changed || []) lines.push(`  ${o.name}, not named, changed: ${JSON.stringify(o.before)} -> ${JSON.stringify(o.after)}`);
    lines.push(data.error ? `AI Admin Hub refused: ${data.error}` : data.others_changed ? 'A variable that was not named changed.' : 'A value did not read back as sent.');
  }
  return lines.join('\n');
}
