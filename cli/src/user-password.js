import { AppError, CodeAuth, errAPI, errUsage, errUsageHint } from './errors.js';
import { quoteShellArg } from './helpers.js';
import { readUser } from './user-access.js';

const malformedAnother = () => Object.assign(
  new Error('Malformed sys_user response: the read-back returned another user'),
  { code: 'malformed_response' },
);

function scrubError(error, secret) {
  if (!error || typeof error !== 'object' || !secret) return error;
  for (const text of [error.message, error.stack]) {
    if (typeof text === 'string' && text.includes(secret)) {
      for (const key of ['message', 'stack']) {
        if (typeof error[key] === 'string') error[key] = error[key].split(secret).join('[redacted]');
      }
      break;
    }
  }
  return error;
}

async function readPasswordFromStdin(stdin = process.stdin) {
  if (!stdin || stdin.isTTY) {
    throw errUsageHint('--password-stdin requires the password on standard input.',
      'Pipe the password from a secret store or redirect a file: jsn users password <user> --password-stdin --yes < password-file');
  }
  const chunks = [];
  for await (const chunk of stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  const password = Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
  if (!password || password.includes('\0') || Buffer.byteLength(password) > 65536) {
    throw errUsage('Password input must be one non-empty line without NUL bytes.');
  }
  return password;
}

export async function setUserPassword(sdk, identifier, { yes = false, passwordStdin = false } = {}) {
  const before = await readUser(sdk, identifier, { partial: false });
  const who = before.user.user_name || before.user.sys_id;
  if (!before.user.user_name) throw errUsage(`User ${before.user.sys_id} has no user_name; cannot verify Basic Auth.`);
  if (!yes) {
    return {
      user: before.user,
      dry_run: true,
      password_needs_reset: { from: before.fields.password_needs_reset, to: 'false' },
      rerun: ['users', 'password', who, '--password-stdin', '--yes'],
    };
  }
  if (!passwordStdin) throw errUsage('--yes requires --password-stdin; pipe the password on standard input.');
  const password = await readPasswordFromStdin();
  try {
    await sdk.update('sys_user', before.user.sys_id, { user_password: password, password_needs_reset: 'false' },
      { method: 'PATCH', inputDisplayValue: true });
  } catch (error) {
    throw scrubError(error, password);
  }
  const after = await readUser(sdk, before.user.sys_id);
  if (after.user.sys_id !== before.user.sys_id) throw malformedAnother();
  if (after.fields.password_needs_reset !== 'false') {
    throw errAPI(200, `Password update for ${who} not confirmed: after the write, password_needs_reset is ${after.fields.password_needs_reset || 'empty'}. Run jsn users access ${quoteShellArg(who)} before retrying.`);
  }
  let auth;
  try {
    auth = await sdk.verifyBasicAuth({ username: after.user.user_name, password, sysID: after.user.sys_id });
  } catch (error) {
    throw scrubError(error, password);
  }
  if (!auth?.verified) {
    const status = auth?.status || 401;
    const reason = auth?.reason ? `: ${String(auth.reason).split(password).join('[redacted]')}` : '';
    throw new AppError(CodeAuth,
      `Password update for ${who} was accepted, but Basic Auth verification failed (HTTP ${status}${reason}). The instance may not have stored the password or has not granted this account Basic Auth access.`,
      `If Basic Auth restrictions are enforced, attach an allowed role such as snc_basic_auth_api_access (jsn users basic-auth lists allowed roles; jsn userroles add --role <role> --user ${quoteShellArg(after.user.user_name)} --yes), then rerun the password command.`,
      status);
  }
  return {
    user: after.user,
    dry_run: false,
    password_set: true,
    password_needs_reset: 'false',
    basic_auth: { verified: true, status: auth.status },
  };
}

export function formatUserPassword(data) {
  const who = `${data.user.user_name || data.user.sys_id}${data.user.name ? ` (${data.user.name})` : ''}`;
  if (data.dry_run) {
    return [`Would set a password for ${who} and clear password_needs_reset; nothing written.`, '', `Run: ${data.rerun}`].join('\n');
  }
  return `Set password for ${who}; password_needs_reset=false. Basic Auth verified (HTTP ${data.basic_auth.status}).`;
}

export function userPasswordSummary(data) {
  const who = data.user.user_name || data.user.sys_id;
  if (data.dry_run) return `Dry run: would set a password for ${who}; nothing written`;
  return `Set password for ${who}; Basic Auth verified`;
}
