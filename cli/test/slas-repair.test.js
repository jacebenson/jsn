import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import vm from 'node:vm';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { repairSlas, formatSlaRepair } from '../src/slas-repair.js';
import { isMutationCommand } from '../src/mutations.js';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';
import '../src/command-families.js';

const id = n => n.toString(16).padStart(32, '0');
const field = (value, display = value) => ({ value, display_value: display });
const MISSED = id(1), HAS = id(2), P1 = id(10), P2 = id(11);
const TASKS = [{ sys_id: MISSED, number: 'INC0010002', table: 'incident' }, { sys_id: HAS, number: 'INC0010001', table: 'incident' }];
const DEFINITIONS = [{ sys_id: P1, name: 'P1 response', start: 'priority=1' }, { sys_id: P2, name: 'P2 response', start: 'priority=2' }];
const MATCHES = { 'priority=1': true };

// One instance: tasks, definitions, task SLAs and the properties, as the Table API and the background script
// each see them. The platform's SLARepair is a stand-in that rebuilds a task's SLAs from the definitions whose
// start condition matches; every call the scripts make is recorded.
function instance({ tasks = TASKS, properties = { 'com.snc.sla.repair.enabled': 'true' }, scriptProperties, repairAttaches = true, repairs = true, throwsAfterDelete = false, output } = {}) {
  let next = 100;
  const taskSlas = [{ sys_id: id(next++), task: HAS, sla: P1, stage: 'in_progress', active: 'true' }];
  const calls = [], scriptCalls = [], records = new WeakMap();
  function GlideRecord(table) {
    const state = { table, row: null };
    const rows = () => table === 'contract_sla' ? DEFINITIONS.map(d => ({ sys_id: d.sys_id, start_condition: d.start, stop_condition: 'active=false', when_to_cancel: 'no_match', when_to_resume: 'no_match' }))
      : tasks.filter(t => t.table === table);
    const record = { get: sysId => { scriptCalls.push(['get', table, sysId]); state.row = rows().find(row => row.sys_id === sysId) ?? null; return Boolean(state.row); },
      getValue: name => state.row?.[name] || null };
    records.set(record, state);
    return record;
  }
  function SLARepair() {
    return { repairBySysId(sysId, table) {
      scriptCalls.push(['repairBySysId', sysId, table]);
      if (!repairs) return;
      for (let i = taskSlas.length - 1; i >= 0; i--) if (taskSlas[i].task === sysId) taskSlas.splice(i, 1);
      if (throwsAfterDelete) throw new Error('Repair stopped part way');
      if (repairAttaches) for (const d of DEFINITIONS) if (MATCHES[d.start]) taskSlas.push({ sys_id: id(next++), task: sysId, sla: d.sys_id, stage: 'in_progress', active: 'true' });
    } };
  }
  const printed = [];
  const props = scriptProperties ?? properties;
  const context = { GlideRecord, SLARepair, gs: { print: line => printed.push(`*** Script: ${line}`), getProperty: (name, fallback) => props[name] ?? fallback },
    SNC: { Filter: { checkRecord: (record, query) => { scriptCalls.push(['check', records.get(record).row.sys_id, query]); return MATCHES[query] === true; } } } };
  const run = script => { printed.length = 0; vm.runInNewContext(script, context); return printed.join('\n'); };
  const restTask = t => ({ sys_id: field(t.sys_id), number: field(t.number), sys_class_name: field(t.table, 'Incident') });
  const restSla = d => ({ sys_id: field(d.sys_id), name: field(d.name), collection: field('incident'), type: field('SLA'), target: field('response'), duration_type: field(''),
    duration: field('1970-01-01 04:00:00', '4 Hours'), schedule_source: field('no_schedule'), schedule: field(''), schedule_source_field: field(''), active: field('true'), sys_scope: field('global', 'Global') });
  const restTaskSla = t => ({ sys_id: field(t.sys_id), task: field(t.task), sla: field(t.sla, DEFINITIONS.find(d => d.sys_id === t.sla).name), stage: field(t.stage), has_breached: field('false'),
    active: field(t.active), start_time: field('2026-12-13 01:00:00'), end_time: field(''), planned_end_time: field(''), business_duration: field(''), business_percentage: field(''), business_time_left: field('') });
  const sdk = {
    async listStrict(table, params) {
      const query = params.get('sysparm_query');
      calls.push({ table, query });
      const term = name => query.split('^').find(t => t.startsWith(`${name}=`))?.slice(name.length + 1);
      if (table === 'task') return tasks.filter(t => (term('number') ?? '').toLowerCase() === t.number.toLowerCase() || term('sys_id') === t.sys_id).map(restTask);
      if (table === 'task_sla') return taskSlas.filter(t => t.task === term('task')).map(restTaskSla);
      if (table === 'contract_sla') return DEFINITIONS.filter(d => !term('sys_id') || d.sys_id === term('sys_id')).map(restSla);
      if (table === 'sys_properties') return Object.entries(properties).map(([name, value]) => ({ sys_id: field(id(900)), name: field(name), value: field(value) }));
      return [];
    },
    async executeScript(script, scope, opts) { return (await this.runBackgroundScript(script, scope, opts)).output; },
    async runBackgroundScript(script, scope, opts = {}) {
      calls.push({ script, scope, opts });
      const repair = /SLARepair/.test(script);
      return { output: repair && output !== undefined ? output : run(script), execution_id: repair ? id(700) : null };
    },
  };
  return { sdk, calls, scriptCalls, taskSlas };
}
const scripts = f => f.calls.filter(call => call.script);
const repairScripts = f => scripts(f).filter(call => /SLARepair/.test(call.script));

test('preview reads each record, tests its definitions read-only, and names what the repair would add, writing nothing', async () => {
  const f = instance();
  const data = await repairSlas(f.sdk, { tasks: ['INC0010002', 'INC0010001'] });
  assert.equal(repairScripts(f).length, 0, 'no repair script on a preview');
  assert.ok(scripts(f).every(call => call.opts.rollback === false), 'the attachment tests are read-only scripts');
  assert.deepEqual(f.scriptCalls.filter(([kind]) => kind === 'repairBySysId'), []);
  assert.deepEqual([data.dry_run, data.writes_performed, data.count], [true, false, 2]);
  assert.deepEqual(data.records.map(r => [r.task.number, r.task_slas.map(t => t.definition.name), r.missing.map(d => d.name)]),
    [['INC0010002', [], ['P1 response']], ['INC0010001', ['P1 response'], []]]);
  assert.match(formatSlaRepair(data), /^Dry run: SLA repair on 2 record\(s\); nothing was written\.\n {2}INC0010002 \(incident\) \[0+1\]: no task SLAs now; would attach P1 response\n {2}INC0010001 \(incident\) \[0+2\]: 1 task SLA now \(P1 response\); nothing missing\n/);
  assert.match(formatSlaRepair(data), /deletes every task SLA on each record and rebuilds them from the record's history/);
});

test('--yes repairs every record in one script, reads the task SLAs back and reports per record what changed', async () => {
  const f = instance();
  const data = await repairSlas(f.sdk, { tasks: ['INC0010002', HAS], yes: true });
  assert.equal(repairScripts(f).length, 1, 'one repair script for all records');
  const [repair] = repairScripts(f);
  assert.equal(repair.scope, 'global');
  assert.notEqual(repair.opts.rollback, false, 'the repair records a rollback context');
  assert.deepEqual(f.scriptCalls.filter(([kind]) => kind === 'repairBySysId'), [['repairBySysId', MISSED, 'incident'], ['repairBySysId', HAS, 'incident']]);
  assert.deepEqual([data.dry_run, data.writes_performed, data.ok, data.repaired, data.execution], [false, true, true, 2, id(700)]);
  const [missed, had] = data.records;
  assert.deepEqual([missed.status, missed.added.map(d => d.name), missed.removed, missed.still_missing], ['repaired', ['P1 response'], [], []]);
  assert.deepEqual([had.status, had.before.map(t => t.sys_id), had.after.length, had.added], ['repaired', [id(100)], 1, []], 'a rebuilt task SLA is a new row for the same definition');
  assert.notEqual(had.after[0].sys_id, id(100));
  assert.match(formatSlaRepair(data), /INC0010002 \(incident\) \[0+1\]: repaired; added P1 response; now 1 task SLA/);
});

test('anything ambiguous or off is refused before any write', async () => {
  const twins = [{ sys_id: id(5), number: 'INC0010009', table: 'incident' }, { sys_id: id(6), number: 'INC0010009', table: 'incident_task' }];
  const cases = [
    [{ tasks: ['INC0010009'] }, { tasks: [...TASKS, ...twins] }, /More than one task is numbered INC0010009/],
    [{ tasks: ['INC0099999'] }, {}, /not found|No task/i],
    [{ tasks: ['INC1^ORnumber=INC2'] }, {}, /no \^ or line breaks/],
    [{ tasks: [] }, {}, /at least one/],
    [{ tasks: Array.from({ length: 21 }, (_, n) => `INC${n}`) }, {}, /at most 20/],
    [{ tasks: ['INC0010002'] }, { properties: { 'com.snc.sla.repair.enabled': 'false' } }, /SLA repair is turned off.*com\.snc\.sla\.repair\.enabled/],
    [{ tasks: ['INC0010002'] }, { properties: {} }, /SLA repair is turned off/],
  ];
  for (const [input, options, message] of cases) {
    for (const yes of [false, true]) {
      const f = instance(options);
      await assert.rejects(repairSlas(f.sdk, { ...input, yes }), message, JSON.stringify(input));
      assert.equal(repairScripts(f).length, 0, `${JSON.stringify(input)} sends no repair`);
      assert.deepEqual(f.scriptCalls.filter(([kind]) => kind === 'repairBySysId'), []);
    }
  }
  const once = instance();
  const data = await repairSlas(once.sdk, { tasks: ['INC0010002', MISSED, 'inc0010002'], yes: true });
  assert.deepEqual(data.records.map(r => r.task.sys_id), [MISSED], 'one record named three ways is repaired once');
});

test('a repair the instance refused, did not report, or that left an SLA missing is never reported as done', async () => {
  const off = instance({ scriptProperties: { 'com.snc.sla.repair.enabled': 'false' } });
  await assert.rejects(repairSlas(off.sdk, { tasks: ['INC0010002'], yes: true }), /turned off[\s\S]*Nothing was repaired/);
  assert.deepEqual(off.scriptCalls.filter(([kind]) => kind === 'repairBySysId'), [], 'the script checks the property again before it repairs');
  for (const output of ['', '*** Script: something else', '*** Script: JSN_SLA_REPAIR:{not json', `*** Script: JSN_SLA_REPAIR:${JSON.stringify({ enabled: true, available: true, tasks: [] })}`]) {
    await assert.rejects(repairSlas(instance({ output }).sdk, { tasks: ['INC0010002'], yes: true }), /outcome is unknown[\s\S]*jsn slas task/, output);
  }
  const left = await repairSlas(instance({ repairAttaches: false }).sdk, { tasks: ['INC0010002'], yes: true });
  assert.deepEqual([left.ok, left.records[0].status, left.records[0].still_missing.map(d => d.name)], [false, 'still_missing', ['P1 response']]);
  const idle = await repairSlas(instance({ repairs: false }).sdk, { tasks: ['INC0010001'], yes: true });
  assert.deepEqual([idle.ok, idle.records[0].status], [false, 'unverified'], 'the same task SLA rows after a repair mean it did not rebuild them');
  assert.match(formatSlaRepair(idle), /unverified: the task SLAs are the same rows as before/);
  const broke = await repairSlas(instance({ throwsAfterDelete: true }).sdk, { tasks: ['INC0010001'], yes: true });
  assert.deepEqual([broke.ok, broke.writes_performed, broke.records[0].status, broke.records[0].error, broke.records[0].after.length, broke.records[0].removed.map(d => d.name)],
    [false, true, 'not_repaired', 'Repair stopped part way', 0, ['P1 response']], 'a repair that threw part way is read back and counted as a write');
});

test('repair is a mutation; the real CLI refuses it on a read-only profile with no request, previews and repairs on a write profile', async () => {
  assert.equal(isMutationCommand({ _: ['slas', 'repair'] }), true);
  assert.equal(isMutationCommand({ _: ['slas', 'why'] }), false);
  let f = instance();
  const calls = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push({ method: req.method, pathname: url.pathname });
    const json = (status, value, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(value)); };
    if (url.pathname === '/angular.do') return json(200, {}, { 'Set-Cookie': 'JSESSIONID=fixture; Path=/; HttpOnly', 'X-UserToken-Response': 'fixture-token' });
    if (url.pathname === '/sys.scripts.do' && req.method === 'GET') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<input name="sysparm_ck" type="hidden" value="ck">'); }
    if (url.pathname === '/sys.scripts.do') {
      const form = new URLSearchParams(body);
      const { output, execution_id: execution } = await f.sdk.runBackgroundScript(form.get('script'), form.get('sys_scope'), { rollback: form.get('record_for_rollback') === 'on' });
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end(`<PRE>${output.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}<BR></PRE>${execution ? `<a href="sys_script_execution_history.do?sys_id=${execution}">x</a>` : ''}`);
    }
    if (url.pathname.startsWith('/api/now/table/')) return json(200, { result: await f.sdk.listStrict(url.pathname.split('/').pop(), url.searchParams) });
    return json(404, { error: { message: 'not found' } });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-slas-repair-')));
  fs.mkdirSync(path.join(dir, 'servicenow'));
  const profile = readOnly => ({ instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic', read_only: readOnly });
  fs.writeFileSync(path.join(dir, 'servicenow/config.json'), JSON.stringify({ default_profile: 'writer', profiles: { reader: profile(true), writer: profile(false) } }));
  const env = loopbackFixtureEnv({ HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, JSN_DATA_HOME: path.join(dir, 'data'), SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_HEADER: '1', JSN_NO_COLOR: '1', JSN_NO_PROMPTS: '1' });
  const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
  const run = args => promisify(execFile)(process.execPath, [...loopbackCredentialArgs, cli, ...args], { env, cwd: dir, timeout: 20000 });
  try {
    await assert.rejects(run(['slas', 'repair', 'INC0010002', '--yes', '--json', '--profile', 'reader']), error => JSON.parse(error.stdout).code === 'read_only');
    assert.equal(calls.length, 0, 'a read-only profile sends nothing');
    const preview = await run(['slas', 'repair', 'INC0010002', '--format', 'styled']);
    assert.match(preview.stdout, /Dry run: SLA repair on 1 record\(s\); nothing was written\.\n {2}INC0010002 \(incident\) \[0+1\]: no task SLAs now; would attach P1 response/);
    assert.match(preview.stdout, new RegExp(`jsn slas repair ${MISSED} --yes`), 'the preview names the exact rerun');
    assert.equal(calls.filter(call => call.method === 'POST' && call.pathname === '/sys.scripts.do').length, 1, 'the preview runs only the read-only test');
    assert.equal(f.taskSlas.filter(t => t.task === MISSED).length, 0);
    const done = JSON.parse((await run(['slas', 'repair', 'INC0010002', 'INC0010001', '--yes', '--json'])).stdout);
    assert.deepEqual([done.ok, done.data.repaired, done.data.records[0].added.map(d => d.name)], [true, 2, ['P1 response']]);
    f = instance({ repairAttaches: false });
    const failed = await run(['slas', 'repair', 'INC0010002', '--yes', '--json']).then(() => null, error => error);
    assert.equal(failed?.code, 1, 'a record left without the SLA it should have exits 1');
    assert.equal(JSON.parse(failed.stdout).data.records[0].status, 'still_missing');
    assert.match((await run(['slas', '--help'])).stdout, /repair/);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
