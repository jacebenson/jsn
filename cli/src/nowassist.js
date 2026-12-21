// Now Assist skills, read-only: the skills AI Admin Hub lists, where each is on, what runs it, and what is set up wrong.
//
// A skill is a sn_nowassist_skill_config row: its state (Draft, Published and the rest), its family
// (sn_nowassist_skill_family, nested workflow > product > feature) and what it runs (skill_table and skill_id, a OneExtend
// capability). Whether it is on is its sn_nowassist_skill_config_status row's active, or the skill's own active when it has
// no status row, as AI Admin Hub's NAASkilConfigActivateToggler reads it; the status row also holds whether it shows in the
// product and in mobile, and for which roles. ServiceNow's docs say a skill that is on but not In Product Active does not
// appear. A sn_ns_skill_config_ui row overrides how AI Admin Hub shows a skill, often hiding it, by a script. The capability's
// providers are its definitions (sys_one_extend_capability_definition, each with an LLM connection) and the definition
// configs that make one active and the default. Prompts are sys_generative_ai_config rows on a definition, with a version
// and a state (Draft, Finalized, Published); AI Skill Kit needs one finalized before a skill publishes. Inputs and outputs are
// sys_one_extend_definition_attribute rows. Settings are var sets whose values are sys_variable_value rows. Who may use a skill
// is the status roles, sn_nowassist_skill_config_applicability rows and the sys_gen_ai_skill_applicability it names.
// Nothing here runs a skill or calls an LLM.
import { AppError, CodeAmbiguous, CodeAPI, errNotFoundHint, errUsage, errUsageHint } from './errors.js';
import { assertSafeExactMatch } from './helpers.js';
import { isSysId } from './resolve-record.js';

const SKILLS = 'sn_nowassist_skill_config';
const CAPABILITY = 'sys_one_extend_capability';
const MAX = 1000;
const CHUNK = 100;
export const raw = value => String(value && typeof value === 'object' ? value.value ?? '' : value ?? '');
export const isOn = value => ['true', '1'].includes(raw(value));
const int = value => /^-?\d+$/.test(raw(value)) ? Number(raw(value)) : null;
export const SKILL_STATES = { 0: 'draft', 1: 'published', 2: 'archive', 3: 'deprecated', 4: 'draft_archive' };
const STATE_VALUE = Object.fromEntries(Object.entries(SKILL_STATES).map(([value, name]) => [name, value]));
const SKILL_FIELDS = 'sys_id,name,internal_name,description,state,active,skill_family,skill_table,skill_id,parent,is_template,edited_in_nask,nap_skill_applicability,sys_scope,sys_updated_on';
const STATUS_FIELDS = 'sys_id,skill_config,active,in_product_active,in_mobile_active,in_product_roles,in_mobile_roles';

function bounds(limit, offset) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw errUsage('--limit must be an integer from 1 to 200.');
  if (!Number.isSafeInteger(offset) || offset < 0) throw errUsage('--offset must be a nonnegative integer.');
}

export async function read(sdk, table, query, fields, limit, offset = 0) {
  const params = new URLSearchParams({ sysparm_query: query, sysparm_fields: fields, sysparm_limit: String(limit), sysparm_offset: String(offset), sysparm_display_value: 'false', sysparm_exclude_reference_link: 'true' });
  const rows = await sdk.listStrict(table, params);
  if (rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) throw new AppError(CodeAPI, `${table} returned malformed rows.`);
  return rows;
}
// The skill table itself: a 400, 403 or 404 means Now Assist is absent or hidden, never "no skills".
async function readMain(sdk, ...args) {
  try { return await read(sdk, SKILLS, ...args); }
  catch (error) {
    if (![400, 403, 404].includes(error?.status)) throw error;
    throw new AppError(CodeAPI, `${SKILLS} could not be read (HTTP ${error.status}).`, 'Now Assist may not be installed, or this account lacks admin or sn_nowassist_admin.', error.status, error);
  }
}
// Rows whose `field` is one of `ids`, read in chunks and checked to point at what was asked. A denied or missing side
// table is null, which callers report as unknown, never as none.
async function children(sdk, table, field, ids, fields, warnings, order = '') {
  const want = [...new Set(ids.filter(isSysId))], rows = [];
  try {
    for (let n = 0; n < want.length; n += CHUNK) {
      const part = want.slice(n, n + CHUNK);
      const got = await read(sdk, table, `${field}IN${part.join(',')}${order}`, [...new Set([field, ...fields.split(',')])].join(','), MAX + 1);
      if (got.some(row => !part.includes(raw(row[field])))) throw new AppError(CodeAPI, `${table} returned a row outside the ${field} values asked for.`);
      rows.push(...got);
      if (got.length > MAX) { warnings.push(`Only the first ${MAX} ${table} rows per ${CHUNK} parents were read, so some are missing.`); }
    }
  } catch (error) {
    if (![400, 403, 404].includes(error?.status)) throw error;
    warnings.push(`${table} could not be read (HTTP ${error.status}), so what it holds is unknown.`);
    return null;
  }
  return rows;
}
const byField = (rows, field) => { const map = new Map(); for (const row of rows || []) { const key = raw(row[field]); map.set(key, [...(map.get(key) || []), row]); } return map; };
const page = (rows, limit, offset) => ({ rows: rows.slice(0, limit), pagination: { limit, offset, has_more: rows.length > limit, next_offset: rows.length > limit ? offset + limit : null } });

// Families nest workflow > product > feature through parent; the path is read top down, and a loop stops it.
async function families(sdk, warnings) {
  let rows, denied = false;
  try { rows = await read(sdk, 'sn_nowassist_skill_family', 'ORDERBYname', 'sys_id,name,type,category,parent', MAX + 1); }
  catch (error) { if (![400, 403, 404].includes(error?.status)) throw error; warnings.push(`sn_nowassist_skill_family could not be read (HTTP ${error.status}), so families are unknown.`); rows = []; denied = true; }
  if (rows.length > MAX) warnings.push(`Only the first ${MAX} skill families were read.`);
  const map = new Map(rows.slice(0, MAX).map(row => [raw(row.sys_id), { sys_id: raw(row.sys_id), name: raw(row.name), type: raw(row.type), category: raw(row.category), parent: raw(row.parent) }]));
  const path = id => { const names = [], seen = new Set(); for (let at = map.get(id); at && !seen.has(at.sys_id); at = map.get(at.parent)) { seen.add(at.sys_id); names.unshift(at.name); } return names; };
  const below = id => { const out = new Set([id]); let grew = true; while (grew) { grew = false; for (const f of map.values()) if (out.has(f.parent) && !out.has(f.sys_id)) { out.add(f.sys_id); grew = true; } } return [...out]; };
  return { map, path, below, readable: !denied };
}

// On is the status row's active; with no status row, the skill's own. Unknown when the status table cannot be read.
function view(row, status, fams, overrides) {
  const familyId = raw(row.skill_family), family = fams.map.get(familyId), override = overrides ? (overrides.get(raw(row.sys_id)) || [])[0] : undefined;
  return { sys_id: raw(row.sys_id), name: raw(row.name), internal_name: raw(row.internal_name), state: SKILL_STATES[raw(row.state)] ?? raw(row.state),
    on: status === undefined ? null : status ? isOn(status.active) : isOn(row.active),
    in_product: status ? isOn(status.in_product_active) : null, in_mobile: status ? isOn(status.in_mobile_active) : null,
    roles: status ? { in_product: raw(status.in_product_roles), in_mobile: raw(status.in_mobile_roles) } : null,
    family: familyId ? (family ? { sys_id: familyId, name: family.name, path: fams.path(familyId), category: family.category } : { sys_id: familyId, missing: fams.readable }) : null,
    edited_in_skill_kit: isOn(row.edited_in_nask), cloned_from: raw(row.parent) || null, template: isOn(row.is_template),
    admin_hub_override: overrides === null ? null : override ? { sys_id: raw(override.sys_id), name: raw(override.name) } : false,
    runs: { table: raw(row.skill_table), sys_id: raw(row.skill_id) }, scope: raw(row.sys_scope) };
}
// undefined: the status table could not be read; null: the skill has no status row.
const statusOf = (statuses, id) => statuses ? (statuses.get(id) || [])[0] ?? null : undefined;
const readOverrides = async (sdk, ids, warnings) => { const rows = await children(sdk, 'sn_ns_skill_config_ui', 'skill_config', ids, 'sys_id,name', warnings); return rows && byField(rows, 'skill_config'); };

// ---- list

export async function nowAssistList(sdk, { family, state, limit = 100, offset = 0 } = {}) {
  bounds(limit, offset);
  if (state !== undefined && !(state in STATE_VALUE)) throw errUsage(`--state must be one of ${Object.keys(STATE_VALUE).join(', ')}.`);
  const name = family === undefined ? undefined : String(family).trim();
  if (name !== undefined && (!name || /[\^,\p{Cc}]/u.test(name))) throw errUsage('--family must be a family name or sys_id without ^, commas or line breaks.');
  const warnings = [], fams = await families(sdk, warnings), terms = [];
  if (name !== undefined) {
    if (!fams.readable) throw new AppError(CodeAPI, 'sn_nowassist_skill_family could not be read, so --family cannot be matched.');
    const match = [...fams.map.values()].filter(f => f.sys_id === name || f.name.toLowerCase() === name.toLowerCase());
    if (!match.length) throw errNotFoundHint('Skill family', name, 'jsn records list --table sn_nowassist_skill_family --fields name,type,parent lists them.');
    terms.push(`skill_familyIN${[...new Set(match.flatMap(f => fams.below(f.sys_id)))].join(',')}`);
  }
  if (state !== undefined) terms.push(`state=${STATE_VALUE[state]}`);
  const { rows, pagination } = page(await readMain(sdk, [...terms, 'ORDERBYname^ORDERBYsys_id'].join('^'), SKILL_FIELDS, limit + 1, offset), limit, offset);
  const statusRows = await children(sdk, 'sn_nowassist_skill_config_status', 'skill_config', rows.map(row => raw(row.sys_id)), STATUS_FIELDS, warnings);
  const statuses = statusRows && byField(statusRows, 'skill_config');
  const overrides = await readOverrides(sdk, rows.map(row => raw(row.sys_id)), warnings);
  const skills = rows.map(row => view(row, statusOf(statuses, raw(row.sys_id)), fams, overrides));
  const counts = { skills: skills.length, on: skills.filter(s => s.on).length, in_product: skills.filter(s => s.in_product).length, published: skills.filter(s => s.state === 'published').length,
    edited_in_skill_kit: skills.filter(s => s.edited_in_skill_kit).length };
  return { counts, skills, warnings, pagination };
}

const yes = value => value === null ? '?' : value ? 'yes' : 'no';
export const onText = value => value === null ? 'on unknown' : value ? 'on' : 'off';
const familyText = f => !f ? 'no family' : f.missing ? `family ${f.sys_id} (not found)` : f.name ? f.path.join(' > ') : `family ${f.sys_id}`;
export function formatList(data) {
  const lines = [...data.warnings.map(text => `! ${text}`)];
  for (const s of data.skills) {
    lines.push(`${s.name} [${s.sys_id}]: ${s.state}, ${onText(s.on)}, in product ${yes(s.in_product)}, in mobile ${yes(s.in_mobile)}`);
    lines.push(`  ${familyText(s.family)}${s.roles?.in_product ? `; roles ${s.roles.in_product}` : ''}${s.edited_in_skill_kit ? '; edited in AI Skill Kit' : ''}${s.cloned_from ? `; cloned from ${s.cloned_from}` : ''}${s.admin_hub_override ? `; AI Admin Hub override "${s.admin_hub_override.name}"` : ''}`);
  }
  const c = data.counts;
  lines.push('', `${c.skills} skills: ${c.on} on, ${c.in_product} in product, ${c.published} published, ${c.edited_in_skill_kit} edited in AI Skill Kit${data.pagination.has_more ? `; more from --offset ${data.pagination.next_offset}` : ''}.`);
  return lines.join('\n');
}

// ---- show

export async function findSkill(sdk, identifier) {
  const value = String(identifier ?? '').trim();
  if (!value) throw errUsage('Name a skill by sys_id, name or internal name. jsn nowassist list shows them.');
  try { assertSafeExactMatch(value); }
  catch (error) { throw errUsageHint(error.message, 'Name the skill by its sys_id instead: jsn nowassist list shows it.'); }
  for (const field of isSysId(value) ? ['sys_id'] : ['name', 'internal_name']) {
    const rows = await readMain(sdk, `${field}=${value}`, SKILL_FIELDS, 21);
    if (rows.length > 1) throw new AppError(CodeAmbiguous, `${rows.length > 20 ? 'More than 20' : rows.length} skills match "${value}". Name one by sys_id.`, rows.slice(0, 20).map(row => `${raw(row.sys_id)}  ${raw(row.name)} (${SKILL_STATES[raw(row.state)] ?? raw(row.state)})`).join('\n'));
    if (rows.length && (field !== 'sys_id' || raw(rows[0].sys_id) === value)) return rows[0];
  }
  throw errNotFoundHint('Now Assist skill', value, 'jsn nowassist list shows every skill.');
}

// What runs a skill: its capability, providers, prompts, inputs and outputs. Each list is null when its table is unreadable.
async function capabilityParts(sdk, capIds, warnings) {
  const caps = await children(sdk, CAPABILITY, 'sys_id', capIds, 'sys_id,name,type,active', warnings);
  const definitions = await children(sdk, 'sys_one_extend_capability_definition', 'capability', capIds, 'sys_id,name,api_type,api,connection', warnings, '^ORDERBYorder');
  const configs = await children(sdk, 'sys_one_extend_definition_config', 'capability', capIds, 'sys_id,definition,default,active', warnings);
  const defIds = (definitions || []).map(row => raw(row.sys_id));
  const prompts = await children(sdk, 'sys_generative_ai_config', 'definition', defIds, 'sys_id,name,state,version,active,parent,model,provider_company,prompt_template_role,temperature,max_tokens,prompt,definition_table,sys_updated_on', warnings, '^ORDERBYname^ORDERBYDESCversion');
  const promptConfigs = await children(sdk, 'sys_generative_ai_prompt_config', 'definition', defIds, 'sys_id,ai_config,is_default,filter_type,order', warnings);
  const aliasIds = [...new Set((definitions || []).map(row => raw(row.connection)).filter(isSysId))];
  const aliases = await children(sdk, 'sys_alias', 'sys_id', aliasIds, 'sys_id,name', warnings);
  return { caps, definitions, configs, prompts: prompts && prompts.filter(row => !raw(row.definition_table) || raw(row.definition_table) === 'sys_one_extend_capability_definition'), promptConfigs, aliases };
}

function providersOf(capId, parts) {
  if (!parts.definitions) return null;
  const configs = byField(parts.configs, 'definition'), defaults = byField(parts.promptConfigs, 'ai_config'), aliases = new Map((parts.aliases || []).map(row => [raw(row.sys_id), raw(row.name)]));
  return parts.definitions.filter(row => raw(row.capability) === capId).map(row => {
    const id = raw(row.sys_id), config = (configs.get(id) || [])[0], connection = raw(row.connection);
    return { sys_id: id, name: raw(row.name), api_type: raw(row.api_type), api: raw(row.api), connection: connection ? { sys_id: isSysId(connection) ? connection : null, name: aliases.get(connection) ?? (isSysId(connection) ? null : connection) } : null,
      active: parts.configs === null ? null : config ? isOn(config.active) : false, default: parts.configs === null ? null : config ? isOn(config.default) : false, configured: parts.configs === null ? null : !!config,
      prompts: parts.prompts ? parts.prompts.filter(p => raw(p.definition) === id).map(p => ({ sys_id: raw(p.sys_id), name: raw(p.name), state: raw(p.state), version: int(p.version), active: isOn(p.active),
        default: parts.promptConfigs === null ? null : (defaults.get(raw(p.sys_id)) || []).some(c => isOn(c.is_default) && raw(c.definition) === id), previous_version: raw(p.parent) || null, model: raw(p.model), provider: raw(p.provider_company),
        role: raw(p.prompt_template_role), temperature: raw(p.temperature), max_tokens: int(p.max_tokens), updated: raw(p.sys_updated_on), prompt: raw(p.prompt) })) : null };
  });
}

export async function nowAssistShow(sdk, identifier) {
  const row = await findSkill(sdk, identifier);
  const id = raw(row.sys_id), warnings = [], fams = await families(sdk, warnings);
  const statusRows = await children(sdk, 'sn_nowassist_skill_config_status', 'skill_config', [id], STATUS_FIELDS, warnings);
  if (statusRows?.length > 1) warnings.push(`This skill has ${statusRows.length} status rows; the first is shown.`);
  const overrides = await readOverrides(sdk, [id], warnings);
  const skill = { ...view(row, statusRows ? statusRows[0] ?? null : undefined, fams, overrides), description: raw(row.description), updated: raw(row.sys_updated_on) };
  if (statusRows && !statusRows.length) warnings.push('This skill has no sn_nowassist_skill_config_status row, so its own Active flag says whether it is on and whether it shows in the product is unknown.');
  if (skill.admin_hub_override) warnings.push(`AI Admin Hub shows this skill as its override "${skill.admin_hub_override.name}" (sn_ns_skill_config_ui) decides, by a script; such overrides often hide a skill.`);

  const runsCapability = skill.runs.table === CAPABILITY && isSysId(skill.runs.sys_id);
  const parts = runsCapability ? await capabilityParts(sdk, [skill.runs.sys_id], warnings) : null;
  const cap = parts?.caps?.find(c => raw(c.sys_id) === skill.runs.sys_id);
  const capability = !runsCapability ? null : cap ? { sys_id: raw(cap.sys_id), name: raw(cap.name), type: raw(cap.type), active: isOn(cap.active) } : parts.caps === null ? null : { sys_id: skill.runs.sys_id, missing: true };
  const providers = parts ? providersOf(skill.runs.sys_id, parts) : null;
  const attrs = runsCapability ? await children(sdk, 'sys_one_extend_definition_attribute', 'capability', [skill.runs.sys_id], 'sys_id,name,label,type,data_type,mandatory,active,definition,default_value', warnings, '^ORDERBYorder') : [];
  const io = attrs && attrs.map(a => ({ sys_id: raw(a.sys_id), name: raw(a.name), label: raw(a.label), data_type: raw(a.data_type), mandatory: isOn(a.mandatory), active: isOn(a.active), provider: raw(a.definition) || null, default_value: raw(a.default_value), type: raw(a.type) }));
  const strip = a => { const { type: _type, ...rest } = a; return rest; };
  const inputs = io && io.filter(a => a.type === 'input').map(strip), outputs = io && io.filter(a => a.type === 'output').map(strip);

  const settings = await varSets(sdk, [id], warnings);
  const applicability = await applicabilityOf(sdk, row, skill, warnings);
  for (const note of checks(skill, capability, providers, applicability)) warnings.push(note.text);
  return { skill, capability, providers, inputs, outputs, settings: settings && settings.get(id) || (settings ? [] : null), applicability, warnings };
}

// Var sets and their variables: each var set's config type defines the variables; a value is a sys_variable_value row.
async function varSets(sdk, skillIds, warnings) {
  const sets = await children(sdk, 'sn_nowassist_skill_config_var_set', 'skill_config', skillIds, 'sys_id,name,title,config_type,parent,order,hide_step', warnings, '^ORDERBYorder');
  if (!sets) return null;
  const types = [...new Set(sets.map(s => raw(s.config_type)))];
  const vars = await children(sdk, 'sn_nowassist_skill_config_var', 'model', types, 'sys_id,element,label,internal_type,default_value,mandatory,active,order', warnings, '^ORDERBYorder');
  const values = await children(sdk, 'sys_variable_value', 'document_key', sets.map(s => raw(s.sys_id)), 'sys_id,document,variable,value', warnings);
  const typeNames = await children(sdk, 'sn_nowassist_skill_config_type', 'sys_id', types, 'sys_id,name', warnings);
  const byModel = byField(vars, 'model'), valueOf = byField((values || []).filter(v => raw(v.document) === 'sn_nowassist_skill_config_var_set'), 'document_key');
  const out = new Map();
  for (const s of sets) {
    const setId = raw(s.sys_id), stored = new Map((valueOf.get(setId) || []).map(v => [raw(v.variable), raw(v.value)]));
    const entry = { sys_id: setId, name: raw(s.name), title: raw(s.title), config_type: { sys_id: raw(s.config_type), name: raw((typeNames || []).find(t => raw(t.sys_id) === raw(s.config_type))?.name) || null },
      parent: raw(s.parent) || null, hidden: isOn(s.hide_step),
      variables: vars === null ? null : (byModel.get(raw(s.config_type)) || []).map(v => ({ sys_id: raw(v.sys_id), name: raw(v.element), label: raw(v.label), type: raw(v.internal_type),
        value: values === null ? null : stored.has(raw(v.sys_id)) ? stored.get(raw(v.sys_id)) : raw(v.default_value), set: values === null ? null : stored.has(raw(v.sys_id)), mandatory: isOn(v.mandatory) })) };
    out.set(raw(s.skill_config), [...(out.get(raw(s.skill_config)) || []), entry]);
  }
  return out;
}

async function applicabilityOf(sdk, row, skill, warnings) {
  const rules = await children(sdk, 'sn_nowassist_skill_config_applicability', 'skill_config', [skill.sys_id], 'sys_id,filter_parameters,order', warnings, '^ORDERBYorder');
  const napId = raw(row.nap_skill_applicability);
  const nap = isSysId(napId) ? await children(sdk, 'sys_gen_ai_skill_applicability', 'sys_id', [napId], 'sys_id,active,roles,condition,condition_mode,context_profile', warnings) : [];
  const napRow = nap?.find(r => raw(r.sys_id) === napId);
  return { roles: skill.roles, rules: rules && rules.map(r => ({ sys_id: raw(r.sys_id), order: int(r.order), filter_parameters: raw(r.filter_parameters) })),
    skill_applicability: !isSysId(napId) ? null : napRow ? { sys_id: napId, active: isOn(napRow.active), roles: raw(napRow.roles), condition: raw(napRow.condition), condition_mode: raw(napRow.condition_mode), context_profile: raw(napRow.context_profile) || null } : nap === null ? { sys_id: napId, unknown: true } : { sys_id: napId, missing: true } };
}

// The findings show and audit share. Each is a code and a sentence; unknown reads produce none.
function checks(skill, capability, providers, applicability) {
  const out = [], add = (code, text) => out.push({ code, text });
  if (skill.family?.missing) add('missing_family', `Its family ${skill.family.sys_id} was not found.`);
  if (capability?.missing) add('missing_capability', `It runs the capability ${capability.sys_id}, which was not found.`);
  if (skill.on !== true) return out;
  if (skill.in_product === false) add('on_not_in_product', 'It is on but not In Product Active, so it does not appear in the product (sn_nowassist_skill_config_status).');
  const rules = applicability?.rules, nap = applicability?.skill_applicability;
  if (skill.roles && !skill.roles.in_product && rules && !rules.length && !nap) add('on_no_applicability', 'It is on with no roles and no applicability rule, so anyone who reaches where it shows can use it.');
  if (capability && !capability.missing && !capability.active) add('on_capability_inactive', `It is on, but its capability ${capability.name} is inactive.`);
  if (!capability || capability.missing || providers?.some(p => p.active === null)) return out;
  if (providers && !providers.some(p => p.active)) add('on_no_provider', 'It is on, but its capability has no active provider (sys_one_extend_definition_config).');
  else if (providers && !providers.some(p => p.active && p.default)) add('on_no_default_provider', 'It is on, but none of its active providers is the default.');
  const prompts = (providers || []).filter(p => p.active).flatMap(p => p.prompts || []);
  if (prompts.length && !prompts.some(p => p.active && ['finalized', 'published'].includes(p.state))) add('on_no_final_prompt', 'It is on, but none of its active providers\' prompts is finalized or published.');
  return out;
}

export function formatShow(data) {
  const s = data.skill, lines = [`${s.name} [${s.sys_id}]`, `  ${s.internal_name}`, `  ${s.state}, ${onText(s.on)}, in product ${yes(s.in_product)}, in mobile ${yes(s.in_mobile)}; ${familyText(s.family)}`];
  if (s.edited_in_skill_kit || s.cloned_from || s.template) lines.push(`  ${[s.edited_in_skill_kit && 'edited in AI Skill Kit', s.cloned_from && `cloned from ${s.cloned_from}`, s.template && 'template'].filter(Boolean).join('; ')}`);
  lines.push(...data.warnings.map(text => `! ${text}`), '');
  const c = data.capability;
  lines.push(c ? (c.missing ? `Runs: capability ${c.sys_id} (not found)` : `Runs: ${c.name} (${c.type || 'no type'}${c.active ? '' : ', inactive'}) [${c.sys_id}]`) : `Runs: ${s.runs.table || '(nothing)'} ${s.runs.sys_id}`);
  if (data.providers === null) lines.push('Providers: unknown');
  else {
    lines.push(`Providers (${data.providers.length})`);
    for (const p of data.providers) {
      lines.push(`  ${p.name}: ${p.api_type}${p.connection ? `, connection ${p.connection.name || p.connection.sys_id}` : ''}; ${p.configured === null ? 'config unknown' : p.configured ? `${p.active ? 'active' : 'inactive'}${p.default ? ', default' : ''}` : 'no definition config'}`);
      for (const q of p.prompts || []) lines.push(`    Prompt ${q.name || '(unnamed)'} v${q.version ?? '?'}: ${q.state}${q.active ? '' : ', inactive'}${q.default ? ', default' : ''}; ${q.model || 'no model'}${q.max_tokens ? `, ${q.max_tokens} tokens` : ''}`);
    }
  }
  for (const [label, list] of [['Inputs', data.inputs], ['Outputs', data.outputs]]) {
    if (list === null) { lines.push(`${label}: unknown`); continue; }
    lines.push(`${label} (${list.length})`);
    for (const a of list) lines.push(`  ${a.name}: ${a.data_type || 'no type'}${a.mandatory ? ', mandatory' : ''}${a.active ? '' : ', inactive'}`);
  }
  if (data.settings === null) lines.push('Settings: unknown');
  else {
    lines.push(`Settings (${data.settings.length} var sets)`);
    for (const set of data.settings) {
      lines.push(`  ${set.title || set.name} (${set.config_type.name || set.config_type.sys_id})`);
      for (const v of set.variables || []) lines.push(`    ${v.name} = ${v.value === null ? '?' : JSON.stringify(v.value)}${v.set === false ? ' (default)' : ''}`);
    }
  }
  const a = data.applicability;
  lines.push('Applicability', `  Roles in product: ${a.roles ? a.roles.in_product || '(none)' : '?'}; in mobile: ${a.roles ? a.roles.in_mobile || '(none)' : '?'}`);
  lines.push(`  Rules: ${a.rules === null ? 'unknown' : a.rules.length ? a.rules.map(r => r.filter_parameters || '{}').join('; ') : '(none)'}`);
  if (a.skill_applicability) lines.push(`  Skill applicability ${a.skill_applicability.sys_id}: ${a.skill_applicability.unknown ? 'unknown' : a.skill_applicability.missing ? 'not found' : `${a.skill_applicability.active ? 'active' : 'inactive'}, roles ${a.skill_applicability.roles || '(none)'}${a.skill_applicability.condition ? `, when ${a.skill_applicability.condition}` : ''}`}`);
  return lines.join('\n');
}

// ---- audit

// Every skill is read. Dangling references are reported for all of them; the rest is checked on skills that are on and
// have no AI Admin Hub override (which often hides a skill), or on every skill with --all.
export async function nowAssistAudit(sdk, { all = false } = {}) {
  const warnings = [], fams = await families(sdk, warnings);
  const rows = await readMain(sdk, 'ORDERBYname^ORDERBYsys_id', SKILL_FIELDS, MAX + 1);
  if (rows.length > MAX) warnings.push(`Only the first ${MAX} skills were audited.`);
  const skillRows = rows.slice(0, MAX), ids = skillRows.map(row => raw(row.sys_id));
  const statusRows = await children(sdk, 'sn_nowassist_skill_config_status', 'skill_config', ids, STATUS_FIELDS, warnings);
  const statuses = statusRows && byField(statusRows, 'skill_config');
  const overrides = await readOverrides(sdk, ids, warnings);
  const capIds = [...new Set(skillRows.filter(row => raw(row.skill_table) === CAPABILITY).map(row => raw(row.skill_id)).filter(isSysId))];
  const parts = await capabilityParts(sdk, capIds, warnings);
  const ruleRows = await children(sdk, 'sn_nowassist_skill_config_applicability', 'skill_config', ids, 'sys_id,filter_parameters,order', warnings);
  const rules = ruleRows && byField(ruleRows, 'skill_config');
  const findings = [], counts = { skills: skillRows.length, on: 0, checked: 0, overridden: 0 };
  for (const row of skillRows) {
    const skill = view(row, statusOf(statuses, raw(row.sys_id)), fams, overrides);
    const checked = all || (skill.on === true && !skill.admin_hub_override);
    if (skill.on) counts.on++;
    if (skill.on && skill.admin_hub_override) counts.overridden++;
    if (checked) counts.checked++;
    if (checked && statuses && !statuses.has(skill.sys_id)) findings.push({ code: 'no_status', skill: skill.name, sys_id: skill.sys_id, text: 'It has no sn_nowassist_skill_config_status row, so whether it shows in the product is unknown.' });
    const runsCapability = skill.runs.table === CAPABILITY && isSysId(skill.runs.sys_id), cap = runsCapability ? parts.caps?.find(c => raw(c.sys_id) === skill.runs.sys_id) : null;
    const capability = !runsCapability ? null : cap ? { sys_id: raw(cap.sys_id), name: raw(cap.name), type: raw(cap.type), active: isOn(cap.active) } : parts.caps === null ? null : { sys_id: skill.runs.sys_id, missing: true };
    const napId = raw(row.nap_skill_applicability);
    const applicability = { rules: rules ? (rules.get(skill.sys_id) || []) : null, skill_applicability: isSysId(napId) ? { sys_id: napId } : null };
    for (const finding of checks(skill, capability, runsCapability ? providersOf(skill.runs.sys_id, parts) : null, applicability)) {
      if (checked || finding.code.startsWith('missing_')) findings.push({ code: finding.code, skill: skill.name, sys_id: skill.sys_id, text: finding.text });
    }
  }
  if (!all && counts.overridden) warnings.push(`${counts.overridden} skill(s) that are on have an AI Admin Hub override (sn_ns_skill_config_ui) and were not checked beyond dangling references; --all checks them.`);
  const by_code = {};
  for (const f of findings) by_code[f.code] = (by_code[f.code] || 0) + 1;
  return { scope: all ? 'all' : 'on', counts, findings, by_code, warnings };
}

export function formatAudit(data) {
  const lines = [...data.warnings.map(text => `! ${text}`)];
  for (const f of data.findings) lines.push(`${f.skill} [${f.sys_id}] ${f.code}: ${f.text}`);
  const c = data.counts;
  lines.push('', `${c.skills} skills read, ${c.on} on, ${c.checked} checked: ${data.findings.length ? `${data.findings.length} findings (${Object.entries(data.by_code).map(([code, n]) => `${n} ${code}`).join(', ')})` : 'no findings'}.`);
  return lines.join('\n');
}
