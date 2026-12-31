import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateReadQuery, assertWriteQuery, queryDiagnostics } from '../src/query-validate.js';
import { recordsCmd } from '../src/commands/records.js';
import { makeApp } from './support/app-test-helpers.js';
import { queryMetadataFixture } from './support/query-metadata-fixture.js';

const execute = promisify(execFile);
const id = value => value.repeat(32);

// Windows cmd.exe reads an unquoted > or < as redirection and cuts the argument
// there, so jsn receives a fragment of the filter. Each fragment below arrives
// as a normal string the parser can pass through with a warning; the instance
// then runs it unfiltered and jsn exits 0. Refuse before any request instead.
const TRUNCATED = [
  { query: '"sys_created_on', why: 'cmd.exe left the opening quote when it redirected the rest' },
  { query: "'\"sys_created_on", why: 'cmd.exe left both quotes when it redirected the rest' },
  { query: 'sys_created_on', why: 'unquoted filter cut at the operator' },
  { query: 'sys_created_on>', why: 'the value after > went to the redirect target' },
  { query: 'sys_created_on>=', why: 'the value after >= went to the redirect target' },
  { query: 'sys_created_on<', why: 'the value after < went to the redirect target' },
];

function gate() {
  const calls = [];
  const sdk = {
    listStrict: async (table) => {
      calls.push({ method: 'listStrict', table });
      return [{ sys_id: id('a'), user_name: 'fixture' }];
    },
    list: async (table, params, opts) => {
      calls.push({ method: 'list', table, query: params.get('sysparm_query') });
      return queryMetadataFixture(table, params, opts, 'change_request', ['sys_id', 'sys_created_on', 'active']) || [];
    },
  };
  return { app: makeApp({ sdk }), calls };
}

test('a shell-truncated query is refused as invalid before any provider traffic, and a filtered mutation refuses it with zero writes', async () => {
  for (const item of TRUNCATED) {
    const f = gate();
    await assert.rejects(validateReadQuery(f.app, { table: 'change_request', query: item.query }), (error) => {
      assert.equal(error.query_validation?.state, 'invalid', `${item.query}: ${item.why}`);
      const diagnostic = error.query_validation.diagnostics.find(entry => entry.code === 'truncated_query');
      assert.ok(diagnostic, `${item.query}: names the truncation`);
      assert.match(diagnostic.message, /redirection|no operator|no value/);
      assert.match(diagnostic.hint, /RELATIVEGT/);
      return true;
    }, `${item.query}: ${item.why}`);
    assert.deepEqual(f.calls, [], `${item.query}: no identity, metadata or record read`);
  }
  for (const item of TRUNCATED) {
    const f = gate();
    f.app.sdk.delete = async () => { f.calls.push({ method: 'delete' }); };
    await assert.rejects(assertWriteQuery(f.app, { table: 'change_request', query: item.query }), /truncated_query/);
    assert.deepEqual(f.calls, [], `${item.query}: no count, no write`);
  }
});

test('intact filters are unchanged, including an empty value after = and a text search', async () => {
  const accepted = ['active=', 'sys_created_onRELATIVEGT@day@ago@7', 'sys_created_on>javascript:gs.daysAgoStart(7)', 'active=true^ORDERBYsys_created_on'];
  for (const query of accepted) {
    const f = gate();
    const verdict = await validateReadQuery(f.app, { table: 'change_request', query });
    assert.notEqual(verdict.state, 'invalid', `${query} is not refused`);
    assert.equal(verdict.query, query, `${query} bytes preserved`);
  }

  // 123TEXTQUERY321 is the platform's text search, not a column. A child table inherits its parent's text index.
  const search = async (query, indexed = 'task', run = validateReadQuery, extra = {}) => {
    const tables = { [`name=change_request`]: { sys_id: id('a'), name: 'change_request', super_class: id('c') }, [`sys_id=${id('c')}`]: { sys_id: id('c'), name: 'task', super_class: '' } };
    const sdk = { listStrict: async (table, params, opts = {}) => {
      const sent = params.get('sysparm_query');
      if (table === 'sys_user') return [{ sys_id: id('b'), user_name: 'fixture' }];
      if (table === 'sys_db_object') return [tables[sent]];
      if (!sent.includes('text_index=true')) return queryMetadataFixture(table, params, opts, 'change_request', ['sys_id', 'active']);
      if (indexed === 'denied') throw Object.assign(new Error('denied'), { status: 403 });
      return sent.match(/nameIN([^^]*)/)[1].split(',').filter(name => name === indexed).map(name => ({ name }));
    }, ambSession: async () => { throw new Error('no live channel in this fixture'); } };
    return run(makeApp({ sdk, ...extra }), { table: 'change_request', query });
  };
  for (const query of ['123TEXTQUERY321=email', 'GOTO123TEXTQUERY321=email', 'active=true^ORactive=false^123TEXTQUERY321=email^ORDERBYactive']) {
    const verdict = await search(query);
    assert.equal(verdict.query, query, `${query} bytes preserved`);
    assert.deepEqual(queryDiagnostics(verdict).warnings, [], `${query}: a text search on an indexed table has nothing wrong with it`);
    await assert.rejects(search(query, 'task', assertWriteQuery), /refused: .*text_search.*cannot check which records/, `${query}: a filtered write is still refused`);
  }
  for (const [query, warning, indexed] of [
    ['123TEXTQUERY321=email', /change_request has no text index, its own or inherited, so it finds nothing/, ''],
    ['123TEXTQUERY321=email', /whether change_request has a text index could not be read/, 'denied'],
    ['active=true^OR123TEXTQUERY321=email', /\^OR and \^NQ do not widen it/], ['123TEXTQUERY321=email^ORactive=true', /\^OR and \^NQ do not widen it/],
    ['123TEXTQUERY321=email^active=true^NQactive=false', /\^OR and \^NQ do not widen it/],
    ['GOTO123TEXTQUERY321=email', /has no text index/, ''],
    // The instance ignores these two names and returns every row, and reads != as =.
    ['123textquery321=email', /"123textquery321" is not visible/], ['123TEXTQUERY=email', /"123TEXTQUERY" is not visible/], ['123TEXTQUERY321!=email', /"123TEXTQUERY321" is not visible/],
  ]) {
    const { warnings } = queryDiagnostics(await search(query, indexed));
    assert.equal(warnings.length, 1, `${query}: ${warnings}`);
    assert.match(warnings[0], warning, query);
  }
  // A watch promises to report a filter it could not verify, before it connects.
  const commands = [], events = [];
  recordsCmd(handler => handler).builder({ command(spec) { commands.push(spec); return this; } });
  const watch = commands.find(spec => spec.command.startsWith('watch'));
  const watching = (app, argv) => watch.handler({ ...argv, state: 'never', reconnect: false }, app);
  await assert.rejects(search('123TEXTQUERY321=email', 'task', watching, { output: { writeEvent: (event, { line }) => events.push([event.type, event.state, line]) } }), /no live channel/);
  assert.deepEqual(events[0].slice(0, 2), ['query_validation', 'unsupported']);
  assert.match(events[0][2], /is a text search, so jsn cannot check which records it matches/);
});

test('records aggregate never reaches the instance with a cut filter', async () => {
  const checkout = fileURLToPath(new URL('../../', import.meta.url));
  const cli = path.join(checkout, 'cli/bin/jsn.js');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'jsn-1007-'));
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    requests.push({ path: url.pathname, query: url.searchParams.get('sysparm_query') });
    res.setHeader('Content-Type', 'application/json');
    const table = url.pathname.split('/')[4];
    const result = table === 'sys_db_object'
      ? [{ sys_id: id('A'), name: 'change_request', super_class: '' }]
      : table === 'sys_dictionary'
        ? ['sys_id', 'sys_created_on', 'active'].map(element => ({ name: 'change_request', element, internal_type: 'string', reference: '' }))
        : table === 'sys_user'
          ? [{ sys_id: id('b'), user_name: 'fixture' }]
          : { stats: { count: '0' } };
    res.end(JSON.stringify({ result }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await fs.mkdir(path.join(directory, 'servicenow'), { recursive: true });
    await fs.writeFile(path.join(directory, 'servicenow/config.json'), JSON.stringify({ default_profile: 'fixture', profiles: {
      fixture: { instance_url: `http://127.0.0.1:${server.address().port}`, auth_method: 'basic', username: 'fixture' },
    } }));
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(SN_|SERVICENOW_|JSN_)/i.test(name)));
    Object.assign(env, { HOME: directory, XDG_CONFIG_HOME: directory, XDG_CACHE_HOME: directory, JSN_NO_VERSION_CHECK: '1',
      JSN_NO_SKILL_CHECK: '1', JSN_NO_PROMPTS: '1', JSN_NO_HEADER: '1', SN_USERNAME: 'fixture', SN_PASSWORD: 'synthetic-probe-password' });
    const run = args => execute(process.execPath, [cli, ...args], { cwd: directory, env, timeout: 20000 })
      .then(stdout => ({ code: 0, stdout }))
      .catch(error => ({ code: error.code, stdout: error.stdout || '', stderr: error.stderr || '' }));

    const cut = await run(['records', 'aggregate', '--table', 'change_request', '--query', 'sys_created_on>', '--json']);
    assert.notEqual(cut.code, 0, 'a cut filter exits nonzero');
    assert.deepEqual(requests, [], 'nothing reached the instance');
    assert.match(cut.stdout, /truncated_query/);

    const intact = await run(['records', 'aggregate', '--table', 'change_request', '--query', 'sys_created_onRELATIVEGT@day@ago@7', '--json']);
    assert.equal(intact.code, 0, intact.stdout);
    assert.ok(requests.some(call => call.query === 'sys_created_onRELATIVEGT@day@ago@7'), 'the documented alternative still runs');
  } finally {
    await new Promise(resolve => server.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  }
});
