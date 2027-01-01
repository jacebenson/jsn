// A stateful Flow Designer for CLI tests: it stores what the create and update patches send and reads it back
// in the ProcessFlow shape (plain values, `parent`, derived logic names), so a test can chain commands.
import http from 'node:http';
import { randomUUID, createHash } from 'node:crypto';
import { contextResponse, contextSet } from './intended-context.js';

export const sysId = name => createHash('md5').update(name).digest('hex');

export function parseGraphQLObject(text) {
  let at = 0;
  const skip = () => { while (/[\s,]/.test(text[at] ?? '')) at += 1; };
  const value = () => {
    skip();
    if (text[at] === '"') {
      const start = at;
      for (at += 1; text[at] !== '"'; at += 1) if (text[at] === '\\') at += 1;
      at += 1;
      return JSON.parse(text.slice(start, at));
    }
    if (text[at] === '[') {
      const out = [];
      for (at += 1, skip(); text[at] !== ']'; skip()) out.push(value());
      at += 1;
      return out;
    }
    if (text[at] === '{') {
      const out = {};
      for (at += 1, skip(); text[at] !== '}'; skip()) {
        const key = /^\w+/.exec(text.slice(at))[0];
        at += key.length; skip(); at += 1;
        out[key] = value();
      }
      at += 1;
      return out;
    }
    const token = /^[^\s,\]}]+/.exec(text.slice(at))[0];
    at += token.length;
    return JSON.parse(token);
  };
  return value();
}

const plain = value => (value && typeof value === 'object' && Object.hasOwn(value, 'value') ? value.value : value);
const field = (name, type = 'string', label = name) => ({ id: sysId(`field ${name}`), name, label, type, type_label: type, order: 1, mandatory: false, defaultValue: '', attributes: {} });

const ACTIONS = {
  'Create Record': { inputs: [field('table_name', 'table_name'), field('values', 'template_value')], outputs: [field('record', 'document_id', 'Record'), field('table_name', 'table_name'), field('__action_status__', 'object')] },
  'Look Up Record': { inputs: [field('table', 'table_name'), field('conditions', 'conditions'), field('dont_fail', 'boolean')], outputs: [field('Record', 'document_id'), field('status', 'choice')] },
  'Look Up Records': { inputs: [field('table', 'table_name'), field('conditions', 'conditions')], outputs: [field('Records', 'records'), field('Count', 'integer')] },
  'Update Record': { inputs: [field('table_name', 'table_name'), field('record', 'document_id'), field('values', 'template_value')], outputs: [field('record', 'document_id', 'Record')] },
  'Send Email': { inputs: [field('ah_subject'), field('ah_body', 'html')], outputs: [field('email', 'document_id')] },
};
// Two tables deep is enough: `priority` is a choice list inherited from task, `caller_id` leads on to a user.
const PARENTS = { incident: 'task', problem: 'task' };
const COLUMNS = [['task', 'priority', 'Priority', 'integer', '1'], ['task', 'short_description', 'Short description', 'string'], ['task', 'state', 'State', 'integer', '1'], ['incident', 'caller_id', 'Caller', 'reference', '0', 'sys_user'], ['sys_user', 'name', 'Name', 'string'], ['sys_email', 'subject', 'Subject', 'string_full_utf8'], ['sys_email', 'body', 'Body', 'string_full_utf8']]
  .map(([name, element, column_label, internal_type, choice = '0', reference = '']) => ({ name, element, column_label, internal_type, choice, reference }));
const TRIGGER_OUTPUTS = [field('current', 'document_id', 'Record'), field('table_name', 'table_name')];
export const actionTypeId = name => sysId(`action ${name}`);
const TRIGGERS = { record_create: 'Created', record_update: 'Updated', record_create_or_update: 'Created or Updated', email: 'Inbound Email' };

// How the instance reads a condition, as /api/now/ui/query_parse answers it and a flow stores it: terms joined by ^ share an `and`, ^OR ones an `or`, all inside or > and.
// A term it cannot read has no field; a field the table lacks has no type and no label; a catalog variable's field is its id alone.
const lineage = table => (table ? [table, ...lineage(PARENTS[table])] : []);
export const readCondition = (table, condition) => {
  const compound = (compound_type, subpredicates) => ({ type: 'compound', compound_type, subpredicates });
  const comparison = term => {
    const [, variable, name, operator = '=', value] = /^(variables\.)?([\w.]+?) ?(VALCHANGES|CHANGESFROM|CHANGESTO|LIKE|!=|=)(.*)$/.exec(term) || [];
    const column = variable ? { internal_type: 'com.glide.vars2.Variable', column_label: 'Reason' } : COLUMNS.find(candidate => candidate.element === name && lineage(table).includes(candidate.name));
    return { type: 'comparison', field: name, operator, value, term, field_type: column?.internal_type ?? '', field_label: column?.column_label ?? '' };
  };
  const groups = [];
  // A doubled ^ is a ^ inside the value.
  for (const joined of condition.replaceAll('^^', '\0').replace(/\^EQ$/, '').split(/\^(?!OR)/).filter(Boolean)) {
    const terms = joined.split('^OR').map(term => comparison(term.replaceAll('\0', '^')));
    if (terms.length === 1 && groups.at(-1)?.compound_type === 'and') groups.at(-1).subpredicates.push(...terms);
    else groups.push(compound(terms.length > 1 ? 'or' : 'and', terms));
  }
  return { group_by: [], order_by: [], predicates: [compound('or', [compound('and', groups.length ? groups : [compound('and', [])])])], has_rlq_conditions: false };
};
// Only a trigger with an input called `condition` keeps a reading; an email trigger stores none.
const triggerMetadata = inputs => {
  const value = name => inputs.find(input => input.name === name)?.value;
  return JSON.stringify(value('condition') === undefined ? {} : { query_parse: readCondition(value('table'), value('condition')) });
};

/**
 * `fail(request, state)` returns a response body to send instead, for a failure part way.
 * `patchEditor` is who the patch leaves holding the edit lock: 'self' (what a create does), a name, or null.
 * `templates` are published saved triggers: a name, a type, and the value of each input it holds.
 */
export function flowDesignerServer({ fail = () => null, patchEditor = 'self', extraActionTypes = [], subflows = [], templates = [] } = {}) {
  const requests = [];
  const state = { flows: new Map(), deleted: [], lease: null, versions: [] };
  const types = [...Object.keys(ACTIONS).map(name => ({ sys_id: actionTypeId(name), name, internal_name: name.toLowerCase().replaceAll(' ', '_'), sys_scope: { value: 'global', display_value: 'Global' }, active: 'true' })), ...extraActionTypes];
  const typeById = id => types.find(type => type.sys_id === id);
  const clock = () => `2026-12-20 10:00:${String(state.versions.length).padStart(2, '0')}`;

  const saveInputs = (saved = [], sent = []) => {
    const out = saved.map(input => ({ ...input }));
    for (const input of sent) {
      // A true or false input is stored as 1 or 0.
      const boolean = input.name === 'enabled' || [input, saved.find(candidate => candidate.name === input.name)].some(candidate => candidate?.parameter?.type === 'boolean');
      const value = boolean ? { true: '1', false: '0' }[plain(input.value)] ?? plain(input.value) : plain(input.value);
      const index = out.findIndex(candidate => candidate.name === input.name);
      if (index >= 0) {
        // An update moves the changed input to the front, as the instance does.
        const [existing] = out.splice(index, 1);
        out.unshift({ ...existing, value, displayValue: value });
      } else out.push({ ...input, ...(input.name === 'enabled' ? { parameter: { type: 'boolean' } } : {}), value, displayValue: plain(input.displayValue) ?? value });
    }
    return out;
  };
  const logicName = (definition, inputs) => {
    const label = inputs.find(input => input.name === 'condition_name')?.value;
    return label ? `${definition.name}: ${label}` : definition.name;
  };
  const steps = {
    actions: step => {
      const type = typeById(step.actionTypeSysId);
      return { ...step, name: type.name, internalName: type.internal_name, actionType: { id: type.sys_id, name: type.name, outputs: ACTIONS[type.name]?.outputs || [] } };
    },
    flowLogics: step => ({ ...step, name: logicName(step.flowLogicDefinition, step.inputs), metadata: {} }),
    subflows: step => ({ ...step, name: '', subFlow: { name: [...state.flows.values()].find(flow => flow.id === step.subflowSysId)?.name } }),
  };
  const lists = { actions: 'actionInstances', flowLogics: 'flowLogicInstances', subflows: 'subFlowInstances', flowVariables: 'flowVariables', inputs: 'inputs', outputs: 'outputs' };

  const applyPatch = patch => {
    const flow = state.flows.get(patch.flowId);
    const reply = {};
    for (const [section, list] of Object.entries(lists)) {
      const { insert = [], update = [], delete: remove = [] } = patch[section] || {};
      reply[section] = { inserts: [], updates: [] };
      for (const sent of insert) {
        const { parentUiId: _parentUiId, type: _type, ...rest } = sent;
        const identity = { id: sysId(randomUUID()), uiUniqueIdentifier: sent.uiUniqueIdentifier || randomUUID() };
        const saved = steps[section] ? steps[section]({ ...rest, ...identity, inputs: saveInputs([], sent.inputs) }) : { ...sent, ...identity };
        flow[list].push(saved);
        reply[section].inserts.push({ sysId: identity.id, uiUniqueIdentifier: identity.uiUniqueIdentifier });
      }
      for (const { uiUniqueIdentifier, parentUiId: _parentUiId, type: _type, inputs, ...sent } of update) {
        const index = flow[list].findIndex(step => step.uiUniqueIdentifier === uiUniqueIdentifier);
        const saved = { ...flow[list][index], ...sent, ...(inputs ? { inputs: saveInputs(flow[list][index].inputs, inputs) } : {}) };
        flow[list][index] = section === 'flowLogics' ? { ...saved, name: logicName(saved.flowLogicDefinition, saved.inputs) } : saved;
        reply[section].updates.push(uiUniqueIdentifier);
      }
      flow[list] = flow[list].filter(step => !remove.includes(step.id));
    }
    for (const sent of patch.triggerInstances?.insert || []) {
      const saved = { ...sent, id: sysId(randomUUID()), inputs: saveInputs([], sent.inputs), outputs: TRIGGER_OUTPUTS };
      flow.triggerInstances = [{ ...saved, metadata: triggerMetadata(saved.inputs) }];
      reply.triggerInstances = { inserts: [{ sysId: saved.id }], updates: [] };
    }
    for (const { id: _id, inputs = [] } of patch.triggerInstances?.update || []) {
      const [saved] = flow.triggerInstances;
      for (const input of inputs) Object.assign(saved.inputs.find(candidate => candidate.name === input.name), { value: plain(input.value), displayValue: plain(input.displayValue) });
      saved.metadata = triggerMetadata(saved.inputs);
    }
    const cache = new Map(JSON.parse(flow.labelCacheAsJsonString).map(entry => [entry.name, entry]));
    for (const entry of [...patch.labelCache?.insert || [], ...patch.labelCache?.update || []]) cache.set(entry.name, { ...cache.get(entry.name), ...entry });
    flow.labelCacheAsJsonString = JSON.stringify([...cache.values()]);
    flow.updated = clock();
    flow.status = 'draft';
    return reply;
  };

  // Publishing answers 200 either way: a flow that does not compile stays a draft and the reason is inside `data`.
  const publish = flow => {
    const logic = flow.flowLogicInstances;
    const orphan = logic.find(step => /^Else/.test(step.flowLogicDefinition.name) && !logic.some(other => /^If/.test(other.flowLogicDefinition.name) && (other.parent || '') === (step.parent || '') && Number(other.order) < Number(step.order)));
    const errorMessage = orphan && `Unsupported flowLogic type: ${orphan.flowLogicDefinition.name.toUpperCase()}`;
    if (!orphan) Object.assign(flow, { status: 'published', active: true, snapshot: { sys_id: sysId(`snapshot ${flow.id}`), run_as: flow.runAs } });
    return { result: { data: { id: flow.id, name: flow.name, status: flow.status, active: flow.active, ...(orphan ? { errorMessage, flowError: { message: errorMessage } } : {}) }, errorMessage: '', errorCode: 0, integrationsPluginActive: false } };
  };

  const blankFlow = properties => ({
    flowId: '', status: 'draft', active: false, description: '', runAs: 'user', security: { can_read: true, can_write: true }, updated: clock(),
    triggerInstances: [], actionInstances: [], flowLogicInstances: [], subFlowInstances: [], flowVariables: [], inputs: [], outputs: [], stages: {}, labelCacheAsJsonString: '[]',
    ...properties,
  });
  const addFlow = properties => {
    const id = sysId(`flow ${properties.name}`);
    state.flows.set(id, blankFlow({ ...properties, flowId: id, id }));
    return id;
  };
  for (const subflow of subflows) addFlow({ type: 'subflow', scope: 'global', ...subflow });

  const flowRow = flow => ({ sys_id: flow.id, name: flow.name, type: flow.type, status: flow.status, version: '2', active: String(flow.active), sys_scope: flow.scope, sys_updated_on: flow.updated, run_as: flow.runAs, master_snapshot: flow.snapshot?.sys_id || '' });
  const tables = {
    sys_hub_trigger_definition: query => {
      const [, type = 'record_create'] = /\btype=(\w+)/.exec(query.get('sysparm_query')) || [];
      return [{ sys_id: sysId(`trigger ${type}`), name: TRIGGERS[type], type, active: 'true', category: { value: 'c', display_value: type === 'email' ? 'Application' : 'Record' } }];
    },
    sys_hub_trigger_input: query => (query.get('sysparm_query').includes(sysId('trigger email')) ? ['email_conditions'] : ['table', 'condition']).map(name => ({ sys_id: sysId(`trigger ${name}`), element: name, label: name, internal_type: name === 'table' ? 'table_name' : 'conditions', mandatory: String(name === 'table') })),
    sys_hub_trigger_template: query => templates.filter(({ name }) => query.get('sysparm_query').includes(`name=${name}`)).map(({ name }) => ({ sys_id: sysId(`template ${name}`), name })),
    sys_hub_trigger_output: () => TRIGGER_OUTPUTS.map(output => ({ sys_id: output.id, element: output.name, label: output.label, internal_type: output.type })),
    sys_db_object: query => [query.get('sysparm_query').replace('name=', '')].map(name => ({ name, label: 'Fixture table', sys_id: sysId(name), ...(PARENTS[name] ? { super_class: sysId(PARENTS[name]), 'super_class.name': PARENTS[name], 'super_class.sys_id': sysId(PARENTS[name]) } : {}) })),
    sys_dictionary: query => {
      const [, names, element] = /^nameIN([\w,]+)\^element=(\w+)$/.exec(query.get('sysparm_query')) || [];
      return names ? COLUMNS.filter(column => column.element === element && names.split(',').includes(column.name)) : [{ element: 'number' }];
    },
    sys_hub_action_type_definition: query => types.filter(type => query.get('sysparm_query').startsWith(`name=${type.name}^`)),
    sys_hub_flow: query => {
      const wanted = query.get('sysparm_query') || '';
      return [...state.flows.values()].filter(flow => wanted.includes(flow.id) || wanted.includes(`name=${flow.name}`)).map(flowRow);
    },
    sys_hub_flow_snapshot: query => [...state.flows.values()].map(flow => flow.snapshot).filter(snapshot => snapshot && query.get('sysparm_query') === `sys_id=${snapshot.sys_id}`),
    sys_hub_flow_version: () => state.versions.map(version => ({ ...version, sys_id: { value: version.sys_id, display_value: version.sys_id } })),
    sys_update_xml: () => state.versions.slice(-1).map(version => ({ sys_id: sysId('update'), name: `sys_hub_flow_${version.flow}`, type: 'Flow', update_set: { value: contextSet, display_value: 'Fixture' }, payload: `<record_update><sys_hub_flow><sys_id>${version.flow}</sys_id><version_record>${version.sys_id}</version_record></sys_hub_flow></record_update>` })),
  };

  const answer = (method, url, body) => {
    const [, table, id] = /^\/api\/now\/table\/(\w+)(?:\/(\w+))?$/.exec(url.pathname) || [];
    if (method === 'DELETE' && table === 'sys_hub_flow') { state.flows.delete(id); state.deleted.push(id); return {}; }
    if (method === 'PUT' && table === 'sys_hub_flow') { const flow = state.flows.get(id); flow.runAs = JSON.parse(body).run_as; return { result: { sys_id: id, run_as: flow.runAs } }; }
    if (method === 'GET' && table === 'sys_hub_flow' && id) return { result: flowRow(state.flows.get(id)) };
    // Tables that extend the one named, at any depth: `super_class.name=<t>^ORsuper_class.super_class.name=<t>...`.
    if (url.pathname === '/api/now/stats/sys_db_object') {
      const [, base] = /name=(\w+)/.exec(url.searchParams.get('sysparm_query')) || [];
      const extendsBase = name => Boolean(PARENTS[name]) && (PARENTS[name] === base || extendsBase(PARENTS[name]));
      return { result: { stats: { count: String(Object.keys(PARENTS).filter(extendsBase).length) } } };
    }
    const context = contextResponse(url);
    if (context) return context;
    if (table && tables[table]) return { result: tables[table](url.searchParams) };
    const [, parsed] = /^\/api\/now\/ui\/query_parse\/(\w+)\/map$/.exec(url.pathname) || [];
    if (parsed) return { result: readCondition(parsed, url.searchParams.get('sysparm_query')) };
    const template = templates.find(({ name }) => url.pathname === `/api/now/hub/trigger/${sysId(`template ${name}`)}`);
    if (template) return { result: { data: { id: sysId(`template ${template.name}`), publishedTriggerId: sysId(`published ${template.name}`), name: template.name, type: template.type, category: 'Record', triggerValues: Object.entries(template.inputs).map(([name, value]) => ({ name, value, displayValue: value })) } } };
    const [, typeId] = /\/action\/action_types\/(\w+)$/.exec(url.pathname) || [];
    if (typeId) return { result: { id: typeId, name: typeById(typeId).name, ...(ACTIONS[typeById(typeId).name] || ACTIONS['Send Email']) } };
    if (url.pathname.endsWith('/versioning/create_version')) {
      const { item_sys_id: flow, type } = JSON.parse(body);
      state.versions.push({ sys_id: sysId(`version ${state.versions.length}`), flow, type });
      state.flows.get(flow).updated = clock();
      return { result: { sys_id: state.versions.at(-1).sys_id } };
    }
    const [, flowPath] = /^\/api\/now\/processflow\/flow(?:\/(\w+))?$/.exec(url.pathname) || [];
    if (url.pathname === '/api/now/processflow/flow' && method === 'POST') return { result: { data: { sys_id: addFlow(JSON.parse(body)) } } };
    const [, publishing] = /^\/api\/now\/processflow\/flow\/(\w+)\/(?:snapshot|subflow)$/.exec(url.pathname) || [];
    if (publishing && method === 'POST') return publish(state.flows.get(publishing));
    if (flowPath) return { result: { data: state.flows.get(flowPath) } };
    if (url.pathname === '/api/now/graphql') {
      const { query } = JSON.parse(body);
      const answerWith = value => ({ data: { global: { snFlowDesigner: value } } });
      if (query.includes('safeEdit(')) {
        const status = () => ({ canUserEdit: state.lease === 'self', currentEditor: state.lease && state.lease !== 'self' ? state.lease : null, clientFlowStale: false });
        if (query.includes('upsert:')) { state.lease ??= 'self'; return answerWith({ safeEdit: { status: status() } }); }
        if (query.includes('delete:')) {
          if (state.lease === 'self') state.lease = null;
          return answerWith({ safeEdit: { deleteResult: { deleteSuccess: true, id: /delete:"(\w+)"/.exec(query)[1] } } });
        }
        return answerWith({ safeEdit: { status: status() } });
      }
      if (/schemalessValue: "", value: [^"n]/.test(query)) return { errors: [{ message: "Validation error (WrongType): Expected an AST type of 'StringValue'" }] };
      const patch = parseGraphQLObject(query.slice(query.indexOf('flowPatch: ') + 11));
      const creating = !state.flows.get(patch.flowId).triggerInstances.length;
      const reply = applyPatch(patch);
      if (creating) state.lease = patchEditor;
      return answerWith({ flow: reply });
    }
    return { result: [] };
  };

  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url, 'http://localhost');
    const request = { method: req.method, pathname: url.pathname, query: url.search, body };
    requests.push(request);
    const failure = fail(request, state);
    res.writeHead(failure?.status || 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(failure?.body ?? answer(req.method, url, body)));
  });
  return { server, requests, state };
}

// Everything that changes the instance: the content, version and delete calls, not the sign-in or lock reads.
export const flowWrites = requests => requests.filter(({ method, pathname, body }) => method !== 'GET' && pathname !== '/angular.do' && !/query \{global/.test(body));
