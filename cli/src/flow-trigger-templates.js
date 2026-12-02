const HUB_TRIGGER_ENDPOINT = '/api/now/hub/trigger';
const RECORD_CLASS_NAME = 'sys_hub_trigger_template';
const DEFAULT_RECORD_CATEGORY = '8886dd64c3d322002841b63b12d3aed4';
const DEFAULT_DESIGNER_SOURCE = 'a1fb8738ff0032108282ffffffffff37';

const BUILTIN_TRIGGER_DEFINITIONS = {
  record_create: '798916a0c31322002841b63b12d3ae7c',
  record_update: 'bb695e60c31322002841b63b12d3aea5',
  record_create_or_update: 'a45d9180c32222002841b63b12d3aea7',
};

function isSysId(value) {
  return /^[0-9a-f]{32}$/i.test(String(value || '').trim());
}

export function buildTriggerValues({ table, tableLabel, condition = '', runWhen = 'both', runWhenUser = 'any', runOnExtended = 'false', runFlowIn = 'background' } = {}) {
  const values = [];
  if (table) {
    values.push({
      name: 'table',
      label: 'Table',
      type: 'table_name',
      displayValue: tableLabel || table,
      value: table,
    });
  }
  values.push({
    name: 'condition',
    label: 'Condition',
    type: 'conditions',
    displayValue: condition,
    value: condition,
  });
  values.push({
    name: 'run_when_setting',
    label: 'run_when_setting',
    type: 'choice',
    displayValue: runWhen === 'both' ? 'Run for Both Interactive and Non-Interactive Sessions' : runWhen,
    value: runWhen,
  });
  values.push({
    name: 'run_when_user_setting',
    label: 'run_when_user_setting',
    type: 'choice',
    displayValue: runWhenUser === 'any' ? 'Run for any user' : runWhenUser,
    value: runWhenUser,
  });
  values.push({
    name: 'run_when_user_list',
    label: 'run_when_user_list',
    type: 'glide_list',
    value: '',
    displayValue: '',
  });
  values.push({
    name: 'run_on_extended',
    label: 'run_on_extended',
    type: 'choice',
    displayValue: runOnExtended === 'true' ? 'Run on current and extended tables' : 'Run only on current table',
    value: String(runOnExtended),
  });
  values.push({
    name: 'run_flow_in',
    label: 'run_flow_in',
    type: 'choice',
    displayValue: runFlowIn === 'foreground' ? 'Run flow in foreground' : 'Run flow in background (default)',
    value: runFlowIn,
  });
  return values;
}

export function validateFlowTriggerManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('Flow trigger manifest must be a JSON object');
  }
  if (!String(manifest.name || '').trim()) {
    throw new Error('Flow trigger manifest requires name');
  }
  const type = String(manifest.type || 'record_create').trim();
  if (!BUILTIN_TRIGGER_DEFINITIONS[type] && !manifest.triggerDefinition) {
    throw new Error(`Unsupported trigger type "${type}"; supported: ${Object.keys(BUILTIN_TRIGGER_DEFINITIONS).join(', ')} (or supply triggerDefinition)`);
  }
  return {
    ...manifest,
    name: String(manifest.name).trim(),
    type,
    scope: String(manifest.scope || 'global').trim(),
    triggerDefinition: manifest.triggerDefinition || BUILTIN_TRIGGER_DEFINITIONS[type],
  };
}

export async function listFlowTriggers(sdk, { query = '', limit = 50 } = {}) {
  const params = new URLSearchParams({
    sysparm_limit: String(limit),
    sysparm_fields: 'sys_id,name,type,state,active,sys_scope,sys_updated_on',
    sysparm_display_value: 'all',
  });
  if (query) params.set('sysparm_query', query);
  const res = await sdk.list(RECORD_CLASS_NAME, params);
  return Array.isArray(res?.result) ? res.result : (Array.isArray(res) ? res : []);
}

export async function resolveFlowTriggerId(sdk, identifier) {
  const id = String(identifier || '').trim();
  if (!id) throw new Error('Flow trigger identifier (name or sys_id) is required');
  if (isSysId(id)) return id;
  const params = new URLSearchParams({
    sysparm_query: `name=${id}`,
    sysparm_limit: '2',
    sysparm_fields: 'sys_id,name',
  });
  const res = await sdk.list(RECORD_CLASS_NAME, params);
  const rows = Array.isArray(res?.result) ? res.result : (Array.isArray(res) ? res : []);
  if (rows.length === 0) throw new Error(`Flow trigger "${id}" not found`);
  if (rows.length > 1) throw new Error(`Multiple flow triggers matched "${id}"; specify sys_id`);
  return rows[0].sys_id;
}

export async function readFlowTrigger(sdk, instance, identifier) {
  const id = await resolveFlowTriggerId(sdk, identifier);
  const res = await sdk.request(`${instance}${HUB_TRIGGER_ENDPOINT}/${id}?draft=false&recordClassName=${RECORD_CLASS_NAME}`, {
    method: 'GET',
  });
  return res?.result?.data || res?.data || res;
}

export async function createFlowTrigger(sdk, instance, inputManifest) {
  const manifest = validateFlowTriggerManifest(inputManifest);
  const createPayload = {
    name: manifest.name,
    type: manifest.type,
    triggerDefinition: manifest.triggerDefinition,
    externalEventSourceId: manifest.externalEventSourceId || '',
    description: manifest.description || '',
    scope: manifest.scope,
    accessibleFrom: manifest.accessibleFrom || 'public',
    triggerCategory: manifest.triggerCategory || '',
    annotation: manifest.annotation || '',
    category: manifest.category || DEFAULT_RECORD_CATEGORY,
    protection: manifest.protection || '',
    designerSource: manifest.designerSource || DEFAULT_DESIGNER_SOURCE,
  };
  const createdRes = await sdk.request(`${instance}${HUB_TRIGGER_ENDPOINT}?recordClassName=${RECORD_CLASS_NAME}`, {
    method: 'POST',
    body: JSON.stringify(createPayload),
  });
  const created = createdRes?.result?.data || createdRes?.data || createdRes;
  if (!created?.id) throw new Error('Flow trigger creation response did not include an id');
  if (manifest.publish) {
    return publishFlowTrigger(sdk, instance, created.id, {
      table: manifest.table,
      tableLabel: manifest.tableLabel,
      condition: manifest.condition,
      triggerValues: manifest.triggerValues,
      templateProperties: manifest.templateProperties,
      category: createPayload.category,
    });
  }
  return created;
}

export async function publishFlowTrigger(sdk, instance, identifier, overrides = {}) {
  const current = await readFlowTrigger(sdk, instance, identifier);
  const triggerValues = overrides.triggerValues
    || (overrides.table || overrides.condition !== undefined
      ? buildTriggerValues({ table: overrides.table, tableLabel: overrides.tableLabel, condition: overrides.condition || '' })
      : (current.triggerValues || []));
  const publishPayload = {
    triggerValues,
    templateProperties: overrides.templateProperties || {
      showAdvancedProperties: true,
      showDefinitionConditions: true,
      canAddAdditionalConditions: false,
    },
    publishedTriggerId: current.publishedTriggerId || '',
    triggerCategory: current.triggerCategory || '',
    state: current.state || 'draft',
    id: current.id,
    name: current.name,
    description: current.description || '',
    scope: current.scope || 'global',
    active: Boolean(current.active),
    type: current.type,
    triggerDefinition: current.triggerDefinition,
    sourceTrigger: current.sourceTrigger || '',
    recordClassName: RECORD_CLASS_NAME,
    annotation: current.annotation || '',
    accessibleFrom: current.accessibleFrom || 'public',
    protection: current.protection || '',
    domainName: current.domainName || 'global',
    designerSource: current.designerSource || DEFAULT_DESIGNER_SOURCE,
    category: overrides.category || DEFAULT_RECORD_CATEGORY,
  };
  const pubRes = await sdk.request(`${instance}${HUB_TRIGGER_ENDPOINT}/publish/${current.id}?recordClassName=${RECORD_CLASS_NAME}`, {
    method: 'POST',
    body: JSON.stringify(publishPayload),
  });
  return pubRes?.result?.data || pubRes?.data || pubRes;
}
