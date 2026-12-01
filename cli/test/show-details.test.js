import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as helpers from '../src/helpers.js';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';
import { makeApp } from './support/app-test-helpers.js';
import { findCommand, wrapHandler } from './support/command-test-helpers.js';

const ID = 'a'.repeat(32), CHILD = 'b'.repeat(32);
const field = (value, display_value = value) => ({ value, display_value });
const CASES = [
  { command: 'restmessage', key: '_methods', title: 'Methods', parent: 'sys_rest_message', table: 'sys_rest_message_fn', query: `rest_message=${ID}^ORDERBYfunction_name`,
    child: { function_name: field('Get pay'), rest_message: field(ID, 'Example'), http_method: field('get', 'GET'), rest_endpoint: field('https://api.example.test/pay'), sys_id: field(CHILD) }, label: 'GET https://api.example.test/pay  (Get pay)' },
  { command: 'soapmessages', key: '_functions', title: 'Functions', parent: 'sys_soap_message', table: 'sys_soap_message_function', query: `soap_message=${ID}^ORDERBYfunction_name`,
    child: { function_name: field('GetQuote'), soap_message: field(ID, 'Example'), sys_id: field(CHILD) }, label: 'GetQuote' },
  { command: 'aliases', key: '_connections', title: 'Connections', parent: 'sys_alias', table: 'sys_connection', query: `connection_alias=${ID}^ORDERBYname`,
    child: { name: field('Payroll'), connection_alias: field(ID, 'Example'), credential: field('c'.repeat(32), 'Payroll basic'), sys_id: field(CHILD) }, label: 'Payroll → Payroll basic' },
];
const BLOCK = { limit: 100, has_more: false, coverage: 'visible_rows_only', visibility: 'Subject to field/row ACLs; empty results do not prove no related records.' };
const childLines = c => `  ${c.title} (1):\n    ${c.label}\n      → jsn records get --table ${c.table} --sys-id ${CHILD}\n`;
const IMPORT_LINES = `  Import rows: 7\n    → jsn records list --table sys_import_set_row --query "sys_import_set=${ID}" --limit 200\n`;

async function withCli(respond, body) {
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    res.setHeader('Content-Type', 'application/json');
    const { status = 200, json } = respond(url);
    res.statusCode = status;
    res.end(JSON.stringify(json));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'jsn-show-details-'));
  fs.mkdirSync(path.join(dir, 'servicenow'));
  fs.writeFileSync(path.join(dir, 'servicenow/config.json'), JSON.stringify({ default_profile: 'fixture', profiles: { fixture: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic', read_only: true } } }));
  const env = loopbackFixtureEnv({ HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, JSN_DATA_HOME: path.join(dir, 'data'), SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret', JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1' });
  const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));
  try {
    await body(async args => (await promisify(execFile)(process.execPath, [...loopbackCredentialArgs, cli, ...args], { env, cwd: dir, timeout: 20000 })).stdout);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
// Only the exact parent and child reads are answered; any other query gets no rows.
const world = children => url => {
  const table = url.pathname.split('/').pop(), query = url.searchParams.get('sysparm_query') || '';
  if (url.pathname.startsWith('/api/now/stats/')) return { json: { result: { stats: { count: query === `sys_import_set=${ID}` ? '7' : '0' } } } };
  if (!url.pathname.startsWith('/api/now/table/')) return { json: { result: [] } };
  if (['sys_import_set', ...CASES.map(c => c.parent)].includes(table) && query === `sys_id=${ID}`) return { json: { result: [{ sys_id: field(ID), name: field('Example'), number: field('ISET0010001') }] } };
  const c = CASES.find(item => item.table === table && item.query === query);
  const fields = (url.searchParams.get('sysparm_fields') || '').split(',');
  return { json: { result: c ? children(c).slice(0, Number(url.searchParams.get('sysparm_limit'))).map(row => Object.fromEntries(Object.entries(row).filter(([name]) => fields.includes(name)))) : [] } };
};

const FORMATS = [['--json'], [], ['--quiet'], ['--csv'], ['--markdown'], ['--get', 'data.sys_id.value']];

for (const c of CASES) {
  test(`${c.command} show: related rows are data, and only the styled view prints the lines`, async () => withCli(world(() => [c.child]), async run => {
    for (const args of [['--json'], []]) {
      const envelope = JSON.parse(await run([c.command, 'show', ID, ...args]));
      assert.equal(envelope.ok, true);
      assert.deepEqual(envelope.data[c.key], { ...BLOCK, table: c.table, records: [c.child] });
    }
    assert.deepEqual(JSON.parse(await run([c.command, 'show', ID, '--get', `data.${c.key}.records[0].sys_id.value`])), CHILD);
    for (const args of FORMATS) assert.ok(!(await run([c.command, 'show', ID, ...args])).includes(`${c.title} (1)`), args.join(' '));
    assert.ok((await run([c.command, 'show', ID, '--styled'])).startsWith(childLines(c)));
  }));
}

test('import show: the row count is data, and only the styled view prints the line', async () => withCli(world(() => []), async run => {
  for (const args of [['--json'], []]) assert.deepEqual(JSON.parse(await run(['import', 'show', ID, ...args])).data._import_rows, { count: 7 });
  for (const args of FORMATS) assert.ok(!(await run(['import', 'show', ID, ...args])).includes('Import rows'), args.join(' '));
  assert.ok((await run(['import', 'show', ID, '--styled'])).startsWith(IMPORT_LINES));
}));

test('import show: a count denied by both reads is unavailable, never zero', async () => withCli(url =>
  url.pathname.endsWith('sys_import_set_row') ? { status: 403, json: { error: { message: 'Denied' } } } : world(() => [])(url), async run => {
  const rows = JSON.parse(await run(['import', 'show', ID, '--json'])).data._import_rows;
  assert.equal(rows.count, null);
  assert.equal(typeof rows.error, 'string');
  assert.ok((await run(['import', 'show', ID, '--styled'])).startsWith('  Import rows: (unavailable)\n'));
}));

test('no related rows: an empty list in JSON and no heading in the styled view', async () => withCli(world(() => []), async run => {
  for (const c of CASES) {
    assert.deepEqual(JSON.parse(await run([c.command, 'show', ID, '--json'])).data[c.key].records, []);
    assert.ok(!(await run([c.command, 'show', ID, '--styled'])).includes(`${c.title} (`));
  }
}));

test('related rows follow --display-values', async () => withCli(world(c => [c.child]), async run => {
  for (const c of CASES) for (const [mode, part] of [['raw', 'value'], ['display', 'display_value'], ['both']]) {
    const [row] = JSON.parse(await run([c.command, 'show', ID, '--display-values', mode, '--json'])).data[c.key].records;
    assert.deepEqual(row, part ? Object.fromEntries(Object.entries(c.child).map(([name, value]) => [name, value[part]])) : c.child, `${c.command} ${mode}`);
  }
}));

test('a related row of another record, or one with no parent, fails the command', async () => {
  for (const other of [field('d'.repeat(32), 'Example'), undefined]) await withCli(world(c => [c.child, { ...c.child, [c.query.split('=')[0]]: other }]), async run => {
    for (const c of CASES) await assert.rejects(run([c.command, 'show', ID, '--json']), error => error.code === 1 && !error.stdout.includes(ID) && (error.stdout + error.stderr).includes(`${c.table} returned a row of a different record.`), c.command);
  });
});

test('more than 100 related rows are cut and reported as such', async () => withCli(world(c => Array.from({ length: 101 }, () => c.child)), async run => {
  for (const c of CASES) {
    const block = JSON.parse(await run([c.command, 'show', ID, '--json'])).data[c.key];
    assert.deepEqual([block.records.length, block.has_more], [100, true]);
    assert.ok((await run([c.command, 'show', ID, '--styled'])).startsWith(`  ${c.title} (first 100):\n`));
  }
}));

test('a denied or malformed related read fails the command instead of showing no rows', async () => {
  for (const reply of [{ status: 403, json: { error: { message: 'Denied' } } }, { json: { unexpected: true } }]) {
    await withCli(url => CASES.some(c => url.pathname.endsWith(`/${c.table}`)) ? reply : world(() => [])(url), async run => {
      for (const c of CASES) await assert.rejects(run([c.command, 'show', ID, '--json']), error => error.code === 1 && !error.stdout.includes(ID) && /Denied|Malformed table response/.test(error.stdout + error.stderr), c.command);
    });
  }
});

test('the interactive picker passes the lines to the output layer and prints nothing itself', async t => {
  mock.module('../src/helpers.js', { namedExports: { ...helpers, canPrompt: () => true, interactiveList: async () => ({ sys_id: field(ID), name: field('Example') }) } });
  const { aliasesCmd } = await import('../src/commands/aliases.js');
  const c = CASES.find(item => item.command === 'aliases');
  const app = makeApp({ format: 'auto', sdk: { listStrict: async () => [c.child] } });
  const log = t.mock.method(console, 'log', () => {});
  await findCommand(aliasesCmd(wrapHandler), 'list').handler({ app, limit: 20 });
  assert.equal(log.mock.callCount(), 0);
  assert.deepEqual(app.lastOk.data._connections.records, [c.child]);
  assert.equal(`${app.lastOk.opts.details.join('\n')}\n`, childLines(c));
});
