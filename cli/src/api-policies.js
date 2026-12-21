// REST API access policies (sys_api_access_policy): which inbound auth profiles a REST API accepts. An API that no
// active policy covers accepts any authentication the instance allows, Basic Auth included, so the audit names those.
import { AppError, CodeAPI, errNotFound, errUsage } from './errors.js';
import { captureRecordUpdate, prepareRecordCapture } from './record-capture.js';
import { newRecordSysId, writeRecordViaImport } from './record-xml-write.js';

const SYS_ID = /^[0-9a-f]{32}$/;
const raw = value => value && typeof value === 'object' ? String(value.value ?? '') : String(value ?? '');
const shown = value => value && typeof value === 'object' ? String(value.display_value ?? value.value ?? '') : String(value ?? '');
const NOTHING = 'Nothing was changed.';
const refuse = message => errUsage(`${message} ${NOTHING}`);
const malformed = message => Object.assign(new Error(message), { code: 'malformed_response' });
const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
export const POLICY_LIMIT = 500;
const PROFILE_LIMIT = 500;
const FIELDS = 'sys_id,name,active,api,api_path,version,http_method,api_resource,apply_global,apply_all,apply_all_methods,apply_all_resources,apply_all_versions,apply_all_tables,api_tablename,enforce_for_interactive_session';
// The profile classes whose credentials are tokens; the platform refuses them on a Global policy.
const TOKEN_CLASSES = new Set(['http_key_auth', 'http_hmac_auth']);

async function read(sdk, table, query, fields, limit) {
  const rows = await sdk.listStrict(table, new URLSearchParams({ sysparm_query: query, sysparm_fields: fields, sysparm_display_value: 'all', sysparm_exclude_reference_link: 'true', sysparm_limit: String(limit) }));
  if (rows.some(row => !isObject(row) || !SYS_ID.test(raw(row.sys_id)))) throw malformed(`Malformed ${table} response: expected rows with sys_ids`);
  return rows;
}
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const flag = value => raw(value) === 'true';

// Every inbound auth profile with what it accepts: basic, access_token (OAuth), oidc_token, mTLS, api_key, hmac or wsse.
export async function listProfiles(sdk) {
  const rows = await read(sdk, 'inbound_auth_profile', 'ORDERBYname', 'sys_id,name,active,sys_class_name,description', PROFILE_LIMIT + 1);
  const std = new Map((await read(sdk, 'std_http_auth', 'ORDERBYname', 'sys_id,type,oauth_entity', PROFILE_LIMIT + 1)).map(row => [raw(row.sys_id), row]));
  const kind = { http_key_auth: 'api_key', http_hmac_auth: 'hmac', http_body_auth: 'wsse' };
  const profiles = rows.slice(0, PROFILE_LIMIT).map(row => {
    const cls = raw(row.sys_class_name), s = std.get(raw(row.sys_id));
    return { sys_id: raw(row.sys_id), name: raw(row.name).trim(), active: flag(row.active), class: cls, accepts: cls === 'std_http_auth' ? (s ? raw(s.type) || 'unknown' : 'unknown') : kind[cls] || cls,
      ...(s && raw(s.oauth_entity) ? { oauth_entity: { sys_id: raw(s.oauth_entity), name: shown(s.oauth_entity) } } : {}) };
  });
  return { profiles, count: profiles.length, has_more: rows.length > PROFILE_LIMIT };
}

function policy(row, mappings, profiles) {
  const id = raw(row.sys_id);
  const linked = mappings.filter(m => raw(m.api_access_policy) === id).map(m => profiles.get(raw(m.inbound_auth_profile)) || { sys_id: raw(m.inbound_auth_profile), name: shown(m.inbound_auth_profile), accepts: 'unknown' });
  const all = flag(row.apply_all);
  return { sys_id: id, name: raw(row.name), active: flag(row.active), global: flag(row.apply_global), api: raw(row.api) || null, api_path: raw(row.api_path) || null,
    version: all || flag(row.apply_all_versions) ? '*' : raw(row.version) || null, method: all || flag(row.apply_all_methods) ? '*' : raw(row.http_method) || null,
    resource: all || flag(row.apply_all_resources) ? '*' : raw(row.api_resource) || null,
    tables: raw(row.api_path) !== 'now/table' ? [] : flag(row.apply_all_tables) ? ['*'] : raw(row.api_tablename).split(',').map(t => t.trim()).filter(Boolean),
    block_interactive: flag(row.enforce_for_interactive_session), profiles: linked, accepts: [...new Set(linked.filter(p => p.active !== false).map(p => p.accepts))] };
}

async function readPolicies(sdk, query) {
  const rows = await read(sdk, 'sys_api_access_policy', query, FIELDS, POLICY_LIMIT + 1);
  const ids = rows.slice(0, POLICY_LIMIT).map(row => raw(row.sys_id));
  const mappings = ids.length ? await read(sdk, 'sys_auth_profile_mapping', `api_access_policyIN${ids.join(',')}`, 'sys_id,api_access_policy,inbound_auth_profile', ids.length * 10 + 1) : [];
  if (mappings.some(m => !ids.includes(raw(m.api_access_policy)))) throw malformed('sys_auth_profile_mapping returned a mapping for a policy that was not asked for');
  const { profiles } = await listProfiles(sdk);
  const byId = new Map(profiles.map(p => [p.sys_id, p]));
  return { policies: rows.slice(0, POLICY_LIMIT).map(row => policy(row, mappings, byId)), has_more: rows.length > POLICY_LIMIT, profiles };
}

export async function listPolicies(sdk, { active = false } = {}) {
  const { policies, has_more } = await readPolicies(sdk, `${active ? 'active=true^' : ''}ORDERBYapi^ORDERBYname`);
  return { policies, count: policies.length, has_more };
}

export async function findPolicy(sdk, identifier) {
  if (typeof identifier !== 'string' || !identifier.trim() || /[\^\r\n]/.test(identifier)) throw errUsage('Name the policy by its name or sys_id, with no ^ or line breaks.');
  const id = identifier.trim();
  const { policies } = await readPolicies(sdk, SYS_ID.test(id) ? `sys_id=${id}` : `name=${id}^ORDERBYsys_id`);
  if (!policies.length) throw errNotFound('API access policy', id);
  if (policies.length > 1) throw errUsage(`${policies.length} policies are named ${id} (${policies.map(p => p.sys_id).join(', ')}); pass a sys_id.`);
  if (policies[0].sys_id !== id && !same(policies[0].name, id)) throw malformed(`sys_api_access_policy returned ${policies[0].sys_id}, which is not ${id}`);
  return policies[0];
}

// The REST API catalogue the API Explorer reads: result[namespace][service] = { route, svcName, versions: { v: { resources } } }.
export async function readCatalogue(sdk, namespace) {
  const body = await sdk.request(`${sdk.baseURL}/api/now/doc/services${namespace ? `?${new URLSearchParams({ namespace })}` : ''}`, { method: 'GET', readOnly: true });
  if (!isObject(body?.result)) throw malformed('Malformed REST API catalogue response: expected a result object');
  const apis = [];
  for (const [ns, services] of Object.entries(body.result)) {
    if (!isObject(services)) throw malformed(`Malformed REST API catalogue entry for namespace ${ns}`);
    for (const [name, api] of Object.entries(services)) {
      if (!isObject(api) || typeof api.route !== 'string') throw malformed(`Malformed REST API catalogue entry: ${ns}/${name}`);
      const versions = Object.fromEntries(Object.entries(isObject(api.versions) ? api.versions : {}).map(([v, e]) => [v, (Array.isArray(e?.resources) ? e.resources : []).filter(r => isObject(r) && typeof r.route === 'string' && typeof r.httpMethod === 'string').map(r => ({ method: r.httpMethod.toUpperCase(), route: r.route }))]));
      apis.push({ namespace: ns, name: api.svcName || name, path: api.route, versions });
    }
  }
  if (!apis.length) throw malformed('The REST API catalogue came back empty; this user may not be able to read the REST API Explorer.');
  return apis;
}

// Whether active policies cover every version, method and resource of an API, only some, or none. A Table API
// policy limited to some tables leaves the route open for every other table, so it does not count as covering it.
function coverage(api, policies) {
  const mine = policies.filter(p => p.active && !p.global && p.api_path === api.path);
  const routes = [...new Set(Object.entries(api.versions).flatMap(([version, list]) => list.map(r => `${version} ${r.method} ${r.route}`)))];
  const covered = routes.filter(r => {
    const [version, method, route] = r.split(' ');
    return mine.some(p => (p.version === '*' || p.version === version) && (p.method === '*' || p.method === method) && (p.resource === '*' || p.resource === route) && (api.path !== 'now/table' || p.tables.includes('*')));
  });
  return { policies: mine, status: !mine.length ? 'none' : covered.length >= routes.length ? 'full' : 'partial', uncovered: routes.filter(r => !covered.includes(r)) };
}

export async function auditPolicies(sdk, { namespace, limit = 100 } = {}) {
  const { policies, has_more } = await readPolicies(sdk, 'active=true^ORDERBYname');
  const apis = await readCatalogue(sdk, namespace);
  const global = policies.filter(p => p.global);
  const findings = [];
  for (const p of policies) if (p.accepts.includes('basic_auth')) findings.push({ check: 'policy_accepts_basic', policy: p.name, sys_id: p.sys_id, detail: `${p.global ? 'every REST API (Global)' : `${p.api || p.api_path} ${p.version} ${p.method} ${p.resource}`} accepts Basic Auth through ${p.profiles.filter(x => x.accepts === 'basic_auth').map(x => x.name).join(', ')}` });
  for (const p of policies) if (!p.accepts.length) findings.push({ check: 'policy_without_profiles', policy: p.name, sys_id: p.sys_id, detail: 'An active policy with no active auth profile' });
  const open = [];
  for (const api of apis) {
    const c = coverage(api, policies);
    if (c.status === 'full') continue;
    if (global.length && !global.some(g => g.accepts.includes('basic_auth'))) continue;
    open.push({ api: api.name, namespace: api.namespace, path: api.path, status: c.status, ...(c.status === 'partial' ? { uncovered: c.uncovered } : {}) });
  }
  return { findings, count: findings.length, global_policies: global.map(g => ({ sys_id: g.sys_id, name: g.name, accepts: g.accepts })), apis_read: apis.length,
    open_apis: open.slice(0, limit), open_count: open.length, has_more: has_more || open.length > limit,
    notes: ['An API no active policy covers accepts any authentication the instance allows, Basic Auth included, subject to the Basic Auth restriction (jsn basicauth status).', ...(has_more ? [`Only the first ${POLICY_LIMIT} policies were read.`] : [])] };
}

// ── writes ──

function text(value, flagName, max = 100) {
  const out = typeof value === 'string' ? value.trim() : '';
  if (!out || /[\^\p{Cc}]/u.test(out) || out.length > max) throw refuse(`${flagName} must be 1 to ${max} characters with no ^ or control characters.`);
  return out;
}
const list = (value, flagName) => { const items = [...new Set(String(value).split(',').map(s => s.trim()))]; if (items.some(s => !s || /[\^\p{Cc}]/u.test(s))) throw refuse(`${flagName} must be a comma-separated list with no ^ or empty items.`); return items; };

function resolveProfiles(names, profiles) {
  return names.map(n => {
    const found = profiles.filter(p => p.name === n || p.sys_id === n);
    if (found.length !== 1) throw refuse(found.length ? `More than one inbound auth profile is named ${n}; pass its sys_id.` : `No inbound auth profile ${n}. List them with jsn apipolicies profiles.`);
    if (!found[0].active) throw refuse(`Inbound auth profile ${found[0].name} is inactive.`);
    return found[0];
  });
}

async function insertQuiet(sdk, table, body) {
  await sdk._guardTableMutation(table, null, body);
  const reply = await sdk.request(`${sdk.baseURL}/api/now/table/${table}?sysparm_fields=sys_id`, { method: 'POST', body: JSON.stringify(body) });
  if (!reply?.result || !SYS_ID.test(raw(reply.result.sys_id))) throw new AppError(CodeAPI, `The ${table} insert returned no sys_id, so whether it was created is unknown.`, 'Look for it: jsn apipolicies list');
  return raw(reply.result.sys_id);
}

// The Table API drops api, version and api_resource (choice fields whose lists the form builds), so a new policy goes
// through the XML import, as jsn records create --write-mode metadata does, and is then recaptured into the verified
// update set. The import skips business rules; createPolicy has already made the checks they make.
export async function importPolicy(sdk, body) {
  const table = 'sys_api_access_policy';
  const set = sdk.mutationContext?.verified ? sdk.mutationContext.update_set : null;
  if (set) await prepareRecordCapture(sdk, { table, set });
  const sysId = newRecordSysId();
  const fields = Object.keys(body);
  const { mismatches } = await writeRecordViaImport(sdk, { table, sysId, data: body, verify: async () => {
    const [row] = await read(sdk, table, `sys_id=${sysId}`, `sys_id,${fields.join(',')}`, 1);
    return fields.filter(f => raw(row?.[f]) !== body[f]).map(field => ({ field }));
  } });
  if (mismatches.length) throw new AppError(CodeAPI, `Policy ${sysId} was imported, but ${mismatches.map(m => m.field).join(', ')} did not land.`, `Check it: jsn apipolicies show ${sysId}`);
  if (set) await captureRecordUpdate(sdk, { table, sysId, set, expectedFields: fields });
  return sysId;
}

async function readBack(sdk, sysId) {
  try { return await findPolicy(sdk, sysId); }
  catch (error) { throw new AppError(error.code || CodeAPI, `Wrote policy ${sysId}, but reading it back failed: ${error.message}`, `Check it: jsn apipolicies show ${sysId}`, error.status, error); }
}

// Tests swap the writer; the import transport has its own tests.
export const policyWriter = { write: importPolicy };

export async function createPolicy(sdk, input = {}, { yes = false, write = policyWriter.write } = {}) {
  const name = text(input.name, '--name');
  const names = input.profiles === undefined ? [] : list(input.profiles, '--profiles');
  if (!names.length) throw refuse('--profiles is required: the inbound auth profiles the API accepts (jsn apipolicies profiles lists them).');
  const isGlobal = input.global === true;
  if (isGlobal && ['api', 'version', 'method', 'resource', 'tables'].some(k => input[k] !== undefined)) throw refuse('--global applies to every API; drop --api, --version, --method, --resource and --tables.');
  if (!isGlobal && input.api === undefined) throw refuse('--api is required (the REST API name or path, for example "Table API" or now/table), or pass --global.');
  const method = input.method === undefined ? undefined : String(input.method).toUpperCase();
  const version = input.version === undefined ? undefined : text(input.version, '--version', 20);
  const tables = input.tables === undefined ? undefined : list(input.tables, '--tables');
  const { profiles } = await listProfiles(sdk);
  const chosen = resolveProfiles(names, profiles);
  if (isGlobal && chosen.some(p => TOKEN_CLASSES.has(p.class))) throw refuse('The platform refuses API key and HMAC profiles on a Global policy.');
  let body;
  if (isGlobal) body = { name, active: 'true', apply_global: 'true' };
  else {
    const wanted = text(input.api, '--api');
    const apis = (await readCatalogue(sdk)).filter(a => a.name === wanted || a.path === wanted.replace(/^\/?(api\/)?/, ''));
    if (apis.length !== 1) throw refuse(apis.length ? `More than one REST API matches ${wanted}: ${apis.map(a => `${a.namespace}/${a.name}`).join(', ')}; pass its path.` : `No REST API ${wanted} in the catalogue. Find it with jsn scrapi search.`);
    const api = apis[0];
    if (version !== undefined && !Object.hasOwn(api.versions, version)) throw refuse(`${api.name} has no version ${version}; it has ${Object.keys(api.versions).join(', ')}.`);
    const routes = version ? api.versions[version] : Object.values(api.versions).flat();
    if (method !== undefined && !routes.some(r => r.method === method)) throw refuse(`${api.name} has no ${method} resource${version ? ` in ${version}` : ''}.`);
    if (input.resource !== undefined && !routes.some(r => r.route === input.resource && (method === undefined || r.method === method))) throw refuse(`${api.name} has no resource ${input.resource}${method ? ` for ${method}` : ''}.`);
    if (tables && api.path !== 'now/table') throw refuse('--tables applies only to the Table API.');
    body = { name, active: 'true', api: api.name, api_path: api.path,
      ...(version ? { version } : { apply_all_versions: 'true' }), ...(method ? { http_method: method } : { apply_all_methods: 'true' }),
      ...(input.resource !== undefined ? { api_resource: input.resource } : { apply_all_resources: 'true' }),
      ...(api.path === 'now/table' ? (tables ? { api_tablename: tables.join(',') } : { apply_all_tables: 'true' }) : {}) };
  }
  if ((await read(sdk, 'sys_api_access_policy', `name=${name}`, 'sys_id', 1)).length) throw refuse(`A policy named ${name} already exists.`);
  const { policies } = await readPolicies(sdk, 'active=true');
  const same = policies.find(p => p.global === isGlobal && p.api_path === (body.api_path || null) && p.version === (body.version || (isGlobal ? null : '*')) && p.method === (body.http_method || (isGlobal ? null : '*')) && p.resource === (body.api_resource || (isGlobal ? null : '*'))
    // As the platform's Table API rule: both on all tables, or both on named tables that overlap.
    && (body.api_path !== 'now/table' || (tables ? !p.tables.includes('*') && tables.some(t => p.tables.includes(t)) : p.tables.includes('*'))));
  if (same) throw refuse(`Active policy ${same.name} [${same.sys_id}] already covers that; the platform allows one active policy per configuration. Change it with jsn apipolicies update.`);
  const plan = { action: 'create', name, policy: body, profiles: chosen.map(p => ({ sys_id: p.sys_id, name: p.name, accepts: p.accepts })),
    notes: [...(chosen.some(p => p.accepts === 'basic_auth') ? ['One of these profiles accepts Basic Auth, so the API still will.'] : []),
      'jsn writes the policy through the XML import, because the Table API drops its API, version and resource; the import skips business rules, so jsn makes their checks first.'] };
  if (!yes) return { ...plan, dry_run: true, writes_performed: false };
  const sysId = await write(sdk, body);
  const failed = [];
  for (const p of chosen) {
    try { await insertQuiet(sdk, 'sys_auth_profile_mapping', { api_access_policy: sysId, inbound_auth_profile: p.sys_id }); } catch (error) { failed.push(`profile ${p.name}: ${error.message}`); }
  }
  const after = await readBack(sdk, sysId);
  const target = { api: body.api || null, api_path: body.api_path || null, version: body.version || (isGlobal ? null : '*'), method: body.http_method || (isGlobal ? null : '*'), resource: body.api_resource || (isGlobal ? null : '*') };
  return verify(plan, sysId, after, { active: true, profiles: chosen.map(p => p.sys_id) }, failed, Object.keys(target).filter(k => after[k] !== target[k]));
}

function verify(plan, sysId, after, want, failed, wrong = []) {
  const mismatches = [after.active !== want.active && 'active', [...after.profiles.map(p => p.sys_id)].sort().join() !== [...want.profiles].sort().join() && 'profiles', ...wrong].filter(Boolean);
  return { ...plan, dry_run: false, writes_performed: true, sys_id: sysId, verified: !mismatches.length && !failed.length, ...(mismatches.length ? { mismatches } : {}), ...(failed.length ? { failed } : {}), after };
}

export async function updatePolicy(sdk, identifier, input = {}, { yes = false } = {}) {
  if (input.active === undefined && input.profiles === undefined) throw refuse('Name something to change: --active, --no-active or --profiles.');
  const names = input.profiles === undefined ? undefined : list(input.profiles, '--profiles');
  const current = await findPolicy(sdk, identifier);
  const { profiles } = await listProfiles(sdk);
  const chosen = names ? resolveProfiles(names, profiles) : undefined;
  if (current.global && chosen?.some(p => TOKEN_CLASSES.has(p.class))) throw refuse('The platform refuses API key and HMAC profiles on a Global policy.');
  const have = current.profiles.map(p => p.sys_id);
  const add = chosen ? chosen.filter(p => !have.includes(p.sys_id)) : [];
  const remove = chosen ? current.profiles.filter(p => !chosen.some(c => c.sys_id === p.sys_id)) : [];
  const activeChange = input.active !== undefined && input.active !== current.active;
  if (!activeChange && !add.length && !remove.length) throw refuse(`${current.name} already has those values.`);
  if (chosen && !chosen.length) throw refuse('--profiles needs at least one profile.');
  const plan = { action: 'update', target: { sys_id: current.sys_id, name: current.name }, changes: activeChange ? [{ field: 'active', from: current.active, to: input.active }] : [],
    profiles: { add: add.map(p => ({ sys_id: p.sys_id, name: p.name, accepts: p.accepts })), remove: remove.map(p => ({ sys_id: p.sys_id, name: p.name, accepts: p.accepts })) },
    notes: (chosen || current.profiles).some(p => p.accepts === 'basic_auth') ? ['A profile on this policy accepts Basic Auth, so the API still will.'] : [] };
  if (!yes) return { ...plan, dry_run: true, writes_performed: false };
  const failed = [];
  if (activeChange) {
    await sdk._guardTableMutation('sys_api_access_policy', current.sys_id, { active: String(input.active) });
    await sdk.request(`${sdk.baseURL}/api/now/table/sys_api_access_policy/${current.sys_id}?sysparm_fields=sys_id`, { method: 'PATCH', body: JSON.stringify({ active: String(input.active) }) });
  }
  for (const p of add) {
    try { await insertQuiet(sdk, 'sys_auth_profile_mapping', { api_access_policy: current.sys_id, inbound_auth_profile: p.sys_id }); } catch (error) { failed.push(`add ${p.name}: ${error.message}`); }
  }
  if (remove.length) {
    const rows = await read(sdk, 'sys_auth_profile_mapping', `api_access_policy=${current.sys_id}^inbound_auth_profileIN${remove.map(p => p.sys_id).join(',')}`, 'sys_id,api_access_policy', remove.length * 4 + 1);
    for (const row of rows) {
      if (raw(row.api_access_policy) !== current.sys_id) { failed.push(`mapping ${raw(row.sys_id)} belongs to another policy`); continue; }
      try { await sdk.delete('sys_auth_profile_mapping', raw(row.sys_id)); } catch (error) { failed.push(`remove ${raw(row.sys_id)}: ${error.message}`); }
    }
  }
  return verify(plan, current.sys_id, await readBack(sdk, current.sys_id), { active: activeChange ? input.active : current.active, profiles: chosen ? chosen.map(p => p.sys_id) : have }, failed);
}

// ── text ──

const scope = p => p.global ? 'every REST API (Global)' : `${p.api || p.api_path} ${p.version} ${p.method} ${p.resource}${p.tables.length ? ` tables ${p.tables.join(', ')}` : ''}`;
export function formatPolicies(data) {
  const lines = ['REST API access policies'];
  for (const p of data.policies) lines.push(`${p.active ? 'active  ' : 'inactive'} ${p.name} [${p.sys_id}]`, `         ${scope(p)}; accepts ${p.accepts.join(', ') || 'nothing (no active profile)'}`);
  if (!data.count) lines.push('No readable policies. An API with no policy accepts any authentication the instance allows.');
  if (data.has_more) lines.push(`Only the first ${POLICY_LIMIT} were read.`);
  return lines.join('\n');
}
export function formatPolicy(p) {
  return [`${p.name} [${p.sys_id}] ${p.active ? 'active' : 'inactive'}`, `  applies to: ${scope(p)}`, `  blocks interactive sessions: ${p.block_interactive ? 'yes' : 'no'}`, '  profiles:',
    ...(p.profiles.length ? p.profiles.map(x => `    ${x.name} [${x.sys_id}] accepts ${x.accepts}${x.active === false ? ' (inactive)' : ''}`) : ['    (none)'])].join('\n');
}
export function formatProfiles(data) {
  return ['Inbound auth profiles', ...data.profiles.map(p => `${p.active ? 'active  ' : 'inactive'} ${p.name} [${p.sys_id}] accepts ${p.accepts}${p.oauth_entity ? ` (registry ${p.oauth_entity.name})` : ''}`),
    ...(data.has_more ? [`Only the first ${PROFILE_LIMIT} were read.`] : [])].join('\n');
}
export function formatAudit(data) {
  const lines = [`Read ${data.apis_read} REST APIs and the active access policies.`];
  if (data.global_policies.length) lines.push(`Global policies: ${data.global_policies.map(g => `${g.name} (accepts ${g.accepts.join(', ')})`).join('; ')}`);
  for (const f of data.findings) lines.push(`${f.check}: ${f.policy} [${f.sys_id}] ${f.detail}`);
  lines.push(`${data.open_count} API(s) accept Basic Auth on routes no active policy covers${data.open_count ? ':' : '.'}`);
  for (const a of data.open_apis) lines.push(`  ${a.status === 'partial' ? 'partly covered:' : 'no policy:'} ${a.path} (${a.api})${a.uncovered ? `: ${a.uncovered.slice(0, 4).join(', ')}${a.uncovered.length > 4 ? ', ...' : ''}` : ''}`);
  if (data.has_more) lines.push('More exist; raise --limit or narrow with --namespace.');
  for (const n of data.notes) lines.push(`Note: ${n}`);
  return lines.join('\n');
}
export function formatWrite(data) {
  const lines = [];
  if (data.dry_run) {
    lines.push(`Preview: would ${data.action} API access policy ${data.target ? `${data.target.name} [${data.target.sys_id}]` : data.name}. ${NOTHING}`);
    if (data.policy) lines.push(`  applies to: ${data.policy.apply_global ? 'every REST API (Global)' : `${data.policy.api} ${data.policy.version || 'all versions'} ${data.policy.http_method || 'all methods'} ${data.policy.api_resource || 'all resources'}${data.policy.api_tablename ? ` tables ${data.policy.api_tablename}` : ''}`}`);
    if (Array.isArray(data.profiles)) lines.push(`  profiles: ${data.profiles.map(p => `${p.name} (${p.accepts})`).join(', ')}`);
    for (const c of data.changes || []) lines.push(`  ${c.field}: ${c.from} -> ${c.to}`);
    if (data.profiles?.add?.length) lines.push(`  add profiles: ${data.profiles.add.map(p => p.name).join(', ')}`);
    if (data.profiles?.remove?.length) lines.push(`  remove profiles: ${data.profiles.remove.map(p => p.name).join(', ')}`);
  } else {
    lines.push(data.verified ? `${data.action === 'create' ? 'Created' : 'Updated'} ${data.after.name} [${data.sys_id}]; it accepts ${data.after.accepts.join(', ')}.` : `Wrote policy ${data.sys_id}, but it did not read back as sent.`);
    for (const f of data.failed || []) lines.push(`Failed: ${f}`);
    for (const m of data.mismatches || []) lines.push(`Did not read back: ${m}`);
  }
  for (const note of data.notes || []) lines.push(`Note: ${note}`);
  if (data.dry_run && data.rerun) lines.push(`Rerun with --yes to write it: ${data.rerun}`);
  return lines.join('\n');
}
