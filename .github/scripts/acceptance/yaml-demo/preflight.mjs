import { spawnSync } from 'node:child_process';

export function normalizeOrigin(value, label = 'URL') {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error();
    return url.origin;
  } catch {
    throw new Error(`${label} must be an absolute http(s) URL: ${value}`);
  }
}

export function selectProfile(body, name) {
  const profiles = body?.data?.profiles;
  const profile = Array.isArray(profiles) ? profiles.find(item => item?.name === name) : null;
  if (!profile) throw new Error(`auth status did not include profile ${name}`);
  return profile;
}

function execute(cli, profile, argv, timeout = 120000) {
  const args = ['--profile', profile, ...argv, '--json'];
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024 });
  return { args, result };
}

export function runPreflight({ cli, profile, expectInstance, expectUser, requireAdmin = false }) {
  const outcomes = [], vars = {};
  let expectedOrigin;
  const phase = (name, argv, check) => {
    const startedAt = process.hrtime.bigint();
    const { args, result } = execute(cli, profile, argv);
    const out = { kind: 'preflight', name, argv: args, exit: result.status, calls: 1 };
    const finish = () => { out.duration_ms = Math.round(Number(process.hrtime.bigint() - startedAt) / 1e3) / 1000; };
    outcomes.push(out);
    try {
      if (result.error) throw new Error(result.error.message);
      if (result.status !== 0) throw new Error(`exit ${result.status} != 0`);
      let body;
      try { body = JSON.parse(result.stdout || ''); } catch { throw new Error('CLI did not print a JSON envelope'); }
      if (body?.ok !== true) throw new Error(body?.error || 'CLI refused');
      out.observed = check(body) || {};
      out.status = 'passed';
      finish();
      return body;
    } catch (error) {
      out.status = 'failed';
      out.error = error.message;
      finish();
      throw error;
    }
  };
  try {
    expectedOrigin = normalizeOrigin(expectInstance, '--expect-instance');
    phase('preflight: local profile selected by name and origin', ['auth', 'status', '--local', '--details'], body => {
      const selected = selectProfile(body, profile);
      const origin = normalizeOrigin(selected.instance, 'profile instance');
      if (origin !== expectedOrigin) throw new Error(`Instance origin mismatch for profile ${profile}: expected ${expectedOrigin}, got ${origin}`);
      return { selected_by: '.name', 'profile.name': selected.name, 'profile.instance': selected.instance, 'profile.origin': origin, 'expected.origin': expectedOrigin };
    });
    phase('preflight: live identity verified', ['auth', 'status', '--details'], body => {
      const selected = selectProfile(body, profile);
      const origin = normalizeOrigin(selected.instance, 'live profile instance');
      if (origin !== expectedOrigin) throw new Error(`Live instance origin mismatch for profile ${profile}: expected ${expectedOrigin}, got ${origin}`);
      if (selected.verified !== true || !selected.verified_as) throw new Error(`Live identity was not verified for profile ${profile}`);
      const user = String(selected.verified_as);
      if (expectUser !== undefined && user !== expectUser) throw new Error(`Live user mismatch for profile ${profile}: expected ${expectUser}, got ${user}`);
      vars['runtime.user'] = user;
      return { selected_by: '.name', 'profile.name': selected.name, 'profile.verified': selected.verified, 'profile.verified_as': user, 'expected.user': expectUser ?? null };
    });
    if (requireAdmin) {
      const user = vars['runtime.user'];
      phase('preflight: required admin role row', ['users', 'roles', user, '--role', 'admin'], body => {
        const data = body.data;
        const record = Array.isArray(data?.records) ? data.records.find(row => row?.role === 'admin' && row?.state === 'active') : null;
        if (data?.user?.user_name !== user || data?.role?.name !== 'admin' || !record || !(data?.count >= 1)) {
          throw new Error(`--require-admin: no active admin role row proven for ${user} (${data?.coverage || 'unknown coverage'})`);
        }
        return { 'data.user.user_name': data.user.user_name, 'data.role.name': data.role.name, 'data.count': data.count, 'record.role': record.role, 'record.state': record.state, 'data.coverage': data.coverage };
      });
    }
  } catch (error) {
    return { ok: false, error: error.message, vars, outcomes };
  }
  return { ok: true, vars, outcomes };
}
