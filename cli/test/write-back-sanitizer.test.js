import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loopbackCredentialArgs, loopbackFixtureEnv } from './support/loopback-credential-fixture.mjs';
import { credKey } from '../src/auth/credential-store.js';

const ID = 'a'.repeat(32);
const TABLE_ID = 'd'.repeat(32);
const cli = fileURLToPath(new URL('../bin/jsn.js', import.meta.url));

// A loopback Table API fixture with dictionary types. `store` receives each
// PUT field and returns what the instance persists, so sanitizer rewrites and
// drops can be simulated without changing the CLI payload.
async function withCli({ table, row, dictionary, store = (_field, value) => value, profile = 'basic', savedAuthMethod = profile }, test) {
  const tableRow = { sys_id: ID, ...row };
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url, 'http://fixture.invalid');
      const query = url.searchParams.get('sysparm_query') || '';
      const send = (result, headers = {}) => {
        res.writeHead(200, { 'Content-Type': 'application/json', ...headers });
        res.end(JSON.stringify({ result }));
      };
      requests.push({ method: req.method, path: url.pathname, query });
      if (url.pathname === '/api/now/table/sys_db_object') {
        const named = /^name=(\w+)$/.exec(query)?.[1];
        return send(named === table ? [{
          sys_id: TABLE_ID, name: table, super_class: '', sys_scope: 'global', sys_package: 'global', sys_class_name: 'sys_db_object',
        }] : []);
      }
      if (url.pathname === '/api/now/table/sys_dictionary') {
        const names = /^nameIN([^?]+?)(?:\^|$)/.exec(query)?.[1]?.split(',') || [];
        const rows = names.flatMap(owner => Object.entries(dictionary[owner] || {}).map(([element, type], index) => ({
          sys_id: String(index + 1).padStart(32, '0'), name: owner, element, internal_type: type, reference: '',
        })));
        return send(rows, { 'X-Total-Count': String(rows.length) });
      }
      const tableMatch = new RegExp(`^/api/now/table/${table}(?:/${ID})?$`).exec(url.pathname);
      if (!tableMatch) return send([]);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
      if (req.method === 'PUT' || req.method === 'PATCH') {
        for (const [field, value] of Object.entries(body)) if (field !== 'sys_id') tableRow[field] = store(field, value);
        return send(tableRow);
      }
      const fields = url.searchParams.get('sysparm_fields')?.split(',') || Object.keys(tableRow);
      const displayAll = url.searchParams.get('sysparm_display_value') === 'all';
      const record = Object.fromEntries(fields.filter(field => Object.hasOwn(tableRow, field))
        .map(field => [field, displayAll ? { value: tableRow[field], display_value: tableRow[field] } : tableRow[field]]));
      return send(url.pathname.endsWith(`/${ID}`) ? record : [record]);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const instance = `http://127.0.0.1:${server.address().port}`;
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-write-back-html-')));
  fs.mkdirSync(path.join(dir, 'servicenow', 'credentials'), { recursive: true, mode: 0o700 });
  const savedProfile = profile === 'basic'
    ? { instance_url: instance, auth_method: 'basic' }
    : { instance_url: instance, username: 'fixture-user', ...(savedAuthMethod ? { auth_method: savedAuthMethod } : {}) };
  fs.writeFileSync(path.join(dir, 'servicenow/config.json'), JSON.stringify({
    default_profile: profile, profiles: { [profile]: savedProfile },
  }));
  if (profile === 'gck') {
    fs.writeFileSync(path.join(dir, 'servicenow', 'credentials', `${credKey(instance, 'fixture-user')}.json`),
      JSON.stringify({ auth_method: 'gck', username: 'fixture-user', access_token: 'fixture-token', cookies: 'JSESSIONID=fixture' }),
      { mode: 0o600 });
  }
  const baseEnv = {
    HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, JSN_DATA_HOME: path.join(dir, 'data'),
    JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_HEADER: '1', JSN_NO_PROMPTS: '1',
  };
  const env = profile === 'basic'
    ? loopbackFixtureEnv({ ...baseEnv, SN_USERNAME: 'fixture', SN_PASSWORD: 'fixture-secret' })
    : Object.fromEntries([...Object.entries(process.env).filter(([key]) => !/^(SN_|SERVICENOW_|JSN_)/i.test(key)), ...Object.entries(baseEnv)]);
  const argsPrefix = profile === 'basic' ? loopbackCredentialArgs : [];
  const run = args => new Promise(resolve => {
    execFile(process.execPath, [...argsPrefix, cli, ...args, '--json'], { env, cwd: dir, timeout: 20000 },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr, requests }));
  });
  try {
    await test(run, { requests, tableRow });
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('write-back comparison uses dictionary field types and HTML sanitizer normalization', () => {
  it('reports sanitizer changes on html fields as information and lets --strict pass', async () => {
    const storedRichText = '<a href="/sp?id&#61;kb_article_view&sys_kb_id=abc" rel="external noopener noreferrer nofollow">Article</a>';
    await withCli({
      table: 'item_option_new',
      row: { rich_text: '<p>old</p>', acceptance_criteria: 'old', help_text: '<p>old</p>' },
      dictionary: { item_option_new: { rich_text: 'html', acceptance_criteria: 'html', help_text: 'translated_html' } },
      store: (field, value) => field === 'rich_text' ? storedRichText
        : field === 'acceptance_criteria' ? String(value).replaceAll("'", '&#39;')
          : field === 'help_text' ? '<a href="/x">l</a>' : value,
    }, async run => {
      const result = await run([
        'records', 'update', '--table', 'item_option_new', '--sys-id', ID,
        '-f', 'rich_text=<a href="/sp?id=kb_article_view&sys_kb_id=abc" rel="external">Article</a>',
        '-f', "acceptance_criteria=but can't change", '-f', 'help_text=<a href=/x>l</a>', '--strict',
      ]);
      assert.equal(result.code, 0, result.stderr + result.stdout);
      assert.match(result.stderr, /ℹ field "rich_text" was stored with sanitizer changes/);
      assert.match(result.stderr, /ℹ field "acceptance_criteria" was stored with sanitizer changes/);
      assert.match(result.stderr, /ℹ field "help_text" was stored with sanitizer changes/);
      assert.doesNotMatch(result.stderr, /was not persisted/);
      assert.doesNotMatch(result.stderr, /write-mode metadata/);
    });
  });

  it('keeps exact mismatches for non-html fields and meaningful html changes', async () => {
    await withCli({
      table: 'item_option_new',
      row: { label: 'old', rich_text: '<p>old</p>', help_text: '<p>old</p>', description: '<p>old</p>', tooltip: '<p>old</p>' },
      dictionary: {
        item_option_new: {
          label: 'string', rich_text: 'html', help_text: 'translated_html', description: 'html', tooltip: 'html',
        },
      },
      store: (field, value) => field === 'label' ? String(value).replaceAll("'", '&#39;')
        : field === 'help_text' ? '<a href="/evil" rel="noopener noreferrer nofollow">x</a>'
          : field === 'description' ? '<a href="/x" />l</a>'
            : field === 'tooltip' ? '<a href="/a" rel="external sponsored">x</a>'
              : '<script>alert(1)</script>',
    }, async run => {
      const result = await run([
        'records', 'update', '--table', 'item_option_new', '--sys-id', ID,
        '-f', "label=can't", '-f', 'rich_text=&lt;script&gt;alert(1)&lt;/script&gt;',
        '-f', 'help_text=<a href="/safe">x</a>', '-f', 'description=<a href=/x/>l</a>',
        '-f', 'tooltip=<a href="/a" rel="external">x</a>', '--strict',
      ]);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /field "label" was not persisted/);
      assert.match(result.stderr, /field "rich_text" was not persisted/);
      assert.match(result.stderr, /field "help_text" was not persisted/);
      assert.match(result.stderr, /field "description" was not persisted/);
      assert.match(result.stderr, /field "tooltip" was not persisted/);
      assert.match(result.stderr, /write-mode metadata/);
    });
  });
});

describe('write-back metadata repair advice only prints when it can help', () => {
  it('does not offer the XML import for sys_remote_update_set fields', async () => {
    await withCli({
      table: 'sys_remote_update_set',
      row: { name: 'Old set' },
      dictionary: { sys_remote_update_set: { name: 'string' } },
      store: () => 'Old set',
    }, async run => {
      const result = await run([
        'records', 'update', '--table', 'sys_remote_update_set', '--sys-id', ID,
        '-f', 'name=New set', '--strict',
      ]);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /field "name" was not persisted/);
      assert.doesNotMatch(result.stderr, /write-mode metadata/);
      assert.doesNotMatch(result.stderr, /Retry with|Repair this record with/);
    });
  });

  it('does not offer the XML import on a gck profile', async () => {
    await withCli({
      table: 'incident',
      row: { short_description: 'Old' },
      dictionary: { incident: { short_description: 'string' } },
      store: () => 'Old',
      profile: 'gck',
    }, async run => {
      const result = await run([
        'records', 'update', '--table', 'incident', '--sys-id', ID, '-f', 'short_description=New',
      ]);
      assert.equal(result.code, 0, result.stderr + result.stdout);
      assert.match(result.stderr, /field "short_description" was not persisted/);
      assert.doesNotMatch(result.stderr, /write-mode metadata/);
    });
  });

  it('uses the resolved credential method when the saved profile has no auth_method', async () => {
    await withCli({
      table: 'incident',
      row: { short_description: 'Old' },
      dictionary: { incident: { short_description: 'string' } },
      store: () => 'Old',
      profile: 'gck',
      savedAuthMethod: null,
    }, async run => {
      const result = await run([
        'records', 'update', '--table', 'incident', '--sys-id', ID, '-f', 'short_description=New',
      ]);
      assert.equal(result.code, 0, result.stderr + result.stdout);
      assert.match(result.stderr, /field "short_description" was not persisted/);
      assert.doesNotMatch(result.stderr, /write-mode metadata/);
    });
  });

  it('points a dropped cat_variable or preview problem status at the command that writes it, not at metadata mode', async () => {
    await withCli({
      table: 'catalog_script_client',
      row: { name: 'Clear tag', cat_variable: '' },
      dictionary: { catalog_script_client: { name: 'string', cat_variable: 'string' } },
      store: (field, value) => field === 'cat_variable' ? '' : value,
    }, async run => {
      const result = await run([
        'records', 'update', '--table', 'catalog_script_client', '--sys-id', ID, '-f', 'cat_variable=IO:abc',
      ]);
      assert.equal(result.code, 0, result.stderr + result.stdout);
      assert.match(result.stderr, /field "cat_variable" was not persisted/);
      assert.match(result.stderr, /jsn catalogscripts update/);
      assert.match(result.stderr, /--variable/);
      assert.doesNotMatch(result.stderr, /write-mode metadata/);
    });
    // A preview problem's status written straight in says skipped while commit still applies the update.
    await withCli({
      table: 'sys_update_preview_problem',
      row: { status: '' },
      dictionary: { sys_update_preview_problem: { status: 'string' } },
      store: () => '',
    }, async run => {
      const result = await run([
        'records', 'update', '--table', 'sys_update_preview_problem', '--sys-id', ID, '-f', 'status=skipped',
      ]);
      assert.equal(result.code, 0, result.stderr + result.stdout);
      assert.match(result.stderr, /field "status" was not persisted/);
      assert.ok(result.stderr.includes(`jsn updatesets resolve <set> ${ID} --skip (or --accept)`), result.stderr);
      assert.doesNotMatch(result.stderr, /write-mode metadata/);
    });
  });
});
