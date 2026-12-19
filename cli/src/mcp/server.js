// Local stdio MCP server for JSN.
//
// Tools are a thin protocol surface over the registered CLI: search reuses the
// ranked discovery index, describe reuses parser/registry declarations, and
// execute runs the same command through the same guard pipeline in a worker
// thread. There is no second command catalog and no second ServiceNow client.

import { once } from 'node:events';
import { collectCapabilities } from '../capabilities.js';
import { rankedDiscoveries } from '../commands/find.js';
import { approvalOf, approvalMessage, assertSafeArgs, mcpError, runnableSuggestion, withApproval, MAX_ARGS } from './policy.js';
import { runCli } from './runner.js';

const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_RESULT_CHARS = 1_000_000;
const MAX_DESCRIBE_ARGS = 8;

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
          maxItems: MAX_DESCRIBE_ARGS,
          description: 'Command path only, e.g. ["incidents", "list"].',
        },
      },
      required: ['args'],
      additionalProperties: false,
    },
  },
  {
    name: 'jsn_execute',
    description: 'Run a registered JSN command with the operator-pinned profile. Use an argv token array, never a shell string. A command that requires approval is put to the person through the client when it supports elicitation, and returns confirmation_required otherwise or when they do not accept. Tool input cannot approve it: --yes and --force are refused.',
    inputSchema: {
      type: 'object',
      properties: {
        args: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: MAX_ARGS,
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

export function createMcpServer({
  profile,
  instance = '',
  readOnly = false,
  aiAccess = null,
  surface,
  version = '',
  commandTimeoutMs = Number(process.env.JSN_MCP_COMMAND_TIMEOUT_MS) || 120_000,
  approvalTimeoutMs = 300_000,
  diagnostics = process.stderr,
} = {}) {
  if (!profile) throw new Error('MCP requires a pinned profile');
  if (!surface || typeof surface._findPath !== 'function' || typeof surface.commandRegistry !== 'function') {
    throw new Error('MCP requires the built CLI surface');
  }
  let details;
  let active = null;
  let send = null;          // writes a server-to-client message, once a transport is attached
  let canElicit = false;    // the client declared form elicitation when it initialized
  let question = null;      // the one approval request waiting for the client, if any
  let questions = 0;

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

  /**
   * Capability-owned MCP eligibility. The command registry says which roots are
   * instance operations and which subcommands are outside the MCP surface
   * because they read/write host files, stream indefinitely, or change the
   * operator's session/configuration.
   */
  function eligibilityError(nodes) {
    if (!nodes || nodes.length === 0) {
      return mcpError('mcp_unknown_command', 'Unknown command.', 'Use jsn_search to find a registered command.');
    }
    const root = nodes[0].name;
    const caps = capsFor(root);
    if (!caps || caps.noInstance === true || root === 'mcp') {
      return mcpError('mcp_command_not_allowed', `Command "${root}" is outside the MCP profile surface.`,
        'MCP executes instance commands only. Configuration, authentication, local-index and server commands stay in the CLI.');
    }
    if (caps.mcpUnavailable === true) {
      return mcpError('mcp_command_not_allowed', `Command "${root}" is outside the MCP surface.`,
        'This command reads or writes host files, controls a server/session, or runs outside a bounded read/edit request.');
    }
    const sub = nodes.slice(1).map(node => node.name);
    const blocked = (caps.mcpUnavailableSubcommands || [])
      .find(pattern => pattern.split(' ').every((token, index) => sub[index] === token));
    if (blocked) {
      return mcpError('mcp_command_not_allowed', `Command "${[root, ...sub].join(' ')}" is outside the MCP surface.`,
        'Streaming, host-file and session/configuration commands stay in the CLI.');
    }
    return null;
  }

  function executablePath(args) {
    const nodes = resolvePath(args);
    const error = eligibilityError(nodes);
    if (error) throw error;
    return nodes;
  }

  function optionConfig(nodes) {
    try {
      return surface._optionConfig(nodes);
    } catch {
      return null;
    }
  }

  function safeArgs(args, max) {
    if (max && (!Array.isArray(args) || args.length > max)) {
      throw mcpError('mcp_invalid_arguments', `args is limited to ${max} tokens.`);
    }
    return assertSafeArgs(args);
  }

  function globalOptionConfig() {
    try { return surface._optionConfig([]); } catch { return null; }
  }

  function preflightArgs(args, max) {
    const safe = safeArgs(args, max);
    const leading = [];
    for (const token of safe) {
      if (token === '--') { leading.push(token); break; }
      if (!token.startsWith('-')) break;
      leading.push(token);
    }
    if (leading.length) assertSafeArgs(leading, { optionConfig: globalOptionConfig() });
    return safe;
  }

  function findEntry(pathNames) {
    return registryDetails().entries.find(entry => entry.path.length === pathNames.length
      && entry.path.every((name, index) => name === pathNames[index]));
  }

  // A suggestion jsn_execute would refuse is left out, and one that only drops a terminal flag is offered without it.
  function runnableDiscovery(result) {
    if (result.source === 'extension' || !Array.isArray(result.args) || result.args.length === 0) return null;
    const nodes = resolvePath(result.args);
    return nodes?.length && eligibilityError(nodes) === null ? runnableSuggestion(result, { optionConfig: optionConfig(nodes) }) : null;
  }

  async function search(input) {
    const query = typeof input.query === 'string' ? input.query : '';
    const table = typeof input.table === 'string' ? input.table : '';
    const limit = Math.min(20, Math.max(1, Number.isInteger(input.limit) ? input.limit : 5));
    const seen = new Set();
    const results = rankedDiscoveries(registryDetails(), { query, table, limit: 20 })
      .map(runnableDiscovery)
      .filter(result => result && !seen.has(result.invocation) && seen.add(result.invocation))
      .slice(0, limit);
    return toolResult({ results, count: results.length });
  }

  function describe(input) {
    const args = preflightArgs(input.args, MAX_DESCRIBE_ARGS);
    const nodes = executablePath(args);
    assertSafeArgs(args, { optionConfig: optionConfig(nodes) });
    const pathNames = nodes.map(node => node.name);
    const entry = findEntry(pathNames);
    if (!entry) throw mcpError('mcp_unknown_command', `No registered command matches ${pathNames.join(' ')}.`);
    const caps = capsFor(pathNames[0]) || {};
    const prefix = pathNames;
    const subcommands = registryDetails().entries
      .filter(item => item.path.length === prefix.length + 1 && prefix.every((name, index) => item.path[index] === name))
      .filter(item => eligibilityError(prefix.map(name => ({ name })).concat({ name: item.path.at(-1) })) === null)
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

  async function execute(input, requestId) {
    const args = preflightArgs(input.args, MAX_ARGS);
    const nodes = executablePath(args);
    assertSafeArgs(args, { optionConfig: optionConfig(nodes) });
    if (aiAccess === 'AI:0') {
      throw mcpError('ai_access_denied', `Profile "${profile}" is set to AI:0 (human-only). MCP is not a human terminal.`,
        'Use a profile whose AI access allows non-interactive commands.');
    }
    const controller = new AbortController();
    active = { id: requestId, controller };
    try {
      let argv = ['--profile', profile, '--json', ...args];
      const granted = new Set();
      let { payload, code } = await runOnce(argv, controller.signal);
      const switched = selectionSwitch(payload);
      // The refusal came before any record write. An accepted approval is added to these arguments for the next run
      // only, each question is put once, and a command that asks again for what it was given is refused.
      for (let approval; (approval = approvalOf(payload)) && !granted.has(approval);) {
        const approved = withApproval(argv, approval);
        const accepted = await askPerson(approvalMessage({ argv: approved, profile, instance, reason: payload.error }), controller.signal);
        if (controller.signal.aborted) throw cancelledError();
        if (!accepted) break;
        argv = approved;
        granted.add(approval);
        ({ payload, code } = await runOnce(argv, controller.signal, granted));
      }
      const { approval: _approval, ...shown } = payload;
      // The first run selected the named scope and update set, so the approved run found nothing to switch or report.
      if (switched && !selectionSwitch(shown)) {
        const before = shown.ok ? shown.context?.mutation : shown.context;
        const context = { ...before, diagnostics: [switched, ...(before?.diagnostics || [])] };
        shown.context = shown.ok ? { ...shown.context, mutation: context } : context;
      }
      if (shown.code === 'confirmation_required') {
        return toolResult({
          ...shown,
          hint: 'This action needs operator approval outside the MCP tool call. Ask the operator to run the exact jsn command in a terminal, then retry the read-only verification. The MCP server adds the CLI approval flag only when a person accepts its approval request in the client.',
        }, true);
      }
      return toolResult(shown, shown.ok === false || code !== 0);
    } finally {
      if (active?.id === requestId) active = null;
    }
  }

  const selectionSwitch = payload => (payload.ok ? payload.context?.mutation : payload.context)?.diagnostics?.find(item => item.code === 'selection_switched');
  const cancelledError = () => mcpError('mcp_cancelled', 'The MCP request was cancelled.', 'Retry if the command is still needed.');

  /**
   * Put one approval to the person through the client. Only an `accept` answer
   * to this request counts; a decline, a cancel, an error, a timeout, a client
   * without elicitation and a lost transport are all "no".
   */
  async function askPerson(message, signal) {
    if (!canElicit || !send || signal.aborted) return false;
    const id = `jsn-approval-${++questions}`;
    const answer = new Promise(resolve => { question = { id, resolve }; });
    const withdraw = () => question?.id === id && question.resolve(null);
    const timer = setTimeout(withdraw, approvalTimeoutMs);
    signal.addEventListener('abort', withdraw, { once: true });
    try {
      const sent = await send({ jsonrpc: '2.0', id, method: 'elicitation/create', params: { message, requestedSchema: { type: 'object', properties: {} } } });
      if (!sent) return false;
      const response = await answer;
      if (!response) await send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'The approval request is no longer waiting.' } });
      return response?.result?.action === 'accept';
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', withdraw);
      question = null;
    }
  }

  /** Take a client's response to a server request. An answer nothing is waiting for is dropped. */
  function handleResponse(message) {
    if (question && question.id === message.id) question.resolve(message);
  }

  async function runOnce(argv, signal, granted = new Set()) {
    const result = await runCli(argv, {
      pin: { profile, instance, readOnly: readOnly === true, aiAccess, contextApproved: granted.has('context') },
      timeoutMs: commandTimeoutMs,
      signal,
    });
    // An approved run may already have sent its write when it is stopped, and a blind retry would send it again.
    if (granted.size && (result.cancelled || result.timedOut)) {
      throw mcpError(result.cancelled ? 'mcp_cancelled' : 'mcp_timeout',
        result.cancelled ? 'The MCP request was cancelled while an approved command was running.' : 'An approved command exceeded the MCP execution deadline.',
        'It may have reached the instance, so its outcome is unknown. Check the target with a read before running it again. The operator can raise JSN_MCP_COMMAND_TIMEOUT_MS on the server.');
    }
    if (result.cancelled) throw cancelledError();
    if (result.timedOut) throw mcpError('mcp_timeout', 'The command exceeded the MCP execution deadline.', 'Narrow the request or raise JSN_MCP_COMMAND_TIMEOUT_MS on the server.');
    if (result.truncated) {
      throw mcpError('output_too_large', 'The command output exceeded the MCP capture limit.',
        'Narrow the query or request fewer columns/records.');
    }
    const text = result.stdout.trim();
    if (!text) {
      diagnostics.write('jsn mcp: command exited without a JSON envelope\n');
      throw mcpError('mcp_internal_error', 'The command exited without a JSON envelope.',
        'Run the same command directly with jsn to inspect its stderr output.');
    }
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      diagnostics.write('jsn mcp: command produced non-envelope output\n');
      throw mcpError('mcp_internal_error', 'The command produced output that was not one JSON envelope.',
        'Run the same command directly with jsn to inspect its output.');
    }
    if (!payload || typeof payload !== 'object' || typeof payload.ok !== 'boolean') {
      diagnostics.write('jsn mcp: command envelope was unrecognized\n');
      throw mcpError('mcp_internal_error', 'The command did not return a recognized JSN envelope.',
        'Run the same command directly with jsn to inspect its output.');
    }
    return { payload, code: result.code };
  }

  function cancelRequest(requestId) {
    if (active && active.id === requestId) active.controller.abort();
  }

  function shutdown() {
    if (active) active.controller.abort();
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
      const elicitation = params.capabilities?.elicitation;
      // `{}` is form elicitation; a client that lists its modes has to list the form one.
      canElicit = Boolean(elicitation) && typeof elicitation === 'object' && (Boolean(elicitation.form) || Object.keys(elicitation).length === 0);
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      return {
        jsonrpc: '2.0', id,
        result: {
          protocolVersion: SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'jsn', version: version || 'unknown' },
          instructions: `Commands run against the profile "${profile}" pinned when jsn mcp started. A write that needs approval is put to the person when this client supports elicitation, and returns confirmation_required otherwise; tool input can never carry --yes or --force.`,
        },
      };
    }
    if (message.method === 'notifications/initialized') return null;
    if (message.method === 'notifications/cancelled') {
      cancelRequest(params.requestId);
      return null;
    }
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
            : await execute(params.arguments || {}, id);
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

  return { handleMessage, handleResponse, attach: write => { send = write; }, cancelRequest, shutdown, profile, instance, readOnly, aiAccess };
}

/**
 * Newline-delimited JSON-RPC over a stdio pair. Only one command runs at once;
 * the queue is bounded, oversized lines are refused before JSON.parse, and
 * output backpressure is honored. Closing stdin cancels the active worker so a
 * background command cannot outlive the session.
 */
export async function serveStdio(server, {
  input = process.stdin,
  output = process.stdout,
  maxLineBytes = 256 * 1024,
  maxQueue = 32,
} = {}) {
  let buffer = '';
  let active = false;
  let closed = false;
  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });
  const queue = [];
  const cancelled = new Set();

  const writeLine = async (message) => {
    try {
      if (output.write(`${JSON.stringify(message)}\n`) === false) await once(output, 'drain');
      return true;
    } catch {
      return false;
    }
  };

  server.attach(writeLine);

  const processLine = async (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      await writeLine(rpcError(null, -32700, 'Parse error'));
      return;
    }
    if (message && message.method === 'notifications/cancelled') {
      const requestId = message.params && message.params.requestId;
      if (requestId !== undefined) cancelled.add(requestId);
      server.cancelRequest(requestId);
      return;
    }
    if (message && Object.hasOwn(message, 'id') && cancelled.delete(message.id)) {
      await writeLine(rpcError(message.id, -32800, 'Request cancelled'));
      return;
    }
    const response = await server.handleMessage(message);
    if (response) await writeLine(response);
  };

  const pump = async () => {
    if (active) return;
    active = true;
    try {
      while (queue.length) await processLine(queue.shift());
    } finally {
      active = false;
      if (closed) resolveDone();
    }
  };

  const enqueue = (line) => {
    let message;
    try { message = JSON.parse(line); } catch { message = null; }
    if (message && message.method === 'notifications/cancelled') {
      const requestId = message.params && message.params.requestId;
      if (requestId !== undefined) cancelled.add(requestId);
      server.cancelRequest(requestId);
      return;
    }
    // The queue is waiting on the very command this answers, so a response never joins it.
    if (message && typeof message === 'object' && message.method === undefined && (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error'))) {
      server.handleResponse(message);
      return;
    }
    if (queue.length >= maxQueue) {
      void writeLine(rpcError(null, -32000, 'Server busy: request queue is full.'));
      return;
    }
    queue.push(line);
    void pump();
  };

  const onData = (chunk) => {
    buffer += chunk.toString();
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      let line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line.length > maxLineBytes) {
        void writeLine(rpcError(null, -32600, 'Request too large.'));
        continue;
      }
      if (line.trim()) enqueue(line);
    }
    if (buffer.length > maxLineBytes) {
      buffer = '';
      void writeLine(rpcError(null, -32600, 'Request too large.'));
    }
  };

  input.on('data', onData);
  input.on('end', () => {
    if (buffer.trim() && buffer.length <= maxLineBytes) enqueue(buffer);
    buffer = '';
    closed = true;
    queue.length = 0;
    server.shutdown();
    if (!active) resolveDone();
  });
  input.on('error', () => {
    closed = true;
    queue.length = 0;
    server.shutdown();
    if (!active) resolveDone();
  });

  await done;
}
