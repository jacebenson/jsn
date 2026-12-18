// MCP tool-input policy. The MCP boundary is not an authorization boundary:
// every accepted command still runs through the CLI's own guards. This module
// canonicalizes option tokens through the parser's own option map (so aliases
// like --p, -o, --select and --S cannot sidestep a policy), rejects host-file
// controls, and keeps approval/output controls outside tool input.

const DENIED_CANONICAL = new Set([
  'profile', 'instance', 'force', 'yes', 'impersonate', 'impersonate-writes', 'elevate', 'elevate-yes',
  'format', 'json', 'quiet', 'csv', 'tsv', 'markdown', 'styled', 'get',
  'raw', 'verbose', 'timeout', 'all-commands', 'help', 'version',
  'stdin', 'data-stdin', 'repl', 'confirm',
]);
const HOST_IO_CANONICAL = new Set([
  'out', 'out-dir', 'overwrite', 'file', 'data-file', 'inputs-file',
  'dir', 'directory', 'log-file', 'script-file', 'json-file', 'archive',
]);

export const MAX_ARGS = 64;
export const MAX_ARG_CHARS = 16_384;

export function mcpError(code, message, hint = '') {
  return { ok: false, code, error: message, ...(hint ? { hint } : {}) };
}

function hostIoOption(name) {
  return HOST_IO_CANONICAL.has(name) || name.endsWith('-file') || name.endsWith('-dir');
}

function isFieldFileIndirection(rawValue) {
  const text = String(rawValue);
  const equals = text.indexOf('=');
  if (equals < 0) return false;
  const value = text.slice(equals + 1);
  return value.startsWith('@') && !value.startsWith('@@');
}

function inlineOptionValue(token) {
  if (token.startsWith('--')) {
    const eq = token.indexOf('=');
    return eq >= 0 ? token.slice(eq + 1) : undefined;
  }
  if (/^-[^-]/.test(token) && token.length > 2) {
    return token[2] === '=' ? token.slice(3) : token.slice(2);
  }
  return undefined;
}

/**
 * The parser sees `--p` as the `p` alias, `-o` as `o`, and `--no-count` as
 * `count=false`. Resolve the token against the command's own option map so the
 * policy always checks the canonical name rather than a spelling denylist.
 */
function optionLookup(token, optionConfig) {
  if (!optionConfig) return null;
  if (token === '--') return null;
  if (token.startsWith('--')) {
    let name = token.slice(2).split('=')[0];
    if (!name) return null;
    let spec = optionConfig.get(name);
    if (!spec && name.startsWith('no-')) {
      const base = name.slice(3);
      const baseSpec = optionConfig.get(base);
      if (baseSpec) {
        name = base;
        spec = baseSpec;
      }
    }
    if (!spec) {
      if (name === 'help' || name === 'version') return { canonical: name, spec: null };
      return { canonical: name, spec: null, unknown: true };
    }
    return { canonical: spec.name || name, spec };
  }
  if (/^-[^-]/.test(token)) {
    const name = token[1];
    const spec = optionConfig.get(name);
    if (!spec) {
      if (name === 'h' || name === 'V') return { canonical: name === 'h' ? 'help' : 'version', spec: null };
      return { canonical: name, spec: null, unknown: true };
    }
    return { canonical: spec.name || name, spec };
  }
  return null;
}

/**
 * Reject anything that would let a tool call escape the pinned profile, read
 * or write a host file, approve its own mutation, or change the envelope.
 * `args` is an argv token array; `optionConfig` is the parser's Map for the
 * resolved command path.
 */
export function assertSafeArgs(value, { optionConfig } = {}) {
  if (!Array.isArray(value)) throw mcpError('mcp_invalid_arguments', 'args must be an array of command tokens.');
  if (value.length === 0) throw mcpError('mcp_invalid_arguments', 'args must contain a command.');
  if (value.length > MAX_ARGS) throw mcpError('mcp_invalid_arguments', `args is limited to ${MAX_ARGS} tokens.`);
  let total = 0;
  let afterDoubleDash = false;
  for (let i = 0; i < value.length; i++) {
    const token = value[i];
    if (typeof token !== 'string') throw mcpError('mcp_invalid_arguments', 'Every args entry must be a string.');
    if (token.includes('\0')) throw mcpError('mcp_invalid_arguments', 'args cannot contain a NUL byte.');
    total += token.length;
    if (total > MAX_ARG_CHARS) throw mcpError('mcp_invalid_arguments', `args is limited to ${MAX_ARG_CHARS} characters.`);
    if (afterDoubleDash) continue;
    if (token === '--') { afterDoubleDash = true; continue; }
    const option = optionLookup(token, optionConfig);
    if (!option) continue;
    if (option.unknown) {
      throw mcpError('mcp_unknown_option', `Unknown option: ${token.split('=')[0]}.`,
        'Use jsn_describe to read the command options accepted by MCP.');
    }
    if (DENIED_CANONICAL.has(option.canonical)) {
      throw mcpError('mcp_boundary', `--${option.canonical} is controlled by the MCP operator and cannot be supplied by a tool call.`,
        'Start jsn mcp with the intended --profile. Approval flags and output format also stay outside tool input.');
    }
    if (hostIoOption(option.canonical)) {
      throw mcpError('mcp_host_io', `--${option.canonical} reads or writes a host file, which is outside the MCP surface.`,
        'Use instance data through ordinary commands; host files and downloads stay in the CLI.');
    }
    if (option.canonical === 'field') {
      const inline = inlineOptionValue(token);
      const fieldValue = inline !== undefined ? inline : value[i + 1];
      if (fieldValue !== undefined && isFieldFileIndirection(fieldValue)) {
        throw mcpError('mcp_host_io', '--field name=@file reads a host file, which is outside the MCP surface.',
          'Pass the field value inline; use name=@@text for a literal leading @.');
      }
    }
  }
  return value;
}
