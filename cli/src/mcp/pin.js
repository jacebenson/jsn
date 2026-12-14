// Compare the session a nested MCP command resolved with the operator profile
// pinned when `jsn mcp` started. This is the backstop after parser-derived
// option policy: an alias or future parser spelling cannot silently retarget
// the command or weaken its profile flags.

export function mcpPinViolation(session, env = process.env) {
  const raw = env.JSN_MCP_PIN;
  if (!raw) return null;
  let pin;
  try {
    pin = JSON.parse(raw);
  } catch {
    return 'MCP profile pin is unreadable. Restart jsn mcp.';
  }
  if (!pin || typeof pin !== 'object') return 'MCP profile pin is invalid. Restart jsn mcp.';
  if (session?.profileName !== pin.profile) {
    return `MCP profile changed from "${pin.profile}" to "${session?.profileName || '(none)'}".`;
  }
  if (session?.instance !== pin.instance) {
    return `MCP instance changed from "${pin.instance}" to "${session?.instance || '(none)'}".`;
  }
  if ((session?.readOnly === true) !== (pin.readOnly === true)) {
    return `MCP read-only policy changed for profile "${pin.profile}".`;
  }
  if ((session?.aiAccess || '') !== (pin.aiAccess || '')) {
    return `MCP AI access changed for profile "${pin.profile}".`;
  }
  return null;
}
