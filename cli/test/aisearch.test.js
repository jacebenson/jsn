import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createYamlWorkflowMock, failure, json } from './helpers/yaml-workflow-mock.js';
import { rankedDiscoveries } from '../src/commands/find.js';
import { buildCLI } from '../src/cli.js';

const id = n => n.toString(16).padStart(32, '0');
const [INC, KB, USERS, PROBLEM, EXT] = [1, 2, 3, 4, 5].map(id);
const ingest = (n, table, extra) => ({ sys_id: id(100 + n), datasource: table, state: 'indexed', start: '2026-12-01 01:00:00', end: '2026-12-01 01:05:00', records_processed: '40', ais_records_processed: '40', error_count: '0', minor_error_count: '0', warning_count: '0', partial_ingestion: 'false', ...extra });
const SOURCES = [
  { sys_id: INC, name: 'Incident', source: 'incident', type: 'internal', active: 'true', sys_updated_on: '2026-11-01 00:00:00' },
  { sys_id: KB, name: 'Knowledge Table', source: 'kb_knowledge', type: 'internal', active: 'true', sys_updated_on: '2026-12-02 00:00:00' },
  { sys_id: USERS, name: 'User table', source: 'sys_user', type: 'internal', active: 'true', sys_updated_on: '2026-11-01 00:00:00' },
  { sys_id: PROBLEM, name: 'Problem', source: 'problem', type: 'internal', active: 'false', sys_updated_on: '2026-11-01 00:00:00' },
  { sys_id: EXT, name: 'SharePoint', source: 'x_sharepoint', type: 'external', active: 'true', sys_updated_on: '2026-11-01 00:00:00' },
];

// The mock's generic Table API ignores ORDERBY, so rows are seeded newest first, as the instance returns them.
async function instance(t, { properties = [{ name: 'glide.ais.enabled', value: 'false' }, { name: 'glide.ais.initialized', value: 'false' }], service = true, history, deny = {}, route } = {}) {
  return createYamlWorkflowMock(t, {
    tables: {
      sys_properties: properties,
      sys_service: service ? [{ sys_id: id(50), name: 'AISearch', sys_created_on: '2026-12-20 20:56:03' }] : [],
      ais_datasource: SOURCES,
      ais_ingest_datasource_stats: history || [ingest(2, 'incident', { error_count: '2', start: '2026-12-03 01:00:00', end: '2026-12-03 01:04:00' }), ingest(1, 'incident'), ingest(3, 'kb_knowledge')],
      ais_ingest_table_stats: [{ sys_id: id(200), datasource_stats: id(102), table: 'incident', state: 'indexed', error_count: '2', minor_error_count: '0', warning_count: '0', records_processed: '38' },
        { sys_id: id(201), datasource_stats: id(102), table: 'incident_task', state: 'indexed', error_count: '0', minor_error_count: '0', warning_count: '0', records_processed: '9' }],
      // The string column holds the indexed source's table, the same key its reference fields store.
      ais_datasource_stats: [{ sys_id: id(300), datasource: 'incident', document_count: '38', type: 'keyword', sys_updated_on: '2026-12-04 00:00:00' }, { sys_id: id(301), datasource: 'incident', document_count: '12', type: 'keyword', sys_updated_on: '2026-12-01 00:00:00' }],
      ais_search_profile: [
        { sys_id: id(10), name: 'portal_profile', label: 'Portal Profile', description: 'Portal search', state: 'DRAFT', active: 'true', publish_id: 'p-1', sys_scope: 'global', sys_updated_on: '2026-12-12 06:44:49' },
        { sys_id: id(11), name: 'new_profile', label: 'Shared Label', state: 'NEW', active: 'true', sys_scope: 'global' },
        { sys_id: id(12), name: 'other_profile', label: 'Shared Label', state: 'PUBLISHED', active: 'false', sys_scope: 'global' },
      ],
      sys_search_context_config: [
        { sys_id: id(20), name: 'Portal Search', search_engine: 'ai_search', search_profile: id(10), search_results_limit: '10', genius_results_limit: '1', spell_check: 'true', enable_exact_match: 'false', sys_scope: 'global' },
        { sys_id: id(21), name: 'Bare AI Search', search_engine: 'ai_search', search_profile: '', search_results_limit: '10', genius_results_limit: '', spell_check: 'false', enable_exact_match: 'true', sys_scope: 'global' },
        { sys_id: id(22), name: 'Workspace Zing', search_engine: 'zing', search_profile: '', search_results_limit: '15', genius_results_limit: '', spell_check: 'false', enable_exact_match: 'true', sys_scope: 'global' },
        { sys_id: id(23), name: 'Mobile', search_engine: '', search_profile: '', search_results_limit: '10', genius_results_limit: '', spell_check: 'false', enable_exact_match: 'true', sys_scope: 'global' },
      ],
      ais_search_profile_ais_search_source_m2m: [{ sys_id: id(30), profile: id(10), search_source: id(40), exclude_in_regular_search: 'false', exclude_in_now_assist_genius_results: 'true' },
        { sys_id: id(31), profile: id(10), search_source: id(41), exclude_in_regular_search: 'false', exclude_in_now_assist_genius_results: 'false' }],
      ais_search_source: [{ sys_id: id(40), name: 'Tasks - Incidents', active: 'true', condition: 'active=true^EQ', datasource: 'incident' },
        { sys_id: id(41), name: 'Problems', active: 'true', condition: '', datasource: 'problem' }],
      ais_search_profile_ais_dictionary_m2m: [{ sys_id: id(60), profile: id(10), dictionary: id(61), marked_for_deletion: 'true' }, { sys_id: id(62), profile: id(10), dictionary: id(63), marked_for_deletion: 'false' }],
      ais_dictionary: [{ sys_id: id(61), name: 'default_synonym_dictionary', label: 'Default Synonym Dictionary', type: 'SYNONYM', state: 'DRAFT', active: 'true', locale: 'en' }],
      ais_rule: [{ sys_id: id(70), profile: id(10), label: 'Boost open incidents', state: 'PUBLISHED', trigger: 'vpn', condition_table: 'incident', start_date: '', end_date: '', genius_only: 'false', marked_for_deletion: 'false' }],
      ais_rule_action: [{ sys_id: id(71), rule: id(70), label: 'Boost active', type: 'BOOST', order: '100', state: 'PUBLISHED', boost_type: 'field', boost_field_name: 'active', boost_value: 'true', boost_number: '500', block_doc: '', promote_doc: '', marked_for_deletion: 'false' }],
      ais_search_profile_ais_genius_result_configuration_m2m: [{ sys_id: id(80), profile: id(10), genius_result_configuration: id(81), order: '100' }, { sys_id: id(82), profile: id(10), genius_result_configuration: id(83), order: '300' }],
      ais_genius_result_configuration: [{ sys_id: id(81), name: 'People', active: 'false', category: 'people' }, { sys_id: id(83), name: 'Q&A', active: 'true', category: 'qna' }],
    },
    route(req) {
      if (route) { const spec = route(req); if (spec) return spec; }
      const table = /^\/api\/now\/table\/([a-z_0-9]+)$/.exec(req.pathname)?.[1];
      if (deny[table]) return failure(deny[table]);
      if (req.pathname === '/api/now/stats/ais_dictionary_term') return json({ result: { stats: { count: req.query === `dictionary=${id(61)}` ? '42' : '0' } } });
      return undefined;
    },
  });
}
const aisReads = mock => mock.requests.filter(req => /\/api\/now\/(table|stats)\/(ais_|sys_search_context_config|sys_properties|sys_service)/.test(req.pathname));

test('aisearch status says whether AI Search is on and, per indexed source, its last ingestion, errors, record count and what was never indexed', async t => {
  const mock = await instance(t);
  const run = await mock.run(['aisearch', 'status']);
  assert.equal(run.exit, 0, run.stdout + run.stderr);
  const { data } = run;
  assert.deepEqual(data.ai_search, { state: 'requested', enabled: false, initialized: false, requested_on: '2026-12-20 20:56:03' });
  assert.match(data.warnings[0], /^AI Search was requested on 2026-12-20 20:56:03 UTC and is not enabled yet/);
  const by = Object.fromEntries(data.sources.map(source => [source.table, source]));
  assert.deepEqual(Object.fromEntries(data.sources.map(source => [source.table, source.status])),
    { incident: 'errors', kb_knowledge: 'reindex_required', sys_user: 'never_indexed', problem: 'inactive', x_sharepoint: 'external' });
  // The newest ingestion and the newest count win; only the tables with problems are listed.
  assert.deepEqual(by.incident.last_ingestion, { sys_id: id(102), state: 'indexed', start: '2026-12-03 01:00:00', end: '2026-12-03 01:04:00', records_processed: 40, errors: 2, minor_errors: 0, warnings: 0, partial: false });
  assert.deepEqual(by.incident.tables_with_problems, [{ table: 'incident', state: 'indexed', errors: 2, minor_errors: 0, warnings: 0, records_processed: 38 }]);
  assert.deepEqual(by.incident.indexed_records, [{ type: 'keyword', count: 38, as_of: '2026-12-04 00:00:00' }]);
  assert.match(by.incident.logs, /^jsn logs list --since '2026-12-03 01:00:00' --query sourceSTARTSWITHAIS-Datasource\^sourceLIKEincident\^level=2$/);
  assert.deepEqual(data.counts, { sources: 5, active: 4, never_indexed: 1, with_errors: 1, reindex_required: 1, inactive: 1, external: 1, unknown: 0 });
  // Joins use the stored key: an ingestion row's datasource holds the indexed source's table, not its name.
  const history = mock.requestsTo('GET', 'ais_ingest_datasource_stats')[0];
  assert.equal(history.query, 'datasourceINincident,kb_knowledge,sys_user,problem^ORDERBYDESCsys_created_on');
  assert.equal(history.searchParams.get('sysparm_limit'), '1001');
  assert.deepEqual(mock.writes(), []);

  // A full history window cannot prove a source was never indexed, so it says unknown.
  const crowded = await instance(t, { history: Array.from({ length: 1001 }, (_, n) => ingest(1000 + n, 'incident')) });
  const window = (await crowded.run(['aisearch', 'status'])).data;
  assert.deepEqual(window.sources.filter(source => source.table !== 'incident').map(source => source.status), ['unknown', 'unknown', 'inactive', 'external']);
  assert.ok(window.warnings.some(text => /newest 1000 ingestion rows/.test(text)), window.warnings.join('\n'));
  // Properties that cannot be read leave the state unknown, never "not enabled".
  const hidden = (await (await instance(t, { deny: { sys_properties: 403 } })).run(['aisearch', 'status'])).data;
  assert.deepEqual([hidden.ai_search.state, hidden.ai_search.enabled], ['unknown', null]);
  // An unreadable request record is unknown too: the request may be under way.
  for (const [options, state] of [[{ properties: [{ name: 'glide.ais.enabled', value: 'true' }, { name: 'glide.ais.initialized', value: 'true' }], service: false }, 'ready'], [{ service: false }, 'not_enabled'],
    [{ properties: [{ name: 'glide.ais.enabled', value: 'true' }, { name: 'glide.ais.initialized', value: 'false' }] }, 'initializing'], [{ deny: { sys_service: 403 } }, 'unknown']]) {
    assert.equal((await (await instance(t, options)).run(['aisearch', 'status'])).data.ai_search.state, state, JSON.stringify(options));
  }
  // A missing, denied or malformed source table is an error, never an empty index.
  for (const route of [() => failure(400, 'Invalid table ais_datasource'), () => failure(403), () => json({ result: { nope: true } })]) {
    const broken = await (await instance(t, { route: req => req.pathname === '/api/now/table/ais_datasource' ? route() : undefined })).run(['aisearch', 'status']);
    assert.deepEqual([broken.ok, broken.exit === 0], [false, false], broken.stdout);
  }
  const bad = await instance(t);
  for (const args of [['status', '--limit', '0'], ['status', '--limit', '201'], ['apps', '--offset', '-1']]) {
    const refused = await bad.run(['aisearch', ...args]);
    assert.deepEqual([refused.ok, refused.exit === 0], [false, false], args.join(' '));
  }
  assert.deepEqual(aisReads(bad), []);

  const every = buildCLI().commandRegistry({ details: true });
  for (const query of ['ai search', 'aisearch', 'search profile', 'indexed source', 'search application']) {
    assert.ok(rankedDiscoveries(every, { query }).slice(0, 2).some(row => row.args[0] === 'aisearch'), query);
  }
});

test('aisearch apps and profile show each application\'s engine and profile, and what a profile holds, flagging unpublished changes', async t => {
  const mock = await instance(t);
  const apps = await mock.run(['aisearch', 'apps']);
  assert.equal(apps.exit, 0, apps.stdout + apps.stderr);
  const by = Object.fromEntries(apps.data.applications.map(app => [app.name, app]));
  assert.deepEqual(by['Portal Search'], { sys_id: id(20), name: 'Portal Search', engine: 'ai_search', profile: { sys_id: id(10), name: 'portal_profile', label: 'Portal Profile', state: 'DRAFT', active: true },
    search_results_limit: 10, genius_results_limit: 1, typo_handling: true, exact_match: false, scope: 'global', notes: ['Its search profile has unpublished changes, which searches do not use until it is published.'] });
  assert.deepEqual([by['Bare AI Search'].notes, by['Workspace Zing'].notes, by.Mobile.engine, by.Mobile.notes], [['It uses AI Search with no search profile.'], [], '', ['Its Search Engine is empty.']]);
  assert.deepEqual(apps.data.counts, { applications: 4, ai_search: 2, zing: 1, not_set: 1, profile_not_published: 1 });
  assert.equal(mock.requestsTo('GET', 'ais_search_profile')[0].query, `sys_idIN${id(10)}`);

  // Named by label, name or sys_id; a shared label is ambiguous.
  for (const name of ['Portal Profile', 'portal_profile', id(10)]) {
    const shown = await mock.run(['aisearch', 'profile', name]);
    assert.equal(shown.exit, 0, shown.stdout + shown.stderr);
    assert.equal(shown.data.profile.sys_id, id(10), name);
  }
  const { data } = await mock.run(['aisearch', 'profile', 'portal_profile']);
  assert.deepEqual([data.profile.state, data.unpublished_changes], ['DRAFT', true]);
  assert.match(data.warnings[0], /^This profile has unpublished changes\. .*"To make a search profile's settings active in search queries, you must publish it\."/);
  assert.deepEqual(data.sources.map(source => [source.name, source.table, source.indexed_source?.name, source.indexed_source?.active, source.excluded_from_genius_results]),
    [['Tasks - Incidents', 'incident', 'Incident', true, true], ['Problems', 'problem', 'Problem', false, false]]);
  assert.ok(data.warnings.some(text => /Problems reads the indexed source Problem \(problem\), which is inactive/.test(text)), data.warnings.join('\n'));
  // A link whose dictionary is gone is reported, not dropped.
  assert.deepEqual(data.dictionaries, [{ sys_id: id(61), name: 'default_synonym_dictionary', label: 'Default Synonym Dictionary', type: 'SYNONYM', state: 'DRAFT', active: true, locale: 'en', terms: 42, marked_for_deletion: true }, { sys_id: id(63), missing: true }]);
  assert.ok(data.warnings.includes(`A linked dictionary ${id(63)} was not found or cannot be read.`), data.warnings.join('\n'));
  assert.deepEqual(data.rules.map(rule => [rule.label, rule.trigger, rule.actions.map(action => [action.type, action.order, action.boost_field_name])]), [['Boost open incidents', 'vpn', [['BOOST', 100, 'active']]]]);
  assert.deepEqual(data.genius_results.map(row => [row.order, row.name, row.active]), [[100, 'People', false], [300, 'Q&A', true]]);
  assert.deepEqual(data.applications, [{ sys_id: id(20), name: 'Portal Search', engine: 'ai_search' }]);
  assert.deepEqual(mock.writes(), []);

  const ambiguous = await mock.run(['aisearch', 'profile', 'Shared Label']);
  assert.equal(ambiguous.ok, false);
  assert.match(ambiguous.stdout + ambiguous.stderr, new RegExp(`${id(11)}.*${id(12)}`, 's'));
  const never = (await mock.run(['aisearch', 'profile', 'new_profile'])).data;
  assert.deepEqual([never.unpublished_changes, never.applications], [true, []]);
  assert.match(never.warnings[0], /^This profile has never been published/);
  const reads = aisReads(mock).length;
  for (const [name, message] of [['No such profile', /not found/], ['Label, with comma', /sys_id/]]) {
    const refused = await mock.run(['aisearch', 'profile', name]);
    assert.equal(refused.ok, false, name);
    assert.match(refused.stdout + refused.stderr, message);
  }
  // The unsafe name is refused before any read; the unknown one reads only the profile table.
  assert.deepEqual(aisReads(mock).slice(reads).map(req => req.pathname.split('/').at(-1)), ['ais_search_profile', 'ais_search_profile']);
  // A linked row that points at another profile is the instance misreporting, not data to show.
  const crossed = await instance(t, { route: req => req.pathname.endsWith('ais_search_profile_ais_search_source_m2m') ? json({ result: [{ sys_id: id(30), profile: id(11), search_source: id(40) }] }) : undefined });
  assert.equal((await crossed.run(['aisearch', 'profile', 'portal_profile'])).ok, false);
});
