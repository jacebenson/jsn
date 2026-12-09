import { AI_ACCESS_LEVELS, aiAccessDefaults, normalizeAiAccess, connectionPreferences, chooseConnectionPreferences } from '../setup-preferences.js';
import { deferredFamilyDefinition } from '../command-families.js';
import { detectCommandAudience } from '../command-audience.js';
import { getEffectiveInstance, normalizeInstanceURL, saveConfig, setActiveProfile } from '../config.js';
import { AppError, CodeAPI, CodeAuth, errAuthHint, errUsage, errUsageHint, errConfirmationRequired, isTerminalAuthError } from '../errors.js';
import { canUsePicker, formatCommandList, quoteShellArg } from '../helpers.js';
import process from 'node:process';
import { readFile } from 'node:fs/promises';
import { refreshSession } from '../session.js';
import { ensureCredentialStorage } from '../auth/credential-storage-setup.js';
import { assertCredentialTransport } from '../auth/transport.js';

function syncSession(app) {
  if (typeof app._buildSdk === 'function' && typeof app.loadContext === 'function') refreshSession(app);
}

// Auth manages local credentials/profiles — runs without a configured
// instance. (Not in the daily-check skip-list: legacy behavior checks for
// updates here.)

function formatAiAccessCell(level, useColor) {
  const specs = {
    'AI:0': { before: 'AI:Zer', key: '0', after: '', color: '\x1b[1;90m' },
    'AI:R': { before: 'AI:', key: 'R', after: 'ead', color: '\x1b[1;32m' },
    'AI:W': { before: 'AI:', key: 'W', after: 'rite', color: '\x1b[1;33m' },
    'AI:X': { before: 'AI:e', key: 'X', after: 'ecute', color: '\x1b[1;31m' },
  };
  const spec = specs[level] || specs['AI:X'];
  const plain = `${spec.before}${spec.key}${spec.after}`;
  if (!useColor) return { plain, styled: plain };
  return { plain, styled: `${spec.before}${spec.color}${spec.key}\x1b[0m${spec.after}` };
}

/** Render a compact status table; identity fields require explicit details. */
export function renderAuthStatus(result, summary, { details = false } = {}) {
  const profiles = Array.isArray(result.profiles) ? result.profiles : [];
  if (!profiles.length) return 'No profiles configured.\nRun: jsn auth login <instance> --browser\n';
  const methods = { oauth: 'OAuth', basic: 'Basic', gck: 'Browser' };
  const states = { available: 'Available', missing: 'Missing', expired: 'Expired', refreshable: 'Refresh required', malformed: 'Invalid',
    blocked: 'Storage blocked', unavailable: 'Storage unavailable' };
  const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR && process.env.TERM !== 'dumb';
  const headings = details
    ? ['PROFILE', 'AUTH', 'CREDENTIALS', 'CONNECTION', 'ACCESS', 'DELETES', 'COUNTS', 'USER', 'INSTANCE']
    : ['PROFILE', 'AUTH', 'STATUS', 'ACCESS'];
  const notes = [];
  const rows = profiles.map((profile, index) => {
    const diagnostics = profile.diagnostics || {};
    const probe = diagnostics.probe || {};
    const label = profile.name || `Profile ${index + 1}`;
    const credState = states[diagnostics.state] || (profile.authenticated ? 'Available' : 'Missing');
    const connection = profile.verified === true ? 'Verified'
      : probe.code === 'account_mismatch' ? 'User mismatch'
      : profile.verified === false ? 'Failed'
      : probe.code === 'storage_blocked' ? 'Not attempted' : 'Not checked';
    const compactStatus = profile.verified === true ? 'Verified'
      : probe.code === 'account_mismatch' ? 'User mismatch'
      : profile.verified === false ? 'Failed'
      : diagnostics.state && diagnostics.state !== 'available' ? credState
      : profile.authenticated ? 'Saved' : 'Missing';
    const accessLevel = normalizeAiAccess(profile.ai_access) || (profile.read_only === true ? 'AI:R' : 'AI:X');
    const access = formatAiAccessCell(accessLevel, useColor);
    const nameCell = `${label}${profile.active ? ' *' : ''}${profile.default ? ' (default)' : ''}`;
    const authCell = methods[diagnostics.auth_method] || 'Not configured';
    const row = details
      ? [
        nameCell,
        authCell,
        credState,
        connection,
        access,
        profile.skip_confirmations === true ? 'No prompt' : 'Confirm',
        profile.include_counts === false ? 'Off' : 'On',
        (() => {
          const user = profile.username || profile.verified_as || 'Not recorded';
          return `${user}${profile.verified_as && profile.verified_as !== user ? ` (session: ${profile.verified_as})` : ''}`;
        })(),
        profile.instance || 'Not configured',
      ]
      : [nameCell, authCell, compactStatus, access];
    if (profile.storage) {
      const status = profile.storage.status === 'blocked' ? 'storage blocked' : 'storage unavailable';
      // JSON keeps the fixed `<name>` placeholder; human output shows the
      // concrete recovery command for this profile.
      const recovery = profile.name ? profile.storage.recovery.replaceAll('<name>', profile.name) : profile.storage.recovery;
      notes.push(`${label}: credentials ${status} (${profile.storage.classification}). ${recovery}`);
    } else if (profile.name && profile.verified !== true) {
      if (details && probe.message) notes.push(`${label}: ${probe.message}`);
      const command = `jsn auth ${diagnostics.state === 'refreshable' ? 'refresh' : 'login'} --profile ${quoteShellArg(profile.name)}`;
      const hint = ['missing', 'expired', 'refreshable', 'malformed'].includes(diagnostics.state)
        || ['unauthorized', 'invalid_browser_session', 'refresh_failed', 'account_mismatch'].includes(probe.code)
        ? command : probe.hint;
      if (hint) notes.push(`${label}: ${hint}`);
      else if (!details && probe.message) notes.push(`${label}: ${probe.message}`);
    }
    return row;
  });
  const plainText = cell => (typeof cell === 'string' ? cell : cell.plain);
  const styledText = cell => (typeof cell === 'string' ? cell : cell.styled);
  const widths = headings.map((heading, column) => Math.max(heading.length, ...rows.map(row => plainText(row[column]).length)));
  const formatRow = row => row.map((cell, column) => {
    const pad = Math.max(0, widths[column] - plainText(cell).length);
    return styledText(cell) + ' '.repeat(pad);
  }).join('  ').trimEnd();
  const header = `${summary || `${profiles.length} profiles`}${profiles.some(profile => profile.active) ? ' (* = selected)' : ''}`;
  const lines = [header, '', formatRow(headings), ...rows.map(formatRow)];
  const plaintextProfiles = profiles.filter(profile => profile.auth_source === 'file' || profile.diagnostics?.auth_source === 'file');
  if (details) {
    lines.push('', 'Profile protections (ACCESS / DELETES):');
    if (profiles.some(profile => profile.read_only === true)) lines.push('  AI:R / Read-only: blocks mutation commands, including writes, deletes and raw REST even with GET.');
    if (profiles.some(profile => profile.read_only !== true)) lines.push('  AI:W / AI:X: permits profile operations, subject to each command\'s guards.');
    if (profiles.some(profile => profile.skip_confirmations !== true)) lines.push('  Confirm: guarded deletes require confirmation; --force bypasses this prompt, not read-only.');
    if (profiles.some(profile => profile.skip_confirmations === true)) lines.push('  No prompt: profile skips standard delete confirmation; command-specific safeguards still apply.');
    if (plaintextProfiles.length) {
      lines.push('', 'Credential storage:');
      for (const profile of plaintextProfiles) {
        const label = profile.name || 'profile';
        lines.push(`  ${label}: portable plaintext file; backups and copies can expose it.`
          + ` Move it to the OS credential store: jsn auth login --profile ${quoteShellArg(label)}`);
      }
    }
    lines.push('ACCESS is a JSN profile setting, not ServiceNow ACL authorization.',
      'CREDENTIALS describes local availability; only CONNECTION Verified confirms the status probe succeeded.');
  } else {
    for (const profile of plaintextProfiles) {
      const label = profile.name || 'profile';
      notes.push(`${label}: plaintext file — move to OS keyring: jsn auth login --profile ${quoteShellArg(label)}`);
    }
  }
  if (profiles.some(profile => profile.diagnostics?.probe?.code === 'not_requested')) lines.push('', 'Connection not checked (--local).');
  if (notes.length) lines.push('', ...notes);
  if (!details) lines.push('', 'Show users, URLs, and profile settings: jsn auth status --details');
  return lines.join('\n') + '\n';
}

export function profileSettingValues(argv = {}) {
  if (argv['confirm-deletes'] !== undefined && argv['skip-confirmations'] !== undefined
    && argv['confirm-deletes'] === argv['skip-confirmations']) {
    throw errUsage('--confirm-deletes and --skip-confirmations request conflicting values.');
  }
  return {
    ...argv,
    'skip-confirmations': argv['confirm-deletes'] !== undefined ? !argv['confirm-deletes'] : argv['skip-confirmations'],
  };
}

/** The same profile preferences are offered by setup and new-profile login. */
export async function configureProfileOptions(profile, argv = {}, { interactive = false, confirm } = {}) {
  argv = profileSettingValues(argv);
  if (interactive && !confirm) ({ confirm } = await import('../prompts.js'));
  const settings = [
    ['read_only', 'read-only', 'Read-only profile (blocks mutation commands)?', false],
    ['skip_confirmations', 'skip-confirmations', 'Confirm before deleting records?', false],
    ['include_counts', 'include-counts', 'Include result totals on list commands?', true],
  ];
  for (const [key, flag, message, fallback] of settings) {
    if (argv[flag] !== undefined) profile[key] = argv[flag];
    else if (interactive) {
      const current = profile[key] ?? fallback;
      const value = await confirm({ message, default: key === 'skip_confirmations' ? !current : current });
      profile[key] = key === 'skip_confirmations' ? !value : value;
    }
  }
  return profile;
}

/**
 * Resolve a login/logout/refresh argument to a concrete instance URL.
 *
 * gh-style precision: a full URL is used as-is; a bare name is first checked
 * against known profile names (gh: --hostname), then treated as a ServiceNow
 * instance name with the canonical `.service-now.com` host appended. This kills
 * the old trap where `jsn auth login dev99999` silently targeted
 * `https://dev99999` (a dead host).
 */
export function resolveInstanceArg(arg, cfg) {
  if (!arg) return '';
  const trimmed = arg.trim();
  if (/^https?:\/\//i.test(trimmed)) return normalizeInstanceURL(trimmed);
  const profile = cfg?.profiles?.[trimmed];
  if (profile?.instance_url) return normalizeInstanceURL(profile.instance_url);
  // Already looks like a host (has a dot) — add the scheme, nothing else
  if (trimmed.includes('.')) return normalizeInstanceURL(trimmed);
  // Bare ServiceNow instance name → canonical host
  return normalizeInstanceURL(`${trimmed}.service-now.com`);
}

/** Resolve a command target by explicit profile name before instance fallback. */
export function resolveTargetProfile(argv = {}, cfg = {}, instanceURL = '') {
  if (argv.profile && cfg.profiles?.[argv.profile]) {
    return { name: argv.profile, profile: cfg.profiles[argv.profile] };
  }
  if (argv.instance && cfg.profiles?.[argv.instance]) return { name: argv.instance, profile: cfg.profiles[argv.instance] };
  const matches = Object.entries(cfg.profiles || {})
    .filter(([, profile]) => normalizeInstanceURL(profile.instance_url) === instanceURL);
  if (matches.length > 1) {
    const active = cfg.activeProfile || cfg.defaultProfile;
    if (!argv.instance && matches.some(([name]) => name === active)) return { name: active, profile: cfg.profiles[active] };
    throw errUsage('Multiple profiles use this instance. Choose the user with --profile <name>.');
  }
  const entry = matches[0];
  return entry ? { name: entry[0], profile: entry[1] } : { name: null, profile: null };
}

/**
 * Select the login method. Explicit Basic Auth wins; otherwise reuse the
 * method recorded on an existing profile. New instances remain OAuth by
 * default.
 */
export function shouldUseBasicAuth(argv = {}, cfg = {}, instanceURL = '', targetProfile = null) {
  if (argv.basic || argv.password) return true;
  if (argv.oauth || argv.code || argv.printUrl || argv.browser || argv.gck || argv.headers || argv.headersFile !== undefined) return false;
  if (targetProfile) return targetProfile.auth_method === 'basic';
  return Object.values(cfg.profiles || {}).some(profile =>
    profile.instance_url === instanceURL && profile.auth_method === 'basic'
  );
}

export function shouldUseGckAuth(argv = {}, cfg = {}, instanceURL = '', targetProfile = null) {
  if (argv.gck || argv.headers || argv.browser || argv.headersFile !== undefined) return true;
  if (argv.basic || argv.password || argv.oauth || argv.code || argv.printUrl) return false;
  if (targetProfile) return targetProfile.auth_method === 'gck';
  return Object.values(cfg.profiles || {}).some(profile =>
    profile.instance_url === instanceURL && profile.auth_method === 'gck'
  );
}

export function validateLoginSelectors(argv = {}, targetProfile = null) {
  const basic = argv.basic === true || argv.password === true;
  const gck = argv.gck === true || argv.headers !== undefined || argv.headersFile !== undefined || argv.browser === true;
  const oauth = argv.oauth === true || argv.code !== undefined || argv.printUrl === true || argv.waitFile !== undefined;
  if (oauth && (basic || gck)) throw errUsage('Choose only one authentication method: --oauth, --basic, or --browser/--gck.');
  if (argv.waitFile && !argv.printUrl) throw errUsage('--wait-file requires --print-url.');
  if (argv.headers !== undefined && argv.headersFile !== undefined) throw errUsage('Choose --headers-file or --headers, not both.');
  if (argv.code !== undefined && argv.printUrl) throw errUsage('--code cannot be combined with --print-url.');
  if (argv.browserUrl !== undefined && !argv.browser) {
    throw errUsage('--browser-url requires --browser.');
  }
  if (argv.browserName !== undefined && (!argv.browser || argv.browserUrl !== undefined)) {
    throw errUsage('--browser-name requires --browser and cannot be combined with --browser-url.');
  }
  if (argv.browser && (argv.headers !== undefined || argv.headersFile !== undefined || argv.code !== undefined || argv.printUrl || argv.waitFile)) {
    throw errUsage('--browser cannot be combined with --headers-file, --headers, --code, --print-url, or --wait-file.');
  }
  if (basic && gck) {
    throw errUsage('Basic and browser-session selectors are mutually exclusive; choose --basic/--password or --gck/--headers.');
  }
  if (basic && targetProfile?.auth_method === 'gck') {
    throw errUsage('This profile is configured for gck authentication; use --gck/--headers or change the profile method.');
  }
  if (gck && targetProfile?.auth_method === 'basic') {
    throw errUsage('This profile is configured for basic authentication; use --basic/--password or change the profile method.');
  }
  if (oauth && targetProfile?.auth_method && targetProfile.auth_method !== 'oauth') {
    throw errUsage(`This profile is configured for ${targetProfile.auth_method} authentication. Use --name to create a separate OAuth profile.`);
  }
}

export async function loginUsingBrowser(app, instance, argv = {}, username) {
  if (argv.browserUrl) return app.auth.loginWithBrowser(instance, { browserUrl: argv.browserUrl }, username);
  const interactive = canUsePicker(app, argv);
  const { chooseBrowser, chooseBrowserProfile } = await import('../browser-launch.js');
  const browser = await chooseBrowser({ browserName: argv.browserName, interactive });
  const browserProfile = typeof chooseBrowserProfile === 'function'
    ? await chooseBrowserProfile({
      interactive,
      defaultName: argv.name || argv.profile || 'default',
    })
    : null;
  return app.auth.loginWithBrowser(instance, {
    launch: true,
    browser,
    ...(browserProfile ? { profileDir: browserProfile.directory, profileName: browserProfile.name } : {}),
    onProgress: message => process.stderr.write(`${message}\n`),
  }, username);
}

/**
 * Pick a profile by name — interactive search picker when ambiguous and a
 * human is available, auto-selects when there's exactly one, throws when
 * none configured. A non-interactive caller (agent, pipe, --json/--get)
 * never opens a picker; it falls back to the single/default profile.
 */
export async function pickProfile(app, message, argv = {}) {
  const { search } = await import('../prompts.js');
  const profileNames = Object.keys(app.config.profiles || {});
  if (profileNames.length === 0) throw errUsage('No profiles configured. Run "jsn setup" first.');
  if (argv.name || argv.profile) {
    const selected = argv.name || argv.profile;
    if (!app.config.profiles[selected]) throw errUsage(`Profile not found: ${selected}`);
    return selected;
  }
  if (profileNames.length === 1) return profileNames[0];
  if (!canUsePicker(app, argv)) throw errUsageHint(`Which profile? ${profileNames.length} profiles are configured: ${profileNames.join(', ')}`, 'Pass --profile <name>, or jsn auth switch <name> to choose a default.');
  const choices = profileNames.map(name => ({
    name,
    value: name,
  }));
  return search({
    message,
    source: (input) => {
      const filter = (input || '').toLowerCase();
      return choices.filter(c => c.name.toLowerCase().includes(filter));
    },
  });
}

/**
 * Resolve the instance for the wizard: only an EXPLICIT source (env var or
 * a flag-provided override visible on the app session) pre-fills. The
 * config's default profile must NOT — the wizard adds an instance, so it
 * always asks otherwise.
 */
export function resolveWizardInstance(app, argv = {}) {
  // Only explicit inputs may pre-fill the wizard. The active/default profile
  // belongs to the existing connection and must not silently become the new
  // instance when setup is adding a profile.
  return process.env.SERVICENOW_INSTANCE_URL || app._overrideInstance || argv.instance || '';
}

export async function readBrowserSessionInput() {
  const stdin = process.stdin;
  console.log('Paste the complete cURL command, then press Ctrl+D:');
  if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
    const chunks = [];
    for await (const chunk of stdin) chunks.push(chunk);
    return Buffer.concat(chunks).toString();
  }

  return new Promise((resolve, reject) => {
    let pasted = '';
    const finish = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
      stdin.removeListener('error', onError);
      process.stdout.write('\n');
    };
    const onError = (err) => { finish(); reject(err); };
    const onData = (chunk) => {
      const text = chunk.toString();
      const eof = text.indexOf('\x04');
      if (eof !== -1) {
        pasted += text.slice(0, eof);
        finish();
        resolve(pasted);
      } else if (text.includes('\x03')) {
        finish();
        reject(new Error('Browser session input cancelled'));
      } else {
        pasted += text;
      }
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
    stdin.on('error', onError);
  });
}

/** Read captured session data without putting it in argv or printing a prompt. */
async function readBrowserSessionFile(file) {
  let content;
  if (file === '-') {
    if (process.stdin.isTTY) throw errUsageHint('--headers-file - requires piped or redirected input.', 'Pipe captured headers into this command, or pass a file path.');
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    content = Buffer.concat(chunks).toString('utf8');
  } else {
    try { content = await readFile(file, 'utf8'); }
    catch { throw errUsageHint('Could not read browser-session input file.', 'Check the --headers-file path and file permissions.'); }
  }
  if (!content.trim()) throw errUsage('Browser-session input is empty. Supply captured headers or a cURL request.');
  return content;
}

/** Collect human answers, then call the same login operation as auth login. */
export async function loginWizard(app, argv = {}, { concise = false } = {}) {
  // Before the first question: a host without a usable keyring used to accept
  // every answer, complete the network login, and only then refuse to store
  // the credential.
  await ensureCredentialStorage(app, argv);
  const { input, select, confirm, password } = await import('../prompts.js');
  const explicitInstance = resolveWizardInstance(app, argv);
  const instance = resolveInstanceArg(explicitInstance || await input({
    message: 'ServiceNow instance name or URL:',
    validate: value => value.trim() ? true : 'An instance is required',
  }), app.config);
  const name = argv.name || await input({
    message: 'Profile name:', default: suggestedProfileName(instance),
    validate: value => !value.trim() ? 'A profile name is required'
      : app.config.profiles?.[value.trim()] ? 'That profile already exists; choose another name or sign in again.' : true,
  });
  const method = argv.browser ? 'browser' : argv.basic || argv.password ? 'basic' : await select({
    message: 'Authentication method:',
    choices: [
      { name: 'Browser — sign in on this computer', value: 'browser' },
      { name: 'OAuth — authorization code', value: 'oauth' },
      { name: 'Basic — username and password', value: 'basic' },
    ],
  });
  const request = { ...argv, profile: undefined, instance, name: name.trim(), _storageChecked: true };
  if (method === 'browser') request.browser = true;
  if (method === 'oauth') request.oauth = true;
  const settings = await chooseConnectionPreferences(app.config, profileSettingValues(argv), { confirm });
  if (method === 'basic') {
    request.basic = true;
    const username = await input({ message: 'Username:', validate: value => value.trim() ? true : 'A username is required' });
    request._basicCredentials = { username: username.trim(), password: await password({ message: 'Password:' }) };
  }
  request['read-only'] = settings.read_only;
  request['skip-confirmations'] = settings.skip_confirmations;
  request['include-counts'] = settings.include_counts;
  request.makeDefault = argv.makeDefault ?? (Object.keys(app.config.profiles || {}).length === 0 && !app.config.defaultProfile
    ? true : await confirm({ message: 'Use this profile by default?', default: !app.config.defaultProfile }));
  const result = await loginProfile(request, app, { concise });
  if (result.authenticated && !concise) {
    process.stdout.write(`Connection preset: ${settings.read_only ? 'read-only' : 'writes allowed'} · deletes ${settings.skip_confirmations ? 'without confirmation' : 'ask first'} · totals ${settings.include_counts ? 'on' : 'off'}\nChange with: jsn auth modify ${result.profile} --read-only\n`);
  }
  return { instanceURL: instance, profileName: result.profile, loggedIn: result.authenticated };
}

// Say which side failed, so a sleeping or failing instance is not read as a wrong password.
function basicCheckError(instanceURL, error) {
  if (isTerminalAuthError(error)) return error;
  if (error?.code === CodeAuth) return errAuthHint(`${instanceURL} refused the sign-in. Nothing was saved.`, 'Check the username and password, and that the account is active, not locked out and allowed to use Basic auth, then run jsn auth login --basic again.');
  return new AppError(error instanceof AppError ? error.code : CodeAPI, `Could not check the password on ${instanceURL}: ${String(error?.message || error).replace(/\.$/, '')}. Nothing was saved.`,
    error?.hint || 'Check that the instance is awake and reachable, then run jsn auth login --basic again.', error?.status || 0, error);
}

function suggestedProfileName(instance) {
  return instance.replace(/https?:\/\//, '').replace(/\.service-now\.com.*/, '').replace(/[^a-zA-Z0-9]/g, '-');
}

/**
 * gh-faithful login target picker: existing profiles plus an "add a new
 * instance" row. Typing filters profiles; picking the ＋ row uses what you
 * typed (or prompts for it).
 *
 * Returns { addNew: true, instanceName } or { addNew: false, name }.
 */
async function pickLoginTarget(app) {
  const { search, input } = await import('../prompts.js');
  const ADD_NEW = '__add_new__';
  const profileNames = Object.keys(app.config.profiles || {});
  let lastInput = '';
  const selected = await search({
    message: 'Log in to which instance?',
    source: (term) => {
      const filter = (term || '').toLowerCase();
      lastInput = term || '';
      const profiles = profileNames
        .filter((name) => {
          const label = `${name} — ${app.config.profiles[name].instance_url} ${app.config.profiles[name].username || ''}`.toLowerCase();
          return !filter || label.includes(filter);
        })
        .map((name) => ({
          name: `${name} — ${app.config.profiles[name].instance_url} (${app.config.profiles[name].username || 'account not recorded'})`,
          value: name,
        }));
      const addLabel = filter
        ? `＋ Add "${term.trim()}" as a new instance`
        : '＋ Add a new instance';
      return [{ name: addLabel, value: ADD_NEW }, ...profiles];
    },
  });
  if (selected === ADD_NEW) {
    const typed = lastInput.trim();
    if (typed) return { addNew: true, instanceName: typed };
    const name = await input({
      message: 'ServiceNow instance name or URL (e.g. dev12345):',
      validate: (v) => (v.trim() ? true : 'Instance name or URL is required'),
    });
    return { addNew: true, instanceName: name.trim() };
  }
  return { addNew: false, name: selected };
}

/** Per-profile configurable flags (extensible — any boolean on the profile). */
const PROFILE_FLAGS = [
  { name: 'Read-only (blocks mutation commands)', value: 'read_only', icon: '🔒' },
  { name: 'Confirm before deleting records', value: 'skip_confirmations', icon: '⚡' },
  { name: 'Include result totals on list commands', value: 'include_counts', icon: '🔢' },
];

/**
 * Modify a profile: toggle a boolean flag, or set/clear the domain.
 * Interactive picker when no flag passed; testable via argv.flag/argv.domain.
 */
export async function modifyProfile(app, argv = {}) {
  argv = profileSettingValues(argv);
  const name = argv.name || argv.profile || await pickProfile(app, 'Modify which profile?', argv);
  const profile = app.config.profiles?.[name];
  if (!profile) throw new Error(`Profile not found: ${name}`);
  if (argv.reauth !== undefined && !['auto', 'confirm', 'never'].includes(argv.reauth)) {
    throw errUsage('--reauth must be auto, confirm, or never.');
  }
  const explicitSettings = ['read-only', 'skip-confirmations', 'include-counts', 'reauth', 'ai-access'].some(flag => argv[flag] !== undefined);
  if (explicitSettings) {
    if (argv.domain !== undefined) throw errUsage('Set profile preferences and domain separately.');
    const aiLevel = argv['ai-access'] !== undefined ? normalizeAiAccess(argv['ai-access']) : null;
    if (argv['ai-access'] !== undefined && !aiLevel) throw errUsage('--ai-access must be AI:0, AI:R, AI:W, or AI:X.');
    const base = aiLevel ? { ...profile, ...aiAccessDefaults(aiLevel) } : { ...profile };
    const updated = await configureProfileOptions(base, argv);
    if (aiLevel) updated.ai_access = aiLevel;
    if (argv.reauth !== undefined) updated.reauth = argv.reauth;
    const aiRank = { 'AI:0': 0, 'AI:R': 1, 'AI:W': 2, 'AI:X': 3 };
    const currentAi = normalizeAiAccess(profile.ai_access);
    const looseningAi = Boolean(aiLevel && currentAi && aiRank[aiLevel] > aiRank[currentAi]);
    const looseningReadOnly = profile.read_only === true && updated.read_only !== true;
    if ((looseningAi || looseningReadOnly) && !process.stdin.isTTY) {
      throw errUsageHint(
        'Loosening profile access (--ai-access or --no-read-only) requires an interactive terminal.',
        'Ask a person to run this command in an interactive terminal.',
      );
    }
    app.config.profiles[name] = updated;
    await saveConfig(app.config);
    app.ok({ profile: name, read_only: updated.read_only === true, confirm_deletes: updated.skip_confirmations !== true, include_counts: updated.include_counts !== false,
      ...(updated.ai_access ? { ai_access: updated.ai_access } : {}),
      ...(argv.reauth !== undefined ? { reauth: updated.reauth } : {}) },
      { summary: `Settings saved for ${name}` });
    return;
  }

  // Domain setting path: --domain <name|sys_id|clear>
  if (argv.domain !== undefined) {
    if (!profile.domain_separation) {
      throw new Error(`Domain separation is not installed on ${profile.instance_url} — no domain to configure.`);
    }
    if (argv.domain === 'clear' || argv.domain === 'none' || argv.domain === '') {
      profile.domain = '';
      await saveConfig(app.config);
      app.ok({ profile: name, domain: '' }, { summary: `Domain cleared for ${name}` });
      return;
    }
    const { isDomainSeparationInstalled } = await import('./domains.js');
    const sdk = app.getSDKForProfile
      ? app.getSDKForProfile(profile.instance_url, { profileName: name, profile, authMethod: profile.auth_method, username: profile.username })
      : app.sdk;
    if (!(await isDomainSeparationInstalled({ sdk }))) {
      throw new Error(`Domain separation is not installed on ${profile.instance_url}`);
    }
    const { resolveDomainSysId } = await import('./domains.js');
    const sysID = await resolveDomainSysId({ sdk }, argv.domain);
    profile.domain = sysID;
    await saveConfig(app.config);
    app.ok({ profile: name, domain: sysID }, { summary: `Domain set for ${name}` });
    return;
  }

  let flag = argv.flag;
  let picked = false;
  if (!flag) {
    if (!canUsePicker(app, argv)) throw errUsageHint('Specify the settings to change when noninteractive.', 'Use --read-only, --no-include-counts, or --confirm-deletes.');
    const { select } = await import('../prompts.js');
    const choices = PROFILE_FLAGS.map(f => ({
      name: `${f.icon} ${f.name}: ${(f.value === 'include_counts' ? profile[f.value] !== false : f.value === 'skip_confirmations' ? !profile[f.value] : profile[f.value]) ? 'on' : 'off'}`,
      value: f.value,
    }));
    if (profile.domain_separation) {
      choices.push({
        name: `🌐 Domain: ${profile.domain ? 'set' : 'not set'}`,
        value: 'domain',
      });
    }
    const sdk = app.getSDKForProfile
      ? app.getSDKForProfile(profile.instance_url, { profileName: name, profile, authMethod: profile.auth_method, username: profile.username })
      : app.sdk;
    flag = await select({
      message: `Modify ${name} (${profile.instance_url})`,
      choices,
    });
    picked = true;
    if (flag === 'domain') {
      const domainsMod = await import('./domains.js');
      const installed = await domainsMod.isDomainSeparationInstalled({ sdk });
      if (!installed) {
        throw new Error(`Domain separation is not installed on ${profile.instance_url}`);
      }
      const { confirm } = await import('../prompts.js');
      const clear = profile.domain
        ? await confirm({ message: `Domain is set. Clear it?`, default: false })
        : false;
      if (clear) {
        profile.domain = '';
        await saveConfig(app.config);
        app.ok({ profile: name, domain: '' }, { summary: `Domain cleared for ${name}` });
        return;
      }
      const sysID = await domainsMod.pickDomain({ ...app, sdk });
      if (sysID) {
        profile.domain = sysID;
        await saveConfig(app.config);
        app.ok({ profile: name, domain: sysID }, { summary: `Domain set for ${name}` });
      }
      return;
    }
  }

  if (picked) {
    const setting = { read_only: 'read-only', skip_confirmations: 'confirm-deletes', include_counts: 'include-counts' }[flag];
    const { confirm } = await import('../prompts.js');
    const value = await confirm({
      message: { read_only: 'Read-only profile (blocks mutation commands)?', skip_confirmations: 'Confirm before deleting records?', include_counts: 'Include result totals on list commands?' }[flag],
      default: flag === 'skip_confirmations' ? !profile[flag] : flag === 'include_counts' ? profile[flag] !== false : !!profile[flag],
    });
    return modifyProfile(app, { name, [setting]: value });
  }

  profile[flag] = flag === 'include_counts' ? profile[flag] === false : !profile[flag];
  await saveConfig(app.config);
  app.ok({ profile: name, [flag]: profile[flag] },
    { summary: `${flag} is now ${profile[flag] ? 'ON' : 'off'} for ${name}` });
}

/**
 * Delete an instance entry and its stored credentials (shared by the
 * `auth remove` subcommand and the `jsn setup` hub).
 */
export async function removeProfile(app, name) {
  if (!app.config.profiles[name]) {
    throw new Error(`Profile not found: ${name}`);
  }
  const profile = app.config.profiles[name];
  const instance = profile.instance_url;
  const otherBareProfiles = Object.entries(app.config.profiles)
    .filter(([profileName, other]) => profileName !== name
      && other.instance_url === instance
      && !other.username)
    .length;
  delete app.config.profiles[name];
  if (app.config.defaultProfile === name) app.config.defaultProfile = '';
  if (app.config.activeProfile === name) app.config.activeProfile = '';
  saveConfig(app.config);
  syncSession(app);

  // Delete only this profile's credential identity. Other profiles may share
  // the instance URL but must retain their separate credentials.
  if (instance && (profile.username || otherBareProfiles === 0)) {
    app.auth.logout(instance, profile.username || null, name);
  }

  app.ok({ removed: name }, { summary: `Removed profile: ${name}` });
}

/** Bare credentials are safe to clear only when their target is identifiable. */
function canLogoutBareProfile(app, instance, target, explicitlySelected) {
  if (target?.username) return true;
  const sameInstance = Object.entries(app.config.profiles || {})
    .filter(([, profile]) => profile.instance_url === instance);
  if (explicitlySelected) {
    return sameInstance.filter(([, profile]) => !profile.username).length === 1;
  }
  return sameInstance.length <= 1;
}

export async function loginProfile(argv, app, { concise = false } = {}) {
  argv = profileSettingValues(argv);
  validateLoginSelectors(argv);
  if (argv.name !== undefined) {
    if (!argv.name.trim()) throw errUsage('--name requires a nonempty profile name.');
    if (argv.profile) throw errUsage('Use --profile to reconnect or --name to create a profile, not both.');
    if (app.config.profiles?.[argv.name]) throw errUsage(`Profile "${argv.name}" already exists. Reconnect with --profile or choose another --name.`);
  }
  let instanceURL;
  let selectedProfileName = argv.profile || (argv.instance && app.config.profiles?.[argv.instance] ? argv.instance : null);
  if (argv.profile) {
    const namedProfile = app.config.profiles?.[argv.profile];
    if (!namedProfile?.instance_url) {
      throw errUsage(`Profile "${argv.profile}" is not configured.`);
    }
    // An explicit profile is authoritative, including in an
    // interactive terminal. Never let the picker retarget it.
    instanceURL = normalizeInstanceURL(namedProfile.instance_url);
  } else if (argv.instance) {
    instanceURL = resolveInstanceArg(argv.instance, app.config);
  } else if (canUsePicker(app, argv)) {
    // gh-faithful: interactive terminals always get a picker —
    // existing profiles plus "＋ Add a new instance". Zero profiles
    // goes straight to the setup wizard.
    const profileNames = Object.keys(app.config.profiles || {});
    if (profileNames.length === 0) {
      return loginWizard(app, argv);
    }
    const target = await pickLoginTarget(app);
    if (target.addNew) {
      return loginWizard(app, { ...argv, instance: resolveInstanceArg(target.instanceName, app.config) });
    } else {
      instanceURL = normalizeInstanceURL(app.config.profiles[target.name].instance_url);
      selectedProfileName = target.name;
    }
  } else {
    instanceURL = getEffectiveInstance(app.config);
    if (!instanceURL) {
      throw errUsage(`Instance URL required.

Examples:
  jsn auth login https://dev12345.service-now.com
  jsn auth login dev373698
  jsn auth login --basic https://example.service-now.com

Find your instance URL in your browser's address bar when logged into ServiceNow.`);
    }
  }

  // A profile name selects an account; it does not approve a project-supplied
  // replacement origin. Only a literal destination (also supplied by setup's
  // destination prompt) may authorize a new global trust binding.
  const literalDestination = !argv.profile && argv.instance && !app.config.profiles?.[argv.instance];
  const trustedProfiles = app.config.credentialTrust?.profiles;
  if (trustedProfiles && !literalDestination) {
    const trustedOrigin = selectedProfileName ? trustedProfiles[selectedProfileName]?.instance_url : app.config.credentialTrust.origin;
    if (!trustedOrigin || normalizeInstanceURL(trustedOrigin) !== normalizeInstanceURL(instanceURL)) {
      throw errUsage('Project login destination is not globally trusted. Approve it explicitly with auth login <URL>.');
    }
  }

  const matchingProfiles = Object.entries(app.config.profiles || {})
    .filter(([, profile]) => normalizeInstanceURL(profile.instance_url) === instanceURL);
  if (!selectedProfileName && !argv.name && matchingProfiles.length > 1) {
    throw errUsage('Multiple profiles use this instance. Choose the account with: jsn auth login --profile <name>');
  }
  const target = argv.name ? { name: argv.name, profile: null }
    : resolveTargetProfile({ ...argv, profile: selectedProfileName }, app.config, instanceURL);
  const savedTarget = trustedProfiles?.[target.name];
  const targetProfile = trustedProfiles
    ? savedTarget && normalizeInstanceURL(savedTarget.instance_url) === normalizeInstanceURL(instanceURL) ? savedTarget : null
    : target.profile;
  validateLoginSelectors(argv, targetProfile);
  let targetUsername = targetProfile?.username || '';
  const methodConfig = { profiles: argv.name ? {} : trustedProfiles || app.config.profiles };
  const useBasic = shouldUseBasicAuth(argv, methodConfig, instanceURL, targetProfile);
  const useGck = shouldUseGckAuth(argv, methodConfig, instanceURL, targetProfile);
  const interactive = canUsePicker(app, argv);
  const capturedHeaders = argv.headers !== undefined || argv.headersFile !== undefined;
  if (useGck && !argv.browser && !capturedHeaders && !interactive) {
    throw errUsage('Browser sign-in needs a human. Pass --browser to explicitly open a login window, or supply a captured session with --headers-file <path|->.');
  }
  if (!useGck && !useBasic && !argv.printUrl && !argv.code && !interactive) {
    throw errUsage('OAuth login requires --print-url followed by --code <code> when noninteractive.');
  }
  const preliminary = argv.printUrl && !argv.waitFile;
  const explicitPreferences = ['read-only', 'skip-confirmations', 'include-counts'].every(flag => typeof argv[flag] === 'boolean');
  const preferenceProfile = trustedProfiles ? trustedProfiles[target.name] || {} : targetProfile || {};
  const preferences = !targetProfile && interactive && !preliminary && !explicitPreferences
    ? await chooseConnectionPreferences(app.config, argv, { confirm: (await import('../prompts.js')).confirm })
    : await configureProfileOptions({ ...preferenceProfile, ...connectionPreferences(app.config, preferenceProfile, argv) }, argv);
  let setDefault = argv.makeDefault === true;
  if (!targetProfile && argv.makeDefault === undefined && interactive && !preliminary) {
    const { confirm } = await import('../prompts.js');
    setDefault = await confirm({ message: 'Use this profile by default?', default: !app.config.defaultProfile });
  }
  // Non-interactive logins fail here — after cheap argument and destination
  // validation, before any network authentication, and only when the run will
  // actually store a credential — so the host's storage limits surface first.
  if (!argv._storageChecked && !preliminary) {
    // Transport policy first (process-level, no network), then storage: both
    // must hold before a credential is sent anywhere.
    assertCredentialTransport(instanceURL);
    await ensureCredentialStorage(app, argv);
  }
  // --basic (with --password as a compatibility alias): authenticate
  // with basic auth from env vars and persist it for this profile.
  let verifiedUser;
  if (useGck) {
    const credentials = (argv.browser || (!argv.gck && !capturedHeaders))
      ? await loginUsingBrowser(app, instanceURL, argv, targetUsername || null)
      : await app.auth.loginWithGck(instanceURL, argv.headersFile !== undefined ? await readBrowserSessionFile(argv.headersFile) : argv.headers || await readBrowserSessionInput(), targetUsername || null);
    targetUsername = credentials?.username || targetUsername;
  } else if (useBasic) {
    // Check the password with the credentials in hand; loginWithPassword stores them only after this resolves.
    const verify = async creds => {
      app.sdk = app.getSDKForProfile(instanceURL, { authMethod: 'basic', username: creds.username, profileName: target.name ?? null, profile: targetProfile, credentials: creds });
      try {
        verifiedUser = await app.sdk.getCurrentUser({ touchLastSeen: false });
        if (!verifiedUser?.user_name) throw new Error('the instance did not return the signed-in user');
      } catch (error) { throw basicCheckError(instanceURL, error); }
    };
    let credentials;
    try {
      credentials = await app.auth.loginWithPassword(instanceURL, targetUsername || null, argv._basicCredentials, verify);
    } catch (error) {
      if (!interactive || argv._basicCredentials || error.code !== 'auth_error') throw error;
      const { input, password } = await import('../prompts.js');
      const username = targetUsername || await input({ message: 'Username:', validate: value => value.trim() ? true : 'A username is required' });
      credentials = await app.auth.loginWithPassword(instanceURL, targetUsername || null, {
        username, password: await password({ message: 'Password:' }),
      }, verify);
    }
    // A new profile has no configured username yet. The auth
    // manager saves env/stored credentials under creds.username;
    // carry that identity into verification and profile creation.
    targetUsername = credentials?.username || targetUsername;
  }
  // --print-url with --wait-file: print URL and wait for code file
  else if (argv.printUrl && argv.waitFile) {
    await app.auth.buildAuthURL(instanceURL, argv.waitFile, targetUsername || null);
  }
  // --print-url: just print the URL and exit
  else if (argv.printUrl) {
    const authURL = app.auth.buildAuthURL(instanceURL, undefined, targetUsername || null);
    const result = { authorization_url: authURL, instance: instanceURL, profile: target.name || undefined };
    const targetFlag = argv.name ? `--name ${quoteShellArg(argv.name)}` : target.name ? `--profile ${quoteShellArg(target.name)}` : '';
    const settingsFlags = ['read-only', 'skip-confirmations', 'include-counts']
      .filter(flag => argv[flag] !== undefined).map(flag => `--${argv[flag] ? '' : 'no-'}${flag}`);
    if (argv.makeDefault !== undefined) settingsFlags.push(`--${argv.makeDefault ? '' : 'no-'}make-default`);
    app.ok(result, {
      summary: 'Open the authorization URL, then complete login with the returned code.',
      breadcrumbs: [{ action: 'Complete login', cmd: ['jsn auth login', quoteShellArg(instanceURL), targetFlag, '--code <code>', ...settingsFlags].filter(Boolean).join(' '), description: 'Keep the same profile name and settings when exchanging the code' }],
    });
    return result;
  }
  // --code: exchange the provided authorization code directly
  else if (argv.code) {
    await app.auth.loginWithCode(instanceURL, argv.code, targetUsername || null);
  } else {
    // Interactive: full OAuth flow with browser + prompt
    await app.auth.login(instanceURL, targetUsername || null);
  }

  // Verify auth by fetching current user; Basic was checked before it was stored.
  let username = (useBasic && verifiedUser?.user_name) || '';
  if (!useBasic) {
    try {
      const activeName = app.config.activeProfile || app.config.defaultProfile;
      const activeProfile = app.config.profiles?.[activeName];
      const activeInstance = app.getEffectiveInstance?.() || activeProfile?.instance_url || '';
      const activeUsername = activeProfile?.username || '';
      const activeMethod = activeProfile?.auth_method || '';
      const targetMethod = useGck ? 'gck' : 'oauth';
      const targetDiffers = instanceURL !== activeInstance
        || targetUsername !== activeUsername
        || targetMethod !== activeMethod;
      if (!app.sdk || targetDiffers) {
        app.sdk = app.getSDKForProfile
          ? app.getSDKForProfile(instanceURL, {
            authMethod: targetMethod,
            username: targetUsername,
            profileName: target.name ?? null,
            profile: targetProfile,
          })
          : app.sdk;
      }
      const user = await app.sdk.getCurrentUser();
      username = user?.user_name || user?.name || '';
    } catch {
      // Non-fatal — token is saved, just couldn't verify
    }
  }

  // Basic/GCK auth establishes the target identity before the
  // profile exists; preserve it when verification is unavailable.
  username = username || targetUsername;

  const commandAudience = await detectCommandAudience(app.sdk, username, instanceURL);

  // Save to profiles — deduplicate by instance URL
  if (!app.config.profiles) {
    app.config.profiles = {};
  }

  // Preserve an explicitly selected profile even when another profile
  // shares the same instance URL.
  let profileName = target.name;
  if (!profileName) {
    for (const [existingName, existingProfile] of Object.entries(app.config.profiles)) {
      if (existingProfile.instance_url === instanceURL) {
        profileName = existingName;
        break;
      }
    }
  }

  // If no existing profile found, generate a name from the URL
  if (!profileName) {
    profileName = suggestedProfileName(instanceURL);
  }

  app.config.profiles[profileName] = {
    ...(trustedProfiles ? trustedProfiles[profileName] || {} : app.config.profiles[profileName] || {}),
    instance_url: instanceURL,
    auth_method: useGck ? 'gck' : useBasic ? 'basic' : 'oauth',
    username: username || undefined,
    read_only: preferences.read_only,
    skip_confirmations: preferences.skip_confirmations,
    include_counts: preferences.include_counts,
    ...(commandAudience ? { command_audience: commandAudience } : {}),
  };
  if (!commandAudience) delete app.config.profiles[profileName].command_audience;
  if (!targetProfile && interactive) {
    try {
      const domains = await import('./domains.js');
      const profile = app.config.profiles[profileName];
      const sdk = app.getSDKForProfile
        ? app.getSDKForProfile(instanceURL, { profileName, profile, authMethod: profile.auth_method, username: profile.username }) : app.sdk;
      profile.domain_separation = await domains.isDomainSeparationInstalled({ sdk });
      if (profile.domain_separation) {
        const { confirm } = await import('../prompts.js');
        if (await confirm({ message: 'Configure a default domain?', default: false })) profile.domain = await domains.pickDomain({ ...app, sdk });
      }
    } catch (error) {
      if (error.name === 'PromptCancelled') throw error;
      // Capability discovery remains best-effort, as in setup.
    }
  }

  // Re-save OAuth credentials with username now that we have it,
  // so they're keyed by <user>@<instance> for per-user isolation.
  // The legacy bare-instance key is cleaned up behind the
  // AuthManager seam (credential-store internals don't leak here).
  if (!useBasic && username) {
    app.auth.migrateLegacyCredential?.(instanceURL, username);
  }

  if (setDefault) {
    app.config.instanceURL = instanceURL;
    app.config.defaultProfile = profileName;
    app.config.activeProfile = profileName;
  }

  const { saveConfig } = await import('../config.js');
  saveConfig(app.config, { approvedProfile: profileName, approveDefault: setDefault });
  syncSession(app);

  // A saved default session domain is applied here, after the credential is
  // stored, and read back before the command reports success. Only a browser
  // session can switch the server-side domain; every other method is reported
  // instead of being described as if it switched anything.
  const savedSettings = app.config.profiles[profileName];
  let defaultSessionDomain = { status: 'none' };
  if (savedSettings.session_domain) {
    try {
      const { applyDefaultSessionDomain } = await import('./domains.js');
      const sdk = app.getSDKForProfile
        ? app.getSDKForProfile(instanceURL, {
          profileName, profile: savedSettings, authMethod: savedSettings.auth_method, username: savedSettings.username,
        })
        : app.sdk;
      defaultSessionDomain = await applyDefaultSessionDomain({ sdk }, {
        profile: savedSettings, authMethod: savedSettings.auth_method,
      });
    } catch (error) {
      error.message = `${error.message} The credential was stored; run "jsn domains default-clear" to log in without a default session domain.`;
      throw error;
    }
  }

  const result = {
    authenticated: true,
    instance: instanceURL,
    username: username || undefined,
    profile: profileName,
    default: setDefault || undefined,
  };
  if (defaultSessionDomain?.status !== 'none') result.session_domain = defaultSessionDomain;
  let summary = username
    ? `✓ Authenticated to ${instanceURL} as ${username} (profile: ${profileName})`
    : `✓ Authenticated to ${instanceURL} (profile: ${profileName})`;
  if (defaultSessionDomain.status === 'applied') {
    const current = defaultSessionDomain.session_domain;
    summary += `\nSession domain: ${current.displayValue || current.value}`;
  } else if (defaultSessionDomain.status === 'unsupported') {
    summary += `\n${defaultSessionDomain.message}`;
  }
  const settings = app.config.profiles[profileName];
  const breadcrumbs = !targetProfile ? [
    {
      action: 'Verify this profile', cmd: `jsn --profile ${quoteShellArg(profileName)} auth status`,
      description: 'Check the account and connection for this profile',
    },
    {
      action: 'Profile settings', cmd: `jsn auth modify ${quoteShellArg(profileName)}`,
      description: `${settings.read_only ? 'read-only' : 'writes allowed'}; ${settings.skip_confirmations ? 'delete confirmations off' : 'confirm deletes'}; counts ${settings.include_counts === false ? 'off' : 'on'}`,
    },
    {
      action: 'New profile flags', cmd: 'jsn auth login <instance> --read-only --no-include-counts',
      description: 'Set these at login; --skip-confirmations disables delete prompts',
    },
  ] : [];
  if (concise && canUsePicker(app, argv)) {
    const next = setDefault ? 'jsn incidents list' : `jsn --profile ${quoteShellArg(profileName)} incidents list`;
    app.ok(result, { summary: `${summary}\nNext: ${next}`, breadcrumbs: [] });
  } else {
    app.ok(result, { summary, breadcrumbs });
  }
  return result;
}

export async function logoutProfile(argv, app) {
  if (!argv.instance && !argv.profile && canUsePicker(app, argv)) {
    argv = { ...argv, profile: await pickProfile(app, 'Sign out of which profile?', argv) };
  }
  let instanceURL;
  if (argv.profile) {
    instanceURL = app.config.profiles?.[argv.profile]?.instance_url;
    if (!instanceURL) throw errUsage(`Profile not found: ${argv.profile}`);
  } else if (argv.instance) {
    instanceURL = resolveInstanceArg(argv.instance, app.config);
  } else {
    instanceURL = getEffectiveInstance(app.config);
    if (!instanceURL) {
      throw errUsage(`No instance specified.

Examples:
  jsn auth logout
  jsn auth logout https://dev12345.service-now.com`);
    }
  }
  const target = resolveTargetProfile(argv, app.config, instanceURL);
  const username = target.profile?.username ?? null;
  if (!username && !canLogoutBareProfile(app, instanceURL, target.profile, !!target.name)) {
    throw errUsageHint('Cannot identify which stored credentials to clear.', 'Choose an unambiguous identity with --profile <name>.');
  }
  const selector = target.name ? `--profile ${quoteShellArg(target.name)}` : quoteShellArg(instanceURL);
  const rerun = `jsn auth logout ${selector}`;
  const warning = `Clear locally stored credentials for ${target.name ? `profile "${target.name}" at ` : ''}${instanceURL}${username ? ` (user ${username})` : ''}? You will need to authenticate again. The profile is retained; environment credentials and ServiceNow/Chrome sessions are unaffected.`;
  if (!argv.force) {
    if (!canUsePicker(app, argv)) throw errConfirmationRequired(warning, rerun);
    const { confirm } = await import('../prompts.js');
    if (!await confirm({ message: warning, default: false })) {
      app.ok({ logged_out: false, credentials_cleared: false, profile: target.name, instance: instanceURL },
        { summary: 'Logout cancelled; stored credentials were retained.' });
      return;
    }
  }
  const cleared = app.auth.logout(instanceURL, username, target.name ?? null) === true;
  const nextActions = cleared ? [
    { action: 'Authenticate again', cmd: `jsn auth login ${selector}`, description: 'Restore locally stored authentication' },
    ...(target.name ? [{ action: 'Remove retained profile', cmd: `jsn auth remove ${quoteShellArg(target.name)}`, description: 'Remove this connection if no longer needed' }] : []),
  ] : [];
  app.ok({ logged_out: cleared, credentials_cleared: cleared, profile: target.name, instance: instanceURL,
    profile_retained: !!target.name, environment_credentials_affected: false, remote_session_terminated: false,
    next_actions: nextActions }, {
    summary: cleared ? `✓ Cleared local credentials for ${target.name || instanceURL}. Profile retained; environment credentials and ServiceNow/Chrome sessions are unaffected.`
      : `No stored credentials were cleared for ${target.name || instanceURL}. Environment credentials and ServiceNow/Chrome sessions are unaffected.`,
    breadcrumbs: nextActions,
  });
}

export async function showAuthStatus(argv, app) {
  if (argv.context && !argv.profile) argv = { ...argv, profile: app.session?.profileName || app.config.activeProfile || app.config.defaultProfile };
  if (argv.context && !app.config.profiles?.[argv.profile]) throw errUsage('Select a configured profile for auth status --context.');
  const configuredDefault = app.config.profiles?.[app.config.defaultProfile];
  const defaultInstance = configuredDefault?.instance_url || app.config.instanceURL || '';

  // Check environment auth
  const envToken = process.env.SERVICENOW_OAUTH_TOKEN || '';

  const profiles = [];
  const configuredProfiles = Object.entries(app.config.profiles || {});
  const selectedProfiles = argv.profile
    ? configuredProfiles.filter(([name]) => name === argv.profile)
    : configuredProfiles;
  // Every profile below is read four or five times through local credential
  // storage. Warm them all in one secure-store launch first: on Windows each
  // read would otherwise be a PowerShell process (seconds, not milliseconds).
  app.auth.primeCredentials?.(selectedProfiles.map(([, profile]) => ({
    instance: profile.instance_url, username: profile.username,
  })));
  for (const [name, profile] of selectedProfiles) {
    const instance = profile.instance_url;
    const authOptions = { authMethod: profile.auth_method, username: profile.username, profileName: name };
    const identityOptions = { username: profile.username, authMethod: profile.auth_method };
    // One profile's storage refusal must not abort the report for the others.
    // Catch exactly credential_storage_error; anything else is still a bug.
    let storage;
    const recordStorage = (error) => {
      if (error?.code !== 'credential_storage_error') throw error;
      const classification = error.classification || 'secure_storage_unavailable';
      const status = classification === 'plaintext_requires_recovery' ? 'blocked' : 'unavailable';
      storage ||= {
        status,
        classification,
        ...(error.storageStage ? { stage: error.storageStage } : {}),
        recovery: error.recovery || `Run \`jsn auth login --profile ${name}\` to sign in again.`,
      };
      return status;
    };
    const attempt = (read, fallback) => {
      try { return read(); } catch (error) { recordStorage(error); return fallback; }
    };
    let isAuth = attempt(() => app.auth.isAuthenticatedFor(instance, identityOptions), false) === true;
    const lastSeen = attempt(() => app.auth.getLastSeen(instance, identityOptions), null);
    const authState = attempt(() => app.auth.getAuthState(instance, authOptions), null)
      || { auth_method: profile.auth_method || 'unconfigured', auth_source: 'unavailable', state: storage?.status || 'unavailable' };
    if (authState.storage) storage ||= authState.storage;
    if (storage) isAuth = false;
    const legacy = !isAuth && attempt(() => app.auth.hasLegacyCredentials(instance, identityOptions), false) ? true : undefined;
    // Keep the established status field contract: unauthenticated
    // profiles omit auth_source, except legacy credentials retain
    // their historical `legacy` marker. getAuthState remains the
    // safe metadata seam for authenticated profiles.
    const authSource = isAuth ? authState.auth_source : (legacy ? 'legacy' : undefined);

    // Try live verification through AuthManager's read-only probe seam.
    let verified = null;
    let verifiedAt = null;
    let probe;
    let runtimeContext = argv.context ? { verified: false, status: 'not_attempted' } : undefined;
    if (argv.local) {
      probe = { status: 'not_attempted', code: 'not_requested', classification: 'not_checked' };
    } else if (storage) {
      // Blocked/unavailable storage is not a connection result, and it must
      // not build an SDK or contact the instance.
      probe = {
        status: 'not_attempted', code: 'storage_blocked', classification: 'storage_blocked',
        message: 'Credential storage is blocked; the connection probe was not attempted.',
      };
    } else if (!instance) {
      probe = app.auth.probeUnavailable?.('missing_instance') || { status: 'not_attempted', code: 'missing_instance', classification: 'unavailable' };
    } else {
      try {
        const sdk = app.getSDKForProfile
          ? app.getSDKForProfile(instance, { ...authOptions, profile })
          : app.sdk || { getCurrentUser: async () => null };
        let user;
        probe = await app.auth.probeCurrentUser(instance, {
          getCurrentUser: async (options) => {
            user = await sdk.getCurrentUser(options);
            return user;
          },
        }, authOptions);
        if (probe.status === 'succeeded' && user?.user_name) {
          verified = true;
          verifiedAt = user.user_name;
          if (argv.context) {
            try {
              const { readWriteContext } = await import('../intended-context.js');
              runtimeContext = { ...await readWriteContext(sdk), verified: true };
              runtimeContext.domain.requested = profile.domain || null;
              if (runtimeContext.user.user_name !== user.user_name) throw new Error('Context account mismatch');
            } catch { runtimeContext = { verified: false, status: 'unavailable' }; }
          }
          // The same user the customization-write guard expects (SN_USERNAME when it signs in).
          const signedIn = profile.username && app.auth.signInUsername(instance, authOptions);
          if (signedIn && signedIn !== user.user_name) {
            verified = false;
            if (runtimeContext) runtimeContext = { verified: false, status: 'account_mismatch' };
            probe = {
              status: 'failed', code: 'account_mismatch', classification: 'account_mismatch',
              message: 'The session account does not match the configured profile account.',
            };
          }
        } else if (probe.status !== 'not_attempted') {
          verified = false;
        }
      } catch {
        probe = app.auth.probeUnavailable?.('sdk_construction_failed') || { status: 'not_attempted', code: 'sdk_construction_failed', classification: 'configuration_error' };
        verified = false;
      }
    }

    // Calculate days since last seen
    let daysSinceLastSeen = null;
    if (lastSeen) {
      daysSinceLastSeen = Math.floor((Date.now() / 1000 - lastSeen) / 86400);
    }

    profiles.push({
      name,
      ...(runtimeContext ? { context: runtimeContext } : {}),
      instance,
      username: profile.username || undefined,
      active: name === (app.session?.profileName || app.config.activeProfile || app.config.defaultProfile),
      authenticated: isAuth,
      legacy,
      auth_source: authSource,
      verified,
      verified_as: verifiedAt || undefined,
      last_seen: lastSeen || undefined,
      days_since_last_seen: daysSinceLastSeen,
      stale: daysSinceLastSeen > 7,
      default: name === app.config.defaultProfile,
      read_only: profile.read_only || false,
      ...(profile.ai_access ? { ai_access: profile.ai_access } : {}),
      credential_store: profile.credential_store || 'keyring',
      skip_confirmations: profile.skip_confirmations || false,
      include_counts: profile.include_counts !== false,
      diagnostics: {
        auth_method: authState.auth_method,
        auth_source: authState.auth_source,
        state: authState.state,
        probe,
      },
      ...(storage ? { storage } : {}),
    });
  }

  // The global flag describes the selected profile; a storage refusal there
  // is reported, not thrown, so the report still includes every profile.
  let authenticated = false;
  try { authenticated = app.auth.isAuthenticated() === true; } catch (error) {
    if (error?.code !== 'credential_storage_error') throw error;
  }

  const result = {
    default_instance: defaultInstance,
    authenticated,
    environment_auth: envToken ? true : undefined,
    profiles,
  };

  const summary = `${profiles.length} ${profiles.length === 1 ? 'profile' : 'profiles'}`;
  // Ship the styled view as _formatted (see renderAuthStatus); the
  // OutputWriter prints it verbatim and suppresses the summary.
  result._formatted = renderAuthStatus(result, summary, { details: argv.details === true || argv.context === true });
  if (argv.context) result._formatted += profiles.map(p => {
    const c = p.context;
    return `\n${p.name}: ${c?.verified ? `user ${c.user.user_name}; scope ${c.scope}; update set ${c.update_set.name} (${c.update_set.sys_id}); domain unverified${c.domain.requested ? `, requested ${c.domain.requested}` : ''}` : `context ${c?.status || 'unavailable'}`}`;
  }).join('');
  if (!argv.details && !argv.context) {
    delete result.default_instance;
    result.profiles = profiles.map(({ instance: _instance, username: _username, verified_as: _verifiedAs, ...visible }) => visible);
  }
  app.ok(result, {
    summary,
    breadcrumbs: [
      { action: 'Switch profile', cmd: 'jsn auth switch <name>', description: 'Choose the default profile' },
      { action: 'Renew session', cmd: 'jsn auth refresh --profile <name>', description: 'Refresh OAuth or sign in again in a browser' },
      { action: 'Change settings', cmd: 'jsn auth modify --profile <name>', description: 'Read-only access, delete confirmations, and counts' },
    ],
  });

  // Warn about legacy credentials that need re-authentication
  const legacyProfiles = profiles.filter(p => p.legacy);
  if (legacyProfiles.length > 0) {
    process.stderr.write(
      '\n⚠️  This release changed how credentials are stored.\n' +
      '   Some profiles still use the old format.\n' +
      '   Run the following to re-authenticate:\n'
    );
    for (const p of legacyProfiles) {
      process.stderr.write(`     jsn auth login ${p.name}\n`);
    }
    process.stderr.write('\n');
  }
}

export async function refreshProfile(argv, app) {
  let instanceURL;
  if (argv.profile) {
    instanceURL = app.config.profiles?.[argv.profile]?.instance_url;
    if (!instanceURL) throw errUsage(`Profile not found: ${argv.profile}`);
  } else if (argv.instance) {
    instanceURL = resolveInstanceArg(argv.instance, app.config);
  } else {
    instanceURL = getEffectiveInstance(app.config);
    if (!instanceURL) {
      throw errUsage(`No instance specified and no default configured.

Examples:
  jsn auth refresh
  jsn auth refresh https://dev12345.service-now.com
  jsn auth refresh dev12345`);
    }
  }

  const target = resolveTargetProfile(argv, app.config, instanceURL);
  const targetProfile = target.profile;
  const browser = argv.browser || (targetProfile?.auth_method === 'gck'
    && argv.headers === undefined && argv.headersFile === undefined && canUsePicker(app, argv));
  validateLoginSelectors({ ...argv, browser }, targetProfile);
  if (targetProfile?.auth_method !== 'gck' && (argv.headersFile !== undefined || argv.headers !== undefined || argv.browser)) {
    throw errUsage('Browser-session input requires a browser-session profile. Select it with --profile, or add a separate connection with auth login --name <name>.');
  }
  if (targetProfile?.auth_method === 'gck') {
    return loginProfile({
      ...argv, instance: instanceURL, profile: target.name,
      browser,
    }, app);
  }
  const targetAuthOptions = {
    authMethod: targetProfile ? targetProfile.auth_method : 'oauth',
    username: targetProfile?.username,
    profileName: target.name ?? null,
  };
  const creds = await app.auth.getCredentialsFor(
    instanceURL,
    targetProfile?.username,
    { ...targetAuthOptions, refresh: false }
  );
  const refreshed = await app.auth.refreshToken(instanceURL, creds, targetProfile?.username ?? null, target.name ?? null);

  // Re-probe domain separation on refresh so the capability flag
  // stays in sync if the plugin was installed/removed since setup.
  try {
    const { isDomainSeparationInstalled } = await import('./domains.js');
    const sdk = app.getSDKForProfile
      ? app.getSDKForProfile(instanceURL, {
        ...targetAuthOptions,
        profileName: target.name ?? null,
        profile: targetProfile,
      })
      : app.sdk;
    const hasDS = await isDomainSeparationInstalled({ sdk });
    const name = target.name || app.config.activeProfile || app.config.defaultProfile;
    if (name && app.config.profiles[name] && app.config.profiles[name].instance_url === instanceURL) {
      app.config.profiles[name].domain_separation = hasDS;

      await saveConfig(app.config);
    }
  } catch {
    // Non-fatal — capability probe is best-effort
  }

  const audienceName = target.name || app.config.activeProfile || app.config.defaultProfile;
  const audienceProfile = app.config.profiles?.[audienceName];
  if (audienceProfile?.instance_url === instanceURL) {
    const sdk = app.getSDKForProfile
      ? app.getSDKForProfile(instanceURL, { ...targetAuthOptions, profileName: audienceName, profile: audienceProfile }) : app.sdk;
    audienceProfile.command_audience = await detectCommandAudience(sdk, audienceProfile.username, instanceURL);
    await saveConfig(app.config);
  }

  // A saved default session domain is applied by browser-session
  // reauthentication (loginProfile). An OAuth token refresh cannot switch the
  // server session, so report that instead of implying it did.
  const refreshedProfile = app.config.profiles?.[audienceName] || targetProfile;
  const sessionDomain = refreshedProfile?.session_domain
    ? {
      status: 'unsupported',
      domain: refreshedProfile.session_domain,
      message: `Default session domain ${refreshedProfile.session_domain} was not applied: a token refresh does not switch the server-side session domain. Reauthenticate with a browser-session profile to apply it.`,
    }
    : undefined;

  app.ok({
    refreshed: true,
    instance: instanceURL,
    expires_at: refreshed.expires_at,
    ...(sessionDomain ? { session_domain: sessionDomain } : {}),
  }, {
    summary: sessionDomain
      ? `✓ Token refreshed for ${instanceURL}\n${sessionDomain.message}`
      : `✓ Token refreshed for ${instanceURL}`,
  });
}

export async function switchProfile(argv, app) {
  const name = argv.name || argv.profile || await pickProfile(app, 'Use which profile by default?', argv);
  if (!app.config.profiles?.[name]) throw errUsage(`Profile not found: ${name}`);
  app.config.instanceURL = app.config.profiles[name].instance_url;
  await setActiveProfile(app.config, name);
  syncSession(app);
  app.ok({ active_profile: name }, { summary: `Default profile: ${name}` });
}

export async function removeConnection(argv, app) {
  let name = argv.name;
  if (!name) {
    name = await pickProfile(app, 'Remove which profile?', argv);
  }
  await removeProfile(app, name);
}

export function authCmd(wrap) {
  return {
    ...deferredFamilyDefinition('auth'),
    builder: (yargs) => {
      return yargs
        .command({
          command: 'login [instance]',
          describe: 'Authenticate with a ServiceNow instance (interactive picker when run bare)',
          builder: (sub) => sub
            .option('name', { type: 'string', describe: 'Create a new named profile, including another user on the same instance' })
            .option('make-default', { type: 'boolean', describe: 'Explicitly use this profile by default' })
            .option('oauth', { type: 'boolean', describe: 'Authenticate using OAuth authorization code with PKCE' })
            .option('confirm-deletes', { type: 'boolean', describe: 'Require confirmation before deleting records' })
            .option('code', {
              describe: 'Authorization code from browser (bypasses interactive prompt)',
              type: 'string',
            })
            .option('basic', {
              alias: 'password',
              describe: 'Authenticate with Basic Auth via env vars (SN_USERNAME/SN_PASSWORD)',
              type: 'boolean',
            })
            .option('gck', {
              describe: 'Authenticate with a browser session from pasted request headers',
              type: 'boolean',
            })
            .option('headers', {
              describe: 'Inline browser headers (compatibility); prefer --headers-file to keep secrets out of arguments',
              type: 'string',
            })
            .option('headers-file', {
              describe: 'Read browser headers/cURL from a file, or - for stdin; no secrets in arguments',
              type: 'string',
            })
            .option('browser', {
              describe: 'Open a browser and wait for you to log in to ServiceNow',
              type: 'boolean',
            })
            .option('browser-name', {
              describe: 'Browser to launch: chromium, chrome, or edge (otherwise choose an installed browser)',
              type: 'string',
            })
            .option('browser-url', {
              describe: 'Advanced: connect to an existing local debugging URL instead of launching (requires --browser)',
              type: 'string',
            })
            .option('print-url', {
              describe: 'Print the OAuth URL and exit (saves PKCE state for --code)',
              type: 'boolean',
            })
            .option('wait-file', {
              describe: 'File path to watch for authorization code (used with --print-url)',
              type: 'string',
            })
            .option('read-only', {
              describe: 'Mark the created profile as read-only (blocks mutation commands)',
              type: 'boolean',
            })
            .option('skip-confirmations', {
              describe: 'Skip delete confirmations on this profile (deletes run without prompting)',
              type: 'boolean',
            })
            .option('include-counts', {
              describe: 'Include result totals on list commands (default on; pass --no-include-counts to opt out)',
              type: 'boolean',
            }),
          handler: wrap(loginProfile),
        })
        .command({
          command: 'logout [instance]',
          describe: 'Clear local credentials after approval; retains the profile. Unnecessary after ordinary operations; does not sign out of ServiceNow/Chrome or clear environment credentials.',
          builder: sub => sub.option('force', { type: 'boolean', describe: 'Clear credentials only after explicit approval for this exact logout' }),
          handler: wrap(logoutProfile),
        })
        .command({
          command: 'status',
          describe: 'Show authentication status (use --details for users and instance URLs)',
          discoveryTasks: [{
            phrases: ['current update set', 'selected scope', 'capture context', 'current capture context', 'current scope', 'current application scope', 'active scope', 'selected application scope', 'active update set', 'selected update set', 'capture set', 'which scope am I in'],
            args: ['--context', '--json'],
            description: 'Read the selected profile context, including scope and current capture update set; does not select or change them',
          }],
          examples: [{ args: ['--context', '--json'], description: 'Inspect the selected scope and capture update set' }],
          builder: sub => sub.option('local', {
            type: 'boolean', describe: 'Show saved credential state without contacting any instance',
          }).option('context', {
            type: 'boolean', describe: 'Full context for selected/default profile, including live user, scope, capture set and domain verification limits; --local makes no requests',
          }).option('details', {
            type: 'boolean', describe: 'Include users and instance URLs in status output',
          }),
          handler: wrap(showAuthStatus),
        })
        .command({
          command: 'refresh [instance]',
          describe: 'Refresh OAuth credentials or renew a browser session',
          builder: sub => sub
            .option('browser', { type: 'boolean', describe: 'Explicitly open a browser to renew the session' })
            .option('browser-name', { type: 'string', describe: 'Browser to launch: chromium, chrome, or edge' })
            .option('browser-url', { type: 'string', describe: 'Advanced: local browser debugging URL (requires --browser)' })
            .option('headers', { type: 'string', describe: 'Inline captured headers (compatibility); prefer --headers-file' })
            .option('headers-file', { type: 'string', describe: 'Captured headers/cURL file, or - for stdin; keeps secrets out of arguments' }),
          handler: wrap(refreshProfile),
        })
        .command({
          command: 'switch [name]',
          describe: 'Choose the profile used by default',
          builder: (sub) => sub
            .positional('name', {
              describe: 'Profile name to activate',
              type: 'string',
            }),
          handler: wrap(switchProfile),
        })
        .command({
          command: 'modify [name]',
          describe: 'Change profile settings (read-only, counts, delete confirmations, domain)',
          builder: (sub) => sub
            .option('ai-access', { type: 'string', choices: AI_ACCESS_LEVELS, describe: 'AI access level (0rwx.com): AI:0, AI:R, AI:W, or AI:X' })
            .option('read-only', { type: 'boolean', describe: 'Set read-only access (use --no-read-only to allow writes)' })
            .option('include-counts', { type: 'boolean', describe: 'Set result counts (use --no-include-counts to disable)' })
            .option('confirm-deletes', { type: 'boolean', describe: 'Set delete confirmations (use --no-confirm-deletes to disable)' })
            .option('reauth', { type: 'string', choices: ['auto', 'confirm', 'never'], describe: 'Browser recovery policy: auto, confirm (default), or never; interactive only' })
            .option('skip-confirmations', { type: 'boolean', describe: 'Compatibility flag: disable delete confirmations' })
            .positional('name', {
              describe: 'Profile name to modify',
              type: 'string',
            })
            .option('domain', {
              type: 'string',
              describe: 'Set the domain for this profile (name, sys_id, or "clear")',
            }),
          handler: wrap(async (argv, app) => {
            await modifyProfile(app, argv);
          }),
        })
        .command({
          command: 'remove [name]',
          describe: 'Delete an instance entry and its stored credentials',
          builder: (sub) => sub
            .positional('name', {
              describe: 'Profile name to delete',
              type: 'string',
            }),
          handler: wrap(removeConnection),
        });
    },
    handler: wrap(async (_argv, app) => {
      const commands = [
        { name: 'login', description: 'Sign in or add a connection' },
        { name: 'status', description: 'Show authentication and connection status' },
        { name: 'refresh', description: 'Refresh OAuth credentials or renew a browser session' },
        { name: 'switch', description: 'Choose the default profile' },
        { name: 'modify', description: 'Change connection settings' },
        { name: 'logout', description: 'Sign out and keep the profile' },
        { name: 'remove', description: 'Remove a connection and its credentials' },
      ];
      app.ok({
        commands: commands.map(command => command.name),
        _formatted: formatCommandList({ title: 'Manage ServiceNow authentication and connection settings', commands }),
      }, {
        summary: 'Manage ServiceNow authentication and connection settings',
        breadcrumbs: [{ action: 'Guided setup', cmd: 'jsn setup', description: 'Interactive login and connection management' }],
      });
    }),
  };
}
