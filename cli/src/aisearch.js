// AI Search configuration, read-only: whether AI Search is on, what each indexed source last did, which search
// application uses which engine and profile, and what a profile holds.
//
// The AI Search Status page (ais_status) reads glide.ais.enabled and glide.ais.initialized, and takes a sys_service row
// named AISearch as "requested". Indexed sources (ais_datasource) are keyed by their table: the reference fields that
// point at one (ais_search_source.datasource, ais_ingest_datasource_stats.datasource) store `source`, not the sys_id. A
// source with no ingestion row has never been indexed; one changed since its last ingestion started needs reindexing
// (both as the AI Search admin console reports them). A profile in Draft has unpublished changes and one in New was never
// published; searches use only what was published. The publish history (ais_publish_history) is not read: its read ACL
// takes the maint role and admin does not override it. Indexing, publishing and searching are outside these commands.
import { AppError, CodeAmbiguous, CodeAPI, errNotFoundHint, errUsage, errUsageHint } from './errors.js';
import { assertSafeExactMatch, quoteShellArg } from './helpers.js';
import { isSysId } from './resolve-record.js';

const HISTORY = 1000;
const CHILDREN = 200;
const TABLE = /^[a-zA-Z][a-zA-Z0-9_]*$/;
const raw = value => String(value && typeof value === 'object' ? value.value ?? '' : value ?? '');
const isOn = value => ['true', '1'].includes(raw(value));
const int = value => /^-?\d+$/.test(raw(value)) ? Number(raw(value)) : null;
const ENGINES = { ai_search: 'AI Search', zing: 'Zing' };
const PUBLISH_DOC = '"To make a search profile\'s settings active in search queries, you must publish it."';

function bounds(limit, offset) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw errUsage('--limit must be an integer from 1 to 200.');
  if (!Number.isSafeInteger(offset) || offset < 0) throw errUsage('--offset must be a nonnegative integer.');
}

async function read(sdk, table, query, fields, limit, offset = 0) {
  const params = new URLSearchParams({ sysparm_query: query, sysparm_fields: fields, sysparm_limit: String(limit), sysparm_offset: String(offset), sysparm_display_value: 'false', sysparm_exclude_reference_link: 'true' });
  const rows = await sdk.listStrict(table, params);
  if (rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) throw new AppError(CodeAPI, `${table} returned malformed rows.`);
  return rows;
}
// The table every command starts from: a 400, 403 or 404 there means AI Search is absent or hidden, never an empty index.
async function readMain(sdk, table, ...args) {
  try { return await read(sdk, table, ...args); }
  catch (error) {
    if (![400, 403, 404].includes(error?.status)) throw error;
    throw new AppError(CodeAPI, `${table} could not be read (HTTP ${error.status}).`, 'AI Search may not be installed, or this account lacks ais_admin or admin.', error.status, error);
  }
}
// A side table that is denied or missing is unreadable (null), which callers report as unknown.
async function readOptional(sdk, ...args) {
  try { return await read(sdk, ...args); }
  catch (error) { if ([400, 403, 404].includes(error?.status)) return null; throw error; }
}
async function children(sdk, table, field, ids, fields, warnings, order = '') {
  if (!ids.length) return [];
  const rows = await read(sdk, table, `${field}IN${ids.join(',')}${order}`, [...new Set([field, ...fields.split(',')])].join(','), CHILDREN + 1);
  if (rows.some(row => !ids.includes(raw(row[field])))) throw new AppError(CodeAPI, `${table} returned a row outside the ${field} values asked for.`);
  if (rows.length > CHILDREN) warnings.push(`Only the first ${CHILDREN} ${table} rows are shown.`);
  return rows.slice(0, CHILDREN);
}
const page = (rows, limit, offset) => ({ rows: rows.slice(0, limit), pagination: { limit, offset, has_more: rows.length > limit, next_offset: rows.length > limit ? offset + limit : null } });

// ---- status

async function readState(sdk) {
  const properties = await readOptional(sdk, 'sys_properties', 'nameINglide.ais.enabled,glide.ais.initialized', 'name,value', 2);
  const value = name => { const row = properties?.find(p => raw(p.name) === name); return row ? isOn(row.value) : null; };
  const [enabled, initialized] = [value('glide.ais.enabled'), value('glide.ais.initialized')];
  const service = await readOptional(sdk, 'sys_service', 'name=AISearch', 'sys_id,sys_created_on', 1);
  const requested_on = service?.length ? raw(service[0].sys_created_on) : null;
  const state = enabled === true ? (initialized === true ? 'ready' : 'initializing') : enabled === false && service ? (requested_on ? 'requested' : 'not_enabled') : 'unknown';
  return { state, enabled, initialized, requested_on };
}

function stateWarning(ai) {
  if (ai.state === 'requested') return `AI Search was requested on ${ai.requested_on} UTC and is not enabled yet. The AI Search Status page says ServiceNow sets it up in the background and to check back after 24 hours. Until then nothing is indexed or searched.`;
  if (ai.state === 'not_enabled') return 'AI Search is not enabled on this instance, so nothing is indexed and no application searches with it. An admin starts it with Request AI Search on All > AI Search > AI Search Status.';
  if (ai.state === 'initializing') return 'AI Search is enabled and still initializing.';
  if (ai.state === 'unknown') return 'Whether AI Search is on is unknown: glide.ais.enabled, glide.ais.initialized or sys_service could not be read.';
  return null;
}

const ingestion = row => ({ sys_id: raw(row.sys_id), state: raw(row.state), start: raw(row.start), end: raw(row.end), records_processed: int(row.ais_records_processed) ?? int(row.records_processed),
  errors: int(row.error_count) ?? 0, minor_errors: int(row.minor_error_count) ?? 0, warnings: int(row.warning_count) ?? 0, partial: isOn(row.partial_ingestion) });

function sourceStatus(source, last, windowFull) {
  if (!source.active) return 'inactive';
  if (source.type === 'external') return 'external';
  if (!last) return windowFull ? 'unknown' : 'never_indexed';
  if (last.state === 'not_started') return 'queued';
  if (last.state === 'indexing') return 'indexing';
  if (last.start && source.updated && last.start < source.updated) return 'reindex_required';
  if (last.state === 'cancelled') return 'cancelled';
  return last.errors ? 'errors' : last.warnings ? 'warnings' : 'indexed';
}

export async function aiSearchStatus(sdk, { limit = 100, offset = 0 } = {}) {
  bounds(limit, offset);
  const { rows, pagination } = page(await readMain(sdk, 'ais_datasource', 'ORDERBYname^ORDERBYsys_id', 'sys_id,name,source,type,active,sys_updated_on', limit + 1, offset), limit, offset);
  const ai_search = await readState(sdk);
  const warnings = [stateWarning(ai_search)].filter(Boolean);
  const sources = rows.map(row => ({ sys_id: raw(row.sys_id), name: raw(row.name), table: raw(row.source), type: raw(row.type), active: isOn(row.active), updated: raw(row.sys_updated_on) }));
  const internal = sources.filter(source => source.type !== 'external' && TABLE.test(source.table));
  const tables = internal.map(source => source.table);

  const latest = new Map();
  let windowFull = false;
  if (tables.length) {
    const history = await read(sdk, 'ais_ingest_datasource_stats', `datasourceIN${tables.join(',')}^ORDERBYDESCsys_created_on`,
      'sys_id,datasource,state,start,end,records_processed,ais_records_processed,error_count,minor_error_count,warning_count,partial_ingestion', HISTORY + 1);
    windowFull = history.length > HISTORY;
    for (const row of history.slice(0, HISTORY)) if (tables.includes(raw(row.datasource)) && !latest.has(raw(row.datasource))) latest.set(raw(row.datasource), ingestion(row));
    if (windowFull) warnings.push(`Only the newest ${HISTORY} ingestion rows were read, so a source with none among them is reported as unknown, not never indexed.`);
  }
  // Per-table rows of each latest ingestion that had trouble.
  const troubled = [...latest.values()].filter(last => last.errors || last.warnings || last.state === 'cancelled').map(last => last.sys_id);
  const tableRows = troubled.length ? await readOptional(sdk, 'ais_ingest_table_stats', `datasource_statsIN${troubled.join(',')}`, 'datasource_stats,table,state,error_count,minor_error_count,warning_count,records_processed', HISTORY + 1) : [];
  // The record-count job writes one row per source a day; its datasource string is matched on the table or the sys_id.
  const keys = [...tables, ...internal.map(source => source.sys_id)];
  const countRows = keys.length ? await readOptional(sdk, 'ais_datasource_stats', `datasourceIN${keys.join(',')}^ORDERBYDESCsys_updated_on`, 'datasource,document_count,type,sys_updated_on', HISTORY + 1) : [];
  if (tableRows === null) warnings.push('ais_ingest_table_stats could not be read, so tables with errors are not listed.');
  if (countRows === null) warnings.push('ais_datasource_stats could not be read, so indexed record counts are unknown.');
  if (tableRows?.length > HISTORY) warnings.push(`Only ${HISTORY} ais_ingest_table_stats rows were read, so tables with errors may be missing.`);
  if (countRows?.length > HISTORY) warnings.push(`Only the newest ${HISTORY} ais_datasource_stats rows were read, so a source may show no record count.`);

  for (const source of sources) {
    const last = latest.get(source.table) ?? null;
    source.status = sourceStatus(source, last, windowFull);
    source.last_ingestion = last;
    if (last && tableRows) {
      source.tables_with_problems = tableRows.slice(0, HISTORY).filter(row => raw(row.datasource_stats) === last.sys_id && (int(row.error_count) || int(row.warning_count) || raw(row.state) === 'cancelled'))
        .map(row => ({ table: raw(row.table), state: raw(row.state), errors: int(row.error_count) ?? 0, minor_errors: int(row.minor_error_count) ?? 0, warnings: int(row.warning_count) ?? 0, records_processed: int(row.records_processed) }));
    }
    if (last?.errors || last?.warnings) source.logs = `jsn logs list --since ${quoteShellArg(last.start)} --query ${quoteShellArg(`sourceSTARTSWITHAIS-Datasource^sourceLIKE${source.table}^level=${last.errors ? 2 : 1}`)}`;
    if (countRows && source.type !== 'external') {
      const seen = new Set();
      source.indexed_records = countRows.slice(0, HISTORY).filter(row => [source.table, source.sys_id].includes(raw(row.datasource)))
        .filter(row => !seen.has(raw(row.type)) && seen.add(raw(row.type)))
        .map(row => ({ type: raw(row.type), count: int(row.document_count), as_of: raw(row.sys_updated_on) }));
    }
    delete source.updated;
  }
  const count = status => sources.filter(source => source.status === status).length;
  const counts = { sources: sources.length, active: sources.filter(source => source.active).length, never_indexed: count('never_indexed'), with_errors: count('errors'),
    reindex_required: count('reindex_required'), inactive: count('inactive'), external: count('external'), unknown: count('unknown') };
  return { ai_search, counts, sources, warnings, pagination };
}

const STATE_TEXT = { ready: 'AI Search is ready', initializing: 'AI Search is initializing', requested: 'AI Search is requested', not_enabled: 'AI Search is not enabled', unknown: 'AI Search state unknown' };
export function formatStatus(data) {
  const ai = data.ai_search;
  const lines = [`${STATE_TEXT[ai.state]} (glide.ais.enabled ${ai.enabled ?? 'unreadable'}, glide.ais.initialized ${ai.initialized ?? 'unreadable'}${ai.requested_on ? `, requested ${ai.requested_on} UTC` : ''})`, ...data.warnings, ''];
  for (const source of data.sources) {
    const last = source.last_ingestion;
    lines.push(`${source.name} (${source.table}) [${source.sys_id}]: ${source.status.replaceAll('_', ' ')}`);
    if (last) lines.push(`  Last ingestion ${last.state}, ${last.start || '?'} to ${last.end || '?'} UTC: ${last.records_processed ?? '?'} records, ${last.errors} errors, ${last.warnings} warnings${last.partial ? ', partial' : ''}`);
    for (const row of source.tables_with_problems || []) lines.push(`  ${row.table}: ${row.state}, ${row.errors} errors, ${row.warnings} warnings`);
    for (const row of source.indexed_records || []) lines.push(`  Indexed records${row.type ? ` (${row.type})` : ''}: ${row.count ?? '?'} as of ${row.as_of} UTC`);
    if (source.logs) lines.push(`  Messages: ${source.logs}`);
  }
  const c = data.counts;
  lines.push('', `${c.sources} indexed sources: ${c.active} active, ${c.never_indexed} never indexed, ${c.with_errors} with errors, ${c.reindex_required} needing reindex, ${c.inactive} inactive${c.unknown ? `, ${c.unknown} unknown` : ''}${data.pagination.has_more ? `; more from --offset ${data.pagination.next_offset}` : ''}.`);
  return lines.join('\n');
}

// ---- apps

const profileView = row => ({ sys_id: raw(row.sys_id), name: raw(row.name), label: raw(row.label), state: raw(row.state), active: isOn(row.active) });
function profileNote(profile) {
  if (profile.state === 'DRAFT') return 'Its search profile has unpublished changes, which searches do not use until it is published.';
  if (profile.state === 'NEW') return 'Its search profile has never been published.';
  if (profile.state !== 'PUBLISHED') return `Its search profile is in state ${profile.state || '(empty)'}.`;
  return null;
}

export async function aiSearchApps(sdk, { limit = 100, offset = 0 } = {}) {
  bounds(limit, offset);
  const { rows, pagination } = page(await readMain(sdk, 'sys_search_context_config', 'ORDERBYname^ORDERBYsys_id',
    'sys_id,name,search_engine,search_profile,search_results_limit,genius_results_limit,spell_check,enable_exact_match,sys_scope', limit + 1, offset), limit, offset);
  const ids = [...new Set(rows.map(row => raw(row.search_profile)).filter(isSysId))];
  const profiles = new Map((ids.length ? await read(sdk, 'ais_search_profile', `sys_idIN${ids.join(',')}`, 'sys_id,name,label,state,active', ids.length) : []).map(row => [raw(row.sys_id), profileView(row)]));
  const applications = rows.map(row => {
    const engine = raw(row.search_engine), profileId = raw(row.search_profile), profile = profiles.get(profileId) ?? null, notes = [];
    if (!engine) notes.push('Its Search Engine is empty.');
    if (engine === 'ai_search' && !profileId) notes.push('It uses AI Search with no search profile.');
    if (profileId && !profile) notes.push(`Its search profile ${profileId} was not found or cannot be read.`);
    if (profile && engine === 'ai_search') notes.push(profileNote(profile), profile.active ? null : 'Its search profile is inactive.');
    return { sys_id: raw(row.sys_id), name: raw(row.name), engine, profile, search_results_limit: int(row.search_results_limit), genius_results_limit: int(row.genius_results_limit),
      typo_handling: isOn(row.spell_check), exact_match: isOn(row.enable_exact_match), scope: raw(row.sys_scope), notes: notes.filter(Boolean) };
  });
  const counts = { applications: applications.length, ai_search: applications.filter(app => app.engine === 'ai_search').length, zing: applications.filter(app => app.engine === 'zing').length,
    not_set: applications.filter(app => !app.engine).length, profile_not_published: applications.filter(app => app.engine === 'ai_search' && app.profile && app.profile.state !== 'PUBLISHED').length };
  return { counts, applications, pagination };
}

export function formatApps(data) {
  const lines = [];
  for (const app of data.applications) {
    const profile = app.profile ? `${app.profile.label || app.profile.name} (${app.profile.state})` : 'no profile';
    lines.push(`${app.name} [${app.sys_id}]: ${ENGINES[app.engine] || 'no engine'}, ${profile}`);
    lines.push(`  Results ${app.search_results_limit ?? '-'}, Genius Results ${app.genius_results_limit ?? '-'}, typo handling ${app.typo_handling ? 'on' : 'off'}, exact match ${app.exact_match ? 'on' : 'off'}`);
    for (const note of app.notes) lines.push(`  ${note}`);
  }
  const c = data.counts;
  lines.push('', `${c.applications} search applications: ${c.ai_search} AI Search, ${c.zing} Zing, ${c.not_set} with no engine; ${c.profile_not_published} on a profile that is not published${data.pagination.has_more ? `; more from --offset ${data.pagination.next_offset}` : ''}.`);
  return lines.join('\n');
}

// ---- profile

const PROFILE_FIELDS = 'sys_id,name,label,description,state,active,publish_id,sys_scope,sys_updated_on';
async function findProfile(sdk, identifier) {
  const value = String(identifier ?? '').trim();
  if (!value) throw errUsage('Name a search profile by sys_id, name or label. jsn aisearch apps shows the profile each application uses.');
  try { assertSafeExactMatch(value); }
  catch (error) { throw errUsageHint(error.message, 'Name the profile by its name or sys_id instead.'); }
  for (const field of isSysId(value) ? ['sys_id'] : ['name', 'label']) {
    const rows = await readMain(sdk, 'ais_search_profile', `${field}=${value}`, PROFILE_FIELDS, 21);
    if (rows.length > 1) throw new AppError(CodeAmbiguous, `${rows.length > 20 ? 'More than 20' : rows.length} search profiles match "${value}". Name one by sys_id or name.`, rows.slice(0, 20).map(row => `${raw(row.sys_id)}  ${raw(row.name)} (${raw(row.label)})`).join('\n'));
    if (rows.length) return rows[0];
  }
  throw errNotFoundHint('Search profile', value, 'jsn records list --table ais_search_profile --fields name,label,state lists them.');
}

export async function aiSearchProfile(sdk, identifier) {
  const row = await findProfile(sdk, identifier);
  const id = raw(row.sys_id), warnings = [];
  const profile = { sys_id: id, name: raw(row.name), label: raw(row.label), description: raw(row.description), state: raw(row.state), active: isOn(row.active), scope: raw(row.sys_scope), updated: raw(row.sys_updated_on) };
  const linked = async (table, field, fields, order = '') => children(sdk, table, 'profile', [id], `${field},${fields}`, warnings, order);

  const sourceLinks = await linked('ais_search_profile_ais_search_source_m2m', 'search_source', 'exclude_in_regular_search,exclude_in_now_assist_genius_results');
  const sourceRows = await children(sdk, 'ais_search_source', 'sys_id', sourceLinks.map(link => raw(link.search_source)).filter(isSysId), 'sys_id,name,active,condition,datasource', warnings);
  const tables = [...new Set(sourceRows.map(source => raw(source.datasource)).filter(table => TABLE.test(table)))];
  const indexed = new Map((await children(sdk, 'ais_datasource', 'source', tables, 'sys_id,name,source,active', warnings)).map(source => [raw(source.source), { sys_id: raw(source.sys_id), name: raw(source.name), active: isOn(source.active) }]));
  const sources = sourceLinks.map(link => {
    const source = sourceRows.find(candidate => raw(candidate.sys_id) === raw(link.search_source));
    if (!source) return { sys_id: raw(link.search_source), name: null, missing: true };
    const table = raw(source.datasource), indexedSource = indexed.get(table) ?? null, name = raw(source.name);
    if (!indexedSource) warnings.push(`${name} reads the indexed source ${table}, which was not found.`);
    else if (!indexedSource.active) warnings.push(`${name} reads the indexed source ${indexedSource.name} (${table}), which is inactive, so it finds nothing.`);
    if (!isOn(source.active)) warnings.push(`${name} is an inactive search source.`);
    return { sys_id: raw(source.sys_id), name, active: isOn(source.active), condition: raw(source.condition).trim(), table, indexed_source: indexedSource,
      excluded_from_search: isOn(link.exclude_in_regular_search), excluded_from_genius_results: isOn(link.exclude_in_now_assist_genius_results) };
  });
  for (const source of sources.filter(source => source.missing)) warnings.push(`A linked search source ${source.sys_id} was not found or cannot be read.`);

  const dictionaryLinks = await linked('ais_search_profile_ais_dictionary_m2m', 'dictionary', 'marked_for_deletion');
  const dictionaryRows = await children(sdk, 'ais_dictionary', 'sys_id', dictionaryLinks.map(link => raw(link.dictionary)).filter(isSysId), 'sys_id,name,label,type,state,active,locale', warnings);
  const dictionaries = [];
  for (const link of dictionaryLinks) {
    const dictionary = dictionaryRows.find(row => raw(row.sys_id) === raw(link.dictionary));
    if (!dictionary) {
      warnings.push(`A linked dictionary ${raw(link.dictionary)} was not found or cannot be read.`);
      dictionaries.push({ sys_id: raw(link.dictionary), missing: true });
      continue;
    }
    const terms = await sdk.aggregateCount('ais_dictionary_term', `dictionary=${raw(dictionary.sys_id)}`, { strict: true });
    dictionaries.push({ sys_id: raw(dictionary.sys_id), name: raw(dictionary.name), label: raw(dictionary.label), type: raw(dictionary.type), state: raw(dictionary.state), active: isOn(dictionary.active), locale: raw(dictionary.locale), terms,
      ...(isOn(link.marked_for_deletion) ? { marked_for_deletion: true } : {}) });
  }
  const unpublishedDictionaries = dictionaries.filter(dictionary => !dictionary.missing && dictionary.state !== 'PUBLISHED');
  if (unpublishedDictionaries.length) warnings.push(`Linked dictionaries not published: ${unpublishedDictionaries.map(dictionary => `${dictionary.name} (${dictionary.state || 'no state'})`).join(', ')}.`);

  const ruleRows = await linked('ais_rule', 'label', 'sys_id,state,trigger,condition_table,start_date,end_date,genius_only,marked_for_deletion', '^ORDERBYlabel');
  const actionRows = await children(sdk, 'ais_rule_action', 'rule', ruleRows.map(rule => raw(rule.sys_id)), 'sys_id,label,type,order,state,boost_type,boost_value,boost_field_name,boost_number,block_doc,promote_doc', warnings, '^ORDERBYorder');
  const rules = ruleRows.map(rule => ({ sys_id: raw(rule.sys_id), label: raw(rule.label), state: raw(rule.state), trigger: raw(rule.trigger), table: raw(rule.condition_table), start_date: raw(rule.start_date), end_date: raw(rule.end_date),
    genius_only: isOn(rule.genius_only), marked_for_deletion: isOn(rule.marked_for_deletion),
    actions: actionRows.filter(action => raw(action.rule) === raw(rule.sys_id)).map(action => ({ sys_id: raw(action.sys_id), label: raw(action.label), type: raw(action.type), order: int(action.order), state: raw(action.state),
      boost_type: raw(action.boost_type), boost_field_name: raw(action.boost_field_name), boost_value: raw(action.boost_value), boost_number: int(action.boost_number), block_doc: raw(action.block_doc), promote_doc: raw(action.promote_doc) })) }));

  const geniusLinks = await linked('ais_search_profile_ais_genius_result_configuration_m2m', 'genius_result_configuration', 'order', '^ORDERBYorder');
  const geniusRows = await children(sdk, 'ais_genius_result_configuration', 'sys_id', geniusLinks.map(link => raw(link.genius_result_configuration)).filter(isSysId), 'sys_id,name,active,category', warnings);
  const genius_results = geniusLinks.map(link => geniusRows.find(config => raw(config.sys_id) === raw(link.genius_result_configuration)))
    .map((config, n) => config ? { sys_id: raw(config.sys_id), name: raw(config.name), active: isOn(config.active), category: raw(config.category), order: int(geniusLinks[n].order) } : { sys_id: raw(geniusLinks[n].genius_result_configuration), missing: true, order: int(geniusLinks[n].order) })
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

  const applications = (await children(sdk, 'sys_search_context_config', 'search_profile', [id], 'sys_id,name,search_engine', warnings, '^ORDERBYname'))
    .map(app => ({ sys_id: raw(app.sys_id), name: raw(app.name), engine: raw(app.search_engine) }));
  if (!applications.length) warnings.push('No search application uses this profile.');
  const unpublished_changes = profile.state !== 'PUBLISHED';
  if (profile.state === 'DRAFT') warnings.unshift(`This profile has unpublished changes. ServiceNow's docs: ${PUBLISH_DOC} Searches use what was last published until someone selects Publish on the profile.`);
  else if (profile.state === 'NEW') warnings.unshift(`This profile has never been published, so no search uses its settings. ServiceNow's docs: ${PUBLISH_DOC}`);
  if (!profile.active) warnings.push('This profile is inactive.');
  return { profile, unpublished_changes, sources, dictionaries, rules, genius_results, applications, warnings };
}

export function formatProfile(data) {
  const p = data.profile;
  const lines = [`${p.label || p.name} (${p.name}) [${p.sys_id}]`, `  State ${p.state || '(empty)'}${p.active ? '' : ', inactive'}; updated ${p.updated} UTC`, ...data.warnings.map(text => `! ${text}`), '', `Search sources (${data.sources.length})`];
  for (const s of data.sources) lines.push(s.missing ? `  ${s.sys_id}: not found` : `  ${s.name}: ${s.table}${s.indexed_source ? ` (${s.indexed_source.name}${s.indexed_source.active ? '' : ', inactive'})` : ''}${s.active ? '' : ', inactive'}${s.condition ? `, where ${s.condition}` : ''}${s.excluded_from_search ? ', excluded from search' : ''}${s.excluded_from_genius_results ? ', excluded from Genius Results' : ''}`);
  lines.push(`Dictionaries (${data.dictionaries.length})`);
  for (const d of data.dictionaries) lines.push(d.missing ? `  ${d.sys_id}: not found` : `  ${d.label || d.name}: ${d.type}, ${d.state}, ${d.terms} terms${d.locale ? `, ${d.locale}` : ''}${d.marked_for_deletion ? ', link marked for deletion' : ''}`);
  lines.push(`Result improvement rules (${data.rules.length})`);
  for (const r of data.rules) {
    lines.push(`  ${r.label}: ${r.state}${r.trigger ? `, when the search matches "${r.trigger}"` : ''}${r.table ? ` on ${r.table}` : ''}${r.start_date || r.end_date ? `, ${r.start_date || '...'} to ${r.end_date || '...'}` : ''}`);
    for (const a of r.actions) lines.push(`    ${a.order ?? '-'} ${a.type} ${a.label}${a.boost_field_name ? `: ${a.boost_field_name}=${a.boost_value} (${a.boost_number ?? '?'})` : ''}`);
  }
  lines.push(`Genius Results (${data.genius_results.length})`);
  for (const g of data.genius_results) lines.push(g.missing ? `  ${g.order ?? '-'} ${g.sys_id}: not found` : `  ${g.order ?? '-'} ${g.name} (${g.category})${g.active ? '' : ', inactive'}`);
  lines.push(`Used by (${data.applications.length})`);
  for (const a of data.applications) lines.push(`  ${a.name} [${a.sys_id}]: ${ENGINES[a.engine] || 'no engine'}`);
  return lines.join('\n');
}
