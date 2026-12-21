import { deferredFamilyDefinition } from '../command-families.js';
import { formatOverview, mcpOverview } from '../mcp-servers.js';

export function mcpserversCmd(wrap) {
  return {
    ...deferredFamilyDefinition('mcpservers'),
    builder: y => y.strict().command({ command: 'list', describe: 'MCP servers this instance serves with their tools, MCP server connections and auth scopes, known MCP clients, and the servers its AI agents call (read-only)',
      discoveryTasks: [{ phrases: ['mcp server', 'mcp servers', 'mcp server console', 'mcp tools', 'mcp client', 'model context protocol', 'mcp auth scope', 'known mcp clients'], args: [], description: 'Show MCP servers, their tools, auth scopes and known clients' }],
      builder: sub => sub.epilogue([
        'Server Console: sn_mcp_server_registry and sn_mcp_tool_definition, joined by whatever links them in the dictionary. Connections: auth_server_connection, with the auth scopes (mcp_auth_scopes) whose mcp_server is a connection\'s resource.',
        'Known clients: mcp_known_client_pattern, which needs security_admin to read (add --elevate security_admin on a writable profile). MCP Client: sn_mcp_server and the AI agent tools of type mcp, with sn_aia.enable_mcp_tool.',
        'An application that is not installed is reported as such, not as an error.',
      ].join('\n')),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await mcpOverview(app.sdk);
        const c = data.counts;
        Object.defineProperty(data, '_formatted', { value: formatOverview(data), enumerable: false });
        app.ok(data, { summary: `${c.served} served MCP server(s) exposing ${c.exposed_tools} tool(s), ${c.connections} connection(s), ${c.auth_scopes} auth scope(s), ${c.known_clients} known client pattern(s)${c.hidden_known_clients ? ` (${c.hidden_known_clients} hidden)` : ''}, ${c.called} server(s) called by agents` });
      }),
    }),
  };
}
