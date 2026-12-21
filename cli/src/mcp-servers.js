// Model Context Protocol on the instance, read-only: the servers it serves (MCP Server Console) with the tools each
// exposes, the MCP server connections and the auth scopes that reach them, the MCP clients it knows, and the external
// servers its AI agents call (MCP Client) with the agent tools that use each.
//
// mcp_auth_scopes (an Authentication Scope with mcp_server and tool_group), auth_server_connection (resource,
// authorization_type, connection_alias) and mcp_known_client_pattern (client_name, pattern_type, pattern_value, active,
// notes) are platform tables. The platform's validateMCPServerForMcpAuthScopes rule refuses a scope whose mcp_server is
// not an auth_server_connection resource, so scopes are matched to connections on that value. The docs name the Server Console tables
// (sn_mcp_server_registry, sn_mcp_tool_definition) and the client's (sn_mcp_server) but not their columns, so the columns
// and the link from a server to its tools are found in the dictionary. A table that does not exist is reported as its
// application not installed. Known-client patterns take security_admin to read or write, and admin does not override that.
import { isSysId } from './resolve-record.js';
import { absent, children, column, dictionary, exists, isOn, raw, read } from './aiagents.js';

const CAP = 1000;
const SERVER = 'sn_mcp_server_registry', TOOL = 'sn_mcp_tool_definition', CLIENT = 'sn_mcp_server';
export const ELEVATE = 'Known-client patterns need the security_admin role, which admin does not override: add --elevate security_admin.';

// A side read that is missing, denied or gone comes back null, never as an empty list.
async function optional(sdk, ...args) {
  try { return await read(sdk, ...args); } catch (error) { if (absent(error) || [403, 404].includes(error?.status)) return null; throw error; }
}
const cutWarning = (rows, table, warnings) => { if (rows && rows.length > CAP) warnings.push(`Only the first ${CAP} ${table} rows were read.`); return rows?.slice(0, CAP) ?? null; };
const pick = (cols, spec) => column(cols, spec);
const shownOf = value => String(value && typeof value === 'object' ? value.display_value || value.value || '' : value ?? '');

async function serverConsole(sdk, dict, warnings) {
  const s = dict.get(SERVER), t = dict.get(TOOL) ?? [];
  if (!s) {
    if (!await exists(sdk, SERVER)) return { installed: false, servers: [] };
    warnings.push(`sys_dictionary returned no columns for ${SERVER}, which exists, so its servers cannot be shown (reading the dictionary takes admin or personalize_dictionary).`);
    return { installed: true, servers: [], unattached_tools: [] };
  }
  const f = { name: pick(s, { names: ['name'] }), label: pick(s, { names: ['label'], label: /^label$/i }), active: pick(s, { names: ['active', 'state', 'status'], label: /^(active|state|status)$/i }),
    description: pick(s, { names: ['short_description', 'description'] }), url: pick(s, { names: ['url', 'server_url', 'endpoint'], label: /url/i }) };
  const tf = { name: pick(t, { names: ['name'] }), label: pick(t, { names: ['label', 'tool_label'], label: /^label$/i }), active: pick(t, { names: ['active'] }), description: pick(t, { names: ['description', 'short_description'] }) };
  const servers = cutWarning(await read(sdk, SERVER, 'ORDERBYsys_id', ['sys_id', 'sys_scope', ...Object.values(f)].filter(Boolean).join(','), CAP + 1, { display: true }), SERVER, warnings);
  const tools = cutWarning(await optional(sdk, TOOL, 'ORDERBYsys_id', ['sys_id', 'sys_class_name', ...Object.values(tf)].filter(Boolean).join(','), CAP + 1, { display: true }), TOOL, warnings) ?? [];
  // How a tool attaches to a server: a table with references to both, a reference on the tool, or a list on the server.
  const toolRef = /(^|_)tool_definition$/;
  const both = [...dict].filter(([table, cols]) => table !== SERVER && table !== TOOL && pick(cols, { reference: SERVER }) && pick(cols, { reference: toolRef }));
  const m2m = both.find(([table]) => /m2m/.test(table)) ?? both.find(([table]) => !/log|exec|session|invocation/.test(table));
  const direct = pick(t, { reference: SERVER });
  const list = s.find(c => c.type === 'glide_list' && toolRef.test(c.reference))?.name;
  let pairs = null, link = null;
  if (m2m) {
    const [table, cols] = m2m, sf = pick(cols, { reference: SERVER }), tfield = pick(cols, { reference: toolRef });
    link = `${table}.${sf} and ${table}.${tfield}`;
    pairs = (cutWarning(await read(sdk, table, 'ORDERBYsys_id', `sys_id,${sf},${tfield}`, CAP + 1), table, warnings) ?? []).map(row => [raw(row[sf]), raw(row[tfield])]);
  } else if (direct) {
    link = `${TOOL}.${direct}`;
    pairs = (await read(sdk, TOOL, `${direct}ISNOTEMPTY`, `sys_id,${direct}`, CAP + 1)).slice(0, CAP).map(row => [raw(row[direct]), raw(row.sys_id)]);
  } else if (list) {
    link = `${SERVER}.${list}`;
    pairs = (await read(sdk, SERVER, `${list}ISNOTEMPTY`, `sys_id,${list}`, CAP + 1)).slice(0, CAP).flatMap(row => raw(row[list]).split(',').filter(Boolean).map(tool => [raw(row.sys_id), tool]));
  } else warnings.push('The dictionary shows no link from an MCP server to its tools, so tools are listed apart from servers.');
  const v = (row, key, use = raw) => key ? use(row[key]) : '';
  const toolView = row => ({ sys_id: raw(row.sys_id), name: v(row, tf.name), label: v(row, tf.label), kind: shownOf(row.sys_class_name), active: tf.active ? isOn(row[tf.active]) : null, description: v(row, tf.description) });
  const toolById = new Map(tools.map(row => [raw(row.sys_id), toolView(row)]));
  const view = servers.map(row => {
    const id = raw(row.sys_id);
    const exposed = pairs ? pairs.filter(([server]) => server === id).map(([, tool]) => toolById.get(tool) ?? { sys_id: tool, missing: true }) : null;
    return { sys_id: id, name: v(row, f.name), label: v(row, f.label), active: f.active ? shownOf(row[f.active]) : null, description: v(row, f.description), url: v(row, f.url), scope: shownOf(row.sys_scope), tools: exposed };
  });
  const linked = new Set((pairs ?? []).map(([, tool]) => tool));
  for (const server of view) if (server.tools) server.tools = server.tools.filter((tool, n, list) => list.findIndex(other => other.sys_id === tool.sys_id) === n);
  return { installed: true, link, servers: view, unattached_tools: pairs ? [...toolById.values()].filter(tool => !linked.has(tool.sys_id)) : [...toolById.values()] };
}

async function knownClients(sdk, warnings) {
  const meta = {};
  const rows = await optional(sdk, 'mcp_known_client_pattern', 'ORDERBYclient_name', 'sys_id,client_name,pattern_type,pattern_value,active,notes', CAP + 1, { meta });
  if (rows === null) { warnings.push(`mcp_known_client_pattern does not exist or cannot be read. ${ELEVATE}`); return { readable: false, patterns: [], hidden: null }; }
  const patterns = cutWarning(rows, 'mcp_known_client_pattern', warnings).map(row => ({ sys_id: raw(row.sys_id), client: raw(row.client_name), type: raw(row.pattern_type), pattern: raw(row.pattern_value), active: isOn(row.active), notes: raw(row.notes) }));
  const hidden = Number.isSafeInteger(meta.total) && meta.total > rows.length && rows.length <= CAP ? meta.total - rows.length : 0;
  if (hidden) warnings.push(`${hidden} known-client pattern(s) exist that this session cannot read. ${ELEVATE}`);
  return { readable: true, patterns, hidden };
}

export async function mcpOverview(sdk) {
  const warnings = [];
  const dict = await dictionary(sdk, 'nameSTARTSWITHsn_mcp');
  const served = await serverConsole(sdk, dict, warnings);
  const scopeRows = await optional(sdk, 'mcp_auth_scopes', 'ORDERBYname', 'sys_id,name,mcp_server,tool_group', CAP + 1);
  const auth_scopes = scopeRows === null ? null : cutWarning(scopeRows, 'mcp_auth_scopes', warnings).map(row => ({ sys_id: raw(row.sys_id), name: raw(row.name), server: raw(row.mcp_server), tool_group: raw(row.tool_group) }));
  if (auth_scopes === null) warnings.push('mcp_auth_scopes does not exist or cannot be read, so auth scopes are not shown.');
  const connectionRows = await optional(sdk, 'auth_server_connection', 'ORDERBYresource', 'sys_id,resource,authorization_type,connection_alias,is_rbac_enabled', CAP + 1, { display: true });
  const connections = connectionRows === null ? null : cutWarning(connectionRows, 'auth_server_connection', warnings).map(row => ({ sys_id: raw(row.sys_id), resource: raw(row.resource),
    authorization_type: raw(row.authorization_type), connection_alias: shownOf(row.connection_alias) || null, access_control: isOn(row.is_rbac_enabled), auth_scopes: [] }));
  for (const scope of auth_scopes ?? []) {
    const connection = connections?.find(c => c.resource === scope.server);
    if (connection) connection.auth_scopes.push(scope.name);
    else if (connections) warnings.push(`Auth scope ${scope.name} names MCP server ${scope.server}, which no auth_server_connection has as its resource.`);
  }
  const known_clients = await knownClients(sdk, warnings);

  // The servers AI agents call, and the agent tools of type mcp that reach them.
  const c = dict.get(CLIENT);
  const client = { installed: !!c || await exists(sdk, CLIENT), enabled: null, servers: [], agent_tools: [] };
  if (client.installed && !c) warnings.push(`sys_dictionary returned no columns for ${CLIENT}, which exists, so the servers agents call cannot be shown.`);
  const property = await optional(sdk, 'sys_properties', 'name=sn_aia.enable_mcp_tool', 'name,value', 1);
  if (property) client.enabled = property.length ? isOn(property[0].value) : false;
  if (c) {
    const f = { name: pick(c, { names: ['name'] }), url: pick(c, { names: ['url', 'server_url', 'mcp_server_url'], label: /url/i }), active: pick(c, { names: ['active'] }), auth: pick(c, { names: ['authentication_type', 'auth_type'], label: /authentication/i }) };
    const rows = cutWarning(await read(sdk, CLIENT, 'ORDERBYsys_id', ['sys_id', ...Object.values(f)].filter(Boolean).join(','), CAP + 1), CLIENT, warnings);
    client.servers = rows.map(row => ({ sys_id: raw(row.sys_id), name: f.name ? raw(row[f.name]) : '', url: f.url ? raw(row[f.url]) : '', active: f.active ? isOn(row[f.active]) : null, authentication: f.auth ? raw(row[f.auth]) : '', tools: [] }));
  }
  const aia = await dictionary(sdk, `nameINsn_aia_tool,sn_aia_agent_tool_m2m^reference=${CLIENT}`);
  const toolServer = pick(aia.get('sn_aia_tool'), { reference: CLIENT }), linkServer = pick(aia.get('sn_aia_agent_tool_m2m'), { reference: CLIENT });
  const mcpTools = await optional(sdk, 'sn_aia_tool', 'type=mcp^ORDERBYname', ['sys_id', 'name', 'active', toolServer].filter(Boolean).join(','), CAP + 1);
  if (mcpTools) {
    const tools = cutWarning(mcpTools, 'sn_aia_tool', warnings);
    const links = await children(sdk, 'sn_aia_agent_tool_m2m', 'tool', tools.map(t => raw(t.sys_id)), ['agent', 'active', linkServer].filter(Boolean).join(','), warnings);
    const agents = await children(sdk, 'sn_aia_agent', 'sys_id', [...new Set(links.map(l => raw(l.agent)).filter(isSysId))], 'sys_id,name,active', warnings);
    client.agent_tools = tools.map(tool => {
      const mine = links.filter(l => raw(l.tool) === raw(tool.sys_id));
      const server = (toolServer && raw(tool[toolServer])) || (linkServer && mine.map(l => raw(l[linkServer])).find(Boolean)) || null;
      return { sys_id: raw(tool.sys_id), name: raw(tool.name), active: isOn(tool.active), server, agents: mine.map(l => { const a = agents.find(x => raw(x.sys_id) === raw(l.agent)); return a ? { sys_id: raw(a.sys_id), name: raw(a.name), active: isOn(a.active) && isOn(l.active) } : { sys_id: raw(l.agent), missing: true }; }) };
    });
    for (const tool of client.agent_tools.filter(t => t.server)) {
      const server = client.servers.find(s => s.sys_id === tool.server);
      if (server) server.tools.push(tool.name);
      else warnings.push(`Agent MCP tool ${tool.name} points at MCP server ${tool.server}, which was not found or cannot be read.`);
    }
    if (client.agent_tools.length && !toolServer && !linkServer) warnings.push('The dictionary shows no reference from an agent tool to sn_mcp_server, so agent MCP tools are not matched to servers.');
    if (client.agent_tools.some(t => t.active) && client.enabled === false) warnings.push('sn_aia.enable_mcp_tool is not true, so agents cannot use their MCP tools.');
  }
  const counts = { served: served.servers.length, exposed_tools: served.servers.reduce((n, s) => n + (s.tools?.length ?? 0), 0), connections: connections?.length ?? 0, auth_scopes: auth_scopes?.length ?? 0,
    known_clients: known_clients.patterns.length, hidden_known_clients: known_clients.hidden ?? 0, called: client.servers.length, agent_mcp_tools: client.agent_tools.length };
  return { counts, server_console: served, connections, auth_scopes, known_clients, client, warnings };
}

export function formatOverview(data) {
  const s = data.server_console, lines = [];
  lines.push(s.installed ? `Served by this instance (MCP Server Console, ${s.servers.length} server(s))` : 'MCP Server Console is not installed: this instance serves no MCP servers of its own.');
  for (const server of s.servers) {
    lines.push(`  ${server.label || server.name} (${server.name}) [${server.sys_id}]${server.active !== null ? `: ${server.active}` : ''}${server.url ? `, ${server.url}` : ''}`);
    if (server.tools) lines.push(`    Tools: ${server.tools.map(t => t.missing ? `${t.sys_id} (missing)` : `${t.name || t.label}${t.active === false ? ' (inactive)' : ''}`).join(', ') || 'none'}`);
  }
  if (s.unattached_tools?.length) lines.push(`  Tools on no server: ${s.unattached_tools.map(t => t.name || t.label || t.sys_id).join(', ')}`);
  lines.push(`MCP server connections (${data.connections?.length ?? 'unreadable'})`);
  for (const c of data.connections ?? []) lines.push(`  ${c.resource} [${c.sys_id}]: ${c.authorization_type || '-'}${c.connection_alias ? `, ${c.connection_alias}` : ''}${c.access_control ? ', access control on' : ''}; auth scopes: ${c.auth_scopes.join(', ') || 'none'}`);
  lines.push(`Auth scopes (${data.auth_scopes?.length ?? 'unreadable'})`);
  for (const scope of data.auth_scopes ?? []) lines.push(`  ${scope.name} [${scope.sys_id}]: server ${scope.server || '-'}, tool group ${scope.tool_group || '-'}`);
  const k = data.known_clients;
  lines.push(`Known MCP clients (${k.readable ? k.patterns.length : 'unreadable'}${k.hidden ? `, ${k.hidden} hidden` : ''})`);
  for (const p of k.patterns) lines.push(`  ${p.client} [${p.sys_id}]: ${p.type} ${p.pattern}${p.active ? '' : ' (inactive)'}`);
  const c = data.client;
  lines.push(c.installed ? `Called by AI agents (MCP Client, ${c.servers.length} server(s); sn_aia.enable_mcp_tool ${c.enabled ?? 'unreadable'})` : `MCP Client is not installed: AI agents call no MCP servers (sn_aia.enable_mcp_tool ${c.enabled ?? 'unreadable'}).`);
  for (const server of c.servers) lines.push(`  ${server.name} [${server.sys_id}]${server.active === false ? ' (inactive)' : ''}: ${server.url || '-'}${server.authentication ? `, ${server.authentication}` : ''}; agent tools: ${server.tools.join(', ') || 'none'}`);
  for (const tool of c.agent_tools.filter(t => !t.server)) lines.push(`  Agent MCP tool ${tool.name}${tool.active ? '' : ' (inactive)'} on no known server, used by ${tool.agents.map(a => a.name || a.sys_id).join(', ') || 'no agent'}`);
  lines.push(...data.warnings.map(text => `! ${text}`));
  return lines.join('\n');
}
