import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { credKey } from '../src/auth/credential-store.js';

const execute = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));

const SCOPE_ID = 'a'.repeat(32);
const UPDATE_SET_ID = 'b'.repeat(32);
const USER_ID = 'c'.repeat(32);
const PROCESS_ID = '1'.repeat(32);
const LANE_ID = '2'.repeat(32);
const ACTIVITY_ID = '3'.repeat(32);
const CONTEXT_ID = '4'.repeat(32);

async function setupFixture(t, { readOnly = false } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jsn-playbooks-'));
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let body;
    try { body = rawBody ? JSON.parse(rawBody) : null; } catch { body = rawBody; }
    const url = new URL(req.url, 'http://fixture.invalid');
    requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body });
    res.setHeader('Content-Type', 'application/json');
    const send = result => res.end(JSON.stringify({ result }));

    if (url.pathname === '/angular.do') return send({});
    if (url.pathname.endsWith('/concoursepicker/application')) return send({ current: SCOPE_ID });
    if (url.pathname.endsWith('/concoursepicker/updateset')) return send({ current: { sysId: UPDATE_SET_ID } });

    if (url.pathname === '/api/now/graphql' && req.method === 'POST') {
      const vars = body?.variables || {};
      return res.end(JSON.stringify({
        data: {
          now: {
            pad: {
              updateProcessData: {
                process: {
                  sysId: { value: vars.process?.sysId || PROCESS_ID },
                  label: { value: vars.process?.label || 'Incident Triage' },
                  name: { value: 'incident_triage' },
                  status: { value: 'DRAFT' },
                  active: { value: true },
                  description: { value: vars.process?.description || '' },
                  sysScope: { value: SCOPE_ID, displayValue: 'Fixture App' },
                },
                lanes: (vars.lanes || []).map((l, i) => ({
                  sysId: { value: l.sysId || `${String(i + 2).repeat(32)}` },
                  label: { value: l.label || `Stage ${i + 1}` },
                })),
                activities: (vars.activities || []).map((a, i) => ({
                  sysId: { value: a.sysId || `${String(i + 5).repeat(32)}` },
                  label: { value: a.label || `Activity ${i + 1}` },
                })),
              },
            },
          },
        },
      }));
    }

    const [table, id] = url.pathname.split('/').slice(4);
    const sysparmQuery = url.searchParams.get('sysparm_query') || '';
    if (table === 'sys_user') return send([{ sys_id: USER_ID, user_name: 'fixture-user', name: 'Fixture' }]);
    if (table === 'sys_user_preference') return send([{ value: sysparmQuery.includes('apps.current_app') ? SCOPE_ID : UPDATE_SET_ID, user: USER_ID }]);
    if (table === 'sys_scope') {
      const record = { sys_id: SCOPE_ID, scope: 'x_fixture', name: 'Fixture App' };
      return send(id ? record : [record]);
    }
    if (table === 'sys_update_set') {
      const record = { sys_id: UPDATE_SET_ID, name: 'Feature', application: SCOPE_ID, state: 'in progress' };
      return send(id ? record : [record]);
    }
    if (table === 'sys_db_object') {
      return send(id ? { sys_id: USER_ID, name: 'sys_metadata', super_class: '' } : [{ sys_id: USER_ID, name: sysparmQuery.split('=')[1], super_class: USER_ID }]);
    }
    if (table === 'sys_pd_process_definition') {
      return send([{
        sys_id: { value: PROCESS_ID, display_value: PROCESS_ID },
        label: { value: 'Incident Triage', display_value: 'Incident Triage' },
        name: { value: 'incident_triage', display_value: 'incident_triage' },
        status: { value: 'DRAFT', display_value: 'Draft' },
        active: { value: 'true', display_value: 'true' },
        description: { value: 'Original description', display_value: 'Original description' },
        sys_scope: { value: SCOPE_ID, display_value: 'Fixture App' },
      }]);
    }
    if (table === 'sys_pd_context') {
      const row = {
        sys_id: { value: CONTEXT_ID, display_value: CONTEXT_ID },
        name: { value: 'Incident Triage Run 1', display_value: 'Incident Triage Run 1' },
        process_definition: { value: PROCESS_ID, display_value: 'Incident Triage' },
        state: { value: 'IN_PROGRESS', display_value: 'In Progress' },
        table: { value: 'incident', display_value: 'Incident' },
        sys_created_on: { value: '2026-12-06 01:00:00', display_value: '2026-12-06 01:00:00' },
        sys_updated_on: { value: '2026-12-06 01:05:00', display_value: '2026-12-06 01:05:00' },
      };
      return send(id ? row : [row]);
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ error: { message: `Unhandled ${req.method} ${url.pathname}` } }));
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  });

  const instance = `http://127.0.0.1:${server.address().port}`;
  await fs.chmod(dir, 0o700);
  await fs.mkdir(path.join(dir, 'servicenow', 'credentials'), { recursive: true, mode: 0o700 });
  await fs.chmod(path.join(dir, 'servicenow'), 0o700);
  await fs.chmod(path.join(dir, 'servicenow', 'credentials'), 0o700);
  await fs.writeFile(path.join(dir, 'servicenow', 'config.json'), JSON.stringify({
    default_profile: 'fixture',
    profiles: {
      fixture: {
        instance_url: instance,
        username: 'fixture-user',
        auth_method: 'basic',
        skip_confirmations: true,
        read_only: readOnly,
      },
    },
  }));
  await fs.writeFile(
    path.join(dir, 'servicenow', 'credentials', `${credKey(instance, 'fixture-user')}.json`),
    JSON.stringify({ auth_method: 'basic', username: 'fixture-user', password: 'fixture-password' }),
    { mode: 0o600 },
  );

  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(SN_|SERVICENOW_|JSN_ALWAYS_WARM)/i.test(k)));
  Object.assign(env, {
    HOME: dir,
    XDG_CONFIG_HOME: dir,
    XDG_CACHE_HOME: dir,
    PATH: '',
    SN_USERNAME: 'fixture-user',
    SN_PASSWORD: 'fixture-password',
    JSN_ALLOW_PLAINTEXT_CREDENTIAL_STORAGE: '1',
    JSN_NO_VERSION_CHECK: '1',
    JSN_NO_SKILL_CHECK: '1',
    JSN_NO_PROMPTS: '1',
  });

  async function jsn(args) {
    requests.length = 0;
    try {
      const out = await execute(process.execPath, [cli, ...args], { cwd: dir, env, timeout: 15000 });
      return { ...out, code: 0 };
    } catch (error) {
      return error;
    }
  }

  return { jsn, requests };
}

test('playbooks update sends updateProcessData GraphQL mutation with lanes and activities', async t => {
  const { jsn, requests } = await setupFixture(t);
  const payload = JSON.stringify({
    lanes: [{ sysId: LANE_ID, label: 'Triage Stage', order: 1 }],
    activities: [{ sysId: ACTIVITY_ID, label: 'Assign Group', lane: LANE_ID, order: 1 }],
  });

  const result = await jsn([
    'playbooks', 'update', 'Incident Triage',
    '--data', payload,
    '--expect-scope', 'x_fixture',
    '--expect-update-set', 'Feature',
    '--json',
  ]);

  assert.equal(result.code, 0, result.stdout + result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.process.sysId.value, PROCESS_ID);
  assert.equal(parsed.data.lanes.length, 1);
  assert.equal(parsed.data.lanes[0].label.value, 'Triage Stage');
  assert.equal(parsed.data.activities.length, 1);
  assert.equal(parsed.data.activities[0].label.value, 'Assign Group');

  const gql = requests.filter(r => r.path === '/api/now/graphql' && r.method === 'POST');
  assert.equal(gql.length, 1);
  assert.equal(gql[0].body.operationName, 'snPdDataManager');
  assert.match(gql[0].body.query, /updateProcessData/);
  assert.equal(gql[0].body.variables.process.sysId, PROCESS_ID);
  assert.equal(gql[0].body.variables.lanes.length, 1);
  assert.equal(gql[0].body.variables.activities.length, 1);
});

test('playbooks update --dry-run previews updateProcessData without writing even on a read-only profile', async t => {
  const { jsn, requests } = await setupFixture(t, { readOnly: true });
  const payload = JSON.stringify({
    lanes: [{ label: 'Preview Stage', order: 1 }],
  });

  const result = await jsn([
    'playbooks', 'update', 'Incident Triage',
    '--data', payload,
    '--dry-run',
    '--json',
  ]);

  assert.equal(result.code, 0, result.stdout + result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.dry_run, true);
  assert.equal(parsed.data.variables.process.sysId, PROCESS_ID);
  assert.equal(parsed.data.variables.lanes.length, 1);

  const writes = requests.filter(r => r.method !== 'GET' && r.path !== '/angular.do');
  assert.deepEqual(writes, []);
});

test('playbooks update is refused on a read-only profile with zero writes', async t => {
  const { jsn, requests } = await setupFixture(t, { readOnly: true });
  const result = await jsn([
    'playbooks', 'update', 'Incident Triage',
    '--data', JSON.stringify({ lanes: [{ label: 'Blocked Stage' }] }),
    '--json',
  ]);

  assert.notEqual(result.code, 0);
  assert.match(result.stdout + result.stderr, /read-only/i);
  const writes = requests.filter(r => r.method !== 'GET' && r.path !== '/angular.do');
  assert.deepEqual(writes, []);
});

test('playbooks executions lists sys_pd_context runs with filtering and limit', async t => {
  const { jsn, requests } = await setupFixture(t);
  const result = await jsn([
    'playbooks', 'executions',
    '--playbook', 'Incident Triage',
    '--state', 'IN_PROGRESS',
    '--limit', '10',
    '--json',
  ]);

  assert.equal(result.code, 0, result.stdout + result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.table, 'sys_pd_context');
  assert.equal(parsed.data.count, 1);
  assert.equal(parsed.data.executions[0].sys_id.value, CONTEXT_ID);

  const ctxReq = requests.find(r => r.path === '/api/now/table/sys_pd_context');
  assert.ok(ctxReq, 'expected GET /api/now/table/sys_pd_context');
  assert.equal(ctxReq.query.sysparm_limit, '10');
  assert.match(ctxReq.query.sysparm_query, new RegExp(`process_definition=${PROCESS_ID}`));
  assert.match(ctxReq.query.sysparm_query, /state=IN_PROGRESS/);
});

test('playbooks executions show inspects a single sys_pd_context run', async t => {
  const { jsn, requests } = await setupFixture(t);
  const result = await jsn([
    'playbooks', 'executions', 'show', CONTEXT_ID,
    '--json',
  ]);

  assert.equal(result.code, 0, result.stdout + result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.table, 'sys_pd_context');
  assert.equal(parsed.data.execution.sys_id.value, CONTEXT_ID);

  const ctxReq = requests.find(r => r.path === `/api/now/table/sys_pd_context/${CONTEXT_ID}`);
  assert.ok(ctxReq, 'expected GET /api/now/table/sys_pd_context/<sys_id>');
});
