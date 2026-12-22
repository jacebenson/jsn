import assert from 'node:assert/strict';
import { applyScenario } from './cmdb-reconciliation-apply-scenario.js';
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
  for (const scenario of [showScenario, applyScenario]) {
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
