import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';

const id = n => n.toString(16).padStart(32, '0');
const dict = (n, name, element, extra = {}) => ({ sys_id: id(100 + n), name, element, column_label: extra.label || element || name, internal_type: extra.type || (element ? 'string' : 'collection'),
  choice: extra.choice || '0', choice_table: '', choice_field: '', audit: extra.audit || 'false', attributes: extra.attributes || '', active: 'true' });
const tables = {
  sys_db_object: [
    { sys_id: id(1), name: 'incident', label: 'Incident', super_class: id(2), sys_scope: 'global' },
    { sys_id: id(2), name: 'task', label: 'Task', super_class: '', sys_scope: 'global' },
  ],
  sys_dictionary: [
    dict(1, 'incident', '', { audit: 'true' }), dict(2, 'task', '', { audit: 'true' }),
    dict(3, 'task', 'priority', { label: 'Priority', type: 'integer', choice: '1' }), dict(4, 'task', 'number', { label: 'Number' }),
    dict(5, 'incident', 'category', { label: 'Category', choice: '1' }), dict(6, 'task', 'u_secret', { type: 'password2', attributes: 'no_audit' }),
  ],
  sys_choice: [1, 2, 3].map(v => ({ name: 'task', element: 'priority', value: String(v), label: `P${v}`, sequence: String(v), dependent_value: '', inactive: 'false', language: 'en' })),
  sys_schema_attribute: ['no_audit', 'audit', 'audit_type', 'no_audit_delete'].map((name, i) => ({ sys_id: id(300 + i), name })),
  sys_schema_attribute_m2m: [],
  sys_properties: [{ name: 'glide.sys.audit_inserts', value: 'true' }],
};

// Enough of the encoded-query grammar for these reads; a dot-walked term matches nothing.
function matches(row, term) {
  const [, field, op, value] = term.match(/^([\w.]+?)(IN|=|ISEMPTY)(.*)$/);
  const actual = String(row[field] ?? '');
  return field.includes('.') ? false : op === 'IN' ? value.split(',').includes(actual) : op === 'ISEMPTY' ? actual === '' : actual === value;
}
function read(table, params) {
  const groups = [];
  for (const term of (params.get('sysparm_query') || '').split('^').filter(term => term && !term.startsWith('ORDERBY'))) {
    if (term.startsWith('OR')) groups.at(-1).push(term.slice(2)); else groups.push([term]);
  }
  const fields = params.get('sysparm_fields')?.split(',');
  const mode = params.get('sysparm_display_value') || 'false';
  return (tables[table] || []).filter(row => groups.every(group => group.some(term => matches(row, term))))
    .slice(0, Number(params.get('sysparm_limit')))
    .map(row => Object.fromEntries((fields || Object.keys(row)).map(field => [field, mode === 'all' ? { display_value: String(row[field] ?? ''), value: String(row[field] ?? '') } : String(row[field] ?? '')])));
}

async function withInstance(fn) {
  const calls = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/angular.do') { res.setHeader('Set-Cookie', 'JSESSIONID=fixture; Path=/'); return res.end(JSON.stringify({ status: 'success', session_token: 'fixture-token' })); }
    const table = url.pathname.split('/').pop();
    calls.push({ method: req.method, table, query: url.searchParams.get('sysparm_query'), display: url.searchParams.get('sysparm_display_value') });
    res.end(JSON.stringify({ result: read(table, url.searchParams) }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-columns-show-'));
  fs.mkdirSync(path.join(dir, 'servicenow'));
  fs.writeFileSync(path.join(dir, 'servicenow/config.json'), JSON.stringify({ default_profile: 'fixture', profiles: { fixture: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic', read_only: true } } }));
  const env = loopbackFixtureEnv({ HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, JSN_DATA_HOME: path.join(dir, 'data'), SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1' });
  const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
  const run = async args => { calls.length = 0; return (await promisify(execFile)(process.execPath, [...loopbackCredentialArgs, cli, ...args], { env, cwd: dir, timeout: 20000 })).stdout; };
  try { await fn(run, calls); } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('columns show reads the dictionary once: the resolving read is the record and the audit rows', async () => {
  await withInstance(async (run, calls) => {
    const data = JSON.parse(await run(['columns', 'show', 'incident.priority', '--json'])).data;
    assert.deepEqual(calls.map(call => call.table), ['sys_db_object', 'sys_db_object', 'sys_dictionary', 'sys_choice', 'sys_choice', 'sys_schema_attribute', 'sys_schema_attribute_m2m', 'sys_properties']);
    assert.ok(calls.every(call => call.method === 'GET'));
    assert.equal(calls[2].query, 'nameINincident,task^elementISEMPTY^ORelement=priority');
    assert.deepEqual(data.sys_id, { display_value: id(103), value: id(103) });
    assert.deepEqual(data.column_label, { display_value: 'Priority', value: 'Priority' });
    assert.deepEqual(Object.keys(data), [...Object.keys(tables.sys_dictionary[2]), '_context', '_choices', '_audit']);
    assert.deepEqual({ source: data._choices.source, searched: data._choices.searched, values: data._choices.choices.map(choice => choice.value) }, { source: 'task', searched: ['incident', 'task'], values: ['1', '2', '3'] });
    assert.deepEqual(data._audit, { table: 'incident', field: 'priority', audited: true, reason: 'incident is audited and nothing excludes priority.' });

    const secret = JSON.parse(await run(['columns', 'show', 'incident.u_secret', '--json'])).data;
    assert.equal(calls.length, 6, 'not a choice field: no choice read');
    assert.deepEqual(secret._audit, { table: 'incident', field: 'u_secret', audited: false, reason: 'task.u_secret is an encrypted field (password2); encrypted fields are never audited.',
      attribute_disagreements: [{ table: 'task', field: 'u_secret', attribute: 'no_audit', attributes_string: 'true', attribute_row: null }] });

    // Another display mode is not what the resolving read holds, so show reads the row again in that mode.
    const raw = JSON.parse(await run(['columns', 'show', 'incident.priority', '--display-values', 'raw', '--json'])).data;
    assert.deepEqual(calls.slice(2, 4).map(call => [call.table, call.query, call.display]), [['sys_dictionary', 'nameINincident,task^elementISEMPTY^ORelement=priority', 'all'], ['sys_dictionary', `sys_id=${id(103)}`, 'false']]);
    assert.equal(raw.name, 'task');
    assert.equal(raw._audit.audited, true);

    const human = await run(['columns', 'show', 'incident.priority']);
    assert.match(human, /Priority/);
    assert.match(human, /incident is audited and nothing excludes priority\./);
  });
});

test('columns show of a column no table in the chain has reads nothing past the dictionary', async () => {
  await withInstance(async (run, calls) => {
    await assert.rejects(run(['columns', 'show', 'incident.nosuch', '--json']), error => /No accessible sys_dictionary entry for nosuch on incident, task/.test(error.stdout + error.stderr) && error.code !== 0);
    assert.deepEqual(calls.map(call => call.table), ['sys_db_object', 'sys_db_object', 'sys_dictionary']);
  });
});

test('an explicit selector and --field keep their own dictionary reads', async () => {
  await withInstance(async (run, calls) => {
    // --identifier-field name looks the resolved sys_id up by name, as on main, and finds nothing.
    await assert.rejects(run(['columns', 'show', 'incident.priority', '--identifier-field', 'name', '--json']), error => error.code !== 0);
    assert.deepEqual(calls.filter(call => call.table === 'sys_dictionary').map(call => call.query).slice(1), [`name=${id(103)}`]);
    // --field prints one stored value, so the resolver keeps its narrow read.
    assert.equal((await run(['columns', 'show', 'incident.priority', '--field', 'column_label'])).trim(), 'Priority');
    assert.equal(calls.find(call => call.table === 'sys_dictionary').query, 'nameINincident,task^element=priority');
  });
});
