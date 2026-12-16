import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { suite9Commands } from '../scripts/acceptance/suite9-scenario.mjs';
import { runSuite9, parsePilotArgs, pilotExitCode } from '../scripts/acceptance/pilots.mjs';

const ID1 = '1'.repeat(32);
const fakeCli = (stateFile) => `#!/usr/bin/env node
const fs = require('fs');
const stateFile = ${JSON.stringify(stateFile)};
const id = n => n.toString(16).padStart(32, '0');
const raw = v => v && typeof v === 'object' ? v.value ?? v.sys_id ?? v : v;
const args = process.argv.slice(2);
const bool = new Set(['--json','--yes','--strict','--no-rollback','--local','--details','--force']);
const opt = {}; const pos = [];
for (let i = 0; i < args.length; i++) {
  if (args[i].startsWith('--')) { const k = args[i].slice(2); if (bool.has(args[i])) opt[k] = true; else opt[k] = args[++i]; }
  else pos.push(args[i]);
}
const out = (data, code = 0) => { process.stdout.write(JSON.stringify(code ? { ok: false, code: data, status: 400, error: { message: data } } : { ok: true, data })); process.exit(code); };
const ok = data => { fs.writeFileSync(stateFile, JSON.stringify(st)); out(data); };
const fail = (code = 'usage_error', status = 400) => { const st = null; out(code, status); };
const fresh = () => ({ current: id(1), context: 'global', next: 100, tables: {
  sys_update_set: { [id(1)]: { sys_id: id(1), name: 'Default', state: 'in progress', application: 'global' } },
  sys_remote_update_set: {}, sys_update_xml: {}, sys_properties: {} } });
const init = { source: fresh(), target: fresh(), config: {} };
const st = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : init;
const inst = () => opt.profile === 'target-admin' ? st.target : st.source;
const cur = s => s.tables.sys_update_set[s.current];
const curName = s => cur(s)?.name || '';
const query = (row, q) => String(q || '').split('^').filter(Boolean).every(t => { const i = t.indexOf('='); return i > 0 && String(raw(row[t.slice(0, i)]) ?? '') === t.slice(i + 1); });
const rows = (s, table, q) => Object.values(s.tables[table] || {}).filter(r => query(r, q || ''));
const needExpect = (s, name) => opt['expect-scope'] === 'global' && opt['expect-update-set'] === name;
const payload = r => '<record_update table="sys_properties"><sys_properties action="INSERT_OR_UPDATE"><sys_id>' + r.sys_id + '</sys_id><name>' + r.name + '</name><value>' + r.value + '</value><description>' + r.description + '</description><type>' + r.type + '</type></sys_properties></record_update>';
const refreshCapture = (s, r) => {
  const name = 'sys_properties_' + r.sys_id;
  const row = Object.values(s.tables.sys_update_xml).find(x => x.update_set === s.current && x.name === name) ||
    { sys_id: id(s.next++), name, update_set: s.current, action: 'INSERT_OR_UPDATE' };
  row.payload = payload(r); s.tables.sys_update_xml[row.sys_id] = row;
};
try {
  if (pos[0] === 'auth') return ok({ profiles: [
    { name: 'source-admin', instance: 'https://source.invalid' }, { name: 'target-admin', instance: 'https://target.invalid' }] });
  const s = inst();
  if (pos[0] === 'scopes' && pos[1] === 'set') { s.context = pos[2]; return ok({ sys_id: pos[2] }); }
  if (pos[0] === 'updatesets' && pos[1] === 'current') {
    const c = cur(s); return ok({ scope: s.context, scope_sys_id: s.context,
      update_set: { sys_id: c.sys_id, name: c.name, state: c.state, application: c.application },
      session: { scope_sys_id: s.context, update_set_sys_id: c.sys_id } });
  }
  if (pos[0] === 'updatesets' && pos[1] === 'set') {
    if (!s.tables.sys_update_set[pos[2]]) return fail('not_found', 404);
    s.current = pos[2]; return ok({ sys_id: pos[2] });
  }
  if (pos[0] === 'updatesets' && pos[1] === 'create') {
    const name = opt.name;
    if (st.config.captureTimeout && name?.includes('_capture')) process.exit(124);
    const n = id(s.next++); s.tables.sys_update_set[n] = { sys_id: n, name, state: 'in progress', application: 'global' };
    s.current = n; return ok({ sys_id: n, name, state: 'in progress', application: 'global' });
  }
  if (pos[0] === 'updatesets' && pos[1] === 'complete') {
    const row = Object.values(s.tables.sys_update_set).find(x => x.name === pos[2]);
    if (!row || !opt.notes || !needExpect(s, row.name)) return fail();
    row.state = 'complete'; return ok({ update_set: pos[2], sys_id: row.sys_id, state: 'complete' });
  }
  if (pos[0] === 'updatesets' && pos[1] === 'export') {
    const row = Object.values(s.tables.sys_update_set).find(x => x.name === pos[2]);
    const members = rows(s, 'sys_update_xml', 'update_set=' + row.sys_id);
    const xml = '<?xml version="1.0" encoding="UTF-8"?><unload><sys_remote_update_set action="INSERT_OR_UPDATE"><sys_id>' + id(40) + '</sys_id><remote_sys_id>' + row.sys_id + '</remote_sys_id><name>' + row.name + '</name><state>loaded</state><application>global</application></sys_remote_update_set>' +
      members.map(x => '<sys_update_xml action="INSERT_OR_UPDATE"><sys_id>' + x.sys_id + '</sys_id><name>' + x.name + '</name><remote_update_set>' + id(40) + '</remote_update_set><action>INSERT_OR_UPDATE</action><target_name>sys_properties</target_name><payload><![CDATA[' + x.payload + ']]></payload></sys_update_xml>').join('') + '</unload>';
    fs.writeFileSync(opt.out, xml);
    return ok({ update_set: row.name, sys_id: row.sys_id, out: opt.out, bytes: xml.length });
  }
  if (pos[0] === 'updatesets' && pos[1] === 'import') {
    if (!opt.yes) return fail('confirmation_required');
    const xml = fs.readFileSync(pos[2], 'utf8');
    const sid = /<sys_remote_update_set[^>]*>[\\s\\S]*?<sys_id>([a-f0-9]{32})<\\/sys_id>/.exec(xml)[1];
    const name = /<sys_remote_update_set[^>]*>[\\s\\S]*?<name>([^<]+)<\\/name>/.exec(xml)[1];
    s.tables.sys_remote_update_set[sid] = { sys_id: sid, name, state: 'loaded', update_set: '' };
    for (const m of xml.matchAll(/<sys_update_xml action="INSERT_OR_UPDATE">([\\s\\S]*?)<\\/sys_update_xml>/g)) {
      const b = m[1], mid = /<sys_id>([a-f0-9]{32})<\\/sys_id>/.exec(b)[1], mn = /<name>([^<]+)<\\/name>/.exec(b)[1], pl = /<payload><!\\[CDATA\\[([\\s\\S]*?)\\]\\]><\\/payload>/.exec(b)[1];
      s.tables.sys_update_xml[mid] = { sys_id: mid, name: mn, remote_update_set: sid, update_set: '', payload: pl };
    }
    return ok({ name, sys_id: sid, state: 'loaded', count: 1, committed: false, already_loaded: false });
  }
  if (pos[0] === 'updatesets' && pos[1] === 'preview') {
    if (!opt.yes) return fail('confirmation_required');
    const row = s.tables.sys_remote_update_set[pos[2]]; row.state = 'previewed';
    return ok({ state: 'previewed', unresolved: 0, truncated: false });
  }
  if (pos[0] === 'updatesets' && pos[1] === 'problems') return ok({ state: 'previewed', unresolved: 0, truncated: false });
  if (pos[0] === 'updatesets' && pos[1] === 'commit') {
    if (!opt.yes) return fail('confirmation_required');
    if (st.config.commitTimeout) process.exit(124);
    const remote = s.tables.sys_remote_update_set[pos[2]];
    for (const m of Object.values(s.tables.sys_update_xml).filter(x => x.remote_update_set === remote.sys_id)) {
      const f = {}; for (const g of m.payload.matchAll(/<([a-z_]+)>([^<]*)<\\/\\1>/g)) if (!['record_update','sys_properties'].includes(g[1])) f[g[1]] = g[2];
      s.tables.sys_properties[f.sys_id] = { sys_id: f.sys_id, name: f.name, value: f.value, description: f.description, type: f.type };
    }
    const local = id(50); s.tables.sys_update_set[local] = { sys_id: local, name: remote.name, state: 'complete', application: 'global' };
    remote.state = 'committed'; remote.update_set = local;
    return ok({ state: 'committed', local_update_set: { sys_id: local } });
  }
  if (pos[0] === 'records' && pos[1] === 'get') return ok({ ...s.tables[opt.table][opt['sys-id']] });
  if (pos[0] === 'records' && pos[1] === 'list') return ok({ records: rows(s, opt.table, opt.query).map(r => ({ ...r })), pagination: { hasMore: false } });
  if (pos[0] === 'records' && pos[1] === 'create') {
    if (!opt.yes) return fail('confirmation_required');
    if (!needExpect(s, curName(s))) return fail();
    const d = JSON.parse(opt.data); const n = id(s.next++);
    const row = { sys_id: n, name: d.name, value: d.value, description: d.description, type: d.type, sys_update_name: 'sys_properties_' + n };
    s.tables.sys_properties[n] = row; refreshCapture(s, row); return ok({ ...row });
  }
  if (pos[0] === 'records' && pos[1] === 'update') {
    if (!opt.yes || !needExpect(s, curName(s))) return fail();
    const row = s.tables.sys_properties[opt['sys-id']]; Object.assign(row, JSON.parse(opt.data)); refreshCapture(s, row); return ok({ ...row });
  }
  if (pos[0] === 'records' && pos[1] === 'delete') {
    if (opt['expect-update-set'] && !needExpect(s, opt['expect-update-set'])) return fail();
    const row = s.tables[opt.table][opt['sys-id']]; if (!row) return fail('not_found', 404);
    delete s.tables[opt.table][opt['sys-id']];
    if (opt.table === 'sys_properties' && curName(s).includes('_cleanup')) {
      const n = id(s.next++); s.tables.sys_update_xml[n] = { sys_id: n, name: 'sys_properties_' + opt['sys-id'], update_set: s.current, action: 'INSERT_OR_UPDATE', payload: payload(row) };
    }
    return ok({ sys_id: opt['sys-id'] });
  }
  if (pos[0] === 'eval') {
    if (!needExpect(s, curName(s))) return fail();
    const script = opt.script; const ids = JSON.parse(/var ids=(\\[[^\\]]*\\])/.exec(script)[1]); const marker = /gs\\.info\\('([A-Z0-9_]+) deleted=/.exec(script)[1];
    let n = 0, k = 0; for (const x of ids) { if (s.tables.sys_update_xml[x]) { delete s.tables.sys_update_xml[x]; n++; } else k++; }
    return ok({ output: marker + ' deleted=' + n + ' skipped=' + k });
  }
  return fail();
} catch (e) { out(String(e.message || e), 1); }
`;
function setup(config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-suite9-'));
  const stateFile = path.join(dir, 'state.json');
  const cli = path.join(dir, 'fake-jsn.cjs');
  fs.writeFileSync(cli, fakeCli(stateFile));
  fs.writeFileSync(stateFile, JSON.stringify({ config, source: freshState(), target: freshState() }));
  return { dir, cli, stateFile };
}
function freshState() {
  return { current: ID1, context: 'global', next: 100, tables: {
    sys_update_set: { [ID1]: { sys_id: ID1, name: 'Default', state: 'in progress', application: 'global' } },
    sys_remote_update_set: {}, sys_update_xml: {}, sys_properties: {} } };
}
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const options = (env, confirmWrites = true) => ({ suite: '9', profile: 'source-admin', targetProfile: 'target-admin', target: 'pdi-b', output: path.join(env.dir, 'run'), confirmWrites, cliPath: env.cli });

test('suite 9 command-array shape is small, readable and carries real guard flags', () => {
  const commands = suite9Commands();
  assert.ok(Array.isArray(commands) && commands.length > 15 && commands.length < 40);
  for (const c of commands) { assert.equal(typeof c.label, 'string'); assert.equal(typeof c.argv, 'function'); }
  const ctx = { source: 's', target: 't', fixture: { marker: 'm', propertyName: 'p', captureName: 'c', xmlFile: '/tmp/out.xml', initialData: { name: 'p', value: 'v', description: 'm', type: 'string' }, updated: { value: 'v2', description: 'm2' } }, ids: { sourceCapture: 'a'.repeat(32), sourceRecordId: 'b'.repeat(32), targetRemoteSet: 'c'.repeat(32) }, updateName: 'u', sourceCompleted: true, commitSucceeded: true };
  const argv = label => commands.find(c => c.label === label).argv(ctx);
  const create = argv('create metadata property with --yes and expect guards');
  assert.ok(create.includes('--write-mode') && create.includes('metadata') && create.includes('--yes') && create.includes('--strict'));
  assert.ok(create.includes('--expect-scope') && create.includes('--expect-update-set'));
  const complete = argv('complete owned capture set with named expect guards');
  assert.ok(complete.includes('--expect-scope') && complete.includes('--expect-update-set') && complete.includes('--notes'));
  assert.ok(argv('import exported set once with --yes').includes('--yes'));
  assert.ok(argv('preview retrieved set with --yes').includes('--yes'));
  assert.ok(argv('commit previewed set once with --yes').includes('--yes'));
  assert.equal(pilotExitCode({ status: 'passed' }), 0);
  assert.equal(pilotExitCode({ status: 'blocked-prerequisite' }), 2);
  assert.throws(() => parsePilotArgs(['--suite', '8', '--profile', 'a', '--target-profile', 'b', '--target', 'pdi', '--output', '/tmp/x']), /Only --suite 9/);
});

test('suite 9 full lifecycle via real CLI fixture verifies source/target name+value, restores context before set deletion and cleans exact IDs', async () => {
  const env = setup();
  const result = await runSuite9(options(env));
  assert.equal(result.status, 'passed', result.reason);
  assert.equal(result.cleanup.verified, true);
  assert.deepEqual(result.cleanup.failures, []);
  assert.deepEqual(result.residue.retained_artifacts, []);
  const state = read(env.stateFile);
  for (const name of ['source', 'target']) {
    const s = state[name];
    assert.equal(s.current, ID1, `${name} original context restored`);
    assert.equal(s.context, 'global');
    assert.equal(Object.keys(s.tables.sys_properties).length, 0, `${name} property removed`);
    assert.equal(Object.keys(s.tables.sys_update_xml).length, 0, `${name} update rows removed`);
    assert.equal(Object.keys(s.tables.sys_update_set).length, 1, `${name} owned sets removed`);
    assert.equal(Object.keys(s.tables.sys_remote_update_set).length, 0, `${name} remote sets removed`);
  }
  const report = read(path.join(env.dir, 'run', 'pilot-report.json'));
  assert.equal(report.status, 'passed');
  const journal = fs.readFileSync(path.join(env.dir, 'run', 'pilot-journal.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(journal.some(e => e.event === 'write-intent' && e.label.includes('commit')));
  assert.ok(journal.some(e => e.event === 'write-intent' && e.label === 'restore source scope'));
  const firstSetDelete = journal.findIndex(e => e.event === 'write-intent' && e.label.startsWith('delete owned sys_'));
  const lastRestore = journal.findLastIndex(e => e.event === 'write-intent' && e.label === 'restore target update set');
  assert.ok(lastRestore >= 0 && firstSetDelete > lastRestore, 'original contexts restored before any owned set deletion');
});

test('suite 9 ambiguous commit stops writes, restores both contexts, retains artifacts and never claims cleanup passed', async () => {
  const env = setup({ commitTimeout: true });
  const result = await runSuite9(options(env));
  assert.equal(result.status, 'failed');
  assert.equal(result.stage, 'commit previewed set once with --yes');
  assert.equal(result.unresolved, 'commit previewed set once with --yes');
  assert.equal(result.cleanup.verified, false);
  assert.ok(result.cleanup.failures.includes('unresolved-write:commit previewed set once with --yes'));
  const state = read(env.stateFile);
  assert.equal(state.source.current, ID1);
  assert.equal(state.target.current, ID1);
  assert.ok(Object.keys(state.source.tables.sys_update_set).length > 1, 'source capture retained after ambiguous commit');
  assert.equal(Object.keys(state.target.tables.sys_remote_update_set).length, 1, 'target remote set retained');
  assert.ok(result.residue.retained_artifacts.length > 0);
  assert.ok(result.residue.retained_artifacts.some(x => x.table === 'sys_remote_update_set'));
  const report = read(path.join(env.dir, 'run', 'pilot-report.json'));
  assert.equal(report.cleanup.verified, false);
});
