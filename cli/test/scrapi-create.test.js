import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scrapiCmd } from '../src/commands/scrapi.js';

const CLI = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
const DEF = 'a'.repeat(32);
const OP = 'b'.repeat(32);
const SCOPE = 'c'.repeat(32);

function fixture({ namespace = '2317884', context = { application_id: 'global', scope: 'global' } } = {}) {
  const commands = [];
  scrapiCmd(fn => fn).builder({ command(c) { commands.push(c); return this; } });
  const handler = commands.find(c => c.command === 'create').handler;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-scrapi-create-'));
  const script = path.join(dir, 'get.js');
  fs.writeFileSync(script, '(function process(request, response) { response.setBody({}); })(request, response);');
  const creates = [];
  let data, meta;
  const app = {
    mutationContext: context,
    getEffectiveInstance: () => 'https://fixture.invalid',
    ok(value, opts) { data = value; meta = opts; },
    sdk: {
      create: async (table, body) => {
        creates.push({ table, body });
        if (table === 'sys_ws_definition') {
          const ns = body.namespace ?? namespace;
          if (ns == null) return { sys_id: DEF, ...body };
          return { sys_id: DEF, ...body, namespace: ns, base_uri: `/api/${ns}/${body.service_id}` };
        }
        return { sys_id: OP, ...body };
      },
      resolveScope: async () => SCOPE,
    },
  };
  const run = args => handler({ name: 'Fixture API', 'service-id': 'fixture_api', resource: [`get=GET:/items:${script}`], ...args }, app);
  return { run, creates, get data() { return data; }, get meta() { return meta; }, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('real CLI: scrapi create without --namespace is not refused for the missing flag', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-scrapi-home-'));
  try {
    const result = spawnSync(process.execPath, [CLI, 'scrapi', 'create', '--name', 'A', '--service-id', 'a', '--resource', 'x=GET:/x:./x.js', '--json'],
      { env: { PATH: process.env.PATH, HOME: home, JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_PROMPTS: '1' }, encoding: 'utf8' });
    assert.notEqual(result.status, 0, 'still needs an instance');
    assert.doesNotMatch(`${result.stdout}${result.stderr}`, /--namespace/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('without --namespace the API is created with no namespace, so the instance sets it from the scope, and the output names it', async () => {
  const f = fixture();
  try {
    await f.run({});
    const [definition] = f.creates;
    assert.equal(definition.table, 'sys_ws_definition');
    assert.equal(Object.hasOwn(definition.body, 'namespace'), false);
    assert.equal(definition.body.sys_scope, 'global');
    assert.equal(f.data.api_definition.namespace, '2317884');
    assert.equal(f.data.api_definition.base_uri, '/api/2317884/fixture_api');
    assert.match(f.meta.summary, /namespace 2317884/);
    assert.match(f.meta.notice, /Namespace 2317884 was set by the instance from the company code of the global scope/);
  } finally { f.cleanup(); }
});

test('a scoped API gets its namespace from the instance too, and --namespace is still sent when given', async () => {
  const scoped = fixture({ namespace: 'x_acme_app', context: { application_id: SCOPE, scope: 'x_acme_app' } });
  try {
    await scoped.run({});
    assert.equal(Object.hasOwn(scoped.creates[0].body, 'namespace'), false);
    assert.match(scoped.meta.notice, /Namespace x_acme_app was set by the instance from the x_acme_app scope/);
  } finally { scoped.cleanup(); }
  const hidden = fixture({ namespace: null });
  try {
    await hidden.run({});
    assert.equal(hidden.data.api_definition.namespace, null);
    assert.match(hidden.meta.notice, /The instance set the namespace; the reply did not show it/);
  } finally { hidden.cleanup(); }
  const given = fixture();
  try {
    await given.run({ namespace: 'slapi' });
    assert.equal(given.creates[0].body.namespace, 'slapi');
    assert.equal(given.data.api_definition.namespace, 'slapi');
    assert.doesNotMatch(given.meta.notice, /set by the instance/);
  } finally { given.cleanup(); }
});
