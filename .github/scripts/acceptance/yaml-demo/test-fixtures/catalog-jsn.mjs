#!/usr/bin/env node
// Offline stateful CLI fixture for catalog actor provisioning tests.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const args = process.argv.slice(2);
const statePath = process.env.JSN_CATALOG_STATE;
const logPath = process.env.JSN_CATALOG_LOG;
const secretPath = process.env.JSN_CATALOG_SECRET_FILE;
if (logPath) appendFileSync(logPath, JSON.stringify({
  args,
  xdg_config_home: process.env.XDG_CONFIG_HOME || null,
  xdg_cache_home: process.env.XDG_CACHE_HOME || null,
}) + '\n');
const load = () => statePath && existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : { nextId: 1, users: {}, roles: [], profiles: {} };
const save = state => {
  if (!statePath) return;
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, JSON.stringify(state));
};
const flag = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : ''; };
const flags = name => args.flatMap((arg, i) => arg === name && args[i + 1] !== undefined ? [args[i + 1]] : []);
const reply = data => { process.stdout.write(JSON.stringify({ ok: true, data }) + '\n'); };
const deny = (error, code = 'fixture_failure') => {
  process.stdout.write(JSON.stringify({ ok: false, error, code }) + '\n');
  process.exitCode = 1;
};
const fail = process.env.JSN_CATALOG_FAIL || '';
const failMatches = stage => fail === stage;

const selectedProfile = flag('--profile');
const isAuthStatus = args.includes('auth') && args.includes('status');
const isLive = isAuthStatus && !args.includes('--local');
const state = load();

if (failMatches('auth_login') && args.includes('auth') && args.includes('login')) {
  deny(`fixture login rejected leaked password ${process.env.SN_PASSWORD || ''}`, 'auth');
} else if (failMatches('auth_login:approver') && args.includes('auth') && args.includes('login') && String(flag('--name')).includes('approver')) {
  deny(`fixture login rejected leaked password ${process.env.SN_PASSWORD || ''}`, 'auth');
} else if (isAuthStatus) {
  const actor = state.profiles[selectedProfile];
  const username = actor?.username || 'admin';
  const profile = {
    name: selectedProfile,
    instance: 'https://dev.example.com',
    username,
    active: true,
    authenticated: true,
    verified: isLive ? true : null,
    ...(isLive ? { verified_as: username } : {}),
    read_only: false,
    diagnostics: { auth_method: actor ? 'basic' : 'oauth', auth_source: 'file', state: 'available', probe: isLive
      ? { status: 'succeeded', classification: 'authenticated' }
      : { status: 'not_attempted', code: 'not_requested', classification: 'not_checked' } },
  };
  reply({ profiles: [profile] });
} else if (args.includes('auth') && args.includes('login')) {
  const name = flag('--name');
  state.loginAttempts ??= {};
  state.loginAttempts[name] = (state.loginAttempts[name] || 0) + 1;
  save(state);
  if (name.includes('fulfiller') && state.loginAttempts[name] <= Number(process.env.JSN_CATALOG_GATE_FAILURES || 0)) {
    deny('Access forbidden (HTTP 403): User Not Authorized: Failed API level ACL Validation. Nothing was saved.', 'forbidden');
  } else {
    const loginAt = args.indexOf('login');
    const instance = args[loginAt + 1];
    const username = process.env.SN_USERNAME || '';
    state.profiles[name] = { name, instance, username };
    save(state);
    reply({ name, username });
  }
} else if (args.includes('users') && args.includes('create')) {
  const id = `user-${state.nextId++}`;
  const fields = Object.fromEntries(flags('--field').map(pair => {
    const i = pair.indexOf('=');
    return [pair.slice(0, i), pair.slice(i + 1)];
  }));
  const user = {
    sys_id: id,
    user_name: flag('--username'),
    name: flag('--name'),
    email: flag('--email'),
    active: fields.active ?? 'true',
    password_needs_reset: fields.password_needs_reset ?? 'false',
    identity_type: fields.identity_type ?? 'human',
    web_service_access_only: fields.web_service_access_only ?? 'false',
    password_set: false,
  };
  state.users[id] = user;
  save(state);
  reply(user);
} else if (args.includes('records') && args.includes('get') && flag('--table') === 'sys_user') {
  const user = state.users[flag('--sys-id')];
  if (!user) deny('user not found', 'not_found');
  else {
    const returned = { ...user };
    if (process.env.JSN_CATALOG_RETURN_WSAO) returned.web_service_access_only = process.env.JSN_CATALOG_RETURN_WSAO;
    reply(returned);
  }
} else if (args.includes('records') && args.includes('list')) {
  const table = flag('--table');
  const query = flag('--query');
  if (table === 'sys_user_has_role') {
    let rows = state.roles;
    const userIn = query.match(/^userIN(.+)$/);
    const userEq = query.match(/^user=([^^]+)/);
    const roleEq = query.match(/\^role\.name=([^^]+)/);
    if (userIn) rows = rows.filter(row => userIn[1].split(',').includes(row.user));
    else if (userEq) rows = rows.filter(row => row.user === userEq[1]);
    if (roleEq) rows = rows.filter(row => row.role === roleEq[1]);
    reply({ table, count: rows.length, records: rows.map(row => ({ sys_id: row.sys_id })) });
  } else if (table === 'sys_user') {
    let rows = Object.values(state.users);
    const idIn = query.match(/^sys_idIN(.+)$/);
    const idEq = query.match(/^sys_id=([^&^]+)/);
    if (idIn) rows = rows.filter(row => idIn[1].split(',').includes(row.sys_id));
    else if (idEq) rows = rows.filter(row => row.sys_id === idEq[1]);
    const returned = rows.map(row => {
      const copy = { ...row };
      if (process.env.JSN_CATALOG_RETURN_WSAO) copy.web_service_access_only = process.env.JSN_CATALOG_RETURN_WSAO;
      return copy;
    });
    reply({ table, count: returned.length, records: returned });
  } else {
    reply({ table, count: 0, records: [] });
  }
} else if (args.includes('records') && args.includes('delete-many')) {
  const table = flag('--table');
  const query = flag('--query');
  if (table === 'sys_user_has_role') {
    const match = query.match(/^user=([^&^]+)/);
    const userId = match ? match[1] : '';
    const before = state.roles.length;
    state.roles = state.roles.filter(row => row.user !== userId);
    save(state);
    reply({ deleted: before - state.roles.length });
  } else reply({ deleted: 0 });
} else if (args.includes('users') && args.includes('roles')) {
  const identifier = args[args.indexOf('roles') + 1];
  const user = Object.values(state.users).find(item => item.user_name === identifier || item.sys_id === identifier);
  if (!user) deny('user not found', 'not_found');
  else if (args.includes('--why')) {
    const roles = [...new Set(state.roles.filter(row => row.user === user.sys_id).map(row => row.role))];
    reply({
      user: { sys_id: user.sys_id, user_name: user.user_name },
      source: 'GET /api/global/user_role_inheritance',
      count: roles.length,
      path_count: roles.length,
      roles: roles.sort().map(name => ({ name, paths: [{ via: 'direct', chain: [name], path: `/${name}` }] })),
    });
  } else {
    let rows = state.roles.filter(row => row.user === user.sys_id);
    const role = flag('--role');
    if (role) rows = rows.filter(row => row.role === role);
    reply({
      user: { sys_id: user.sys_id, user_name: user.user_name },
      table: 'sys_user_has_role',
      count: rows.length,
      columns: ['role', 'inherited', 'inh_count', 'state', 'role_sys_id'],
      records: rows.map(row => ({ role: row.role, inherited: row.inherited, inh_count: '0', state: row.state, role_sys_id: `role-${row.role}`, sys_id: row.sys_id })),
      pagination: { limit: 100, has_more: false },
      coverage: 'visible_rows_only',
    });
  }
} else if (args.includes('userroles') && args.includes('add')) {
  const role = flag('--role');
  const userId = flag('--user');
  if (!state.roles.some(row => row.user === userId && row.role === role)) {
    state.roles.push({ sys_id: `grant-${state.nextId++}`, user: userId, role, inherited: 'false', state: 'active' });
    save(state);
  }
  reply({ verified: true, role, user: userId });
} else if (args.includes('userroles') && args.includes('remove')) {
  const role = flag('--role');
  const userId = flag('--user');
  const before = state.roles.length;
  state.roles = state.roles.filter(row => !(row.user === userId && row.role === role));
  save(state);
  reply({ removed: before - state.roles.length, verified: true });
} else if (args.includes('users') && args.includes('password')) {
  const username = args[args.indexOf('password') + 1];
  const password = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
  if (secretPath) appendFileSync(secretPath, password + '\n');
  const user = Object.values(state.users).find(item => item.user_name === username);
  if (user) {
    user.password_set = true;
    save(state);
  }
  reply({ user: { user_name: username }, password_set: true });
} else if (args.includes('users') && args.includes('delete')) {
  const id = args[args.indexOf('delete') + 1];
  const existed = Boolean(state.users[id]);
  delete state.users[id];
  state.roles = state.roles.filter(row => row.user !== id);
  save(state);
  if (!existed) deny('user not found', 'not_found');
  else reply({ identifier: id });
} else {
  reply({});
}
