#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
if (process.env.JSN_YAML_DEMO_TEST_LOG) appendFileSync(process.env.JSN_YAML_DEMO_TEST_LOG, JSON.stringify({ args, xdg_config_home: process.env.XDG_CONFIG_HOME || null, xdg_cache_home: process.env.XDG_CACHE_HOME || null }) + '\n');
const profileAt = args.indexOf('--profile');
const selectedProfile = profileAt >= 0 ? args[profileAt + 1] : '';
const liveUser = process.env.JSN_YAML_DEMO_FAKE_USER || 'admin';
const isAuthStatus = args.includes('auth') && args.includes('status');
const isLive = isAuthStatus && !args.includes('--local');
const profileRow = (name, instance) => ({
  name, instance, username: name === 'decoy' ? 'other' : 'admin', active: name === selectedProfile,
  authenticated: true, verified: isLive ? name === selectedProfile : null,
  ...(isLive && name === selectedProfile ? { verified_as: liveUser } : {}),
  read_only: false,
  diagnostics: { auth_method: 'oauth', auth_source: 'file', state: 'available', probe: isLive
    ? { status: name === selectedProfile ? 'succeeded' : 'failed', classification: name === selectedProfile ? 'authenticated' : 'unauthenticated' }
    : { status: 'not_attempted', code: 'not_requested', classification: 'not_checked' } },
});
const reply = data => { process.stdout.write(JSON.stringify({ ok: true, data }) + '\n'); };

if (args.includes('deny')) {
  process.stdout.write(JSON.stringify({ ok: false, error: 'denied by test fixture', code: 'forbidden', hint: '' }) + '\n');
  process.exitCode = 1;
} else if (args.includes('not-json')) {
  process.stdout.write('this is not a JSON envelope\n');
  process.exitCode = 1;
} else if (isAuthStatus) {
  reply({ profiles: [profileRow('decoy', 'https://decoy.example.com'), profileRow('selected', 'https://dev.example.com')] });
} else if (args.includes('actor-probe')) {
  reply({ profile: selectedProfile, xdg_config_home: process.env.XDG_CONFIG_HOME || null });
} else if (args.includes('users') && args.includes('roles')) {
  const missing = process.env.JSN_YAML_DEMO_FAKE_NO_ADMIN === '1';
  reply({ user: { user_name: liveUser }, role: { name: 'admin' }, table: 'sys_user_has_role',
    count: missing ? 0 : 1,
    records: missing ? [] : [{ role: 'admin', inherited: 'false', state: 'active', role_sys_id: 'roleid', sys_id: 'rowid' }],
    pagination: { limit: 100, has_more: false }, coverage: 'visible_rows_only' });
} else if (process.env.JSN_YAML_DEMO_GROUPS_STATE && args.includes('groups')) {
  const statePath = process.env.JSN_YAML_DEMO_GROUPS_STATE;
  const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : { groups: {} };
  const flag = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : ''; };
  const save = () => writeFileSync(statePath, JSON.stringify(state));
  const payload = () => { const file = flag('--data-file'); return file ? JSON.parse(readFileSync(file, 'utf8')) : {}; };
  if (args.includes('create')) {
    const id = 'group-1', fields = payload();
    state.groups[id] = { sys_id: id, name: fields.name || 'group', description: fields.description || '' };
    save(); reply(state.groups[id]);
  } else if (args.includes('update')) {
    const id = args[args.indexOf('update') + 1], fields = payload();
    state.groups[id] = { ...(state.groups[id] || {}), ...fields, sys_id: id };
    save(); reply(state.groups[id]);
  } else if (args.includes('delete')) {
    const id = args[args.indexOf('delete') + 1];
    delete state.groups[id]; save(); reply({ identifier: id });
  } else {
    const query = flag('--query'), id = query.startsWith('sys_id=') ? query.slice(7) : '';
    const rows = Object.values(state.groups).filter(row => row.sys_id === id);
    reply({ table: 'sys_user_group', count: rows.length, records: rows, columns: ['name', 'description'] });
  }
} else {
  reply({ selected_profile: selectedProfile, live_user: liveUser, count: 1 });
}
