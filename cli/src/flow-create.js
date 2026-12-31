import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { flowSafeEditRequest, readFlowSafeEditStatus, releaseOwnFlowSafeEdit, withFlowSafeEdit } from './flow-safe-edit.js';
import { assertSafeExactMatch } from './helpers.js';
import { errAPI, errUsageHint } from './errors.js';
import { createVerifiedFlowVersion } from './flow-versioning.js';
import { extractFlowCaptureMeta } from './flow-clone-capture.js';
import { readFlowTrigger } from './flow-trigger-templates.js';
import { loadHierarchy } from './table-behavior.js';
import { assertConditionResolves, listPills, replacePills, stepsNamedBy } from './flow-pills.js';
import {
  CONDITION_INPUT_NAMES,
  SUPPORTED_TRIGGER_TYPES,
  TRIGGER_DEFINITION_TABLE,
  buildTriggerInputs,
  buildTriggerInstance,
  conditionInputFor,
  readTableDescriptor,
  readTriggerInputDefinitions,
  readTriggerOutputDefinitions,
  tableInputFor,
  flowDesignParameter,
  triggerFamily,
} from './flow-triggers.js';
import { AppError, CodeAPI } from './errors.js';

const FLOW_ENDPOINT = '/api/now/processflow/flow';
const GRAPHQL_ENDPOINT = '/api/now/graphql';
const PROTECTED_FLOW_ID = 'c215135293bf03d087b0f14fdd03d652';
const PROTECTED_FLOW_NAME = 'jace-test-flow';
// Design-time revisions this CLI itself creates. Published version rows must be
// unchanged by an edit, but every save necessarily adds one Autosave row.
const AUTOSAVE_VERSION_TYPE = 'Autosave';
const FLOW_RECORD_FIELDS = 'sys_id,name,sys_scope,scope,active,status,type,sys_updated_on,master_snapshot,latest_snapshot,version_record,version';

// Flow Designer Save-As-You-Go GraphQL patches defer sys_update_xml generation
// to a 10-second Run Once sys_trigger job that resolves the user's current
// update set when the job executes. Polling past that window verifies exact
// version capture and prevents a caller from switching update sets mid-flight.
const DEFAULT_CAPTURE_POLLS = 14;
const DEFAULT_CAPTURE_POLL_DELAY_MS = 1500;
const ELSEWHERE_CAPTURE_LIMIT = 50;
const SAFE_EXACT_TOKEN_RE = /^[0-9a-zA-Z_-]{1,64}$/;

// Everything this partial-update contract still cannot do, whatever the
// lifecycle state. Published edits reuse the same component rules.
const DEFERRED_LIFECYCLE = ['publish/activation'];

// Flow variable type aliases. The manifest accepts the provider's display
// names and the short forms callers naturally write; the insert payload always
// carries the provider `type` plus its display label.
const FLOW_VARIABLE_TYPES = {
  string: { type: 'string', label: 'String' },
  boolean: { type: 'boolean', label: 'True/False' },
  'true/false': { type: 'boolean', label: 'True/False' },
  bool: { type: 'boolean', label: 'True/False' },
  integer: { type: 'integer', label: 'Integer' },
  int: { type: 'integer', label: 'Integer' },
  decimal: { type: 'decimal', label: 'Decimal' },
  float: { type: 'float', label: 'Floating Point Number' },
  date: { type: 'glide_date', label: 'Date' },
  glide_date: { type: 'glide_date', label: 'Date' },
  'date/time': { type: 'glide_date_time', label: 'Date/Time' },
  datetime: { type: 'glide_date_time', label: 'Date/Time' },
  glide_date_time: { type: 'glide_date_time', label: 'Date/Time' },
  reference: { type: 'reference', label: 'Reference' },
  choice: { type: 'choice', label: 'Choice' },
  'array.string': { type: 'array.string', label: 'Array.String' },
  'array.reference': { type: 'array.reference', label: 'Array.Reference' },
  'array.integer': { type: 'array.integer', label: 'Array.Integer' },
  'array.boolean': { type: 'array.boolean', label: 'Array.True/False' },
  json: { type: 'json', label: 'JSON' },
  html: { type: 'html', label: 'HTML' },
};

/**
 * Validate the flow-variable list shared by creation and update.
 *
 * The provider editor allocates a variable's identity; a caller may supply
 * `uiUniqueIdentifier` to keep references stable when replaying an export, but
 * anything that is not a variable field is refused rather than silently
 * dropped.
 */
export function validateFlowVariables(manifest) {
  if (manifest.flowVariables !== undefined && manifest.variables !== undefined) {
    throw new Error('Specify flowVariables or variables, not both');
  }
  const raw = manifest.flowVariables ?? manifest.variables;
  if (raw === undefined) return;
  if (!Array.isArray(raw)) throw new Error('Flow variables must be an array');
  const allowed = new Set([
    'name', 'label', 'type', 'type_label', 'order', 'mandatory', 'readonly', 'uiUniqueIdentifier',
  ]);
  const names = new Set();
  for (const [index, variable] of raw.entries()) {
    const where = `Flow variable ${index + 1}`;
    if (!variable || typeof variable !== 'object' || Array.isArray(variable)) throw new Error(`${where} must be an object`);
    for (const key of Object.keys(variable)) if (!allowed.has(key)) throw new Error(`${where} field "${key}" is unsupported`);
    const rawName = variable.name ?? variable.label;
    if (typeof rawName !== 'string' || !rawName.trim()) throw new Error(`${where} requires a non-empty name`);
    const name = rawName.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`${where} name "${name}" must start with a letter or underscore and contain only letters, digits and underscores`);
    if (names.has(name.toLowerCase())) throw new Error(`Duplicate flow variable name "${name}"`);
    names.add(name.toLowerCase());
    if (variable.name !== undefined && typeof variable.name !== 'string') throw new Error(`${where} name must be a string`);
    if (variable.label !== undefined && (typeof variable.label !== 'string' || !variable.label.trim())) throw new Error(`${where} label must be a non-empty string`);
    if (variable.type !== undefined && (typeof variable.type !== 'string' || !variable.type.trim())) throw new Error(`${where} type must be a non-empty string`);
    if (variable.type_label !== undefined && (typeof variable.type_label !== 'string' || !variable.type_label.trim())) throw new Error(`${where} type_label must be a non-empty string`);
    if (variable.order !== undefined && (!Number.isInteger(variable.order) || variable.order < 1)) throw new Error(`${where} order must be a positive integer`);
    for (const flag of ['mandatory', 'readonly']) {
      if (variable[flag] !== undefined && typeof variable[flag] !== 'boolean') throw new Error(`${where} ${flag} must be a boolean`);
    }
    if (variable.uiUniqueIdentifier !== undefined && (typeof variable.uiUniqueIdentifier !== 'string' || !variable.uiUniqueIdentifier.trim())) throw new Error(`${where} uiUniqueIdentifier must be a non-empty string`);
  }
  return raw;
}

/**
 * Turn manifest flow variables into the `flowVariables.insert` payload.
 *
 * Shared by creation and update so the two paths cannot drift: an exported
 * variable is replayed with the same type, label, order and (when supplied)
 * identity, which keeps downstream `{{<uiUniqueIdentifier>}}` references
 * resolvable.
 */
export function buildFlowVariableInserts(requested = [], { existing = [], idFactory = () => randomUUID() } = {}) {
  return requested.map((variable, index) => {
    const label = variable.label || variable.name;
    const name = String(variable.name || variable.label).toLowerCase().replace(/[^a-z0-9_]/g, '');
    const rawType = String(variable.type || 'string').toLowerCase();
    const mapped = FLOW_VARIABLE_TYPES[rawType] || { type: rawType, label: variable.type_label || (rawType.charAt(0).toUpperCase() + rawType.slice(1)) };
    const type = mapped.type;
    const typeLabel = variable.type_label || mapped.label;
    const order = variable.order || (existing.length + index + 1);
    const uiUniqueIdentifier = variable.uiUniqueIdentifier || idFactory();
    return {
      label,
      name,
      type,
      type_label: typeLabel,
      order,
      mandatory: Boolean(variable.mandatory),
      readonly: Boolean(variable.readonly),
      attributes: `sourceUiUniqueId=,sourceType=,sourceId=,uiUniqueId=${uiUniqueIdentifier},`,
      uiDisplayType: type,
      uiDisplayTypeLabel: typeLabel,
    };
  });
}

function supportedLifecycle(published) {
  return published
    ? ['draft', 'autosave', 'published working-definition edit']
    : ['draft', 'autosave'];
}

function isSysId(value) {
  return typeof value === 'string' && /^[0-9a-f]{32}$/i.test(value);
}

function stringValue(value) {
  if (value && typeof value === 'object') return String(value.value ?? value.sys_id ?? value.name ?? value.display_value ?? '');
  return value == null ? '' : String(value);
}

function idValue(value) {
  return stringValue(value);
}

function gqlString(value) {
  return JSON.stringify(String(value));
}

function gqlValue(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') return gqlString(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
  if (Array.isArray(value)) return `[${value.map(gqlValue).join(', ')}]`;
  if (typeof value === 'object') return `{${Object.entries(value).map(([key, item]) => `${key}: ${gqlValue(item)}`).join(', ')}}`;
  return gqlString(value);
}

function gqlInputObject(value) {
  return `{${Object.entries(value).map(([key, item]) => `${key}: ${gqlValue(item)}`).join(', ')}}`;
}

function parseMaybeJson(value, fallback = {}) {
  if (!value) return fallback;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return fallback; }
}

function walk(value, visitor, seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  visitor(value);
  if (Array.isArray(value)) value.forEach(item => walk(item, visitor, seen));
  else Object.values(value).forEach(item => walk(item, visitor, seen));
}

function findArray(value, key) {
  let found;
  walk(value, object => {
    if (!found && !Array.isArray(object) && Array.isArray(object[key])) found = object[key];
  });
  return found || [];
}

function findFlowData(response) {
  return response?.result?.data ?? response?.data?.result?.data ?? response?.data ?? response?.result ?? response;
}

function findId(value, keys = ['sysId', 'sys_id', 'flowId', 'id']) {
  let found = '';
  walk(value, object => {
    if (found || Array.isArray(object)) return;
    for (const key of keys) {
      const candidate = idValue(object[key]);
      if (candidate) {
        found = candidate;
        break;
      }
    }
  });
  return found;
}

function graphQLErrors(response) {
  const errors = response?.errors || response?.data?.errors || response?.result?.errors;
  return Array.isArray(errors) ? errors : [];
}

function assertGraphQLSuccess(response, operation) {
  const errors = graphQLErrors(response);
  if (errors.length) throw new Error(`${operation} failed: ${errors.map(error => String(error.message || error.code || 'GraphQL error')).join('; ')}`);
  if (response?.result?.errorMessage) throw new Error(`${operation} failed: ${response.result.errorMessage}`);
}

function schemaEntries(definition, requireTypes = false) {
  const entries = [];
  const seen = new Set();
  walk(definition, object => {
    for (const key of ['inputs', 'inputSchema', 'parameters', 'fields']) {
      if (!Array.isArray(object[key])) continue;
      for (const field of object[key]) {
        if (!field || typeof field !== 'object') continue;
        const name = stringValue(field.name || field.key || field.element || field.parameter);
        if (!name || seen.has(name)) continue;
        seen.add(name);
        if (requireTypes && !stringValue(field.type || field.inputType || field.valueType)) throw new Error(`Input ${name} has no provider type; refusing to invent a guided schema`);
        entries.push({
          ...field,
          name,
          type: stringValue(field.type || field.inputType || field.valueType || 'string') || 'string',
          default: field.default ?? field.defaultValue,
        });
      }
    }
  });
  return entries;
}

function actionTypeId(record) {
  return idValue(record?.sys_id || record?.sysId || record?.id || record?.actionTypeId);
}

function exactActionName(record) {
  return stringValue(record?.name || record?.f_name || record?.fName || record?.display_name || record?.displayName);
}

export function validateFlowManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('Flow manifest must be a JSON object');
  if (!String(manifest.name || '').trim()) throw new Error('Flow manifest requires name');
  if (!String(manifest.scope || '').trim()) throw new Error('Flow manifest requires scope');
  const flowType = manifest.type === undefined ? 'flow' : String(manifest.type).toLowerCase().trim();
  if (!['flow', 'subflow'].includes(flowType)) throw new Error(`Unsupported flow type "${manifest.type}"; expected "flow" or "subflow"`);
  if (manifest.runAs !== undefined && !['user', 'system'].includes(String(manifest.runAs))) throw new Error(`Unsupported flow runAs "${manifest.runAs}"; expected "user" or "system"`);
  const isSubflow = flowType === 'subflow';
  validateLogicManifest(manifest);
  validateSubflowsManifest(manifest, { update: false });
  validateFlowVariables(manifest);
  if (manifest.errorHandling !== undefined) validateErrorHandling(manifest.errorHandling);
  if (manifest.stages !== undefined) validateStages(manifest.stages);
  if (manifest.stageTemplate !== undefined && !String(manifest.stageTemplate).trim()) throw new Error('Flow manifest stageTemplate must not be empty');
  if (manifest.stageSet !== undefined && !String(manifest.stageSet).trim()) throw new Error('Flow manifest stageSet must not be empty');
  if (isSubflow) {
    if (manifest.trigger !== undefined) throw new Error('Subflow manifest must not specify a trigger');
    for (const field of ['inputs', 'outputs']) {
      if (manifest[field] !== undefined) {
        if (!Array.isArray(manifest[field])) throw new Error(`Subflow ${field} must be an array`);
        for (const [idx, item] of manifest[field].entries()) {
          if (!item || typeof item !== 'object' || Array.isArray(item) || !String(item.name || '').trim()) {
            throw new Error(`Subflow ${field} entry ${idx + 1} requires a non-empty name`);
          }
        }
      }
    }
  } else {
    const trigger = manifest.trigger;
    if (!trigger || typeof trigger !== 'object' || Array.isArray(trigger)) throw new Error('Flow manifest requires a trigger object');
    for (const key of Object.keys(trigger)) if (!['type', 'table', 'condition', 'inputs', 'template'].includes(key)) throw new Error(`Flow manifest trigger field "${key}" is unsupported`);
    if (trigger.template !== undefined) {
      if (typeof trigger.template !== 'string' || !trigger.template.trim()) throw new Error('Trigger template must be a non-empty string');
      if (trigger.type !== undefined) throw new Error('Flow manifest trigger takes either template or type, not both');
    } else if (!SUPPORTED_TRIGGER_TYPES.has(String(trigger.type))) {
      throw new Error(`Unsupported trigger.type "${trigger.type}"; supported families are ${[...SUPPORTED_TRIGGER_TYPES].join(', ')}`);
    }
    if (trigger.table !== undefined && (typeof trigger.table !== 'string' || !trigger.table.trim())) throw new Error('Trigger table must be a non-empty string');
    if (trigger.condition !== undefined && typeof trigger.condition !== 'string') throw new Error('Record trigger condition must be a string');
    if (trigger.inputs !== undefined && (!trigger.inputs || typeof trigger.inputs !== 'object' || Array.isArray(trigger.inputs))) throw new Error('Trigger inputs must be an object');
  }
  const actions = isSubflow && manifest.actions === undefined ? [] : manifest.actions;
  if (!Array.isArray(actions)) throw new Error('Flow manifest requires an actions array');
  for (const [index, action] of actions.entries()) {
    if (!action || typeof action !== 'object' || !String(action.type || '').trim()) throw new Error(`Action ${index + 1} requires type`);
    for (const key of Object.keys(action)) if (!['type', 'inputs', 'order', 'parent', 'parentOrder', 'parentUiId'].includes(key)) throw new Error(`Unsupported action field ${key}`);
    if (action.order !== undefined && (!Number.isInteger(action.order) || action.order < 1)) throw new Error('Action order must be a positive integer');
    if (action.inputs !== undefined && (!action.inputs || typeof action.inputs !== 'object' || Array.isArray(action.inputs))) throw new Error(`Action ${index + 1} inputs must be an object`);
  }
  return manifest;
}

export function buildFlowProperties(manifest) {
  return {
    name: manifest.name,
    description: manifest.description || '',
    type: manifest.type === 'subflow' ? 'subflow' : 'flow',
    status: 'draft',
    active: false,
    scope: manifest.scope,
    runAs: manifest.runAs || 'user',
    flowPriority: 'MEDIUM',
    access: 'public',
    protection: '',
    runWithRoles: { value: '', displayValue: '' },
    deleted: false,
    security: { can_read: true, can_write: true },
  };
}

// Stage placement. Shapes come from a captured Flow Designer session that both
// created stages and moved steps onto them: the V1-style
// `PUT /processflow/flow/{id}/stages` body and the `stages {insert|update}`
// snFlowDesigner patch. A stage carries a UUID `stageId`, a display `label`, a
// machine `value`, an `order`, and `componentIndexes` — the flow-step orders
// placed on that stage. `componentIndexes` is why a placement update must run
// after the actions exist.
const STAGE_DURATION = '1970-01-01 00:00:00';
// ProcessFlow returns `states` as a list of {label, name}; the REST stage map
// (PUT /processflow/flow/{id}/stages) returns it keyed by name. Sending the
// keyed form is not what Flow Designer sends, so use the list on insert.
const STAGE_STATES = [
  { label: 'Pending - has not started', name: 'pending' },
  { label: 'In progress', name: 'in_progress' },
  { label: 'Skipped', name: 'skipped' },
  { label: 'Completed', name: 'complete' },
  { label: 'Error', name: 'error' },
];
const STAGE_KEYS = ['label', 'value', 'order', 'system', 'componentIndexes', 'stageId', 'duration', 'states'];

const asBool = (value) => value === true || value === 'true';

/**
 * Stages as a list, whichever shape the definition uses.
 *
 * ProcessFlow readback carries `stages` as an object keyed by stageId; the REST
 * stage map uses the same shape while a definition built in code may hold an
 * array. Treating only the array form as data made a live flow look like it had
 * no stages at all.
 */
export function stageList(definition) {
  const stages = definition?.stages;
  if (Array.isArray(stages)) return stages;
  if (stages && typeof stages === 'object') return Object.values(stages).filter(stage => stage && typeof stage === 'object');
  return [];
}

function stageValueFromLabel(label) {
  return String(label).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

/**
 * Validate a manifest `stages` array.
 *
 * `stageId` is only meaningful for updates: an entry without one inserts a new
 * stage, an entry with one edits the stage it names.
 */

export async function resolveStageTemplate(sdk, templateIdentifier) {
  const ident = String(templateIdentifier || "").trim();
  if (!ident) throw new Error('Stage template identifier must not be empty');
  // The identifier is embedded in an encoded query, so a separator character
  // would silently change which records match.
  if (/[\^=\n\r]/.test(ident)) throw new Error(`Stage template "${ident}" contains a query separator (^ or =); pass a plain name or sys_id`);
  // 1. Check if ident matches a stage_set sys_id or name
  let setId = "";
  if (/^[0-9a-fA-F]{32}$/.test(ident)) {
    setId = ident;
  } else {
    // Resolve by table first, then by stage set name. Provider failures must
    // surface: a swallowed 401 would read as "template not found".
    const tableMatches = await sdk.list("stage_set_table", new URLSearchParams({
      sysparm_query: `table=${ident}^ORset.nameLIKE${ident}`,
      sysparm_limit: "1"
    }));
    if (tableMatches.length && tableMatches[0].set) {
      setId = typeof tableMatches[0].set === "object" ? tableMatches[0].set.value : tableMatches[0].set;
    } else {
      const setMatches = await sdk.list("stage_set", new URLSearchParams({
        sysparm_query: `nameLIKE${ident}`,
        sysparm_limit: "1"
      }));
      if (setMatches.length) setId = setMatches[0].sys_id;
    }
  }
  if (!setId) throw new Error(`Stage template "${ident}" not found in stage_set or stage_set_table`);

  // 2. Fetch stage_set_entry records for setId
  const entries = await sdk.list("stage_set_entry", new URLSearchParams({
    sysparm_query: `set=${setId}`,
    sysparm_display_value: "all"
  }));
  if (!entries.length) throw new Error(`No stage entries found for stage template "${ident}" (${setId})`);

  // Sort: Request Cancelled & Completed system stages, or order-based
  const mapped = entries.map(e => {
    const label = e.name?.display_value || e.name?.value || e.name || "";
    const value = e.value?.display_value || e.value?.value || e.value || stageValueFromLabel(label);
    const duration = e.ola?.value || e.ola?.display_value || STAGE_DURATION;
    // `order` comes back display-formatted ("1,000"), so parseInt alone reads 1.
    const rawOrder = String(e.order?.value ?? e.order ?? "0").replace(/[^0-9-]/g, "");
    const orderNum = Number.isFinite(parseInt(rawOrder, 10)) ? parseInt(rawOrder, 10) : 0;
    return {
      label,
      value,
      duration,
      rawOrder: orderNum,
      system: (label === "Request Cancelled" || label === "Completed" || value === "complete" || value === "Request Cancelled")
    };
  });

  // Flow Designer sorts Request Cancelled (order 0, system: true), Completed (order 1, system: true), then non-system stages by rawOrder
  const systemStages = mapped.filter(s => s.system).sort((a, b) => {
    if (a.value === "Request Cancelled" || a.label === "Request Cancelled") return -1;
    if (b.value === "Request Cancelled" || b.label === "Request Cancelled") return 1;
    return a.rawOrder - b.rawOrder;
  });
  const normalStages = mapped.filter(s => !s.system).sort((a, b) => a.rawOrder - b.rawOrder);

  const finalStages = [...systemStages, ...normalStages].map((s, idx) => ({
    label: s.label,
    value: s.value,
    duration: s.duration,
    order: idx,
    system: s.system,
    alwaysShow: true,
    componentIndexes: []
  }));

  return finalStages;
}

export function validateErrorHandling(eh) {
  if (eh === null || typeof eh !== 'object' || Array.isArray(eh)) throw new Error('Flow errorHandling must be an object');
  for (const key of Object.keys(eh)) if (key !== 'actions') throw new Error(`Unsupported errorHandling field ${key}`);
  if (eh.actions !== undefined) {
    if (!Array.isArray(eh.actions)) throw new Error('Flow errorHandling.actions must be an array');
    for (const [index, action] of eh.actions.entries()) {
      if (!action || typeof action !== 'object' || Array.isArray(action)) throw new Error(`Error action ${index + 1} must be an object`);
      if (typeof action.type !== 'string' || !action.type.trim()) throw new Error(`Error action ${index + 1} requires type`);
      for (const key of Object.keys(action)) if (!['type', 'inputs'].includes(key)) throw new Error(`Unsupported error action field ${key}; identities are allocated by the provider editor`);
      if (action.inputs !== undefined && (!action.inputs || typeof action.inputs !== 'object' || Array.isArray(action.inputs))) throw new Error(`Error action ${index + 1} inputs must be an object`);
    }
  }
}

export function validateStages(stages, { update = false } = {}) {
  if (!Array.isArray(stages)) throw new Error('Flow stages must be an array');
  for (const [index, stage] of stages.entries()) {
    const where = `Stage ${index + 1}`;
    if (!stage || typeof stage !== 'object' || Array.isArray(stage)) throw new Error(`${where} must be an object`);
    for (const key of Object.keys(stage)) if (!STAGE_KEYS.includes(key)) throw new Error(`${where} field "${key}" is unsupported`);
    if (stage.stageId !== undefined && !update) throw new Error(`${where} stageId is only accepted when updating an existing stage; omit it to insert`);
    if (update && stage.stageId !== undefined && !/^[0-9a-fA-F-]{32,36}$/.test(String(stage.stageId))) throw new Error(`${where} stageId must be the stage UUID`);
    if (stage.label !== undefined && !String(stage.label).trim()) throw new Error(`${where} label must not be empty`);
    if (stage.value !== undefined && !String(stage.value).trim()) throw new Error(`${where} value must not be empty`);
    if (stage.order !== undefined && (!Number.isInteger(stage.order) || stage.order < 0)) throw new Error(`${where} order must be a non-negative integer`);
    if (stage.system !== undefined && typeof stage.system !== 'boolean') throw new Error(`${where} system must be a boolean`);
    if (stage.componentIndexes !== undefined) {
      if (!Array.isArray(stage.componentIndexes) || stage.componentIndexes.some(value => !Number.isInteger(value) || value < 0)) {
        throw new Error(`${where} componentIndexes must be an array of flow-step orders (integers, or 0 for before the first step)`);
      }
    }
    if (stage.duration !== undefined && typeof stage.duration !== 'string') throw new Error(`${where} duration must be a string`);
    if (stage.states !== undefined && (!stage.states || typeof stage.states !== 'object' || Array.isArray(stage.states))) throw new Error(`${where} states must be an object`);
    const inserts = stage.stageId === undefined;
    if (inserts && !String(stage.label ?? '').trim()) throw new Error(`${where} requires a label`);
    if (!inserts) {
      const edited = ['label', 'value', 'order', 'componentIndexes'].filter(key => stage[key] !== undefined);
      if (!edited.length) throw new Error(`${where} must change label, value, order or componentIndexes`);
    }
  }
  return stages;
}

export function buildStageInserts(stages = [], { idFactory = () => randomUUID(), flowId } = {}) {
  return stages
    .map((stage, index) => ({ stage, index }))
    .sort((a, b) => (a.stage.order ?? a.index) - (b.stage.order ?? b.index))
    .map(({ stage, index }) => ({
      stageId: idFactory(),
      label: String(stage.label).trim(),
      value: stage.value ?? stageValueFromLabel(stage.label),
      type: 'standard',
      duration: stage.duration ?? STAGE_DURATION,
      ancestorArrPos: '0',
      ...(flowId ? { flow: flowId } : {}),
      alwaysShow: true,
      order: stage.order ?? index,
      system: stage.system ?? false,
      componentIndexes: stage.componentIndexes ?? [],
      states: stage.states ?? STAGE_STATES,
    }));
}

export function buildStageUpdates(stages = []) {
  return stages.map((stage) => {
    const update = { stageId: stage.stageId };
    if (stage.label !== undefined) update.label = String(stage.label).trim();
    if (stage.value !== undefined) update.value = stage.value;
    if (stage.order !== undefined) update.order = stage.order;
    if (stage.componentIndexes !== undefined) update.componentIndexes = stage.componentIndexes;
    return update;
  });
}

/**
 * `stages` is part of the same snFlowDesigner patch as actions, but placement
 * has to follow the actions: `componentIndexes` name flow-step orders that must
 * already exist. Creation therefore sends stages in a second patch.
 */
export function buildFlowStageMutation({ flowId, inserts = [], updates = [] }) {
  const parts = [];
  if (inserts.length) parts.push(`insert: [${inserts.map(gqlInputObject).join(', ')}]`);
  if (updates.length) parts.push(`update: [${updates.map(gqlInputObject).join(', ')}]`);
  if (!parts.length) throw new Error('Flow stage patch requires at least one insert or update');
  return `mutation { global { snFlowDesigner { flow(flowPatch: {flowId: ${gqlString(flowId)}, stages: {${parts.join(', ')}}}) { id stages { inserts { sysId } } } } } }`;
}

const malformed = message => Object.assign(new Error(message), { code: 'malformed_response' });

// Flow Designer's picker offers a row with a catalogType (11 is a label), or a multi-row set; labels, containers and
// rich text labels have neither. A row sent without attributes cannot be judged, so it is listed.
const isSelectableCatalogRow = ({ attributes }) => !attributes || attributes.child_type === 'object' || !['', '11'].includes(stringValue(attributes.catalogType));

/**
 * Read a catalog item's variables as a flow step selects them.
 *
 * Get Catalog Variables and Create Catalog Task take `template_catalog_item` (an
 * sc_cat_item sys_id) plus `catalog_variables`, a comma-joined list of
 * `<sys_id>:<table>`. This is the lookup Flow Designer runs when you pick the
 * item: the item goes in the path and the flow's catalog variable model in the
 * body. A path id that is not a catalog item gets an empty HTTP 500, so callers
 * resolve the item first. An item holding a row with no name gets the same 500
 * (syslog: Name is required for creating a FlowDesignParameter).
 */
export async function readCatalogItemVariables(sdk, instance, flowId, catalogItemId, { flowScope = 'global', scope = flowScope, includeMultiRowVariableSets = true, selectedVariables = '' } = {}) {
  if (!String(catalogItemId || '').trim()) throw new Error('catalog-variables requires a catalog item sys_id');
  const flow = await readProcessFlow(sdk, instance, flowId, flowScope);
  if (!Object.hasOwn(flow, 'flowCatalogVariableModelId')) throw malformed(`Flow ${flowId} came back without its flowCatalogVariableModelId; check read access to the flow`);
  const query = new URLSearchParams({ sysparm_transaction_scope: scope });
  const response = await sdk.request(`${instance}${FLOW_ENDPOINT}/${encodeURIComponent(catalogItemId)}/service_get_catalog_variables?${query}`, {
    method: 'POST',
    body: JSON.stringify({ flow_catalog_model: stringValue(flow.flowCatalogVariableModelId), includeMultiRowVariableSets, selectedVariables }),
  }).catch(error => {
    // Only an empty 500 is explained here; one with a body says what went wrong itself.
    if (!/^API error \(status 500\): (Internal Server Error)?$/.test(error.message)) throw error;
    throw new AppError(CodeAPI, `ServiceNow could not list the variables of catalog item ${catalogItemId} (status 500). Its lookup fails when a row on the item has no name, such as a container end.`,
      `Read them with: jsn catalogitems variables ${catalogItemId} --json. On the step, write each active one that holds an answer as <sys_id>:item_option_new, and a multi-row set, not its columns, as <sys_id>:item_option_new_set.`, 500, error);
  });
  const rows = response?.result?.data?.availableList, refusal = response?.result?.errorMessage;
  if (refusal || !Array.isArray(rows) || rows.some(row => !isSysId(stringValue(row?.id)))) throw malformed(`Catalog variable lookup returned no readable variable list${refusal ? ` (${refusal})` : ''}; check read access to the catalog item and the transaction scope`);
  const variables = rows.filter(isSelectableCatalogRow).map(variable => ({
    id: stringValue(variable.id),
    name: stringValue(variable.name),
    label: stringValue(variable.label),
    type: stringValue(variable.type),
    table: stringValue(variable.table),
    mandatory: asBool(variable.mandatory),
    readonly: asBool(variable.readonly),
  }));
  return {
    flow_id: flowId,
    catalog_item: catalogItemId,
    count: variables.length,
    variables,
    layout_rows: rows.filter(row => !isSelectableCatalogRow(row)).map(row => stringValue(row.name)),
    // Exactly what the step input holds, so it can be pasted into a manifest.
    catalog_variables_input: variables.map(({ id, table }) => (table ? `${id}:${table}` : id)).join(','),
  };
}

export function buildFlowPatchMutation({ flowId, trigger, actions = [], flowLogicInserts = [], subflowInserts = [], flowVariableInserts = [], labelCacheInserts = [], inputInserts = [], outputInserts = [] }) {
  const sections = [`flowId: ${gqlString(flowId)}`];
  const selections = [];
  if (trigger) {
    const triggerInsert = {
      flowSysId: trigger.flowSysId,
      name: trigger.name,
      type: trigger.type,
      triggerType: trigger.triggerType,
      triggerDefinitionId: trigger.triggerDefinitionId,
      ...(trigger.publishedVersion ? { publishedVersion: trigger.publishedVersion } : {}),
      metadata: trigger.metadata,
      inputs: trigger.inputs,
    };
    sections.push(`triggerInstances: {insert: [${gqlInputObject(triggerInsert)}]}`);
    selections.push('triggerInstances { inserts { sysId } updates }');
  }
  if (inputInserts.length) {
    sections.push(`inputs: {insert: [${inputInserts.map(gqlInputObject).join(', ')}]}`);
    selections.push('inputs { inserts { sysId uiUniqueIdentifier } }');
  }
  if (outputInserts.length) {
    sections.push(`outputs: {insert: [${outputInserts.map(gqlInputObject).join(', ')}]}`);
    selections.push('outputs { inserts { sysId uiUniqueIdentifier } }');
  }
  if (actions.length) {
    const actionInsert = actions.map(action => ({
      actionTypeSysId: action.actionTypeSysId,
      flowSysId: action.flowSysId,
      generationSource: action.generationSource,
      type: action.type,
      order: action.order,
      parent: action.parent,
      uiUniqueIdentifier: action.uiUniqueIdentifier,
      parentUiId: action.parentUiId,
      metadata: action.metadata,
      inputs: action.inputs,
    }));
    sections.push(`actions: {insert: [${actionInsert.map(gqlInputObject).join(', ')}]}`);
    selections.push('actions { inserts { sysId uiUniqueIdentifier } }');
  }
  if (flowLogicInserts.length) {
    sections.push(`flowLogics: {insert: [${flowLogicInserts.map(gqlInputObject).join(', ')}]}`);
    selections.push('flowLogics { inserts { sysId uiUniqueIdentifier } }');
  }
  if (subflowInserts.length) {
    sections.push(`subflows: {insert: [${subflowInserts.map(gqlInputObject).join(', ')}]}`);
    selections.push('subflows { inserts { sysId uiUniqueIdentifier } }');
  }
  if (flowVariableInserts.length) {
    sections.push(`flowVariables: {insert: [${flowVariableInserts.map(gqlInputObject).join(', ')}]}`);
    selections.push('flowVariables { inserts { sysId uiUniqueIdentifier } }');
  }
  if (labelCacheInserts.length) {
    sections.push(`labelCache: {insert: [${labelCacheInserts.map(gqlInputObject).join(', ')}]}`);
  }
  const patch = `flowPatch: {${sections.join(', ')}}`;
  return `mutation { global { snFlowDesigner { flow(${patch}) { ${selections.join(' ')} } } } }`;
}


export const FLOW_LOGIC_DEFINITIONS = {
  'top level try': {
    id: 'e9060aa2c3013010ace8b740ad40dd51',
    name: 'Top Level Try',
    type: 'TOP_LEVEL_TRY',
    description: 'Begin a top level try block',
    compilationClass: 'com.glide.flow.compiler.logic_block.TryCompiler',
    order: 18,
    connectedTo: '',
    attributes: 'allow_siblings=true,draw_curve=true,line_type=q_curve,visible_in_picker=false,visible_in_ui=false,',
  },
  'top level catch': {
    id: '35d60003e6022010a5e40cdd1254dd23',
    name: 'Top Level Catch',
    type: 'TOP_LEVEL_CATCH',
    description: 'Catch and handle an error',
    compilationClass: 'com.glide.flow.compiler.logic_block.CatchCompiler',
    order: 17,
    connectedTo: '07223332de022010ec58424b73829721,e9060aa2c3013010ace8b740ad40dd51',
    attributes: 'allow_siblings=true,draw_curve=true,line_type=q_curve,visible_in_picker=false,visible_in_ui=false,',
  },
  'try': {
    id: '07223332de022010ec58424b73829721',
    name: 'Try',
    type: 'TRY',
    description: 'Allow a flow to continue running when an error occurs within a flow logic block. Run a sequence of actions in response to errors within the flow logic block',
    compilationClass: 'com.glide.flow.compiler.logic_block.TryCompiler',
    order: 15,
    connectedTo: '',
    attributes: 'allow_siblings=true,disable_opening=true,draw_curve=true,icon_class=try,line_type=cc_curve,visible_in_picker=true,',
  },
  'catch': {
    id: '35d60003e6022010a5e40cdd1254dd21',
    name: 'Catch',
    type: 'CATCH',
    description: 'Catch and handle an error',
    compilationClass: 'com.glide.flow.compiler.logic_block.CatchCompiler',
    order: 16,
    connectedTo: '07223332de022010ec58424b73829721',
    attributes: 'allow_siblings=true,disable_opening=true,draw_curve=true,icon_class=catch,line_type=q_curve,visible_in_picker=false,',
  },
  'if': {
    id: 'af4e1945c3e232002841b63b12d3ae3e',
    name: 'If',
    type: 'IF',
    description: 'Selectively apply one or more actions only when a list of conditions is met.',
    compilationClass: 'com.glide.flow.compiler.logic_block.IfCompiler',
    order: 1,
    connectedTo: '',
    attributes: 'allow_children=true,allow_siblings=true,icon_class=diamond-if-icon,line_type=q_if_curve,pills_draggable_outside_block=false,',
  },
  'else if': {
    id: '666e5545c3e232002841b63b12d3ae99',
    name: 'Else If',
    type: 'ELSEIF',
    description: 'Selectively apply one or more actions only when a list of conditions is met.',
    compilationClass: 'com.glide.flow.compiler.logic_block.ElseIfCompiler',
    order: 2,
    connectedTo: 'af4e1945c3e232002841b63b12d3ae3e,666e5545c3e232002841b63b12d3ae99',
    attributes: 'allow_children=true,allow_siblings=true,icon_class=elseif-icon,line_type=q_if_curve,pills_draggable_outside_block=false,',
  },
  'else': {
    id: '1f781bf3c32232002841b63b12d3aee6',
    name: 'Else',
    type: 'ELSE',
    description: 'Else statement',
    compilationClass: 'com.glide.flow.compiler.logic_block.ElseCompiler',
    order: 3,
    connectedTo: '666e5545c3e232002841b63b12d3ae99,af4e1945c3e232002841b63b12d3ae3e',
    attributes: 'allow_children=true,allow_siblings=true,disable_opening=true,icon_class=else-icon,line_type=q_if_curve,pills_draggable_outside_block=false,',
  },
  'set flow variables': {
    id: '4f787d1e0f9b0010ecf0cc52ff767ea0',
    name: 'Set Flow Variables',
    type: 'SETFLOWVARIABLES',
    description: "Assign a value to one or more flow variables. Change or update a variable's value during a flow.",
    compilationClass: 'com.glide.flow.compiler.logic_block.SetVariablesCompiler',
    order: 14,
    connectedTo: '',
    attributes: 'allow_children=false,allow_siblings=true,',
  },
  'end flow': {
    id: 'd176605ea76103004f27b0d2187901c7',
    name: 'End Flow',
    type: 'END',
    description: 'Use this flow logic to stop a flow within flow designer.',
    compilationClass: 'com.glide.flow.compiler.logic_block.EndCompiler',
    order: 10,
    connectedTo: '',
    attributes: 'allow_children=false,allow_siblings=false,disable_opening=true,',
  },
  'for each': {
    id: '098e1dc5c3e232002841b63b12d3ae33',
    name: 'For Each',
    type: 'FOREACH',
    description: 'Apply one or more actions to each record in a list of records.',
    compilationClass: 'com.glide.flow.compiler.logic_block.ForEachCompiler',
    order: 4,
    connectedTo: '',
    attributes: 'allow_children=true,allow_siblings=true,embedded_help_qualifier_name=for_each,',
  },
  'do the following until': {
    id: 'eaeb040687210300e6c2c88fc0e3ec89',
    name: 'Do the following until',
    type: 'DOUNTIL',
    description: 'Apply one or more actions repeatedly until an end condition is met. You can use the flow data to specify the end conditions.',
    compilationClass: 'com.glide.flow.compiler.logic_block.DoUntilCompiler',
    order: 5,
    connectedTo: '',
    attributes: 'allow_children=true,allow_siblings=true,can_be_nested=false,decorator_is_top=true,display_as_sandwich=true,embedded_help_qualifier_name=do_the_following_until,first_label=Do,line_type=cc_curve,pills_draggable_outside_block=false,second_label=until,',
  },
  'do the following in parallel': {
    id: '5d31e5dedfe50300b61ecae83df26326',
    name: 'Do the following in Parallel',
    type: 'PARALLEL',
    description: 'Run actions and subflows in separate paths within an isolated flow logic block.',
    compilationClass: 'com.glide.flow.compiler.logic_block.ParallelCompiler',
    order: 6,
    connectedTo: '',
    attributes: 'add_parallel_block=true,allow_siblings=true,can_be_nested=false,disable_opening=true,draw_curve=true,embedded_help_qualifier_name=do_the_following_in_parallel,line_type=q_curve,pills_draggable_in_subsequent_actions=true,',
  },
  'parallel branch': {
    id: 'a1168de173311300b61e66476bf6a7d0',
    name: 'Parallel Branch',
    type: 'PARALLELBLOCK',
    description: 'Parallel Branch',
    compilationClass: '',
    order: 1,
    connectedTo: '5d31e5dedfe50300b61ecae83df26326',
    attributes: 'allow_children=true,allow_siblings=false,can_be_nested=false,draw_curve=true,is_dumb=true,line_type=q_curve,pills_draggable_outside_block=false,visible_in_picker=false,',
  },
  'make a decision': {
    id: '578e90270b2313009002cab937673a7d',
    name: 'Make a decision',
    type: 'DECISION',
    description: 'You can use the decision table branching logic in situations where multiple conditional paths are required, as an alternative to nested If, Else If, or Else flow logic.',
    compilationClass: 'com.glide.flow.compiler.logic_block.DecisionTreeCompiler',
    order: 7,
    connectedTo: '',
    attributes: 'allow_children=false,allow_siblings=true,can_be_nested=false,embedded_help_qualifier_name=make_a_decision,line_type=q_curve,',
  },
  'decision': {
    id: 'b1f542d673331300612c273ffff6a7c7',
    name: 'Decision',
    type: 'DECISIONBLOCK',
    description: 'Decision Block',
    compilationClass: '',
    order: -1,
    connectedTo: '578e90270b2313009002cab937673a7d',
    attributes: 'allow_children=true,allow_siblings=false,can_delete=false,can_move=false,number_of_icons=2,pills_draggable_outside_block=false,visible_in_picker=false,',
  },
  'wait for a duration of time': {
    id: 'fdb2541473031300b61e66476bf6a70e',
    name: 'Wait for a duration of time',
    type: 'TIMER',
    description: 'Use this flow logic to give your users time to act during automated processes or to wait for a specific date and time to complete actions.',
    compilationClass: 'com.glide.flow.compiler.logic_block.TimerCompiler',
    order: 8,
    connectedTo: '',
    attributes: 'allow_children=false,allow_siblings=true,embedded_help_qualifier_name=wait_for_a_duration,has_static_outputs=true,pills_draggable_inside_block=true,pills_draggable_outside_block=true,',
  },
  'assign subflow outputs': {
    id: 'df4e1945c3e232002841b63b12d3ae3e',
    name: 'Assign Subflow Outputs',
    type: 'ASSIGNSUBFLOWOUTPUTS',
    description: 'Specify the data the subflow returns when it completes running. Use subflow output as data for a parent flow or as input for another process.',
    compilationClass: 'com.glide.flow.compiler.logic_block.AssignSubflowOutputsCompiler',
    order: 11,
    connectedTo: '',
    attributes: 'allow_children=false,allow_siblings=true,embedded_help_qualifier_name=assign_subflow_outputs,',
  }
};

export function buildFlowUpdateMutation({ flowId, triggerUpdates = [], actionUpdates = [], actionInserts = [], actionDeletes = [], flowVariableInserts = [], flowLogicInserts = [], flowLogicUpdates = [], flowLogicDeletes = [], subflowInserts = [], subflowUpdates = [], subflowDeletes = [], labelCacheUpdates = [], labelCacheInserts = [], stageInserts = [], stageUpdates = [], inputInserts = [], inputUpdates = [], inputDeletes = [], outputInserts = [], outputUpdates = [], outputDeletes = [] }) {
  const updates = [];
  if (triggerUpdates.length) updates.push(`triggerInstances: {update: [${triggerUpdates.map(gqlInputObject).join(', ')}]}`);
  const inputParts = [];
  if (inputInserts.length) inputParts.push(`insert: [${inputInserts.map(gqlInputObject).join(', ')}]`);
  if (inputUpdates.length) inputParts.push(`update: [${inputUpdates.map(gqlInputObject).join(', ')}]`);
  if (inputDeletes.length) inputParts.push(`delete: [${inputDeletes.map(id => gqlString(id)).join(', ')}]`);
  if (inputParts.length) updates.push(`inputs: {${inputParts.join(', ')}}`);
  const outputParts = [];
  if (outputInserts.length) outputParts.push(`insert: [${outputInserts.map(gqlInputObject).join(', ')}]`);
  if (outputUpdates.length) outputParts.push(`update: [${outputUpdates.map(gqlInputObject).join(', ')}]`);
  if (outputDeletes.length) outputParts.push(`delete: [${outputDeletes.map(id => gqlString(id)).join(', ')}]`);
  if (outputParts.length) updates.push(`outputs: {${outputParts.join(', ')}}`);
  const actionParts = [];
  if (actionInserts.length) actionParts.push(`insert: [${actionInserts.map(gqlInputObject).join(', ')}]`);
  if (actionUpdates.length) actionParts.push(`update: [${actionUpdates.map(gqlInputObject).join(', ')}]`);
  if (actionDeletes.length) actionParts.push(`delete: [${actionDeletes.map(id => gqlString(id)).join(', ')}]`);
  if (actionParts.length) updates.push(`actions: {${actionParts.join(', ')}}`);
  if (flowVariableInserts.length) updates.push(`flowVariables: {insert: [${flowVariableInserts.map(gqlInputObject).join(', ')}]}`);
  const logicParts = [];
  if (flowLogicInserts.length) logicParts.push(`insert: [${flowLogicInserts.map(gqlInputObject).join(', ')}]`);
  if (flowLogicUpdates.length) logicParts.push(`update: [${flowLogicUpdates.map(gqlInputObject).join(', ')}]`);
  if (flowLogicDeletes.length) logicParts.push(`delete: [${flowLogicDeletes.map(id => gqlString(id)).join(', ')}]`);
  if (logicParts.length) updates.push(`flowLogics: {${logicParts.join(', ')}}`);
  const subflowParts = [];
  if (subflowInserts.length) subflowParts.push(`insert: [${subflowInserts.map(gqlInputObject).join(', ')}]`);
  if (subflowUpdates.length) subflowParts.push(`update: [${subflowUpdates.map(gqlInputObject).join(', ')}]`);
  if (subflowDeletes.length) subflowParts.push(`delete: [${subflowDeletes.map(id => gqlString(id)).join(', ')}]`);
  if (subflowParts.length) updates.push(`subflows: {${subflowParts.join(', ')}}`);
  const labelParts = [];
  if (labelCacheInserts.length) labelParts.push(`insert: [${labelCacheInserts.map(gqlInputObject).join(', ')}]`);
  if (labelCacheUpdates.length) labelParts.push(`update: [${labelCacheUpdates.map(gqlInputObject).join(', ')}]`);
  if (labelParts.length) updates.push(`labelCache: {${labelParts.join(', ')}}`);
  const stageParts = [];
  if (stageInserts.length) stageParts.push(`insert: [${stageInserts.map(s => {
    const copy = { ...s };
    delete copy.system;
    return gqlInputObject(copy);
  }).join(', ')}]`);
  if (stageUpdates.length) stageParts.push(`update: [${stageUpdates.map(gqlInputObject).join(', ')}]`);
  if (stageParts.length) updates.push(`stages: {${stageParts.join(', ')}}`);
  if (!updates.length) throw new Error('Flow update mutation requires at least one change');
  const patch = `flowPatch: {flowId: ${gqlString(flowId)}, ${updates.join(', ')}}`;
  const returnFields = ['triggerInstances { updates }'];
  if (actionInserts.length) returnFields.push('actions { inserts { sysId uiUniqueIdentifier } updates }');
  else returnFields.push('actions { updates }');
  if (flowLogicInserts.length) returnFields.push('flowLogics { inserts { sysId uiUniqueIdentifier } }');
  if (subflowInserts.length) returnFields.push('subflows { inserts { sysId uiUniqueIdentifier } updates }');
  else if (subflowUpdates.length) returnFields.push('subflows { updates }');
  if (flowVariableInserts.length) returnFields.push('flowVariables { inserts { sysId uiUniqueIdentifier } }');
  if (inputInserts.length || inputUpdates.length) returnFields.push('inputs { inserts { sysId uiUniqueIdentifier } updates }');
  if (outputInserts.length || outputUpdates.length) returnFields.push('outputs { inserts { sysId uiUniqueIdentifier } updates }');
  returnFields.push('stages { inserts { sysId } }');
  return `mutation { global { snFlowDesigner { flow(${patch}) { ${returnFields.join(' ')} } } } }`;
}

export async function readProcessFlow(sdk, instance, flowId, scope) {
  if (!scope) throw new Error(`Flow ${flowId} has no transaction scope for ProcessFlow read`);
  const endpoint = `${instance}${FLOW_ENDPOINT}/${encodeURIComponent(flowId)}?sysparm_transaction_scope=${encodeURIComponent(scope)}`;
  const response = await sdk.request(endpoint, { method: 'GET' });
  const data = findFlowData(response);
  if (!data || typeof data !== 'object') throw new Error(`ProcessFlow read-back failed for flow ${flowId}`);
  const returnedScope = stringValue(data.scope);
  if (returnedScope && returnedScope !== scope) throw new Error(`ProcessFlow read-back scope did not match flow ${flowId}`);
  return data;
}

async function resolveActionType(sdk, actionType) {
  if (isSysId(actionType)) return { id: actionType, record: { sys_id: actionType, name: actionType } };
  const params = new URLSearchParams({
    sysparm_query: `name=${actionType}^ORf_name=${actionType}^active=true`,
    sysparm_limit: '20',
    sysparm_display_value: 'all',
    sysparm_fields: 'sys_id,name,f_name,fName,internal_name,sys_scope,active,published,latest_snapshot',
  });
  const records = await sdk.list('sys_hub_action_type_definition', params);
  const exact = records.filter(record => exactActionName(record).toLowerCase() === actionType.toLowerCase());
  if (!exact.length) throw new Error(`Published action type not found: ${actionType}`);
  if (exact.length > 1) {
    const candidates = exact.map(record => {
      const scope = record.sys_scope?.display_value || stringValue(record.sys_scope);
      const detail = [stringValue(record.internal_name), scope && `scope ${scope}`].filter(Boolean).join(', ');
      return `${actionTypeId(record)}${detail ? ` (${detail})` : ''}`;
    });
    throw new Error(`Action type is ambiguous: ${actionType} names ${exact.length} action types. Give one of these ids as the type: ${candidates.join('; ')}. No content write attempted.`);
  }
  const record = exact[0];
  if (record.active === false || record.active === 'false' || record.published === false || record.published === 'false') throw new Error(`Action type is not published: ${actionType}`);
  return { id: actionTypeId(record), snapshotId: idValue(record.latest_snapshot), record };
}

export async function readActionDefinition(sdk, instance, actionTypeId, scope, { requireTypes = false } = {}) {
  const endpoint = `${instance}/api/now/processflow/action/action_types/${encodeURIComponent(actionTypeId)}?sysparm_transaction_scope=${encodeURIComponent(scope)}`;
  const response = await sdk.request(endpoint, { method: 'GET' });
  const definition = response?.result ?? response?.data?.result ?? response?.data ?? response;
  const schema = schemaEntries(definition, requireTypes);
  if (schema.length === 0) throw new Error(`Action type ${actionTypeId} returned no input schema`);
  return { definition, schema };
}

export function encodeTemplateValue(rawValue, actionType, fieldName) {
  if (rawValue === null || rawValue === undefined) return rawValue;
  if (typeof rawValue === 'string') return rawValue;
  if (typeof rawValue === 'object' && !Array.isArray(rawValue)) {
    const entries = Object.entries(rawValue);
    if (entries.length === 0) {
      throw new Error(`Action ${actionType} input "${fieldName}" (template_value) object must contain at least one field; supply an encoded-query string (e.g. "field=value^other=value") or a non-empty flat key-value object`);
    }
    return entries.map(([key, val]) => {
      if (!key || key.includes('=') || key.includes('^')) {
        throw new Error(`Action ${actionType} input "${fieldName}" (template_value) has invalid field name "${key}"`);
      }
      if (val !== null && val !== undefined && typeof val === 'object') {
        throw new Error(`Action ${actionType} input "${fieldName}" (template_value) field "${key}" must be a scalar value, got ${Array.isArray(val) ? 'array' : typeof val}`);
      }
      const encoded = val === null || val === undefined ? '' : String(val).replace(/\^/g, '^^');
      return `${key}=${encoded}`;
    }).join('^');
  }
  throw new Error(`Action ${actionType} input "${fieldName}" (template_value) must be an encoded-query string (e.g. "field=value^other=value") or a flat key-value object; got ${Array.isArray(rawValue) ? 'array' : typeof rawValue}`);
}

function normalizeActionInputValue(suppliedValue, field, actionType) {
  const fieldType = stringValue(field?.parameter?.type || field?.type).toLowerCase();
  if (fieldType === 'template_value') {
    return encodeTemplateValue(suppliedValue, actionType, field.name);
  }
  if (suppliedValue === null || suppliedValue === undefined) return suppliedValue;
  if (typeof suppliedValue === 'object') {
    throw new Error(`Action ${actionType} input "${field.name}" must be a scalar value, got ${Array.isArray(suppliedValue) ? 'array' : 'object'}`);
  }
  return textInput(suppliedValue, field);
}

// The patch takes text only, and the instance stores a true or false input as 1 or 0.
export function textInput(value, field) {
  const text = String(value);
  return (stringValue(field?.parameter?.type || field?.type).toLowerCase() === 'boolean' && { true: '1', false: '0' }[text.toLowerCase()]) || text;
}

export function buildTypedInputs(action, schema) {
  const supplied = action.inputs || {};
  const allowed = new Set(schema.map(field => field?.name).filter(Boolean));
  for (const key of Object.keys(supplied)) if (!allowed.has(key)) throw new Error(`Unsupported input "${key}" for action ${action.type}`);
  return schema.map(field => {
    // The instance's own definition is the contract: identity is required,
    // everything else is echoed back untouched. Demanding a key the provider
    // omits breaks real actions.
    if (!field || typeof field !== 'object' || !field.id || !field.name) {
      throw new Error(`Action ${action.type} returned an incomplete input schema; refusing to invent input metadata for "${field?.name || 'unknown'}"`);
    }
    if (field.parameter !== undefined && (typeof field.parameter !== 'object' || field.parameter === null || Array.isArray(field.parameter))) {
      throw new Error(`Action ${action.type} input "${field.name}" has a malformed parameter block; refusing to change it`);
    }
    const rawSuppliedValue = Object.prototype.hasOwnProperty.call(supplied, field.name) ? supplied[field.name] : field.default;
    const suppliedValue = normalizeActionInputValue(rawSuppliedValue, field, action.type);
    const parameter = field.parameter || {};
    if ((suppliedValue === undefined || suppliedValue === null)
      && (field.mandatory === true || field.required === true || parameter.mandatory === true || parameter.required === true)) {
      throw new Error(`Missing required input "${field.name}" for action ${action.type}`);
    }
    const value = suppliedValue ?? '';
    const displayValue = field.displayValue ?? field.display_value ?? value;
    // global_snFlowDesigner_ActionInstanceValue accepts ONLY these keys. The
    // ProcessFlow action definition hands back the whole UI schema on the input
    // object (uiDisplayTypeLabel, choices, type_label, …) and spreading it makes
    // the mutation fail validation, so the schema is carried inside `parameter`.
    return {
      id: field.id,
      name: field.name,
      children: Array.isArray(field.children) ? field.children : [],
      displayField: stringValue(field.displayField || field.display_field || ''),
      scriptActive: false,
      parameter: actionInputParameter(field),
      value: { schemaless: false, schemalessValue: '', value },
      displayValue: { schemaless: false, schemalessValue: '', value: displayValue },
    };
  });
}

// Providers hand back the input metadata in one of two shapes: nested inside a
// `parameter` block (the earlier contract) or FLAT on the input object (the real
// published Log action's action_types route). The nested block wins when it
// exists, flat keys fill in only what it leaves empty, and the result is always
// narrowed to the fields global_snFlowDesigner_FlowDesignParameter accepts.
export function actionInputParameter(field) {
  if (field?.parameter === undefined) return flowDesignParameter(field);
  const parameter = flowDesignParameter(field.parameter);
  const flat = flowDesignParameter(field);
  for (const key of Object.keys(flat)) {
    if (flat[key] === undefined || flat[key] === '') continue;
    if (parameter[key] === undefined || parameter[key] === '') parameter[key] = flat[key];
  }
  return parameter;
}

const CHANGE_OPERATORS = ['VALCHANGES', 'CHANGESFROM', 'CHANGESTO'];
const TRIGGER_CONDITION_HINT = 'Write each term as <field><operator><value> with no spaces around the operator, such as priority=1, and join terms with ^ (and) or ^OR (or). For a field that changes: stateVALCHANGES, stateCHANGESFROM1 or stateCHANGESTO6.';
// Where a value goes on to what looks like another term, as in "priority=1 AND state=6". ServiceNow reads a doubled ^ as a ^ in the value.
const JOINED_TERM_RE = /(?:[&|,^]+|\s(?:and|or|AND|OR)\s)\s*(?:OR|NQ)?(?=[a-z_][\w.]*?(?:[=!<>]|[A-Z]{2}))/;

const comparisons = nodes => [].concat(nodes ?? []).flatMap(node => (node?.type === 'comparison' ? [node] : comparisons(node?.subpredicates)));

// ServiceNow's own reading of a condition, the one it stores with the flow. A condition it cannot use as written is refused here, before any write.
async function parseTriggerCondition(sdk, type, table, condition) {
  const refuse = (reason, hint = TRIGGER_CONDITION_HINT) => errUsageHint(`Trigger condition "${condition}" ${reason}. No content write attempted.`, hint);
  if (!table) throw refuse('cannot be checked, because the trigger has no table', '');
  const parse = async query => {
    const body = await sdk.request(`${String(sdk.baseURL).replace(/\/$/, '')}/api/now/ui/query_parse/${encodeURIComponent(table)}/map?${new URLSearchParams({ sysparm_query: query })}`, { method: 'GET', readOnly: true });
    if (!Array.isArray(body?.result?.predicates)) throw errAPI(200, `ServiceNow sent no reading of trigger condition "${query}" on ${table}. No content write attempted.`);
    return body.result.predicates;
  };
  const isField = term => Boolean(term.field_type || term.field_label);
  const predicates = await parse(condition);
  const terms = comparisons(predicates);
  if (!terms.length && condition !== '^EQ') throw refuse('has no terms that ServiceNow can read');
  for (const term of terms) {
    const text = stringValue(term.term), value = stringValue(term.value);
    // It finds no field in "stateCHANGES", and reads "priority = 1", "priority==1", "priority<>1" and "stateVALCHANGES6" with the extra characters in the value.
    if (!text.includes(`${term.field}${term.operator}`) || (/^[!<>=]+$/.test(term.operator) && /^[<>=]/.test(value)) || (term.operator === 'VALCHANGES' && value)) throw refuse(`has a term that is not <field><operator><value>: "${text}"`);
    if (!isField(term)) throw refuse(`has the term "${text}", and ${table} has no field "${term.field}"`, `List the fields with: jsn columns list --table ${table}`);
    if (CHANGE_OPERATORS.includes(term.operator) && !['record_update', 'record_create_or_update'].includes(type)) throw refuse(`has the term "${text}", and ${term.operator} needs a trigger that runs on updates, type record_update or record_create_or_update`, '');
  }
  const joined = terms.flatMap(term => stringValue(term.value).split(JOINED_TERM_RE).slice(1));
  if (joined.length && comparisons(await parse(joined.join('^'))).some(isField)) throw refuse('has a second term inside a value, because ServiceNow joins terms only with ^ or ^OR');
  return predicates;
}

// What a reading means without its labels: [field, operator, value, term] under the `and` or `or` it belongs to. Empty groups go, so "no condition" is the same however it is stored.
const conditionOutline = nodes => [].concat(nodes ?? []).flatMap(node => {
  if (node?.type === 'comparison') return [[node.field, node.operator, node.value, node.term]];
  const inside = conditionOutline(node?.subpredicates);
  return inside.length ? [{ [node.compound_type]: inside }] : [];
});

// The outline the saved trigger must have. Only an input called `condition` is stored with a reading, so any other gives undefined.
async function readTriggerCondition(sdk, type, inputs) {
  const input = conditionInputFor(inputs), condition = stringValue(inputRawValue(input));
  // The input does not say which table a business calendar condition is about.
  if (input?.name === 'business_calendar_condition') return undefined;
  const predicates = condition ? await parseTriggerCondition(sdk, type, input.name === 'email_conditions' ? 'sys_email' : inputRawValue(tableInputFor(inputs)), condition) : [];
  return input?.name === 'condition' ? conditionOutline(predicates) : undefined;
}

function assertTriggerCondition(metadata, expected, label) {
  const saved = conditionOutline(parseMaybeJson(metadata, {})?.query_parse?.predicates);
  if (!isDeepStrictEqual(saved, expected)) throw new Error(`${label} condition was stored differently from the one asked for: ${JSON.stringify(saved)}, not ${JSON.stringify(expected)}`);
}

// Trigger predicate metadata is DERIVED BY THE INSTANCE, not by this CLI: the
// snFlowDesigner patch parses the `condition` input into
// `metadata.query_parse.predicates` itself (verified live on insert and on
// update — the returned field_label/operator_label/field_type match Flow
// Designer's own output). Sending `{}` and verifying the derived predicate by
// read-back is therefore both simpler and more faithful than rebuilding the
// predicate tree from a table descriptor, and it removes the dependency on the
// ProcessFlow table-descriptor route, which returns 400 on this instance.
const DEFAULT_TRIGGER_METADATA = '{}';

function actionTypeIdOf(action) {
  return idValue(action?.actionTypeSysId || action?.action_type_sys_id || action?.actionType?.sys_id || action?.actionType?.sysId);
}

/**
 * Confirm the stages this command asked for are the ones the flow now carries.
 * Matching is by generated stageId: a label-only check could pass while the
 * placement landed on a different stage.
 */
function assertStagesPlaced(processflow, stageInserts, flowId) {
  if (!stageInserts.length) return;
  const saved = stageList(processflow);
  if (!saved.length) throw new Error(`Flow ${flowId} stage read-back returned no stages after placing ${stageInserts.length}`);
  for (const expected of stageInserts) {
    const matches = saved.filter(stage => stringValue(stage.stageId || stage.stage_id) === expected.stageId);
    if (matches.length !== 1) throw new Error(`Flow ${flowId} stage "${expected.label}" (${expected.stageId}) was not uniquely present in ProcessFlow read-back`);
    const savedStage = matches[0];
    if (expected.label !== undefined && stringValue(savedStage.label) !== expected.label) throw new Error(`Flow ${flowId} stage ${expected.stageId} label did not match the requested "${expected.label}"`);
    if (expected.order !== undefined && String(savedStage.order) !== String(expected.order)) throw new Error(`Flow ${flowId} stage ${expected.stageId} order did not match the requested ${expected.order}`);
    if (expected.componentIndexes !== undefined) {
      const savedIndexes = (Array.isArray(savedStage.componentIndexes) ? savedStage.componentIndexes : []).map(String).sort();
      const expectedIndexes = expected.componentIndexes.map(String).sort();
      if (JSON.stringify(savedIndexes) !== JSON.stringify(expectedIndexes)) {
        throw new Error(`Flow ${flowId} stage ${expected.stageId} placement did not match the requested componentIndexes`);
      }
    }
  }
}

/**
 * Flow-variable inserts are accepted by the provider even when it drops them:
 * the GraphQL call returns SUCCESS with an empty list and the mutation reports
 * no error. Verify the read-back after every write that inserts variables.
 */
function assertFlowVariablesReadback(processflow, expected, flowId, { created = false } = {}) {
  if (!expected.length) return;
  const subject = created ? `Created flow ${flowId}` : `Flow ${flowId}`;
  const savedVariables = processflow.flowVariables || [];
  if (!Array.isArray(savedVariables)) throw new Error(`${subject} flow-variable read-back was not a list`);
  for (const exp of expected) {
    const matches = savedVariables.filter(v => stringValue(v?.name) === exp.name);
    if (matches.length !== 1) throw new Error(`${subject} did not persist flow variable "${exp.name}" in ProcessFlow read-back`);
    const saved = matches[0];
    if (stringValue(saved.type) && stringValue(saved.type) !== exp.type) throw new Error(`${subject} flow variable "${exp.name}" type did not match the requested ${exp.type}`);
    if (stringValue(saved.label) && stringValue(saved.label) !== exp.label) throw new Error(`${subject} flow variable "${exp.name}" label did not match the requested ${exp.label}`);
  }
}

function verifyCreatedFlowReadback({ flowId, processflow, trigger, triggerCondition, insertedTrigger, actionInstances, inserted, inputInserts = [], outputInserts = [], flowVariableInserts = [] }) {
  const returnedFlowId = stringValue(processflow.flowId || processflow.flow_id || processflow.sysId || processflow.sys_id);
  if (returnedFlowId && returnedFlowId !== flowId) throw new Error(`ProcessFlow read-back returned a different flow ID (${returnedFlowId})`);

  if (trigger) {
    const triggers = findArray(processflow, 'triggerInstances');
    if (triggers.length !== 1) throw new Error(`ProcessFlow read-back returned ${triggers.length} trigger instances; expected one`);
    const savedTrigger = triggers[0];
    const savedTriggerId = findId(savedTrigger, ['sysId', 'sys_id', 'id', 'triggerId']);
    const insertedTriggerId = findId(insertedTrigger || {}, ['sysId', 'sys_id', 'id']);
    if (!insertedTriggerId) throw new Error('Flow trigger insert did not return a trigger identity');
    if (savedTriggerId !== insertedTriggerId) throw new Error('Created trigger identity was not preserved in ProcessFlow read-back');
    if (stringValue(savedTrigger.triggerDefinitionId || savedTrigger.trigger_definition_id) !== trigger.triggerDefinitionId) {
      throw new Error(`Created trigger definition did not match the requested ${trigger.triggerDefinitionId}`);
    }
    if (trigger.publishedVersion) {
      const savedPublishedVersion = stringValue(savedTrigger.publishedVersion || savedTrigger.published_version);
      if (savedPublishedVersion && savedPublishedVersion !== trigger.publishedVersion) {
        throw new Error(`Created trigger publishedVersion did not match the requested ${trigger.publishedVersion}`);
      }
    }
    if (stringValue(savedTrigger.type) !== trigger.type) throw new Error(`Created trigger type did not match the requested ${trigger.type}`);
    const savedTriggerInputs = inputList(savedTrigger);
    for (const expected of trigger.inputs) {
      const actual = savedTriggerInputs.find(input => input.name === expected.name);
      if (!actual || inputRawValue(actual) !== inputRawValue(expected)) throw new Error(`Created trigger ${expected.name} did not match the requested value in ProcessFlow read-back`);
    }
    if (triggerCondition) assertTriggerCondition(savedTrigger.metadata, triggerCondition, 'Created trigger');
  }

  const savedActions = findExistingActions(processflow);
  if (savedActions.length !== actionInstances.length) throw new Error(`ProcessFlow read-back returned ${savedActions.length} Actions; expected ${actionInstances.length}`);
  const insertedByUiId = new Map(inserted.map(action => [stringValue(action.uiUniqueIdentifier || action.ui_unique_identifier), action]));
  for (const expected of actionInstances) {
    const insertedAction = insertedByUiId.get(expected.uiUniqueIdentifier);
    if (!insertedAction) throw new Error(`Created Action ${expected.uiUniqueIdentifier} was not returned by the GraphQL mutation`);
    const savedMatches = savedActions.filter(action => stringValue(action.uiUniqueIdentifier || action.ui_unique_identifier) === expected.uiUniqueIdentifier);
    if (savedMatches.length !== 1) throw new Error(`Created Action ${expected.uiUniqueIdentifier} was not uniquely present in ProcessFlow read-back`);
    const savedAction = savedMatches[0];
    const insertedId = findId(insertedAction, ['sysId', 'sys_id', 'id']);
    const savedId = findId(savedAction, ['sysId', 'sys_id', 'id']);
    if (!insertedId || savedId !== insertedId) throw new Error(`Created Action ${expected.uiUniqueIdentifier} identity did not match the GraphQL mutation read-back`);
    if (actionTypeIdOf(savedAction) !== expected.actionTypeSysId) throw new Error(`Created Action ${expected.uiUniqueIdentifier} type did not match the requested Action`);
    if (String(savedAction.order) !== String(expected.order)) throw new Error(`Created Action ${expected.uiUniqueIdentifier} order did not match the requested order`);
    const savedInputs = inputList(savedAction);
    if (savedInputs.length !== expected.inputs.length) throw new Error(`Created Action ${expected.uiUniqueIdentifier} input count did not match the installed schema`);
    for (const expectedInput of expected.inputs) {
      const actualInput = savedInputs.find(input => input.name === expectedInput.name);
      if (!actualInput || !isDeepStrictEqual(inputRawValue(actualInput), inputRawValue(expectedInput))) throw new Error(`Created Action ${expected.uiUniqueIdentifier} input ${expectedInput.name} did not match the requested value`);
    }
  }
  if (inputInserts.length) {
    const savedInputs = processflow.inputs || processflow.flowInputs || [];
    for (const expected of inputInserts) {
      if (!savedInputs.some(inp => stringValue(inp?.name) === expected.name)) {
        throw new Error(`Created Subflow ${flowId} did not persist input "${expected.name}" in ProcessFlow read-back`);
      }
    }
  }
  if (outputInserts.length) {
    const savedOutputs = processflow.outputs || processflow.flowOutputs || [];
    for (const expected of outputInserts) {
      if (!savedOutputs.some(out => stringValue(out?.name) === expected.name)) {
        throw new Error(`Created Subflow ${flowId} did not persist output "${expected.name}" in ProcessFlow read-back`);
      }
    }
  }
  if (flowVariableInserts.length) {
    assertFlowVariablesReadback(processflow, flowVariableInserts, flowId, { created: true });
  }
}

export async function resolveTriggerDefinition(sdk, type) {
  if (!SUPPORTED_TRIGGER_TYPES.has(String(type))) throw new Error(`Unsupported trigger.type "${type}"`);
  const rows = await sdk.list(TRIGGER_DEFINITION_TABLE, new URLSearchParams({
    sysparm_query: `type=${type}^active=true`,
    sysparm_limit: '5',
    sysparm_display_value: 'all',
    sysparm_fields: 'sys_id,name,type,active,category',
  }));
  if (rows.length !== 1) throw new Error(rows.length === 0
    ? `Trigger definition not found or inactive: ${type}`
    : `Trigger definition is ambiguous: ${type}`);
  const row = rows[0];
  return {
    sysId: idValue(row.sys_id || row.sysId),
    name: stringValue(row.name),
    type: stringValue(row.type),
    // The definition's category display name is what the trigger instance stores
    // as triggerType ("Record", "Scheduled", "Application"). The raw value is the
    // category sys_id, so take the display value when the API returned one.
    triggerType: categoryDisplay(row.category),
  };
}

function categoryDisplay(value) {
  if (value && typeof value === 'object') return stringValue(value.display_value ?? value.value);
  return stringValue(value);
}

export async function resolveTriggerTemplate(sdk, instance, templateIdentifier) {
  const template = await readFlowTrigger(sdk, instance, templateIdentifier);
  const sysId = stringValue(template?.id);
  const publishedVersion = stringValue(template?.publishedTriggerId);
  const type = stringValue(template?.type);
  if (!sysId) throw new Error(`Trigger template "${templateIdentifier}" did not return an id`);
  if (!publishedVersion) {
    throw new Error(`Trigger template "${templateIdentifier}" is not published (missing publishedTriggerId); publish it first with "jsn flows triggers publish"`);
  }
  if (!type) throw new Error(`Trigger template "${templateIdentifier}" did not return a base trigger type`);
  const triggerType = categoryDisplay(template.triggerType || template.category)
    || (type.startsWith('record_') ? 'Record' : '');
  return {
    sysId,
    name: stringValue(template.name || templateIdentifier),
    type,
    triggerType,
    publishedVersion,
    triggerDefinition: stringValue(template.triggerDefinition || ''),
    triggerValues: Array.isArray(template.triggerValues) ? template.triggerValues : [],
    isTemplate: true,
  };
}

function buildTemplateTriggerInputs(triggerValues = [], overrides = {}) {
  return triggerValues.map((entry, idx) => {
    const name = stringValue(entry.name);
    const hasOverride = Object.prototype.hasOwnProperty.call(overrides, name);
    const rawVal = hasOverride ? String(overrides[name] ?? '') : (entry.value?.value ?? entry.value ?? '');
    const rawDisplay = hasOverride ? String(overrides[name] ?? '') : (entry.displayValue?.value ?? entry.displayValue ?? rawVal);
    return {
      name,
      value: wrappedValue(String(rawVal)),
      displayValue: wrappedValue(String(rawDisplay)),
      displayField: stringValue(entry.displayField || ''),
      scriptActive: Boolean(entry.scriptActive),
      label: stringValue(entry.label || name),
      internalType: stringValue(entry.internalType || entry.type || 'string'),
      fromTemplate: true,
      order: entry.order ?? idx + 1,
      valueSysId: stringValue(entry.valueSysId || ''),
      mandatory: entry.mandatory === true,
      ...(entry.parameter ? { parameter: entry.parameter } : {}),
    };
  });
}

/**
 * Build the triggerInstances.insert payload from the definition's own declared
 * inputs. `manifest.trigger.table` / `.condition` are shortcuts onto whichever
 * declared input carries them; everything else goes through `trigger.inputs`.
 */
export async function buildCreateTrigger(sdk, flowId, manifest, definition, options = {}) {
  if (definition?.isTemplate) {
    const overrides = { ...(manifest.trigger.inputs || {}) };
    if (manifest.trigger.table !== undefined) overrides[tableInputFor(definition.triggerValues)?.name ?? 'table'] = manifest.trigger.table;
    if (manifest.trigger.condition !== undefined) overrides[conditionInputFor(definition.triggerValues)?.name ?? 'condition'] = manifest.trigger.condition;
    const names = definition.triggerValues.map(input => stringValue(input.name));
    const absent = Object.keys(overrides).filter(name => !names.includes(name));
    if (absent.length) throw new Error(`Trigger template "${definition.name}" has no input ${absent.join(', ')}; it has ${names.join(', ') || 'none'}. No content write attempted.`);
    return buildTriggerInstance({
      flowId,
      definition,
      triggerType: definition.triggerType,
      publishedVersion: definition.publishedVersion,
      metadata: DEFAULT_TRIGGER_METADATA,
      inputs: buildTemplateTriggerInputs(definition.triggerValues, overrides),
    });
  }
  const declared = await readTriggerInputDefinitions(sdk, definition.sysId);
  if (!declared.length && options.requireInputs === true) throw new Error(`Trigger definition ${definition.type} declares no inputs`);
  const tableInput = tableInputFor(declared);
  const conditionInput = conditionInputFor(declared);
  const supplied = { ...(manifest.trigger.inputs || {}) };

  if (manifest.trigger.table !== undefined) {
    if (!tableInput) throw new Error(`Trigger ${definition.type} does not declare a table input`);
    supplied[tableInput.name] = manifest.trigger.table;
  }
  if (manifest.trigger.condition !== undefined) {
    if (!conditionInput) throw new Error(`Trigger ${definition.type} does not declare a condition input`);
    supplied[conditionInput.name] = manifest.trigger.condition;
  }
  let descriptor = null;
  if (tableInput && supplied[tableInput.name]) {
    descriptor = options.readTableDescriptor
      ? await options.readTableDescriptor(supplied[tableInput.name])
      : await readTableDescriptor(sdk, supplied[tableInput.name]);
  }

  return buildTriggerInstance({
    flowId,
    definition,
    triggerType: definition.triggerType,
    metadata: DEFAULT_TRIGGER_METADATA,
    inputs: buildTriggerInputs(declared, supplied, descriptor),
  });
}

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function inputList(component) {
  return component?.inputs || component?.inputValues || [];
}

function inputRawValue(input) {
  return input?.value?.value ?? input?.value ?? input?.displayValue?.value ?? input?.displayValue ?? null;
}

function wrappedValue(value) {
  return { schemaless: false, schemalessValue: '', value };
}

function maskInputValue(input) {
  const copy = clone(input);
  for (const field of ['value', 'displayValue']) {
    if (copy[field] && typeof copy[field] === 'object' && Object.hasOwn(copy[field], 'value')) copy[field].value = null;
    else if (Object.hasOwn(copy, field)) copy[field] = null;
  }
  return copy;
}

function buildActionUpdate(existing, requested, index) {
  const existingByName = new Map(inputList(existing).map(input => [stringValue(input?.name), input]));
  for (const name of Object.keys(requested.inputs)) {
    if (!existingByName.has(name)) throw new Error(`Update action ${index + 1} input "${name}" is not present in the saved flow; refusing to add an input`);
  }
  const uiUniqueIdentifier = stringValue(existing.uiUniqueIdentifier || existing.ui_unique_identifier);
  if (!uiUniqueIdentifier) throw new Error(`Update action ${index + 1} has no saved uiUniqueIdentifier`);
  return {
    uiUniqueIdentifier,
    type: 'action',
    ...(Object.keys(requested.inputs).length ? { inputs: Object.entries(requested.inputs).map(([name, value]) => {
      const normalized = normalizeActionInputValue(value ?? '', existingByName.get(name), requested.type || `action ${index + 1}`);
      return { name, value: wrappedValue(normalized) };
    }) } : {}),
  };
}

function findExistingActions(definition) {
  const actionInstances = findArray(definition, 'actionInstances');
  return actionInstances.length ? actionInstances : findArray(definition, 'actions');
}

function findExistingSubflows(definition) {
  const subFlowInstances = findArray(definition, 'subFlowInstances');
  return subFlowInstances.length ? subFlowInstances : findArray(definition, 'subflows');
}

async function resolveSubflowDefinition(sdk, instance, identifier, scope) {
  const raw = String(identifier || '').trim();
  if (!raw) throw new Error('Subflow identifier must not be empty');
  assertSafeExactMatch(raw);
  const query = isSysId(raw) ? `sys_id=${raw}` : `name=${raw}^type=subflow`;
  const records = await sdk.list('sys_hub_flow', new URLSearchParams({
    sysparm_query: query,
    sysparm_limit: '2',
    sysparm_display_value: 'all',
    sysparm_fields: 'sys_id,name,type,status,active,master_snapshot,latest_snapshot,sys_scope,scope',
  }));
  if (!records.length) throw new Error(`Subflow "${raw}" was not found`);
  if (records.length > 1) throw new Error(`Subflow "${raw}" matched multiple records; specify its exact sys_id`);
  const record = records[0];
  if (stringValue(record.type).toLowerCase() !== 'subflow') {
    throw new Error(`Record "${raw}" is a ${stringValue(record.type) || 'non-subflow'}, not a subflow`);
  }
  const sysId = stringValue(record.sys_id);
  const subflowSysId = stringValue(record.master_snapshot) || sysId;
  const subflowScope = stringValue(record.sys_scope) || stringValue(record.scope) || scope;
  const definition = await readProcessFlow(sdk, instance, sysId, subflowScope);
  const schema = Array.isArray(definition.flowInputs) ? definition.flowInputs : (Array.isArray(definition.inputs) ? definition.inputs : []);
  return {
    id: sysId,
    subflowSysId,
    name: stringValue(record.name) || raw,
    schema,
    definition,
  };
}

function validateSubflowsManifest(manifest, { update = false, resolved = true } = {}) {
  if (manifest.subflows !== undefined && manifest.subFlows !== undefined) {
    throw new Error('Specify subflows or subFlows, not both');
  }
  const raw = manifest.subflows ?? manifest.subFlows;
  if (raw === undefined) return;
  if (!Array.isArray(raw)) throw new Error('Flow subflows must be an array');
  const allowedKeys = new Set(['subflow', 'subflowSysId', 'inputs', 'order', 'parent', 'parentOrder', 'parentUiId', 'comment', 'waitForCompletion', 'insert']);
  for (const [index, sf] of raw.entries()) {
    const where = `${update ? 'Update subflow' : 'Subflow'} ${index + 1}`;
    if (!sf || typeof sf !== 'object' || Array.isArray(sf)) throw new Error(`${where} must be an object`);
    for (const key of Object.keys(sf)) if (!allowedKeys.has(key)) throw new Error(`${where} field "${key}" is unsupported`);
    const target = sf.subflow ?? sf.subflowSysId;
    if (!(target === undefined && !resolved && sf.order !== undefined) && (typeof target !== 'string' || !target.trim())) throw new Error(`${where} requires subflow (name or sys_id)`);
    if (sf.order !== undefined && (!Number.isInteger(sf.order) || sf.order < 1)) throw new Error(`${where} order must be a positive integer`);
    if (update && resolved && sf.order === undefined) throw new Error(`${where} requires a positive integer order`);
    if (sf.insert !== undefined && typeof sf.insert !== 'boolean') throw new Error(`${where} insert must be a boolean`);
    if (sf.insert === true && !update) throw new Error(`${where} insert applies to a flow update, not creation; creation orders steps directly`);
    if (sf.inputs !== undefined && (!sf.inputs || typeof sf.inputs !== 'object' || Array.isArray(sf.inputs))) throw new Error(`${where} inputs must be an object`);
    if (sf.comment !== undefined && typeof sf.comment !== 'string') throw new Error(`${where} comment must be a string`);
    if (sf.waitForCompletion !== undefined && typeof sf.waitForCompletion !== 'boolean') throw new Error(`${where} waitForCompletion must be a boolean`);
    for (const key of ['parent', 'parentOrder', 'parentUiId']) {
      if (sf[key] !== undefined && !((typeof sf[key] === 'string' && sf[key].trim()) || (Number.isInteger(sf[key]) && sf[key] > 0))) {
        throw new Error(`Malformed subflow ${key}`);
      }
    }
  }
}

async function resolveExistingAction(sdk, actions, requested, index) {
  const requestedOrder = String(requested.order);
  const atOrder = actions.filter(action => String(action.order ?? '') === requestedOrder || String(action.order ?? '').endsWith(`➛${requestedOrder}`));
  if (atOrder.length !== 1) throw new Error(`Update action ${index + 1} matched ${atOrder.length} Action instances at order ${requested.order}`);
  const [action] = atOrder;
  const typeId = idValue(action.actionTypeSysId || action.action_type_sys_id || action.actionType?.sys_id || action.actionType?.sysId || action.actionType?.id);
  const names = [action.actionType?.name, action.actionTypeName, action.name, action.internalName, action.actionType?.internalName, typeId].map(name => stringValue(name).toLowerCase());
  if (names.includes(requested.type.toLowerCase())) return action;
  // The saved step does not carry the name given, so ask the instance. A published flow binds its
  // action instances to the action type's latest_snapshot; drafts use the definition row's sys_id.
  const actionType = await resolveActionType(sdk, requested.type);
  if ([actionType.id, actionType.snapshotId].includes(typeId)) return action;
  const listed = actions.map(step => `${step.order} ${stringValue(step.name || step.actionType?.name)}`).join(', ');
  throw new Error(`Update action ${index + 1} says order ${requested.order} is ${requested.type}, but it is ${stringValue(action.name || action.actionType?.name) || typeId}. The flow's actions are ${listed}. Leave out type to change the step at that order. No content write attempted.`);
}

function validateLogicManifest(manifest, { resolved = true } = {}) {
  if (manifest.logic !== undefined && manifest.flowLogics !== undefined) throw new Error('Specify logic or flowLogics, not both');
  const logics = manifest.logic ?? manifest.flowLogics;
  if (logics === undefined) return;
  if (!Array.isArray(logics)) throw new Error('Flow logic must be an array');
  const orders = new Set();
  for (const l of logics) {
    if (!l || typeof l !== 'object' || Array.isArray(l)) throw new Error('Flow logic must be an object');
    for (const key of Object.keys(l)) if (!['order', 'type', 'name', 'parent', 'parentOrder', 'parentUiId', 'connectedTo', 'connectedToOrder', 'condition', 'condition_name', 'conditionName', 'label', 'values', 'inputs'].includes(key)) throw new Error(`Unsupported logic field ${key}; caller identities are not accepted`);
    const typeless = !resolved && l.order !== undefined && l.type === undefined && l.name === undefined;
    if (!(l.order === undefined && !resolved) && (!Number.isInteger(l.order) || l.order < 1 || orders.has(l.order))) throw new Error('Logic order must be a unique positive integer');
    orders.add(l.order);
    if (l.type !== undefined && l.name !== undefined && String(l.type).toLowerCase().trim() !== String(l.name).toLowerCase().trim()) throw new Error('Conflicting logic type/name aliases');
    if (!typeless && !FLOW_LOGIC_DEFINITIONS[String(l.type || l.name || '').toLowerCase().trim()]) throw new Error('Unsupported flow logic type');
    const logicType = String(l.type || l.name).toLowerCase().trim();
    const labels = ['condition_name', 'conditionName', 'label'].filter(k => l[k] !== undefined);
    if (labels.some(k => typeof l[k] !== 'string') || new Set(labels.map(k => l[k])).size > 1) throw new Error('Conflicting or malformed condition label aliases');
    if (!typeless && !['if', 'else if', 'do the following until'].includes(logicType) && (l.condition !== undefined || labels.length)) throw new Error('Condition fields are supported only on If, Else If, and Do the following until');
    if (!typeless && l.values !== undefined && !['set flow variables', 'assign subflow outputs'].includes(logicType)) throw new Error('Assignment values are supported only on Set Flow Variables and Assign Subflow Outputs');
    if (l.values && Object.values(l.values).some(v => typeof v !== 'string')) throw new Error('Assignment values must be strings (literal or supported pill reference)');
    if (l.inputs !== undefined && (!l.inputs || typeof l.inputs !== 'object' || Array.isArray(l.inputs))) throw new Error('Logic inputs must be an object');
    if (l.inputs && Object.values(l.inputs).some(v => v !== null && !['string', 'number', 'boolean'].includes(typeof v))) throw new Error('Logic input values must be scalar (string, number, or boolean)');
    if (l.inputs?.condition !== undefined && l.condition !== undefined) {
      const inputCond = l.inputs.condition === null ? '' : String(l.inputs.condition);
      if (inputCond !== l.condition) throw new Error('Conflicting condition and inputs.condition values');
    }
    if (l.inputs?.condition_name !== undefined && labels.length) {
      const inputLabel = l.inputs.condition_name === null ? '' : String(l.inputs.condition_name);
      if (inputLabel !== l[labels[0]]) throw new Error('Conflicting condition label and inputs.condition_name values');
    }
    if (resolved && (manifest.errorHandling !== undefined || manifest.errorHandler !== undefined) && ['top level try', 'top level catch'].includes(logicType)) throw new Error('Explicit top-level error blocks conflict with errorHandling');
    if (l.condition !== undefined && typeof l.condition !== 'string') throw new Error('Logic condition must be a string');
    if (l.values !== undefined && (!l.values || typeof l.values !== 'object' || Array.isArray(l.values))) throw new Error('Logic values must be an object');
    for (const key of ['parent', 'parentOrder', 'parentUiId', 'connectedTo', 'connectedToOrder']) if (l[key] !== undefined && !((typeof l[key] === 'string' && l[key].trim()) || (Number.isInteger(l[key]) && l[key] > 0))) throw new Error(`Malformed logic ${key}`);
  }
}

// Checked twice: for shape before anything is read, then with `resolved` once the
// manifest is reduced to its differences and every entry names its order and type.
export function validateFlowUpdateManifest(manifest, { resolved = false } = {}) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('Flow update manifest must be a JSON object');
  const allowed = new Set(['name', 'description', 'type', 'runAs', 'scope', 'trigger', 'actions', 'subflows', 'subFlows', 'stages', 'stageTemplate', 'stageSet', 'flowVariables', 'variables', 'flowLogics', 'logic', 'deleteSteps', 'delete', 'deleteOrders', 'errorHandling', 'errorHandler', 'inputs', 'outputs', 'deleteInputs', 'deleteOutputs']);
  for (const key of Object.keys(manifest)) if (!allowed.has(key)) throw new Error(`Flow update field "${key}" is unsupported; editable: trigger, action inputs, action inserts, subflows, step deletes, flow variables, flow logic, subflow inputs/outputs, stage placement`);
  for (const field of ['inputs', 'outputs']) {
    if (manifest[field] !== undefined) {
      if (!Array.isArray(manifest[field])) throw new Error(`Flow update ${field} must be an array`);
      for (const [idx, item] of manifest[field].entries()) {
        if (!item || typeof item !== 'object' || Array.isArray(item) || !String(item.name || '').trim()) {
          throw new Error(`Flow update ${field} entry ${idx + 1} requires a non-empty name`);
        }
      }
    }
  }
  for (const field of ['deleteInputs', 'deleteOutputs']) {
    if (manifest[field] !== undefined) {
      const items = Array.isArray(manifest[field]) ? manifest[field] : [manifest[field]];
      if (items.length === 0 || items.some(item => typeof item !== 'string' || !item.trim())) {
        throw new Error(`Flow update ${field} must be a non-empty string or array of non-empty strings`);
      }
    }
  }
  validateLogicManifest(manifest, { resolved });
  validateSubflowsManifest(manifest, { update: true, resolved });
  validateFlowVariables(manifest);
  // Insertion renumbers the existing steps it shifts, so mixing it with other
  // order-addressed edits would make the target of every other entry ambiguous.
  // Keep the operation self-contained and deterministic.
  const subflowEntries = Array.isArray(manifest.subflows) ? manifest.subflows : (Array.isArray(manifest.subFlows) ? manifest.subFlows : []);
  const insertingSubflow = subflowEntries.filter(entry => entry && entry.insert === true);
  if (insertingSubflow.length > 1) throw new Error('A flow update may insert one subflow in the middle of the flow at a time; split multiple insertions into separate updates so each shift is unambiguous');
  if (insertingSubflow.length && resolved) {
    // Every other entry in the same array is order-addressed against the
    // pre-shift layout, so its target would move under it during planning. The
    // stale order mapping cannot be detected after the write, so refuse now.
    const otherSubflows = subflowEntries.filter(entry => entry && entry.insert !== true);
    if (otherSubflows.length) throw new Error(`A subflow insertion shifts existing step orders and cannot be combined with another subflow entry in one manifest; send the insertion as its own update`);
    const conflicting = ['trigger', 'actions', 'flowLogics', 'logic', 'stages', 'stageTemplate', 'stageSet', 'errorHandling', 'errorHandler', 'inputs', 'outputs', 'deleteInputs', 'deleteOutputs', 'deleteSteps', 'delete', 'deleteOrders', 'flowVariables', 'variables']
      .filter(key => manifest[key] !== undefined);
    if (conflicting.length) throw new Error(`A subflow insertion shifts existing step orders and cannot be combined with ${conflicting.join(', ')} in one manifest; send the insertion as its own update`);
  }
  if (manifest.scope !== undefined && !String(manifest.scope).trim()) throw new Error('Flow update scope must not be empty');
  if (manifest.trigger !== undefined) {
    if (!manifest.trigger || typeof manifest.trigger !== 'object' || Array.isArray(manifest.trigger)) throw new Error('Flow update trigger must be an object');
    for (const key of Object.keys(manifest.trigger)) if (!['type', 'table', 'condition', 'inputs'].includes(key)) throw new Error(`Flow update trigger field "${key}" is unsupported`);
    if (resolved && manifest.trigger.type !== undefined && !SUPPORTED_TRIGGER_TYPES.has(String(manifest.trigger.type))) {
      throw new Error(`Unsupported trigger.type "${manifest.trigger.type}" in a flow update; supported families are ${[...SUPPORTED_TRIGGER_TYPES].join(', ')}`);
    }
    if (manifest.trigger.table !== undefined && (typeof manifest.trigger.table !== 'string' || !manifest.trigger.table.trim())) throw new Error('Flow update trigger table must be a non-empty string');
    if (manifest.trigger.condition !== undefined && typeof manifest.trigger.condition !== 'string') throw new Error('Flow update trigger condition must be a string');
    if (manifest.trigger.inputs !== undefined) {
      if (!manifest.trigger.inputs || typeof manifest.trigger.inputs !== 'object' || Array.isArray(manifest.trigger.inputs)) throw new Error('Flow update trigger inputs must be an object');
      if (Object.keys(manifest.trigger.inputs).length === 0) throw new Error('Flow update trigger inputs must contain at least one declared input');
      if (Object.values(manifest.trigger.inputs).some(v => v !== null && !['string', 'number', 'boolean'].includes(typeof v))) throw new Error('Flow update trigger input values must be scalar (string, number, or boolean)');
      const conditionKeys = Object.keys(manifest.trigger.inputs).filter(key => CONDITION_INPUT_NAMES.includes(key));
      if (manifest.trigger.condition !== undefined && conditionKeys.length) {
        throw new Error(`Specify the trigger condition either as trigger.condition or trigger.inputs.${conditionKeys[0]}, not both`);
      }
      if (Object.prototype.hasOwnProperty.call(manifest.trigger.inputs, 'condition')) {
        if (typeof manifest.trigger.inputs.condition !== 'string') throw new Error('Flow update trigger.inputs.condition must be a string');
      }
    }
    if (resolved && manifest.trigger.table === undefined && manifest.trigger.condition === undefined && manifest.trigger.inputs === undefined) throw new Error('Flow update trigger must specify table, condition and/or inputs');
  }
  if (manifest.actions !== undefined) {
    if (!Array.isArray(manifest.actions)) throw new Error('Flow update actions must be an array');
    for (const [index, action] of manifest.actions.entries()) {
      if (!action || typeof action !== 'object' || Array.isArray(action)) throw new Error(`Update action ${index + 1} must be an object`);
      for (const key of Object.keys(action)) if (!['order', 'type', 'inputs', 'parent', 'parentOrder', 'parentUiId'].includes(key)) throw new Error(`Update action ${index + 1} field "${key}" is unsupported; caller-supplied identities are not accepted`);
      for (const key of ['parent', 'parentOrder', 'parentUiId']) if (action[key] !== undefined && !((typeof action[key] === 'string' && action[key].trim()) || (Number.isInteger(action[key]) && action[key] > 0))) throw new Error(`Malformed action ${key}`);
      if (action.order !== undefined && (!Number.isInteger(action.order) || action.order < 1)) throw new Error(`Update action ${index + 1} order must be a positive integer`);
      if (action.order === undefined && !String(action.type || '').trim()) throw new Error(`Update action ${index + 1} needs the order of the step, or its name as type`);
      if (action.type !== undefined && (typeof action.type !== 'string' || !action.type.trim())) throw new Error(`Update action ${index + 1} type must be a non-empty string`);
      if (action.inputs !== undefined && (!action.inputs || typeof action.inputs !== 'object' || Array.isArray(action.inputs))) throw new Error(`Update action ${index + 1} inputs must be an object`);
    }
  }
  if (manifest.trigger === undefined && manifest.actions === undefined && manifest.subflows === undefined && manifest.subFlows === undefined && manifest.stages === undefined && manifest.stageTemplate === undefined && manifest.stageSet === undefined && manifest.flowVariables === undefined && manifest.variables === undefined && manifest.flowLogics === undefined && manifest.logic === undefined && manifest.deleteSteps === undefined && manifest.delete === undefined && manifest.deleteOrders === undefined && manifest.errorHandling === undefined && manifest.errorHandler === undefined && manifest.inputs === undefined && manifest.outputs === undefined && manifest.deleteInputs === undefined && manifest.deleteOutputs === undefined) throw new Error('Flow update manifest must specify trigger, actions, subflows and/or stages');
  if (manifest.stages !== undefined) validateStages(manifest.stages, { update: true });
  if (manifest.errorHandling !== undefined && manifest.errorHandler !== undefined) throw new Error('Specify errorHandling or errorHandler, not both');
  // Accepting the key without checking its shape would still insert the Try and
  // Catch blocks while silently dropping a malformed action list.
  for (const key of ['errorHandling', 'errorHandler']) {
    if (manifest[key] !== undefined) validateErrorHandling(manifest[key]);
  }
  for (const key of ['stageTemplate', 'stageSet']) {
    if (manifest[key] === undefined) continue;
    if (typeof manifest[key] !== 'string' || !manifest[key].trim()) throw new Error(`Flow update ${key} must be a non-empty string`);
  }
  if (manifest.stages !== undefined && (manifest.stageTemplate !== undefined || manifest.stageSet !== undefined)) {
    throw new Error('Flow update takes stages or a stage template, not both; rename the stage entries to change them');
  }
  return manifest;
}

function readFlowRecord(sdk, identifier) {
  const exactIdentifier = String(identifier ?? '');
  if (!exactIdentifier) throw new Error('Flow identifier must be an exact sys_id or name');
  assertSafeExactMatch(exactIdentifier);
  const query = isSysId(exactIdentifier) ? `sys_id=${exactIdentifier}` : `name=${exactIdentifier}`;
  return sdk.list('sys_hub_flow', new URLSearchParams({ sysparm_query: query, sysparm_limit: '2', sysparm_display_value: 'all', sysparm_fields: FLOW_RECORD_FIELDS }));
}

// A flow is editable either as an inactive Draft (working definition only) or as
// a published/active flow whose definition reports write access. `draft` is the
// only state that skips the provider write-permission check: a published flow is
// not inherently unwritable, and the decision belongs to the provider.
export function flowLifecycleState(flow) {
  const active = stringValue(flow.active).toLowerCase() === 'true';
  const status = stringValue(flow.status).toLowerCase();
  return { active, status: status || 'unknown', draft: !active && status === 'draft' };
}

function describeState(lifecycle) {
  const parts = [lifecycle.active ? 'active' : 'inactive'];
  if (lifecycle.status && lifecycle.status !== 'unknown') parts.push(`status=${lifecycle.status}`);
  return parts.join(', ');
}

async function resolveFlowForUpdate(sdk, identifier) {
  const rows = await readFlowRecord(sdk, identifier);
  if (rows.length !== 1) throw new Error(rows.length === 0 ? `Flow not found: ${identifier}` : `Flow identifier is ambiguous: ${identifier}; exact target ID or unique name is required`);
  const flow = rows[0];
  const flowId = idValue(flow.sys_id);
  const flowName = stringValue(flow.name);
  if (flowId === PROTECTED_FLOW_ID || flowName === PROTECTED_FLOW_NAME) throw new Error(`Protected flow ${PROTECTED_FLOW_NAME} cannot be updated`);
  return { flow, flowId, flowName, lifecycle: flowLifecycleState(flow) };
}

// The ProcessFlow definition is the write contract for a published flow. A
// missing or false can_write means the provider will reject the content patch
// with "Insufficient access level for operation [write]", so refuse before any
// edit session exists and say which permission is missing.
function assertDefinitionWritable(flowId, scope, lifecycle, definition) {
  if (lifecycle.draft) return;
  const security = definition?.security;
  const canWrite = security && typeof security === 'object' ? security.can_write : undefined;
  if (canWrite === true) return;
  const reported = canWrite === false ? 'security.can_write=false' : 'no security.can_write';
  throw new Error(`Flow ${flowId} is ${describeState(lifecycle)} and its ProcessFlow definition reports ${reported}, so the provider would reject a content write with "Insufficient access level for operation [write]". This is a flow content-permission problem, not a published-flow limitation: no edit session, content write or Autosave was attempted. Use an account/scope with write access to the flow's application (${scope}) or edit the flow in Flow Designer as a user who can write it. Published snapshots were not touched.`);
}

function digestDefinition(definition) {
  return createHash('sha256').update(JSON.stringify(definition)).digest('hex');
}

// Runtime state of a published flow: the parent pointers that decide whether it
// runs, the frozen published definition read through its master snapshot id, and
// the version rows that a publish created. Autosave rows are excluded because
// every accepted edit adds exactly one design-time revision.
async function readFlowRuntime(sdk, instance, flowId, { scope, snapshotId }) {
  const records = await sdk.list('sys_hub_flow', new URLSearchParams({
    sysparm_query: `sys_id=${flowId}`,
    sysparm_limit: '1',
    sysparm_display_value: 'all',
    sysparm_fields: FLOW_RECORD_FIELDS,
  }));
  if (records.length !== 1) throw new Error(`Flow ${flowId} runtime read returned ${records.length} records; cannot verify published state`);
  const record = records[0];
  const pointers = {
    active: stringValue(record.active),
    status: stringValue(record.status),
    master_snapshot: stringValue(record.master_snapshot),
    latest_snapshot: stringValue(record.latest_snapshot),
    version_record: stringValue(record.version_record),
  };
  let publishedDefinition;
  if (snapshotId) {
    const response = await sdk.request(`${instance}${FLOW_ENDPOINT}/${encodeURIComponent(snapshotId)}?sysparm_transaction_scope=${encodeURIComponent(scope)}`, { method: 'GET' });
    const definition = findFlowData(response);
    if (!definition || typeof definition !== 'object') throw new Error(`Published snapshot ${snapshotId} for flow ${flowId} was unreadable; refusing to compare published runtime state`);
    publishedDefinition = { snapshot_id: snapshotId, digest: digestDefinition(definition) };
  } else {
    publishedDefinition = { snapshot_id: '', digest: '' };
  }
  const versionRows = await sdk.list('sys_hub_flow_version', new URLSearchParams({
    sysparm_query: `flow=${flowId}^ORDERBYDESCsys_updated_on`,
    sysparm_limit: '50',
    sysparm_display_value: 'all',
    sysparm_fields: 'sys_id,flow,type,sys_created_on',
  }));
  const versionRowsStable = versionRows
    .map(row => ({ sys_id: stringValue(row.sys_id), type: stringValue(row.type), created: stringValue(row.sys_created_on) }))
    .filter(row => row.type !== AUTOSAVE_VERSION_TYPE)
    .sort((left, right) => left.sys_id.localeCompare(right.sys_id));
  return { record: pointers, published_definition: publishedDefinition, version_rows: versionRowsStable };
}

// Published runtime must not move. Two parent fields do move by platform design
// when a published flow is saved: the record's status becomes a draft working
// copy and version_record points at the new Autosave. Those are accepted only in
// that exact shape (and reported), because the runtime gates are `active`, the
// frozen snapshot pointers and the published definition itself.
function runtimeDifferences(before, after, { autosaveVersionId, newVersionType } = {}) {
  const differences = [];
  const checkout = [];
  for (const field of ['active', 'master_snapshot', 'latest_snapshot']) {
    if (before.record[field] !== after.record[field]) differences.push({ field, before: before.record[field], after: after.record[field] });
  }
  if (before.record.status !== after.record.status) {
    const publishedToDraft = before.record.status === 'published' && after.record.status === 'draft';
    const entry = { field: 'status', before: before.record.status, after: after.record.status };
    if (publishedToDraft) checkout.push({ ...entry, reason: 'platform checkout: the published flow now has a draft working copy; the published snapshot still runs' });
    else differences.push(entry);
  }
  if (before.record.version_record !== after.record.version_record) {
    const entry = { field: 'version_record', before: before.record.version_record, after: after.record.version_record };
    if (autosaveVersionId && after.record.version_record === autosaveVersionId) checkout.push({ ...entry, reason: `pointer moved to this command's ${newVersionType || 'Autosave'} version` });
    else differences.push(entry);
  }
  if (before.published_definition.digest !== after.published_definition.digest) {
    differences.push({ field: 'published_definition', before: before.published_definition, after: after.published_definition });
  }
  if (JSON.stringify(before.version_rows) !== JSON.stringify(after.version_rows)) {
    differences.push({ field: 'published_version_rows', before: before.version_rows, after: after.version_rows });
  }
  return { differences, design_time_changes: checkout };
}

function updatedTrigger(flow, manifest, descriptor) {
  if (findArray(flow, 'triggerInstances').length !== 1) throw new Error('Saved flow must have exactly one trigger for trigger updates');
  const existing = clone(findArray(flow, 'triggerInstances')[0]);
  if (!existing) throw new Error('Saved flow has no trigger instance');
  const existingMetadata = parseMaybeJson(existing.metadata, null);
  if (existing.metadata && (!existingMetadata || typeof existingMetadata !== 'object' || Array.isArray(existingMetadata))) throw new Error('Saved record trigger metadata is unreadable; refusing to replace it');
  const existingFamily = triggerFamily(existing);
  // Changing the family is a replacement, not an edit: the provider has no
  // in-place transition between trigger definitions, so refuse before any
  // write instead of deleting and recreating the trigger the caller still has.
  if (manifest.trigger.type !== undefined && String(manifest.trigger.type) !== existingFamily) {
    throw new Error(`Trigger family "${manifest.trigger.type}" does not match the saved "${existingFamily || 'unknown'}" trigger; a family change would replace the trigger instance and is not supported. Edit inputs within the saved family, or create a new flow.`);
  }
  const inputs = clone(inputList(existing));
  const byName = new Map(inputs.map(input => [input.name, input]));
  const tableInput = tableInputFor(inputs);
  const conditionInput = conditionInputFor(inputs);
  const requestedNames = new Set();
  const applyValue = (input, value) => {
    // Creation stringifies every trigger input, and the instance stores the
    // scalar as a string. Normalize here too, otherwise a boolean or number in
    // an update is acknowledged but fails the post-write read-back comparison.
    const wrapped = wrappedValue(value === null ? '' : String(value));
    input.value = wrapped;
    input.displayValue = wrapped;
    requestedNames.add(input.name);
  };
  if (manifest.trigger.table !== undefined) {
    if (!tableInput) throw new Error(`Saved trigger family "${existingFamily || 'unknown'}" does not declare a table input; use "inputs" with one of its declared names`);
    tableInput.displayField = descriptor?.displayField || '';
    tableInput.displayValue = wrappedValue(descriptor?.label || manifest.trigger.table);
    tableInput.value = wrappedValue(manifest.trigger.table);
    requestedNames.add(tableInput.name);
  }
  if (manifest.trigger.condition !== undefined) {
    if (!conditionInput) throw new Error(`Saved trigger family "${existingFamily || 'unknown'}" does not declare a condition input; use "inputs" with one of its declared names`);
    applyValue(conditionInput, manifest.trigger.condition);
  }
  for (const [name, value] of Object.entries(manifest.trigger.inputs || {})) {
    const input = byName.get(name);
    if (!input) throw new Error(`Trigger input "${name}" is not part of the saved trigger; declared inputs: ${[...byName.keys()].join(', ') || '(none)'}`);
    applyValue(input, value);
  }
  // A condition written through the generic `inputs` map takes the same
  // instance-derived metadata path as the `condition` shortcut. Without this
  // the provider re-derives `query_parse` and the read-back sees metadata it
  // believes an omitted field changed, failing after the mutation.
  const conditionName = conditionInput?.name;
  const conditionInputs = manifest.trigger.inputs || {};
  const conditionChanged = manifest.trigger.condition !== undefined || Object.prototype.hasOwnProperty.call(conditionInputs, conditionName);
  const id = findId(existing, ['sysId', 'sys_id', 'id', 'triggerId']);
  if (!id) throw new Error('Saved record trigger has no usable identity');
  const changed = inputs.filter(input => requestedNames.has(input.name));
  const update = { id, inputs: changed.map(input => ({
    ...(input.id ? { id: input.id } : {}),
    name: input.name,
    displayField: input.displayField,
    scriptActive: input.scriptActive,
    ...(input.parameter ? { parameter: flowDesignParameter(input.parameter) } : {}),
    value: input.value,
    displayValue: input.displayValue,
  })) };
  const conditionMetadataDerived = conditionChanged && conditionName === 'condition';
  if (conditionMetadataDerived) {
    // The instance re-derives predicate metadata from the condition input; see
    // DEFAULT_TRIGGER_METADATA. The read-back check below still proves the
    // derived predicate matches what was asked for.
    update.metadata = DEFAULT_TRIGGER_METADATA;
  } else if (Object.prototype.hasOwnProperty.call(existing, 'metadata')) {
    update.metadata = typeof existing.metadata === 'string' ? existing.metadata : JSON.stringify(existing.metadata);
  }
  return {
    update,
    currentTable: tableInput ? inputRawValue(tableInput) : '',
    changedInputs: [...requestedNames],
    conditionInputName: conditionName,
    conditionChanged,
    inputs,
  };
}

function insertedActions(response) {
  let found = [];
  walk(response, object => {
    if (!found.length && object.actions?.inserts) found = object.actions.inserts;
  });
  return found;
}

function insertedTriggers(response) {
  let found = [];
  walk(response, object => {
    if (!found.length && object.triggerInstances?.inserts) found = object.triggerInstances.inserts;
  });
  return found;
}

async function reconcileAmbiguousCreate(sdk, manifest) {
  const params = new URLSearchParams({ sysparm_query: `name=${manifest.name}`, sysparm_limit: '2', sysparm_display_value: 'all', sysparm_fields: 'sys_id,name,active,status,scope' });
  const records = await sdk.list('sys_hub_flow', params);
  throw new Error(`Flow parent creation was ambiguous; reconciliation found ${records.length} flow(s) named "${manifest.name}". No retry was attempted.`);
}

async function mutationContext(label, readUpdateSet, snapshots, operation, capture) {
  const before = await readUpdateSet();
  const captureBefore = capture ? await capture(before) : undefined;
  try {
    const result = await operation();
    const after = await readUpdateSet();
    const captureAfter = capture ? await capture(after) : undefined;
    snapshots.push({ label, before, after, ...(capture ? { capture_before: captureBefore, capture_after: captureAfter } : {}) });
    return result;
  } catch (error) {
    let after;
    try { after = await readUpdateSet(); } catch (readError) { after = { unavailable: true, reason: readError.message }; }
    let captureAfter;
    if (capture) {
      try { captureAfter = await capture(after); } catch (readError) { captureAfter = unavailableCapture(`capture read failed: ${readError.message}`); }
    }
    snapshots.push({ label, before, after, ...(capture ? { capture_before: captureBefore, capture_after: captureAfter } : {}), error: error.message });
    throw error;
  }
}

function unavailableCapture(reason) {
  return { available: false, status: 'unavailable', reason };
}

// Reporting reads the persisted preference, but the provider captures into the
// session's effective selection. Reconcile the two before the first content
// write and carry the result into the payload so a save can never claim a set
// it did not use.
async function resolveCaptureContext(options, readUpdateSet) {
  if (!options.ensureCapture) return undefined;
  const intended = await readUpdateSet();
  return options.ensureCapture(intended);
}

async function addPostMutationCapture(snapshot, sdk, readUpdateSet, flowId) {
  const updateSet = await readUpdateSet();
  snapshot.after = updateSet;
  snapshot.capture_after = await readUpdateSetCapture(sdk, updateSet, flowId);
}

function capturePayloadText(row) {
  const raw = row?.payload ?? row?.xml;
  if (raw && typeof raw === 'object') return String(raw.value ?? raw.display_value ?? '');
  return raw == null ? '' : String(raw);
}

function classifyCaptureRows(rows, flowId, expectedVersionId) {
  if (!expectedVersionId) {
    return { matched: rows.filter(row => JSON.stringify(row).includes(flowId)), stale: [] };
  }
  const matched = [];
  const stale = [];
  const expectedName = `sys_hub_flow_${flowId}`;
  for (const row of rows) {
    const meta = extractFlowCaptureMeta(capturePayloadText(row));
    if (meta && meta.sysId === flowId && meta.versionRecord === expectedVersionId) {
      matched.push(row);
    } else if ((meta && meta.sysId === flowId) || stringValue(row?.name) === expectedName || JSON.stringify(row).includes(flowId)) {
      stale.push({ ...row, observed_version_record: meta?.versionRecord || null });
    }
  }
  return { matched, stale };
}

function formatDestinationSets(sets) {
  return sets.map(set => `${set.name || set.sys_id} (${set.sys_id})`).join(', ');
}

function buildCaptureDiagnosis({ status, updateSet, updateSetId, flowId, expectedVersionId, stale, elsewhere, error }) {
  const targetLabel = updateSet?.name || updateSetId;
  const destinations = elsewhere?.update_sets || [];
  const capNote = elsewhere?.truncated
    ? ` Cross-set search reached the ${elsewhere.limit}-record cap, so coverage is incomplete; inspect sys_update_xml directly before assuming no other set received this version.`
    : '';
  if (status === 'unavailable') {
    return `Content was saved${expectedVersionId ? ` (version ${expectedVersionId})` : ''}, but update-set capture verification failed while reading sys_update_xml for ${targetLabel}: ${error}. `
      + 'No save was replayed, no XML was moved, and the saved flow was kept intact; inspect sys_update_xml before exporting.';
  }
  if (status === 'misrouted') {
    const confirmed = destinations.filter(set => set.matches_saved_version);
    const staleVersions = [...new Set(stale.map(row => row.observed_version_record).filter(Boolean))];
    const staleNote = stale.length
      ? ` The intended set still holds a stale row pointing at version ${staleVersions.join(', ') || 'unknown'}.`
      : '';
    return `Content was saved (version ${expectedVersionId}), but its update XML was captured in `
      + `${formatDestinationSets(confirmed)} instead of ${targetLabel}.${staleNote} `
      + 'No save was replayed and no XML was moved or rolled back; inspect the destination set and update-set selection before exporting.';
  }
  if (status === 'stale') {
    const staleVersions = [...new Set(stale.map(row => row.observed_version_record).filter(Boolean))];
    const elsewhereNote = destinations.length
      ? ` ${destinations.reduce((sum, set) => sum + set.count, 0)} historical matching record(s) exist in ${formatDestinationSets(destinations)}; these do not prove this save was routed elsewhere.`
      : '';
    return `Content was saved (version ${expectedVersionId}), but ${targetLabel} still only contains stale update XML `
      + `pointing at version ${staleVersions.join(', ') || 'unknown'}.${elsewhereNote}${capNote} `
      + 'Capture can be asynchronous; re-check the intended set before completing or exporting it. No save was replayed and no XML was moved or rolled back.';
  }
  return destinations.length
    ? `Content was saved, but no update XML for this flow${expectedVersionId ? ` (version ${expectedVersionId})` : ''} is in ${targetLabel}. `
      + `${destinations.reduce((sum, set) => sum + set.count, 0)} matching record(s) are in `
      + `${formatDestinationSets(destinations)}. `
      + 'These may be historical captures and do not prove this save was routed elsewhere. '
      + `Capture can be asynchronous; re-check the intended set before completing or exporting it.${capNote}`
    : `Content was saved, but no update XML naming this flow${expectedVersionId ? ` (version ${expectedVersionId})` : ''} was found in ${targetLabel} `
      + `or by nameLIKE${flowId}. Capture may be absent or recorded under a different name; `
      + `inspect sys_update_xml for the flow sys_id before completing the set.${capNote}`;
}

export async function readUpdateSetCapture(sdk, updateSet, flowId, {
  locateElsewhere = false,
  versionId = '',
  capturePolls = 1,
  capturePollDelayMs = 0,
} = {}) {
  const updateSetId = idValue(updateSet?.sys_id || updateSet?.sysId);
  if (!updateSetId) return unavailableCapture('current update set has no selected sys_id (likely Default)');
  const expectedVersionId = idValue(versionId);
  const exactFlowId = idValue(flowId);
  const maxAttempts = Math.max(1, Number(capturePolls) || 1);
  const delayMs = Math.max(0, Number(capturePollDelayMs) || 0);
  const useExactArtifactQuery = Boolean(expectedVersionId && SAFE_EXACT_TOKEN_RE.test(exactFlowId));
  const query = useExactArtifactQuery ? `update_set=${updateSetId}^name=sys_hub_flow_${exactFlowId}` : `update_set=${updateSetId}`;
  const limit = useExactArtifactQuery ? '10' : '200';
  let stale = [];
  let elsewhere;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let rows;
    try {
      rows = await sdk.list('sys_update_xml', new URLSearchParams({
        sysparm_query: query,
        sysparm_limit: limit,
        sysparm_display_value: 'all',
        sysparm_fields: 'sys_id,name,type,action,target_name,update_set,update_guid,sys_updated_on,payload,xml',
      }));
    } catch (error) {
      return {
        available: false,
        status: 'unavailable',
        verification_failed: true,
        update_set: updateSet,
        ...(expectedVersionId ? { expected_version_id: expectedVersionId, verified_version: false, attempts: attempt + 1 } : {}),
        reason: error.message,
        ...(stale.length ? { stale_records: stale } : {}),
        ...(elsewhere ? { elsewhere } : {}),
        diagnosis: buildCaptureDiagnosis({ status: 'unavailable', updateSet, updateSetId, flowId, expectedVersionId, stale, elsewhere, error: error.message }),
      };
    }
    const classified = classifyCaptureRows(rows, flowId, expectedVersionId);
    stale = classified.stale;
    if (classified.matched.length) {
      return {
        available: true,
        status: 'captured',
        update_set: updateSet,
        ...(expectedVersionId ? { expected_version_id: expectedVersionId, verified_version: true, attempts: attempt + 1 } : {}),
        count: classified.matched.length,
        records: classified.matched,
      };
    }
    const shouldCheckElsewhere = locateElsewhere && (attempt === maxAttempts - 1 || attempt % 2 === 0);
    if (shouldCheckElsewhere) {
      elsewhere = await findCaptureElsewhere(sdk, flowId, updateSetId, { versionId: expectedVersionId });
      if (expectedVersionId && (elsewhere.update_sets || []).some(set => set.matches_saved_version)) {
        return {
          available: true,
          status: 'misrouted',
          update_set: updateSet,
          expected_version_id: expectedVersionId,
          verified_version: false,
          attempts: attempt + 1,
          count: 0,
          records: [],
          ...(stale.length ? { stale_records: stale } : {}),
          elsewhere,
          diagnosis: buildCaptureDiagnosis({ status: 'misrouted', updateSet, updateSetId, flowId, expectedVersionId, stale, elsewhere }),
        };
      }
    }
    if (attempt + 1 < maxAttempts && delayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }

  const status = stale.length ? 'stale' : 'missing';
  return {
    available: true,
    status,
    update_set: updateSet,
    ...(expectedVersionId ? { expected_version_id: expectedVersionId, verified_version: false, attempts: maxAttempts } : {}),
    count: 0,
    records: [],
    ...(stale.length ? { stale_records: stale } : {}),
    ...(elsewhere ? { elsewhere } : {}),
    ...(locateElsewhere || status === 'stale' ? {
      diagnosis: buildCaptureDiagnosis({ status, updateSet, updateSetId, flowId, expectedVersionId, stale, elsewhere }),
    } : {}),
  };
}

// The flow's own update XML is named `<table>_<sys_id>`, so the flow sys_id is
// searchable across every set. This locates candidate captures without moving
// records; only an exact saved-version XML pointer establishes routing.
async function findCaptureElsewhere(sdk, flowId, intendedSetId, { versionId = '' } = {}) {
  const id = idValue(flowId);
  // Only a single opaque token may reach the encoded query; never allow query
  // operators such as ^ or = to be injected through a caller-supplied id.
  if (!SAFE_EXACT_TOKEN_RE.test(id)) {
    return { checked: false, reason: 'flow identifier is not a safe exact token', update_sets: [] };
  }
  const expectedVersionId = idValue(versionId);
  const params = new URLSearchParams({
    sysparm_query: `nameLIKE${id}`,
    sysparm_limit: String(ELSEWHERE_CAPTURE_LIMIT + 1),
    sysparm_display_value: 'all',
    sysparm_fields: 'sys_id,name,type,action,target_name,update_set,update_guid,sys_created_on,sys_updated_on,payload,xml',
  });
  let rows;
  try {
    rows = await sdk.list('sys_update_xml', params);
  } catch (error) {
    return { checked: true, available: false, reason: error.message, update_sets: [] };
  }
  const truncated = rows.length > ELSEWHERE_CAPTURE_LIMIT;
  const bounded = truncated ? rows.slice(0, ELSEWHERE_CAPTURE_LIMIT) : rows;
  const bySet = new Map();
  for (const row of bounded) {
    const raw = row.update_set;
    const setId = idValue(raw);
    if (!setId || setId === intendedSetId) continue;
    const meta = extractFlowCaptureMeta(capturePayloadText(row));
    const matchesSavedVersion = Boolean(expectedVersionId && meta && meta.sysId === id && meta.versionRecord === expectedVersionId);
    const entry = bySet.get(setId) || { sys_id: setId, name: raw?.display_value || '', count: 0, matches_saved_version: false, records: [] };
    entry.count += 1;
    if (matchesSavedVersion) entry.matches_saved_version = true;
    entry.records.push({
      sys_id: idValue(row.sys_id),
      name: row.name?.display_value || row.name || '',
      action: row.action?.display_value || row.action || '',
      sys_created_on: row.sys_created_on?.display_value || row.sys_created_on || '',
      ...(meta?.versionRecord ? { version_record: meta.versionRecord } : {}),
      ...(expectedVersionId ? { matches_saved_version: matchesSavedVersion } : {}),
    });
    bySet.set(setId, entry);
  }
  return {
    checked: true,
    available: true,
    query: `nameLIKE${id}`,
    limit: ELSEWHERE_CAPTURE_LIMIT,
    truncated,
    update_sets: [...bySet.values()],
  };
}

// Verify requested step content independently of the mutation acknowledgement.
function labelCacheEntry({ name, label, type, baseType, usedInstances }) {
    // The provider stores usedInstances as a map, but a map key is a UUID and an
    // unquoted UUID key is not valid GraphQL. Send the array form it accepts.
    const instances = Object.entries(usedInstances || {}).flatMap(([uiUniqueIdentifier, inputNames]) =>
      (Array.isArray(inputNames) ? inputNames : [inputNames]).map(inputName => ({ uiUniqueIdentifier, inputName })));
    const entry = { name, usedInstances: instances };
    if (label) entry.label = label;
    if (type) entry.type = type;
    if (baseType) entry.base_type = baseType;
    return entry;
 }

function assertInsertedIdentities(response, definition, expected, kind, flowId) {
  if (!expected.length) return;
  const field = kind === 'action' ? 'actions' : kind === 'subflow' ? 'subflows' : 'flowLogics';
  let inserted = [];
  walk(response, object => { if (object[field]?.inserts) inserted = object[field].inserts; });
  const saved = kind === 'action' ? findExistingActions(definition) : kind === 'subflow' ? findExistingSubflows(definition) : (definition.flowLogicInstances || definition.flowLogics || []);
  for (const step of expected) {
    const matches = inserted.filter(s => s.uiUniqueIdentifier === step.uiUniqueIdentifier);
    const actual = saved.filter(s => stringValue(s.uiUniqueIdentifier || s.ui_unique_identifier) === step.uiUniqueIdentifier);
    const id = matches.length === 1 && findId(matches[0], ['sysId', 'sys_id', 'id']);
    if (!id || actual.length !== 1 || findId(actual[0], ['sysId', 'sys_id', 'id']) !== id) throw new Error(`Flow ${flowId} ${kind} ${step.uiUniqueIdentifier} persisted identity did not match the insert acknowledgement`);
  }
}

// Compare the requested contract, allowing only additional provider fields.
function requestedContentMatches(actual, expected) {
  if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length && expected.every((v, i) => requestedContentMatches(actual[i], v));
  if (expected && typeof expected === 'object') return actual !== null && typeof actual === 'object' && Object.entries(expected).every(([k, v]) => requestedContentMatches(actual[k], v));
  return isDeepStrictEqual(actual, expected);
}

function validateFinalStepPlan(before, actionInserts, actionUpdates, actionDeletes, logicInserts, logicUpdates, logicDeletes, subflowInserts = [], subflowUpdates = [], subflowDeletes = []) {
  const surviving = (steps, updates, deletes) => steps.filter(s => !deletes.includes(stringValue(s.sysId || s.id || s.sys_id || s.uiUniqueIdentifier))).map(s => ({ ...s, ...updates.find(u => u.uiUniqueIdentifier === stringValue(s.uiUniqueIdentifier || s.ui_unique_identifier)) }));
  const steps = [...surviving(findExistingActions(before), actionUpdates, actionDeletes), ...surviving(before.flowLogicInstances || before.flowLogics || [], logicUpdates, logicDeletes), ...surviving(findExistingSubflows(before), subflowUpdates, subflowDeletes), ...actionInserts, ...logicInserts, ...subflowInserts];
  const orders = new Set(), identities = new Set();
  for (const s of steps) {
    const ui = stringValue(s.uiUniqueIdentifier || s.ui_unique_identifier), order = String(s.order);
    if ((s.order !== undefined && orders.has(order)) || (ui && identities.has(ui))) throw new Error('Ambiguous final step orders or identities');
    if (s.order !== undefined) orders.add(order);
    if (ui) identities.add(ui);
  }
  const byUi = new Map(steps.map(s => [stringValue(s.uiUniqueIdentifier || s.ui_unique_identifier), s]));
  const paired = new Set();
  const parentOf = s => stringValue(s.parentUiId || s.parent);
  // Only a step this change adds or moves: a flow saved with a misplaced Else still takes its other edits.
  const placed = new Set([...logicInserts, ...logicUpdates.filter(u => u.parentUiId !== undefined)].map(s => s.uiUniqueIdentifier));
  const { if: ifLogic, 'else if': elseIfLogic, else: elseLogic } = FLOW_LOGIC_DEFINITIONS;
  const branchable = s => [ifLogic, elseIfLogic].find(logic => logic.id === s.definitionId);
  const orderOf = s => Number(String(s.order).split('➛').at(-1));
  for (const step of steps) {
    if (step.parent && step.parentUiId && step.parent !== step.parentUiId) throw new Error('Conflicting final parent aliases');
    const seen = new Set([stringValue(step.uiUniqueIdentifier || step.ui_unique_identifier)]);
    let parent = parentOf(step);
    while (parent && byUi.has(parent)) {
      if (seen.has(parent)) throw new Error('Cyclic final parent links');
      seen.add(parent); parent = parentOf(byUi.get(parent));
    }
    // An Else or Else If comes straight after its If or Else If, under the same parent. One saved inside its If does not compile when the flow is published.
    const branch = placed.has(step.uiUniqueIdentifier) && [elseIfLogic, elseLogic].find(logic => logic.id === step.definitionId);
    const block = branch && byUi.get(parentOf(step)), blockLogic = block && branchable(block);
    if (blockLogic) {
      const previous = steps.filter(s => parentOf(s) === parentOf(step) && orderOf(s) < orderOf(step)).sort((a, b) => orderOf(b) - orderOf(a))[0];
      if (!previous || !branchable(previous)) {
        // The Try that errorHandling adds takes in every top-level step by itself; a saved one is named by its order, "0".
        const outer = byUi.get(parentOf(block)), named = outer && !(orderOf(outer) === 0 && logicInserts.some(s => s.uiUniqueIdentifier === outer.uiUniqueIdentifier));
        throw new Error(`${branch.name} at order ${step.order} is inside the ${blockLogic.name} at order ${block.order}, with no If or Else If just before it there. To put it beside that ${blockLogic.name}, ${named ? `set parentOrder to ${orderOf(outer) === 0 ? '"0"' : outer.order}` : 'leave parentOrder out'}. No content write attempted.`);
      }
    }
    const catchType = { '35d60003e6022010a5e40cdd1254dd21': '07223332de022010ec58424b73829721', '35d60003e6022010a5e40cdd1254dd23': 'e9060aa2c3013010ace8b740ad40dd51' }[step.definitionId];
    if (!catchType) continue;
    // Flow Designer saves its error handler with no link. Its Try is the step at order 0, and some flows hold an ordinary Try there.
    const linked = stringValue(step.connectedTo), handler = !linked && step.definitionId === '35d60003e6022010a5e40cdd1254dd23';
    const target = handler ? steps.find(s => String(s.order) === '0') : byUi.get(linked);
    if (!target || (target.definitionId !== catchType && !(handler && target.definitionId === '07223332de022010ec58424b73829721'))) throw new Error('Catch must connect to a compatible Try');
    if (paired.has(target)) throw new Error('Ambiguous Catch pair: Try already paired');
    paired.add(target);
    if (parentOf(target) !== parentOf(step)) throw new Error('Catch and Try must be siblings with compatible parents');
  }
}

function comparableDesignParameter(entry) {
  const parameter = flowDesignParameter(entry);
  for (const key of Object.keys(parameter)) if (parameter[key] === null) delete parameter[key];
  // The provider round-trips attributes as a map and may reorder its keys.
  // Compare the same key=value members independent of serialization order.
  if (typeof parameter.attributes === 'string' && parameter.attributes) {
    parameter.attributes = parameter.attributes.split(',').filter(Boolean).sort().join(',');
  }
  return parameter;
}

function assertStepReadback(definition, expectedSteps, kind, flowId, { changedInputs } = {}) {
  const saved = kind === 'action' ? findExistingActions(definition) : kind === 'subflow' ? findExistingSubflows(definition) : (definition.flowLogicInstances || definition.flowLogics || []);
  for (const expected of expectedSteps) {
    const matches = saved.filter(step => stringValue(step.uiUniqueIdentifier || step.ui_unique_identifier) === expected.uiUniqueIdentifier);
    if (matches.length !== 1) throw new Error(`Flow ${flowId} ${kind} ${expected.uiUniqueIdentifier} was not uniquely persisted`);
    const actual = matches[0];
    if (!findId(actual, ['sysId', 'id', 'sys_id'])) throw new Error(`Flow ${flowId} ${kind} has no persisted identity`);
    for (const key of ['order', 'parent', 'parentUiId', 'connectedTo', 'definitionId', 'actionTypeSysId', 'subflowSysId']) {
      if (expected[key] === undefined) continue;
      const value = key === 'actionTypeSysId'
        ? actionTypeIdOf(actual)
        : key === 'parentUiId'
          ? (actual.parentUiId ?? actual.parent ?? actual.parentUiUniqueIdentifier ?? actual.parent_ui_id)
          : actual[key];
      if (String(value ?? '') !== String(expected[key])) throw new Error(`Flow ${flowId} ${kind} ${expected.uiUniqueIdentifier} ${key} did not match requested value`);
    }
    if (expected.flowVariables && !requestedContentMatches(actual.flowVariables, expected.flowVariables)) throw new Error(`Flow ${flowId} ${kind} assignments did not match requested content`);
    // Only the inputs the caller supplied are assertions. A subflow's optional
    // inputs are filled from its schema when omitted, and the instance may
    // normalize or default them differently than the request did; comparing
    // those reported a preservation failure after a write that had succeeded.
    const requestedInputs = changedInputs instanceof Map ? changedInputs.get(stringValue(expected.uiUniqueIdentifier)) : null;
    if (expected.inputs) {
      for (const input of expected.inputs) {
        if (requestedInputs && !requestedInputs.has(input.name)) continue;
        const found = inputList(actual).filter(i => i.name === input.name);
        // ProcessFlow reads unwrap GraphQL value envelopes and derive choice
        // display labels (e.g. info -> Info). Compare the semantic value and
        // requested metadata, not the transport envelope or rendered label.
        const { value, displayValue: _displayValue, ...metadata } = input;
        const savedInput = { ...found[0] };
        if (metadata.parameter) {
          // Read-side attributes are a map; GraphQL accepts their string form.
          metadata.parameter = comparableDesignParameter(metadata.parameter);
          savedInput.parameter = comparableDesignParameter(savedInput.parameter);
          if (kind === 'subflow') {
            // Subflow instances bind to master_snapshot whose parameter.id differs from the working subflow's flowInputs.id.
            delete metadata.parameter.id;
            delete savedInput.parameter.id;
          }
        }
        if (found.length !== 1
          || !isDeepStrictEqual(inputRawValue(found[0]), inputRawValue(input))
          || (found[0].value && typeof found[0].value === 'object' && Object.hasOwn(found[0].value, 'schemaless')
            && !requestedContentMatches(found[0].value, value))
          || !requestedContentMatches(savedInput, metadata)) throw new Error(`Flow ${flowId} ${kind} ${expected.uiUniqueIdentifier} input ${input.name} did not match the requested value; preservation failed`);
      }
    }
  }
}

// The instance hands a changed step's inputs back in another order, so compare them by name.
function maskChangedInputs(inputs, changed) {
  return inputs.map(input => (changed.has(input.name) ? maskInputValue(input) : input)).sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

function assertLogicPreserved(before, after, inserts, updates, deletes, flowId) {
  const ids = new Set(inserts.map(l => l.uiUniqueIdentifier));
  const mask = (definition, isAfter) => (definition.flowLogicInstances || definition.flowLogics || []).filter(l => {
    const ui = stringValue(l.uiUniqueIdentifier || l.ui_unique_identifier);
    return !(isAfter ? ids.has(ui) : deletes.includes(stringValue(l.sysId || l.id || l.sys_id || ui)));
  }).map(l => {
    const copy = clone(l);
    const update = updates.find(u => u.uiUniqueIdentifier === stringValue(l.uiUniqueIdentifier || l.ui_unique_identifier));
    if (update) for (const key of Object.keys(update)) if (!['uiUniqueIdentifier', 'type', 'inputs'].includes(key)) delete copy[key];
    if (update?.inputs) {
      // The label is part of the derived name, and the instance parses the condition into metadata.
      for (const key of ['name', 'displayText', ...(update.inputs.some(input => input.name === 'condition') ? ['metadata'] : [])]) delete copy[key];
      copy.inputs = maskChangedInputs(inputList(copy), new Set(update.inputs.map(input => input.name)));
    }
    return copy;
  });
  if (!isDeepStrictEqual(mask(before, false), mask(after, true))) throw new Error(`Flow ${flowId} changed omitted logic fields; preservation failed`);
}

function parseStepOrder(order) {
  const raw = String(order ?? '').trim();
  if (!raw) return null;
  const parts = raw.split('➛');
  if (parts.some(p => !/^\d+$/.test(p))) return null;
  const leading = Number(parts[0]);
  return Number.isSafeInteger(leading) ? leading : null;
}

async function planErrorHandling({ sdk, instance, scope, flowId, beforeDefinition, existingActions, actionInserts, actionUpdates, flowLogicInserts, flowLogicUpdates, changes, idFactory, actionUiMap, pendingSteps, changedActionInputs, collectPills, errorHandlingInput, actionTargets = new Map(), subflowInserts, subflowUpdates, deleted = [], resolveStepValue, register }) {
    const survives = step => !deleted.includes(stringValue(step.sysId || step.id || step.sys_id || step.uiUniqueIdentifier || step.ui_unique_identifier));
    existingActions = existingActions.filter(survives);
    const existingLogics = (beforeDefinition.flowLogicInstances || beforeDefinition.flowLogics || []).filter(survives);
    const existingSubflows = findExistingSubflows(beforeDefinition).filter(survives);
    const existingSteps = [...existingActions, ...existingLogics];
    if (existingSteps.some(s => !stringValue(s.uiUniqueIdentifier || s.ui_unique_identifier) || parseStepOrder(s.order) === null) || new Set(existingSteps.map(s => String(s.order))).size !== existingSteps.length || new Set(existingSteps.map(s => stringValue(s.uiUniqueIdentifier || s.ui_unique_identifier))).size !== existingSteps.length) throw new Error('Ambiguous existing step orders or identities');
    let topTry = existingLogics.find(fl => String(fl.definitionId) === 'e9060aa2c3013010ace8b740ad40dd51');
    let topCatch = existingLogics.find(fl => String(fl.definitionId) === '35d60003e6022010a5e40cdd1254dd23');

    for (const id of ['e9060aa2c3013010ace8b740ad40dd51', '35d60003e6022010a5e40cdd1254dd23']) {
      if (existingLogics.filter(fl => String(fl.definitionId) === id).length > 1) throw new Error('Ambiguous existing error handling blocks');
    }
    if (Boolean(topTry) !== Boolean(topCatch)) throw new Error('Incomplete existing error handling pair; reconcile in Flow Designer before retrying');
    if (topTry && (!stringValue(topTry.uiUniqueIdentifier || topTry.ui_unique_identifier) || !stringValue(topCatch.uiUniqueIdentifier || topCatch.ui_unique_identifier) || parseStepOrder(topCatch.order) === null)) throw new Error('Malformed existing error handling identities');
    if (topCatch?.connectedTo && topCatch.connectedTo !== topTry.uiUniqueIdentifier) throw new Error('Existing Catch is connected to a different Try');
    // 1. Ensure Top Level Try (order 0)
    let tryUiId = topTry ? stringValue(topTry.uiUniqueIdentifier || topTry.ui_unique_identifier) : '';
    if (!topTry) {
      tryUiId = idFactory();
      const tryDef = FLOW_LOGIC_DEFINITIONS['top level try'];
      flowLogicInserts.push({
        order: '0',
        uiUniqueIdentifier: tryUiId,
        parent: '',
        parentUiId: '',
        connectedTo: '',
        metadata: '{"predicates":[]}',
        flowSysId: flowId,
        generationSource: '',
        definitionId: tryDef.id,
        type: 'flowlogic',
        inputs: [],
        outputsToAssign: [],
        flowLogicDefinition: {
          id: tryDef.id,
          name: tryDef.name,
          description: tryDef.description,
          connectedTo: '',
          quiescence: 'never',
          compilationClass: tryDef.compilationClass,
          order: tryDef.order,
          type: tryDef.type,
          visible: true,
          attributes: tryDef.attributes,
          userCanRead: true,
          category: '',
          inputs: [],
          variables: '[]'
        }
      });
      changes.push({ component: 'flowLogic', order: 0, type: 'Top Level Try', input: 'insert', before: null, after: { uiUniqueIdentifier: tryUiId } });

      // Re-parent all existing unparented main body actions (order >= 1) to Top Level Try
      for (const a of existingActions) {
        if (!a.parent && !a.parentUiId && !actionUpdates.some(u => u.uiUniqueIdentifier === stringValue(a.uiUniqueIdentifier || a.ui_unique_identifier) && u.parent !== undefined)) {
          const uiId = stringValue(a.uiUniqueIdentifier || a.ui_unique_identifier);
          actionUpdates.push({
            uiUniqueIdentifier: uiId,
            type: 'action',
            parent: tryUiId,
            parentUiId: tryUiId
          });
        }
      }
      // Saved subflow steps at the top level move under it the same way.
      for (const sf of existingSubflows) {
        if (sf.parent || sf.parentUiId) continue;
        const uiId = stringValue(sf.uiUniqueIdentifier || sf.ui_unique_identifier);
        const prior = subflowUpdates.find(update => update.uiUniqueIdentifier === uiId);
        if (prior?.parent) continue;
        if (prior) Object.assign(prior, { parent: tryUiId, parentUiId: tryUiId });
        else subflowUpdates.push({ id: findId(sf, ['sysId', 'sys_id', 'id']), uiUniqueIdentifier: uiId, type: 'subflow', parent: tryUiId, parentUiId: tryUiId });
      }
      // Re-parent all newly inserted actions that lack parent to Top Level Try
      for (const a of actionInserts) {
        if (!a.parent) {
          a.parent = tryUiId;
          a.parentUiId = tryUiId;
        }
      }
      // Re-parent all unparented logic blocks
      for (const fl of existingLogics) {
        if (!fl.parent && String(fl.definitionId) !== '35d60003e6022010a5e40cdd1254dd23') {
          const uiId = stringValue(fl.uiUniqueIdentifier || fl.ui_unique_identifier);
          const prior = flowLogicUpdates.find(update => update.uiUniqueIdentifier === uiId);
          if (prior?.parent) continue;
          if (prior) Object.assign(prior, { parent: tryUiId, parentUiId: tryUiId });
          else flowLogicUpdates.push({ uiUniqueIdentifier: uiId, type: 'flowlogic', parent: tryUiId, parentUiId: tryUiId });
        }
      }
      for (const fl of flowLogicInserts) {
        if (!fl.parent && fl.definitionId !== 'e9060aa2c3013010ace8b740ad40dd51' && fl.definitionId !== '35d60003e6022010a5e40cdd1254dd23') {
          fl.parent = tryUiId;
          fl.parentUiId = tryUiId;
        }
      }
    }

    // New main-body children belong to the Try even on a rerun. Explicit
    // requested parents are retained.
    for (const a of [...actionInserts, ...subflowInserts]) if (!a.parent && !a.parentUiId) { a.parent = tryUiId; a.parentUiId = tryUiId; }

    // 2. Ensure Top Level Catch
    let catchUiId = topCatch ? stringValue(topCatch.uiUniqueIdentifier || topCatch.ui_unique_identifier) : '';
    // An existing Catch already owns its order; re-running the same manifest must
    // place error actions after it instead of guessing a fixed slot.
    let catchOrder = topCatch ? parseStepOrder(topCatch.order) : NaN;
    if (!topCatch) {
      catchUiId = idFactory();
      const catchDef = FLOW_LOGIC_DEFINITIONS['top level catch'];
      // Determine max order
      let maxOrder = 0;
      for (const a of existingActions) maxOrder = Math.max(maxOrder, parseStepOrder(a.order) ?? 0);
      for (const fl of existingLogics) maxOrder = Math.max(maxOrder, parseStepOrder(fl.order) ?? 0);
      for (const a of actionInserts) maxOrder = Math.max(maxOrder, parseStepOrder(a.order) ?? 0);
      for (const fl of flowLogicInserts) maxOrder = Math.max(maxOrder, parseStepOrder(fl.order) ?? 0);
      for (const sf of [...existingSubflows, ...subflowInserts]) maxOrder = Math.max(maxOrder, parseStepOrder(sf.order) ?? 0);
      catchOrder = maxOrder + 1;
      register({ type: 'top level catch', name: 'Error Handler', order: String(catchOrder), planned: true, uiUniqueIdentifier: catchUiId }, 'logic');

      flowLogicInserts.push({
        order: String(catchOrder),
        uiUniqueIdentifier: catchUiId,
        parent: '',
        parentUiId: '',
        connectedTo: tryUiId,
        metadata: '{"predicates":[]}',
        flowSysId: flowId,
        generationSource: '',
        definitionId: catchDef.id,
        type: 'flowlogic',
        inputs: [
          { name: 'enabled', value: { schemaless: false, schemalessValue: '', value: '1' } }
        ],
        outputsToAssign: [],
        flowLogicDefinition: {
          id: catchDef.id,
          name: catchDef.name,
          description: catchDef.description,
          connectedTo: catchDef.connectedTo,
          quiescence: 'never',
          compilationClass: catchDef.compilationClass,
          order: catchDef.order,
          type: catchDef.type,
          visible: true,
          attributes: catchDef.attributes,
          userCanRead: true,
          category: '',
          inputs: [],
          variables: '[]'
        }
      });
      changes.push({ component: 'flowLogic', order: catchOrder, type: 'Top Level Catch', input: 'insert', before: null, after: { uiUniqueIdentifier: catchUiId } });
    }

    // Register Catch step in pendingSteps for data pill resolution
    pendingSteps.push({
      name: 'Error Handler',
      order: String(Number.isFinite(catchOrder) ? catchOrder : existingActions.length + 1),
      uiUniqueIdentifier: catchUiId,
      inputs: CATCH_PILLS
    });

    // 3. Process errorHandling actions
    const errorActions = Array.isArray(errorHandlingInput.actions) ? errorHandlingInput.actions : [];
    const errorPill = value => {
      if (Array.isArray(value)) return value.map(errorPill);
      if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, errorPill(item)]));
      return typeof value === 'string' ? resolveStepValue(value
        .replace(/\{\{error\.message\}\}/g, `{{${catchUiId}.__status__.message}}`)
        .replace(/\{\{error\.code\}\}/g, `{{${catchUiId}.__status__.code}}`)) : value;
    };
    const children = existingActions.filter(a => a.parent === catchUiId || a.parentUiId === catchUiId).sort((a, b) => (parseStepOrder(a.order) ?? 0) - (parseStepOrder(b.order) ?? 0) || String(a.order).localeCompare(String(b.order)));
    if (existingLogics.some(l => l.parent === catchUiId || l.parentUiId === catchUiId)) throw new Error('Ambiguous Catch children include logic blocks');
    const childOrders = children.map(a => String(a.order));
    if (new Set(childOrders).size !== childOrders.length || children.some(a => !a.uiUniqueIdentifier || parseStepOrder(a.order) === null)) throw new Error('Ambiguous Catch child identities or orders');
    let errActionOrder = Math.max(catchOrder, ...existingActions.map(a => parseStepOrder(a.order) ?? 0), ...existingLogics.map(a => parseStepOrder(a.order) ?? 0), ...actionInserts.map(a => parseStepOrder(a.order) ?? 0), ...flowLogicInserts.map(a => parseStepOrder(a.order) ?? 0), ...[...existingSubflows, ...subflowInserts].map(a => parseStepOrder(a.order) ?? 0)) + 1;
    for (const [eIdx, eAction] of errorActions.entries()) {
      const resolved = await resolveActionType(sdk, eAction.type);
      const actionDefinition = await readActionDefinition(sdk, instance, resolved.id, scope);
      const existingChild = children[eIdx];
      if (existingChild && actionTypeIdOf(existingChild) !== resolved.id) throw new Error(`Error action ${eIdx + 1} does not match existing Catch child type; ambiguous reconciliation`);
      const uiUniqueIdentifier = existingChild ? existingChild.uiUniqueIdentifier : idFactory();
      actionUiMap.set(`error_${eIdx + 1}`, uiUniqueIdentifier);
      // Resolve the friendly {{error.*}} tokens before the typed inputs are
      // built: the value that reaches the instance has to name the Catch
      // instance's own pill, otherwise the canvas stores an unresolved
      // reference and no labelCache entry can draw it.
      const errorInputs = Object.fromEntries(Object.entries(eAction.inputs || {})
        .map(([input, value]) => [input, errorPill(value)]));
      if (existingChild) {
        const update = buildActionUpdate(existingChild, { ...eAction, inputs: errorInputs }, eIdx);
        actionUpdates.push(update);
        actionTargets.set(uiUniqueIdentifier, existingChild);
        changedActionInputs.set(uiUniqueIdentifier, new Set([...(changedActionInputs.get(uiUniqueIdentifier) || []), ...Object.keys(errorInputs)]));
        for (const { name: input, value: { value: after } } of update.inputs || []) {
          changes.push({ component: 'errorAction', order: existingChild.order, type: eAction.type, input, before: inputRawValue(inputList(existingChild).find(i => i.name === input)), after });
          collectPills(after, uiUniqueIdentifier, input);
        }
        continue;
      }
      const insertInputs = buildTypedInputs({ ...eAction, inputs: errorInputs }, actionDefinition.schema);
      const name = stringValue(actionDefinition.definition?.name) || eAction.type;
      pendingSteps.push({ ...register({ type: eAction.type, name, order: String(errActionOrder), planned: true, uiUniqueIdentifier }, 'action'), inputs: insertInputs, outputs: actionDefinition.definition?.outputs });
      actionInserts.push({
        actionTypeSysId: resolved.id,
        flowSysId: flowId,
        generationSource: '',
        type: 'action',
        order: String(errActionOrder),
        parent: catchUiId,
        uiUniqueIdentifier,
        parentUiId: catchUiId,
        metadata: JSON.stringify(parseMaybeJson(actionDefinition.definition.metadata, {})),
        inputs: insertInputs,
      });
      changedActionInputs.set(uiUniqueIdentifier, new Set(Object.keys(eAction.inputs || {})));
      for (const input of Object.keys(eAction.inputs || {})) {
        const resolvedVal = insertInputs.find(i => i.name === input)?.value.value;
        changes.push({ component: 'errorAction', order: errActionOrder, type: eAction.type, input, before: null, after: resolvedVal });
        collectPills(resolvedVal, uiUniqueIdentifier, input);
      }
      errActionOrder++;
    }
}

async function planManifestSteps({ manifest, beforeDefinition, existingActions, existingOrders, actionUiMap, logicUiMap, subflowUiMap = new Map(), pendingSteps, idFactory, sdk, instance, scope, flowId, actionInserts, actionUpdates, flowLogicInserts, flowLogicUpdates = [], subflowInserts = [], subflowUpdates = [], actionTargets, changedActionInputs, subflowTargets = new Map(), changedSubflowInputs = new Map(), logicEdits = [], changes, collectPills }) {
  const existingLogics = beforeDefinition.flowLogicInstances || beforeDefinition.flowLogics || [];
  let existingSubflows = findExistingSubflows(beforeDefinition);
  const registry = new Map();
  const byUi = new Map();
  const register = (step, kind) => {
    const ui = stringValue(step.uiUniqueIdentifier || step.ui_unique_identifier);
    const order = String(step.order);
    const parts = order.split('➛');
    const trailingOrder = kind === 'action' && parts.length > 1 ? parts[parts.length - 1] : '';
    if (registry.has(order) && kind === 'action') throw new Error(`Ambiguous step order ${order}: multiple Action instances`);
    if (kind === 'action' && actionUiMap.has(order) && actionUiMap.get(order) !== ui) throw new Error(`Ambiguous step order ${order}: multiple Action instances`);
    if (trailingOrder && ((actionUiMap.has(trailingOrder) && actionUiMap.get(trailingOrder) !== ui) || (registry.has(trailingOrder) && registry.get(trailingOrder).uiUniqueIdentifier !== ui))) {
      throw new Error(`Ambiguous step order alias ${trailingOrder}: multiple Action instances`);
    }
    if (!ui || byUi.has(ui) || registry.has(order)) throw new Error(`Ambiguous step identity or order ${order}`);
    const entry = { ...step, uiUniqueIdentifier: ui, kind };
    registry.set(order, entry); byUi.set(ui, entry);
    (kind === 'action' ? actionUiMap : kind === 'subflow' ? subflowUiMap : logicUiMap).set(order, ui);
    if (trailingOrder) actionUiMap.set(trailingOrder, ui);
    return entry;
  };
  const rawDeletes = manifest.deleteSteps || manifest.delete || manifest.deleteOrders || [];
  const deleteTargets = new Set((Array.isArray(rawDeletes) ? rawDeletes : [rawDeletes]).map(String));
  const isDeleted = step => {
    const ui = stringValue(step.uiUniqueIdentifier || step.ui_unique_identifier);
    const id = stringValue(step.sysId || step.id || step.sys_id || ui);
    return [String(step.order), ui, id].some(value => deleteTargets.has(value));
  };
  const deletedUis = new Set();
  for (const step of [...existingActions, ...existingLogics, ...existingSubflows]) {
    if (!isDeleted(step)) continue;
    deletedUis.add(stringValue(step.uiUniqueIdentifier || step.ui_unique_identifier));
    const rawOrder = String(step.order ?? '');
    actionUiMap.delete(rawOrder);
    const parts = rawOrder.split('➛');
    if (parts.length > 1) actionUiMap.delete(parts[parts.length - 1]);
    logicUiMap.delete(rawOrder);
    subflowUiMap.delete(rawOrder);
  }
  existingActions = existingActions.filter(step => !isDeleted(step));
  existingSubflows = existingSubflows.filter(step => !isDeleted(step));
  const existingSubflowOrders = new Set(existingSubflows.map(step => String(step.order ?? '')));
  existingOrders = new Set(existingActions.flatMap(step => {
    const raw = String(step.order ?? '');
    const parts = raw.split('➛');
    return parts.length > 1 ? [raw, parts[parts.length - 1]] : [raw];
  }));
  for (const step of existingActions) register(step, 'action');
  for (const step of existingLogics.filter(step => !isDeleted(step))) register(step, 'logic');
  for (const step of existingSubflows) register(step, 'subflow');
  const logicSpecs = manifest.flowLogics || manifest.logic || [];
  for (const l of logicSpecs) {
    const type = String(l.type || l.name).toLowerCase().trim();
    register({ ...l, planned: true, definitionId: FLOW_LOGIC_DEFINITIONS[type].id, uiUniqueIdentifier: idFactory() }, 'logic');
  }
  const actionPlans = new Map();
  for (const [index, a] of (manifest.actions || []).entries()) {
    if (actionPlans.has(String(a.order))) throw new Error(`Duplicate action update for order ${a.order}`);
    if (existingOrders.has(String(a.order))) { actionPlans.set(String(a.order), { existing: true }); continue; }
    const resolved = await resolveActionType(sdk, a.type);
    const actionDefinition = await readActionDefinition(sdk, instance, resolved.id, scope);
    const uiUniqueIdentifier = idFactory();
    const name = stringValue(actionDefinition.definition?.name) || a.type;
    const entry = register({ ...a, name, planned: true, uiUniqueIdentifier }, 'action');
    // Schemas exist before any value is resolved, including forward references.
    pendingSteps.push({ ...entry, inputs: buildTypedInputs(a, actionDefinition.schema), outputs: actionDefinition.definition?.outputs });
    actionPlans.set(String(a.order), { resolved, actionDefinition, uiUniqueIdentifier, index });
  }
  const subflowSpecs = manifest.subflows || manifest.subFlows || [];
  const subflowPlans = new Map();
  // Planned before any value is resolved, so a step can use the outputs of a subflow at any order.
  for (const sf of subflowSpecs) {
    const order = String(sf.order);
    if (subflowPlans.has(order)) throw new Error(`Duplicate subflow entry for order ${sf.order}`);
    if (existingSubflowOrders.has(order) && sf.insert !== true) { subflowPlans.set(order, {}); continue; }
    if (registry.has(order)) {
      if (sf.insert !== true) {
        const holder = registry.get(order);
        throw new Error(`Subflow order ${order} is already used by an existing ${holder.kind} in flow ${flowId}; a new subflow can be appended after the last step. Set "insert": true to place it at this order and shift the existing steps up.`);
      }
      if (!/^\d+$/.test(order)) throw new Error(`Subflow insertion order ${order} must be a top-level integer order; shift the nested step explicitly`);
      shiftStepsFrom(Number(order));
    }
    const resolved = await resolveSubflowDefinition(sdk, instance, sf.subflow ?? sf.subflowSysId, scope);
    const uiUniqueIdentifier = idFactory();
    const entry = register({ ...sf, name: resolved.name, planned: true, uiUniqueIdentifier }, 'subflow');
    pendingSteps.push({ ...entry, inputs: [], outputs: resolved.definition.flowOutputs || resolved.definition.outputs });
    subflowPlans.set(order, { resolved, uiUniqueIdentifier });
  }
  const resolveLink = (values, label, owner) => {
    const supplied = values.filter(v => v !== undefined);
    if (!supplied.length) return '';
    const targets = supplied.map(v => {
      const target = registry.get(String(v)) || byUi.get(String(v));
      if (!target || target.kind !== 'logic' || target.uiUniqueIdentifier === owner) throw new Error(`Absent, wrong-type or self ${label} target ${v}`);
      return target;
    });
    if (new Set(targets.map(t => t.uiUniqueIdentifier)).size !== 1) throw new Error(`Conflicting ${label} aliases`);
    const target = targets[0];
    if (label === 'Catch' && !['07223332de022010ec58424b73829721', 'e9060aa2c3013010ace8b740ad40dd51'].includes(target.definitionId)) throw new Error('Catch target must be a Try block');
    if (label === 'Parallel Branch' && target.definitionId !== '5d31e5dedfe50300b61ecae83df26326') throw new Error('Parallel Branch target must be a Do the following in Parallel block');
    if (label === 'Decision' && target.definitionId !== '578e90270b2313009002cab937673a7d') throw new Error('Decision target must be a Make a decision block');
    if (label === 'parent' && !Object.values(FLOW_LOGIC_DEFINITIONS).some(d => d.id === target.definitionId && /^(TRY|TOP_LEVEL_TRY|CATCH|TOP_LEVEL_CATCH|IF|ELSE|ELSEIF|FOREACH|DOUNTIL|PARALLELBLOCK|DECISIONBLOCK)$/.test(d.type))) throw new Error('Parent target cannot contain children');
    return target.uiUniqueIdentifier;
  };
  for (const l of logicSpecs) {
    const entry = registry.get(String(l.order));
    entry.resolvedParent = resolveLink([l.parent, l.parentOrder, l.parentUiId], 'parent', entry.uiUniqueIdentifier);
  }
  for (const entry of registry.values()) {
    const seen = new Set([entry.uiUniqueIdentifier]);
    let parent = entry.resolvedParent || entry.parentUiId || entry.parent;
    while (parent && byUi.has(String(parent))) {
      if (seen.has(parent)) throw new Error('Cyclic parent links');
      seen.add(parent); const next = byUi.get(parent); parent = next.resolvedParent || next.parentUiId || next.parent;
    }
  }

  // Handle flowLogics insertion and update
  const requestedLogics = manifest.flowLogics || manifest.logic || [];
  const logicTypeKey = t => String(t || '').toLowerCase().trim();
  // A manifest names steps by order ({{step_4.__status__.message}} or
  // {{4.message}}), or by name when one step has it ({{Create Record_1.record}}).
  // Flow Designer itself only resolves a step by its identity, so translate both
  // before any value is packaged: a token that survives into the payload stores
  // a reference that never resolves. A trigger keeps its own `<name>_1` form.
  const triggerNames = [...findArray(beforeDefinition, 'triggerInstances'), ...pendingSteps.filter(step => step.trigger)].map(step => stringValue(step.name));
  const registeredPills = new Set(readLabelCache(beforeDefinition).map(entry => entry.name));
  const resolveStepPill = value => replacePills(value, (pill, match) => {
    if ([...deletedUis].some(ui => pill.startsWith(`${ui}.`))) throw new Error(`Absent deleted step reference ${match}`);
    const [, key, field] = /^([^.]+)\.(.+)$/s.exec(pill) || [];
    if (!key) return match;
    const order = /^(?:step_)?(\d+)$/.exec(key)?.[1];
    if (order) {
      const ui = actionUiMap.get(order) || logicUiMap.get(order) || subflowUiMap.get(order);
      if (!ui) throw unresolvedPill(`no step has order ${order}`, pill, { ...beforeDefinition, ...Object.fromEntries(['actionInstances', 'actions', 'subFlowInstances', 'subflows', 'flowLogicInstances'].filter(key => Array.isArray(beforeDefinition[key])).map(key => [key, beforeDefinition[key].filter(step => !isDeleted(step))])) }, pendingSteps, flowId);
      return `{{${ui}.${field}}}`;
    }
    if (registeredPills.has(pill) || triggerNames.some(name => key.startsWith(`${name}_`) && /^\d+$/.test(key.slice(name.length + 1)))) return `{{${pill}}}`;
    const named = stepsNamedBy(key, [...registry.values()].map(step => ({ ...step, names: step.planned ? [step.name, step.type] : [stringValue(step.name), stringValue(step.internalName), stringValue(step.subFlow?.name), LOGIC_PILLS.get(stringValue(step.definitionId))?.name] })));
    if (named.length > 1) throw new Error(`Data pill ${match} names ${named.length} steps. Use the order of the one you mean: ${named.map(step => `{{step_${step.order}.${field}}}`).join(' or ')}. No content write attempted.`);
    return named.length ? `{{${named[0].uiUniqueIdentifier}.${field}}}` : `{{${pill}}}`;
  });
  const resolveStepValue = value => {
    if (typeof value === 'string') return resolveStepPill(value);
    if (Array.isArray(value)) return value.map(resolveStepValue);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveStepValue(v)]));
    return value;
  };
  const resolveStepInputs = inputs => resolveStepValue(inputs || {});

  for (const { step, order, type, inputs, parentOrder } of logicEdits) {
    const uiUniqueIdentifier = stringValue(step.uiUniqueIdentifier || step.ui_unique_identifier);
    const update = { uiUniqueIdentifier, type: 'flowlogic' };
    for (const [name, value] of Object.entries(inputs)) {
      const saved = inputList(step).find(input => input.name === name);
      if (!saved) throw new Error(`${type} at order ${order} has no input "${name}"; it has ${inputList(step).map(input => input.name).join(', ') || 'none'}. No content write attempted.`);
      const after = resolveStepValue(textInput(value ?? '', saved));
      if (name === 'condition') assertConditionResolves(String(value ?? ''), `${type} at order ${order}`);
      collectPills(after, uiUniqueIdentifier, name);
      (update.inputs ??= []).push({ name, value: wrappedValue(after) });
      changes.push({ component: 'flowLogic', order, type, input: name, before: inputRawValue(saved), after });
    }
    if (parentOrder !== undefined) {
      update.parent = update.parentUiId = resolveLink([parentOrder], 'parent', uiUniqueIdentifier);
      changes.push({ component: 'flowLogic', order, type, input: 'parent', before: stringValue(step.parent || step.parentUiId), after: update.parent });
    }
    flowLogicUpdates.push(update);
  }

  for (const [logicIdx, l] of requestedLogics.entries()) {
    const lType = logicTypeKey(l.type || l.name);
    const logicDef = FLOW_LOGIC_DEFINITIONS[lType] || {
      id: l.definitionId || l.id || '',
      name: l.name || l.type,
      type: (l.type || '').toUpperCase(),
      description: '',
      compilationClass: '',
      order: l.order || logicIdx + 1,
      connectedTo: l.connectedTo || '',
      attributes: 'allow_children=true,allow_siblings=true,'
    };

    const uiUniqueIdentifier = logicUiMap.get(String(l.order));
    const parentUiId = resolveLink([l.parent, l.parentOrder, l.parentUiId], 'parent', uiUniqueIdentifier);
    const connectionLabel = /catch$/.test(lType) ? 'Catch' : lType === 'parallel branch' ? 'Parallel Branch' : lType === 'decision' ? 'Decision' : 'connection';
    const connectedTo = resolveLink([l.connectedTo, l.connectedToOrder], connectionLabel, uiUniqueIdentifier);
    // A Catch only works when it points at one specific Try instance. Falling
    // back to the definition id writes a link the instance cannot resolve, so
    // demand the pairing instead of guessing it.
    if ((lType === 'catch' || lType === 'top level catch') && l.connectedTo === undefined && l.connectedToOrder === undefined) {
      throw new Error(`Flow logic at order ${l.order} is a Catch block; set connectedToOrder to the Try block's order so the pair stays linked`);
    }
    if (lType === 'parallel branch' && l.connectedTo === undefined && l.connectedToOrder === undefined) {
      throw new Error(`Flow logic at order ${l.order} is a Parallel Branch; set connectedToOrder to the Do the following in Parallel block's order`);
    }
    if (lType === 'decision' && l.connectedTo === undefined && l.connectedToOrder === undefined) {
      throw new Error(`Flow logic at order ${l.order} is a Decision branch; set connectedToOrder to the Make a decision block's order`);
    }

    const inputCondition = l.inputs?.condition !== undefined ? (l.inputs.condition === null ? '' : String(l.inputs.condition)) : undefined;
    const inputConditionName = l.inputs?.condition_name !== undefined ? (l.inputs.condition_name === null ? '' : String(l.inputs.condition_name)) : undefined;
    const shorthandConditionName = l.condition_name ?? l.conditionName ?? l.label;
    if (l.condition !== undefined && inputCondition !== undefined && l.condition !== inputCondition) {
      throw new Error('Conflicting condition and inputs.condition values');
    }
    if (shorthandConditionName !== undefined && inputConditionName !== undefined && shorthandConditionName !== inputConditionName) {
      throw new Error('Conflicting condition label and inputs.condition_name values');
    }
    const rawCondition = l.condition ?? inputCondition ?? '';
    const resolvedCondition = resolveStepPill(rawCondition);
    const resolvedConditionName = resolveStepValue(shorthandConditionName ?? inputConditionName ?? '');

    const inputs = [];
    collectPills(resolvedCondition, uiUniqueIdentifier, 'condition');

    if (lType === 'if' || lType === 'else if' || lType === 'do the following until') {
      assertConditionResolves(String(rawCondition), `${logicDef.name} at order ${l.order}`);
      collectPills(resolvedConditionName, uiUniqueIdentifier, 'condition_name');
      inputs.push({
        name: 'condition_name',
        value: { schemaless: false, schemalessValue: '', value: resolvedConditionName }
      });
      inputs.push({
        name: 'condition',
        value: { schemaless: false, schemalessValue: '', value: resolvedCondition }
      });
    } else if (lType === 'catch' || lType === 'top level catch') {
      inputs.push({
        name: 'enabled',
        value: { schemaless: false, schemalessValue: '', value: textInput(l.inputs?.enabled ?? true, { type: 'boolean' }) }
      });
    }

    if (l.inputs) {
      const seenInputNames = new Set(inputs.map(i => i.name));
      for (const [inputName, inputVal] of Object.entries(l.inputs)) {
        if (seenInputNames.has(inputName)) continue;
        const resolvedValue = resolveStepValue(inputVal === null ? '' : String(inputVal));
        collectPills(resolvedValue, uiUniqueIdentifier, inputName);
        inputs.push({
          name: inputName,
          value: { schemaless: false, schemalessValue: '', value: resolvedValue }
        });
      }
    }

    const flowVarsArray = [];
    const outputsToAssignArray = [];
    if (lType === 'set flow variables' && l.values) {
      for (const [varName, varVal] of Object.entries(l.values)) {
        const resolvedValue = resolveStepValue(varVal);
        collectPills(resolvedValue, uiUniqueIdentifier, varName);
        flowVarsArray.push({
          id: '',
          name: varName,
          children: [],
          displayValue: { value: '' },
          value: { schemaless: false, schemalessValue: '', value: resolvedValue }
        });
      }
    } else if (lType === 'assign subflow outputs' && l.values) {
      for (const [outName, outVal] of Object.entries(l.values)) {
        const resolvedValue = resolveStepValue(outVal);
        collectPills(resolvedValue, uiUniqueIdentifier, outName);
        outputsToAssignArray.push({
          name: outName,
          children: [],
          displayValue: { value: '' },
          value: { schemaless: false, schemalessValue: '', value: resolvedValue }
        });
      }
    }

    flowLogicInserts.push({
      order: String(l.order || logicIdx + 1),
      uiUniqueIdentifier,
      parent: parentUiId,
      parentUiId,
      connectedTo,
      metadata: '{"predicates":[]}',
      flowSysId: flowId,
      generationSource: '',
      definitionId: logicDef.id,
      type: 'flowlogic',
      inputs,
      outputsToAssign: outputsToAssignArray,
      ...(flowVarsArray.length ? { flowVariables: flowVarsArray } : {}),
      flowLogicDefinition: {
        id: logicDef.id,
        name: logicDef.name,
        description: logicDef.description,
        connectedTo: logicDef.connectedTo,
        quiescence: 'never',
        compilationClass: logicDef.compilationClass,
        order: logicDef.order,
        type: logicDef.type,
        visible: true,
        attributes: logicDef.attributes,
        userCanRead: true,
        category: '',
        inputs: [],
        variables: '[]'
      }
    });

    const isCatch = lType === 'catch' || lType === 'top level catch';
    pendingSteps.push({
      name: isCatch ? 'Catch' : logicDef.name,
      order: String(l.order || logicIdx + 1),
      uiUniqueIdentifier,
      ...(lType === 'for each' ? { items: listedPill(inputs) } : {}),
      inputs: isCatch ? CATCH_PILLS : lType === 'for each' ? FOR_EACH_PILLS : []
    });

    changes.push({ component: 'flowLogic', order: l.order, type: logicDef.name, input: 'insert', before: null, after: { parent: parentUiId, connectedTo } });
  }

  for (const [index, requested] of (manifest.actions || []).entries()) {
    const isInsert = !existingOrders.has(String(requested.order));
    if (isInsert) {
      const { resolved, actionDefinition, uiUniqueIdentifier } = actionPlans.get(String(requested.order));
      actionUiMap.set(String(requested.order), uiUniqueIdentifier);
      // Resolve before packaging: the instance must receive the producing step's
      // own pill name, not the order-based token from the manifest.
      const insertInputs = buildTypedInputs({ ...requested, inputs: resolveStepInputs(requested.inputs) }, actionDefinition.schema);
      // A later step in this same manifest may reference this one; its identity
      // and schema exist now even though the flow does not carry it yet.
      Object.assign(pendingSteps.find(s => s.uiUniqueIdentifier === uiUniqueIdentifier), { inputs: insertInputs });
      const actParent = resolveLink([requested.parentUiId, requested.parentOrder, requested.parent], 'parent', uiUniqueIdentifier);
      actionInserts.push({
        actionTypeSysId: resolved.id,
        flowSysId: flowId,
        generationSource: '',
        type: 'action',
        order: String(requested.order),
        parent: actParent,
        uiUniqueIdentifier,
        parentUiId: actParent,
        metadata: JSON.stringify(parseMaybeJson(actionDefinition.definition.metadata, {})),
        inputs: insertInputs,
      });
      changedActionInputs.set(uiUniqueIdentifier, new Set(Object.keys(requested.inputs || {})));
      if (!Object.keys(requested.inputs || {}).length) changes.push({ component: 'action', order: requested.order, type: requested.type, input: 'insert', before: null, after: { parent: stringValue(actionInserts.at(-1).parent) } });
      const insertInputByName = new Map(insertInputs.map(i => [i.name, i.value?.value]));
      for (const [input, after] of Object.entries(requested.inputs || {})) {
        const normalizedAfter = insertInputByName.has(input) ? insertInputByName.get(input) : after;
        const resolvedAfter = typeof normalizedAfter === 'string' ? resolveStepPill(normalizedAfter) : normalizedAfter;
        changes.push({ component: 'action', order: requested.order, type: requested.type, input, before: null, after: resolvedAfter });
        collectPills(resolvedAfter, uiUniqueIdentifier, input);
      }
    } else {
      const existing = await resolveExistingAction(sdk, existingActions, requested, index);
      const resolvedRequest = { ...requested, inputs: resolveStepInputs(requested.inputs) };
      const update = buildActionUpdate(existing, resolvedRequest, index);
      const moved = ['parent', 'parentOrder', 'parentUiId'].some(k => requested[k] !== undefined);
      if (!update.inputs && !moved) continue;
      if (moved) {
        const parent = resolveLink([requested.parentUiId, requested.parentOrder, requested.parent], 'parent', existing.uiUniqueIdentifier);
        update.parent = parent; update.parentUiId = parent;
        changes.push({ component: 'action', order: requested.order, type: requested.type, input: 'parent', before: stringValue(existing.parent || existing.parentUiId), after: parent });
      }
      actionUpdates.push(update);
      const uiId = stringValue(existing.uiUniqueIdentifier || existing.ui_unique_identifier);
      if (actionTargets.has(uiId)) throw new Error(`Duplicate action update for order ${requested.order}; combine input changes in one action entry`);
      actionTargets.set(uiId, existing);
      changedActionInputs.set(uiId, new Set(Object.keys(requested.inputs)));
      for (const { name: input, value: { value: resolvedAfter } } of update.inputs || []) {
        changes.push({ component: 'action', order: requested.order, type: requested.type, input, before: inputRawValue(inputList(existing).find(field => field.name === input)), after: resolvedAfter });
        collectPills(resolvedAfter, uiId, input);
      }
    }
  }

  // Deterministically shift every existing step at or after a target order up by
  // one, preserving each step's identity and rewriting the leading component of
  // nested `parent➛child` orders so children follow their parent. Only reached
  // for an explicit `insert: true`, which validation keeps as its own update.
  function shiftStepsFrom(targetOrder) {
    const affected = [...registry.values()].filter(entry => {
      const parts = String(entry.order).split('➛');
      return parts.every(part => /^\d+$/.test(part)) && Number(parts[0]) >= targetOrder;
    });
    affected.sort((a, b) => Number(String(b.order).split('➛')[0]) - Number(String(a.order).split('➛')[0]));
    for (const entry of affected) {
      const oldOrder = String(entry.order);
      const parts = oldOrder.split('➛');
      parts[0] = String(Number(parts[0]) + 1);
      const newOrder = parts.join('➛');
      registry.delete(oldOrder);
      registry.set(newOrder, { ...entry, order: newOrder });
      byUi.set(entry.uiUniqueIdentifier, { ...entry, order: newOrder });
      actionUiMap.delete(oldOrder); logicUiMap.delete(oldOrder); subflowUiMap.delete(oldOrder);
      if (entry.kind === 'action') actionUiMap.set(newOrder, entry.uiUniqueIdentifier);
      else if (entry.kind === 'logic') logicUiMap.set(newOrder, entry.uiUniqueIdentifier);
      else subflowUiMap.set(newOrder, entry.uiUniqueIdentifier);
      if (entry.kind === 'action') actionUpdates.push({ uiUniqueIdentifier: entry.uiUniqueIdentifier, type: 'action', order: newOrder });
      // All native flow-logic mutations carry the `flowlogic` discriminator;
      // `logic` is the input kind, not a provider value.
      else if (entry.kind === 'logic') flowLogicUpdates.push({ uiUniqueIdentifier: entry.uiUniqueIdentifier, type: 'flowlogic', order: newOrder });
      else {
        const id = findId(entry, ['sysId', 'sys_id', 'id']);
        if (!id) throw new Error(`Existing subflow at order ${oldOrder} has no identity to renumber`);
        subflowUpdates.push({ id, uiUniqueIdentifier: entry.uiUniqueIdentifier, type: 'subflow', order: newOrder });
      }
      changes.push({ component: entry.kind, order: oldOrder, type: entry.name || '', input: 'order', before: oldOrder, after: newOrder });
      existingOrders.delete(oldOrder);
      existingOrders.add(newOrder);
    }
  }
  for (const sf of subflowSpecs) {
    const order = String(sf.order);
    const { resolved, uiUniqueIdentifier } = subflowPlans.get(order);
    if (resolved) {
      const resolvedInputs = resolveStepInputs(sf.inputs);
      const insertInputs = buildTypedInputs({ type: resolved.name, inputs: resolvedInputs }, resolved.schema);
      Object.assign(pendingSteps.find(step => step.uiUniqueIdentifier === uiUniqueIdentifier), { inputs: insertInputs });
      const sfParent = resolveLink([sf.parentUiId, sf.parentOrder, sf.parent], 'parent', uiUniqueIdentifier);
      subflowInserts.push({
        subflowSysId: resolved.subflowSysId,
        flowSysId: flowId,
        generationSource: '',
        type: 'subflow',
        order,
        parent: sfParent,
        uiUniqueIdentifier,
        parentUiId: sfParent,
        comment: sf.comment || '',
        inputs: insertInputs,
        ...(sf.waitForCompletion !== undefined ? { waitForCompletion: { name: 'wait_for_completion', value: String(Boolean(sf.waitForCompletion)) } } : {}),
      });
      changedSubflowInputs.set(uiUniqueIdentifier, new Set(Object.keys(sf.inputs || {})));
      const insertInputByName = new Map(insertInputs.map(i => [i.name, i.value?.value]));
      for (const [input, after] of Object.entries(sf.inputs || {})) {
        const normalizedAfter = insertInputByName.has(input) ? insertInputByName.get(input) : after;
        const resolvedAfter = typeof normalizedAfter === 'string' ? resolveStepPill(normalizedAfter) : normalizedAfter;
        changes.push({ component: 'subflow', order: sf.order, type: resolved.name, input, before: null, after: resolvedAfter });
        collectPills(resolvedAfter, uiUniqueIdentifier, input);
      }
    } else {
      const existing = existingSubflows.find(s => String(s.order) === order);
      if (!existing) throw new Error(`Subflow at order ${sf.order} was not found`);
      const target = String(sf.subflow ?? sf.subflowSysId ?? '');
      const savedName = stringValue(existing.subFlow?.name || existing.subflow?.name || existing.subflowName || existing.name);
      const savedIds = [existing.subflowSysId, existing.subFlow?.id, existing.subflow?.sysId].map(stringValue);
      if (target && target !== savedName && !savedIds.includes(target) && (isSysId(target) || !savedName)) {
        const wanted = await resolveSubflowDefinition(sdk, instance, target, scope);
        if (!savedIds.includes(wanted.id) && !savedIds.includes(wanted.subflowSysId) && wanted.name !== savedName) throw new Error(`The subflow step at order ${sf.order} calls ${savedName || savedIds.find(Boolean)}, not ${wanted.name}. To replace it, add ${sf.order} to deleteSteps. No content write attempted.`);
        if (!Object.keys(sf).some(key => !['order', 'subflow', 'subflowSysId'].includes(key) && !(key === 'inputs' && !Object.keys(sf.inputs).length))) continue;
      }
      const uiId = stringValue(existing.uiUniqueIdentifier || existing.ui_unique_identifier);
      const existingId = findId(existing, ['sysId', 'id', 'sys_id']);
      const names = inputList(existing).map(field => field.name);
      const absent = Object.keys(sf.inputs || {}).filter(name => !names.includes(name));
      if (absent.length) throw new Error(`The subflow step at order ${sf.order} has no input ${absent.join(', ')}; it has ${names.join(', ') || 'none'}. No content write attempted.`);
      const resolvedInputs = resolveStepInputs(sf.inputs);
      const updateInputs = inputList(existing).map(field => {
        const hasChange = Object.prototype.hasOwnProperty.call(resolvedInputs, field.name);
        const value = hasChange ? textInput(resolvedInputs[field.name] ?? '', field) : inputRawValue(field);
        return {
          id: field.id || field.name,
          name: field.name,
          children: Array.isArray(field.children) ? field.children : [],
          displayField: stringValue(field.displayField || field.display_field || ''),
          scriptActive: Boolean(field.scriptActive),
          ...(field.parameter ? { parameter: actionInputParameter(field) } : {}),
          value: { schemaless: false, schemalessValue: '', value },
          displayValue: { schemaless: false, schemalessValue: '', value },
        };
      });
      const update = {
        id: existingId,
        subflowSysId: stringValue(existing.subflowSysId),
        flowSysId: flowId,
        generationSource: stringValue(existing.generationSource || ''),
        type: 'subflow',
        order,
        parent: stringValue(existing.parent || ''),
        uiUniqueIdentifier: uiId,
        parentUiId: stringValue(existing.parentUiId || existing.parent || ''),
        comment: sf.comment !== undefined ? sf.comment : stringValue(existing.comment || ''),
        inputs: updateInputs,
        ...(sf.waitForCompletion !== undefined ? { waitForCompletion: { name: 'wait_for_completion', value: String(Boolean(sf.waitForCompletion)) } } : {}),
      };
      if (['parent', 'parentOrder', 'parentUiId'].some(k => sf[k] !== undefined)) {
        const parent = resolveLink([sf.parentUiId, sf.parentOrder, sf.parent], 'parent', uiId);
        update.parent = parent; update.parentUiId = parent;
      }
      for (const [input, before, after] of [['parent', stringValue(existing.parent || existing.parentUiId), update.parent], ['comment', stringValue(existing.comment), update.comment], ['waitForCompletion', stringValue(existing.waitForCompletion), sf.waitForCompletion === undefined ? stringValue(existing.waitForCompletion) : String(Boolean(sf.waitForCompletion))]]) {
        if (before !== after) changes.push({ component: 'subflow', order: sf.order, type: savedName || target, input, before, after });
      }
      subflowUpdates.push(update);
      subflowTargets.set(uiId, existing);
      changedSubflowInputs.set(uiId, new Set(Object.keys(sf.inputs || {})));
      for (const [input, after] of Object.entries(sf.inputs || {})) {
        const resolvedAfter = typeof after === 'string' ? resolveStepPill(after) : after;
        changes.push({ component: 'subflow', order: sf.order, type: sf.subflow || sf.subflowSysId, input, before: inputRawValue(inputList(existing).find(field => field.name === input)), after: resolvedAfter });
        collectPills(resolvedAfter, uiId, input);
      }
    }
  }
  return { resolveStepValue, register };
}

// The creation patch leaves this user holding Flow Designer's edit lock on the new flow, which refuses their
// next `flows update`. The flow did not exist before this command, so a lock with no other editor is its own.
async function releaseCreateLease(sdk, instance, flowId) {
  try {
    const status = await readFlowSafeEditStatus(sdk, instance, flowId);
    if (status.currentEditor) return { status: 'held_by_other', currentEditor: status.currentEditor, warning: `${status.currentEditor} has the flow open in Flow Designer; their edit lock was left alone` };
    if (!status.canUserEdit) return { status: 'absent' };
    await releaseOwnFlowSafeEdit(sdk, instance, flowId);
    return { status: 'released' };
  } catch (error) {
    return { status: 'unconfirmed', warning: `The edit lock on the flow may still be held (${error.message}); release it with \`jsn flows unlock ${flowId}\`` };
  }
}

async function removeFailedDraft(sdk, flowId) {
  try {
    await sdk.delete('sys_hub_flow', flowId);
    const left = await sdk.list('sys_hub_flow', new URLSearchParams({ sysparm_query: `sys_id=${flowId}`, sysparm_limit: '1', sysparm_fields: 'sys_id' }));
    return left.length ? 'it is still there after a delete request' : '';
  } catch (error) {
    return `removing it failed: ${error.message}`;
  }
}

export async function createFlowFromManifest(sdk, instance, inputManifest, options = {}) {
  const manifest = validateFlowManifest(inputManifest);
  const scope = manifest.scope;
  if (sdk.mutationContext?.verified) {
    const { assertMutationScope } = await import('./intended-context.js');
    assertMutationScope(sdk.mutationContext, scope, 'Flow creation transaction');
  }
  const idFactory = options.idFactory || (() => randomUUID());
  const readUpdateSet = options.readUpdateSet || (async () => null);
  const snapshots = [];
  let captureContext;
  try {
    captureContext = await resolveCaptureContext(options, readUpdateSet);
  } catch (error) {
    throw new Error(`Flow creation refused before any content write: capture context could not be established. ${error.message}`, { cause: error });
  }

  const actionInstances = [];
  const flowLogicInserts = [];
  const subflowInserts = [];
  const flowVariableInserts = buildFlowVariableInserts(manifest.flowVariables || manifest.variables || [], { idFactory });
  const labelCacheInserts = [];
  const pendingSteps = [];
  const pills = [];
  const collectPills = (value, uiUniqueIdentifier, inputName) => {
    for (const match of String(value).matchAll(/\{\{([^}]+)\}\}/g)) pills.push({ name: match[1], uiUniqueIdentifier, inputName });
  };
  const isSubflow = String(manifest.type || 'flow').toLowerCase().trim() === 'subflow';
  const manifestActions = manifest.actions || [];
  const manifestSubflows = manifest.subflows || manifest.subFlows || [];
  const nextBaseOrder = manifestActions.length + (manifest.flowLogics || manifest.logic || []).length;
  const orderedManifest = {
    ...manifest,
    actions: manifestActions.map((a, index) => ({ ...a, order: a.order ?? index + 1, inputs: a.inputs || {} })),
    ...(manifestSubflows.length ? { subflows: manifestSubflows.map((sf, index) => ({ ...sf, order: sf.order ?? (nextBaseOrder + index + 1), inputs: sf.inputs || {} })) } : {}),
  };
  const subflowTypeMeta = (rawType) => {
    const t = String(rawType || 'string').toLowerCase().trim();
    const map = {
      string: { type: 'string', label: 'String' },
      integer: { type: 'integer', label: 'Integer' },
      boolean: { type: 'boolean', label: 'True/False' },
      choice: { type: 'choice', label: 'Choice' },
      reference: { type: 'reference', label: 'Reference' },
    };
    return map[t] || { type: t, label: t.charAt(0).toUpperCase() + t.slice(1) };
  };
  const inputInserts = isSubflow ? (manifest.inputs || []).map((inp, idx) => {
    const uid = idFactory();
    const meta = subflowTypeMeta(inp.type);
    const entry = {
      label: inp.label || inp.name,
      name: inp.name,
      type: meta.type,
      type_label: meta.label,
      order: inp.order ?? idx + 1,
      mandatory: Boolean(inp.mandatory),
      readonly: Boolean(inp.readonly),
      reference: inp.reference || '',
      reference_display: inp.reference_display || '',
      ref_qual: inp.ref_qual || '',
      table: inp.table || '',
      defaultValue: inp.defaultValue !== undefined ? String(inp.defaultValue) : '',
      attributes: `sourceUiUniqueId=,sourceType=,sourceId=,uiUniqueId=${uid},`,
    };
    if (meta.type === 'choice' && Array.isArray(inp.choices) && inp.choices.length) {
      entry.id = uid;
      entry.hint = inp.hint || '';
      entry.maxsize = inp.maxsize ?? 32;
      entry.choiceOption = '3';
      entry.columnName = '';
      entry.choices = inp.choices.map((c, ci) => typeof c === 'string'
        ? { label: c, order: ci + 1, value: c }
        : { label: c.label || c.value, order: c.order ?? ci + 1, value: c.value });
      entry.defaultChoices = entry.choices;
      if (!entry.defaultValue) entry.defaultValue = entry.choices[0].value;
    }
    return entry;
  }) : [];
  const outputInserts = isSubflow ? (manifest.outputs || []).map((out, idx) => {
    const uid = idFactory();
    const meta = subflowTypeMeta(out.type);
    const defaultVal = out.defaultValue !== undefined ? String(out.defaultValue) : '';
    return {
      label: out.label || out.name,
      name: out.name,
      type: meta.type,
      type_label: meta.label,
      order: out.order ?? idx + 1,
      readonly: Boolean(out.readonly),
      reference: out.reference || '',
      reference_display: out.reference_display || '',
      ref_qual: out.ref_qual || '',
      choiceOption: '',
      table: out.table || '',
      defaultValue: defaultVal,
      attributes: `sourceUiUniqueId=,sourceType=,sourceId=,uiUniqueId=${uid},`,
      uiDisplayType: meta.type,
      uiDisplayTypeLabel: meta.label,
      value: defaultVal,
    };
  }) : [];
  const triggerDefinition = isSubflow
    ? null
    : (manifest.trigger.template
      ? await resolveTriggerTemplate(sdk, instance, manifest.trigger.template)
      : await resolveTriggerDefinition(sdk, manifest.trigger.type));
  const pendingTrigger = isSubflow ? null : {
    name: triggerDefinition.name,
    trigger: true,
    table: manifest.trigger.table ?? manifest.trigger.inputs?.table,
    outputs: triggerDefinition.isTemplate
      ? (triggerDefinition.triggerDefinition ? await readTriggerOutputDefinitions(sdk, triggerDefinition.triggerDefinition) : [])
      : await readTriggerOutputDefinitions(sdk, triggerDefinition.sysId),
  };
  if (pendingTrigger) pendingSteps.push(pendingTrigger);
  const { resolveStepValue, register } = await planManifestSteps({ manifest: orderedManifest, beforeDefinition: {}, existingActions: [], existingOrders: new Set(), actionUiMap: new Map(), logicUiMap: new Map(), subflowUiMap: new Map(), pendingSteps, idFactory, sdk, instance, scope, flowId: '', actionInserts: actionInstances, actionUpdates: [], flowLogicInserts, subflowInserts, subflowUpdates: [], actionTargets: new Map(), changedActionInputs: new Map(), subflowTargets: new Map(), changedSubflowInputs: new Map(), changes: [], collectPills });
  if (manifest.errorHandling !== undefined) await planErrorHandling({ sdk, instance, scope, flowId: '', beforeDefinition: {}, existingActions: [], actionInserts: actionInstances, actionUpdates: [], flowLogicInserts, flowLogicUpdates: [], changes: [], idFactory, actionUiMap: new Map(), pendingSteps, changedActionInputs: new Map(), collectPills, errorHandlingInput: manifest.errorHandling, subflowInserts, subflowUpdates: [], resolveStepValue, register });
  const pendingWithSubflow = [
    ...pendingSteps,
    ...(isSubflow ? [{ subflow: true, inputs: inputInserts }] : []),
  ];
  for (const pill of pills) {
    const binding = await bindPill(sdk, {}, pill.name, '', pendingWithSubflow);
    const previous = labelCacheInserts.find(e => e.name === pill.name);
    if (previous) {
      if (!previous.usedInstances.some(i => i.uiUniqueIdentifier === pill.uiUniqueIdentifier && i.inputName === pill.inputName)) previous.usedInstances.push({ uiUniqueIdentifier: pill.uiUniqueIdentifier, inputName: pill.inputName });
    } else labelCacheInserts.push(labelCacheEntry({ name: pill.name, label: binding.label, type: binding.type, baseType: binding.type, usedInstances: { [pill.uiUniqueIdentifier]: [pill.inputName] } }));
  }

  validateFinalStepPlan({}, actionInstances, [], [], flowLogicInserts, [], [], subflowInserts, [], []);
  // Built before the flow exists, so a refused trigger input or stage leaves no
  // draft behind. The flow id is filled in once the parent POST returns it.
  const trigger = isSubflow ? null : await buildCreateTrigger(sdk, 'pending', manifest, triggerDefinition, options);
  const setsCondition = trigger && (manifest.trigger.condition !== undefined || CONDITION_INPUT_NAMES.some(name => manifest.trigger.inputs?.[name] !== undefined));
  const triggerCondition = setsCondition ? await readTriggerCondition(sdk, triggerDefinition.type, trigger.inputs) : undefined;
  let manifestStages = manifest.stages || [];
  if ((manifest.stageTemplate || manifest.stageSet) && manifestStages.length === 0) {
    manifestStages = await resolveStageTemplate(sdk, manifest.stageTemplate || manifest.stageSet);
  }

  let parentResponse;
  try {
    parentResponse = await mutationContext('parent_create', readUpdateSet, snapshots, () => sdk.request(`${instance}${FLOW_ENDPOINT}?param_only_properties=true&sysparm_transaction_scope=${encodeURIComponent(scope)}`, {
      method: 'POST',
      body: JSON.stringify(buildFlowProperties(manifest)),
    }));
  } catch (error) {
    await reconcileAmbiguousCreate(sdk, manifest);
    throw error;
  }
  const flowId = findId(parentResponse, ['sys_id', 'sysId', 'flowId', 'id']);
  if (!flowId) throw new Error('Flow creation response did not include a Flow ID');
  // What the content patch did: not sent or rejected, saved, or (a timeout, a gateway error) unknown.
  let content = 'unsent';
  try {
    const parentSnapshot = snapshots.find(snapshot => snapshot.label === 'parent_create');
    if (parentSnapshot) {
      parentSnapshot.capture_before = unavailableCapture('flow ID was not known before parent creation');
      await addPostMutationCapture(parentSnapshot, sdk, readUpdateSet, flowId);
    }
    // A newly POSTed ProcessFlow has NO trigger (verified live: triggerInstances
    // comes back empty), so the trigger is inserted by the same snFlowDesigner
    // patch as the actions. There is nothing to read back from the parent apart
    // from the flow identity.
    if (trigger) trigger.flowSysId = flowId;
    for (const action of actionInstances) action.flowSysId = flowId;
    for (const logic of flowLogicInserts) logic.flowSysId = flowId;
    for (const sf of subflowInserts) sf.flowSysId = flowId;

    const patchResponse = await mutationContext('trigger_and_actions_patch', readUpdateSet, snapshots, async () => {
      content = 'unknown';
      let response;
      try {
        response = await sdk.request(`${instance}${GRAPHQL_ENDPOINT}`, {
          method: 'POST',
          body: JSON.stringify({ query: buildFlowPatchMutation({ flowId, trigger, actions: actionInstances, flowLogicInserts, subflowInserts, flowVariableInserts, labelCacheInserts, inputInserts, outputInserts }), variables: {} }),
        });
      } catch (error) {
        if (error.status >= 400 && error.status < 500) content = 'rejected';
        throw error;
      }
      content = 'rejected';
      assertGraphQLSuccess(response, isSubflow ? 'Subflow patch' : 'Flow trigger/action patch');
      content = 'saved';
      return response;
    }, updateSet => readUpdateSetCapture(sdk, updateSet, flowId));
    const insertedTrigger = isSubflow ? null : insertedTriggers(patchResponse)[0];
    if (!isSubflow && !insertedTrigger) throw new Error('Flow trigger insert returned no trigger identity');
    const inserted = insertedActions(patchResponse);
    if (inserted.length !== actionInstances.length) throw new Error(`Flow action patch returned ${inserted.length} inserted action identities; expected ${actionInstances.length}`);

    // Stages carry componentIndexes that name flow-step orders, so placement
    // runs after the actions exist — the same order Flow Designer uses.
    const stageInserts = buildStageInserts(manifestStages, { idFactory, flowId });
    if (stageInserts.length) {
      const stageResponse = await mutationContext('stage_placement', readUpdateSet, snapshots, () => sdk.request(`${instance}${GRAPHQL_ENDPOINT}`, {
        method: 'POST',
        body: JSON.stringify({ query: buildFlowStageMutation({ flowId, inserts: stageInserts }), variables: {} }),
      }), updateSet => readUpdateSetCapture(sdk, updateSet, flowId));
      assertGraphQLSuccess(stageResponse, 'Flow stage placement');
    }

    const processflow = await readProcessFlow(sdk, instance, flowId, scope);
    verifyCreatedFlowReadback({ flowId, processflow, trigger, triggerCondition, insertedTrigger, actionInstances, inserted, stageInserts, inputInserts, outputInserts, flowVariableInserts });
    assertStagesPlaced(processflow, stageInserts, flowId);
    assertInsertedIdentities(patchResponse, processflow, flowLogicInserts, 'logic', flowId);
    assertInsertedIdentities(patchResponse, processflow, subflowInserts, 'subflow', flowId);
    assertStepReadback(processflow, actionInstances, 'action', flowId);
    assertStepReadback(processflow, flowLogicInserts, 'logic', flowId);
    assertStepReadback(processflow, subflowInserts, 'subflow', flowId);
    for (const entry of labelCacheInserts) if (!readLabelCache(processflow).some(e => e.name === entry.name && e.label)) throw new Error(`Flow ${flowId} did not persist data pill ${entry.name}`);
    const { version } = await mutationContext('autosave_version', readUpdateSet, snapshots, () => createVerifiedFlowVersion(sdk, {
      instance, flowId, scope, type: 'Autosave', annotation: 'JSN flow create',
    }), updateSet => readUpdateSetCapture(sdk, updateSet, flowId));
    // Verify capture against the pre-write intended update set so a concurrent
    // switch during creation is reported as misrouted rather than captured.
    const intendedUpdateSet = captureContext?.intended || snapshots[0]?.before || null;
    const safeEditLease = await releaseCreateLease(sdk, instance, flowId);
    const updateSetCapture = await readUpdateSetCapture(sdk, intendedUpdateSet, flowId, {
      locateElsewhere: true,
      versionId: idValue(version?.sys_id || version?.sysId),
      capturePolls: options.capturePolls ?? DEFAULT_CAPTURE_POLLS,
      capturePollDelayMs: options.capturePollDelayMs ?? DEFAULT_CAPTURE_POLL_DELAY_MS,
    });

    const triggerReadback = isSubflow ? null : (findArray(processflow, 'triggerInstances')[0] || {});
    return {
      flow: { id: flowId, name: manifest.name, type: isSubflow ? 'subflow' : 'flow', status: 'draft', active: false },
      trigger: isSubflow ? null : { ...triggerReadback, id: findId(triggerReadback, ['sysId', 'sys_id', 'id']) || findId(insertedTrigger || {}, ['sysId', 'sys_id', 'id']) },
      actions: inserted,
      processflow,
      definition_readback: { available: true, status: 'read_back', flow_id: flowId },
      version,
      ...(captureContext ? { capture_context: captureContext } : {}),
      update_set_capture: updateSetCapture,
      update_set_mutations: snapshots,
      safe_edit_lease: safeEditLease,
      lifecycle: { published: false, supported: ['draft', 'autosave'], deferred: DEFERRED_LIFECYCLE },
    };
  } catch (error) {
    // Creation is two-stage, so a failure after the parent POST leaves a draft. Remove it when its content was
    // never saved; keep one that holds it, or may still be receiving it, and give the command that deletes it.
    const reconciliation = `reconciliation: ${JSON.stringify(snapshots)}`;
    const removal = content === 'saved' ? 'its trigger and steps were saved, so it was kept'
      : content === 'unknown' ? 'whether its steps were saved is unknown, so it was kept'
        : await removeFailedDraft(sdk, flowId);
    if (!removal) throw new Error(`Flow creation failed and the draft it made (${flowId}) was removed: ${error.message}; ${reconciliation}`, { cause: error });
    const lease = await releaseCreateLease(sdk, instance, flowId);
    throw new Error(`Flow ${flowId} creation incomplete and left orphan draft flow ${flowId} (${removal}). Inspect it with \`jsn flows show ${flowId}\`, or remove it with \`jsn flows delete ${flowId}\` before retrying${lease.warning ? `. ${lease.warning}` : ''}: ${error.message}; ${reconciliation}`, { cause: error });
  }
}

// Flow Designer renders a canvas pill from the `label` of its label_cache entry;
// the ProcessFlow read exposes that cache as `labelCacheAsJsonString` (a JSON
// string), never as a `label_cache` array. Reading the wrong field is how a
// write ends up with an entry that has a name and no label to draw.
function normalizeUsedInstances(used) {
  const out = new Map();
  const add = (uiId, inputName) => {
    if (!uiId || !inputName) return;
    if (!out.has(uiId)) out.set(uiId, []);
    const names = out.get(uiId);
    if (!names.includes(inputName)) names.push(inputName);
  };
  if (Array.isArray(used)) {
    for (const entry of used) add(stringValue(entry?.uiUniqueIdentifier), stringValue(entry?.inputName));
  } else if (used && typeof used === 'object') {
    for (const [uiId, names] of Object.entries(used)) {
      for (const name of (Array.isArray(names) ? names : [names])) add(uiId, stringValue(name));
    }
  }
  const result = {};
  for (const [uiId, names] of out) result[uiId] = names;
  return result;
}

export function readLabelCache(definition) {
  const raw = definition?.labelCacheAsJsonString ?? definition?.label_cache ?? definition?.labelCache;
  let entries = raw;
  if (typeof raw === 'string') {
    try { entries = raw.trim() ? JSON.parse(raw) : []; } catch { entries = []; }
  }
  if (!Array.isArray(entries)) return [];
  return entries
    .map(entry => ({
      name: stringValue(entry?.name),
      label: stringValue(entry?.label),
      type: stringValue(entry?.type),
      baseType: stringValue(entry?.base_type || entry?.baseType),
      usedInstances: normalizeUsedInstances(entry?.usedInstances),
    }))
    .filter(entry => entry.name);
}

const CATCH_PILLS = [
  { name: '__status__.message', parameter: { label: 'Error Status➛Message', type: 'string' } },
  { name: '__status__.code', parameter: { label: 'Error Status➛Code', type: 'integer' } },
];
const FOR_EACH_PILLS = [{ name: 'item', parameter: { label: 'Record', type: 'reference' } }];
const LOGIC_PILLS = new Map([
  ['35d60003e6022010a5e40cdd1254dd23', { name: 'Error Handler', inputs: CATCH_PILLS }],
  ['35d60003e6022010a5e40cdd1254dd21', { name: 'Catch', inputs: CATCH_PILLS }],
  [FLOW_LOGIC_DEFINITIONS['for each'].id, { name: 'For Each', inputs: FOR_EACH_PILLS }],
]);

// The table a trigger or step reads or writes: the record its document id outputs hold.
const recordTable = step => ['table_name', 'table'].map(name => inputRawValue(inputList(step).find(input => input.name === name) || {})).find(value => /^\w+$/.test(value ?? ''));

// The list a For Each goes through, as the name of its pill: `<step>.Records`.
const listedPill = inputs => inputList({ inputs }).map(input => /^\{\{([^{}.]+\.[^{}.]+)\}\}$/.exec(inputRawValue(input) ?? '')?.[1]).find(Boolean);

// Every trigger and step whose fields can be a pill. `pending` covers steps this
// same manifest is inserting: their identity and schema already exist here even
// though the flow does not carry them yet.
function pillSources(definition, pending) {
  return [
    ...findArray(definition, 'triggerInstances').map(step => ({ ...step, trigger: true })),
    ...findExistingActions(definition).map(step => ({ ...step, outputs: [...(step.outputs || []), ...(step.actionType?.outputs || [])], trigger: false })),
    ...findExistingSubflows(definition).map(step => ({ ...step, name: stringValue(step.subFlow?.name || step.name), outputs: step.outputs || step.subFlow?.outputs, trigger: false })),
    ...pending.filter(step => step.subflow !== true).map(step => ({ ...step, trigger: step.trigger === true })),
    ...findArray(definition, 'flowLogicInstances').map(step => ({ ...step, items: listedPill(step.inputs), inputs: [], ...LOGIC_PILLS.get(stringValue(step.definitionId)), trigger: false })),
  ].map(step => ({ ...step, table: step.table || recordTable(step), name: stringValue(step.name), order: stringValue(step.order) || '1', uiId: stringValue(step.uiUniqueIdentifier || step.ui_unique_identifier) }));
}

// An If compares by the type its pill is saved with, and `current` is a document id, which equals no field value. So a
// pill for a field of a record is saved with that field's own type, as Flow Designer saves it. A field that cannot be
// looked up is saved as a string, which compares by the field's value.
async function bindPill(sdk, definition, pillName, flowId, pending) {
  const binding = resolvePillBinding(definition, pillName, flowId, pending);
  const path = pillName.includes('.__status__.') ? [] : pillName.split('.').slice(2);
  let { label, type, table } = binding;
  for (const name of path) {
    const column = table && await readColumn(sdk, table, name);
    if (!column) return { label, type: /^(document_id|reference)$/.test(binding.type) ? 'string' : binding.type };
    label += `➛${stringValue(column.column_label) || name}`;
    type = ['1', '3'].includes(stringValue(column.choice)) ? 'choice' : stringValue(column.internal_type);
    table = stringValue(column.reference);
  }
  return { label, type };
}

async function readColumn(sdk, table, element) {
  const tables = (await loadHierarchy(sdk, table)).map(node => node.name);
  const rows = await sdk.listStrict('sys_dictionary', new URLSearchParams({ sysparm_query: `nameIN${tables.join(',')}^element=${element}`, sysparm_fields: 'name,column_label,internal_type,choice,reference', sysparm_display_value: 'false', sysparm_limit: '50' }));
  return tables.map(name => rows.find(row => stringValue(row.name) === name)).find(Boolean);
}

const subflowInputFields = (definition, pending) => [...(definition?.inputs || definition?.flowInputs || []), ...pending.filter(p => p?.subflow === true).flatMap(p => p.inputs || [])];

function sourcePills(step) {
  const key = step.trigger ? `${step.name}_1` : /^\d+$/.test(step.order) ? `step_${step.order}` : step.uiId;
  const fields = step.outputs?.length ? step.outputs : [...LOGIC_PILLS.values()].some(logic => logic.name === step.name) ? step.inputs : [];
  return fields.map(field => stringValue(field?.name)).filter(name => name && (!name.startsWith('__') || name.startsWith('__status__'))).map(name => `{{${key}.${name}}}`);
}

function unresolvedPill(reason, pillName, definition, pending, flowId, only) {
  const own = only ? sourcePills(only) : [];
  const pills = own.length ? own : [
    ...pillSources(definition, pending).flatMap(sourcePills),
    // A flow's own inputs are its trigger's outputs, listed above.
    ...(stringValue(definition?.type) === 'flow' ? [] : subflowInputFields(definition, pending)).map(field => `{{subflow.${stringValue(field?.name)}}}`),
  ];
  const known = pills.length ? `${own.length ? 'It has' : 'Pills that do'}: ${listPills(pills)}` : 'This flow has no step or trigger output to use';
  // The planner has already swapped a step's order or name for its identity; quote the order back.
  const quoted = only && !only.trigger && /^\d+$/.test(only.order) ? pillName.replace(/^[^.]+/, `step_${only.order}`) : pillName;
  return new Error(`Data pill {{${quoted}}} does not resolve${flowId ? ` in flow ${flowId}` : ''}: ${reason}. ${known}. No content write attempted.`);
}

// A pill no label_cache entry covers still needs a label the canvas can draw.
// Resolve the producing step and the field it names, then build the label Flow
// Designer itself would: `Trigger - <trigger>➛<input>` or `<order> - <action>➛<input>`.
export function resolvePillBinding(definition, pillName, flowId, pending = []) {
  const separator = pillName.indexOf('.');
  const stepKey = separator > 0 ? pillName.slice(0, separator) : pillName;
  const remainder = separator > 0 ? pillName.slice(separator + 1) : '';
  const fieldName = remainder.startsWith('__status__.') ? remainder : remainder.split('.')[0];
  const fail = (reason, only) => { throw unresolvedPill(reason, pillName, definition, pending, flowId, only); };
  if (stepKey === 'subflow') {
    const match = subflowInputFields(definition, pending).find(inp => stringValue(inp?.name) === fieldName);
    if (!match) return fail(`the subflow has no input "${fieldName}"`);
    const baseLabel = stringValue(match.label) || stringValue(match.name) || fieldName;
    const suffix = remainder.includes('.') ? `➛${remainder.slice(fieldName.length + 1)}` : '';
    return { label: `Input - ${baseLabel}${suffix}`, type: stringValue(match.type) || 'string', table: stringValue(match.reference) };
  }
  const describe = (fields, name) => {
    const field = inputList({ inputs: fields }).find(entry => stringValue(entry?.name) === name);
    if (!field) return null;
    return {
      label: stringValue(field?.parameter?.label) || stringValue(field?.label) || stringValue(field?.parameter?.name) || String(field?.name ?? ''),
      type: stringValue(field?.parameter?.type) || stringValue(field?.type),
      table: stringValue(field?.reference) || stringValue(field?.parameter?.reference),
    };
  };

  let named;
  for (const step of pillSources(definition, pending)) {
    const matchesAlias = step.name && stepKey.startsWith(`${step.name}_`) && /^\d+$/.test(stepKey.slice(step.name.length + 1));
    if (!matchesAlias && stepKey !== step.uiId) continue;
    named ??= step;
    // Inputs and outputs both become draggable pills; look at each before failing.
    const field = describe(step.inputs, fieldName) || describe(step.outputs, fieldName);
    if (!field) continue;
    const prefix = step.trigger ? `Trigger - ${step.name}` : `${step.order} - ${step.name}`;
    return { label: `${prefix}➛${field.label}`, type: field.type, table: field.table || (step.items ? resolvePillBinding(definition, step.items, flowId, pending).table : field.type === 'document_id' || field.type === 'records' ? step.table : '') };
  }
  return named
    ? fail(`${named.trigger ? `the ${named.name} trigger` : `step ${named.order} (${named.name})`} has no output "${fieldName}"`, named)
    : fail(`no step or trigger is called "${stepKey}"`);
}

export async function updateFlowFromManifest(sdk, instance, identifier, inputManifest, options = {}) {
  let manifest = validateFlowUpdateManifest(inputManifest);
  const target = await resolveFlowForUpdate(sdk, identifier);
  const flowId = target.flowId;
  const lifecycle = target.lifecycle;
  const published = !lifecycle.draft;
  const targetScope = stringValue(target.flow.sys_scope) || stringValue(target.flow.scope);
  const scope = targetScope || manifest.scope;
  if (sdk.mutationContext?.verified) {
    const { assertMutationScope } = await import('./intended-context.js');
    assertMutationScope(sdk.mutationContext, targetScope, 'Resolved flow target');
    assertMutationScope(sdk.mutationContext, scope, 'Flow update transaction');
  }
  const readUpdateSet = options.readUpdateSet || (async () => null);
  if (!scope) throw new Error(`Flow ${flowId} has no transaction scope`);
  const snapshotId = stringValue(target.flow.master_snapshot);
  // A published/active target is judged by the provider, not by its lifecycle
  // label: read the definition and require security.can_write before any lock.
  const definitionRead = async () => {
    const definition = await readProcessFlow(sdk, instance, flowId, scope);
    assertDefinitionWritable(flowId, scope, lifecycle, definition);
    return definition;
  };
  let beforeDefinition = await definitionRead();
  // A legacy ProcessFlow read can expose the preceding version's timestamp
  // immediately after Autosave. Never substitute the newer Table timestamp into
  // an older definition: reread the whole document, then let safeEdit check it.
  const recordUpdated = stringValue(target.flow.sys_updated_on);
  if (recordUpdated && beforeDefinition.updated !== recordUpdated) {
    // A publish moves the record, not the definition, so a published flow may
    // legitimately report an older definition timestamp. The definition's own
    // `updated` is what safeEdit checks; only a draft must match its record.
    beforeDefinition = await definitionRead();
    if (!published && beforeDefinition.updated !== recordUpdated) throw new Error(`Flow ${flowId} definition is stale relative to its record; no edit session or content mutation attempted`);
  }
  // An export names the scope as the definition does, which need not be how the flow's record does.
  if (manifest.scope !== undefined && ![scope, stringValue(beforeDefinition.scope)].includes(manifest.scope)) throw new Error(`Flow ${flowId} scope does not match the update manifest. No content write attempted.`);
  const { changesToFlow } = await import('./flow-round-trip.js');
  // Variables of an older flow live only in the table the export read them from.
  const savedVariables = (manifest.flowVariables || manifest.variables)?.length && !beforeDefinition.flowVariables?.length
    ? await sdk.list('sys_hub_flow_variable', new URLSearchParams({ sysparm_query: `model=${flowId}^ORDERBYorder`, sysparm_limit: '200', sysparm_display_value: 'all', sysparm_fields: 'sys_id,name,element,label,internal_type,order,mandatory,read_only,attributes' }))
    : [];
  const reduced = changesToFlow(beforeDefinition, manifest, { flow: { name: target.flowName, type: stringValue(target.flow.type) }, flowVariables: savedVariables });
  const { logicEdits, kept, keptParts } = reduced;
  const unwritten = (changes, unchanged) => ({
    preview: Boolean(options.preview),
    ...(unchanged ? { unchanged, processflow: beforeDefinition } : {}),
    flow: { id: flowId, name: target.flowName, status: lifecycle.status, active: lifecycle.active },
    changes,
    ...(kept.length ? { kept_steps: kept } : {}),
    ...(keptParts.length ? { kept_values: keptParts } : {}),
    lifecycle: {
      published,
      active: lifecycle.active,
      executed: false,
      writable: true,
      lock_acquired: false,
      supported: supportedLifecycle(published),
      deferred: DEFERRED_LIFECYCLE,
    },
  });
  const differs = Object.keys(reduced.manifest).some(key => key !== 'scope');
  if (!differs && !logicEdits.length) return unwritten([], true);
  manifest = differs ? validateFlowUpdateManifest(reduced.manifest, { resolved: true }) : reduced.manifest;
  if (logicEdits.length && [manifest.subflows ?? manifest.subFlows ?? []].flat().some(entry => entry.insert === true)) throw new Error('A subflow insertion shifts existing step orders and cannot be combined with logic changes in one manifest; send the insertion as its own update. No content write attempted.');
  if (published && !snapshotId) throw new Error(`Flow ${flowId} is ${describeState(lifecycle)} but has no master_snapshot; refusing to edit without a published-definition baseline`);
  const snapshots = [];
  const triggerUpdates = [];
  const actionUpdates = [];
  const actionInserts = [];
  const actionDeletes = [];
  const flowVariableInserts = [];
  const flowLogicInserts = [];
  const flowLogicUpdates = [];
  const flowLogicDeletes = [];
  const subflowInserts = [];
  const subflowUpdates = [];
  const subflowDeletes = [];
  const labelCacheUpdates = [];
  let manifestStages = manifest.stages || [];
  if ((manifest.stageTemplate || manifest.stageSet) && manifestStages.length === 0) {
    const templateStages = await resolveStageTemplate(sdk, manifest.stageTemplate || manifest.stageSet);
    manifestStages = templateStages;
  }
  const stageInserts = buildStageInserts(manifestStages.filter(stage => stage.stageId === undefined), { idFactory: options.idFactory || (() => randomUUID()), flowId });
  const stageUpdates = buildStageUpdates((manifest.stages || []).filter(stage => stage.stageId !== undefined));
  const changedActionInputs = new Map();
  const actionTargets = new Map();
  const changedSubflowInputs = new Map();
  const subflowTargets = new Map();
  const changes = [];
  let triggerUpdate;
  let triggerChangedInputs = [];
  let triggerCondition;
  if (manifest.trigger !== undefined) {
    const currentTrigger = findArray(beforeDefinition, 'triggerInstances')[0];
    const existingTable = inputRawValue(inputList(currentTrigger).find(input => input.name === 'table'));
    // A non-record family has no table input, so only read a table descriptor
    // when a table is actually being set (or already is part of this trigger).
    const needsDescriptor = manifest.trigger.table !== undefined || Boolean(existingTable);
    const descriptor = needsDescriptor
      ? (options.readTableDescriptor
        ? await options.readTableDescriptor(manifest.trigger.table ?? existingTable)
        : await readTableDescriptor(sdk, manifest.trigger.table ?? existingTable))
      : null;
    const triggerPlan = updatedTrigger(beforeDefinition, manifest, descriptor);
    triggerUpdate = triggerPlan.update;
    triggerChangedInputs = triggerPlan.changedInputs;
    if (triggerPlan.conditionChanged) triggerCondition = await readTriggerCondition(sdk, triggerFamily(currentTrigger), triggerPlan.inputs);
    triggerUpdates.push(triggerUpdate);
    for (const name of triggerChangedInputs) {
      changes.push({ component: 'trigger', input: name, before: inputRawValue(inputList(currentTrigger).find(field => field.name === name)), after: inputRawValue(triggerUpdate.inputs.find(field => field.name === name)) });
    }
  }
  const existingActions = findExistingActions(beforeDefinition);
  const existingOrders = new Set(existingActions.flatMap(a => {
    const raw = String(a.order ?? '');
    const parts = raw.split('➛');
    return parts.length > 1 ? [raw, parts[parts.length - 1]] : [raw];
  }));
  const idFactory = options.idFactory || (() => randomUUID());
  const pillToInstances = new Map();
  const pendingSteps = [];
  const actionUiMap = new Map();
  const logicUiMap = new Map(); // order -> uiUniqueIdentifier
  const subflowUiMap = new Map();
  for (const a of existingActions) {
    const ui = stringValue(a.uiUniqueIdentifier || a.ui_unique_identifier);
    if (a.order && ui) actionUiMap.set(String(a.order), ui);
  }
  const existingSubflows = findExistingSubflows(beforeDefinition);
  for (const sf of existingSubflows) {
    const ui = stringValue(sf.uiUniqueIdentifier || sf.ui_unique_identifier);
    if (sf.order && ui) subflowUiMap.set(String(sf.order), ui);
  }
  // One input value can carry several pills; register every reference, not just
  // the first, or the later ones never reach label_cache and stay blank.
  const collectPills = (value, uiUniqueIdentifier, inputName) => {
    for (const match of String(value).matchAll(/\{\{([^}]+)\}\}/g)) {
      const pillName = match[1].trim();
      if (!pillName) continue;
      if (!pillToInstances.has(pillName)) pillToInstances.set(pillName, []);
      const instances = pillToInstances.get(pillName);
      if (!instances.some(entry => entry.uiUniqueIdentifier === uiUniqueIdentifier && entry.inputName === inputName)) {
        instances.push({ uiUniqueIdentifier, inputName });
      }
    }
  };

  const { resolveStepValue, register } = await planManifestSteps({ manifest, beforeDefinition, existingActions, existingOrders, actionUiMap, logicUiMap, subflowUiMap, pendingSteps, idFactory, sdk, instance, scope, flowId, actionInserts, actionUpdates, flowLogicInserts, flowLogicUpdates, subflowInserts, subflowUpdates, actionTargets, changedActionInputs, subflowTargets, changedSubflowInputs, logicEdits, changes, collectPills });

  const savedStages = stageList(beforeDefinition);
  const savedStageById = new Map(savedStages.map(stage => [stringValue(stage.stageId || stage.stage_id), stage]));
  // The provider replaces a flow's whole stage list when the patch inserts
  // stages, so an insert-only manifest silently drops the stages already there.
  // Refuse before any write rather than let the preservation check fail after.
  const namedStageIds = new Set(stageUpdates.map(update => update.stageId));
  const unlistedStages = savedStages.filter(stage => !namedStageIds.has(stringValue(stage.stageId || stage.stage_id)));
  if (stageInserts.length && unlistedStages.length) {
    const names = unlistedStages.map(stage => stringValue(stage.label)).filter(Boolean).join(', ');
    throw new Error(`Flow ${flowId} already has ${unlistedStages.length} stage(s) (${names}); inserting stages replaces the flow's stage list. Name every existing stage with its stageId in the manifest so it is kept. No content write attempted.`);
  }
  for (const update of stageUpdates) {
    const before = savedStageById.get(update.stageId);
    if (!before) throw new Error(`Flow ${flowId} has no stage ${update.stageId}; omit stageId to insert a new stage`);
    for (const [field, after] of Object.entries(update)) {
      if (field === 'stageId' || JSON.stringify(after) === JSON.stringify(before[field])) continue;
      changes.push({ component: 'stage', stage: stringValue(before.label), input: field, before: before[field], after });
    }
  }
  for (const insert of stageInserts) {
    changes.push({ component: 'stage', stage: insert.label, input: 'insert', before: null, after: { order: insert.order, componentIndexes: insert.componentIndexes } });
  }

  // Handle flowVariables insertion
  const requestedVariables = manifest.flowVariables || manifest.variables || [];
  const existingVars = beforeDefinition.flowVariables || [];
  for (const insert of buildFlowVariableInserts(requestedVariables, { existing: existingVars, idFactory })) {
    flowVariableInserts.push(insert);
    changes.push({ component: 'flowVariable', input: insert.name, before: null, after: { label: insert.label, type: insert.type, order: insert.order } });
  }

  // Handle deletions by step order or uiUniqueIdentifier
  const rawDeletes = manifest.deleteSteps || manifest.delete || manifest.deleteOrders || [];
  const deleteTargets = new Set((Array.isArray(rawDeletes) ? rawDeletes : [rawDeletes]).map(String));
  if (deleteTargets.size > 0) {
    const existingLogics = beforeDefinition.flowLogicInstances || beforeDefinition.flowLogics || [];
    for (const a of existingActions) {
      const uiId = stringValue(a.uiUniqueIdentifier || a.ui_unique_identifier);
      const targetId = stringValue(a.sysId || a.id || a.sys_id || uiId);
      if (deleteTargets.has(String(a.order)) || deleteTargets.has(uiId) || deleteTargets.has(targetId)) {
        actionDeletes.push(targetId);
        changes.push({ component: 'action', order: a.order, type: a.name, input: 'delete', before: targetId, after: null });
      }
    }
    for (const fl of existingLogics) {
      const uiId = stringValue(fl.uiUniqueIdentifier || fl.ui_unique_identifier);
      const targetId = stringValue(fl.sysId || fl.id || fl.sys_id || uiId);
      if (deleteTargets.has(String(fl.order)) || deleteTargets.has(uiId) || deleteTargets.has(targetId)) {
        flowLogicDeletes.push(targetId);
        changes.push({ component: 'flowLogic', order: fl.order, type: fl.name, input: 'delete', before: targetId, after: null });
      }
    }
    for (const sf of existingSubflows) {
      const uiId = stringValue(sf.uiUniqueIdentifier || sf.ui_unique_identifier);
      const targetId = stringValue(sf.sysId || sf.id || sf.sys_id || uiId);
      if (deleteTargets.has(String(sf.order)) || deleteTargets.has(uiId) || deleteTargets.has(targetId)) {
        subflowDeletes.push(targetId);
        changes.push({ component: 'subflow', order: sf.order, type: sf.subFlow?.name || sf.subflowSysId, input: 'delete', before: targetId, after: null });
      }
    }
  }
  const errorHandlingInput = manifest.errorHandling ?? manifest.errorHandler;
  if (errorHandlingInput !== undefined) await planErrorHandling({ sdk, instance, scope, flowId, beforeDefinition, existingActions, actionInserts, actionUpdates, flowLogicInserts, flowLogicUpdates, changes, idFactory, actionUiMap, pendingSteps, changedActionInputs, collectPills, errorHandlingInput, actionTargets, subflowInserts, subflowUpdates, deleted: [...actionDeletes, ...flowLogicDeletes, ...subflowDeletes], resolveStepValue, register });

  const mergedActionUpdates = new Map();
  for (const update of actionUpdates) {
    const prior = mergedActionUpdates.get(update.uiUniqueIdentifier);
    if (prior) {
      for (const key of ['parent', 'parentUiId']) if (prior[key] !== undefined && update[key] !== undefined && prior[key] !== update[key]) throw new Error(`Conflicting action ${key} requests`);
      const inputs = [...(prior.inputs || [])];
      for (const input of update.inputs || []) {
        const existing = inputs.find(i => i.name === input.name);
        if (existing && !isDeepStrictEqual(existing, input)) throw new Error(`Conflicting action input ${input.name} requests`);
        if (!existing) inputs.push(input);
      }
      Object.assign(prior, update, inputs.length ? { inputs } : {});
    } else mergedActionUpdates.set(update.uiUniqueIdentifier, { ...update });
  }
  actionUpdates.splice(0, actionUpdates.length, ...mergedActionUpdates.values());

  // Handle subflow inputs & outputs insert/update/delete before pill resolution
  // so newly added subflow inputs can be referenced as {{subflow.<name>}} pills.
  const inputInserts = [];
  const inputUpdates = [];
  const inputDeletes = [];
  const outputInserts = [];
  const outputUpdates = [];
  const outputDeletes = [];
  const existingInputs = beforeDefinition.inputs || beforeDefinition.flowInputs || [];
  const existingOutputs = beforeDefinition.outputs || beforeDefinition.flowOutputs || [];
  for (const [idx, inp] of (manifest.inputs || []).entries()) {
    const existing = existingInputs.find(e => e.name === inp.name);
    if (existing) {
      const updated = {
        id: existing.id,
        label: inp.label ?? existing.label ?? inp.name,
        name: existing.name,
        type: inp.type ?? existing.type ?? 'string',
        type_label: inp.type_label ?? existing.type_label ?? 'String',
        order: inp.order ?? existing.order ?? (idx + 1),
        mandatory: inp.mandatory !== undefined ? Boolean(inp.mandatory) : Boolean(existing.mandatory),
        readonly: inp.readonly !== undefined ? Boolean(inp.readonly) : Boolean(existing.readonly),
        reference: inp.reference ?? existing.reference ?? '',
        reference_display: inp.reference_display ?? existing.reference_display ?? '',
        ref_qual: inp.ref_qual ?? existing.ref_qual ?? '',
        table: inp.table ?? existing.table ?? '',
        defaultValue: inp.defaultValue !== undefined ? String(inp.defaultValue) : String(existing.defaultValue ?? existing.default_value ?? ''),
        attributes: existing.attributes || '',
      };
      if (existing.choiceOption || inp.choices) {
        updated.choiceOption = existing.choiceOption || '3';
        updated.hint = inp.hint ?? existing.hint ?? '';
        updated.maxsize = inp.maxsize ?? existing.maxsize ?? 32;
        updated.columnName = existing.columnName ?? '';
        if (Array.isArray(inp.choices)) {
          updated.choices = inp.choices.map((c, ci) => typeof c === 'string' ? { label: c, order: ci + 1, value: c } : { label: c.label || c.value, order: c.order ?? ci + 1, value: c.value });
          updated.defaultChoices = updated.choices;
        } else if (existing.choices) {
          updated.choices = existing.choices;
          updated.defaultChoices = existing.defaultChoices || existing.choices;
        }
      }
      inputUpdates.push(updated);
      changes.push({ component: 'input', input: inp.name, before: existing.defaultValue ?? existing.default_value ?? null, after: updated.defaultValue });
    } else {
      const uid = idFactory();
      const rawT = String(inp.type || 'string').toLowerCase().trim();
      const typeLabel = inp.type_label || (rawT === 'boolean' ? 'True/False' : rawT.charAt(0).toUpperCase() + rawT.slice(1));
      const entry = {
        label: inp.label || inp.name,
        name: inp.name,
        type: rawT,
        type_label: typeLabel,
        order: inp.order ?? (existingInputs.length + idx + 1),
        mandatory: Boolean(inp.mandatory),
        readonly: Boolean(inp.readonly),
        reference: inp.reference || '',
        reference_display: inp.reference_display || '',
        ref_qual: inp.ref_qual || '',
        table: inp.table || '',
        defaultValue: inp.defaultValue !== undefined ? String(inp.defaultValue) : '',
        attributes: `sourceUiUniqueId=,sourceType=,sourceId=,uiUniqueId=${uid},`,
      };
      if (rawT === 'choice' && Array.isArray(inp.choices) && inp.choices.length) {
        entry.id = uid;
        entry.hint = inp.hint || '';
        entry.maxsize = inp.maxsize ?? 32;
        entry.choiceOption = '3';
        entry.columnName = '';
        entry.choices = inp.choices.map((c, ci) => typeof c === 'string' ? { label: c, order: ci + 1, value: c } : { label: c.label || c.value, order: c.order ?? ci + 1, value: c.value });
        entry.defaultChoices = entry.choices;
        if (!entry.defaultValue) entry.defaultValue = entry.choices[0].value;
      }
      inputInserts.push(entry);
      changes.push({ component: 'input', input: inp.name, before: null, after: entry.defaultValue || entry.type });
    }
  }
  for (const [idx, out] of (manifest.outputs || []).entries()) {
    const existing = existingOutputs.find(e => e.name === out.name);
    if (existing) {
      const updated = {
        id: existing.id,
        label: out.label ?? existing.label ?? out.name,
        name: existing.name,
        type: out.type ?? existing.type ?? 'string',
        type_label: out.type_label ?? existing.type_label ?? 'String',
        order: out.order ?? existing.order ?? (idx + 1),
        readonly: out.readonly !== undefined ? Boolean(out.readonly) : Boolean(existing.readonly),
        reference: out.reference ?? existing.reference ?? '',
        reference_display: out.reference_display ?? existing.reference_display ?? '',
        ref_qual: out.ref_qual ?? existing.ref_qual ?? '',
        choiceOption: existing.choiceOption ?? '',
        table: out.table ?? existing.table ?? '',
        defaultValue: out.defaultValue !== undefined ? String(out.defaultValue) : String(existing.defaultValue ?? existing.default_value ?? ''),
        attributes: existing.attributes || '',
        uiDisplayType: out.type ?? existing.uiDisplayType ?? existing.type ?? 'string',
        uiDisplayTypeLabel: out.type_label ?? existing.uiDisplayTypeLabel ?? existing.type_label ?? 'String',
        value: out.defaultValue !== undefined ? String(out.defaultValue) : String(existing.value ?? existing.defaultValue ?? ''),
      };
      outputUpdates.push(updated);
      changes.push({ component: 'output', input: out.name, before: existing.defaultValue ?? existing.default_value ?? null, after: updated.defaultValue });
    } else {
      const uid = idFactory();
      const rawT = String(out.type || 'string').toLowerCase().trim();
      const typeLabel = out.type_label || (rawT === 'boolean' ? 'True/False' : rawT.charAt(0).toUpperCase() + rawT.slice(1));
      const defaultVal = out.defaultValue !== undefined ? String(out.defaultValue) : '';
      const entry = {
        label: out.label || out.name,
        name: out.name,
        type: rawT,
        type_label: typeLabel,
        order: out.order ?? (existingOutputs.length + idx + 1),
        readonly: Boolean(out.readonly),
        reference: out.reference || '',
        reference_display: out.reference_display || '',
        ref_qual: out.ref_qual || '',
        choiceOption: '',
        table: out.table || '',
        defaultValue: defaultVal,
        attributes: `sourceUiUniqueId=,sourceType=,sourceId=,uiUniqueId=${uid},`,
        uiDisplayType: rawT,
        uiDisplayTypeLabel: typeLabel,
        value: defaultVal,
      };
      outputInserts.push(entry);
      changes.push({ component: 'output', input: out.name, before: null, after: entry.defaultValue || entry.type });
    }
  }
  const rawDeleteInputs = manifest.deleteInputs ? (Array.isArray(manifest.deleteInputs) ? manifest.deleteInputs : [manifest.deleteInputs]) : [];
  for (const targetNameOrId of rawDeleteInputs) {
    const existing = existingInputs.find(e => stringValue(e.name) === targetNameOrId || stringValue(e.id || e.sysId) === targetNameOrId);
    if (!existing) throw new Error(`Flow ${flowId} has no subflow input "${targetNameOrId}" to delete`);
    const targetId = stringValue(existing.id || existing.sysId);
    if (!targetId) throw new Error(`Subflow input "${targetNameOrId}" has no id to delete`);
    inputDeletes.push(targetId);
    changes.push({ component: 'input', input: existing.name, before: targetId, after: null });
  }
  const rawDeleteOutputs = manifest.deleteOutputs ? (Array.isArray(manifest.deleteOutputs) ? manifest.deleteOutputs : [manifest.deleteOutputs]) : [];
  for (const targetNameOrId of rawDeleteOutputs) {
    const existing = existingOutputs.find(e => stringValue(e.name) === targetNameOrId || stringValue(e.id || e.sysId) === targetNameOrId);
    if (!existing) throw new Error(`Flow ${flowId} has no subflow output "${targetNameOrId}" to delete`);
    const targetId = stringValue(existing.id || existing.sysId);
    if (!targetId) throw new Error(`Subflow output "${targetNameOrId}" has no id to delete`);
    outputDeletes.push(targetId);
    changes.push({ component: 'output', input: existing.name, before: targetId, after: null });
  }

  // Register every referenced pill so the canvas can draw it. Runs after every
  // collection point (actions, logic blocks, and subflow inputs) so no reference is missed.
  // Existing entries keep their label/type; a pill this flow has never seen gets
  // a label resolved from its producing step.
  const labelCacheInserts = [];
  const existingLabelCache = readLabelCache(beforeDefinition);
  const pendingForPills = inputInserts.length ? [...pendingSteps, { subflow: true, inputs: inputInserts }] : pendingSteps;
  const mergeUsedInstances = (existing, instances) => {
    const merged = { ...(existing || {}) };
    for (const { uiUniqueIdentifier, inputName } of instances) {
      if (!merged[uiUniqueIdentifier]) merged[uiUniqueIdentifier] = [];
      if (!merged[uiUniqueIdentifier].includes(inputName)) merged[uiUniqueIdentifier].push(inputName);
    }
    return merged;
  };
  for (const [pillName, instances] of pillToInstances.entries()) {
    const existing = existingLabelCache.find(entry => entry.name === pillName);
    const usedInstances = mergeUsedInstances(existing?.usedInstances, instances);
    // An entry with no caption draws nothing, so a missing label is repaired
    // rather than passed through; a missing type is filled in when resolvable.
    let binding = null;
    if (!existing?.label) {
      binding = await bindPill(sdk, beforeDefinition, pillName, flowId, pendingForPills);
    } else if (!existing.type || (existing.type === 'document_id' && pillName.split('.').length > 2)) {
      try { binding = await bindPill(sdk, beforeDefinition, pillName, flowId, pendingForPills); } catch { binding = null; }
    }
    if (existing) {
      const savedType = existing.type === 'document_id' ? '' : existing.type;
      labelCacheUpdates.push(labelCacheEntry({
        ...existing,
        label: existing.label || binding?.label,
        type: savedType || binding?.type || existing.type,
        baseType: (savedType && existing.baseType) || binding?.type || existing.type,
        usedInstances,
      }));
    } else {
      labelCacheInserts.push(labelCacheEntry({ name: pillName, label: binding?.label, type: binding?.type, baseType: binding?.type, usedInstances }));
    }
  }

  validateFinalStepPlan(beforeDefinition, actionInserts, actionUpdates, actionDeletes, flowLogicInserts, flowLogicUpdates, flowLogicDeletes, subflowInserts, subflowUpdates, subflowDeletes);
  const unchanged = [triggerUpdates, actionUpdates, actionInserts, actionDeletes, flowVariableInserts, flowLogicInserts, flowLogicUpdates, flowLogicDeletes, subflowInserts, subflowUpdates, subflowDeletes, stageInserts, stageUpdates, inputInserts, inputUpdates, inputDeletes, outputInserts, outputUpdates, outputDeletes].every(list => list.length === 0);
  if (options.preview || unchanged) return unwritten(changes, unchanged);
  let captureContext;
  try {
    captureContext = await resolveCaptureContext(options, readUpdateSet);
  } catch (error) {
    throw new Error(`Flow ${flowId} update refused before any content write: capture context could not be established. ${error.message}`, { cause: error });
  }
  // Baseline the published runtime after the definition read (a legacy read can
  // materialize a version row) and before the edit session exists.
  const runtimeBefore = published ? await readFlowRuntime(sdk, instance, flowId, { scope, snapshotId }) : null;
  const outcome = await withFlowSafeEdit(sdk, instance, flowId, beforeDefinition.updated, async () => {
    let completedStage = 'validated';
    try {
      if (stageInserts.length > 0) {
        const stagesPayload = {};
        for (const s of stageInserts) {
          stagesPayload[s.stageId] = {
            stageId: s.stageId,
            duration: s.duration || STAGE_DURATION,
            componentIndexes: s.componentIndexes || [],
            label: s.label,
            value: s.value,
            type: s.type || 'standard',
            order: s.order,
            alwaysShow: s.alwaysShow ?? true,
            states: {
              pending: 'Pending - has not started',
              in_progress: 'In progress',
              skipped: 'Skipped',
              complete: 'Completed',
              error: 'Error'
            },
            system: Boolean(s._system ?? s.system)
          };
        }
        const stageRegRes = await sdk.request(`${instance}${FLOW_ENDPOINT}/${encodeURIComponent(flowId)}/stages?sysparm_transaction_scope=${encodeURIComponent(scope)}`, {
          method: 'PUT',
          body: JSON.stringify(stagesPayload)
        });
        const returnedStages = stageRegRes?.result?.data || {};
        // The PUT writes stage rows before the patch runs, so a silent omission
        // here would leave the flow holding stages nothing points at.
        const unconfirmed = [];
        for (const s of stageInserts) {
          if (returnedStages[s.stageId]?.id) s.id = returnedStages[s.stageId].id;
          else unconfirmed.push(s.label || s.stageId);
        }
        if (unconfirmed.length) {
          throw new Error(`Flow ${flowId} stage registration did not confirm ${unconfirmed.join(', ')}; those stages may already be attached to the flow. Inspect it before retrying`);
        }
      }
      const patchQuery = buildFlowUpdateMutation({ flowId, triggerUpdates, actionUpdates, actionInserts, actionDeletes, flowVariableInserts, flowLogicInserts, flowLogicUpdates, flowLogicDeletes, subflowInserts, subflowUpdates, subflowDeletes, labelCacheUpdates, labelCacheInserts, stageInserts, stageUpdates, inputInserts, inputUpdates, inputDeletes, outputInserts, outputUpdates, outputDeletes });
      const patchResponse = await mutationContext('trigger_and_actions_update', readUpdateSet, snapshots, () => sdk.request(`${instance}${GRAPHQL_ENDPOINT}`, {
        method: 'POST',
        body: JSON.stringify({ query: patchQuery, variables: {} }),
      }), updateSet => readUpdateSetCapture(sdk, updateSet, flowId));
      assertGraphQLSuccess(patchResponse, 'Flow trigger/action update');
      completedStage = 'patch_acknowledged';
      const processflow = await readProcessFlow(sdk, instance, flowId, scope);
      assertInsertedIdentities(patchResponse, processflow, actionInserts, 'action', flowId);
      assertInsertedIdentities(patchResponse, processflow, flowLogicInserts, 'logic', flowId);
      assertInsertedIdentities(patchResponse, processflow, subflowInserts, 'subflow', flowId);
      assertFlowVariablesReadback(processflow, flowVariableInserts, flowId);
      assertStepReadback(processflow, [...actionInserts, ...actionUpdates], 'action', flowId);
      assertStepReadback(processflow, [...flowLogicInserts, ...flowLogicUpdates], 'logic', flowId);
      assertStepReadback(processflow, [...subflowInserts, ...subflowUpdates], 'subflow', flowId, { changedInputs: changedSubflowInputs });
      assertLogicPreserved(beforeDefinition, processflow, flowLogicInserts, flowLogicUpdates, flowLogicDeletes, flowId);
      // Only requested values may differ. Preserve array order and opaque fields.
      // `stages` is compared separately below: a stage edit may touch specific
      // fields, while every stage the manifest did not name must stay identical.
      const checkFields = [];
      if (subflowInserts.length === 0 && subflowUpdates.length === 0 && subflowDeletes.length === 0) checkFields.push('subFlowInstances');
      if (inputInserts.length === 0 && inputUpdates.length === 0 && inputDeletes.length === 0) checkFields.push('flowInputs', 'inputs');
      if (outputInserts.length === 0 && outputUpdates.length === 0 && outputDeletes.length === 0) checkFields.push('flowOutputs', 'outputs');
      if (flowVariableInserts.length === 0) checkFields.push('flowVariables');
      if (flowLogicInserts.length === 0 && flowLogicUpdates.length === 0 && flowLogicDeletes.length === 0) checkFields.push('flowLogicInstances');
      for (const field of checkFields) {
        if (!isDeepStrictEqual(beforeDefinition[field], processflow[field])) throw new Error(`Flow ${flowId} changed omitted ${field}; preservation failed`);
      }
      if (inputInserts.length || inputDeletes.length) {
        const savedInputs = processflow.inputs || processflow.flowInputs || [];
        for (const expected of inputInserts) {
          if (!savedInputs.some(inp => stringValue(inp?.name) === expected.name)) throw new Error(`Flow ${flowId} did not persist inserted subflow input "${expected.name}"`);
        }
        for (const deletedId of inputDeletes) {
          if (savedInputs.some(inp => stringValue(inp?.id || inp?.sysId) === deletedId)) throw new Error(`Flow ${flowId} did not delete subflow input ${deletedId}`);
        }
      }
      if (outputInserts.length || outputDeletes.length) {
        const savedOutputs = processflow.outputs || processflow.flowOutputs || [];
        for (const expected of outputInserts) {
          if (!savedOutputs.some(out => stringValue(out?.name) === expected.name)) throw new Error(`Flow ${flowId} did not persist inserted subflow output "${expected.name}"`);
        }
        for (const deletedId of outputDeletes) {
          if (savedOutputs.some(out => stringValue(out?.id || out?.sysId) === deletedId)) throw new Error(`Flow ${flowId} did not delete subflow output ${deletedId}`);
        }
      }
      if (stageInserts.length || stageUpdates.length) {
        const requestedStageIds = new Set([...stageInserts.map(stage => stage.stageId), ...stageUpdates.map(stage => stage.stageId)]);
        const untouched = definition => stageList(definition)
          .filter(stage => !requestedStageIds.has(stringValue(stage.stageId || stage.stage_id)));
        if (!isDeepStrictEqual(untouched(beforeDefinition), untouched(processflow))) throw new Error(`Flow ${flowId} changed omitted stages; preservation failed`);
        assertStagesPlaced(processflow, [...stageInserts, ...stageUpdates.map(update => ({
          stageId: update.stageId,
          label: update.label ?? stringValue(savedStageById.get(update.stageId)?.label),
          order: update.order ?? savedStageById.get(update.stageId)?.order,
          componentIndexes: update.componentIndexes,
        }))].filter(stage => stage.label !== undefined), flowId);
      } else if (!isDeepStrictEqual(beforeDefinition.stages, processflow.stages)) {
        throw new Error(`Flow ${flowId} changed omitted stages; preservation failed`);
      }
      if (!triggerUpdate && !isDeepStrictEqual(beforeDefinition.triggerInstances, processflow.triggerInstances)) throw new Error(`Flow ${flowId} changed omitted triggerInstances`);
      const insertedUiIds = new Set(actionInserts.map(a => a.uiUniqueIdentifier));
      const deletedActionIds = new Set(actionDeletes);
      const maskActions = (definition, isAfter = false) => findExistingActions(definition)
        .filter(action => {
          const uiId = stringValue(action.uiUniqueIdentifier || action.ui_unique_identifier);
          const sId = stringValue(action.sysId || action.id || action.sys_id);
          if (isAfter && insertedUiIds.has(uiId)) return false;
          if (!isAfter && (deletedActionIds.has(uiId) || deletedActionIds.has(sId))) return false;
          return true;
        })
        .map(action => {
          const copy = clone(action);
          const move = actionUpdates.find(update => update.uiUniqueIdentifier === stringValue(action.uiUniqueIdentifier || action.ui_unique_identifier) && update.parent !== undefined);
          if (move) {
            if (isAfter && (copy.parent !== move.parent || (copy.parentUiId ?? copy.parent) !== move.parentUiId)) throw new Error(`Flow ${flowId} action parent readback did not match requested target`);
            delete copy.parent;
            delete copy.parentUiId;
          }
          const reorder = actionUpdates.find(update => update.uiUniqueIdentifier === stringValue(action.uiUniqueIdentifier || action.ui_unique_identifier) && update.order !== undefined);
          if (reorder) delete copy.order;
          const changed = changedActionInputs.get(stringValue(action.uiUniqueIdentifier || action.ui_unique_identifier));
          if (changed?.size && Array.isArray(copy.inputs || copy.inputValues)) {
            // A changed condition also changes the predicates the instance parses from it.
            if (inputList(copy).some(input => changed.has(input.name) && stringValue(input.parameter?.type || input.type) === 'conditions')) copy.metadata = { ...parseMaybeJson(copy.metadata), query_parse: undefined };
            copy[copy.inputs ? 'inputs' : 'inputValues'] = maskChangedInputs(inputList(copy), changed);
          }
          return copy;
        });
      if (!isDeepStrictEqual(maskActions(beforeDefinition), maskActions(processflow, true))) throw new Error(`Flow ${flowId} changed omitted action fields; preservation failed`);
      // A pill the provider accepted but did not store still renders blank, so
      // read the cache back instead of trusting the mutation acknowledgement.
      const readbackCache = readLabelCache(processflow);
      for (const entry of [...labelCacheInserts, ...labelCacheUpdates]) {
        const saved = readbackCache.find(candidate => candidate.name === entry.name);
        if (!saved) throw new Error(`Flow ${flowId} did not persist data pill ${entry.name} to label_cache; the reference would render blank`);
        if (!saved.label) throw new Error(`Flow ${flowId} persisted data pill ${entry.name} without a label; the reference would render blank`);
      }
      const readbackTrigger = findArray(processflow, 'triggerInstances')[0];
      if (triggerUpdate) {
        if (!readbackTrigger || findId(readbackTrigger, ['sysId', 'sys_id', 'id', 'triggerId']) !== triggerUpdate.id) throw new Error(`Flow ${flowId} trigger update was not readable after mutation`);
        const beforeTrigger = findArray(beforeDefinition, 'triggerInstances')[0];
        const preserveBefore = { ...beforeTrigger, inputs: undefined, metadata: undefined };
        const preserveAfter = { ...readbackTrigger, inputs: undefined, metadata: undefined };
        if (JSON.stringify(preserveBefore) !== JSON.stringify(preserveAfter)) throw new Error(`Flow ${flowId} trigger readback changed fields omitted by the manifest`);
        const readbackInputs = inputList(readbackTrigger);
        const beforeInputs = inputList(beforeTrigger);
        if (readbackInputs.length !== beforeInputs.length) throw new Error(`Flow ${flowId} trigger input count changed during update`);
        const requestedInputs = new Set(triggerChangedInputs);
        const maskTriggerInputs = inputs => inputs.map(input => {
          if (!requestedInputs.has(input.name)) return input;
          const copy = maskInputValue(input);
          delete copy.displayField;
          // Live table saves materialize only this absent display label as ''.
          // Do not collapse named values, defaults or arbitrary empty fields.
          if (copy.parameter?.type_label === '') delete copy.parameter.type_label;
          return copy;
        });
        if (!isDeepStrictEqual(maskTriggerInputs(beforeInputs), maskTriggerInputs(readbackInputs))) throw new Error(`Flow ${flowId} trigger input preservation failed`);
        for (const beforeInput of beforeInputs) {
          const afterInput = readbackInputs.find(input => input.name === beforeInput.name);
          if (!afterInput) throw new Error(`Flow ${flowId} trigger lost input ${beforeInput.name} during update`);
          if (!requestedInputs.has(beforeInput.name) && JSON.stringify(beforeInput) !== JSON.stringify(afterInput)) throw new Error(`Flow ${flowId} trigger changed omitted input ${beforeInput.name}`);
        }
        for (const requested of triggerUpdate.inputs) {
          const afterInput = readbackInputs.find(input => input.name === requested.name);
          if (!afterInput || inputRawValue(afterInput) !== inputRawValue(requested)) throw new Error(`Flow ${flowId} trigger input ${requested.name} readback did not match the requested value`);
        }
        if (triggerCondition) {
          assertTriggerCondition(readbackTrigger.metadata, triggerCondition, `Flow ${flowId} trigger`);
          const otherMetadata = trigger => ({ ...parseMaybeJson(trigger.metadata, {}), query_parse: undefined });
          if (!isDeepStrictEqual(otherMetadata(beforeTrigger), otherMetadata(readbackTrigger))) throw new Error(`Flow ${flowId} trigger metadata changed fields omitted by the manifest`);
        } else if (JSON.stringify(parseMaybeJson(beforeTrigger.metadata, {})) !== JSON.stringify(parseMaybeJson(readbackTrigger.metadata, {}))) {
          throw new Error(`Flow ${flowId} trigger metadata changed when the condition was omitted`);
        }
      }
      const readbackActions = findExistingActions(processflow);
      for (const update of actionUpdates) {
        const uiId = stringValue(update.uiUniqueIdentifier);
        const readback = readbackActions.find(action => stringValue(action.uiUniqueIdentifier || action.ui_unique_identifier) === uiId);
        if (!readback) throw new Error(`Flow ${flowId} Action ${uiId} was not readable after mutation`);
        const before = actionTargets.get(uiId);
        const changed = changedActionInputs.get(uiId) || new Set();
        for (const input of inputList(before)) {
          const afterInput = inputList(readback).find(candidate => candidate.name === input.name);
          if (!afterInput) throw new Error(`Flow ${flowId} Action ${uiId} lost input ${input.name} during update`);
          if (!changed.has(input.name) && JSON.stringify(input) !== JSON.stringify(afterInput)) throw new Error(`Flow ${flowId} Action ${uiId} changed omitted input ${input.name}`);
          if (changed.has(input.name) && !isDeepStrictEqual(inputRawValue(afterInput), inputRawValue(update.inputs.find(candidate => candidate.name === input.name)))) throw new Error(`Flow ${flowId} Action ${uiId} input ${input.name} did not match the requested value; preservation failed`);
        }
      }
      completedStage = 'definition_verified';
      const { version } = await mutationContext('autosave_version', readUpdateSet, snapshots, () => createVerifiedFlowVersion(sdk, {
        instance, flowId, scope, type: 'Autosave', annotation: 'JSN flow update',
      }), updateSet => readUpdateSetCapture(sdk, updateSet, flowId));
      completedStage = 'autosave_verified';
      let runtime;
      if (published) {
        runtime = { before: runtimeBefore, after: await readFlowRuntime(sdk, instance, flowId, { scope, snapshotId }) };
        const comparison = runtimeDifferences(runtime.before, runtime.after, {
          autosaveVersionId: stringValue(version?.sys_id || version?.sysId),
          newVersionType: stringValue(version?.type) || AUTOSAVE_VERSION_TYPE,
        });
        if (comparison.differences.length) {
          throw new Error(`Flow ${flowId} was edited but its published runtime state changed: ${JSON.stringify(comparison.differences)}. The edit may have altered runtime. Do not republish, retry, unpublish or deactivate; inspect published snapshot ${snapshotId}, the version rows and the active/status pointers in Flow Designer. No rollback, publish or execution was attempted.`);
        }
        runtime.verified = true;
        runtime.design_time_changes = comparison.design_time_changes;
        completedStage = 'runtime_verified';
      }
      // Report what the record says after the save, not the pre-edit label: a
      // published flow that now has a draft working copy must not look published
      // in the result. `active` and the snapshot pointers are the runtime gates.
      const finalRecord = runtime?.after?.record;
      return {
        flow: {
          id: flowId,
          name: target.flowName,
          status: finalRecord?.status || lifecycle.status,
          active: finalRecord ? finalRecord.active === 'true' : lifecycle.active,
        },
        changes,
        ...(kept.length ? { kept_steps: kept } : {}),
        ...(keptParts.length ? { kept_values: keptParts } : {}),
        processflow,
        definition_readback: { available: true, status: 'read_back', flow_id: flowId },
        version,
        ...(runtime ? { runtime_preservation: runtime } : {}),
        ...(captureContext ? { capture_context: captureContext } : {}),
        update_set_mutations: snapshots,
        lifecycle: {
          published,
          active: lifecycle.active,
          executed: false,
          runtime_preserved: published ? true : undefined,
          supported: supportedLifecycle(published),
          deferred: DEFERRED_LIFECYCLE,
        },
      };
    } catch (error) {
      throw new Error(`Flow ${flowId} update incomplete; last completed stage: ${completedStage}. Changes may already be persisted; inspect this exact flow before retrying. No rollback, publish or execution attempted. ${error.message}; reconciliation: ${JSON.stringify(snapshots)}`, { cause: error });
    }
  });
  if (published) {
    // The lease is user-level, so its absence is part of the delivered result.
    const { status } = await flowSafeEditRequest(sdk, instance, flowId, 'read');
    if (!status || status.canUserEdit || status.currentEditor) {
      throw new Error(`Flow ${flowId} update saved (Autosave ${stringValue(outcome.version?.sys_id)}) but its safe edit lease is still present: ${JSON.stringify(status ?? null)}. Inspect and close the Flow Designer session before further edits. No rollback or unpublish attempted.`);
    }
    outcome.lifecycle = { ...outcome.lifecycle, safe_edit_lease: 'absent' };
    outcome.runtime_preservation = { ...outcome.runtime_preservation, safe_edit_lease: 'absent' };
  }
  // Poll for deferred update-set capture after releasing the safe-edit lease,
  // verified against the pre-write intended update set so a mid-save switch
  // cannot be reported as captured.
  const intendedUpdateSet = captureContext?.intended || snapshots[0]?.before || null;
  outcome.update_set_capture = await readUpdateSetCapture(sdk, intendedUpdateSet, flowId, {
    locateElsewhere: true,
    versionId: idValue(outcome.version?.sys_id || outcome.version?.sysId),
    capturePolls: options.capturePolls ?? DEFAULT_CAPTURE_POLLS,
    capturePollDelayMs: options.capturePollDelayMs ?? DEFAULT_CAPTURE_POLL_DELAY_MS,
  });
  return outcome;
}

export async function readCurrentUpdateSet(sdk) {
  const params = new URLSearchParams({ sysparm_query: 'user_name=javascript:gs.getUserName()', sysparm_limit: '1', sysparm_fields: 'sys_id' });
  const users = await sdk.list('sys_user', params);
  const userId = idValue(users[0]?.sys_id);
  if (!userId) return { name: 'Default', sys_id: '' };
  const preference = await sdk.list('sys_user_preference', new URLSearchParams({ sysparm_query: `user=${userId}^name=sys_update_set`, sysparm_limit: '1', sysparm_fields: 'value' }));
  const updateSetId = idValue(preference[0]?.value);
  if (!updateSetId || updateSetId === '-') return { name: 'Default', sys_id: '' };
  const records = await sdk.list('sys_update_set', new URLSearchParams({ sysparm_query: `sys_id=${updateSetId}`, sysparm_limit: '1', sysparm_fields: 'sys_id,name,state' }));
  return records[0] || { name: updateSetId, sys_id: updateSetId };
}
