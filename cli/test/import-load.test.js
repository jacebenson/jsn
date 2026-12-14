import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { importCmd } from '../src/commands/import.js';

const STAGING = 'f'.repeat(32);
const ROW = 'e'.repeat(32);
const MAP = 'd'.repeat(32);
const TARGET = 'c'.repeat(32);
const column = (element, column_label) => ({ sys_id: element.padEnd(32, '0').slice(0, 32), name: 'u_staging', element, internal_type: 'string', reference: '', column_label });

function fixture({ columns = [column('u_name', 'Name'), column('u_id', 'ID')] } = {}) {
  const commands = [];
  const builder = new Proxy({}, { get: (_, key) => key === 'command' ? c => { commands.push(c); return builder; } : () => builder });
  importCmd(fn => fn).builder(builder);
  const handler = commands.find(c => c.command === 'load <table>').handler;
  const reads = [];
  const posts = [];
  let data, meta;
  const listStrict = async (table, params, opts) => {
    const query = params.get('sysparm_query');
    reads.push({ table, query, fields: params.get('sysparm_fields') });
    let rows = [];
    if (table === 'sys_db_object' && query === 'name=u_staging') rows = [{ sys_id: STAGING, name: 'u_staging', super_class: ROW }];
    else if (table === 'sys_db_object' && query === `sys_id=${ROW}`) rows = [{ sys_id: ROW, name: 'sys_import_set_row', super_class: '' }];
    else if (table === 'sys_dictionary' && query.startsWith('nameIN')) rows = columns.map(({ element, internal_type, reference, sys_id, name }) => ({ sys_id, name, element, internal_type, reference }));
    else if (table === 'sys_dictionary') rows = columns.map(({ element, column_label }) => ({ element, column_label }));
    else if (table === 'sys_transform_map') rows = [{ sys_id: MAP, name: 'Departments', target_table: 'cmn_department' }];
    else if (table === 'cmn_department') rows = [{ sys_id: TARGET }];
    if (opts?.responseMetadata) opts.responseMetadata.total = rows.length;
    return rows;
  };
  const app = {
    requireInstance() {},
    ok(value, opts) { data = value; meta = opts; },
    sdk: {
      baseURL: 'https://fixture.invalid',
      listStrict,
      request: async (url, opts) => {
        posts.push({ url, body: JSON.parse(opts.body) });
        return { import_set: 'ISET0010001', result: [{ status: 'inserted', table: 'cmn_department', sys_id: TARGET, transform_map: 'Departments' }] };
      },
    },
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-import-load-'));
  const run = async (csv, args = {}) => {
    const file = path.join(dir, 'rows.csv');
    fs.writeFileSync(file, csv);
    try { return await handler({ _: ['import', 'load'], table: 'u_staging', file, limit: 200, yes: false, ...args }, app); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };
  return { run, reads, posts, get data() { return data; }, get meta() { return meta; } };
}

test('import load matches CSV headers to the staging columns by label, case-insensitively, and reports the mapping', async () => {
  const f = fixture();
  await f.run('name,ID\nFinance,D-1\n');
  assert.deepEqual(f.data.columns, ['u_name', 'u_id']);
  assert.deepEqual(f.data.column_mapping, { name: 'u_name', ID: 'u_id' });
  assert.match(f.meta.summary, /Matched by label: name -> u_name, ID -> u_id/);
  assert.deepEqual(f.posts, [], 'a dry run sends nothing');
  const labels = f.reads.filter(r => r.table === 'sys_dictionary' && r.fields === 'element,column_label');
  assert.deepEqual(labels.map(r => r.query), ['name=u_staging^elementISNOTEMPTY']);
});

test('import load --yes sends each row under the column names its headers matched', async () => {
  const f = fixture();
  await f.run('Name,ID\nFinance,D-1\nLegal,D-2\n', { yes: true });
  assert.deepEqual(f.posts.map(p => p.body), [{ u_name: 'Finance', u_id: 'D-1' }, { u_name: 'Legal', u_id: 'D-2' }]);
  assert.deepEqual(f.data.column_mapping, { Name: 'u_name', ID: 'u_id' });
});

test('column names load as before, with no label read', async () => {
  const f = fixture();
  await f.run('u_name,u_id\nFinance,D-1\n');
  assert.deepEqual(f.data.columns, ['u_name', 'u_id']);
  assert.equal(f.data.column_mapping, undefined);
  assert.equal(f.reads.some(r => r.fields === 'element,column_label'), false);
});

test('a header that matches no column, two labels, or a column another header loads into is refused and nothing is sent', async () => {
  for (const [csv, columns, message] of [
    ['Nmae,ID\nFinance,D-1\n', undefined, /Unknown column\(s\) on u_staging: Nmae\. A header must be a column name or label/],
    ['Name\nFinance\n', [column('u_name', 'Name'), column('u_name_2', 'name')], /"Name" is the label of more than one column on u_staging: u_name, u_name_2/],
    ['Name,u_name\nFinance,Legal\n', undefined, /Headers Name and u_name both load into u_name/],
  ]) {
    const f = fixture({ columns });
    await assert.rejects(f.run(csv, { yes: true }), message);
    assert.deepEqual(f.posts, [], csv);
    assert.equal(f.reads.some(r => r.table === 'sys_transform_map'), false, 'refused before the transform map read');
  }
});
