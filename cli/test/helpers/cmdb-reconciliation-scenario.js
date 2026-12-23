import assert from 'node:assert/strict';
import { applyScenario } from './cmdb-reconciliation-apply-scenario.js';
import { recomputeScenario } from './cmdb-recompute-scenario.js';
import { createYamlWorkflowMock, failure, json } from './yaml-workflow-mock.js';

export const hex = number => number.toString(16).padStart(32, '0');
const ancestry = (...names) => Object.fromEntries(names.flatMap((name, level) => [[`${'super_class.'.repeat(level)}name`, name], [`${'super_class.'.repeat(level)}super_class`, names[level + 1] ? 'f'.repeat(32) : '']]));
const COMPUTER = ['cmdb_ci_computer', 'cmdb_ci_hardware', 'cmdb_ci', 'cmdb'];
const LINUX = ['cmdb_ci_linux_server', 'cmdb_ci_server', ...COMPUTER];
export const DAYS = days => new Date(days * 86400000).toISOString().slice(0, 19).replace('T', ' ');

/** The rule tables as the Table API returns them. Rows are [class, source, priority, attributes, extra], and so on. */
export function reconciliationTables({ rules = [], refresh = [], dynamic = [], precedence = [], properties = {} }) {
  return {
    sys_db_object: [LINUX, COMPUTER, ['cmdb_ci_kiosk', 'cmdb_ci', 'cmdb']].map(names => ancestry(...names)),
    sys_choice: ['Feed A', 'Feed B', 'Feed C', 'Feed D'].map((value, i) => ({ sys_id: hex(600 + i), name: 'cmdb_ci', element: 'discovery_source', language: 'en', inactive: 'false', value })),
    cmdb_reconciliation_definition: rules.map(([applies_to, discovery_source, priority, attributes, extra], i) => ({ sys_id: hex(1000 + i), name: '', applies_to, discovery_source, priority: String(priority), attributes, null_update: '', condition: '', active: 'true', ...extra })),
    cmdb_datasource_staleness: refresh.map(([applies_to, discovery_source, duration, extra], i) => ({ sys_id: hex(2000 + i), applies_to, discovery_source, duration, active: 'true', ...extra })),
    cmdb_dynamic_reconciliation_definition: dynamic.map(([applies_to, rule_type, attributes, extra], i) => ({ sys_id: hex(3000 + i), applies_to, rule_type, attributes, condition: '', active: 'true', ...extra })),
    cmdb_datasource_precedence: precedence.map(([applies_to, discovery_source, order], i) => ({ sys_id: hex(4000 + i), applies_to, discovery_source, order: String(order), active: 'true' })),
    sys_properties: Object.entries(properties).map(([name, value], i) => ({ sys_id: hex(5000 + i), name, value })),
  };
}

export const MULTISOURCE = 'glide.identification_engine.multisource_enabled';
const FILL_EMPTY = 'glide.reconciliation.override.null';
const FIELDS = Array.from({ length: 30 }, (_, i) => `u_field_${String(i + 1).padStart(2, '0')}`);

/** Runs from the CMDB workflow test, which keeps the suite at its ceiling. Each scenario has its own mock and puts the caller's back. */
export async function cmdbReconciliationScenarios() {
  for (const scenario of [showScenario, dataScenario, recomputeScenario, applyScenario]) {
    const after = [];
    try {
      await scenario({ after: work => after.push(work) });
    } finally {
      for (const work of after.reverse()) await work();
    }
  }
}

async function showScenario(t) {
  let denied, omitted;
  const mock = await createYamlWorkflowMock(t, {
    route: req => {
      const table = req.pathname.split('/').at(-1);
      if (table === denied) return failure(403, 'Denied by ACL');
      return table === omitted?.[0] ? json({ result: mock.table(table).map(({ [omitted[1]]: _gone, ...row }) => row) }) : undefined;
    },
    tables: reconciliationTables({
      rules: [
        ['cmdb_ci_linux_server', 'Feed A', 100, FIELDS.join(',')], ['cmdb_ci_linux_server', 'Feed B', 200, FIELDS.join(','), { null_update: 'u_field_03,os' }], ['cmdb_ci_linux_server', 'Feed C', 300, FIELDS.join(',')],
        ['cmdb_ci_linux_server', 'Feed B', 100, 'os,ram', { null_update: 'ram' }], ['cmdb_ci_linux_server', 'Feed A', 100, 'os,ram'],
        ['cmdb_ci_computer', 'Feed C', 10, 'os,name'], ['cmdb_ci_computer', 'Feed A', 50, ''], ['cmdb_ci_computer', 'Feed D', 5, 'cost', { active: 'false' }],
        ['cmdb_ci_computer', 'Feed B', 20, 'cost', { condition: 'department=1^EQ' }],
      ],
      refresh: [['cmdb_ci_linux_server', 'Feed A', DAYS(7)], ['cmdb_ci_computer', 'Feed A', DAYS(30)], ['cmdb_ci_computer', 'Feed B', DAYS(0)], ['cmdb_ci_computer', 'Feed D', DAYS(1.5)]],
      dynamic: [['cmdb_ci_computer', 'most_reported', 'os,disk_space']],
      properties: { [MULTISOURCE]: 'false', [FILL_EMPTY]: 'true' },
    }),
  });
  const show = async (...args) => {
    const run = await mock.run(['cmdb', 'reconciliation', 'show', 'cmdb_ci_linux_server', ...args]);
    assert.equal(run.exit, 0, run.stdout + run.stderr);
    return run.data;
  };
  const orders = data => data.rows.map(row => [row.attributes, row.order.map(entry => [entry.source || entry.dynamic, entry.priority, entry.class, entry.refresh?.duration ?? null])]);
  const LIN = 'cmdb_ci_linux_server', COM = 'cmdb_ci_computer';

  // 30 attributes with one order make one row, and a different order makes another. The rule on the class beats the inherited one, a
  // named attribute beats the whole-class rule whatever its priority, and a rule with a filter leaves the next one in the list.
  const all = await show();
  assert.deepEqual(orders(all), [
    [FIELDS, [['Feed A', '100', LIN, '7d'], ['Feed B', '200', LIN, '0'], ['Feed C', '300', LIN, null]]],
    [['os', 'ram'], [['Feed A', '100', LIN, '7d'], ['Feed B', '100', LIN, '0']]],
    [['cost'], [['Feed B', '20', COM, '0'], ['Feed A', '50', COM, '7d']]],
    [['name'], [['Feed C', '10', COM, null]]],
    ['every other attribute', [['Feed A', '50', COM, '7d']]],
  ]);
  const [many, tied, cost, name] = all.rows;
  assert.deepEqual([many.order[1].may_clear, many.inherited_from, name.inherited_from, tied.order.map(entry => entry.tied)], [['u_field_03'], [], [COM], [true, true]]);
  assert.match(many.notes.join('\n'), /^Feed B, Feed C can update these once Feed A's last update is more than 7d old\.\nFeed C can update these at any time, because the refresh rule for Feed B is 0\.$/);
  assert.deepEqual([tied.notes.at(-1), name.notes, cost.order[0].condition], ['Two sources share a priority here, so the rules do not say which one wins.', ['Only Feed C may update these.'], 'department=1^EQ']);
  // Sources compete by priority inside one level only: the whole-class rule is for CIs the filter misses, so Feed B's refresh rule opens nothing to Feed A.
  assert.deepEqual([cost.order.map(entry => [entry.level, entry.rank]), cost.notes], [[[1, 1], [2, 1]], [
    'Level 1: Only Feed B may update these on CIs that match its filter.', 'Level 2: Only Feed A may update these.', 'A filter is shown, not evaluated. Each level applies only to the CIs that match no filter above it.',
  ]]);
  // Each rule that loses says what beat it, a refresh rule with no use here is still listed, and a dynamic rule is inert with CMDB 360 off.
  assert.deepEqual(all.overridden.map(rule => [rule.source, rule.class, rule.attributes, rule.overridden_by]), [['Feed C', COM, ['os'], [LIN]]]);
  assert.deepEqual(all.refresh_rules.map(rule => [rule.source, rule.duration, rule.class, rule.in_effect, rule.why_not]), [
    ['Feed A', '7d', LIN, true, undefined], ['Feed A', '30d', COM, false, `the rule on ${LIN} is nearer`], ['Feed B', '0', COM, true, undefined],
    ['Feed D', '1d 12h', COM, false, 'no static rule for Feed D applies to this class'],
  ]);
  assert.match(all.warnings.join('\n'), /^1 dynamic rule\(s\) cover os, disk_space, but they do nothing while CMDB 360 is off .*\nServiceNow does not document whether a data refresh rule on a parent class covers cmdb_ci_linux_server\./);
  assert.deepEqual(all.notes, ['A rule that names an attribute beats a rule for the whole class, whatever its priority.', 'A lower-ranked source can still fill an attribute that is empty.']);
  assert.equal((await show('--by-attribute')).rows.length, FIELDS.length + 5);
  assert.match((await mock.run(['cmdb', 'reconciliation', 'show', LIN, '--styled'])).stdout, /os, ram {2}\(2\)[\s\S]*Feed A \(100\) \[stale after 7d\] {2}= {2}Feed B \(100\) \[stale after 0\] \[may clear ram\][\s\S]*level 2: Feed A \(50\)/);

  // One source: its rank in each row, in any letter case, and what it cannot touch. A source with no rule gets only what no rule covers.
  const second = await show('--source', 'feed b');
  assert.deepEqual([second.filter.source, second.rows.map(row => [row.rank, row.of]), second.filter.cannot_update], ['Feed B', [[2, 3], [1, 2], [1, 1]], ['name', 'every other attribute']]);
  assert.deepEqual([second.refresh_rules.map(rule => rule.source), second.overridden], [['Feed B'], []]);
  const none = await show('--source', 'Feed Z');
  assert.deepEqual([none.rows, none.filter.has_rule], [[], false]);
  assert.match(`${none.notes[0]}\n${none.warnings.join('\n')}`, /^Feed Z has no rule here, and a rule covers the whole class, so it can update no attribute\.\n[\s\S]*"Feed Z" is not a discovery source on this instance/);

  // With CMDB 360 on, the dynamic rule wins its own level and still loses to the static rule on the child class.
  mock.tables.get('sys_properties')[0].value = 'true';
  Object.assign(mock.tables.get('cmdb_dynamic_reconciliation_definition')[0], { attributes: 'os,name', rule_type: 'largest_value' });
  const dynamic = await show();
  const row = field => dynamic.rows.find(entry => entry.attributes.includes(field));
  assert.deepEqual([row('os').order.map(entry => entry.source), row('name').order.map(entry => entry.dynamic || entry.source)], [['Feed A', 'Feed B'], ['largest_value']]);
  assert.match(row('name').notes[0], /^A dynamic rule picks the largest value across every source, so source order and refresh rules do not decide it\.$/);
  assert.deepEqual(dynamic.overridden.map(rule => [rule.source || rule.dynamic, rule.attributes, rule.overridden_by]), [['Feed C', ['os', 'name'], [LIN, COM]], ['largest_value', ['os'], [LIN]]]);
  // A rule for the whole child class does not beat the dynamic rule that names the attribute, and a source whose rule lost is told so.
  const rules = mock.tables.get('cmdb_reconciliation_definition');
  const only = async (definitions, ...args) => { mock.tables.set('cmdb_reconciliation_definition', reconciliationTables({ rules: definitions }).cmdb_reconciliation_definition); return show(...args); };
  const lost = await only([[LIN, 'Feed A', 100, '', { null_update: 'cost,name' }], [COM, 'Feed C', 10, 'name']], '--source', 'Feed C');
  assert.deepEqual([lost.rows.map(entry => [entry.attributes, entry.order[0].dynamic, entry.rank]), lost.filter.has_rule, lost.overridden.map(rule => rule.source), lost.notes[0]],
    [[[['name', 'os'], 'largest_value', null]], true, ['Feed C'], 'Every rule for Feed C is overridden here. A dynamic rule takes values from every source.']);
  // Without CMDB 360's setting both answers are shown. A whole-class rule clears only what no rule names.
  denied = 'sys_properties';
  const either = await show();
  assert.deepEqual(either.rows.map(entry => [entry.attributes, entry.order.map(rule => [rule.level, rule.dynamic || rule.source])]), [[['name'], [[1, 'largest_value'], [2, 'Feed C']]], [['os'], [[1, 'largest_value'], [2, 'Feed A']]], ['every other attribute', [[1, 'Feed A']]]]);
  assert.match(either.rows[0].notes[0], /^Level 1: If CMDB 360 is on, a dynamic rule picks .* If it is off, that rule does nothing\.$/);
  assert.deepEqual(either.rows[2].order[0].may_clear, ['cost']);
  denied = 'sys_choice';
  // A rule with a filter and nothing behind it shuts no source out of the other CIs. The spelling check is no reason to fail.
  const partly = await only([[LIN, 'Feed B', 20, 'cost', { condition: 'department=1^EQ' }]], '--source', 'Feed A');
  assert.deepEqual([partly.filter.cannot_update, partly.filter.cannot_update_where_filtered], [[], ['cost']]);
  assert.match(partly.warnings.join('\n'), /source list could not be read, so the spelling of "Feed A" was not checked/);
  denied = undefined;
  assert.deepEqual((await show()).rows.find(entry => entry.attributes.includes('cost')).notes, ['Only Feed B may update these on CIs that match its filter.', 'A rule with a filter covers only the CIs that match it. The filter is shown, not evaluated.', 'No rule covers a CI that matches no filter here, so any source can update these on it.']);
  const apart = await only([[LIN, 'Feed B', 20, 'cost', { condition: 'department=1^EQ' }], [LIN, 'Feed A', 50, '']], '--source', 'Feed B');
  assert.deepEqual(apart.refresh_rules.map(rule => [rule.in_effect, rule.why_not]), [[false, 'no source ranks below Feed B']]);
  mock.tables.set('cmdb_reconciliation_definition', rules);

  // No rule is an answer only when every table was read: a refused or cut-down table, a missing class and a bad name all fail, and nothing is written.
  const bare = await mock.run(['cmdb', 'reconciliation', 'show', 'cmdb_ci_kiosk']);
  assert.deepEqual([bare.exit, bare.data.rows, bare.data.notes], [0, [], ['No active reconciliation rule that you can read covers cmdb_ci_kiosk, so any source can overwrite any attribute.']]);
  for (denied of ['cmdb_reconciliation_definition', 'cmdb_datasource_staleness', 'cmdb_dynamic_reconciliation_definition', 'cmdb_datasource_precedence', 'sys_db_object']) {
    const refused = await mock.run(['cmdb', 'reconciliation', 'show', 'cmdb_ci_kiosk']);
    assert.equal(refused.exit, 1, denied);
    assert.match(refused.envelope.error, /HTTP 403/, denied);
  }
  denied = undefined;
  for (omitted of [['cmdb_reconciliation_definition', 'null_update'], ['cmdb_datasource_staleness', 'duration'], ['cmdb_dynamic_reconciliation_definition', 'rule_type']]) {
    const cut = await mock.run(['cmdb', 'reconciliation', 'show', LIN]);
    assert.deepEqual([cut.exit, cut.envelope.error.includes(`${omitted[0]} omitted ${omitted[1]}`)], [1, true], cut.stdout);
  }
  omitted = undefined;
  denied = 'sys_properties';
  const unsure = await show();
  assert.equal(unsure.cmdb_360, null);
  assert.match(unsure.warnings.join('\n'), /^Dynamic rules need CMDB 360, and .* is not set or you cannot read it/);
  assert.match(unsure.notes.at(-1), /is empty, unless glide\.reconciliation\.override\.null is false: it is not set, or you cannot read it\.$/);
  denied = undefined;
  for (const [args, exit, message] of [[['cmdb_ci_nope'], 1, /CI class not found/], [['cmdb_ci^active=true'], 2, /Name one CI class/], [['cmdb_ci_kiosk', '--source', ''], 2, /--source needs/]]) {
    const before = mock.requests.length, refused = await mock.run(['cmdb', 'reconciliation', 'show', ...args]);
    assert.deepEqual([refused.exit, exit === 2 && mock.requests.length !== before], [exit, false], refused.stdout);
    assert.match(refused.envelope.error, message);
  }
  assert.equal(mock.writes().length, 0);
}

/** One CI with 80 attributes, three of them governed: what is in the CMDB, who put it there, and what each source reported. */
async function dataScenario(t) {
  const CI = hex(1), LIN = 'cmdb_ci_linux_server', ago = days => new Date(Date.now() - days * 86400000).toISOString().slice(0, 19).replace('T', ' ');
  const record = { sys_id: CI, name: 'host-01', sys_class_name: LIN, os: 'Linux 8', ram: '4096', cost: '10', department: { value: hex(9), display_value: 'Payroll' }, ...Object.fromEntries(Array.from({ length: 73 }, (_, i) => [`u_other_${i}`, `v${i}`])) };
  const last = (attribute, discovery_source, days) => ({ sys_id: hex(7000 + days), record: CI, attribute, discovery_source, updated_on: ago(days) });
  const reports = (source, json, extra) => ({ sys_id: hex(8000 + source.charCodeAt(5)), ci: CI, class: LIN, discovery_source: source, sys_updated_on: ago(1), json: typeof json === 'string' ? json : JSON.stringify(json), ...Object.fromEntries(Array.from({ length: 55 }, (_, i) => [`col${i}`, ''])), ...extra });
  let denied, answer = {};
  const mock = await createYamlWorkflowMock(t, {
    route: req => { const table = req.pathname.split('/').at(-1); return denied === table ? failure(403, 'Denied by ACL') : answer[table] ? json({ result: answer[table] }) : undefined; },
    tables: {
      ...reconciliationTables({
        rules: [[LIN, 'Feed A', 100, 'os,ram,cost'], [LIN, 'Feed B', 200, 'os,ram,cost'], [LIN, 'Feed C', 300, 'ram']],
        refresh: [[LIN, 'Feed A', DAYS(7)]], properties: { [MULTISOURCE]: 'true' },
      }),
      cmdb_ci: [record, { sys_id: hex(2), name: 'twin', sys_class_name: LIN }, { sys_id: hex(3), name: 'twin', sys_class_name: 'cmdb_ci_kiosk' }], [LIN]: [record],
      cmdb_datasource_last_update: [last('os', 'Feed B', 2), last('os', 'Feed A', 3), last('ram', 'Feed B', 1), last('ram', 'Feed A', 30), last('cost', 'Feed A', 4)],
      cmdb_multisource_data: [reports('Feed A', { os: 'Linux 9', ram: 2048, cost: 12, sys_class_name: LIN }), reports('Feed B', { os: 'Linux 8', department: hex(9), sys_class_name: LIN }, { col36: '4096.0' }), reports('Feed C', 'not json', { col12: 'Linux 7', col13: 'the parent class column' })],
      cmdb_multisource_column_metadata: [['cmdb_ci_computer', 'os', 'col12'], ['cmdb_ci', 'os', 'col13'], ['cmdb_ci_computer', 'ram', 'col36']].map(([table, field, ms_table_field], i) => ({ sys_id: hex(9000 + i), table, field, ms_table_field })),
    },
  });
  const data = async (...args) => {
    const run = await mock.run(['cmdb', 'reconciliation', 'data', 'host-01', ...args]);
    assert.equal(run.exit, 0, run.stdout + run.stderr);
    return run.data;
  };

  // Feed A outranks Feed B on os and reported it 3 days ago, so os is flagged. On ram Feed A went stale after 7 days, so Feed B's value stands.
  const governed = await data();
  assert.deepEqual([governed.ci, governed.attributes.map(row => row.attribute), governed.omitted, governed.flagged], [{ sys_id: CI, name: 'host-01', class: LIN }, ['os', 'cost', 'ram'], 77, 1]);
  const [os, cost, ram] = governed.attributes;
  assert.deepEqual([os.value, os.set_by, os.expected_sources, os.not_from_top_source], ['Linux 8', 'Feed B', ['Feed A'], true]);
  assert.match(os.notes.join(), /^Feed A ranks above Feed B here and is not stale, so the next update from Feed A should replace this value\.$/);
  assert.deepEqual(os.sources.map(({ source, rank, value, stale }) => [source, rank, value, stale]), [['Feed A', 1, 'Linux 9', false], ['Feed B', 2, 'Linux 8', false], ['Feed C', null, 'Linux 7', false]]);
  assert.deepEqual([ram.set_by, ram.expected_sources, ram.not_from_top_source, ram.sources.map(({ source, rank, value, stale }) => [source, rank, value, stale])],
    ['Feed B', ['Feed B'], false, [['Feed A', 1, '2048', true], ['Feed B', 2, '4096.0', false], ['Feed C', 3, null, false]]]);
  assert.deepEqual(ram.notes, []);
  // The right source is recorded, but the CMDB no longer holds what it sent.
  assert.deepEqual([cost.not_from_top_source, cost.notes], [false, ['Feed A last reported "12", which is not the CMDB value.']]);
  assert.match(governed.warnings.join('\n'), /^What Feed C reported could not be read in full/);
  assert.match((await mock.run(['cmdb', 'reconciliation', 'data', CI, '--styled'])).stdout, /os = Linux 8 {2}set by Feed B[^\n]*NOT FROM THE TOP SOURCE \(Feed A\)[\s\S]*1 {2}Feed A[^\n]*Linux 9/);

  // --all shows every attribute with a value. A reference is compared by its sys_id and shown by its name.
  const everything = await data('--all');
  assert.deepEqual([everything.attributes.length, everything.omitted], [80, 0]);
  const department = everything.attributes.find(row => row.attribute === 'department');
  assert.deepEqual([department.value, department.display_value, department.not_from_top_source, department.sources.map(entry => entry.source)], [hex(9), 'Payroll', null, ['Feed B']]);

  // The two values agree, so only the source is out of order. With no recorded source the reported values settle it.
  const [updates, stored] = ['cmdb_datasource_last_update', 'cmdb_multisource_data'].map(table => mock.tables.get(table));
  stored[0].json = JSON.stringify({ os: 'Linux 8', ram: 2048, cost: 12 });
  assert.deepEqual((await data()).attributes.find(row => row.attribute === 'os').notes, ['Feed A reported the same value, so only the source is out of order.']);
  mock.tables.set('cmdb_datasource_last_update', []);
  mock.tables.get('cmdb_datasource_staleness')[0].active = 'false';
  assert.deepEqual((await data()).attributes.map(row => [row.attribute, row.set_by, row.not_from_top_source, row.notes[0]]), [
    ['cost', null, true, 'No source is recorded for this value, and it is not what Feed A reported.'], ['ram', null, true, 'No source is recorded for this value, and it is not what Feed A reported.'], ['os', null, false, 'No source is recorded for this value, and it is what Feed A reported.'],
  ]);
  mock.tables.get('cmdb_datasource_staleness')[0].active = 'true';
  mock.tables.set('cmdb_datasource_last_update', updates);
  stored[0].json = JSON.stringify({ os: 'Linux 9', ram: 2048, cost: 12 });

  // Where the rules cannot settle it, the answer is unknown: a filter that is not evaluated, a dynamic rule, or no rule at all.
  const rules = mock.tables.get('cmdb_reconciliation_definition');
  rules[0].condition = 'department=1^EQ';
  const filtered = (await data()).attributes.find(row => row.attribute === 'os');
  assert.deepEqual([filtered.not_from_top_source, filtered.notes], [null, ['The rule for Feed A has a filter, which is not evaluated, so the top source is not known.']]);
  mock.tables.set('cmdb_reconciliation_definition', []);
  mock.tables.set('cmdb_dynamic_reconciliation_definition', reconciliationTables({ dynamic: [[LIN, 'largest_value', 'ram,cost']] }).cmdb_dynamic_reconciliation_definition);
  const loose = await data();
  assert.deepEqual(loose.attributes.map(row => [row.attribute, row.dynamic ?? null, row.not_from_top_source, row.notes.join('|')]), [['cost', 'largest_value', null, 'A dynamic rule picks the largest value here, so no one source is expected.'], ['os', null, null, 'No rule covers this attribute, so any source can update it.'], ['ram', 'largest_value', null, 'A dynamic rule picks the largest value here, so no one source is expected.']]);
  mock.tables.set('cmdb_dynamic_reconciliation_definition', []);
  mock.tables.set('cmdb_reconciliation_definition', rules); rules[0].condition = '';

  const refreshRows = mock.tables.get('cmdb_datasource_staleness');
  // A stale refresh rule on a parent class, a source nobody can place, and a source whose data cannot be read.
  mock.tables.get('cmdb_datasource_staleness')[0].applies_to = 'cmdb_ci';
  assert.match((await data()).warnings.join('\n'), /^ServiceNow does not document whether a data refresh rule on a parent class covers cmdb_ci_linux_server/m);
  mock.tables.get('cmdb_datasource_staleness')[0].applies_to = LIN;
  mock.tables.set('cmdb_reconciliation_definition', reconciliationTables({ rules: [[LIN, 'Feed C', 5, 'ram,os'], [LIN, 'Feed B', 10, 'cost'], [LIN, 'Feed A', 100, 'os,ram,cost']] }).cmdb_reconciliation_definition);
  const outside = await data(), [cost2, ram2, os2] = ['cost', 'ram', 'os'].map(name => outside.attributes.find(entry => entry.attribute === name));
  assert.deepEqual([ram2.not_from_top_source, ram2.notes], [null, ['What Feed C reported could not be read, so the top source is not known.']]);
  assert.deepEqual([os2.expected_sources, os2.not_from_top_source, os2.notes], [['Feed C'], true, ['The rules do not let Feed B update this attribute. They let Feed C.', 'The next update from Feed C should replace this value.']]);
  assert.deepEqual([cost2.expected_sources, cost2.not_from_top_source], [['Feed A'], false]); // Feed B ranks first and has sent no cost.
  // Two sources share first place, then every ranked source is stale, then a refresh rule has no recorded update to measure.
  const osWith = async (order, refresh, recorded = updates) => {
    Object.entries(reconciliationTables({ rules: order, refresh })).forEach(([table, rows]) => /definition$|staleness$/.test(table) && mock.tables.set(table, rows));
    mock.tables.set('cmdb_datasource_last_update', recorded);
    const { expected_sources, not_from_top_source, notes } = (await data()).attributes.find(entry => entry.attribute === 'os');
    return [expected_sources, not_from_top_source, notes];
  };
  const both = [[LIN, 'Feed A', 100, 'os'], [LIN, 'Feed B', 100, 'os']], late = [[LIN, 'Feed A', 100, 'os'], [LIN, 'Feed B', 200, 'os']], days = DAYS(1);
  assert.deepEqual(await osWith(both, []), [['Feed A', 'Feed B'], false, []]);
  assert.deepEqual(await osWith(late, [[LIN, 'Feed A', days], [LIN, 'Feed B', days]]), [['Feed A', 'Feed B'], false, []]);
  // A source that ranked first when it set the value is not out of order because it has gone stale since.
  assert.deepEqual(await osWith(late, [[LIN, 'Feed A', days]], [last('os', 'Feed B', 60), last('os', 'Feed A', 10)].reverse()), [['Feed B'], false, ['Feed A is stale (after 1d), so the next update from Feed B can replace this value.', 'Feed A last reported "Linux 9", which is not the CMDB value.']]);
  // First place is shared, nothing is recorded, and the CMDB holds the second source's value. Then a version that only looks like the same number.
  assert.deepEqual(await osWith(both, [], []), [['Feed A', 'Feed B'], false, ['No source is recorded for this value, and it is what Feed A or Feed B reported.']]);
  const host = mock.tables.get(LIN)[0];
  stored[0].json = JSON.stringify({ os: '8.10' }); host.os = '8.1';
  assert.deepEqual(await osWith([[LIN, 'Feed A', 100, 'os']], [], []), [['Feed A'], true, ['No source is recorded for this value, and it is not what Feed A reported.']]);
  // Feed B's newer value may have been refused. Where every rule has a filter, any source may be free to update, and with no report at all nothing decides it.
  stored[0].json = JSON.stringify({ ram: 1 }); stored[1].json = JSON.stringify({ os: '9' });
  const alone = [[LIN, 'Feed A', 100, 'os']];
  assert.deepEqual(await osWith(alone, []), [['Feed A'], true, ['The rules do not let Feed B update this attribute. They let Feed A.', 'The next update from Feed A should replace this value.']]);
  assert.deepEqual(await osWith(alone, [], [last('os', 'Feed B', 2)]), [[], null, ['The rules do not let Feed B update this attribute. No update or report from a source they allow is recorded.', 'Feed B last reported "9", which is not the CMDB value. The rules may have refused it.']]);
  assert.deepEqual((await osWith([[LIN, 'Feed A', 100, 'os', { condition: 'department=1^EQ' }]], [], [last('os', 'Feed B', 2)])).slice(1), [null, ['Every rule here has a filter, which is not evaluated, so any source may be free to update this CI.', 'Feed B last reported "9", which is not the CMDB value.']]);
  assert.deepEqual(await osWith(alone, [], []), [[], null, ['No update or report from a source the rules allow is recorded.']]);
  host.os = 'Linux 8'; stored[0].json = JSON.stringify({ os: 'Linux 9', ram: 2048, cost: 12, last_discovered: '2026-12-22 01:00:00', u_hidden: 1 }); stored[1].json = JSON.stringify({ os: 'Linux 8', department: hex(9), last_discovered: '2026-12-20 01:00:00', u_hidden: 2 });
  // Two sources report a column that is not on the CI. A time is shown in UTC on every line, not in the user's own zone on one of them.
  host.last_discovered = { value: '2026-12-22 01:00:00', display_value: '2026-12-22 12:00:00' };
  assert.match((await mock.run(['cmdb', 'reconciliation', 'data', CI, '--styled'])).stdout, /last_discovered = 2026-12-22 01:00:00 UTC [\s\S]*Feed A {2}2026-12-22 01:00:00 UTC[\s\S]*Warning: More than one source reports u_hidden, which you cannot read/);
  // A rule for the whole class on a CI that no source has touched: the rule is not denied.
  const reported = mock.tables.get('cmdb_multisource_data');
  mock.tables.set('cmdb_multisource_data', []);
  mock.tables.set('cmdb_reconciliation_definition', reconciliationTables({ rules: [[LIN, 'Feed A', 100, '']] }).cmdb_reconciliation_definition);
  const untouched = await mock.run(['cmdb', 'reconciliation', 'data', CI, '--styled']);
  assert.match(untouched.stdout, /Warning: A rule covers the whole class, but no source has a recorded update or report on this CI\. Add --all/);
  assert.doesNotMatch(untouched.stdout, /No attribute here is covered/);
  mock.tables.set('cmdb_multisource_data', reported);
  // Another record's row, or a mapped column the account cannot read, is not shown as this CI's.
  const [first, ...others] = reported, { col12: _gone, ...cut } = first;
  for (const [table, rows, message] of [['cmdb_multisource_data', [{ ...first, ci: hex(2) }, ...others], /cmdb_multisource_data returned a row for another record/], ['cmdb_multisource_data', [cut, ...others], /omitted col12/], ['cmdb_datasource_last_update', [{ ...last('os', 'Feed A', 1), record: hex(2) }], /cmdb_datasource_last_update returned a row for another record/], [LIN, [{ ...record, sys_id: hex(2) }], /returned a row for another record/]]) {
    answer = { [table]: rows };
    const wrong = await mock.run(['cmdb', 'reconciliation', 'data', CI]);
    assert.deepEqual([wrong.exit, message.test(wrong.envelope.error)], [1, true], wrong.stdout);
  }
  answer = {};
  mock.tables.get('cmdb_ci')[1].sys_class_name = '';
  const unknown = await mock.run(['cmdb', 'reconciliation', 'data', hex(2)]);
  assert.deepEqual([unknown.exit, /The class of CI 0+2 could not be read/.test(unknown.envelope.error)], [1, true], unknown.stdout);
  assert.deepEqual(await osWith(late, [[LIN, 'Feed A', days]], updates.filter(entry => entry.discovery_source !== 'Feed A')), [[], null, ['Feed A has a refresh rule and no recorded update here, so the top source is not known.']]);
  mock.tables.set('cmdb_datasource_last_update', updates);
  mock.tables.set('cmdb_datasource_staleness', refreshRows);
  mock.tables.set('cmdb_reconciliation_definition', rules);

  // With CMDB 360 off there are no reported values, and the output says so. The recorded sources still settle the flag.
  mock.tables.get('sys_properties')[0].value = 'false';
  const before = mock.requests.length, off = await data();
  assert.equal(mock.requests.slice(before).some(req => /multisource/.test(req.pathname)), false);
  assert.match(off.warnings[0], /^CMDB 360 is off .* so what each source reported is not kept/);
  assert.deepEqual(off.attributes.map(row => [row.attribute, row.value, row.set_by, row.not_from_top_source, row.sources[0].value]), [['os', 'Linux 8', 'Feed B', true, null], ['cost', '10', 'Feed A', false, null], ['ram', '4096', 'Feed B', false, null]]);

  mock.tables.get('sys_properties')[0].value = 'true';
  for (denied of ['cmdb_datasource_last_update', 'cmdb_multisource_data', 'cmdb_reconciliation_definition']) {
    const refused = await mock.run(['cmdb', 'reconciliation', 'data', CI]);
    assert.deepEqual([refused.exit, /HTTP 403/.test(refused.envelope.error)], [1, true], denied);
  }
  denied = undefined;
  const twin = await mock.run(['cmdb', 'reconciliation', 'data', 'twin']);
  assert.deepEqual([twin.exit, twin.envelope.code], [1, 'ambiguous'], twin.stdout);
  assert.equal(mock.writes().length, 0);
}
