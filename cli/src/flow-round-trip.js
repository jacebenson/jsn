// `flows update` takes what `flows export` prints. The saved flow is exported the same way, and only what the
// manifest changes is left for the update planner.
import { isDeepStrictEqual } from 'node:util';
import { exportFlowToManifest, logicKeyOf, pillsByOrder, stepOrder } from './flow-export.js';
import { encodeTemplateValue, stageList, textInput } from './flow-create.js';

const CONDITION_LOGIC = new Set(['if', 'else if', 'do the following until']);
const lower = value => String(value ?? '').trim().toLowerCase();
const text = value => (value && typeof value === 'object' ? text(value.value ?? value.sys_id ?? value.name) : value === null || value === undefined ? '' : String(value));
// A cleared input stays empty; a true or false one is stored as 1 or 0.
const booleanInput = (value, field) => (typeof value === 'boolean' || typeof value === 'string' ? textInput(value, field) : value);
const uiOf = step => text(step.uiUniqueIdentifier || step.ui_unique_identifier);
const refuse = message => { throw new Error(`${message}. No content write attempted.`); };

/** The manifest inside a saved `flows export --json` reply, or the value itself. */
export function unwrapFlowExport(input) {
  const body = input?.data?.manifest ? input.data : input;
  return body?.flow && body.manifest && typeof body.manifest === 'object' ? body.manifest : input;
}

// An export prints a flow's error handler as the blocks it is saved in. A new flow takes it as errorHandling, when
// the handler is switched on, holds only actions, and comes after every other step, which is where create puts it.
export function exportForCreate(input) {
  const manifest = unwrapFlowExport(input);
  const logic = Array.isArray(manifest?.logic) ? manifest.logic : [];
  const block = type => logic.find(entry => lower(entry?.type) === type);
  const [outer, handler] = [block('top level try'), block('top level catch')];
  if (!outer || !handler || manifest.errorHandling || !/^(1|true)$/i.test(text(handler.inputs?.enabled ?? true))) return manifest;
  const inside = entry => entry.parentOrder === handler.order;
  const rest = logic.filter(entry => entry !== outer && entry !== handler);
  const actions = (manifest.actions || []).filter(inside).sort((a, b) => a.order - b.order);
  const others = [...(manifest.actions || []).filter(entry => !inside(entry)), ...rest, ...(manifest.subflows || [])];
  if ([...rest, ...(manifest.subflows || [])].some(inside) || handler.order !== Math.max(0, ...others.map(entry => entry.order)) + 1 || actions.some((entry, index) => entry.order !== handler.order + 1 + index)) return manifest;
  const { logic: _logic, ...copy } = manifest;
  return { ...copy, actions: (manifest.actions || []).filter(entry => !inside(entry)), ...(rest.length ? { logic: rest } : {}), errorHandling: { actions: actions.map(({ type, inputs }) => ({ type, inputs })) } };
}

function savedSteps(definition) {
  const steps = [];
  const add = (list, kind, names) => {
    for (const step of Array.isArray(list) ? list : []) steps.push({ step, kind, ui: uiOf(step), id: text(step.sysId || step.id || step.sys_id), order: stepOrder(step.order), names: names(step).map(text).filter(Boolean) });
  };
  add(definition.actionInstances?.length ? definition.actionInstances : definition.actions, 'action', step => [step.actionType?.name, step.actionTypeName, step.name, step.internalName, step.actionType?.internalName, step.actionTypeSysId, step.action_type_sys_id, step.actionType?.id, step.actionType?.sysId, step.actionType?.sys_id]);
  add(definition.flowLogicInstances || definition.flowLogics, 'logic', step => [step.flowLogicDefinition?.name, logicKeyOf(step)]);
  add(definition.subFlowInstances?.length ? definition.subFlowInstances : definition.subflows, 'subflow', step => [step.subFlow?.name, step.subflow?.name, step.subflowName, step.name, step.subflowSysId, step.subFlow?.id, step.subflow?.sysId]);
  return steps.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

const LINKS = ['parentOrder', 'connectedToOrder'];
const LISTS = { action: ['actions'], logic: ['logic', 'flowLogics'], subflow: ['subflows', 'subFlows'] };

// One step entry as field names and values, whichever spelling the manifest used.
function entryFields({ order: _order, type: _type, name: _name, subflow: _subflow, subflowSysId: _subflowSysId, insert: _insert, inputs, values, condition_name, conditionName, label, parent, parentUiId, parentOrder, connectedTo, connectedToOrder, ...rest } = {}) {
  const spelled = { label: label ?? condition_name ?? conditionName ?? inputs?.condition_name, parentOrder: parentUiId ?? parentOrder ?? parent, connectedToOrder: connectedToOrder ?? connectedTo };
  return { ...rest, ...inputs, ...values, ...Object.fromEntries(Object.entries(spelled).filter(([, value]) => value !== undefined)) };
}

const describe = entry => `${entry.order ?? '?'} ${entry.names[0] || entry.kind}`;

/**
 * Reduce a manifest to its differences from the saved flow.
 * Returns `{ manifest, logicEdits, kept }`: the remaining manifest in the update dialect, the changes to saved
 * logic blocks, and what a whole-flow manifest leaves out (an update keeps it): steps, and parts by name. What an export cannot print is
 * not listed as left out.
 */
export function changesToFlow(definition, input, { flow, flowVariables } = {}) {
  const origins = new Map();
  const current = exportFlowToManifest({ flow, payload: definition, flowVariables }, { origins }).manifest;
  const steps = savedSteps(definition);
  const manifest = { ...input };
  const logicEdits = [];
  const matched = new Map();
  const keptParts = [];
  const whole = input.name !== undefined || input.type !== undefined;
  const deletes = new Set([manifest.deleteSteps ?? manifest.delete ?? manifest.deleteOrders ?? []].flat().map(String));
  const listed = steps.length ? `The flow's steps are ${steps.map(describe).join(', ')}` : 'The flow has no steps';

  for (const key of ['name', 'description', 'type', 'runAs']) {
    if (manifest[key] === undefined) { if (whole && current[key] !== undefined) keptParts.push(key); continue; }
    const saved = current[key] ?? (key === 'runAs' ? 'user' : '');
    if (text(manifest[key]) !== text(saved)) refuse(`flows update does not change a flow's ${key} (${JSON.stringify(saved)} to ${JSON.stringify(manifest[key])}); ${key === 'runAs' ? `change it with jsn flows settings ${definition.id || definition.sys_id || '<flow>'} --run-as ${manifest[key]}` : 'change it in Flow Designer'}, or leave ${key} as exported`);
    delete manifest[key];
  }

  // Values compare in the form export prints, so a step pill may be written by order or by identity.
  const isDeleted = entry => [entry.order, entry.ui, entry.id].some(value => deletes.has(String(value)));
  const deleted = steps.filter(isDeleted);
  const unknown = [...deletes].filter(target => !steps.some(entry => [entry.order, entry.ui, entry.id].some(value => String(value) === target)));
  if (unknown.length) refuse(`This flow has no step ${unknown.join(', ')} to delete. ${listed}`);
  // A saved value that uses a deleted step is never unchanged: the planner points it at the replacement, or refuses.
  const hasPillOf = (value, { order, ui }) => [`{{step_${order}.`, `{{${ui}.`].some(pill => text(value).includes(pill));
  const usesDeleted = value => deleted.find(entry => hasPillOf(value, entry));
  const linksDeleted = order => deleted.find(entry => order !== undefined && entry.order === order);
  // A deleted step is replaced when the manifest gives its order an entry that differs from the saved one, or an
  // untouched one that uses another replaced step and so has to be made again. Otherwise it is simply deleted.
  const replaced = new Set();
  const uses = (entry, target) => Object.entries(entryFields(origins.get(entry.step))).some(([field, value]) => (LINKS.includes(field) ? value === target.order : hasPillOf(value, target)));
  for (let before = -1; before !== replaced.size;) {
    before = replaced.size;
    for (const entry of deleted) for (const [kind, keys] of Object.entries(LISTS)) for (const wanted of keys.flatMap(key => (Array.isArray(manifest[key]) ? manifest[key] : []))) {
      if (wanted.insert !== true && wanted.order === entry.order && (kind !== entry.kind || !isDeepStrictEqual(origins.get(entry.step), wanted) || [...replaced].some(target => target !== entry && uses(entry, target)))) replaced.add(entry);
    }
  }
  const same = (wanted, saved) => pillsByOrder(text(wanted), steps).replace(/\{\{(\d+)\./g, '{{step_$1.') === text(saved) && !usesDeleted(saved);
  const changedValues = (wanted = {}, saved = {}, { encode = value => value, known } = {}) => Object.fromEntries(Object.entries(wanted).filter(([name, value]) => (known && !known.includes(name)) || !same(encode(value, name), saved[name])));
  const find = (kind, wanted, name, where) => {
    const named = entry => entry.names.some(candidate => lower(candidate) === lower(name));
    if (wanted.order === undefined) {
      const matches = steps.filter(entry => entry.kind === kind && named(entry));
      if (matches.length === 1) return matches[0];
      return refuse(matches.length ? `${where} "${name}" is at orders ${matches.map(entry => entry.order).join(', ')}; give the order of the one to change` : `${where} "${name}" is not in this flow, and a new step needs an order. ${listed}`);
    }
    const atOrder = steps.filter(entry => entry.order === wanted.order);
    let found = atOrder.filter(entry => entry.kind === kind);
    // Nested steps can share a trailing order; an entry left as exported still finds its own.
    if (found.length > 1) found = found.filter(entry => !matched.has(entry.ui) && isDeepStrictEqual(origins.get(entry.step), wanted)).slice(0, 1);
    if (!found.length && atOrder.filter(entry => entry.kind === kind).length > 1) refuse(`Order ${wanted.order} names ${atOrder.length} nested steps; change those in Flow Designer`);
    if (!found.length && !atOrder.every(isDeleted)) refuse(`${where} is at order ${wanted.order}, which is ${describe(atOrder[0])}. ${listed}`);
    return found[0] && { ...found[0], mismatch: name !== undefined && !named(found[0]) };
  };
  const parentChange = (wanted, entry, saved = {}) => {
    const parent = wanted.parentUiId ?? wanted.parentOrder ?? wanted.parent;
    if (parent === undefined) return {};
    if (linksDeleted(saved.parentOrder)) return { parentOrder: parent };
    if (String(parent) === String(saved.parentOrder) || String(parent) === text(entry.step.parent || entry.step.parentUiId)) return {};
    return { parentOrder: parent };
  };

  // Each list keeps its new and replacement entries whole and its saved ones as their changes.
  const reduce = (key, kind, nameOf, diff) => {
    if (!Array.isArray(manifest[key])) return;
    const rest = [];
    for (const [index, wanted] of manifest[key].entries()) {
      const where = `${kind === 'action' ? 'Action' : kind === 'logic' ? 'Logic' : 'Subflow'} ${index + 1}`;
      const name = nameOf(wanted);
      const entry = wanted.insert === true ? null : find(kind, wanted, name, where);
      if (!entry) {
        if (name === undefined) refuse(`${where} is at order ${wanted.order}, which no step has, and a new step needs its ${kind === 'subflow' ? 'subflow' : 'type'}. ${listed}`);
        rest.push(wanted);
        continue;
      }
      if (matched.has(entry.ui)) refuse(`Order ${entry.order} is given twice; combine its changes in one entry`);
      matched.set(entry.ui, wanted);
      const saved = origins.get(entry.step) || {};
      if (isDeleted(entry)) {
        if (wanted.order === undefined || replaced.has(steps.find(step => step.ui === entry.ui))) rest.push({ order: entry.order, ...(name === undefined ? { [kind === 'subflow' ? 'subflow' : 'type']: entry.names[0] } : {}), ...wanted });
        continue;
      }
      if (whole) keptParts.push(...Object.keys(entryFields(saved)).filter(field => !Object.hasOwn(entryFields(wanted), field)).map(field => `step ${entry.order} ${field}`));
      const change = diff({ order: entry.order, ...wanted }, entry, saved, where);
      if (change?.logicEdit) logicEdits.push(change.logicEdit);
      else if (change) rest.push(change);
    }
    if (rest.length) manifest[key] = rest; else delete manifest[key];
  };
  const wrongStep = (entry, wanted, where, name) => refuse(`${where} says order ${wanted.order} is ${JSON.stringify(name)}, but it is ${describe(entry)}. ${listed}. To replace it, add ${wanted.order} to deleteSteps`);

  reduce('actions', 'action', wanted => wanted.type, (wanted, entry, saved) => {
    const fields = new Map((entry.step.inputs || []).map(field => [field.name, field]));
    const encode = (value, name) => (!value || typeof value !== 'object' ? booleanInput(value, fields.get(name)) : lower(fields.get(name)?.parameter?.type || fields.get(name)?.type) === 'template_value' ? encodeTemplateValue(value, wanted.type, name) : JSON.stringify(value));
    const inputs = changedValues(wanted.inputs, saved.inputs, { encode, known: [...fields.keys()] });
    const parent = parentChange(wanted, entry, saved);
    // A type this definition does not name is looked up on the instance by the planner.
    if (!Object.keys(inputs).length && !Object.keys(parent).length && !entry.mismatch) return null;
    return { order: wanted.order, type: wanted.type ?? entry.names[0], inputs, ...parent };
  });

  for (const key of ['logic', 'flowLogics']) reduce(key, 'logic', wanted => wanted.type ?? wanted.name, (wanted, entry, saved, where) => {
    if (entry.mismatch) wrongStep(entry, wanted, where, wanted.type ?? wanted.name);
    const label = wanted.condition_name ?? wanted.conditionName ?? wanted.label;
    const wantedInputs = { ...wanted.inputs, ...(wanted.condition === undefined ? {} : { condition: wanted.condition }), ...(label === undefined ? {} : { condition_name: label }) };
    const savedInputs = CONDITION_LOGIC.has(logicKeyOf(entry.step)) ? { condition: saved.condition, condition_name: saved.label } : saved.inputs;
    const inputs = changedValues(wantedInputs, savedInputs, { encode: (value, name) => booleanInput(value, (entry.step.inputs || []).find(field => field.name === name)) });
    const parent = parentChange(wanted, entry, saved);
    const connected = wanted.connectedToOrder ?? wanted.connectedTo;
    const changed = [
      // The values are set as a group, so one left out is a change too.
      wanted.values && (Object.keys(changedValues(wanted.values, saved.values)).length || Object.keys(saved.values || {}).some(key => !Object.hasOwn(wanted.values, key))) && 'values',
      connected !== undefined && (linksDeleted(saved.connectedToOrder) || String(connected) !== String(saved.connectedToOrder) && String(connected) !== text(entry.step.connectedTo)) && 'connection',
    ].filter(Boolean);
    if (!Object.keys(inputs).length && !Object.keys(parent).length && !changed.length) return null;
    if (changed.length) refuse(`${where} changes the ${changed.join(' and ')} of ${describe(entry)}, which flows update cannot do in place. Replace the step by adding ${entry.order} to deleteSteps and keeping this entry`);
    return { logicEdit: { step: entry.step, order: entry.order, type: entry.names[0], inputs, ...parent } };
  });

  for (const key of ['subflows', 'subFlows']) reduce(key, 'subflow', wanted => wanted.subflow ?? wanted.subflowSysId, (wanted, entry, saved, where) => {
    const target = wanted.subflow ?? wanted.subflowSysId;
    // An id can be the subflow's own or a snapshot's, and a saved step can lack a name; the planner looks those up.
    const lookup = entry.mismatch && [target, entry.names.find(name => !/^[0-9a-f]{32}$/i.test(name)) ?? entry.names[0]].some(name => /^[0-9a-f]{32}$/i.test(name));
    if (entry.mismatch && !lookup) wrongStep(entry, wanted, where, target);
    const fields = entry.step.inputs || [];
    const inputs = changedValues(wanted.inputs, saved.inputs, { encode: (value, name) => booleanInput(value, fields.find(field => field.name === name)), known: fields.map(field => field.name) });
    const rest = {
      ...parentChange(wanted, entry, saved),
      ...(wanted.comment !== undefined && wanted.comment !== text(entry.step.comment) ? { comment: wanted.comment } : {}),
      ...(wanted.waitForCompletion !== undefined && String(wanted.waitForCompletion) !== text(entry.step.waitForCompletion) ? { waitForCompletion: wanted.waitForCompletion } : {}),
    };
    if (!Object.keys(inputs).length && !Object.keys(rest).length && !lookup) return null;
    return { order: wanted.order, subflow: target ?? entry.names[0], inputs, ...rest };
  });

  const savedTrigger = { ...current.trigger, ...current.trigger?.inputs };
  if (whole) keptParts.push(...Object.keys(savedTrigger).filter(key => !['type', 'inputs'].includes(key) && !Object.hasOwn({ ...manifest.trigger, ...manifest.trigger?.inputs }, key)).map(key => `trigger ${key}`));
  if (manifest.trigger) {
    const { type, inputs, ...shortcuts } = manifest.trigger;
    const saved = { table: current.trigger?.table, condition: current.trigger?.condition, ...current.trigger?.inputs };
    const changed = changedValues(shortcuts, saved);
    const changedInputs = changedValues(inputs, saved, { known: [definition.triggerInstances?.[0]?.inputs ?? []].flat().map(field => field.name) });
    if (Object.keys(changedInputs).length) changed.inputs = changedInputs;
    if (Object.keys(changed).length || (type !== undefined && type !== current.trigger?.type)) manifest.trigger = { ...(type === undefined ? {} : { type }), ...changed };
    else delete manifest.trigger;
  }

  // Named parts the whole-flow manifest no longer lists.
  const leftOut = (kind, savedList = [], wantedList = [], names = [], removed = []) => {
    if (whole) keptParts.push(...savedList.filter(saved => !(Array.isArray(wantedList) ? wantedList : []).some(wanted => names.some(key => wanted[key] !== undefined && lower(wanted[key]) === lower(saved[key]))) && !removed.includes(saved.name)).map(saved => `${kind} ${saved.name ?? saved.label}`));
  };
  leftOut('flow variable', current.flowVariables, manifest.flowVariables ?? manifest.variables, ['name', 'label', 'uiUniqueIdentifier']);
  leftOut('stage', stageList(definition).filter(stage => text(stage.label)).map(stage => ({ stageId: text(stage.stageId), value: text(stage.value), label: text(stage.label) })), manifest.stages, ['stageId', 'value', 'label']);
  leftOut('input', current.inputs, manifest.inputs, ['name'], [manifest.deleteInputs ?? []].flat());
  leftOut('output', current.outputs, manifest.outputs, ['name'], [manifest.deleteOutputs ?? []].flat());

  const variablesKey = manifest.flowVariables ? 'flowVariables' : 'variables';
  if (Array.isArray(manifest[variablesKey])) {
    const added = manifest[variablesKey].filter(wanted => {
      const name = lower(wanted.name ?? wanted.label);
      const saved = (current.flowVariables || []).find(candidate => lower(candidate.name) === name || (wanted.uiUniqueIdentifier && candidate.uiUniqueIdentifier === wanted.uiUniqueIdentifier));
      if (!saved) return true;
      const changed = Object.keys(wanted).filter(key => text(wanted[key]) !== text(saved[key] ?? (['mandatory', 'readonly'].includes(key) ? false : key === 'type_label' ? saved.type : key === 'label' ? saved.name : undefined)));
      if (changed.length) refuse(`Flow variable "${saved.name}" already exists, and flows update does not change its ${changed.join(', ')}; change it in Flow Designer, or give a new variable its own name and no uiUniqueIdentifier`);
      return false;
    });
    if (added.length) manifest[variablesKey] = added; else delete manifest[variablesKey];
  }

  for (const key of ['inputs', 'outputs']) {
    if (!Array.isArray(manifest[key])) continue;
    const raw = definition[key] || definition[key === 'inputs' ? 'flowInputs' : 'flowOutputs'] || [];
    const changed = manifest[key].filter(wanted => {
      const saved = { mandatory: false, ...raw.find(field => field.name === wanted.name), ...(current[key] || []).find(field => field.name === wanted.name) };
      return saved.name === undefined || Object.entries(wanted).some(([name, value]) => (value && typeof value === 'object' ? JSON.stringify(value) !== JSON.stringify(saved[name]) : text(value) !== text(saved[name])));
    });
    if (changed.length) manifest[key] = changed; else delete manifest[key];
  }

  if (Array.isArray(manifest.stages)) {
    const saved = stageList(definition);
    const used = new Set();
    const planned = manifest.stages.map(wanted => {
      const stage = saved.find(candidate => (wanted.stageId ? text(candidate.stageId) === wanted.stageId : !used.has(candidate) && (wanted.value ? text(candidate.value) === wanted.value : text(candidate.label) === wanted.label)));
      if (!stage) return { wanted, inserted: true };
      used.add(stage);
      const fixed = Object.keys(wanted).find(key => !['stageId', 'label', 'value', 'order', 'componentIndexes'].includes(key) && JSON.stringify(wanted[key]) !== JSON.stringify(stage[key]));
      if (fixed) refuse(`flows update does not change the ${fixed} of stage "${text(stage.label)}"; change it in Flow Designer`);
      const changed = Object.fromEntries(['label', 'value', 'order', 'componentIndexes'].filter(key => wanted[key] !== undefined && JSON.stringify(key === 'componentIndexes' ? (stage[key] || []).map(Number) : text(stage[key])) !== JSON.stringify(key === 'componentIndexes' ? wanted[key] : text(wanted[key]))).map(key => [key, wanted[key]]));
      return { wanted: { stageId: text(stage.stageId), ...changed }, stage, changed: Object.keys(changed).length > 0 };
    });
    // Inserting a stage replaces the flow's stage list, so the unchanged ones are named to keep them.
    const inserting = planned.some(entry => entry.inserted);
    const rest = planned.filter(entry => entry.inserted || entry.changed || inserting).map(entry => (entry.inserted || entry.changed ? entry.wanted : { ...entry.wanted, label: text(entry.stage.label) }));
    if (rest.length) manifest.stages = rest; else delete manifest.stages;
  }

  // A step that stays must not go on using one that goes, whether the manifest lists it or not.
  for (const entry of steps.filter(step => !isDeleted(step))) {
    const given = entryFields(matched.get(entry.ui));
    for (const [field, value] of Object.entries(entryFields(origins.get(entry.step)))) {
      const gone = LINKS.includes(field) ? linksDeleted(value) : usesDeleted(value);
      if (gone && !Object.hasOwn(given, field)) refuse(`Step ${describe(entry)} uses step ${describe(gone)}, which deleteSteps removes. ${LINKS.includes(field) ? `Give step ${entry.order} another ${field}, which must be a logic step (flows update cannot move a step out to the top level)` : `Give step ${entry.order} a new ${field}`}, or delete it too`);
    }
  }
  const kept = whole ? steps.filter(entry => origins.has(entry.step) && !matched.has(entry.ui) && !isDeleted(entry)).map(entry => ({ order: entry.order, kind: entry.kind, name: entry.names[0] || '' })) : [];
  return { manifest, logicEdits, kept, keptParts };
}
