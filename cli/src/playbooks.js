const GRAPHQL_ENDPOINT = '/api/now/graphql';
const PROCESS_TABLE = 'sys_pd_process_definition';
const LANE_TABLE = 'sys_pd_lane';
const ACTIVITY_TABLE = 'sys_pd_activity';
const STANDARD_PLAYBOOK_TYPE_ID = '52c6d3eeff1be2102c2fffffffffff44';

function isSysId(value) {
  return /^[0-9a-f]{32}$/i.test(String(value || '').trim());
}

const CREATE_PROCESS_MUTATION = `mutation snPdDataManager(
  $process: now_pad_ProcessInput
  $activities: [now_pad_ActivityInput]
  $lanes: [now_pad_LaneInput]
  $config: now_pad_IncludeConfig
  $additionalContextInfo: now_pad_AdditionalContextInfo
) {
  now {
    pad {
      createProcess(
        process: $process
        activities: $activities
        lanes: $lanes
        config: $config
        additionalContextInfo: $additionalContextInfo
      ) {
        ... on now_pad_Error {
          errorType
          message
          header
        }
        ... on now_pad_ProcessData {
          process {
            sysId { value }
            label { value }
            name { value }
            status { value }
            active { value }
            description { value }
            sysScope { value displayValue }
          }
          lanes { sysId { value } label { value } }
          activities { sysId { value } label { value } }
        }
      }
    }
  }
}`;

export function validatePlaybookManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('Playbook manifest must be a JSON object');
  }
  const label = String(manifest.label || manifest.name || '').trim();
  if (!label) throw new Error('Playbook manifest requires label (or name)');
  const executionType = String(manifest.executionType || (manifest.table ? 'record_driven' : 'standalone')).trim();
  if (!['record_driven', 'standalone'].includes(executionType)) {
    throw new Error(`Unsupported executionType "${executionType}"; expected "record_driven" or "standalone"`);
  }
  if (executionType === 'record_driven' && !String(manifest.table || '').trim()) {
    throw new Error('Record-driven playbook requires table');
  }
  return {
    ...manifest,
    label,
    description: String(manifest.description || ''),
    scope: String(manifest.scope || 'global').trim(),
    executionType,
    table: String(manifest.table || '').trim(),
    processType: String(manifest.processType || STANDARD_PLAYBOOK_TYPE_ID).trim(),
  };
}

export function buildCreateProcessVariables(manifest) {
  const valid = validatePlaybookManifest(manifest);
  const inputVariables = valid.executionType === 'record_driven' ? [{
    variableValue: '',
    variableMapping: '',
    variableName: 'parent_record',
    displayValue: '',
    value: '',
    reference: valid.table,
    internalType: 'reference',
    label: 'Parent record',
    mandatory: false,
    hint: '',
    defaultValue: '',
    referenceQualifier: '',
    maxLength: 32,
    order: 0,
    glideVarElement: 'playbook_inputs',
  }] : [];

  return {
    triggers: [],
    activities: [],
    lanes: [],
    process: {
      sysId: '',
      label: valid.label,
      description: valid.description,
      viewType: 'DIAGRAM',
      sysScope: valid.scope,
      processType: valid.processType,
      allowAsNested: true,
      designerState: '{"diagram":{"hiddenElements":{"edges":{}}}}',
      schemaVersion: 3,
      inputs: { variables: inputVariables },
      outputs: { variables: [] },
      permission: {},
      evaluateVariantChildrenAfter: null,
      publicAccess: false,
      executionType: valid.executionType,
    },
    config: {
      includePanelOverrides: true,
      includeActivityDefinitions: true,
    },
    additionalContextInfo: {
      generationRequestId: '',
    },
  };
}

export async function listPlaybooks(sdk, { query = '', limit = 50 } = {}) {
  const params = new URLSearchParams({
    sysparm_limit: String(limit),
    sysparm_fields: 'sys_id,label,name,status,active,sys_scope,sys_updated_on,description',
    sysparm_display_value: 'all',
  });
  if (query) params.set('sysparm_query', query);
  const res = await sdk.list(PROCESS_TABLE, params);
  return Array.isArray(res?.result) ? res.result : (Array.isArray(res) ? res : []);
}

export async function resolvePlaybook(sdk, identifier) {
  const id = String(identifier || '').trim();
  if (!id) throw new Error('Playbook identifier (label, name, or sys_id) is required');
  const query = isSysId(id) ? `sys_id=${id}` : `label=${id}^ORname=${id}`;
  const params = new URLSearchParams({
    sysparm_query: query,
    sysparm_limit: '2',
    sysparm_fields: 'sys_id,label,name,status,active,sys_scope,sys_updated_on,description',
    sysparm_display_value: 'all',
  });
  const res = await sdk.list(PROCESS_TABLE, params);
  const rows = Array.isArray(res?.result) ? res.result : (Array.isArray(res) ? res : []);
  if (rows.length === 0) throw new Error(`Playbook "${id}" not found`);
  if (rows.length > 1) throw new Error(`Multiple playbooks matched "${id}"; specify sys_id`);
  return rows[0];
}

export async function showPlaybook(sdk, identifier) {
  const playbook = await resolvePlaybook(sdk, identifier);
  const sysId = playbook.sys_id?.value || playbook.sys_id;
  const laneRes = await sdk.list(LANE_TABLE, new URLSearchParams({
    sysparm_query: `process_definition=${sysId}^ORDERBYorder`,
    sysparm_fields: 'sys_id,label,name,order,active,condition_to_run',
    sysparm_limit: '100',
  })).catch(() => []);
  const actRes = await sdk.list(ACTIVITY_TABLE, new URLSearchParams({
    sysparm_query: `process_definition=${sysId}^ORDERBYorder`,
    sysparm_fields: 'sys_id,label,name,lane,order,active,activity_definition',
    sysparm_limit: '200',
  })).catch(() => []);
  const lanes = Array.isArray(laneRes?.result) ? laneRes.result : (Array.isArray(laneRes) ? laneRes : []);
  const activities = Array.isArray(actRes?.result) ? actRes.result : (Array.isArray(actRes) ? actRes : []);
  return { playbook, lanes, activities };
}

export async function createPlaybook(sdk, instance, manifest) {
  const variables = buildCreateProcessVariables(manifest);
  const res = await sdk.request(`${instance}${GRAPHQL_ENDPOINT}`, {
    method: 'POST',
    body: JSON.stringify({
      operationName: 'snPdDataManager',
      query: CREATE_PROCESS_MUTATION,
      variables,
    }),
  });
  if (res?.errors?.length) {
    throw new Error(`Playbook creation GraphQL error: ${res.errors.map(e => e.message).join('; ')}`);
  }
  const created = res?.data?.now?.pad?.createProcess;
  if (!created?.process?.sysId?.value) {
    throw new Error('Playbook creation response did not include a process sysId');
  }
  return created;
}

export async function searchPlaybookActivities(sdk, instance, term) {
  const q = encodeURIComponent(String(term || '').trim());
  const url = `${instance}/api/now/activitypicker/filterBy/${q}?excludeuninstalled=true&includeAllAutomationAssets=false&processTypeId=${STANDARD_PLAYBOOK_TYPE_ID}&publicAccess=false`;
  const res = await sdk.request(url, { method: 'GET' });
  return res?.result || res;
}
