import { FLOW_LOGIC_DEFINITIONS, stageList } from './flow-create.js';
import { SUPPORTED_TRIGGER_TYPES } from './flow-triggers.js';
import { RUN_AS } from './flow-run-notes.js';

const RECORD_TRIGGER_TYPES = new Set(['record_create', 'record_update', 'record_create_or_update']);

const LOGIC_BY_ID = new Map();
const LOGIC_BY_TYPE = new Map();
const LOGIC_BY_NAME = new Map();

for (const [key, def] of Object.entries(FLOW_LOGIC_DEFINITIONS)) {
  if (def.id) LOGIC_BY_ID.set(String(def.id).toLowerCase(), key);
  if (def.type) LOGIC_BY_TYPE.set(String(def.type).toUpperCase(), key);
  if (def.name) LOGIC_BY_NAME.set(String(def.name).toLowerCase(), key);
  LOGIC_BY_NAME.set(key.toLowerCase(), key);
}

function unwrapString(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') {
    return String(value.value ?? value.sys_id ?? value.sysId ?? value.name ?? value.display_value ?? value.displayValue ?? '');
  }
  return String(value);
}

function unwrapBoolean(value) {
  if (value === true) return true;
  const raw = unwrapString(value).trim().toLowerCase();
  return raw === 'true' || raw === '1' || raw === 'yes';
}

// `attributes` is a comma-joined `key=value` string on var_dictionary rows.
// Flow variable rows carry the provider type, display label and identity there
// instead of in dedicated columns.
function parseAttributes(value) {
  const attributes = {};
  for (const part of unwrapString(value).split(',')) {
    const separator = part.indexOf('=');
    if (separator <= 0) continue;
    const key = part.slice(0, separator).trim();
    const raw = part.slice(separator + 1).trim();
    if (key) attributes[key] = raw;
  }
  return attributes;
}

export function stepOrder(value) {
  if (Number.isInteger(value) && value > 0) return value;
  // Table reads use sysparm_display_value=all, so every field is a
  // {display_value, value} envelope. Read through it before parsing.
  const raw = unwrapString(value).trim();
  if (!raw) return null;
  const tail = raw.includes('➛') ? raw.split('➛').pop() : raw;
  const parsed = Number.parseInt(tail, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

// `{{<step identity>.record}}` only means something in the flow it came from; `{{step_2.record}}` replays anywhere.
// A step whose order another nested step shares keeps its identity.
export function pillsByOrder(value, steps) {
  return String(value).replace(/\{\{([^}.]+)\./g, (match, ui) => {
    const order = steps.find(step => step.ui === ui)?.order;
    return order && steps.filter(step => step.order === order).length === 1 ? `{{step_${order}.` : match;
  });
}

function extractInputsMap(rawInputs) {
  const result = {};
  if (!rawInputs) return result;
  if (Array.isArray(rawInputs)) {
    for (const item of rawInputs) {
      if (!item || typeof item !== 'object') continue;
      const name = String(item.name ?? item.label ?? '').trim();
      if (!name) continue;
      const val = item.value !== undefined ? item.value : item.displayValue;
      if (val === undefined || val === null || val === '') continue;
      result[name] = typeof val === 'object' ? unwrapString(val) : val;
    }
    return result;
  }
  if (typeof rawInputs === 'object') {
    for (const [key, val] of Object.entries(rawInputs)) {
      if (val === undefined || val === null || val === '') continue;
      result[key] = typeof val === 'object' ? unwrapString(val) : val;
    }
  }
  return result;
}

const logicDefinitionOf = instance => [instance?.logicDefinition, instance?.flowLogicDefinition].find(def => def && typeof def === 'object') || {};

export function logicKeyOf(instance) {
  const def = logicDefinitionOf(instance);
  const id = String(def.id ?? def.sysId ?? def.sys_id ?? instance?.definitionId ?? instance?.logicDefinitionId ?? instance?.logic_definition ?? '').toLowerCase().trim();
  if (id && LOGIC_BY_ID.has(id)) return LOGIC_BY_ID.get(id);
  const type = String(def.type ?? instance?.type ?? '').toUpperCase().trim();
  if (type && LOGIC_BY_TYPE.has(type)) return LOGIC_BY_TYPE.get(type);
  const name = String(def.name ?? instance?.name ?? instance?.label ?? '').toLowerCase().trim();
  if (name && LOGIC_BY_NAME.has(name)) return LOGIC_BY_NAME.get(name);
  return null;
}

function mapSubflowIO(items) {
  if (!Array.isArray(items) || items.length === 0) return undefined;
  const out = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const name = unwrapString(item.name || item.element).trim();
    if (!name) continue;
    const entry = { name };
    const label = unwrapString(item.label).trim();
    if (label) entry.label = label;
    const type = unwrapString(item.type || item.internal_type).trim();
    if (type) entry.type = type;
    if (unwrapBoolean(item.mandatory)) entry.mandatory = true;
    const defaultValue = item.defaultValue ?? item.default_value;
    if (defaultValue !== undefined && defaultValue !== null && defaultValue !== '') {
      entry.defaultValue = typeof defaultValue === 'object' ? unwrapString(defaultValue) : defaultValue;
    }
    out.push(entry);
  }
  return out.length ? out : undefined;
}

/**
 * Serialize a ProcessFlow inspection object into a clean, replayable JSON
 * manifest compatible with `jsn flows create --data-file` and
 * `jsn flows update --data-file`.
 *
 * Any unsupported trigger types or flow logic blocks are labeled explicitly in
 * `unsupported` and `warnings` rather than silently dropped. Flow variables are
 * exported as a replayable `flowVariables` list. `origins` collects the manifest
 * entry each saved step produced.
 */
export function exportFlowToManifest(inspection, { origins = new Map() } = {}) {
  const flow = inspection?.flow && typeof inspection.flow === 'object' ? inspection.flow : {};
  const payload = inspection?.payload && typeof inspection.payload === 'object' && !Array.isArray(inspection.payload) ? inspection.payload : {};

  const unsupported = [];
  const warnings = [];

  const name = unwrapString(payload.name || flow.name).trim();
  const description = unwrapString(payload.description || flow.description).trim();
  const scope = unwrapString(payload.scope || payload.sys_scope || flow.scope).trim() || 'global';
  const rawType = unwrapString(payload.type || flow.type).toLowerCase().trim();
  const isSubflow = rawType === 'subflow';
  const flowType = isSubflow ? 'subflow' : 'flow';

  const manifest = {
    name,
    ...(description ? { description } : {}),
    scope,
    type: flowType,
    ...(['user', 'system'].includes(unwrapString(payload.runAs)) ? { runAs: unwrapString(payload.runAs) } : {}),
  };

  // Trigger (flows only) or inputs/outputs (subflows only)
  if (isSubflow) {
    const rawInputs = Array.isArray(inspection?.flowInputs) && inspection.flowInputs.length
      ? inspection.flowInputs
      : (Array.isArray(payload.inputs) ? payload.inputs : []);
    const rawOutputs = Array.isArray(inspection?.flowOutputs) && inspection.flowOutputs.length
      ? inspection.flowOutputs
      : (Array.isArray(payload.outputs) ? payload.outputs : []);
    const inputs = mapSubflowIO(rawInputs);
    const outputs = mapSubflowIO(rawOutputs);
    if (inputs) manifest.inputs = inputs;
    if (outputs) manifest.outputs = outputs;
  } else {
    const triggers = Array.isArray(inspection?.triggerInstances) && inspection.triggerInstances.length
      ? inspection.triggerInstances
      : (Array.isArray(payload.triggerInstances) ? payload.triggerInstances : []);
    const trigger = triggers[0];
    if (trigger) {
      const def = trigger.triggerDefinition && typeof trigger.triggerDefinition === 'object' ? trigger.triggerDefinition : {};
      const triggerType = unwrapString(def.type || trigger.type || trigger.trigger_type || trigger.triggerDefinitionType).toLowerCase().trim();
      const triggerInputs = extractInputsMap(trigger.inputs);
      if (SUPPORTED_TRIGGER_TYPES.has(triggerType)) {
        const triggerObj = { type: triggerType };
        if (RECORD_TRIGGER_TYPES.has(triggerType)) {
          if (triggerInputs.table) triggerObj.table = String(triggerInputs.table);
          if (triggerInputs.condition) triggerObj.condition = String(triggerInputs.condition);
          const extra = { ...triggerInputs };
          delete extra.table;
          delete extra.condition;
          if (Object.keys(extra).length > 0) triggerObj.inputs = extra;
        } else if (Object.keys(triggerInputs).length > 0) {
          triggerObj.inputs = triggerInputs;
        }
        manifest.trigger = triggerObj;
      } else {
        const triggerName = unwrapString(def.name || trigger.name).trim();
        const reason = `Trigger type "${triggerType || 'unknown'}" is not supported by jsn flows create`;
        unsupported.push({
          kind: 'trigger',
          type: triggerType || 'unknown',
          name: triggerName || triggerType || 'unknown',
          id: unwrapString(trigger.id || trigger.sysId || trigger.sys_id),
          reason,
        });
        warnings.push(reason);
        manifest.trigger = {
          type: triggerType || 'unknown',
          ...(Object.keys(triggerInputs).length > 0 ? { inputs: triggerInputs } : {}),
        };
      }
    } else {
      const reason = 'Flow has no trigger instance in ProcessFlow readback';
      unsupported.push({ kind: 'trigger', type: 'missing', name: 'missing', id: '', reason });
      warnings.push(reason);
    }
  }

  // Build uiUniqueIdentifier -> order map across all step types
  const rawActions = Array.isArray(inspection?.actionInstances) && inspection.actionInstances.length
    ? inspection.actionInstances
    : (Array.isArray(payload.actionInstances) ? payload.actionInstances : []);
  const rawLogics = Array.isArray(inspection?.flowLogicInstances) && inspection.flowLogicInstances.length
    ? inspection.flowLogicInstances
    : (Array.isArray(payload.flowLogicInstances) ? payload.flowLogicInstances : []);
  const rawSubflows = Array.isArray(inspection?.subFlowInstances) && inspection.subFlowInstances.length
    ? inspection.subFlowInstances
    : (Array.isArray(payload.subFlowInstances) ? payload.subFlowInstances : []);

  const uiIdToOrder = new Map();
  const orderedSteps = [];
  for (const step of [...rawActions, ...rawLogics, ...rawSubflows]) {
    if (!step || typeof step !== 'object') continue;
    const order = stepOrder(step.order);
    const uiId = unwrapString(step.uiUniqueIdentifier || step.ui_unique_identifier || step.id || step.sysId).trim();
    if (order !== null && uiId) { uiIdToOrder.set(uiId, order); orderedSteps.push({ ui: uiId, order }); }
  }

  const resolveParentOrder = (step) => {
    const parentUiId = unwrapString(step?.parentUiId || step?.parent_ui_id || step?.parent).trim();
    if (parentUiId && uiIdToOrder.has(parentUiId)) return uiIdToOrder.get(parentUiId);
    return null;
  };
  const stepInputs = rawInputs => Object.fromEntries(Object.entries(extractInputsMap(rawInputs))
    .map(([key, value]) => [key, typeof value === 'string' ? pillsByOrder(value, orderedSteps) : value]));

  // Actions
  const actions = [];
  for (const action of rawActions) {
    if (!action || typeof action !== 'object') continue;
    const order = stepOrder(action.order);
    const actionType = unwrapString(
      action.actionType?.name || action.actionTypeName || action.name || action.actionType?.internalName || action.actionType?.sysId || action.actionTypeSysId,
    ).trim();
    if (!actionType) {
      const reason = `Action at order ${order ?? 'unknown'} has no resolvable action type`;
      unsupported.push({
        kind: 'action',
        order,
        type: '',
        name: '',
        id: unwrapString(action.id || action.sysId || action.uiUniqueIdentifier),
        reason,
      });
      warnings.push(reason);
      continue;
    }
    const entry = {
      ...(order !== null ? { order } : {}),
      type: actionType,
    };
    const parentOrder = resolveParentOrder(action);
    if (parentOrder !== null) entry.parentOrder = parentOrder;
    const inputs = stepInputs(action.inputs);
    if (Object.keys(inputs).length > 0) entry.inputs = inputs;
    origins.set(action, entry);
    actions.push(entry);
  }
  actions.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  manifest.actions = actions;

  // Flow Logic
  const logic = [];
  for (const inst of rawLogics) {
    if (!inst || typeof inst !== 'object') continue;
    const order = stepOrder(inst.order);
    const logicKey = logicKeyOf(inst);
    const parentOrder = resolveParentOrder(inst);
    if (!logicKey) {
      const def = logicDefinitionOf(inst);
      const rawName = unwrapString(def.name || inst.name || inst.label).trim();
      const rawLogicType = unwrapString(def.type || inst.type).trim();
      const rawId = unwrapString(def.id || def.sysId || inst.logicDefinitionId).trim();
      const reason = `Flow logic "${rawName || rawLogicType || rawId || 'unknown'}" at order ${order ?? 'unknown'} is not supported by jsn flows create/update`;
      unsupported.push({
        kind: 'logic',
        order,
        ...(parentOrder !== null ? { parentOrder } : {}),
        type: rawLogicType || 'unknown',
        name: rawName || rawLogicType || 'unknown',
        id: rawId,
        reason,
      });
      warnings.push(reason);
      continue;
    }

    const entry = {
      ...(order !== null ? { order } : {}),
      type: logicKey,
    };
    if (parentOrder !== null) entry.parentOrder = parentOrder;
    const connectedTo = unwrapString(inst.connectedTo || inst.connected_to).trim();
    if (connectedTo && uiIdToOrder.has(connectedTo)) {
      entry.connectedToOrder = uiIdToOrder.get(connectedTo);
    }

    const inputs = stepInputs(inst.inputs);
    if (['if', 'else if', 'do the following until'].includes(logicKey)) {
      const label = inputs.condition_name ?? inputs.label ?? unwrapString(inst.condition_name || inst.label).trim();
      if (label) entry.label = String(label);
      const condition = inputs.condition ?? unwrapString(inst.condition).trim();
      if (condition) entry.condition = String(condition);
    } else if (['set flow variables', 'assign subflow outputs'].includes(logicKey)) {
      const values = {};
      for (const [k, v] of Object.entries({ ...inputs, ...stepInputs(logicKey === 'set flow variables' ? inst.flowVariables : inst.outputsToAssign) })) {
        values[k] = String(v);
      }
      if (Object.keys(values).length > 0) entry.values = values;
    } else if (Object.keys(inputs).length > 0) {
      const scalarInputs = {};
      for (const [k, v] of Object.entries(inputs)) {
        if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) {
          scalarInputs[k] = v;
        }
      }
      if (Object.keys(scalarInputs).length > 0) entry.inputs = scalarInputs;
    }
    origins.set(inst, entry);
    logic.push(entry);
  }
  logic.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  if (logic.length > 0) manifest.logic = logic;

  // Subflow instances
  const subflows = [];
  for (const sf of rawSubflows) {
    if (!sf || typeof sf !== 'object') continue;
    const order = stepOrder(sf.order);
    const target = unwrapString(sf.subflow?.name || sf.subFlow?.name || sf.subflowName || sf.name || sf.subflow?.sysId || sf.subflowSysId).trim();
    if (!target) {
      const reason = `Subflow call at order ${order ?? 'unknown'} has no resolvable target subflow`;
      unsupported.push({
        kind: 'subflow',
        order,
        type: 'subflow',
        name: '',
        id: unwrapString(sf.id || sf.sysId || sf.uiUniqueIdentifier),
        reason,
      });
      warnings.push(reason);
      continue;
    }
    const entry = {
      ...(order !== null ? { order } : {}),
      subflow: target,
    };
    const parentOrder = resolveParentOrder(sf);
    if (parentOrder !== null) entry.parentOrder = parentOrder;
    const inputs = stepInputs(sf.inputs);
    if (Object.keys(inputs).length > 0) entry.inputs = inputs;
    if (typeof sf.waitForCompletion === 'boolean') entry.waitForCompletion = sf.waitForCompletion;
    origins.set(sf, entry);
    subflows.push(entry);
  }
  subflows.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  if (subflows.length > 0) manifest.subflows = subflows;

  // Stages
  const rawStages = stageList(payload);
  if (rawStages.length > 0) {
    const stages = [];
    for (const stage of rawStages) {
      if (!stage || typeof stage !== 'object') continue;
      const label = unwrapString(stage.label || stage.name).trim();
      if (!label) continue;
      const entry = { label };
      const val = unwrapString(stage.value).trim();
      if (val) entry.value = val;
      const order = stepOrder(stage.order);
      if (order !== null) entry.order = order;
      if (Array.isArray(stage.componentIndexes) && stage.componentIndexes.length > 0) {
        entry.componentIndexes = stage.componentIndexes.map(n => Number(n)).filter(Number.isInteger);
      }
      stages.push(entry);
    }
    if (stages.length > 0) manifest.stages = stages;
  }

  // Flow variables: replayed through creation or update with the same type,
  // label, order and identity the flow carries, so downstream references stay
  // resolvable instead of being reported as an unsupported construct.
  const payloadVars = Array.isArray(payload.flowVariables) && payload.flowVariables.length
    ? payload.flowVariables
    : [];
  const rawVars = payloadVars.length
    ? payloadVars
    : (Array.isArray(inspection?.flowVariables) ? inspection.flowVariables : []);
  if (rawVars.length > 0) {
    const flowVariables = [];
    for (const variable of rawVars) {
      if (!variable || typeof variable !== 'object') continue;
      // ProcessFlow payloads carry the variable's `name`; sys_hub_flow_variable
      // rows carry the model back-reference in `name` and the real variable
      // name in `element`. Prefer the element so the export replays a name the
      // creation manifest accepts instead of `var__m_sys_hub_flow_variable_…`.
      const refName = unwrapString(variable.name);
      const element = unwrapString(variable.element).trim();
      const label = unwrapString(variable.label).trim();
      const name = element
        || (/^var__m_/.test(refName)
          ? (label || refName).toLowerCase().replace(/[^a-z0-9_]/g, '').replace(/^(\d)/, '_$1')
          : refName.trim())
        || label.toLowerCase().replace(/[^a-z0-9_]/g, '');
      if (!name) continue;
      const entry = { name };
      if (label) entry.label = label;
      const attributes = parseAttributes(variable.attributes);
      const type = unwrapString(variable.type || attributes.uiType || variable.internal_type || variable.type_label).trim();
      if (type) entry.type = type;
      const typeLabel = unwrapString(variable.type_label || attributes.uiTypeLabel).trim();
      if (typeLabel && typeLabel !== type) entry.type_label = typeLabel;
      const order = stepOrder(variable.order);
      if (order !== null) entry.order = order;
      if (unwrapBoolean(variable.mandatory)) entry.mandatory = true;
      if (unwrapBoolean(variable.readonly ?? variable.read_only)) entry.readonly = true;
      const uiId = unwrapString(variable.uiUniqueIdentifier || variable.ui_unique_identifier || attributes.uiUniqueId).trim();
      if (uiId) entry.uiUniqueIdentifier = uiId;
      flowVariables.push(entry);
    }
    if (flowVariables.length > 0) manifest.flowVariables = flowVariables;
  }

  return {
    flow: {
      id: unwrapString(flow.sysID || payload.id || payload.sys_id),
      name,
      type: flowType,
      scope,
      active: Boolean(flow.active ?? payload.active),
      status: unwrapString(payload.status || flow.status),
      ...(manifest.runAs ? { run_as: manifest.runAs } : {}),
    },
    manifest,
    unsupported,
    warnings,
  };
}

export function formatFlowExport(result) {
  const lines = [];
  if (result.written_to) {
    lines.push(`Exported ${result.flow.type} "${result.flow.name}" (${result.flow.id}) to ${result.written_to}`);
    if (result.flow.run_as) lines.push(`It runs as ${RUN_AS[result.flow.run_as]} (runAs "${result.flow.run_as}").`);
  } else {
    lines.push(JSON.stringify(result.manifest, null, 2));
  }
  if (result.warnings?.length) {
    lines.push('');
    lines.push('Warnings:');
    for (const warning of result.warnings) {
      lines.push(`  - ${warning}`);
    }
  }
  return lines.join('\n');
}
