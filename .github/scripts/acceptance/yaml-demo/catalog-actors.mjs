#!/usr/bin/env node
// Private provisioning helper for real non-admin Basic-auth catalog actors.
//
// It creates run-owned requester/approver/fulfiller users, grants only the
// declared roles (snc_basic_auth_api_access plus any proven business roles),
// sets generated passwords through stdin, creates isolated private XDG Basic
// profiles, writes a 0600 actors file, and removes users, role links, profiles
// and temporary files in finally. Passwords are never put in argv, logged, or
// returned. The callback receives { actorsFile, actors, ... } while cleanup is
// guaranteed when it settles.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomInt } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runPreflight } from './preflight.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../../..');
const DEFAULT_CLI = path.join(root, 'cli/bin/jsn.js');
const DEFAULT_SCENARIO = path.join(here, 'catalog-approval-lifecycle/scenario.yaml');
const BASIC_ROLE = 'snc_basic_auth_api_access';
const ACTOR_DEFS = [
  { symbol: 'requester', label: 'Requester' },
  { symbol: 'approver', label: 'Approver' },
  { symbol: 'fulfiller', label: 'Fulfiller' },
];

// Minimal role baseline proven live. Add a business role here only with the
// command/error evidence that requires it; never grant requester approval or
// task write, approver task write, or fulfiller admin.
// Live evidence: fulfiller with only snc_basic_auth_api_access received
// HTTP 403 "Insufficient rights to query records" on sc_task. sc_task read and
// write ACLs allow role sn_request_write (or the broader itil/catalog roles),
// so fulfiller gets the narrow sn_request_write role. Requester and approver
// succeeded with only the Basic Auth role, so they receive no business role.
export const DEFAULT_ACTOR_ROLES = Object.freeze({
  requester: [BASIC_ROLE],
  approver: [BASIC_ROLE],
  fulfiller: [BASIC_ROLE, 'sn_request_write'],
});

function normalizeRoles(overrides = {}) {
  const roles = {};
  for (const def of ACTOR_DEFS) {
    const list = overrides[def.symbol] ?? DEFAULT_ACTOR_ROLES[def.symbol];
    if (!Array.isArray(list) || list.some(role => typeof role !== 'string' || !role.trim())) {
      throw new Error(`roles.${def.symbol} must be an array of non-empty role names`);
    }
    roles[def.symbol] = [...new Set(list)];
  }
  for (const key of Object.keys(overrides)) {
    if (!ACTOR_DEFS.some(def => def.symbol === key)) throw new Error(`Unknown actor role override: ${key}`);
  }
  return roles;
}

function scrub(text, secrets) {
  let value = String(text ?? '');
  for (const secret of secrets) if (secret) value = value.split(secret).join('[redacted]');
  return value;
}

const rawValue = value => value && typeof value === 'object'
  ? String(value.value ?? '')
  : value === undefined || value === null ? null : String(value);

function actorSnapshot(actor) {
  const roleReadback = actor.role_readback
    ? {
        direct: actor.role_readback.direct.map(row => ({ ...row })),
        effective: actor.role_readback.effective.map(row => ({
          name: row.name,
          paths: row.paths.map(p => ({ via: p.via, chain: [...p.chain], ...(p.group !== undefined ? { group: p.group } : {}) })),
        })),
      }
    : null;
  return {
    symbol: actor.symbol,
    user_name: actor.user_name,
    sys_id: actor.sys_id,
    stage: actor.stage,
    roles: [...actor.roles],
    granted_roles: [...actor.granted_roles],
    password_set: actor.password_set,
    identity_readback: actor.identity_readback ? { ...actor.identity_readback } : null,
    role_readback: roleReadback,
    basic_profile_verified: actor.basic_profile_verified,
  };
}

function snapshotActors(actors) {
  return ACTOR_DEFS
    .filter(def => actors[def.symbol])
    .map(def => actorSnapshot(actors[def.symbol]));
}

function verifyActorReadback(actor, username) {
  const problems = [];
  const identity = actor.identity_readback || {};
  if (identity.user_name !== username) problems.push(`user_name=${identity.user_name} != ${username}`);
  if (identity.active !== 'true') problems.push(`active=${identity.active} != true`);
  if (identity.identity_type !== 'human') problems.push(`identity_type=${identity.identity_type} != human`);
  if (identity.web_service_access_only !== 'false') problems.push(`web_service_access_only=${identity.web_service_access_only} != false`);

  const expectedRoles = [...actor.roles].sort();
  const direct = (actor.role_readback?.direct || []).filter(row => String(row.inherited).toLowerCase() === 'false');
  const activeDirect = [...new Set(direct
    .filter(row => String(row.state).toLowerCase() === 'active')
    .map(row => row.role))].sort();
  for (const role of expectedRoles) {
    if (!activeDirect.includes(role)) problems.push(`missing active direct role ${role}`);
  }
  const unexpectedDirect = activeDirect.filter(role => !expectedRoles.includes(role));
  if (unexpectedDirect.length) problems.push(`unexpected direct role(s) ${unexpectedDirect.join(', ')}`);

  const effectiveNames = new Set((actor.role_readback?.effective || [])
    .filter(row => Array.isArray(row.paths) && row.paths.length > 0)
    .map(row => row.name));
  for (const role of expectedRoles) {
    if (!effectiveNames.has(role)) problems.push(`role ${role} missing from effective role paths`);
  }
  if (problems.length) throw new Error(`${actor.symbol} provisioning readback mismatch: ${problems.join('; ')}`);
}

function baseEnv() {
  return {
    ...process.env,
    JSN_NO_VERSION_CHECK: process.env.JSN_NO_VERSION_CHECK ?? '1',
    JSN_NO_SKILL_CHECK: process.env.JSN_NO_SKILL_CHECK ?? '1',
    JSN_NO_PROMPTS: '1',
  };
}

function isolatedEnv(configDir) {
  const env = baseEnv();
  for (const key of Object.keys(env)) if (/^(SN_|SERVICENOW_)/.test(key)) delete env[key];
  env.XDG_CONFIG_HOME = configDir;
  env.XDG_CACHE_HOME = path.join(configDir, 'cache');
  return env;
}

function spawnJson(cli, args, { env = baseEnv(), input, secret, label, timeout = 120000 } = {}) {
  const full = [cli, ...args, '--json'];
  const result = spawnSync(process.execPath, full, {
    encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024,
    env, input, stdio: input === undefined ? ['ignore', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
  });
  const secrets = [secret].filter(Boolean);
  if (result.error) throw new Error(`${label} could not start: ${scrub(result.error.message, secrets)}`);
  let body = null;
  try { body = JSON.parse(result.stdout || ''); } catch { /* reported below */ }
  if (result.status !== 0 || body?.ok !== true) {
    const detail = body?.error
      ? `${body.error}${body.code ? ` [${body.code}]` : ''}`
      : scrub((result.stderr || result.stdout || '').trim().slice(0, 1200), secrets);
    throw new Error(`${label} failed (exit ${result.status}): ${scrub(detail, secrets)}`);
  }
  return { data: body.data, body };
}

function generatePassword(username) {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const special = '!@#%*-_';
  const all = upper + lower + digits + special;
  for (let attempt = 0; attempt < 20; attempt++) {
    const chars = [upper, lower, digits, special].map(set => set[randomInt(set.length)]);
    while (chars.length < 22) chars.push(all[randomInt(all.length)]);
    for (let i = chars.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [chars[i], chars[j]] = [chars[j], chars[i]];
    }
    const candidate = chars.join('');
    if (!candidate.toLowerCase().includes(username.toLowerCase())) return candidate;
  }
  throw new Error('could not generate a password that avoids the username');
}

function privateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
  return dir;
}

function removePrivatePath(target) {
  try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* reported by caller if needed */ }
}

async function cleanupActors({ cli, adminProfile, actors, actorsFile, rootDir, secrets = new Set() }) {
  const errors = [];
  const note = error => errors.push(scrub(error?.message ?? error, secrets));
  const admin = (args, label) => spawnJson(cli, ['--profile', adminProfile, ...args], { label }).data;
  const ids = [];
  for (const def of [...ACTOR_DEFS].reverse()) {
    const actor = actors[def.symbol];
    if (!actor?.sys_id) continue;
    ids.push(actor.sys_id);
    for (const role of actor.granted_roles || []) {
      try {
        const rows = admin(['records', 'list', '--table', 'sys_user_has_role', '--query',
          `user=${actor.sys_id}^role.name=${role}`, '--columns', 'sys_id', '--limit', '10'], `list ${actor.symbol} role rows`);
        const count = Number(rows.count ?? 0);
        if (count > 0) {
          admin(['userroles', 'remove', '--role', role, '--user', actor.sys_id, '--yes', '--expect-count', String(count)], `remove ${actor.symbol} role ${role}`);
        }
      } catch (error) {
        note(error);
      }
    }
    try {
      // Granting a role can create inherited sys_user_has_role rows as well as
      // the direct row. The platform removes inherited rows asynchronously
      // after the direct grant is deleted, so cleanup and exact verification
      // would race unless the owned actor's remaining rows are removed now.
      const remaining = admin(['records', 'list', '--table', 'sys_user_has_role', '--query',
        `user=${actor.sys_id}`, '--columns', 'sys_id', '--limit', '200'], `list ${actor.symbol} remaining role rows`);
      const remainingCount = Number(remaining.count ?? 0);
      if (remainingCount > 0) {
        try {
          admin(['records', 'delete-many', '--table', 'sys_user_has_role', '--query',
            `user=${actor.sys_id}`, '--expect-count', String(remainingCount), '--yes'], `delete ${actor.symbol} remaining role links`);
        } catch (error) {
          // Some instances return 404/403 for inherited role-link rows that
          // disappear when the user is deleted. Verify the owned query is
          // empty before reporting cleanup failure.
          const after = admin(['records', 'list', '--table', 'sys_user_has_role', '--query',
            `user=${actor.sys_id}`, '--columns', 'sys_id', '--limit', '200'], `list ${actor.symbol} remaining role rows after delete`);
          if (Number(after.count ?? 0) > 0) note(error);
        }
      }
    } catch (error) {
      note(error);
    }
    try {
      admin(['users', 'delete', actor.sys_id, '--force'], `delete ${actor.symbol} user`);
    } catch (error) {
      if (!/not_found|not found/i.test(error.message)) note(error);
    }
  }
  if (ids.length) {
    try {
      const users = admin(['records', 'list', '--table', 'sys_user', '--query', `sys_idIN${ids.join(',')}`,
        '--columns', 'sys_id', '--limit', '10'], 'verify actor users absent');
      if (Number(users.count ?? 0) !== 0) errors.push(`actor users remain: ${users.count}`);
    } catch (error) { note(error); }
    try {
      const links = admin(['records', 'list', '--table', 'sys_user_has_role', '--query', `userIN${ids.join(',')}`,
        '--columns', 'sys_id', '--limit', '200'], 'verify actor role links absent');
      if (Number(links.count ?? 0) !== 0) errors.push(`actor role links remain: ${links.count}`);
    } catch (error) { note(error); }
  }
  if (actorsFile) removePrivatePath(actorsFile);
  if (rootDir) removePrivatePath(rootDir);
  const tempRemoved = !rootDir || !fs.existsSync(rootDir);
  return {
    ok: errors.length === 0 && tempRemoved,
    errors: errors.map(message => scrub(message, secrets)),
    profiles_removed: tempRemoved,
    temp_removed: tempRemoved,
  };
}

/**
 * Provision real Basic-auth actors and run callback(context). Cleanup always
 * runs in finally; context.cleanup is filled with the cleanup result before
 * this promise settles.
 */
export async function withCatalogActors(options, callback) {
  const cli = options.cli || DEFAULT_CLI;
  const adminProfile = options.adminProfile || options.profile;
  if (!adminProfile) throw new Error('adminProfile is required');
  if (!options.expectInstance) throw new Error('expectInstance is required');
  if (typeof callback !== 'function') throw new Error('callback is required');
  const roles = normalizeRoles(options.roles);
  const runName = options.runName || `jsn-catalog-actors-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
  const nonce = `${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;
  const rootDir = privateDir(fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-catalog-actors-')));
  const actors = {};
  const secrets = new Set();
  const evidence = {
    provisioning: { run_name: runName, preflight_ok: false, callback_started: false, actors: [] },
    cleanup: null,
  };
  const context = {
    cli, adminProfile, expectInstance: options.expectInstance, runName, actors,
    actorsFile: null, cleanup: null, evidence,
  };
  const admin = (args, label) => spawnJson(cli, ['--profile', adminProfile, ...args], { label }).data;
  let thrown = null, result;
  try {
    const preflight = runPreflight({
      cli, profile: adminProfile, expectInstance: options.expectInstance,
      expectUser: options.expectUser, requireAdmin: options.requireAdmin === true,
    });
    if (!preflight.ok) throw new Error(`catalog actor admin preflight refused: ${preflight.error}`);
    evidence.provisioning.preflight_ok = true;

    for (const def of ACTOR_DEFS) {
      const username = `${def.symbol}.${nonce}`;
      const profile = `actor-${def.symbol}-${nonce}`;
      const actor = {
        symbol: def.symbol,
        user_name: username,
        name: `${def.label} ${runName}`,
        email: `${username}@example.invalid`,
        sys_id: null,
        profile,
        config_dir: null,
        roles: roles[def.symbol],
        granted_roles: [],
        stage: 'creating',
        password_set: false,
        identity_readback: null,
        role_readback: null,
        basic_profile_verified: false,
      };
      actors[def.symbol] = actor;

      const created = admin([
        'users', 'create',
        '--username', username,
        '--name', actor.name,
        '--email', actor.email,
        '--field', 'active=true',
        '--field', 'password_needs_reset=false',
        '--field', 'identity_type=human',
      ], `create ${def.symbol} user`);
      if (!created?.sys_id) throw new Error(`create ${def.symbol} user returned no sys_id`);
      actor.sys_id = created.sys_id;
      actor.stage = 'created';

      for (const role of roles[def.symbol]) {
        admin(['userroles', 'add', '--role', role, '--user', actor.sys_id, '--yes'], `grant ${def.symbol} role ${role}`);
        actor.granted_roles.push(role);
      }
      actor.stage = 'roles_granted';

      // Read back exact raw identity/WSAO and both direct visible role rows and
      // effective User Role Inheritance paths before any Basic login. These are
      // bounded admin reads through existing CLI commands, not new probes.
      const identityRows = admin([
        'records', 'list', '--table', 'sys_user', '--query', `sys_id=${actor.sys_id}`,
        '--columns', 'user_name,active,identity_type,web_service_access_only', '--display-values', 'raw', '--limit', '1',
      ], `read back ${def.symbol} identity`);
      const identity = Array.isArray(identityRows?.records) ? identityRows.records[0] : null;
      actor.identity_readback = {
        user_name: rawValue(identity?.user_name),
        active: rawValue(identity?.active),
        identity_type: rawValue(identity?.identity_type),
        web_service_access_only: rawValue(identity?.web_service_access_only),
      };
      const direct = admin(['users', 'roles', username, '--limit', '100'], `read back ${def.symbol} direct roles`);
      const effective = admin(['users', 'roles', username, '--why'], `read back ${def.symbol} effective roles`);
      actor.role_readback = {
        direct: (Array.isArray(direct?.records) ? direct.records : []).map(row => ({
          role: rawValue(row?.role),
          inherited: rawValue(row?.inherited),
          state: rawValue(row?.state),
        })),
        effective: (Array.isArray(effective?.roles) ? effective.roles : []).map(entry => ({
          name: rawValue(entry?.name),
          paths: (Array.isArray(entry?.paths) ? entry.paths : []).map(pathEntry => ({
            via: rawValue(pathEntry?.via),
            chain: Array.isArray(pathEntry?.chain) ? pathEntry.chain.map(String) : [],
            ...(pathEntry?.group !== undefined ? { group: rawValue(pathEntry.group) } : {}),
          })),
        })),
      };
      verifyActorReadback(actor, username);
      actor.stage = 'readback_verified';

      const password = generatePassword(username);
      secrets.add(password);
      spawnJson(cli, [
        '--profile', adminProfile, 'users', 'password', username, '--password-stdin', '--yes',
      ], { input: `${password}\n`, secret: password, label: `set ${def.symbol} password` });
      actor.password_set = true;
      actor.stage = 'password_set';

      const configDir = privateDir(path.join(rootDir, `${def.symbol}-config`));
      privateDir(path.join(configDir, 'cache'));
      const loginEnv = isolatedEnv(configDir);
      loginEnv.SN_USERNAME = username;
      loginEnv.SN_PASSWORD = password;
      // Role readback is necessary but does not prove the API authorizer has
      // observed a newly provisioned user's roles. Retry only this exact gate
      // after verified provisioning, never a bad password or an arbitrary 403.
      // A denied login saves nothing; persistent denial still fails closed.
      const authDelays = [2000, 4000, 8000, 16000];
      for (let attempt = 0; ; attempt++) {
        try {
          spawnJson(cli, [
            'auth', 'login', options.expectInstance, '--basic', '--name', profile,
          ], { env: loginEnv, secret: password, label: `create ${def.symbol} Basic profile` });
          break;
        } catch (error) {
          if (attempt >= authDelays.length
            || !/HTTP 403.*Failed API level ACL Validation.*\[forbidden\]/.test(error.message)) throw error;
          await (options.waitForActorAuth || delay)(authDelays[attempt]);
        }
      }

      const status = spawnJson(cli, [
        '--profile', profile, 'auth', 'status', '--details',
      ], { env: isolatedEnv(configDir), secret: password, label: `verify ${def.symbol} Basic profile` }).data;
      const row = Array.isArray(status?.profiles) ? status.profiles.find(item => item?.name === profile) : null;
      if (!row) throw new Error(`${def.symbol} Basic profile ${profile} was not reported by auth status`);
      if (row.verified !== true || row.verified_as !== username || row.diagnostics?.auth_method !== 'basic') {
        throw new Error(`${def.symbol} Basic profile verification failed: verified=${row.verified} verified_as=${row.verified_as} auth_method=${row.diagnostics?.auth_method}`);
      }
      actor.config_dir = configDir;
      actor.basic_profile_verified = true;
      actor.stage = 'profile_verified';
    }

    const actorsFile = path.join(rootDir, 'actors.json');
    const mapping = Object.fromEntries(ACTOR_DEFS.map(def => [
      def.symbol, { profile: actors[def.symbol].profile, config_dir: actors[def.symbol].config_dir },
    ]));
    fs.writeFileSync(actorsFile, JSON.stringify(mapping, null, 2) + '\n', { mode: 0o600 });
    if (process.platform !== 'win32') fs.chmodSync(actorsFile, 0o600);
    context.actorsFile = actorsFile;

    try {
      evidence.provisioning.callback_started = true;
      result = await callback(context);
    } catch (error) {
      thrown = error;
    }
  } catch (error) {
    thrown = error;
  } finally {
    const cleanup = await cleanupActors({
      cli, adminProfile, actors, actorsFile: context.actorsFile, rootDir, secrets,
    });
    context.cleanup = cleanup;
    evidence.cleanup = cleanup;
    evidence.provisioning.actors = snapshotActors(actors);
    context.evidence = evidence;
    if (!thrown && !cleanup.ok) thrown = new Error(`catalog actor cleanup failed: ${cleanup.errors.join('; ')}`);
    else if (thrown && !cleanup.ok) {
      if (typeof thrown.message !== 'string') thrown = new Error(scrub(String(thrown), secrets));
      thrown.message = `${thrown.message}; cleanup errors: ${cleanup.errors.join('; ')}`;
    }
    if (thrown) {
      if (typeof thrown.message !== 'string') thrown = new Error(scrub(String(thrown), secrets));
      thrown.message = scrub(thrown.message, secrets);
      thrown.catalogActorEvidence = evidence;
    }
  }
  if (thrown) throw thrown;
  return result;
}

export async function runCatalogScenario(options) {
  const cli = options.cli || DEFAULT_CLI;
  const runner = options.runner || path.join(here, 'run.mjs');
  const scenario = path.resolve(options.scenario || DEFAULT_SCENARIO);
  const adminProfile = options.adminProfile || options.profile;
  if (!adminProfile) throw new Error('adminProfile is required');
  if (!options.expectInstance) throw new Error('expectInstance is required');
  const runnerArgs = [
    runner, scenario,
    '--profile', adminProfile,
    '--expect-instance', options.expectInstance,
    ...(options.expectUser ? ['--expect-user', options.expectUser] : []),
    ...(options.requireAdmin ? ['--require-admin'] : []),
  ];
  let report = null;
  let context = null;
  let exit = null;
  await withCatalogActors({
    ...options, cli, adminProfile, scenario,
  }, async ctx => {
    context = ctx;
    const result = spawnSync(process.execPath, [...runnerArgs, '--actors-file', ctx.actorsFile], {
      cwd: root, env: baseEnv(), encoding: 'utf8', timeout: options.timeout || 600000,
      maxBuffer: 32 * 1024 * 1024,
    });
    exit = result.status;
    try { report = JSON.parse(result.stdout || ''); } catch { /* failed below */ }
    if (!report) {
      throw new Error(`yaml runner produced no JSON report (exit ${result.status}): ${scrub((result.stderr || result.stdout || '').slice(0, 1200), [])}`);
    }
    if (result.error) throw new Error(`yaml runner failed to start: ${result.error.message}`);
    return report;
  });
  return {
    ok: exit === 0 && report?.ok === true && context.cleanup?.ok === true,
    exit,
    scenario,
    admin_profile: adminProfile,
    actors: Object.fromEntries(Object.entries(context.actors).map(([name, actor]) => [name, {
      user_name: actor.user_name,
      sys_id: actor.sys_id,
      roles: actor.roles,
      basic_profile_verified: actor.basic_profile_verified,
    }])),
    actor_provisioning: context.evidence?.provisioning ?? null,
    cleanup: context.cleanup,
    report,
  };
}

function parseCliArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--require-admin') { flags.requireAdmin = true; continue; }
    if (!['--profile', '--expect-instance', '--expect-user', '--scenario', '--report'].includes(arg)) {
      throw new Error(`Unknown option: ${arg}`);
    }
    const value = argv[++i];
    if (!value || value.startsWith('--')) throw new Error(`${arg} needs a value`);
    flags[arg.slice(2)] = value;
  }
  if (!flags.profile || !flags['expect-instance']) {
    throw new Error('Usage: catalog-actors.mjs --profile ADMIN_PROFILE --expect-instance URL [--expect-user NAME] [--require-admin] [--scenario PATH] [--report PATH]');
  }
  return flags;
}

function writeReport(reportPath, summary) {
  const resolved = path.resolve(reportPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
  fs.writeFileSync(resolved, JSON.stringify(summary, null, 2) + '\n', { mode: 0o600 });
  if (process.platform !== 'win32') fs.chmodSync(resolved, 0o600);
}

async function main(argv = process.argv.slice(2)) {
  const flags = parseCliArgs(argv);
  let summary;
  try {
    summary = await runCatalogScenario({
      cli: process.env.JSN_YAML_DEMO_CLI || undefined,
      profile: flags.profile,
      expectInstance: flags['expect-instance'],
      expectUser: flags['expect-user'],
      requireAdmin: flags.requireAdmin === true,
      scenario: flags.scenario,
    });
  } catch (error) {
    const evidence = error?.catalogActorEvidence || null;
    summary = {
      ok: false,
      error: error?.message || String(error),
      actor_provisioning: evidence?.provisioning ?? null,
      actor_cleanup: evidence?.cleanup ?? null,
    };
  }
  if (flags.report) writeReport(flags.report, summary);
  console.log(JSON.stringify(summary, null, 2));
  return summary.ok ? 0 : 1;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().then(code => { process.exitCode = code; }).catch(error => {
    console.log(JSON.stringify({ ok: false, error: error.message }, null, 2));
    process.exitCode = 1;
  });
}
