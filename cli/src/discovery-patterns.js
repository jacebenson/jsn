// jsn discovery patterns, prepost, customops and customparsers. A pattern's body (ndl) is often 20 to 40 KB, so no read
// here asks for it.
import { bool, int, listIds, listed, raw, ref, relatedRows, resolve, sentIds, sentText, shown } from './discovery-core.js';

const PATTERN = 'ci_type,cpattern_type,active,sys_scope';
const pattern = row => ({ sys_id: raw(row.sys_id), name: shown(row.name), type: shown(row.cpattern_type) || null, ci_type: raw(row.ci_type) || null, active: bool(row.active), scope: shown(row.sys_scope) || null });
const PREPOST = 'when_to_exec,execution_type,order,active,pattern';
const prepost = row => ({ sys_id: raw(row.sys_id), name: shown(row.name), when: shown(row.when_to_exec) || null, execution: shown(row.execution_type) || null, order: int(row.order), active: bool(row.active), pattern_count: sentIds(row.pattern)?.length ?? null });
const operation = row => ({ sys_id: raw(row.sys_id), name: shown(row.name), pagination: bool(row.is_pagination_capable) });
const parser = row => ({ sys_id: raw(row.sys_id), name: shown(row.name), description: shown(row.description) || null });

const lister = (noun, fields, map) => async (sdk, options) => {
  const { rows, pagination } = await listed(sdk, noun, fields, options);
  return { records: rows.map(map), pagination };
};
export const listPatterns = lister('patterns', PATTERN, pattern);
export const listPrepost = lister('prepost', PREPOST, prepost);
export const listCustomOps = lister('customops', 'is_pagination_capable', operation);
export const listCustomParsers = lister('customparsers', 'description', parser);

export async function showPattern(sdk, input, { limit }) {
  const related = relatedRows(sdk, limit);
  const record = pattern(await resolve(sdk, 'patterns', input, PATTERN));
  const id = record.sys_id, mine = row => raw(row.pattern) === id;
  const [scripts, types, triggers] = await Promise.all([
    // A script holds its patterns in one list field, so it is found by containing this one, never by equalling it.
    related.rows('prepost', 'sa_pattern_prepost_script', `patternLIKE${id}^ORDERBYorder`, `name,${PREPOST}`, row => listIds(row.pattern).includes(id)),
    related.rows('ci_types', 'sa_ci_to_pattern', `pattern=${id}^ORDERBYci_type`, 'pattern,ci_type,is_main_ci', mine),
    related.rows('triggered_by', 'discovery_classifier_probe', `pattern=${id}^ORDERBYphase`, 'classy,child,pattern,phase,active', mine),
  ]);
  return { ...record,
    prepost: scripts?.map(prepost) ?? null,
    ci_types: types?.map(row => ({ sys_id: raw(row.sys_id), ci_type: raw(row.ci_type) || null, main: bool(row.is_main_ci) })) ?? null,
    triggered_by: triggers?.map(row => ({ sys_id: raw(row.sys_id), classifier: ref(row.classy), probe: ref(row.child), phase: raw(row.phase) || null, active: bool(row.active) })) ?? null,
    ...related.notes() };
}

export async function showPrepost(sdk, input, { limit }) {
  const related = relatedRows(sdk, limit);
  const row = await resolve(sdk, 'prepost', input, `${PREPOST},script`);
  const patterns = await related.byId('patterns', 'sa_pattern', sentIds(row.pattern), 'name,ci_type,active');
  return { ...prepost(row), patterns: patterns?.map(p => ({ sys_id: raw(p.sys_id), name: shown(p.name), ci_type: raw(p.ci_type) || null, active: bool(p.active) })) ?? null, script: sentText(row.script), ...related.notes() };
}

export async function showCustomOp(sdk, input, { limit }) {
  const related = relatedRows(sdk, limit);
  const record = operation(await resolve(sdk, 'customops', input, 'is_pagination_capable'));
  const rows = await related.rows('parameters', 'sa_custom_operation_param', `operation=${record.sys_id}^ORDERBYorder`, 'operation,name,order,mandatory,default_value', row => raw(row.operation) === record.sys_id);
  return { ...record, parameters: rows?.map(row => ({ sys_id: raw(row.sys_id), name: shown(row.name), order: int(row.order), mandatory: bool(row.mandatory), default_value: raw(row.default_value) || null })) ?? null, ...related.notes() };
}

export async function showCustomParser(sdk, input) {
  const row = await resolve(sdk, 'customparsers', input, 'description,script');
  return { ...parser(row), script: sentText(row.script) };
}
