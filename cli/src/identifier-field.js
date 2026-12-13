// The field a positional record identifier is matched on when no --identifier-field is given, so
// `records get incident INC0010001` and `records history incident INC0010001` find the same record.

import { assertSafeExactMatch } from './helpers.js';
import { isSysId } from './resolve-record.js';
import { loadFieldCatalog } from './why-checks.js';

const KNOWN_IDENTIFIER_FIELDS = {
  incident: 'number',
  task: 'number',
  change_request: 'number',
  change_task: 'number',
  problem: 'number',
  sc_request: 'number',
  sc_req_item: 'number',
  sc_task: 'number',
  kb_knowledge: 'number',
  sn_customerservice_case: 'number',
  sn_hr_core_case: 'number',
  dmn_demand: 'number',
  rm_story: 'number',
  rm_epic: 'number',
  sys_user: 'user_name',
  sys_user_group: 'name',
  cmdb_ci: 'name',
  cmdb_ci_server: 'name',
  sys_script_include: 'name',
  sys_script: 'name',
  sys_hub_flow: 'name',
  sys_properties: 'name',
  sys_user_role: 'name',
};

export async function inferPositionalMatchField(sdk, table) {
  if (Object.hasOwn(KNOWN_IDENTIFIER_FIELDS, table)) return KNOWN_IDENTIFIER_FIELDS[table];
  if (typeof sdk?.listStrict === 'function') {
    try {
      const catalog = await loadFieldCatalog(sdk, table);
      if (catalog.fields.has('number')) return 'number';
      if (catalog.fields.has('name')) return 'name';
    } catch {
      // Non-admin callers may not be able to read sys_dictionary; fall back to sys_id.
    }
  }
  return 'sys_id';
}

/**
 * resolveRecord options for a positional identifier: --identifier-field when given, else number or
 * name as the table has them, still falling back to sys_id. A full sys_id needs no inference.
 */
export async function positionalMatch(sdk, { table, identifier, identifierField }) {
  assertSafeExactMatch(identifier);
  if (identifierField !== undefined || typeof identifier !== 'string' || !identifier.trim() || isSysId(identifier)) return { identifierField };
  return { matchField: await inferPositionalMatchField(sdk, table) };
}
