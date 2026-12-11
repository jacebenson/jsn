import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { approvalsCmd } from '../src/commands/approvals.js';
import { OutputWriter } from '../src/output.js';

const ABEL = 'a'.repeat(32);
const ADMIN = 'b'.repeat(32);
const DOC = 'c'.repeat(32);
const APPROVAL = 'd'.repeat(32);
const INSTANCE = 'https://synthetic.invalid';

function commands() {
  const collected = [];
  const y = {
    command(definition, builder, handler) {
      collected.push(typeof definition === 'string' ? { command: definition, builder, handler } : definition);
      return y;
    },
    usage() { return y; }, option() { return y; }, options() { return y; },
    positional() { return y; }, demandCommand() { return y; }, strict() { return y; },
    check() { return y; }, middleware() { return y; }, epilogue() { return y; },
  };
  approvalsCmd(fn => fn).builder(y);
  return new Map(collected.map(entry => [entry.command.split(' ')[0], entry]));
}

async function run(name, argv, app) {
  return commands().get(name).handler({ ...argv }, app);
}

const field = (value, display = value) => ({ value, display_value: display });

function approval(state = 'requested', overrides = {}) {
  return {
    sys_id: field(APPROVAL),
    state: field(state, state === 'requested' ? 'Requested' : 'Approved'),
    approver: field(ABEL, 'Abel Tuter'),
    sysapproval: field(DOC, 'RITM0010001'),
    document_id: field('', ''),
    source_table: field('sc_req_item', 'sc_req_item'),
    comments: field('', ''),
    order: field('', ''),
    due_date: field('', ''),
    sys_updated_on: field('2026-12-11 10:00:00', '2026-12-11 10:00:00'),
    sys_updated_by: field('abel.tuter', 'abel.tuter'),
    ...overrides,
  };
}

function target() {
  return {
    sys_id: field(DOC),
    sys_class_name: field('sc_req_item', 'Requested Item'),
    number: field('RITM0010001', 'RITM0010001'),
    short_description: field('Laptop request', 'Laptop request'),
    requested_for: field(ABEL, 'Abel Tuter'),
    opened_by: field(ABEL, 'Abel Tuter'),
    cat_item: field('e'.repeat(32), 'Standard laptop'),
    request: field('f'.repeat(32), 'REQ0010001'),
    state: field('1', 'Open'),
    approval: field('requested', 'Requested'),
  };
}

function fixture(options = {}) {
  const writes = [];
  const calls = [];
  let state = options.state || 'requested';
  let afterUpdate = options.afterUpdate || null;
  let readbacks = 0;
  const output = new OutputWriter({ format: options.format || 'json', writer: { write: text => writes.push(text) } });
  const app = {
    writes, calls, output,
    context: { username: 'admin' },
    session: { profileName: 'dev506821', profile: { instance_url: INSTANCE } },
    config: { activeProfile: 'test', profiles: { test: { skip_confirmations: false } } },
    requireInstance() {},
    getEffectiveInstance: () => INSTANCE,
    ok: (data, opts) => output.ok(data, opts),
    sdk: {
      baseURL: INSTANCE,
      authProvider: {},
      async request(url) {
        calls.push(['request', url]);
        if (options.identity === 'sdk') throw Object.assign(new Error('missing'), { status: 404 });
        if (url.endsWith('/api/now/ui/user/current_user')) {
          return { result: { user_sys_id: ABEL, user_name: 'abel.tuter' } };
        }
        if (url.endsWith('/api/now/ui/me')) throw Object.assign(new Error('bad request'), { status: 400 });
        throw new Error(`unexpected request ${url}`);
      },
      async getCurrentUser() {
        calls.push(['getCurrentUser']);
        if (options.identity === 'sdk') return { sys_id: ABEL, user_name: 'abel.tuter' };
        return { sys_id: ADMIN, user_name: 'admin' };
      },
      async list(table, params) {
        calls.push(['list', table, params.toString()]);
        if (table === 'task') return [{ sys_id: field(DOC), number: field('RITM0010001'), sys_class_name: field('sc_req_item', 'Requested Item'), approval: field('requested', 'Requested'), state: field('1', 'Open'), short_description: field('Laptop request'), requested_for: field(ABEL, 'Abel Tuter') }];
        if (table === 'sysapproval_approver') return options.rows || [approval(state)];
        if (table === 'sys_user') return [{ sys_id: field(ABEL) }];
        throw new Error(`unexpected list ${table}`);
      },
      async listStrict(table, params) {
        calls.push(['listStrict', table, params.toString()]);
    if (table === 'task') return [{ sys_id: field(DOC), number: field('RITM0010001'), sys_class_name: field('sc_req_item', 'Requested Item'), approval: field('requested', 'Requested'), state: field('1', 'Open'), short_description: field('Laptop request'), requested_for: field(ABEL, 'Abel Tuter') }];
        if (table === 'sc_req_item') {
          if (options.targetDenied) throw Object.assign(new Error('denied'), { status: 403 });
          return [target()];
        }
        if (options.targetTable && table === options.targetTable) return [target()];
        if (table !== 'sysapproval_approver') throw Object.assign(new Error(`unexpected listStrict ${table}`), { status: 404 });
        readbacks += 1;
        if (options.staleAfterFirstRead && readbacks > 1) state = 'approved';
        if (options.readbackMismatch && readbacks > 2) state = 'requested';
        const id = new URLSearchParams(params.toString()).get('sysparm_query').split('=')[1];
        const row = options.rows?.[0] ? { ...options.rows[0], sys_id: field(id) } : { ...approval(state), sys_id: field(id) };
        if (options.driftAfterFirstRead && readbacks > 1) {
          row.approver = field(ADMIN, 'System Administrator');
          row.sysapproval = field('9'.repeat(32), 'RITM0099999');
        }
        return [row];
      },
      async get(table, id) {
        calls.push(['get', table, id]);
        if (options.targetDenied) throw Object.assign(new Error('denied'), { status: 403 });
        if (table !== 'sc_req_item' || id !== DOC) throw Object.assign(new Error('not found'), { status: 404 });
        return target();
      },
      async update(table, id, data) {
        calls.push(['update', table, id, data]);
        if (options.updateDenied) throw Object.assign(new Error('denied'), { status: 403 });
        state = options.updateIgnored ? state : data.state;
        if (afterUpdate) state = afterUpdate;
        return { ...approval(state), sys_id: field(id) };
      },
    },
  };
  return app;
}

function json(app) {
  return JSON.parse(app.writes.join('')).data;
}

test('list --mine filters by the effective session user and carries target plus action context in JSON', async () => {
  const app = fixture();
  await run('list', { mine: true, limit: 50 }, app);

  const currentUser = app.calls.find(call => call[0] === 'request' && call[1].endsWith('/api/now/ui/user/current_user'));
  assert.ok(currentUser, 'reads the effective session user endpoint');
  const listed = app.calls.find(call => call[0] === 'list' && call[1] === 'sysapproval_approver');
  assert.equal(new URLSearchParams(listed[2]).get('sysparm_query'), `state=requested^approver=${ABEL}`);
  assert.equal(app.calls.some(call => call[0] === 'list' && call[1] === 'sys_user'), false, 'never falls back to the profile username');

  const row = json(app).records[0];
  assert.equal(row.approval_id, APPROVAL);
  assert.equal(row.pending, true);
  assert.equal(row.target.type, 'sc_req_item');
  assert.equal(row.target.sys_class_name, 'sc_req_item');
  assert.equal(row.target.type_label, 'Requested Item');
  assert.equal(row.target.number, 'RITM0010001');
  assert.equal(row.target.description, 'Laptop request');
  assert.equal(row.requested_for, 'Abel Tuter');
  assert.equal(row.requested_for_sys_id, ABEL);
  assert.equal(row.target.requested_for, 'Abel Tuter');
  assert.equal(row.target.requested_for_sys_id, ABEL);
  assert.equal(row.requester, 'Abel Tuter');
  assert.equal(row.target.item, 'Standard laptop');
  assert.equal(row.target.item_sys_id, 'e'.repeat(32));
  assert.equal(row.commands.inspect, `jsn approvals show ${APPROVAL} --profile dev506821`);
  assert.equal(row.commands.approve, `jsn approvals approve ${APPROVAL} --profile dev506821`);
  assert.equal(row.commands.reject, `jsn approvals reject ${APPROVAL} --profile dev506821`);
  assert.doesNotMatch(row.commands.approve, /--force|--impersonate-writes/);
  assert.equal(row.target.state, '1');
  assert.equal(row.target.state_label, 'Open');
});

test('effective identity falls back to the SDK current-user helper, and unresolved identity fails closed', async () => {
  const sdk = fixture({ identity: 'sdk' });
  await run('list', { mine: true, limit: 50 }, sdk);
  const listed = sdk.calls.find(call => call[0] === 'list' && call[1] === 'sysapproval_approver');
  assert.equal(new URLSearchParams(listed[2]).get('sysparm_query'), `state=requested^approver=${ABEL}`);
  assert.ok(sdk.calls.some(call => call[0] === 'getCurrentUser'));

  const blocked = fixture();
  blocked.sdk.request = async url => { blocked.calls.push(['request', url]); throw Object.assign(new Error('unavailable'), { status: 404 }); };
  blocked.sdk.getCurrentUser = async () => null;
  await assert.rejects(run('list', { mine: true, limit: 50 }, blocked), /Cannot resolve the current user/);
  assert.equal(blocked.calls.some(call => call[0] === 'list' && call[1] === 'sysapproval_approver'), false, 'no unfiltered approver list is attempted');
});

test('show reads one exact approval, reports inaccessible target context, and keeps action commands', async () => {
  const app = fixture({ targetDenied: true });
  await run('show', { 'sys-id': APPROVAL }, app);
  const data = json(app);
  assert.equal(data.approval.sys_id, APPROVAL);
  assert.equal(data.approval.state, 'requested');
  assert.equal(data.target.sys_id, DOC);
  assert.equal(data.target.inaccessible, true);
  assert.match(data.warnings[0].message, /sc_req_item/);
  assert.equal(data.commands.approve, `jsn approvals approve ${APPROVAL} --profile dev506821`);
});

test('--for and history query both approval links without OR widening', async () => {
  const app = fixture();
  await run('list', { for: 'RITM0010001', mine: true, limit: 50 }, app);
  const listQuery = new URLSearchParams(app.calls.find(call => call[0] === 'list' && call[1] === 'sysapproval_approver')[2]).get('sysparm_query');
  assert.equal(listQuery, `state=requested^approver=${ABEL}^document_id=${DOC}^NQstate=requested^approver=${ABEL}^sysapproval=${DOC}`);

  const history = fixture();
  await run('history', { record: 'RITM0010001' }, history);
  const historyQuery = new URLSearchParams(history.calls.find(call => call[0] === 'list' && call[1] === 'sysapproval_approver')[2]).get('sysparm_query');
  assert.equal(historyQuery, `document_id=${DOC}^NQsysapproval=${DOC}`);
  const data = json(history);
  assert.equal(data.record.sys_id, DOC);
  assert.equal(data.record.table, 'sc_req_item');
  assert.equal(data.record.table_label, 'Requested Item');
  assert.equal(data.record.state, '1');
  assert.equal(data.record.state_label, 'Open');
  assert.equal(data.approvals[0].approval_id, APPROVAL);
  assert.equal(data.approvals[0].commands.inspect, `jsn approvals show ${APPROVAL} --profile dev506821`);
});

test('approve refuses without confirmation, then verifies the persisted state exactly once', async () => {
  const refused = fixture();
  await assert.rejects(run('approve', { 'sys-id': APPROVAL }, refused), error => {
    assert.equal(error.code, 'confirmation_required');
    assert.doesNotMatch(error.message, /Its approver is Abel/);
    return true;
  });
  assert.equal(refused.calls.some(call => call[0] === 'update'), false);

  const app = fixture();
  await run('approve', { 'sys-id': APPROVAL, force: true }, app);
  const updates = app.calls.filter(call => call[0] === 'update');
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0], ['update', 'sysapproval_approver', APPROVAL, { state: 'approved' }]);
  assert.equal(json(app).state.value, 'approved');
});

test('stale or mismatched decisions write once at most and never replay the update', async () => {
  const stale = fixture({ staleAfterFirstRead: true });
  await assert.rejects(run('approve', { 'sys-id': APPROVAL, force: true }, stale), /changed since it was read/);
  assert.equal(stale.calls.some(call => call[0] === 'update'), false);

  const mismatch = fixture({ updateIgnored: true });
  await assert.rejects(run('approve', { 'sys-id': APPROVAL, force: true }, mismatch), /did not persist/);
  assert.equal(mismatch.calls.filter(call => call[0] === 'update').length, 1);

  const denied = fixture({ updateDenied: true });
  await assert.rejects(run('reject', { 'sys-id': APPROVAL, force: true }, denied), error => error.status === 403);
  assert.equal(denied.calls.filter(call => call[0] === 'update').length, 1);
  assert.equal(denied.writes.join(''), '');
});

test('human list output names the target and next decision commands', async () => {
  const app = fixture({ format: 'styled' });
  await run('list', { mine: true, limit: 50 }, app);
  const text = app.writes.join('');
  assert.match(text, /RITM0010001/);
  assert.match(text, new RegExp(APPROVAL));
  assert.match(text, new RegExp(`jsn approvals approve ${APPROVAL}`));
  assert.match(text, new RegExp(`jsn approvals show ${APPROVAL}`));
});

test('generated commands pin the effective profile and impersonated actor without adding force gates', async () => {
  const app = fixture();
  await run('list', { mine: true, limit: 50, profile: 'dev506821', impersonate: 'abel.tuter' }, app);
  const row = json(app).records[0];
  for (const command of [row.commands.inspect, row.commands.approve, row.commands.reject]) {
    assert.match(command, /--profile dev506821/);
    assert.match(command, /--impersonate abel\.tuter/);
    assert.doesNotMatch(command, /--force|--impersonate-writes/);
  }
});

test('--query cannot escape the generated mine/state/record filters at its join boundary', async () => {
  for (const query of ['NQstate=approved', `ORapprover=${ADMIN}`, '^NQstate=approved', `^ORapprover=${ADMIN}`, ` ORapprover=${ADMIN}`, 'x=1^NQstate=approved', `ORDERBYsys_created_on^ORapprover=${ADMIN}`]) {
    for (const record of ['', DOC]) {
      const app = fixture();
      await assert.rejects(run('list', { mine: true, state: 'requested', for: record, query, limit: 50 }, app), /cannot contain \^NQ/);
      assert.equal(app.calls.length, 0, `no transport read for ${query}`);
    }
  }
});

test('--query preserves ordinary fields, scoped OR conditions and sorting directives', async () => {
  for (const query of ['order=1', 'state=requested^ORstate=not requested', 'ORDERBYsys_created_on', 'ORDERBYDESCsys_created_on']) {
    const app = fixture();
    await run('list', { mine: true, query, limit: 50 }, app);
    const listed = app.calls.find(call => call[0] === 'list' && call[1] === 'sysapproval_approver');
    assert.equal(new URLSearchParams(listed[2]).get('sysparm_query'), `state=requested^approver=${ABEL}^${query}`);
  }
});

test('--columns * keeps every raw field plus enrichment', async () => {
  const app = fixture();
  await run('list', { mine: true, columns: '*', limit: 50 }, app);
  const data = json(app);
  const row = data.records[0];
  assert.ok(data.columns.includes('comments'));
  assert.ok(data.columns.includes('order'));
  assert.ok(data.columns.includes('due_date'));
  assert.equal(row.comments.display_value, '');
  assert.equal(row.approval_id, APPROVAL);
  assert.equal(row.target.number, 'RITM0010001');
});

test('malformed target IDs are rejected without a read, and non-task documents do not advertise history', async () => {
  const malformed = fixture({ rows: [approval('requested', { sysapproval: field('abc/../sys_user', 'bad') })] });
  await run('show', { 'sys-id': APPROVAL }, malformed);
  assert.equal(malformed.calls.some(call => call[0] === 'listStrict' && call[1] === 'sc_req_item'), false);
  assert.equal(json(malformed).target.inaccessible, true);
  assert.match(json(malformed).warnings[0].message, /unusable target sys_id/);

  const document = fixture({
    targetTable: 'kb_knowledge',
    rows: [approval('requested', { sysapproval: field('', ''), document_id: field(DOC, 'KB0010001'), source_table: field('kb_knowledge', 'kb_knowledge') })],
  });
  await run('show', { 'sys-id': APPROVAL }, document);
  assert.equal(json(document).commands.history, undefined);
  assert.match(json(document).commands.target, new RegExp(`records get --table sc_req_item --sys-id ${DOC}`));
  assert.equal(json(document).target.sys_id, DOC);
});

test('a decision refuses when the confirmed assignee or target link drifts', async () => {
  const drift = fixture({ driftAfterFirstRead: true });
  await assert.rejects(run('approve', { 'sys-id': APPROVAL, force: true }, drift), /changed since it was read/);
  assert.equal(drift.calls.some(call => call[0] === 'update'), false);
});

test('submit validates the table and raw sys_id before confirmation or write', async () => {
  const app = fixture();
  await assert.rejects(run('submit', { table: '../sys_user', 'sys-id': APPROVAL, force: true }, app), /plain table name/);
  await assert.rejects(run('submit', { table: 'incident', 'sys-id': 'not-a-sys-id', force: true }, app), /raw 32-character sys_id/);
  assert.equal(app.calls.some(call => call[0] === 'update'), false);
});

test('a read-only profile refuses the decision before any write', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-approvals-ro-'));
  const configHome = path.join(home, 'config');
  const configDir = path.join(configHome, 'servicenow');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({
    default_profile: 'ro',
    profiles: { ro: { instance_url: INSTANCE, username: 'abel.tuter', auth_method: 'basic', read_only: true } },
  }), { mode: 0o600 });
  try {
    const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'jsn.js');
    const result = spawnSync(process.execPath, [cli, '--profile', 'ro', 'approvals', 'approve', APPROVAL, '--force', '--json'], {
      encoding: 'utf8', timeout: 10000,
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: configHome, JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_PROMPTS: '1' },
    });
    assert.notEqual(result.status, 0);
    assert.match(`${result.stdout}${result.stderr}`, /read-only/i);
    assert.match(`${result.stdout}${result.stderr}`, /read_only|Mutations are blocked/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
