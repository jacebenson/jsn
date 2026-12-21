// MCP writes: create and update auth scopes (mcp_auth_scopes) and known-client patterns (mcp_known_client_pattern), each
// previewed until --yes and read back after. An auth scope's mcp_server must be the resource of an MCP server connection
// (auth_server_connection): the platform's validateMCPServerForMcpAuthScopes business rule refuses any other, so the
// command checks first and writes nothing. Known-client patterns take security_admin to read or write, which admin does not
// override; a write refuses while any pattern is hidden, since a duplicate could not be ruled out.
import { AppError, CodeAmbiguous, CodeAPI, errNotFoundHint, errUsage, errUsageHint } from './errors.js';
import { assertSafeExactMatch } from './helpers.js';
import { isSysId } from './resolve-record.js';
import { isOn, raw, read } from './aiagents.js';
import { ELEVATE } from './mcp-servers.js';

const CAP = 1000;
const NOTHING = 'Nothing was written.';
const SCOPE_HINT = 'Writing MCP auth scopes takes admin or ai_security_admin, and the validateMCPServerForMcpAuthScopes business rule refuses a scope whose server is not the resource of an MCP server connection.';

const text = (value, flag, max, { required = false } = {}) => {
  if (value === undefined) { if (required) throw errUsage(`${flag} is required. ${NOTHING}`); return undefined; }
  const s = String(value).trim();
  if (!s) throw errUsage(`${flag} cannot be empty. ${NOTHING}`);
  if (s.length > max) throw errUsage(`${flag} is ${s.length} characters; the column holds ${max}. ${NOTHING}`);
  return s;
};
const SCOPE_FIELDS = 'sys_id,name,mcp_server,tool_group,description,sys_scope';
const CLIENT_FIELDS = 'sys_id,client_name,pattern_type,pattern_value,active,notes';

async function findScope(sdk, identifier) {
  const value = text(identifier, 'The auth scope', 100, { required: true });
  try { assertSafeExactMatch(value); } catch (error) { throw errUsageHint(error.message, 'Name the scope by its sys_id instead.'); }
  const rows = await read(sdk, 'mcp_auth_scopes', `${isSysId(value) ? 'sys_id' : 'name'}=${value}`, SCOPE_FIELDS, 21);
  if (rows.length > 1) throw new AppError(CodeAmbiguous, `${rows.length} MCP auth scopes are named ${value}. Name one by sys_id. ${NOTHING}`, rows.map(row => `${raw(row.sys_id)}  ${raw(row.name)}`).join('\n'));
  if (!rows.length) throw errNotFoundHint('MCP auth scope', value, 'jsn mcpservers list shows them.');
  if (isSysId(value) && raw(rows[0].sys_id) !== value) throw new AppError(CodeAPI, `mcp_auth_scopes returned ${raw(rows[0].sys_id)} when asked for ${value}. ${NOTHING}`);
  return rows[0];
}
// The platform refuses a scope whose server is no MCP server connection's resource, so the check comes before any write.
async function requireConnection(sdk, server) {
  try { assertSafeExactMatch(server); } catch (error) { throw errUsage(`--server: ${error.message} ${NOTHING}`); }
  const rows = await read(sdk, 'auth_server_connection', `resource=${server}`, 'sys_id,resource', 1);
  if (!rows.length || raw(rows[0].resource) !== server) throw errUsageHint(`No MCP server connection (auth_server_connection) has the resource ${server}, and the platform refuses an auth scope for any other server. ${NOTHING}`, 'jsn mcpservers list shows the connections and their resources.');
}
const scopeView = row => ({ sys_id: raw(row.sys_id), name: raw(row.name), server: raw(row.mcp_server), tool_group: raw(row.tool_group), description: raw(row.description) });
const clientView = row => ({ sys_id: raw(row.sys_id), client: raw(row.client_name), type: raw(row.pattern_type), pattern: raw(row.pattern_value), active: isOn(row.active), notes: raw(row.notes) });

// Insert or update, then read the row back and compare each column sent.
async function writeAndVerify(sdk, table, id, write, fields, view) {
  let result;
  try { result = id ? await sdk.update(table, id, write, { method: 'PATCH' }) : await sdk.create(table, write); }
  catch (error) {
    if (error?.status !== 403 && error?.status !== 400) throw error;
    throw new AppError(error.code || CodeAPI, `The instance refused the ${id ? 'update' : 'insert'} on ${table}: ${error.message}`, table === 'mcp_known_client_pattern' ? ELEVATE : SCOPE_HINT, error.status, error);
  }
  const sysId = id || raw(result?.sys_id);
  if (!isSysId(sysId)) throw new AppError(CodeAPI, `The insert on ${table} returned no sys_id, so whether it was written is unknown.`);
  const [row] = await read(sdk, table, `sys_id=${sysId}`, fields, 1);
  if (!row || raw(row.sys_id) !== sysId) return { record: { sys_id: sysId }, verified: false, mismatches: ['the record could not be read back'] };
  const mismatches = Object.entries(write).filter(([key, value]) => raw(row[key]) !== String(value)).map(([key]) => key);
  return { record: view(row), verified: !mismatches.length, ...(mismatches.length ? { mismatches } : {}) };
}

export async function addScope(sdk, { name, server, toolGroup, description, yes = false } = {}) {
  const write = { name: text(name, '--name', 100, { required: true }), mcp_server: text(server, '--server', 40, { required: true }), tool_group: text(toolGroup, '--tool-group', 40, { required: true }) };
  const desc = text(description, '--description', 1000);
  if (desc !== undefined) write.description = desc;
  for (const value of [write.name, write.mcp_server]) { try { assertSafeExactMatch(value); } catch (error) { throw errUsage(`${error.message} ${NOTHING}`); } }
  const same = await read(sdk, 'mcp_auth_scopes', `name=${write.name}`, 'sys_id', 1);
  if (same.length) throw errUsageHint(`An MCP auth scope named ${write.name} already exists (${raw(same[0].sys_id)}). ${NOTHING}`, `Change it with: jsn mcpservers update-scope ${raw(same[0].sys_id)} ...`);
  await requireConnection(sdk, write.mcp_server);
  if (!yes) return { dry_run: true, writes_performed: false, write };
  return { dry_run: false, writes_performed: true, write, ...await writeAndVerify(sdk, 'mcp_auth_scopes', null, write, SCOPE_FIELDS, scopeView) };
}

export async function updateScope(sdk, identifier, { name, server, toolGroup, description, yes = false } = {}) {
  const change = Object.fromEntries(Object.entries({ name: text(name, '--name', 100), mcp_server: text(server, '--server', 40), tool_group: text(toolGroup, '--tool-group', 40), description: text(description, '--description', 1000) }).filter(([, v]) => v !== undefined));
  if (!Object.keys(change).length) throw errUsage(`Give at least one of --name, --server, --tool-group or --description. ${NOTHING}`);
  const row = await findScope(sdk, identifier);
  const before = scopeView(row);
  const write = Object.fromEntries(Object.entries(change).filter(([key, value]) => raw(row[key]) !== value));
  if (!Object.keys(write).length) throw errUsage(`${before.name} already has those values. ${NOTHING}`);
  if (write.name) {
    try { assertSafeExactMatch(write.name); } catch (error) { throw errUsage(`--name: ${error.message} ${NOTHING}`); }
    const same = await read(sdk, 'mcp_auth_scopes', `name=${write.name}`, 'sys_id', 1);
    if (same.length) throw errUsage(`An MCP auth scope named ${write.name} already exists (${raw(same[0].sys_id)}). ${NOTHING}`);
  }
  if (write.mcp_server) await requireConnection(sdk, write.mcp_server);
  if (!yes) return { dry_run: true, writes_performed: false, before, write };
  return { dry_run: false, writes_performed: true, before, write, ...await writeAndVerify(sdk, 'mcp_auth_scopes', before.sys_id, write, SCOPE_FIELDS, scopeView) };
}

async function patternTypes(sdk) {
  const rows = await read(sdk, 'sys_choice', 'name=mcp_known_client_pattern^element=pattern_type^inactive=false', 'value,label', 51);
  return rows.map(row => raw(row.value));
}
// Patterns hidden from this session make a duplicate check blind, so a write waits for elevation.
async function visiblePatterns(sdk) {
  const meta = {};
  const rows = await read(sdk, 'mcp_known_client_pattern', 'ORDERBYsys_id', CLIENT_FIELDS, CAP + 1, { meta });
  if (rows.length > CAP) throw new AppError(CodeAPI, `More than ${CAP} known-client patterns exist, so duplicates cannot be checked. ${NOTHING}`);
  if (Number.isSafeInteger(meta.total) && meta.total > rows.length) throw errUsageHint(`${meta.total - rows.length} known-client pattern(s) are hidden from this session, so a duplicate cannot be ruled out. ${NOTHING}`, ELEVATE);
  return rows;
}
async function checkType(sdk, type) {
  const types = await patternTypes(sdk);
  if (!types.includes(type)) throw errUsage(`--type must be one of ${types.join(', ') || '(no choices found)'}. ${NOTHING}`);
}

export async function addClient(sdk, { client, type, pattern, notes, active = true, yes = false } = {}) {
  const write = { client_name: text(client, '--client', 255, { required: true }), pattern_type: text(type, '--type', 40, { required: true }), pattern_value: text(pattern, '--pattern', 500, { required: true }), active: active ? 'true' : 'false' };
  const note = text(notes, '--notes', 1000);
  if (note !== undefined) write.notes = note;
  await checkType(sdk, write.pattern_type);
  const same = (await visiblePatterns(sdk)).find(row => raw(row.pattern_type) === write.pattern_type && raw(row.pattern_value) === write.pattern_value);
  if (same) throw errUsageHint(`${raw(same.client_name)} already has the ${write.pattern_type} pattern ${write.pattern_value} (${raw(same.sys_id)}). ${NOTHING}`, `Change it with: jsn mcpservers update-client ${raw(same.sys_id)} ...`);
  if (!yes) return { dry_run: true, writes_performed: false, write };
  return { dry_run: false, writes_performed: true, write, ...await writeAndVerify(sdk, 'mcp_known_client_pattern', null, write, CLIENT_FIELDS, clientView) };
}

export async function updateClient(sdk, identifier, { client, type, pattern, notes, active, yes = false } = {}) {
  const id = String(identifier ?? '').trim();
  if (!isSysId(id)) throw errUsage(`Name the known-client pattern by its sys_id (jsn mcpservers list shows them). ${NOTHING}`);
  const change = Object.fromEntries(Object.entries({ client_name: text(client, '--client', 255), pattern_type: text(type, '--type', 40), pattern_value: text(pattern, '--pattern', 500), notes: text(notes, '--notes', 1000),
    active: active === undefined ? undefined : active ? 'true' : 'false' }).filter(([, v]) => v !== undefined));
  if (!Object.keys(change).length) throw errUsage(`Give at least one of --client, --type, --pattern, --notes or --active. ${NOTHING}`);
  if (change.pattern_type) await checkType(sdk, change.pattern_type);
  const rows = await visiblePatterns(sdk);
  const row = rows.find(r => raw(r.sys_id) === id);
  if (!row) throw errNotFoundHint('Known-client pattern', id, 'jsn mcpservers list shows them.');
  const before = clientView(row);
  const write = Object.fromEntries(Object.entries(change).filter(([key, value]) => raw(row[key]) !== value));
  if (!Object.keys(write).length) throw errUsage(`That pattern already has those values. ${NOTHING}`);
  const after = { pattern_type: write.pattern_type ?? raw(row.pattern_type), pattern_value: write.pattern_value ?? raw(row.pattern_value) };
  const same = rows.find(r => raw(r.sys_id) !== id && raw(r.pattern_type) === after.pattern_type && raw(r.pattern_value) === after.pattern_value);
  if (same) throw errUsage(`${raw(same.client_name)} already has the ${after.pattern_type} pattern ${after.pattern_value} (${raw(same.sys_id)}). ${NOTHING}`);
  if (!yes) return { dry_run: true, writes_performed: false, before, write };
  return { dry_run: false, writes_performed: true, before, write, ...await writeAndVerify(sdk, 'mcp_known_client_pattern', id, write, CLIENT_FIELDS, clientView) };
}

export function formatWrite(data, what) {
  const fields = Object.entries(data.write).map(([key, value]) => `${key}=${value}`).join(', ');
  const lines = data.dry_run ? [`Preview: would ${data.before ? `update ${what} ${data.before.name || data.before.client || data.before.sys_id}` : `create ${what}`} with ${fields}. Nothing was changed.`]
    : data.verified ? [`${data.before ? 'Updated' : 'Created'} ${what} [${data.record.sys_id}]: ${fields}.`] : [`Wrote ${what} [${data.record.sys_id}], but ${data.mismatches.join(', ')} did not read back as sent.`];
  if (data.rerun) lines.push(`Rerun with --yes to write it: ${data.rerun}`);
  return lines.join('\n');
}
