// Local stdio MCP server for JSN.
//
// Tools are a thin protocol surface over the registered CLI: search reuses the
// ranked discovery index, describe reuses parser/registry declarations, and
// execute runs the same command through the same guard pipeline in-process.
// There is no second command catalog and no second ServiceNow client.

import readline from 'node:readline';
import { collectCapabilities } from '../capabilities.js';
import { rankedDiscoveries } from '../commands/find.js';
import { assertSafeArgs, mcpError } from './policy.js';
import { runCliInProcess } from './runner.js';

const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_RESULT_CHARS = 1_000_000;

const TOOLS = [
  {
    name: 'jsn_search',
    description: 'Find JSN commands by task words, names, aliases, descriptions or configured table. Returns argument arrays for jsn_describe and jsn_execute.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search words, e.g. "incident priority" or "flow publish".' },
        table: { type: 'string', description: 'Only commands configured for this exact table.' },
        limit: { type: 'integer', minimum: 1, maximum: 20, default: 5, description: 'Maximum suggestions.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'jsn_describe',
    description: 'Describe one registered JSN command path, including parser-declared options, positionals, subcommands and safety metadata.',
    inputSchema: {
      type: 'object',
      properties: {
        args: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 8,
          description: 'Command path only, e.g. ["incidents", "list"].',
        },
      },
      required: ['args'],
      additionalProperties: false,
    },
  },
  {
    name: 'jsn_execute',
    description: 'Run a registered JSN command with the operator-pinned profile. Use an argv token array, never a shell string. The server never adds --yes or --force; commands that require approval return confirmation_required.',
    inputSchema: {
      type: 'object',
      properties: {
        args: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 64,
          description: 'Full argv after jsn, e.g. ["incidents","list","--limit","5","--query","active=true"].',
        },
      },
      required: ['args'],
      additionalProperties: false,
    },
  },
];

const toolResult = (value, isError = false) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (text.length > MAX_RESULT_CHARS) {
    return {
      content: [{ type: 'text', text: JSON.stringify(mcpError('output_too_large', 'The result exceeds the MCP output limit.', 'Narrow the query or request fewer columns/records.')) }],
      isError: true,
    };
  }
  return { content: [{ type: 'text', text }], isError };
};

const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

function capsFor(root) {
  return collectCapabilities().get(root) || null;
}

function runnableRoot(root) {
  const caps = capsFor(root);
  return Boolean(caps) && caps.noInstance !== true && root !== 'mcp';
}

export function createMcpServer({
  profile,
  readOnly = false,
  aiAccess = null,
  surface,
  buildCLI,
  cancelBackgroundChecks,
  version = '',
} = {}) {
  if (!profile) throw new Error('MCP requires a pinned profile');
  if (!surface || typeof surface._findPath !== 'function' || typeof surface.commandRegistry !== 'function') {
    throw new Error('MCP requires the built CLI surface');
  }
  const deps = { buildCLI, cancelBackgroundChecks };
  let details;

  function registryDetails() {
    if (!details) details = surface.commandRegistry({ details: true });
    return details;
  }

  function resolvePath(args) {
    try {
      const { path: nodes } = surface._findPath(args);
      return nodes || [];
    } catch {
      return null;
    }
  }

  function executablePath(args) {
    const nodes = resolvePath(args);
    if (!nodes || nodes.length === 0) {
      throw mcpError('mcp_unknown_command', `Unknown command: ${String(args[0] ?? '')}.`, 'Use jsn_search to find a registered command.');
    }
    const root = nodes[0].name;
    if (!runnableRoot(root)) {
      throw mcpError('mcp_command_not_allowed', `Command "${root}" is outside the MCP profile surface.`,
        'MCP executes instance commands only. Configuration, authentication and local-index commands stay in the CLI.');
    }
    return nodes;
  }

  function findEntry(pathNames) {
    return registryDetails().entries.find(entry => entry.path.length === pathNames.length
      && entry.path.every((name, index) => name === pathNames[index]));
  }

  async function search(input) {
    const query = typeof input.query === 'string' ? input.query : '';
    const table = typeof input.table === 'string' ? input.table : '';
    const limit = Math.min(20, Math.max(1, Number.isInteger(input.limit) ? input.limit : 5));
    const results = rankedDiscoveries(registryDetails(), { query, table, limit: 20 })
      .filter(result => result.source !== 'extension')
      .filter(result => Array.isArray(result.args) && result.args.length && runnableRoot(result.args[0]))
      .slice(0, limit);
    return toolResult({ results, count: results.length });
  }

  function describe(input) {
    const args = assertSafeArgs(input.args).slice(0, 8);
    const nodes = executablePath(args);
    const pathNames = nodes.map(node => node.name);
    const entry = findEntry(pathNames);
    if (!entry) throw mcpError('mcp_unknown_command', `No registered command matches ${pathNames.join(' ')}.`);
    const caps = capsFor(pathNames[0]) || {};
    const prefix = pathNames;
    const subcommands = registryDetails().entries
      .filter(item => item.path.length === prefix.length + 1 && prefix.every((name, index) => item.path[index] === name))
      .map(item => ({ path: item.path, description: item.description, help: item.help }));
    return toolResult({
      path: pathNames,
      names: entry.names,
      description: entry.description,
      group: entry.group,
      table: entry.table,
      help: entry.help,
      parent: entry.parent,
      subcommands,
      positionals: entry.positions.map(position => ({
        name: position.name, required: position.required === true, array: position.array === true,
      })),
      options: entry.options.map(option => ({
        name: option.name, token: option.token, alias: option.alias || [],
        type: option.type || 'boolean', description: option.describe || option.description || '',
        ...(option.choices ? { choices: option.choices } : {}),
        ...(option.default !== undefined ? { default: option.default } : {}),
        ...(option.demandOption ? { demandOption: true } : {}),
      })),
      capabilities: {
        mutationSubcommands: caps.mutationSubcommands || [],
        executionSubcommands: caps.executionSubcommands || [],
        readOnlyAllowedSubcommands: caps.readOnlyAllowedSubcommands || [],
      },
    });
  }

  async function execute(input) {
    const args = assertSafeArgs(input.args);
    executablePath(args);
    if (aiAccess === 'AI:0') {
      throw mcpError('ai_access_denied', `Profile "${profile}" is set to AI:0 (human-only). MCP is not a human terminal.`,
        'Use a profile whose AI access allows non-interactive commands.');
    }
    const result = await runCliInProcess(['--profile', profile, '--json', ...args], deps);
    if (result.truncated) {
      throw mcpError('output_too_large', 'The command output exceeded the MCP capture limit.',
        'Narrow the query or request fewer columns/records.');
    }
    const text = result.stdout.trim();
    if (!text) {
      throw mcpError('mcp_internal_error', 'The command exited without a JSON envelope.',
        'Run the same command directly with jsn to inspect its stderr output.');
    }
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw mcpError('mcp_internal_error', 'The command produced output that was not one JSON envelope.',
        'Run the same command directly with jsn to inspect its output.');
    }
    return toolResult(payload, payload?.ok === false || result.code !== 0);
  }

  async function handleMessage(message) {
    if (Array.isArray(message)) return rpcError(null, -32600, 'Batch requests are not supported.');
    if (!message || typeof message !== 'object' || typeof message.method !== 'string') {
      return rpcError(message && typeof message === 'object' ? message.id : null, -32600, 'Invalid Request');
    }
    const hasId = Object.hasOwn(message, 'id');
    const id = hasId ? message.id : null;
    const params = message.params && typeof message.params === 'object' ? message.params : {};

    if (message.method === 'initialize') {
      if (!hasId) return null;
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      return {
        jsonrpc: '2.0', id,
        result: {
          protocolVersion: SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'jsn', version: version || 'unknown' },
          instructions: `Commands run against the profile "${profile}" pinned when jsn mcp started. The server never adds --yes or --force; a write that needs approval returns confirmation_required.`,
        },
      };
    }
    if (message.method === 'notifications/initialized' || message.method === 'notifications/cancelled') return null;
    if (message.method === 'ping') return hasId ? { jsonrpc: '2.0', id, result: {} } : null;
    if (message.method === 'tools/list') {
      return hasId ? { jsonrpc: '2.0', id, result: { tools: TOOLS } } : null;
    }
    if (message.method === 'tools/call') {
      if (!hasId) return null;
      const name = params.name;
      if (!TOOLS.some(tool => tool.name === name)) return rpcError(id, -32602, `Unknown tool: ${String(name ?? '')}`);
      try {
        const value = name === 'jsn_search' ? await search(params.arguments || {})
          : name === 'jsn_describe' ? describe(params.arguments || {})
            : await execute(params.arguments || {});
        return { jsonrpc: '2.0', id, result: value };
      } catch (error) {
        if (error && error.ok === false && typeof error.code === 'string') return { jsonrpc: '2.0', id, result: toolResult(error, true) };
        return { jsonrpc: '2.0', id, result: toolResult(mcpError('mcp_internal_error',
          'The MCP server could not complete the command.', 'Run the same command directly with jsn to inspect its error.'), true) };
      }
    }
    if (!hasId) return null;
    return rpcError(id, -32601, `Method not found: ${message.method}`);
  }

  return { handleMessage, profile, readOnly, aiAccess };
}

/**
 * Newline-delimited JSON-RPC over a stdio pair. Requests are serialized so the
 * CLI's process-global stdout/exit-code swap never overlaps another request.
 */
export async function serveStdio(server, { input = process.stdin, output = process.stdout } = {}) {
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  let chain = Promise.resolve();
  rl.on('line', line => {
    chain = chain.then(async () => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        output.write(`${JSON.stringify(rpcError(null, -32700, 'Parse error'))}\n`);
        return;
      }
      const response = await server.handleMessage(message);
      if (response) output.write(`${JSON.stringify(response)}\n`);
    }).catch(() => {
      output.write(`${JSON.stringify(rpcError(null, -32603, 'Internal error'))}\n`);
    });
  });
  await new Promise((resolve, reject) => {
    rl.on('close', resolve);
    if (typeof input.on === 'function') input.on('error', reject);
  });
  await chain;
}
