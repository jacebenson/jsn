import process from 'node:process';
import { deferredFamilyDefinition } from '../command-families.js';
import { rerunWithYes } from '../aiagents-write.js';
import { formatOverview, mcpOverview } from '../mcp-servers.js';
import { addClient, addScope, formatWrite, updateClient, updateScope } from '../mcp-servers-write.js';

const yes = sub => sub.option('yes', { type: 'boolean', default: false, describe: 'Write it; without --yes, preview only' });
const scopeOptions = (sub, required) => yes(sub
  .option('name', { type: 'string', demandOption: required, describe: 'Auth scope name' })
  .option('server', { type: 'string', demandOption: required, describe: 'MCP server the scope reaches (mcp_server, 40 characters)' })
  .option('tool-group', { type: 'string', demandOption: required, describe: 'Tool group the scope reaches (tool_group, 40 characters)' })
  .option('description', { type: 'string', describe: 'Description' }));
const clientOptions = (sub, required) => yes(sub
  .option('client', { type: 'string', demandOption: required, describe: 'Client name, such as Claude' })
  .option('type', { type: 'string', demandOption: required, describe: 'Pattern type: redirect_url or cimd_client_id (checked against the choices)' })
  .option('pattern', { type: 'string', demandOption: required, describe: 'Pattern value (500 characters)' })
  .option('notes', { type: 'string', describe: 'Notes' })
  .option('active', { type: 'boolean', describe: required ? 'Active (default true; --no-active adds it inactive)' : 'Switch it on (--active) or off (--no-active)' }));

export function mcpserversCmd(wrap) {
  const write = (verb, what, run, rerunArgs) => wrap(async (argv, app) => {
    app.requireInstance();
    const data = await run(app.sdk, argv);
    if (data.dry_run) data.rerun = rerunWithYes(argv, ['mcpservers', ...rerunArgs(argv)]);
    Object.defineProperty(data, '_formatted', { value: formatWrite(data, what), enumerable: false });
    if (data.dry_run) return app.ok(data, { summary: `Preview: would ${verb} ${what}; nothing written`, breadcrumbs: [{ action: verb, cmd: data.rerun, description: `${verb} ${what}` }] });
    app.ok(data, { summary: data.verified ? `${verb === 'create' ? 'Created' : 'Updated'} ${what} ${data.record.sys_id}` : `Wrote ${what}, but it did not read back as sent` });
    if (!data.verified) process.exitCode = 1;
  });
  const flags = (argv, map) => Object.entries(map).flatMap(([flag, key]) => argv[key] === undefined ? [] : typeof argv[key] === 'boolean' ? [argv[key] ? `--${flag}` : `--no-${flag}`] : [`--${flag}`, argv[key]]);
  const SCOPE = { name: 'name', server: 'server', 'tool-group': 'toolGroup', description: 'description' };
  const CLIENT = { client: 'client', type: 'type', pattern: 'pattern', notes: 'notes', active: 'active' };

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
    }).command({ command: 'add-scope', describe: 'Create an MCP auth scope (mcp_auth_scopes) for a server and tool group (preview unless --yes)',
      builder: sub => scopeOptions(sub, true).epilogue('One Table API insert into mcp_auth_scopes, an application file the update set captures, so the scope and update set guard applies. Refuses, writing nothing, when the name is taken, a value is empty or too long, or no MCP server connection has the server as its resource (the platform refuses those too). Reads the row back and exits 1 when it does not match.\nExample: jsn mcpservers add-scope --name itsm_mcp --server itsm_server --tool-group incident --expect-scope global --expect-update-set "MCP scopes" --yes'),
      handler: write('create', 'MCP auth scope', (sdk, argv) => addScope(sdk, { name: argv.name, server: argv.server, toolGroup: argv.toolGroup, description: argv.description, yes: argv.yes === true }), argv => ['add-scope', ...flags(argv, SCOPE)]),
    }).command({ command: 'update-scope <scope>', describe: 'Change an MCP auth scope\'s name, server, tool group or description (preview unless --yes)',
      builder: sub => scopeOptions(sub.positional('scope', { type: 'string', describe: 'Auth scope sys_id or name' }), false).epilogue('Sends only the columns that change. Refuses, writing nothing, when nothing changes or the scope is missing or ambiguous.'),
      handler: write('update', 'MCP auth scope', (sdk, argv) => updateScope(sdk, argv.scope, { name: argv.name, server: argv.server, toolGroup: argv.toolGroup, description: argv.description, yes: argv.yes === true }), argv => ['update-scope', argv.scope, ...flags(argv, SCOPE)]),
    }).command({ command: 'add-client', describe: 'Add a known MCP client pattern (mcp_known_client_pattern) (preview unless --yes)',
      builder: sub => clientOptions(sub, true).epilogue('Needs security_admin, which admin does not override: add --elevate security_admin. Refuses, writing nothing, on an unknown type, a pattern another row already has, or when any pattern is hidden from the session (a duplicate could not be ruled out).\nExample: jsn mcpservers add-client --client Claude --type redirect_url --pattern https://claude.ai/api/mcp/auth_callback --elevate security_admin --yes'),
      handler: write('create', 'known MCP client pattern', (sdk, argv) => addClient(sdk, { client: argv.client, type: argv.type, pattern: argv.pattern, notes: argv.notes, active: argv.active !== false, yes: argv.yes === true }), argv => ['add-client', ...flags(argv, CLIENT)]),
    }).command({ command: 'update-client <id>', describe: 'Change a known MCP client pattern, or switch it on or off (preview unless --yes)',
      builder: sub => clientOptions(sub.positional('id', { type: 'string', describe: 'Pattern sys_id' }), false).epilogue('Needs security_admin (add --elevate security_admin). Sends only the columns that change; --no-active switches the pattern off.'),
      handler: write('update', 'known MCP client pattern', (sdk, argv) => updateClient(sdk, argv.id, { client: argv.client, type: argv.type, pattern: argv.pattern, notes: argv.notes, active: argv.active, yes: argv.yes === true }), argv => ['update-client', argv.id, ...flags(argv, CLIENT)]),
    }),
  };
}
