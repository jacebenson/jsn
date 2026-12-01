// Reads that look like an audit or a documented-default question name the command that answers it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditHint } from '../src/table-audit.js';
import { recordsCmd } from '../src/commands/records.js';
import { propertiesCmd, rulesCmd } from '../src/commands/_simple.js';
import { captureCommands } from './support/command-test-helpers.js';

const ID = 'a'.repeat(32);

test('sys_audit and sys_dictionary audit reads name tables audit, with the table and field when the query has them', () => {
  for (const [table, query, columns, expected] of [
    ['sys_audit', 'tablename=incident^fieldname=state', null, /jsn tables audit incident --field state$/],
    ['sys_audit', 'fieldname=state', null, /jsn tables audit <table> --field state$/],
    ['sys_audit', 'tablename=a-b^fieldname=state', null, /jsn tables audit <table> --field state$/],
    ['sys_audit', 'tablenameINincident,task^fieldnameINstate,number', null, /jsn tables audit <table> --field <field>$/],
    ['sys_dictionary', 'name=incident^element=state', ['element', 'audit'], /jsn tables audit incident --field state$/],
    ['sys_dictionary', 'name=incident^elementINstate,number', ['audit'], /jsn tables audit incident --field <field>$/],
    ['sys_dictionary', 'name=incident^audit=true', null, /jsn tables audit incident --field <field>$/],
  ]) {
    const hints = auditHint(table, query, columns);
    assert.equal(hints.length, 1, query);
    assert.match(hints[0], expected, query);
  }
  for (const [table, query, columns] of [
    ['sys_audit', `documentkey=${ID}^fieldname=state`, null], ['sys_audit', '', null], ['sys_audit', 'tablename=incident^fieldname=DELETED', null],
    ['sys_audit', 'user=admin^tablename=incident', null], ['sys_dictionary', 'name=incident^internal_type=collection', ['name', 'audit']],
    ['sys_dictionary', 'internal_type=collection^audit=true', null], ['sys_dictionary', 'name=incident^elementISEMPTY', ['audit']], ['sys_audit', undefined, undefined],
    ['sys_dictionary', 'name=incident^element=state', null], ['sys_dictionary', 'name=incident', ['element', 'no_audit']],
    ['incident', 'tablename=x', ['audit']],
  ]) assert.deepEqual(auditHint(table, query, columns), [], `${table} ${query}`);
});

async function list(argv, rows) {
  let out;
  const app = {
    config: { profiles: {} }, session: {}, output: { getFormat: () => 'json' }, requireInstance() {}, getEffectiveInstance: () => 'https://fixture.invalid',
    sdk: { list: async () => rows, listStrict: async () => { throw new Error('fixture: no metadata'); } },
    ok: data => { out = data; },
  };
  await captureCommands(recordsCmd(fn => fn)).find(c => c.command === 'list').handler({ limit: 20, offset: 0, count: false, ...argv }, app);
  return out;
}

test('records list carries the hint beside its other warnings', async () => {
  const rows = [{ sys_id: ID, fieldname: 'state' }];
  const both = await list({ table: 'sys_audit', query: 'tablename=incident^fieldname=state', columns: 'fieldname,nope' }, rows);
  assert.deepEqual(both.missing_columns, ['nope']);
  assert.match(both.warnings[0], /nope/);
  assert.match(both.warnings[1], /jsn tables audit incident --field state$/);
  assert.ok(both.query_validation && both.warnings.some(warning => warning.startsWith('Query validation')));
  assert.equal('warnings' in await list({ table: 'sys_audit', columns: 'fieldname' }, rows), false);
});

async function show(build, argv, code = 'not_found', fail = () => []) {
  const sdk = { list: async () => fail(), listStrict: async () => fail(), get: async () => null };
  const app = { sdk, output: { getFormat: () => 'json' }, requireInstance() {}, getEffectiveInstance: () => 'https://fixture.invalid', ok() { assert.fail('a missing record must not succeed'); } };
  let error;
  await captureCommands(build(fn => fn)).find(c => c.command.startsWith('show')).handler(argv, app).catch(caught => { error = caught; });
  assert.equal(error?.code, code);
  return error.hint;
}

test('a property with no record points at the documentation, and other misses do not', async () => {
  assert.match(await show(propertiesCmd, { identifier: 'glide.x.y' }), /^No accessible record matched\..*jsn docs glide\.x\.y$/);
  assert.match(await show(propertiesCmd, { identifier: "a'b" }), /jsn docs .*\\''b'$/, 'the name is quoted for the shell');
  for (const identifier of ['x_acme_app.secret', 'u_flag']) assert.match(await show(propertiesCmd, { identifier }), /^No accessible record matched\.(?!.*jsn docs).*\S$/, 'a custom name is not documented, so it is not sent to the docs service');
  for (const argv of [{ identifier: ID }, { identifier: 'glide.x.y', identifierField: 'description' }]) {
    assert.doesNotMatch(await show(propertiesCmd, argv), /jsn docs/);
  }
  const denied = () => { throw Object.assign(new Error('denied'), { code: 'forbidden', hint: 'Ask an admin.' }); };
  assert.equal(await show(propertiesCmd, { identifier: 'glide.x.y' }, 'forbidden', denied), 'Ask an admin.');
  assert.doesNotMatch(await show(rulesCmd, { identifier: 'glide.x.y' }), /jsn docs/);
});
