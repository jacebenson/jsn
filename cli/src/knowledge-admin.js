import { AppError, CodeAmbiguous, errNotFound, errUsage, errUsageHint } from './errors.js';

// `knowledge bases` and `knowledge audit`: Table API reads for knowledge administrators. They see what this
// profile's table ACLs let it see, unlike `knowledge search` and `show`, which go through sn_km_api's access checks.
const BASE_LIMIT = 100, LINK_LIMIT = 1000;
export const AUDIT_LIMIT = 1000;
const PROPERTY = 'glide.knowman.block_access_with_no_user_criteria';
const LISTS = [['can_read', 'kb_uc_can_read_mtom', 'Can read'], ['cannot_read', 'kb_uc_cannot_read_mtom', 'Cannot read'],
  ['can_contribute', 'kb_uc_can_contribute_mtom', 'Can contribute'], ['cannot_contribute', 'kb_uc_cannot_contribute_mtom', 'Cannot contribute']];
// KnowledgeUIActionSNC starts the workflow when its field's dictionary entry is active and the base fills it, else the flow.
const PROCESS = { publish: ['workflow', 'kb_publish_flow'], retire: ['retire_workflow', 'kb_retire_flow'] };
const SYS_ID = /^[0-9a-f]{32}$/;
const raw = value => String((value && typeof value === 'object' ? value.value : value) ?? '');
const shown = value => String((value && typeof value === 'object' ? value.display_value ?? value.value : value) ?? '');
const malformed = detail => Object.assign(new Error(`Malformed knowledge response: ${detail}`), { code: 'malformed_response' });
const params = (query, fields, limit) => new URLSearchParams({ sysparm_query: query, sysparm_fields: fields.join(','), sysparm_limit: String(limit), sysparm_display_value: 'all' });

function baseQuery(kb) {
  if (kb === undefined) return '';
  if (typeof kb !== 'string' || !kb.trim()) throw errUsage('Name a knowledge base by sys_id or exact title.');
  if (/[\^\n]/.test(kb)) throw errUsageHint('A knowledge base title cannot contain ^ or a line break here.', 'Use its sys_id: jsn knowledge bases');
  return SYS_ID.test(kb) ? `sys_id=${kb}` : `title=${kb.trim()}`;
}

async function readBaseRows(sdk, kb, fields, limit) {
  const exact = baseQuery(kb);
  const rows = await sdk.listStrict('kb_knowledge_base', params(`${exact ? `${exact}^` : ''}ORDERBYtitle`, fields, limit + 1));
  if (rows.some(row => !row || typeof row !== 'object' || !SYS_ID.test(raw(row.sys_id)))) throw malformed('a knowledge base row has no sys_id');
  if (exact && !rows.length) throw errNotFound('Knowledge base', kb);
  if (exact && rows.length > 1) throw new AppError(CodeAmbiguous, `More than one knowledge base is titled ${kb}`, 'Use its sys_id: jsn knowledge bases');
  if (exact && (SYS_ID.test(kb) ? raw(rows[0].sys_id) !== kb : shown(rows[0].title).toLowerCase() !== kb.trim().toLowerCase())) throw malformed(`asked for knowledge base ${kb}, got ${shown(rows[0].title)}`);
  return rows;
}

const blank = { publish: null, retire: null };
function processOf(row, active) {
  if (raw(row.kb_version) === '2' || !active) return blank;
  return Object.fromEntries(Object.entries(PROCESS).map(([step, [workflow, flow]]) => {
    const field = active[workflow] && raw(row[workflow]) ? workflow : active[flow] && raw(row[flow]) ? flow : null;
    return [step, field && { type: field === workflow ? 'workflow' : 'flow', sys_id: raw(row[field]), name: shown(row[field]) }];
  }));
}

function warningsFor(kb, block, source) {
  if (kb.kb_version === '2') return ['Knowledge version 2 base: the publish and retire workflow and flow fields apply to version 3 only.'];
  const warnings = [];
  const unset = `whether anyone else can depends on ${PROPERTY}, which this profile cannot read`;
  const by = source === 'fallback' ? `${PROPERTY} is not set, so its fallback, false, applies:` : `${PROPERTY} is false, so`;
  if (!kb.can_read.length) warnings.push(`No Can Read criteria: ${block === null ? unset : block
    ? `${PROPERTY} is true, so only knowledge admins, its owner and managers, and users who can contribute can read it.`
    : `${by} everyone, including users who are not logged in, can read it.`}`);
  if (!kb.can_contribute.length) warnings.push(`No Can Contribute criteria: ${block === null ? unset : block
    ? `${PROPERTY} is true, so only knowledge admins, its owner and managers can contribute.`
    : `${by} every user with at least one role can contribute.`}`);
  return warnings;
}

export async function readKnowledgeBases(sdk, { kb } = {}) {
  baseQuery(kb);
  // Table ACLs answer a denied read with no rows, so a property every instance has tells "not set" from "not readable".
  const properties = await sdk.listStrict('sys_properties', new URLSearchParams({ sysparm_query: `nameIN${PROPERTY},glide.servlet.uri`, sysparm_fields: 'name,value', sysparm_limit: '3' }));
  const property = properties.find(row => raw(row?.name) === PROPERTY);
  const source = property ? 'set' : properties.some(row => raw(row?.name) === 'glide.servlet.uri') ? 'fallback' : 'unreadable';
  // ServiceNow documents false as the fallback when the property is missing.
  const block = source === 'unreadable' ? null : source === 'fallback' ? false : raw(property.value) === 'true';
  // Every install has the workflow field, so a reply without it means the dictionary could not be read.
  const dictionary = await sdk.listStrict('sys_dictionary', new URLSearchParams({ sysparm_query: `name=kb_knowledge_base^elementIN${Object.values(PROCESS).flat().join(',')}`, sysparm_fields: 'element,active', sysparm_limit: '10' }));
  const active = dictionary.some(row => raw(row?.element) === 'workflow') ? Object.fromEntries(dictionary.map(row => [raw(row.element), raw(row.active) === 'true'])) : null;
  const rows = await readBaseRows(sdk, kb, ['sys_id', 'title', 'owner', 'kb_managers', 'active', 'kb_version', ...Object.values(PROCESS).flat(), 'article_validity'], BASE_LIMIT);
  const bases = rows.slice(0, BASE_LIMIT), ids = bases.map(row => raw(row.sys_id));
  const criteria = {};
  for (const [key, table] of LISTS) {
    const links = ids.length ? await sdk.listStrict(table, params(`kb_knowledge_baseIN${ids.join(',')}^user_criteriaISNOTEMPTY^ORDERBYuser_criteria`, ['sys_id', 'kb_knowledge_base', 'user_criteria', 'user_criteria.active'], LINK_LIMIT + 1)) : [];
    if (links.length > LINK_LIMIT) throw errUsageHint(`${table} has more than ${LINK_LIMIT} rows for these knowledge bases, so their criteria cannot all be read.`, 'Name one knowledge base: jsn knowledge bases <sys_id or title>');
    if (links.some(row => !ids.includes(raw(row?.kb_knowledge_base)) || !SYS_ID.test(raw(row.user_criteria)))) throw malformed(`${table} returned a row that does not belong to these knowledge bases`);
    criteria[key] = links;
  }
  const knowledge_bases = bases.map(row => {
    const sys_id = raw(row.sys_id), validity = raw(row.article_validity), managers = raw(row.kb_managers);
    const kb = {
      sys_id, title: shown(row.title), active: raw(row.active) === 'true', kb_version: raw(row.kb_version),
      owner: raw(row.owner) ? { sys_id: raw(row.owner), name: shown(row.owner) } : null,
      managers: managers ? managers.split(',') : [], managers_display: managers ? shown(row.kb_managers) : '',
      ...processOf(row, active), ...(active ? {} : { process_unknown: true }), article_validity_days: /^\d+$/.test(validity) ? Number(validity) : null,
      ...Object.fromEntries(LISTS.map(([key]) => [key, criteria[key].filter(link => raw(link.kb_knowledge_base) === sys_id)
        .map(link => ({ sys_id: raw(link.user_criteria), name: shown(link.user_criteria), active: raw(link['user_criteria.active']) === 'false' ? false : raw(link['user_criteria.active']) === 'true' ? true : null }))])),
    };
    return { ...kb, warnings: warningsFor(kb, block, source) };
  });
  return { block_access_with_no_user_criteria: block, block_access_source: source, knowledge_bases, has_more: rows.length > BASE_LIMIT };
}

const names = list => list.length ? list.map(c => `${c.name}${c.active === false ? ' (inactive)' : ''}`).join(', ') : 'none';
const step = p => p ? `${p.type} ${p.name || p.sys_id}` : 'none';

export function formatKnowledgeBases(data) {
  const block = data.block_access_with_no_user_criteria;
  const source = { set: '', fallback: ' (not set; the fallback applies)', unreadable: 'unknown (this profile cannot read sys_properties)' }[data.block_access_source];
  return [`${PROPERTY}: ${block === null ? '' : block}${source}`, '',
    ...data.knowledge_bases.flatMap(kb => [
      `${kb.title} [${kb.sys_id}]${kb.active ? '' : ' (inactive)'}${kb.kb_version === '3' ? '' : ` version ${kb.kb_version}`}`,
      `  Owner: ${kb.owner?.name || 'none'}; managers: ${kb.managers_display || 'none'}`,
      ...(kb.kb_version === '2' ? [] : [kb.process_unknown ? '  Publish and retire: unknown (this profile cannot read sys_dictionary)' : `  Publish: ${step(kb.publish)}; retire: ${step(kb.retire)}`]),
      `  Article validity: ${kb.article_validity_days === null ? 'blank (new articles are valid to 2100-01-01)' : `${kb.article_validity_days} days`}`,
      ...LISTS.map(([key, , label]) => `  ${label}: ${names(kb[key])}`),
      ...kb.warnings.map(warning => `  ! ${warning}`), '']),
    ...(data.has_more ? [`Only the first ${BASE_LIMIT} knowledge bases are shown; name one to see it.`] : []),
    'These are Table API reads, so they show what this profile can read.'].join('\n').trimEnd();
}

export function knowledgeBasesSummary(data) {
  const warned = data.knowledge_bases.filter(kb => kb.warnings.length && kb.kb_version !== '2').length;
  return `${data.knowledge_bases.length} knowledge base(s)${data.has_more ? ' (more exist)' : ''}${warned ? `, ${warned} with no Can Read or Can Contribute criteria` : ''}`;
}

const CHECKS = [
  { check: 'expired', label: 'Published, past Valid to', states: ['published'], query: () => 'workflow_state=published^valid_to<javascript:gs.beginningOfToday()', order: 'valid_to' },
  { check: 'no_valid_to', label: 'Published, Valid to blank', states: ['published'], query: () => 'workflow_state=published^valid_toISEMPTY', order: 'number' },
  { check: 'stale', label: days => `Draft or review, not updated in ${days} days`, states: ['draft', 'review'], query: days => `workflow_stateINdraft,review^sys_updated_on<javascript:gs.daysAgoStart(${days})`, order: 'sys_updated_on' },
  { check: 'orphaned_translations', label: 'Published translations of retired articles', states: ['published'], query: () => 'workflow_state=published^parent.workflow_state=retired', order: 'number', translations: true },
];
const ARTICLE_FIELDS = ['sys_id', 'number', 'short_description', 'kb_knowledge_base', 'workflow_state', 'valid_to', 'sys_updated_on'];
const NO_PARENT = 'not checked: kb_knowledge has no parent field, so translations are not tracked (the Knowledge Management Internationalization plugin v2 adds it)';
const NO_DICTIONARY = 'not checked: this profile cannot read sys_dictionary, so whether kb_knowledge tracks translations is unknown';

export async function auditKnowledge(sdk, { kb, olderThan = 90, limit = 10 } = {}) {
  if (!Number.isInteger(olderThan) || olderThan < 1 || olderThan > 3650) throw errUsage('--older-than must be a whole number of days from 1 to 3650.');
  if (!Number.isInteger(limit) || limit < 1 || limit > AUDIT_LIMIT) throw errUsage(`--limit must be from 1 to ${AUDIT_LIMIT}.`);
  baseQuery(kb);
  const base = kb === undefined ? null : (rows => ({ sys_id: raw(rows[0].sys_id), title: shown(rows[0].title) }))(await readBaseRows(sdk, kb, ['sys_id', 'title'], 1));
  // A query on a field the table lacks is dropped by the platform and matches every row, so check the field first.
  // number is on every kb_knowledge, so its absence means the dictionary could not be read.
  const fields = await sdk.listStrict('sys_dictionary', new URLSearchParams({ sysparm_query: 'name=kb_knowledge^elementINparent,number', sysparm_fields: 'element,reference', sysparm_limit: '3' }));
  const skipped = !fields.some(row => raw(row?.element) === 'number') ? NO_DICTIONARY : fields.some(row => raw(row.element) === 'parent' && raw(row.reference) === 'kb_knowledge') ? null : NO_PARENT;
  const scope = `${base ? `kb_knowledge_base=${base.sys_id}^` : ''}sys_class_name!=kb_knowledge_block^`;
  const checks = [];
  for (const def of CHECKS) {
    const label = typeof def.label === 'function' ? def.label(olderThan) : def.label;
    if (def.translations && skipped) { checks.push({ check: def.check, label, count: null, rows: [], has_more: false, not_checked: skipped }); continue; }
    const query = `${scope}${def.query(olderThan)}`;
    const count = await sdk.aggregateCount('kb_knowledge', query, { strict: true });
    const found = count ? await sdk.listStrict('kb_knowledge', params(`${query}^ORDERBY${def.order}`, def.translations ? [...ARTICLE_FIELDS, 'parent'] : ARTICLE_FIELDS, limit)) : [];
    const stray = found.find(row => !row || typeof row !== 'object' || !SYS_ID.test(raw(row.sys_id)) || !def.states.includes(raw(row.workflow_state)) || (base && raw(row.kb_knowledge_base) !== base.sys_id));
    if (stray) throw malformed(`kb_knowledge returned ${shown(stray?.number) || 'a row'}, which does not match the ${label} check`);
    checks.push({ check: def.check, label, count, has_more: count > found.length, rows: found.map(row => ({
      sys_id: raw(row.sys_id), number: shown(row.number), short_description: shown(row.short_description), knowledge_base: shown(row.kb_knowledge_base),
      workflow_state: raw(row.workflow_state), valid_to: raw(row.valid_to), updated: raw(row.sys_updated_on), ...(def.translations ? { parent: shown(row.parent) } : {}) })) });
  }
  return { knowledge_base: base, older_than_days: olderThan, limit, checks };
}

function rowLine(check, row) {
  const when = check === 'stale' ? `${row.workflow_state}, updated ${row.updated}` : check === 'expired' ? `valid to ${row.valid_to}` : check === 'orphaned_translations' ? `parent ${row.parent}` : 'no Valid to';
  return `  ${row.number}  ${row.knowledge_base}  ${when}  ${row.short_description.replace(/\s+/g, ' ').trim()}`;
}

export function formatKnowledgeAudit(data) {
  const more = data.checks.filter(c => c.has_more);
  return [`Knowledge audit, ${data.knowledge_base ? data.knowledge_base.title : 'all knowledge bases'}`,
    ...data.checks.map(c => `  ${c.label}: ${c.count === null ? c.not_checked : c.count}`),
    ...data.checks.filter(c => c.rows.length).flatMap(c => ['', `${c.label} (showing ${c.rows.length} of ${c.count}):`, ...c.rows.map(row => rowLine(c.check, row))]),
    '', 'Published articles past Valid to, or with it blank, do not appear in search, and nothing retires them. Retiring an article does not retire its translations.',
    ...(!more.length ? [] : more.every(c => c.count <= AUDIT_LIMIT) ? [`For every row: add --limit ${AUDIT_LIMIT} --out <file>.`]
      : [`Samples stop at ${AUDIT_LIMIT} rows; for the rest, narrow it with --kb.`])].join('\n');
}

export function knowledgeAuditSummary(data) {
  return `Knowledge audit: ${data.checks.map(c => `${c.count === null ? 'not checked' : c.count} ${c.check.replaceAll('_', ' ')}`).join(', ')}`;
}
