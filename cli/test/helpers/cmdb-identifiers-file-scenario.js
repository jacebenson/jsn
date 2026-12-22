// Edit an identification rule through a file: export and plan, over the loopback instance.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { needsMutationContext } from '../../src/mutation-context.js';
import { isMutationCommand } from '../../src/mutations.js';
import { createYamlWorkflowMock, failure, json } from './yaml-workflow-mock.js';

const hex = number => number.toString(16).padStart(32, '0');
const HARDWARE = hex(1), LAPTOP = hex(2), APPL = hex(3);
const NAMES = ['cmdb', 'cmdb_ci', 'cmdb_ci_hardware', 'cmdb_ci_laptop', 'cmdb_ci_tablet', 'cmdb_ci_appl', 'cmdb_ci_widget', 'cmdb_serial_number', 'cmdb_key_value', 'u_parts'];
const idOf = name => Buffer.from(name).toString('hex').padStart(32, '0').slice(-32);
export const classRow = (...names) => ({ sys_id: idOf(names[0]), ...Object.fromEntries(names.flatMap((name, level) => [[`${'super_class.'.repeat(level)}name`, name], [`${'super_class.'.repeat(level)}super_class`, names[level + 1] ? idOf(names[level + 1]) : '']])) });
export const columns = (table, ...specs) => specs.map(([element, internal_type = 'string', reference = '']) => ({ sys_id: `${table}.${element}`, name: table, element, internal_type, reference }));
const rule = (sys_id, applies_to, independent, extra) => ({ sys_id, sys_scope: 'global', name: `${applies_to} rule`, applies_to, description: '', independent, active: 'true', ...extra });
const entry = (id, identifier, order, table, attributes, extra) => ({ sys_id: hex(id), sys_scope: 'global', identifier, order: String(order), table, attributes, condition: '', active: 'true', exact_count_match: 'false', allow_fallback: 'false', allow_null_attribute: 'false', main_table: '', main_attributes: '', hybrid_entry_ci_criterion_attributes: '', ...extra });

const CI = ['cmdb_ci', 'cmdb'];
const TABLES = {
  sys_db_object: [['cmdb'], CI, ['cmdb_ci_hardware', ...CI], ['cmdb_ci_laptop', 'cmdb_ci_hardware', ...CI], ['cmdb_ci_tablet', 'cmdb_ci_laptop', 'cmdb_ci_hardware', ...CI], ['cmdb_ci_appl', ...CI], ['cmdb_ci_widget', ...CI], ['cmdb_serial_number'], ['cmdb_key_value'], ['u_parts']].map(names => classRow(...names)),
  sys_dictionary: [...columns('cmdb_ci', ['name'], ['serial_number'], ['ip_address'], ['mac_address'], ['install_status', 'integer'], ['duplicate_of', 'reference', 'cmdb_ci']), ...columns('cmdb_serial_number', ['serial_number'], ['valid', 'boolean'], ['cmdb_ci', 'reference', 'cmdb_ci']),
    ...columns('cmdb_key_value', ['key'], ['value'], ['configuration_item', 'reference', 'cmdb_ci'], ['owner', 'reference', 'sys_user'], ['tablet', 'reference', 'cmdb_ci_tablet'], ['widget', 'reference', 'cmdb_ci_widget']), ...columns('u_parts', ['name'])],
  cmdb_identifier: [rule(HARDWARE, 'cmdb_ci_hardware', 'true'), rule(LAPTOP, 'cmdb_ci_laptop', 'true'), rule(APPL, 'cmdb_ci_appl', 'false')],
  cmdb_identifier_entry: [entry(10, HARDWARE, 100, 'cmdb_ci_hardware', 'serial_number', { condition: 'install_status!=100^EQ' }), entry(11, HARDWARE, 200, 'cmdb_ci_hardware', 'name'),
    entry(20, LAPTOP, 100, 'cmdb_serial_number', 'serial_number', { condition: 'valid=true^EQ', exact_count_match: 'true' }), entry(21, LAPTOP, 200, 'cmdb_ci_laptop', 'serial_number'), entry(22, LAPTOP, 900, 'cmdb_ci_laptop', 'name', { active: 'false' }), entry(30, APPL, 100, 'cmdb_ci_appl', 'name')],
  cmdb_related_entry: [{ sys_id: hex(40), sys_scope: 'global', identifier: LAPTOP, order: '100', table: 'cmdb_key_value', referenced_field: 'configuration_item', attributes: 'key,value', condition: '', active: 'true', allow_null_attribute: 'false' }],
  cmdb_metadata_containment: [],
  cmdb_metadata_hosting: [{ sys_id: hex(50), parent_type: 'cmdb_ci_appl', child_type: 'cmdb_ci_laptop', 'rel_type.name': 'Runs on::Runs', is_reverse: 'false' }],
};

export async function identifiersFile(t) {
  const site = {};
  let mock, count = 0;
  // What the platform does around the Table API: dot-walks, ^EQ on a stored condition, and entries deleted with their rule.
  const route = req => {
    const [, table, id] = req.pathname.match(/^\/api\/now\/table\/([^/]+)(?:\/(.+))?$/) || [];
    if (!table) return undefined;
    if (req.method === 'GET') {
      if (site.columns && table === 'sys_dictionary') return failure(site.columns, 'Read failed');
      if (site.lost && table === 'sys_user_preference') return failure(500, 'Read failed');
      if (table === 'sys_db_object' && /^name=/.test(req.query) && !NAMES.includes(req.query.slice(5).split('^')[0])) return json({ result: [] }, { headers: { 'X-Total-Count': '0' } });
      if (site.unread && count) return failure(500, 'Read failed');
      if (site.hidden && count && table === 'cmdb_identifier_entry') return json({ result: mock.table(table).filter(row => req.query === `sys_id=${row.sys_id}`).map(({ [site.hidden]: _hidden, ...row }) => row) });
      for (const row of mock.table('cmdb_identifier')) row.sys_scope ||= 'global';
      for (const row of [...mock.table('cmdb_identifier_entry'), ...mock.table('cmdb_related_entry')]) {
        const owner = mock.table('cmdb_identifier').find(item => item.sys_id === row.identifier);
        Object.assign(row, { 'identifier.applies_to': owner?.applies_to, 'identifier.active': owner?.active, 'identifier.independent': owner?.independent, sys_scope: row.sys_scope || 'global', condition: row.condition && !row.condition.endsWith('^EQ') ? `${row.condition}^EQ` : row.condition });
      }
      return undefined;
    }
    // The nth write can be refused, dropped, answered without a sys_id, or stored differently.
    count++;
    if (site.fail === count) return failure(403, 'Denied by ACL');
    if (site.silent === count) throw new TypeError('fetch failed');
    if (site.nameless === count) return json({ result: {} });
    if (site.vanish === count) return json({ result: { sys_id: hex(88) } }, { status: 201 });
    if (req.method === 'DELETE' && site.stuck === id) return json({ result: {} });
    if (site.blank && req.json()) req.json()[site.blank] = '';
    if (req.method === 'DELETE' && table === 'cmdb_identifier' && !site.orphan) for (const child of ['cmdb_identifier_entry', 'cmdb_related_entry']) mock.tables.set(child, mock.table(child).filter(row => row.identifier !== id));
    return undefined;
  };
  const profile = { instance_url: 'https://fixture.invalid', auth_method: 'basic', username: 'fixture', skip_confirmations: true };
  const reset = () => { for (const [table, rows] of Object.entries(TABLES)) mock.tables.set(table, rows.map(row => ({ ...row }))); mock.requests.length = 0; count = 0; for (const key of Object.keys(site)) delete site[key]; };
  mock = await createYamlWorkflowMock(t, { route, tables: TABLES, profiles: { fixture: { ...profile, read_only: false }, viewer: { ...profile, read_only: true } } });
  const viewer = (name, ...rest) => mock.run(['cmdb', 'identifiers', name, ...rest], { profile: 'viewer' });
  const file = path.join(mock.directory, 'rule.json');
  const save = value => { fs.writeFileSync(file, JSON.stringify(value)); return file; };

  // Export then plan, with nothing edited, is no change. The saved answer and the styled output are both files plan takes.
  const exported = await viewer('export', 'cmdb_ci_laptop'), laptop = exported.data;
  assert.equal(exported.exit, 0, exported.stdout + exported.stderr);
  assert.deepEqual(JSON.parse((await viewer('export', 'cmdb_ci_laptop', '--styled')).stdout), laptop);
  assert.deepEqual([laptop.class, laptop.rule.sys_id, laptop.entries.map(row => [row.order, row.attributes, row.active]), laptop.related_entries[0].referenced_field], ['cmdb_ci_laptop', LAPTOP, [[100, ['serial_number'], true], [200, ['serial_number'], true], [900, ['name'], false]], 'configuration_item']);
  const same = await viewer('plan', save(exported.envelope));
  assert.deepEqual([same.exit, same.data.action, same.data.changes], [0, 'none', []], same.stdout);

  // A plan needs no write access. It shows each change, the rows it would keep, where it would be saved, and the rule afterwards.
  const [serial, own, old] = laptop.entries;
  const edited = { ...laptop, entries: [serial, { ...own, attributes: ['serial_number', 'name'] }, { order: 300, table: 'cmdb_ci_laptop', attributes: 'mac_address,name', condition: 'install_status!=100' }] };
  const plan = await viewer('plan', save(edited));
  assert.equal(plan.exit, 0, plan.stdout + plan.stderr);
  assert.deepEqual([plan.data.action, plan.data.counts, plan.data.kept.map(row => row.sys_id), plan.data.target], ['update', { added: 1, changed: 1, deleted: 0 }, [old.sys_id], { scope: 'global', update_set: 'Fixture Set' }]);
  assert.deepEqual(plan.data.changes.map(change => change.change), ['+ entry 300: cmdb_ci_laptop mac_address,name', '~ entry 200: cmdb_ci_laptop serial_number: attributes "serial_number" -> "serial_number,name"']);
  assert.deepEqual(plan.data.after.rule.entries.map(row => [row.order, row.attributes]), [[100, ['serial_number']], [200, ['serial_number', 'name']], [300, ['mac_address', 'name']]]);
  assert.ok(!('scopes' in plan.data));
  assert.match((await viewer('plan', file, '--styled')).stdout, /1 row added, 1 changed, 0 deleted; nothing written[\s\S]*Not in the file, and kept[\s\S]*Scope global; update set Fixture Set[\s\S]*Afterwards[\s\S]*300 {2}mac_address, name/);
  assert.deepEqual((await viewer('plan', file, '--delete-missing')).data.counts, { added: 1, changed: 1, deleted: 1 });
  site.lost = true;
  const blind = await viewer('plan', file);
  assert.deepEqual([blind.data.counts.added, blind.data.target], [1, null]);
  assert.match(blind.data.warnings.join('\n'), /where this would be saved is unknown/);
  delete site.lost;

  // A row left out of the file, with nothing else edited, is reported as kept and not as a match.
  assert.match((await viewer('plan', save({ ...laptop, entries: [serial, own] }), '--styled')).stdout, /^Nothing to change: every row in the file already matches .*, and 1 stored row missing from it is kept\n[\s\S]*Not in the file, and kept.*entry 900[\s\S]*Inactive and not shown: 1 entry\(ies\)\.\n/);
  // A related entry may point at a class below the rule's own. One that points at another CI class is unused, not wrong.
  const parts = (...fields) => ({ ...laptop, related_entries: fields.map((referenced_field, i) => ({ order: 200 + i, table: 'cmdb_key_value', referenced_field, attributes: ['key'] })) });
  const unused = await viewer('plan', save(parts('tablet', 'widget')));
  assert.deepEqual([unused.exit, unused.data?.counts.added, unused.data?.warnings], [0, 2, ['related_entries[1] (order 201): cmdb_key_value.widget points at cmdb_ci_widget, which no cmdb_ci_laptop CI is, so IRE would never use this entry for the class.']], unused.stdout);

  // Related entries are ranked within their own table, so only two of one table can tie.
  const related = table => ({ ...laptop, related_entries: [...laptop.related_entries, { order: 100, table, referenced_field: table === 'cmdb_serial_number' ? 'cmdb_ci' : 'configuration_item', attributes: table === 'cmdb_serial_number' ? 'serial_number' : 'key' }] });
  assert.match((await viewer('plan', save(related('cmdb_key_value')))).envelope.error, /^1 problem.*\n- related_entries\[0\] \(order 100\) and related_entries\[1\] \(order 100\) have the same priority 100;/);
  assert.equal((await viewer('plan', save(related('cmdb_serial_number')))).data?.counts.added, 1);
  // A column read that fails is a failed read, not a mistake in the file.
  for (const status of [403, 500]) {
    site.columns = status;
    const unread = await viewer('plan', save(edited));
    assert.deepEqual([unread.exit, unread.envelope.code], [1, 'api_error'], unread.stdout);
    assert.match(unread.envelope.error, /^The columns of table cmdb_ci_laptop could not be read: /);
  }
  delete site.columns;

  // Every CI class has duplicate_of, a reference to a CI, which does not make another class a lookup table.
  assert.match((await viewer('plan', save({ ...laptop, entries: [{ ...serial, table: 'cmdb_ci_widget', condition: '' }] }))).envelope.error, /^1 problem.*\n- entries\[0\] \(order 100\): cmdb_ci_widget has no reference column to cmdb_ci_laptop/);

  // Every problem comes back at once, each with its table.
  const add = (row, extra = {}) => ({ ...laptop, ...extra, entries: [serial, own, old, ...row] });
  const wrong = add([{ order: 200, table: 'cmdb_ci_laptop', attributes: ['serial_numbr'] }, { order: 300, table: 'cmdb_nope', attributes: ['name'] }, { order: 400, table: 'u_parts', attributes: ['name'], allow_fallback: true }, { order: 'soon', table: 'cmdb_ci_laptop', attributes: ['model_id.name'], condition: 'nope=1' },
    { sys_id: hex(99), order: 500, table: 'cmdb_ci_laptop', attributes: ['name'] }, { order: 600, table: 'cmdb_ci_laptop', attributes: [], colour: 'red' }],
  { related_entries: [...laptop.related_entries, { order: 200, table: 'cmdb_key_value', referenced_field: 'owner', attributes: ['key', 'owner'] }] });
  const expected = [/entries\[1\] \(order 200\) and entries\[3\] \(order 200\) have the same priority 200/, /cmdb_ci_laptop has no column serial_numbr/, /table cmdb_nope cannot be checked/, /u_parts has no reference column to cmdb_ci_laptop/, /allow_fallback needs a dependent rule/,
    /order must be a whole number, not "soon"/, /not the dot-walked model_id\.name/, /condition on cmdb_ci_laptop: .*nope/, /no entry 0+63 is stored for this class/, /needs attributes/, /unknown key "colour"/, /owner points at sys_user/, /may not include the referenced field owner/];
  const refusal = await viewer('plan', save(wrong));
  assert.deepEqual([refusal.exit, refusal.envelope.code], [2, 'usage_error']);
  for (const text of expected) assert.match(refusal.envelope.error, text);
  assert.match(refusal.envelope.error, new RegExp(`^${refusal.envelope.error.split('\n').length - 1} problem`));
  assert.doesNotMatch(refusal.envelope.error, /same priority 100/);
  // An existing rule is never made twice, a dependent class needs a parent rule, and an active rule needs an active entry.
  const bare = { name: 'Widget rule', independent: false }, row = { order: 100, table: 'cmdb_ci_widget', attributes: ['name'] };
  for (const [given, text] of [[{ ...laptop, rule: { name: 'Second rule' } }, /already has the identification rule/], [{ class: 'cmdb_ci_widget', rule: bare, entries: [row] }, /no containment or hosting rule that you can read covers cmdb_ci_widget/],
    [{ class: 'cmdb_ci_widget', rule: { ...bare, independent: true }, entries: [{ ...row, active: false }] }, /needs at least one active entry/],
    [{ class: 'cmdb_ci_nope', rule: bare, entries: [row] }, /^1 problem.*\n- cmdb_ci_nope is not a class whose table and parents you can read\.$/], [{ ...laptop, entries: [serial, serial] }, /is in the file twice/],
    [{ ...laptop, entries: [{ ...serial, main_attributes: ['name'], hybrid_entry_ci_criterion_attributes: ['wheels'] }] }, /main_attributes needs main_table[\s\S]*cmdb_ci_laptop has no column wheels \(hybrid_entry/], [{ ...laptop, entries: ['serial_number', { order: 400, table: 5, attributes: ['name'] }] }, /^2 problem.*\n- entries\[0\] must be an object\.\n- entries\[1\] \(order 400\): table must be text, not 5\.$/], [{ ...laptop, rule: { ...laptop.rule, name: 'x'.repeat(41) } }, /name is 41 characters long, and the column holds 40/],
    [{ rule: bare }, /must name its CI class/], [{ class: 'cmdb_ci_widget', rules: [] }, /unknown key\(s\): rules/]]) {
    const refused = await viewer('plan', save(given));
    assert.deepEqual([refused.exit, refused.ok], [2, false]);
    assert.match(refused.envelope.error, text);
  }
  assert.match((await viewer('plan', path.join(mock.directory, 'gone.json'))).envelope.error, /no such file/);

  // --delete-missing reaches only the lists the file holds.
  assert.deepEqual((await viewer('plan', save({ class: 'cmdb_ci_laptop', rule: laptop.rule }), '--delete-missing')).data.counts, { added: 0, changed: 0, deleted: 0 });
  assert.deepEqual((await viewer('plan', save({ class: 'cmdb_ci_laptop', rule: laptop.rule, related_entries: [] }), '--delete-missing')).data.changes.map(change => change.sys_id), [hex(40)]);
  // What is stored already, a blank order or a stray newline, is no change and no problem.
  Object.assign(mock.tables.get('cmdb_identifier_entry')[3], { order: '' });
  mock.tables.get('cmdb_identifier')[1].description = 'Two lines\n';
  const blank = (await viewer('export', 'cmdb_ci_laptop')).data;
  assert.equal((await viewer('plan', save({ ...blank, entries: blank.entries.map(item => ({ ...item, condition: item.condition.replace(/\^EQ$/, '') })) }))).data?.action, 'none');
  assert.equal((await viewer('plan', save({ ...blank, entries: blank.entries.map(item => (item.order === null ? { ...item, attributes: ['name'] } : item)) }))).data?.counts.changed, 1);
  assert.match((await viewer('plan', save(add([{ order: null, table: 'cmdb_ci_laptop', attributes: ['name'] }])))).envelope.error, /^1 problem.*\n- entries\[3\] \(order null\) needs order\.$/);
  assert.deepEqual(mock.writes(), []);
  reset();
  // A tie that is already stored does not block another edit. A class with two rules is not guessed at.
  mock.tables.get('cmdb_identifier_entry')[3].order = '100';
  assert.equal((await viewer('plan', save({ ...laptop, entries: [{ ...serial, order: 100 }, { ...own, order: 100, attributes: ['name'] }, { ...old, active: true }] }))).data?.counts.changed, 2);
  // Nor does a stored fallback entry of an independent rule, or a stored rule with no active entry.
  const appl = (await viewer('export', 'cmdb_ci_appl')).data;
  Object.assign(mock.tables.get('cmdb_identifier_entry')[5], { active: 'false', allow_fallback: 'true' });
  mock.tables.get('cmdb_identifier')[2].independent = 'true';
  assert.equal((await viewer('plan', save((await viewer('export', 'cmdb_ci_appl')).envelope))).data?.action, 'none');
  // A change to that rule is refused, because the platform refuses to save it. The export says that the rule is not the one in force.
  const loose = await viewer('export', 'cmdb_ci_appl');
  assert.match(JSON.stringify(loose.envelope.meta.warnings), /the rule cmdb_ci_appl owns, but it has no active entry that you can read\./);
  assert.match((await viewer('plan', save({ ...loose.data, rule: { ...loose.data.rule, description: 'Edited' } }))).envelope.error, /\n- entries\[0\] \(order 100\): allow_fallback needs a dependent rule, .*Set allow_fallback to false\.\n/);
  assert.equal((await viewer('plan', save({ ...loose.data, entries: [...loose.data.entries, { order: 200, table: 'cmdb_ci_appl', attributes: ['serial_number'] }] }))).data?.counts.added, 1);
  mock.tables.get('cmdb_identifier')[2].active = 'false';
  assert.match(JSON.stringify((await viewer('export', 'cmdb_ci_appl')).envelope.meta.warnings), /but it is inactive\. jsn cmdb identifiers show cmdb_ci_appl shows/);
  mock.tables.get('cmdb_identifier')[2].active = 'true';
  // Only a dependent rule may hold a fallback entry, so a rule turning dependent is written before its entries.
  assert.deepEqual((await viewer('plan', save({ ...appl, entries: [{ ...appl.entries[0], allow_fallback: false }] }))).data?.changes.map(change => [change.kind, change.fields]), [['rule', { independent: 'false' }], ['entry', { active: 'true', allow_fallback: 'false' }]]);
  mock.tables.get('cmdb_identifier').push(rule(hex(9), 'cmdb_ci_laptop', 'true'));
  assert.equal((await viewer('export', 'cmdb_ci_laptop')).envelope.code, 'ambiguous');
  assert.deepEqual(mock.writes(), []);
  reset();

  // Neither verb is a write for the guards. A rule in another application is a warning, because the write would be refused.
  for (const name of ['export', 'plan']) assert.deepEqual([isMutationCommand({ _: ['cmdb', 'identifiers', name] }), needsMutationContext({ _: ['cmdb', 'identifiers', name] })], [false, false], name);
  mock.tables.get('cmdb_identifier')[1].sys_scope = hex(77);
  assert.deepEqual((await viewer('plan', save(edited))).data.warnings, []);
  assert.match((await viewer('plan', save({ ...edited, rule: { ...laptop.rule, description: 'Serial first' } }))).data.warnings.join('\n'), /belong to more than one application/);
  assert.match((await viewer('plan', save({ class: 'cmdb_ci_laptop', rule: { ...laptop.rule, description: 'Serial first' } }))).data.warnings.join('\n'), /belongs to another application/);
  assert.deepEqual(mock.writes(), []);
  reset();

  // A class that inherits: the export is the inherited rule as a new one of its own, and the plan says what that overrides.
  const tablet = await viewer('export', 'cmdb_ci_tablet');
  assert.deepEqual([tablet.data.rule.sys_id, tablet.data.entries.map(item => [item.table, item.sys_id])], [undefined, [['cmdb_serial_number', undefined], ['cmdb_ci_tablet', undefined], ['cmdb_ci_tablet', undefined]]]);
  assert.match(JSON.stringify(tablet.envelope), /inherits its rule from cmdb_ci_laptop/);
  const fresh = await viewer('plan', save(tablet.envelope));
  assert.deepEqual([fresh.data.action, fresh.data.counts, fresh.data.after.rule.class], ['create', { added: 4, changed: 0, deleted: 0 }, 'cmdb_ci_tablet']);
  assert.match(fresh.data.warnings.join('\n'), /inherits the cmdb_ci_laptop rule now/);
  // A new rule that stays inactive overrides nothing yet. Switching it on later does.
  const idle = await viewer('plan', save({ ...tablet.data, rule: { ...tablet.data.rule, active: false } }));
  assert.deepEqual([idle.data.action, idle.data.warnings, idle.data.after.rule.class], ['create', [], 'cmdb_ci_laptop']);
  mock.tables.get('cmdb_identifier').push({ ...rule(hex(8), 'cmdb_ci_tablet', 'true'), active: 'false' });
  mock.tables.get('cmdb_identifier_entry').push(entry(80, hex(8), 100, 'cmdb_ci_tablet', 'name'));
  const parked = (await viewer('export', 'cmdb_ci_tablet')).data;
  const live = await viewer('plan', save({ ...parked, rule: { ...parked.rule, active: true } }));
  assert.deepEqual([live.data?.action, live.data?.after.rule.class], ['update', 'cmdb_ci_tablet'], live.stdout);
  assert.match(live.data.warnings.join('\n'), /inherits the cmdb_ci_laptop rule now/);
  assert.deepEqual((await viewer('plan', save({ ...parked, rule: { ...parked.rule, description: 'Parked' } }))).data?.warnings, []);
  // An active rule with no active entry is passed over as well, until an entry is switched on.
  mock.tables.get('cmdb_identifier').at(-1).active = 'true';
  mock.tables.get('cmdb_identifier_entry').at(-1).active = 'false';
  const woken = await viewer('plan', save({ ...parked, rule: { ...parked.rule, active: true }, entries: [{ ...parked.entries[0], active: true }] }));
  assert.deepEqual([woken.data?.counts.changed, woken.data?.after.rule.class], [1, 'cmdb_ci_tablet'], woken.stdout);
  assert.match(woken.data.warnings.join('\n'), /inherits the cmdb_ci_laptop rule now/);
  mock.tables.get('cmdb_identifier').pop();
  mock.tables.get('cmdb_identifier_entry').pop();
  // The new rule starts inactive and is switched on last, so the class keeps its inherited rule until every entry is in.
  assert.deepEqual([fresh.data.changes[0].fields.applies_to, fresh.data.changes[0].fields.active, fresh.data.changes.at(-1).fields], ['cmdb_ci_tablet', 'false', { active: 'true' }]);
  // Another class's file with only the class renamed: its entries still name the old class. Once they are moved, the plan says the old rule stays.
  const renamed = await viewer('plan', save({ ...laptop, class: 'cmdb_ci_tablet' }));
  assert.equal(renamed.exit, 2, renamed.stdout);
  assert.match(renamed.envelope.error, /^2 problem.*\n- entries\[1\] \(order 200\): table is still cmdb_ci_laptop, the class this file was exported from\. Set it to cmdb_ci_tablet\.\n- entries\[2\]/);
  const moved = await viewer('plan', save({ ...laptop, class: 'cmdb_ci_tablet', entries: laptop.entries.map(row => ({ ...row, table: row.table === 'cmdb_ci_laptop' ? 'cmdb_ci_tablet' : row.table })) }));
  assert.match(moved.data?.warnings.join('\n'), /exported from the cmdb_ci_laptop rule, which stays as it is/);
  assert.doesNotMatch(moved.stdout, /that you can read is stored/);
  assert.match((await viewer('export', 'cmdb_ci_widget')).envelope.error, /^Identification rule not found: cmdb_ci_widget$/);
  mock.tables.set('cmdb_identifier', mock.tables.get('cmdb_identifier').filter(item => item.sys_id !== LAPTOP));
  const gone = await viewer('plan', save(laptop));
  assert.deepEqual([gone.data?.action, gone.data?.counts.added], ['create', 4], gone.stdout);
  assert.match(gone.data.warnings.join('\n'), /^No rule 0+2 that you can read is stored, so a new one would be created.*would make a second one/);
  assert.deepEqual(mock.writes(), []);
  reset();
  return { mock, site, reset, viewer, file, save, laptop, edited, ids: { LAPTOP } };
}
