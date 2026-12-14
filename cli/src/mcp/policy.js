// MCP tool-input policy. The MCP boundary is not an authorization boundary:
// every accepted command still runs through the CLI's own guards. This module
// only keeps tool input from changing the operator-selected profile/instance,
// forcing approval, or changing the machine-output contract.

const DENIED_LONG = new Set([
  'profile', 'instance', 'force', 'yes', 'impersonate', 'impersonate-writes',
  'format', 'json', 'quiet', 'csv', 'tsv', 'markdown', 'styled', 'get', 'out',
  'raw', 'verbose', 'timeout', 'all-commands', 'no-skill-check',
  'stdin', 'data-stdin', 'repl',
]);
const DENIED_SHORT = new Set(['p', 'i', 'S', 'V', 'h']);

export const MAX_ARGS = 64;
export const MAX_ARG_CHARS = 16_384;

export function mcpError(code, message, hint = '') {
  return { ok: false, code, error: message, ...(hint ? { hint } : {}) };
}

/**
 * Reject anything that would let a tool call escape the pinned profile or
 * turn the call itself into an approval. Tokens are rejected wherever they
 * appear, including after `--`, so parser quirks cannot hide one.
 */
export function assertSafeArgs(value) {
  if (!Array.isArray(value)) throw mcpError('mcp_invalid_arguments', 'args must be an array of command tokens.');
  if (value.length === 0) throw mcpError('mcp_invalid_arguments', 'args must contain a command.');
  if (value.length > MAX_ARGS) throw mcpError('mcp_invalid_arguments', `args is limited to ${MAX_ARGS} tokens.`);
  let total = 0;
  for (const token of value) {
    if (typeof token !== 'string') throw mcpError('mcp_invalid_arguments', 'Every args entry must be a string.');
    if (token.includes('\0')) throw mcpError('mcp_invalid_arguments', 'args cannot contain a NUL byte.');
    total += token.length;
    if (total > MAX_ARG_CHARS) throw mcpError('mcp_invalid_arguments', `args is limited to ${MAX_ARG_CHARS} characters.`);
    const long = token.match(/^--([^=]+)(?:=|$)/);
    if (long) {
      const name = long[1];
      const base = name.startsWith('no-') ? name.slice(3) : name;
      if (DENIED_LONG.has(base) || name === 'no-skill-check') {
        throw mcpError('mcp_boundary', `--${name} is controlled by the MCP operator and cannot be supplied by a tool call.`,
          'Start jsn mcp with the intended --profile. Approval flags and output format also stay outside tool input.');
      }
    }
    const short = token.match(/^-([^-=])/);
    if (short && DENIED_SHORT.has(short[1])) {
      throw mcpError('mcp_boundary', `-${short[1]} is controlled by the MCP operator and cannot be supplied by a tool call.`,
        'Start jsn mcp with the intended --profile.');
    }
  }
  return value;
}
