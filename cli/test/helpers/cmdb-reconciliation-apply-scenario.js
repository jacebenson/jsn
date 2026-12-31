// Edit the reconciliation rules of a class through a file: export, plan, apply and remove, over the loopback instance.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { operationOf } from '../../src/capabilities.js';
import { needsMutationContext } from '../../src/mutation-context.js';
import { isMutationCommand } from '../../src/mutations.js';
import { classRow, columns } from './cmdb-identifiers-file-scenario.js';
import { DAYS, MULTISOURCE, reconciliationTables } from './cmdb-reconciliation-scenario.js';
import { createYamlWorkflowMock, failure } from './yaml-workflow-mock.js';

const LIN = 'cmdb_ci_linux_server', COM = 'cmdb_ci_computer', KIOSK = 'cmdb_ci_kiosk';
const RULES = ['cmdb_reconciliation_definition', 'cmdb_dynamic_reconciliation_definition', 'cmdb_datasource_staleness'];
const help = verb => execFileSync(process.execPath, [fileURLToPath(new URL('../../bin/jsn.js', import.meta.url)), 'cmdb', 'reconciliation', verb, '--help'], { encoding: 'utf8', env: { ...process.env, JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1' } });
const LINE = [LIN, 'cmdb_ci_server', COM, 'cmdb_ci_hardware', 'cmdb_ci', 'cmdb'];

export async function applyScenario(t) {
  const site = {}, scoped = rows => rows.map(row => ({ ...row, sys_scope: 'global' }));
  let mock, count = 0;
  const { cmdb_reconciliation_definition: rules, cmdb_datasource_staleness: refresh, cmdb_dynamic_reconciliation_definition: dynamic, ...others } = reconciliationTables({
    rules: [[LIN, 'Feed B', 200, 'os,ram', { null_update: 'ram' }], [LIN, 'Feed A', 100, 'os,ram', { condition: 'ram>8^EQ' }], [COM, 'Feed C', 10, 'name'], [COM, 'Feed A', 90, 'os']],
    refresh: [[LIN, 'Feed A', DAYS(7)], [COM, 'Feed C', DAYS(30)]], dynamic: [[LIN, 'most_reported', 'disk_space,cpu_name'], [LIN, 'last_reported', 'os_domain', { active: 'false' }]], properties: { [MULTISOURCE]: 'true' },
  });
  const TABLES = { ...others, sys_db_object: [...LINE.map((_, i) => classRow(...LINE.slice(i))), { ...classRow(KIOSK, 'cmdb_ci', 'cmdb'), sys_scope: 'a'.repeat(32), 'sys_scope.scope': 'x_kiosk', 'sys_scope.name': 'Kiosk Models' }], cmdb_reconciliation_definition: scoped(rules), cmdb_datasource_staleness: scoped(refresh), cmdb_dynamic_reconciliation_definition: scoped(dynamic),
    sys_dictionary: [...columns('cmdb_ci', ['name'], ['cost', 'currency'], ['sys_updated_on', 'glide_date_time']), ...columns(COM, ['os'], ['os_domain'], ['cpu_name'], ['ram', 'integer'], ['disk_space', 'decimal'])] };
  // The platform calculates each rule's name, whatever was sent.
  const route = req => {
    if (site.columns && req.method === 'GET' && req.pathname.endsWith('/sys_dictionary')) return failure(500, 'Read failed');
    if (req.method === 'GET') { for (const table of RULES) for (const row of mock.table(table)) Object.assign(row, { sys_scope: row.sys_scope || 'global', name: `${row.applies_to} rule by ${row.discovery_source || row.rule_type}` }); return undefined; }
    if (!req.pathname.startsWith('/api/now/table/')) return undefined;
    count++;
    if (site.fail === count) return failure(403, 'Denied by ACL');
    if (site.drop && req.json()) req.json()[site.drop] = '';
    return undefined;
  };
  const profile = { instance_url: 'https://fixture.invalid', auth_method: 'basic', username: 'fixture', skip_confirmations: true };
  mock = await createYamlWorkflowMock(t, { route, tables: TABLES, profiles: { fixture: { ...profile, read_only: false }, viewer: { ...profile, read_only: true } } });
  const reset = () => { for (const [table, rows] of Object.entries(TABLES)) mock.tables.set(table, rows.map(row => ({ ...row }))); mock.requests.length = 0; count = 0; for (const key of Object.keys(site)) delete site[key]; };
  const verb = (name, ...rest) => mock.run(['cmdb', 'reconciliation', name, ...rest]), viewer = (name, ...rest) => mock.run(['cmdb', 'reconciliation', name, ...rest], { profile: 'viewer' });
  const file = path.join(mock.directory, 'reconciliation.json'), save = value => { fs.writeFileSync(file, JSON.stringify(value)); return file; };
  const TARGET = ['--expect-scope', 'global', '--expect-update-set', 'Fixture Set'], APPROVED = ['--yes', ...TARGET];
  const writes = () => mock.writes().map(req => [req.method, req.pathname.split('/')[4], req.pathname.split('/')[5], req.json()]);
  const orders = data => data.after.rows.map(row => [row.attributes, row.order.map(rule => rule.source || rule.dynamic)]);

  // The export holds the class's own rules only, and says so. With nothing edited it plans no change.
  const exported = await viewer('export', LIN), own = exported.data;
  assert.equal(exported.exit, 0, exported.stdout + exported.stderr);
  assert.match(exported.envelope.meta.warnings.join('\n'), /also inherits rules from cmdb_ci_computer\. They are not in this file/);
  assert.deepEqual([own.class, own.rules.map(rule => [rule.discovery_source, rule.priority, rule.attributes, rule.null_update]), own.dynamic_rules.map(rule => rule.rule_type), own.refresh_rules.map(rule => [rule.discovery_source, rule.duration])],
    [LIN, [['Feed A', 100, ['os', 'ram'], []], ['Feed B', 200, ['os', 'ram'], ['ram']]], ['last_reported', 'most_reported'], [['Feed A', '7d']]]);
  const same = await viewer('plan', save(exported.envelope));
  assert.deepEqual([same.exit, same.data.action, same.data.changes, same.data.warnings], [0, 'none', [], []], same.stdout);

  // A read-only profile can plan. Each change, the rows kept, and the order the class would then use are shown.
  const [first, second] = own.rules, [idle, most] = own.dynamic_rules, [week] = own.refresh_rules;
  const edited = { ...own, rules: [first, { ...second, priority: 50 }, { discovery_source: 'Feed C', priority: 100, attributes: ['cost', 'name'] }, { discovery_source: 'Feed D', attributes: 'cost' }],
    dynamic_rules: [most], refresh_rules: [{ ...week, duration: '1d 12h' }, { discovery_source: 'Feed B', duration: 0 }] };
  const plan = await viewer('plan', save(edited));
  assert.equal(plan.exit, 0, plan.stdout + plan.stderr);
  site.columns = true;
  const unread = await viewer('plan', file);
  assert.deepEqual([unread.exit, unread.envelope.code], [1, 'api_error'], unread.stdout);
  delete site.columns;
  assert.deepEqual([plan.data.action, plan.data.counts, plan.data.kept.map(row => row.sys_id), plan.data.target], ['update', { added: 3, changed: 2, deleted: 0 }, [idle.sys_id], { scope: 'global', update_set: 'Fixture Set' }]);
  assert.deepEqual(plan.data.changes.map(change => change.change), ['+ static rule Feed C (100) for cost,name', '+ static rule Feed D (100) for cost', '~ static rule Feed B (200) for os,ram: priority "200" -> "50"',
    '+ refresh rule Feed B (0)', '~ refresh rule Feed A (7d): duration "7d" -> "1d 12h"']);
  assert.deepEqual(orders(plan.data), [[['cpu_name', 'disk_space'], ['most_reported']], [['os', 'ram'], ['Feed B', 'Feed A']], [['cost'], ['Feed C', 'Feed D']], [['name'], ['Feed C']]]);
  assert.match(plan.data.warnings.join('\n'), /Feed C and Feed D share a priority for cost/);
  assert.match((await viewer('plan', file, '--styled')).stdout, /Would change the cmdb_ci_linux_server reconciliation rules: 3 rows added, 2 changed, 0 deleted; nothing written/);

  // Everything wrong with a file comes back in one answer, before any write: --yes makes no difference.
  const bad = save({ class: LIN, rules: [first, { ...second, priority: 'soon' }, { discovery_source: 'feed a', attributes: 'naem', condition: '123TEXTQUERY321=red' }, { discovery_source: 'Feed B', attributes: 'ram', condition: 'colour=red' }, { discovery_source: 'Feed B', attributes: 'ram,sys_updated_on', condition: 'colour=red' }],
    dynamic_rules: [idle, most, { rule_type: 'newest', attributes: 'cost' }, { rule_type: 'largest_value', attributes: 'cpu_name' }, { rule_type: 'first_reported', attributes: 'os' }], refresh_rules: [week, { discovery_source: 'Feed A', duration: '2d' }, { discovery_source: 'Feed C', duration: 'soon' }, { duration: '1d' }] });
  const refused = await verb('apply', bad, ...APPROVED);
  assert.equal(refused.exit, 2, refused.stdout);
  assert.deepEqual(refused.envelope.error.split('\n'), [
    '15 problem(s) in the file. Nothing was written.',
    '- rules[1] (discovery_source Feed B): priority must be a whole number, not "soon".',
    '- refresh_rules[2] (discovery_source Feed C): duration must be a period such as 7d, 12h, 1d 12h or 0, not "soon".',
    '- refresh_rules[3] needs discovery_source.',
    '- rules[2] (discovery_source feed a): "feed a" is not a discovery source on this instance. Did you mean "Feed A"?',
    '- rules[3] (discovery_source Feed B) and rules[4] (discovery_source Feed B) both rank Feed B for ram. Keep one.',
    '- refresh_rules[0] (discovery_source Feed A) and refresh_rules[1] (discovery_source Feed A) both set a refresh period for Feed A. Keep one.',
    '- dynamic_rules[1] (rule_type most_reported) and dynamic_rules[3] (rule_type largest_value) are dynamic rules that both name cpu_name. ServiceNow takes an attribute in one dynamic rule of a class only, active or not.',
    '- dynamic_rules[4] (rule_type first_reported): ServiceNow refuses os here while the attributes of dynamic_rules[0] (rule_type last_reported) hold os_domain, because it looks for the text of the name.',
    '- rules[2] (discovery_source feed a): cmdb_ci_linux_server has no column naem (attributes).',
    '- rules[2] (discovery_source feed a): condition on cmdb_ci_linux_server: "123TEXTQUERY321=red" is a text search, but cmdb_ci_linux_server has no text index, its own or inherited, so it finds nothing.',
    '- rules[3] (discovery_source Feed B): condition on cmdb_ci_linux_server: Field "colour" is not visible on cmdb_ci_linux_server; it may be ACL-hidden or unknown.',
    '- rules[4] (discovery_source Feed B): ServiceNow does not reconcile sys_updated_on, and drops it from a rule.',
    '- rules[4] (discovery_source Feed B): condition on cmdb_ci_linux_server: Field "colour" is not visible on cmdb_ci_linux_server; it may be ACL-hidden or unknown.',
    '- dynamic_rules[2] (rule_type newest): rule_type must be one of last_reported, first_reported, most_reported, largest_value, smallest_value, not "newest".',
    '- dynamic_rules[3] (rule_type largest_value): largest_value takes numeric columns only, and drops cpu_name.',
  ]);
  const guessed = await viewer('plan', save({ class: LIN, rules: [{ attribute: 'os' }, { attribute: 'ram' }] }));
  assert.deepEqual(guessed.envelope.error.split('\n').slice(1).map(line => line.replace(/ It may hold: .*/, '')), ['- rules[0] has an unknown key "attribute".', '- rules[1] has an unknown key "attribute".', '- rules[0] needs discovery_source.', '- rules[1] needs discovery_source.']);
  // An empty export shows no row, so the plan help gives one of each list, and each can be planned as it stands.
  const shown = Object.fromEntries([...help('plan').matchAll(/^ {2}(\w+): (\{.*\})$/gm)].map(([, key, row]) => [key, [JSON.parse(row.replace('ServiceNow', 'Feed C'))]]));
  assert.deepEqual(Object.keys(shown), ['rules', 'dynamic_rules', 'refresh_rules']);
  const sample = await viewer('plan', save({ class: LIN, ...shown }), '--delete-missing');
  assert.equal(sample.exit, 0, sample.stdout);
  assert.match(help('apply'), /plan --help shows a row of each list/);
  // Dynamic rules do nothing without CMDB 360, so a new one is refused there. One that is stored already can still be edited.
  const more = { class: LIN, dynamic_rules: [{ rule_type: 'largest_value', attributes: 'cost' }] };
  mock.tables.get('sys_properties')[0].value = 'false';
  assert.match((await viewer('plan', save(more))).envelope.error, /A dynamic rule needs CMDB 360, and it is off here/);
  assert.equal((await viewer('plan', save({ class: LIN, dynamic_rules: [{ ...idle, active: true }] }))).data.counts.changed, 1);
  // A setting or a source list that cannot be read is said, and a list the file leaves out loses nothing to --delete-missing.
  mock.tables.set('sys_choice', []);
  const partial = await viewer('plan', save({ class: LIN, rules: [first], refresh_rules: [{ ...week, discovery_source: 'Feed Z' }] }), '--delete-missing');
  assert.deepEqual(partial.data.changes.map(change => change.change), ['- static rule Feed B (200) for os,ram', '~ refresh rule Feed A (7d): discovery_source "Feed A" -> "Feed Z"']);
  assert.match(partial.data.warnings.join('\n'), /discovery source list is empty, so source names were not checked/);
  assert.deepEqual(writes(), []);

  // A write needs approval, a named target and a writable profile, and deletes count as deletes.
  reset(); save(edited);
  assert.equal((await verb('apply', file, ...TARGET)).envelope.code, 'confirmation_required');
  assert.equal((await verb('remove', LIN, ...TARGET)).envelope.code, 'confirmation_required');
  for (const [name, writer, ...flags] of [['export', false], ['plan', false], ['apply', true, [{}, 'update'], [{ deleteMissing: true }, 'delete']], ['remove', true, [{}, 'delete']]]) {
    const path = { _: ['cmdb', 'reconciliation', name] };
    assert.deepEqual([isMutationCommand(path), needsMutationContext(path)], [writer, writer], name);
    for (const [options, operation] of flags) assert.equal(operationOf({ ...path, ...options }), operation);
  }
  assert.equal(needsMutationContext({ _: ['cmdb', 'reconciliation', 'remove'], 'dry-run': true, dryRun: true }), false);
  assert.deepEqual(writes(), []);

  // Applied and read back. No name is sent, because the platform calculates it. A period is stored as the date column holds it, and the same file then has nothing left to do.
  const applied = await verb('apply', file, ...APPROVED);
  assert.deepEqual([applied.exit, applied.data.verified, applied.data.changes.map(change => change.status), orders(applied.data)[1]], [0, true, Array(5).fill('done'), [['os', 'ram'], ['Feed B', 'Feed A']]], applied.stdout + applied.stderr);
  assert.deepEqual(writes().map(([method, table, , body]) => [method, table, body.applies_to, body.discovery_source, body.priority, body.attributes, body.duration]), [
    ['POST', 'cmdb_reconciliation_definition', LIN, 'Feed C', '100', 'cost,name', undefined], ['POST', 'cmdb_reconciliation_definition', LIN, 'Feed D', '100', 'cost', undefined],
    ['PATCH', 'cmdb_reconciliation_definition', undefined, undefined, '50', undefined, undefined], ['POST', 'cmdb_datasource_staleness', LIN, 'Feed B', undefined, undefined, DAYS(0)], ['PATCH', 'cmdb_datasource_staleness', undefined, undefined, undefined, undefined, DAYS(1.5)],
  ]);
  assert.equal(writes().some(([, , , body]) => 'name' in body), false);
  const again = await verb('apply', save((await viewer('export', LIN)).data), ...APPROVED);
  assert.deepEqual([again.exit, again.data.action, writes().length], [0, 'none', 5]);

  // A dynamic rule gives an attribute up before another one takes it, and a new short name goes in before a longer one that contains it.
  reset();
  await verb('apply', save({ class: LIN, dynamic_rules: [{ ...idle, attributes: 'cpu_name' }, { ...most, attributes: 'disk_space' }, { rule_type: 'first_reported', attributes: 'os_domain' }, { rule_type: 'last_reported', attributes: 'os' }] }), ...APPROVED);
  assert.deepEqual(writes().map(([, , , body]) => body.attributes), ['disk_space', 'cpu_name', 'os', 'os_domain']);
  // ServiceNow checks each save against the rules as they stand then. A plan that no order gets through is refused before the first write, not half way.
  const turns = async (...rules) => { reset(); const answer = await verb('apply', save({ class: LIN, dynamic_rules: rules }), ...APPROVED); return [answer.exit, writes().length, (answer.envelope.error || '').split('\n- ').slice(1)]; };
  const [zero, one, two] = [0, 1, 2].map(i => `dynamic_rules[${i}] (rule_type ${['last_reported', 'most_reported', 'first_reported'][i]})`);
  assert.deepEqual(await turns({ ...idle, active: true }, most, { rule_type: 'first_reported', attributes: 'os' }), [2, 0, [`${two}: ServiceNow refuses os here while the attributes of ${zero} hold os_domain, because it looks for the text of the name.`]]);
  assert.deepEqual(await turns({ ...idle, attributes: 'cpu_name' }, { ...most, attributes: 'disk_space,os_domain' }), [2, 0, [`${zero}: ServiceNow refuses cpu_name here while the attributes of ${one} hold cpu_name, because it looks for the text of the name. Take cpu_name out there with one apply, then add cpu_name here with the next.`]]);
  assert.deepEqual(await turns(idle, { ...most, attributes: 'cpu_name' }, { rule_type: 'first_reported', attributes: 'name' }), [2, 0, [`${two}: ServiceNow refuses name here while the attributes of ${one} hold cpu_name, because it looks for the text of the name.`]]);
  // A rule that holds the short name already may still be saved: the platform looks at one matching rule only, and that can be the rule itself.
  reset(); mock.tables.get('cmdb_dynamic_reconciliation_definition').find(row => row.sys_id === most.sys_id).attributes = 'os';
  const maybe = await viewer('plan', save({ class: LIN, dynamic_rules: [{ ...most, attributes: 'os', condition: 'ram>8' }] }));
  assert.deepEqual([maybe.exit, maybe.data.counts.changed], [0, 1], maybe.stdout);
  assert.match(maybe.data.warnings.join('\n'), /ServiceNow may refuse this change, because the attributes of the stored dynamic rule last_reported for os_domain hold os_domain and it looks for the text of os\./);

  // A write that fails part way, or reads back differently, stops there, exits 1 and says how to undo what was written.
  reset(); site.fail = 3; save(edited);
  const stopped = await verb('apply', file, ...APPROVED);
  assert.deepEqual([stopped.exit, stopped.data.verified, stopped.data.changes.map(change => change.status), stopped.data.restore.length], [1, false, ['done', 'done', 'failed'], 2]);
  assert.equal(stopped.data.not_tried.length, 2);
  for (const command of stopped.data.restore) assert.match(command, /^jsn records delete .*cmdb_reconciliation_definition/);
  assert.equal(writes().length, 3);
  reset(); site.drop = 'attributes';
  const dropped = await verb('apply', file, ...APPROVED);
  assert.deepEqual([dropped.exit, dropped.data.verified, writes().length], [1, false, 1]);
  assert.match(dropped.data.error, /attributes is "", not "cost,name"/);

  // Removal deletes the class's own rules of all three kinds. The dry run says what it falls back to, and the saved answer puts them back.
  reset();
  const dry = await viewer('remove', LIN, '--dry-run');
  assert.deepEqual([dry.exit, dry.data.counts.deleted, dry.data.falls_back_to, orders(dry.data), writes()], [0, 5, [COM], [[['name'], ['Feed C']], [['os'], ['Feed A']]], []], dry.stdout + dry.stderr);
  const removed = await verb('remove', LIN, ...APPROVED);
  assert.deepEqual([removed.exit, removed.data.verified, writes().map(([method, table]) => [method, RULES.indexOf(table)])], [0, true, [0, 0, 1, 1, 2].map(table => ['DELETE', table])], removed.stdout + removed.stderr);
  const none = await verb('remove', LIN, ...APPROVED);
  assert.deepEqual([none.exit, none.envelope.code], [1, 'not_found']);
  assert.match(none.envelope.hint, /inherits its rules from cmdb_ci_computer/);
  const back = await verb('apply', save(removed.envelope), ...APPROVED);
  assert.deepEqual([back.exit, back.data.counts.added], [0, 5], back.stdout + back.stderr);
  const keep = ({ sys_id: _id, ...row }) => row, restored = (await viewer('export', LIN)).data;
  for (const key of ['rules', 'dynamic_rules', 'refresh_rules']) assert.deepEqual(restored[key].map(keep), own[key].map(keep), key);
  // Rules that classes below use are counted, and a class with no rule at all is told so.
  assert.match((await viewer('remove', COM, '--dry-run')).data.warnings.join('\n'), /2 class\(es\) extend cmdb_ci_computer and inherit its rules/);
  assert.match((await viewer('remove', KIOSK, '--dry-run')).envelope.hint, /The class has no rule that you can read, own or inherited/);

  // ServiceNow takes a refresh rule only from the application that owns the class's table. The static rule beside it could be written, so neither is.
  reset();
  const kiosk = { class: KIOSK, rules: [{ discovery_source: 'Feed A', priority: 100, attributes: ['name'] }] }, late = { ...kiosk, refresh_rules: [{ discovery_source: 'Feed A', duration: '7d' }] };
  const foreign = await verb('apply', save(late), ...APPROVED);
  assert.deepEqual([foreign.exit, writes()], [2, []], foreign.stdout);
  assert.match(foreign.stdout, /refresh_rules\[0\] \(discovery_source Feed A\): ServiceNow takes a new refresh rule for cmdb_ci_kiosk only while the application its table belongs to is selected: Kiosk Models \(x_kiosk\)\. The selected scope is global\./);
  const allowed = await verb('apply', save(kiosk), ...APPROVED);
  assert.deepEqual([allowed.exit, allowed.data.verified, writes().length], [0, true, 1], allowed.stdout);
  // Global counts as such an application too: a class table in Global takes no refresh rule while a scoped app is selected.
  const app = 'a'.repeat(32), put = (table, test, values) => Object.assign(mock.tables.get(table).find(test), values);
  mock.tables.get('sys_scope').push({ sys_id: app, scope: 'x_kiosk', name: 'Kiosk Models' });
  put('sys_user_preference', row => row.name === 'apps.current_app', { value: app });
  put('sys_update_set', () => true, { application: app });
  put('sys_db_object', row => row.name === KIOSK, { sys_scope: 'global', 'sys_scope.scope': 'global', 'sys_scope.name': 'Global' });
  assert.match((await viewer('plan', save(late))).envelope.error, /while the application its table belongs to is selected: Global \(global\)\. The selected scope is x_kiosk\./);
}
