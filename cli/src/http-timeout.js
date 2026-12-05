// The HTTP request budget shared by REST calls and auth/session checks.
//
// One knob, three sources, fixed precedence: the --timeout flag, then
// JSN_HTTP_TIMEOUT, then the built-in defaults. Resolution is validated here so
// a bad value fails at parse time instead of surfacing as an opaque fetch
// failure minutes later.

import { errUsageHint } from './errors.js';

// The platform's default quota rule lets Table, Aggregate, Import Set and
// Attachment API transactions run for 60s (see sdk.js DEFAULT_TIMEOUT).
export const DEFAULT_HTTP_TIMEOUT_SECONDS = 60;
// A browser-session verification is a login page round trip, not a table read.
export const DEFAULT_AUTH_TIMEOUT_SECONDS = 30;
// A day is already far past any interactive wait; a larger value is a typo.
export const MAX_HTTP_TIMEOUT_SECONDS = 86400;

const ENV_NAME = 'JSN_HTTP_TIMEOUT';

function seconds(value, source, hint) {
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) {
    throw errUsageHint(`${source} must be a whole number of seconds, got "${value}".`, hint);
  }
  const parsed = Number(text);
  if (parsed < 1) {
    throw errUsageHint(`${source} must be at least 1 second (0 is not "no timeout").`, hint);
  }
  if (parsed > MAX_HTTP_TIMEOUT_SECONDS) {
    throw errUsageHint(`${source} must be at most ${MAX_HTTP_TIMEOUT_SECONDS} seconds (24 hours), got ${parsed}.`, hint);
  }
  return parsed;
}

/**
 * Resolve the effective HTTP timeout.
 *
 * @param {string|number|undefined} flagValue — the parsed --timeout value
 * @param {object} [env] — environment (defaults to process.env)
 * @returns {{ seconds: number, ms: number, source: 'flag'|'env' }|null}
 *   null means "nothing configured": the caller keeps the built-in default,
 *   so an unset value changes nothing.
 */
export function resolveHttpTimeout(flagValue, env = process.env) {
  if (flagValue !== undefined && flagValue !== null && flagValue !== false && String(flagValue).trim() !== '') {
    const parsed = seconds(flagValue, '--timeout', 'Pass whole seconds, for example --timeout 120.');
    return { seconds: parsed, ms: parsed * 1000, source: 'flag' };
  }
  const fromEnv = env?.[ENV_NAME];
  if (fromEnv !== undefined && fromEnv !== null && String(fromEnv).trim() !== '') {
    const parsed = seconds(fromEnv, ENV_NAME, `Set ${ENV_NAME} to whole seconds, or unset it to use the default.`);
    return { seconds: parsed, ms: parsed * 1000, source: 'env' };
  }
  return null;
}
