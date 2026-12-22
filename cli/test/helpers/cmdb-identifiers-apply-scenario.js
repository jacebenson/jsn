// Write an identification rule from a file, and remove one, on the instance that the file scenario set up.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { operationOf } from '../../src/capabilities.js';
import { needsMutationContext } from '../../src/mutation-context.js';
import { isMutationCommand } from '../../src/mutations.js';

const hex = number => number.toString(16).padStart(32, '0');

export async function identifiersApply({ mock, site, reset, viewer, file, save, laptop, edited, ids: { LAPTOP } }) {
  const [serial, own, old] = laptop.entries;
  const verb = (name, ...rest) => mock.run(['cmdb', 'identifiers', name, ...rest]);
  const TARGET = ['--expect-scope', 'global', '--expect-update-set', 'Fixture Set'], APPROVED = ['--yes', ...TARGET];
  const writes = () => mock.writes().map(req => [req.method, req.pathname.split('/')[4], req.json()]);

  // Apply refuses what plan refuses, with every problem, and writes nothing.
  const refusedFile = await verb('apply', save({ ...laptop, entries: [serial, { ...own, attributes: ['serial_numbr'] }, { order: 300, table: 'cmdb_nope', attributes: ['name'] }] }), ...APPROVED);
  assert.deepEqual([refusedFile.exit, refusedFile.envelope.code, refusedFile.envelope.error.split('\n').length], [2, 'usage_error', 3], refusedFile.stdout);
  // A write needs approval, a named target and the rule's own scope, and counts as a write for a read-only profile. --delete-missing is a delete where the profile forbids those.
  for (const [flags, operation] of [[{}, 'update'], [{ deleteMissing: true }, 'delete']]) assert.equal(operationOf({ _: ['cmdb', 'identifiers', 'apply'], ...flags }), operation);
  for (const name of ['apply', 'remove']) assert.deepEqual([isMutationCommand({ _: ['cmdb', 'identifiers', name] }), needsMutationContext({ _: ['cmdb', 'identifiers', name] })], [true, true], name);
  save(edited);
  assert.equal((await verb('apply', file, ...TARGET)).envelope.code, 'confirmation_required');
  assert.equal((await verb('remove', 'cmdb_ci_laptop', ...TARGET)).envelope.code, 'confirmation_required');
  const inherits = (await verb('remove', 'cmdb_ci_tablet', ...APPROVED)).envelope;
  assert.deepEqual([inherits.error, /inherits its rule from cmdb_ci_laptop/.test(inherits.hint)], ['Own identification rule not found: cmdb_ci_tablet', true]);
  mock.tables.get('cmdb_identifier_entry')[3].sys_scope = hex(77);
  assert.match((await verb('apply', file, ...APPROVED)).envelope.error, /scope is unknown or differs/);
  assert.match((await verb('remove', 'cmdb_ci_laptop', ...APPROVED)).envelope.error, /scope is unknown or differs/);
  assert.deepEqual(writes(), []);

  // A profile that turned an operation off gets none of the rows, whichever kind the command counts as.
  reset();
  const config = path.join(mock.configDir, 'servicenow', 'config.json'), stored = fs.readFileSync(config, 'utf8');
  for (const [operation, flags] of [['create', []], ['update', ['--delete-missing']]]) {
    fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(stored), preferences: { operations: { [operation]: false } } }));
    const denied = await verb('apply', file, ...flags, ...APPROVED);
    assert.deepEqual([denied.exit, denied.envelope.code, denied.envelope.error], [1, 'operation_denied', `${operation} operations are disabled by JSN preferences for profile "fixture".`], denied.stdout);
  }
  fs.writeFileSync(config, stored);
  assert.deepEqual(writes(), []);

  // Applied, read back, and then the same file has nothing left to change, whatever the platform appended to the condition.
  reset();
  const applied = await verb('apply', file, ...APPROVED);
  assert.equal(applied.exit, 0, applied.stdout + applied.stderr);
  assert.deepEqual([applied.data.verified, applied.data.changes.map(change => change.status), applied.data.restore, applied.data.after.rule.entries.length], [true, ['done', 'done'], undefined, 3]);
  assert.deepEqual(writes(), [['POST', 'cmdb_identifier_entry', { identifier: LAPTOP, order: '300', table: 'cmdb_ci_laptop', attributes: 'mac_address,name', condition: 'install_status!=100', active: 'true', exact_count_match: 'false', allow_fallback: 'false', allow_null_attribute: 'false', main_table: '', main_attributes: '', hybrid_entry_ci_criterion_attributes: '' }],
    ['PATCH', 'cmdb_identifier_entry', { attributes: 'serial_number,name' }]]);
  const again = { ...edited, entries: [...edited.entries.slice(0, 2), { ...edited.entries[2], sys_id: applied.data.changes[0].sys_id }] };
  const settled = await verb('apply', save(again), ...APPROVED), trimmed = await verb('apply', file, '--delete-missing', ...APPROVED);
  assert.deepEqual([settled.data?.action, trimmed.data?.verified], ['none', true], settled.stdout + trimmed.stdout);
  assert.deepEqual([writes().slice(2).map(([method, table]) => [method, table]), mock.table('cmdb_identifier_entry').some(item => item.sys_id === old.sys_id)], [[['DELETE', 'cmdb_identifier_entry']], false]);

  // A row added without a sys_id is refused once it is stored, so the same file applied twice does not add it twice.
  reset();
  const extra = { ...laptop, related_entries: [...laptop.related_entries, { order: 200, table: 'cmdb_key_value', referenced_field: 'configuration_item', attributes: ['key'], condition: 'value!=x' }] };
  const added = await verb('apply', save(extra), ...APPROVED), twice = await verb('apply', file, ...APPROVED);
  assert.deepEqual([added.data?.verified, twice.exit, twice.envelope.code, writes().length], [true, 2, 'usage_error', 1], added.stdout + twice.stdout);
  assert.match(twice.envelope.error, new RegExp(`^1 problem.*\\n- related_entries\\[1\\] \\(order 200\\): this related entry is stored already\\. Give it "sys_id": "${added.data.changes[0].sys_id}", or leave it out\\.$`));

  // A row stored differently, or a write that fails, stops the rest: what was written, what was not, and how to put it back.
  reset(); site.blank = 'attributes';
  const differs = await verb('apply', save(edited), ...APPROVED);
  assert.deepEqual([differs.exit, differs.data.verified, differs.data.changes.map(change => change.status), differs.data.not_tried.length, writes().length], [1, false, ['unconfirmed'], 1, 1]);
  assert.match(differs.data.changes[0].error, /attributes is "", not "mac_address,name"/);
  assert.match(differs.data.restore.join(), new RegExp(`^jsn records delete ${differs.data.changes[0].sys_id} --table cmdb_identifier_entry`));
  reset(); site.unread = true;
  const unread = await verb('apply', file, ...APPROVED);
  assert.deepEqual([unread.exit, unread.data.changes.map(change => change.status), unread.data.after], [1, ['unconfirmed'], null]);
  assert.match(unread.data.error, /could not be read back/);
  // A column that the read leaves out is unknown. It is not an empty one that happens to match.
  reset(); site.hidden = 'condition';
  const masked = await verb('apply', save({ class: 'cmdb_ci_laptop', rule: laptop.rule, entries: [{ ...serial, condition: '' }] }), ...APPROVED);
  assert.deepEqual([masked.exit, masked.data.changes.map(change => change.status)], [1, ['unconfirmed']]);
  assert.match(masked.data.error, /could not be read back: cmdb_identifier_entry omitted condition/);
  save(edited);
  for (const [fault, text, undo] of [['silent', /it may have been written: fetch failed/, 0], ['nameless', /returned no sys_id/, 0], ['vanish', /not found when read back/, 1]]) {
    reset(); site[fault] = 1;
    const unsure = await verb('apply', file, ...APPROVED);
    assert.deepEqual([unsure.exit, unsure.data.changes.map(change => change.status), unsure.data.restore.length, writes().length], [1, ['unconfirmed'], undo, 1]);
    assert.match(unsure.data.error, text);
  }
  reset(); site.stuck = old.sys_id;
  const stuck = await verb('apply', file, '--delete-missing', ...APPROVED);
  assert.deepEqual([stuck.exit, stuck.data.changes.at(-1).status, stuck.data.restore.length], [1, 'unconfirmed', 2]);
  assert.match(stuck.data.error, /the row is still there$/);
  // A delete that got no clear answer may have been made, so its error says how to put the row back.
  reset(); site.silent = 3;
  const lost = await verb('apply', file, '--delete-missing', ...APPROVED);
  assert.deepEqual([lost.exit, lost.data.changes.at(-1).status, lost.data.restore.length], [1, 'unconfirmed', 2]);
  assert.match(lost.data.error, new RegExp(`may have been written: fetch failed\\. If the row is gone, put it back with: jsn records create --table cmdb_identifier_entry --field identifier=${LAPTOP} --field order=900 .*--expect-scope global --expect-update-set 'Fixture Set'$`));
  reset(); site.fail = 3;
  const partial = await verb('apply', file, '--delete-missing', ...APPROVED);
  assert.deepEqual([partial.exit, partial.data.changes.map(change => change.status), partial.data.not_tried, writes().length], [1, ['done', 'done', 'failed'], [], 3]);
  assert.match(partial.data.changes[2].error, /Denied by ACL/);
  assert.match(partial.data.restore[0], new RegExp(`^jsn records update ${own.sys_id} --table cmdb_identifier_entry --field attributes=serial_number .*--expect-scope global --expect-update-set 'Fixture Set'$`));
  assert.match(partial.data.restore[1], /^jsn records delete /);
  assert.match(partial.data.error, /^Stopped part way: 2 of 3 write\(s\) confirmed/);

  reset(); site.fail = 1;
  assert.match((await verb('apply', file, '--styled', ...APPROVED)).stdout, /^Stopped part way: 0 of 2 write\(s\) confirmed, 1 not tried[\s\S]*\[failed: .*Denied by ACL[\s\S]*Not tried:\n {2}~ entry 200/);

  // Only a dependent rule may hold a fallback entry, so a rule turning dependent is written before its entries.
  reset(); mock.tables.get('cmdb_identifier')[2].independent = 'true';
  const appl = (await viewer('export', 'cmdb_ci_appl')).data;
  assert.equal((await verb('apply', save({ ...appl, rule: { ...appl.rule, independent: false }, entries: [{ ...appl.entries[0], allow_fallback: true }] }), ...APPROVED)).data.verified, true);
  assert.deepEqual(writes(), [['PATCH', 'cmdb_identifier', { independent: 'false' }], ['PATCH', 'cmdb_identifier_entry', { allow_fallback: 'true' }]]);

  // A class that inherits: the export is the inherited rule as a new one of its own, made inactive and switched on last.
  reset();
  const tablet = await viewer('export', 'cmdb_ci_tablet');
  assert.deepEqual([tablet.data.rule.sys_id, tablet.data.entries.map(item => [item.table, item.sys_id])], [undefined, [['cmdb_serial_number', undefined], ['cmdb_ci_tablet', undefined], ['cmdb_ci_tablet', undefined]]]);
  assert.match(JSON.stringify(tablet.envelope), /inherits its rule from cmdb_ci_laptop/);
  assert.match((await viewer('plan', save(tablet.envelope))).data.warnings.join('\n'), /inherits the cmdb_ci_laptop rule now/);
  site.fail = 3;
  const stopped = await verb('apply', file, ...APPROVED);
  assert.deepEqual([stopped.exit, stopped.data.not_tried.length, stopped.data.restore.length, stopped.data.after.rule.class], [1, 3, 1, 'cmdb_ci_laptop']);
  assert.match(stopped.data.restore[0], /^jsn records delete \w+ --table cmdb_identifier /);
  reset();
  const created = await verb('apply', file, ...APPROVED);
  assert.deepEqual([created.exit, created.data.action, created.data.verified, created.data.after.rule.class], [0, 'create', true, 'cmdb_ci_tablet'], created.stdout);
  const [first, second, ...later] = writes();
  assert.deepEqual([first.slice(0, 2), first[2].applies_to, first[2].active, second[2].identifier, later.at(-1)], [['POST', 'cmdb_identifier'], 'cmdb_ci_tablet', 'false', created.data.changes[0].sys_id, ['PATCH', 'cmdb_identifier', { active: 'true' }]]);

  // Removing a rule: what the class falls back to and who else uses it, then one delete, confirmed, that the saved answer can undo.
  reset();
  const preview = await viewer('remove', 'cmdb_ci_laptop', '--dry-run');
  assert.deepEqual([preview.exit, preview.data.falls_back_to, preview.data.used_by, preview.data.after.rule.class, writes()], [0, 'cmdb_ci_hardware', { inherited_by: ['cmdb_ci_tablet'], fallback_from: [], dependent_classes: ['cmdb_ci_appl'] }, 'cmdb_ci_hardware', []]);
  assert.match(preview.data.warnings.join('\n'), /1 class\(es\) inherit this rule[\s\S]*1 dependent class\(es\) name cmdb_ci_laptop as a parent/);
  const refused = await verb('remove', 'cmdb_ci_laptop', ...TARGET);
  assert.match(refused.envelope.error, /would use the cmdb_ci_hardware rule instead, and so would 1 class that inherit/);
  const removed = await verb('remove', 'cmdb_ci_laptop', ...APPROVED);
  assert.deepEqual([removed.exit, removed.data.verified, writes().map(([method, table]) => [method, table]), mock.table('cmdb_identifier_entry').filter(item => item.identifier === LAPTOP)], [0, true, [['DELETE', 'cmdb_identifier']], []]);
  // In a terminal the deleted rule is printed as the file that makes it again.
  assert.doesNotMatch((await viewer('remove', 'cmdb_ci_hardware', '--dry-run', '--styled')).stdout, /"class"/);
  const shown = (await verb('remove', 'cmdb_ci_hardware', '--styled', ...APPROVED)).stdout, printed = JSON.parse(shown.slice(shown.indexOf('\n{'), shown.indexOf('\n}') + 2));
  assert.match(shown, /^Deleted the cmdb_ci_hardware identification rule[\s\S]*What was deleted, as a file that apply takes:\n\{/);
  assert.deepEqual([printed.class, printed.entries.length], ['cmdb_ci_hardware', 2]);
  assert.equal((await verb('apply', save(printed), ...APPROVED)).data.verified, true);
  const back = await verb('apply', save(removed.envelope), ...APPROVED);
  assert.deepEqual([back.data.action, back.data.verified, back.data.after.rule.entries.length], ['create', true, 2], back.stdout);
  const last = await viewer('remove', 'cmdb_ci_hardware', '--dry-run');
  assert.deepEqual([last.data.falls_back_to, last.data.used_by.inherited_by], [null, []]);
  assert.match(last.data.warnings.join('\n'), /would have no identification rule at all/);
  // A class with its own dependent rule may fall back to this one, and loses that.
  reset();
  mock.tables.get('cmdb_identifier').push({ ...mock.table('cmdb_identifier')[2], sys_id: hex(60), applies_to: 'cmdb_ci_tablet' });
  mock.tables.get('cmdb_identifier_entry').push({ ...mock.table('cmdb_identifier_entry')[5], sys_id: hex(61), identifier: hex(60), table: 'cmdb_ci_tablet', allow_fallback: 'true' });
  const fallback = await viewer('remove', 'cmdb_ci_laptop', '--dry-run');
  assert.deepEqual([fallback.data.used_by.inherited_by, fallback.data.used_by.fallback_from], [[], ['cmdb_ci_tablet']], fallback.stdout);
  assert.match(fallback.data.warnings.join('\n'), /1 class\(es\) may fall back to this rule and no longer could: cmdb_ci_tablet\./);
  assert.match((await verb('remove', 'cmdb_ci_laptop', ...TARGET)).envelope.error, /and 1 class could no longer fall back to it/);
  for (const [table, column, value] of [['cmdb_identifier', 'independent', 'true'], ['cmdb_identifier_entry', 'allow_fallback', 'false']]) {
    const row = mock.tables.get(table).at(-1), before = row[column];
    row[column] = value;
    assert.deepEqual((await viewer('remove', 'cmdb_ci_laptop', '--dry-run')).data.used_by.fallback_from, [], column);
    row[column] = before;
  }
  // Removing a rule that IRE passes over changes nothing for any class, and says so.
  reset(); mock.tables.get('cmdb_identifier')[1].active = 'false';
  const idle = await viewer('remove', 'cmdb_ci_laptop', '--dry-run');
  assert.deepEqual([idle.data.in_force, idle.data.falls_back_to, idle.data.used_by, idle.data.warnings], [false, 'cmdb_ci_hardware', { inherited_by: [], fallback_from: [], dependent_classes: [] }, ['This rule is inactive, so it is not in force and removing it changes no class.']]);
  assert.match((await verb('remove', 'cmdb_ci_laptop', '--styled', ...APPROVED)).stdout, /^Deleted .*; it was not in force, and cmdb_ci_laptop still uses the cmdb_ci_hardware rule\n/);
  // A tie that is stored would be refused in a new rule, so the preview says the saved answer needs a fix first.
  reset(); mock.tables.get('cmdb_identifier_entry')[3].order = '100';
  assert.match((await viewer('remove', 'cmdb_ci_laptop', '--dry-run')).data.warnings.join('\n'), /apply would refuse the saved answer until this is fixed in it: .* have the same priority 100/);
  // Columns that cannot be read leave the saved answer unchecked. They do not stop the removal.
  reset(); site.columns = 403;
  const unchecked = await viewer('remove', 'cmdb_ci_laptop', '--dry-run');
  assert.deepEqual([unchecked.exit, unchecked.data?.removed.rule.sys_id], [0, LAPTOP], unchecked.stdout);
  assert.match(unchecked.data.warnings.join('\n'), /The saved answer could not be checked, so apply may refuse it\. The columns of table \S+ could not be read: /);
  assert.deepEqual([(await verb('remove', 'cmdb_ci_laptop', ...APPROVED)).data?.verified, writes().length], [true, 1]);
  reset(); delete site.columns; site.orphan = true;
  const left = await verb('remove', 'cmdb_ci_laptop', ...APPROVED);
  assert.deepEqual([left.exit, left.data.verified], [1, false]);
  assert.match(left.data.error, /still there after the delete: cmdb_identifier_entry/);
}
