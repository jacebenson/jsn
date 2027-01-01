/**
 * Flow publishing and health checks.
 *
 * A flow is two things: design-time records (sys_hub_flow and its instance
 * tables) and a compiled runtime snapshot. Writing design-time records alone
 * produces a flow that renders correctly in the Flow Designer UI and never
 * executes -- publishing is what compiles the snapshot, expands actions into
 * steps, and registers the trigger in sys_flow_record_trigger.
 *
 * Publishing goes through the platform's Workflow Automation Fluent API. When
 * that endpoint is absent (older instances, or the ServiceNow IDE plugins are
 * not active) we fall back to calling FlowDesignerUtils directly through a
 * background script, which is what the endpoint does internally anyway.
 */

import { decodeGzipJson } from './sdk.js';
import { createVerifiedFlowVersion } from './flow-versioning.js';

const ACTIVATE_PATH = '/api/now/wfa_fluent/activate_flows';
const PROCESSFLOW_PATH = '/api/now/processflow/flow';

// The endpoint returns 200 (all published), 207 (partial) or 422 (all failed).
// 422 is NOT an error case -- it carries a per-flow result body that is the
// most useful output this command produces, so it must not be thrown away.
const RESULT_STATUSES = new Set([200, 207, 422]);

// Instances without the endpoint answer 400 with this in the message.
const MISSING_ENDPOINT = 'does not represent any resource';

/**
 * Publish (activate) one or more flows.
 *
 * @param {object} sdk        SDKClient
 * @param {string[]} flowIDs  sys_ids of flows/subflows to publish
 * @param {string[]} actionIDs sys_ids of custom actions to publish
 * @param {object} [options]
 * @param {string} [options.scope] sys_id of the app that owns them. The platform refuses to save a scoped action from
 *   another scope ("insufficient access level"), whichever scope the session has selected; the Now SDK sends it too.
 * @returns {Promise<{summary: object, results: object[], via: string}>}
 */
export async function publishFlows(sdk, flowIDs = [], actionIDs = [], { scope = '', ...scriptOptions } = {}) {
  if (flowIDs.length === 0 && actionIDs.length === 0) {
    throw new Error('Nothing to publish: provide at least one flow or action sys_id.');
  }

  const body = JSON.stringify({
    flows: flowIDs.map(sys_id => ({ sys_id, active: 'true', state: '' })),
    actions: actionIDs.map(sys_id => ({ sys_id, active: 'true', state: '' })),
  });

  // fetchResponse rather than request(): request() throws on any non-2xx, which
  // would discard the 422 body we specifically want to report.
  const query = scope ? `?${new URLSearchParams({ sysparm_transaction_scope: scope })}` : '';
  const resp = await sdk.fetchResponse(`${sdk.baseURL}${ACTIVATE_PATH}${query}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body,
  });

  const text = await resp.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { /* non-JSON error page */ }

  if (RESULT_STATUSES.has(resp.status) && parsed?.result) {
    const { summary, results } = parsed.result;
    if (summary && typeof summary === 'object' && Array.isArray(results)) {
      return { summary, results, via: 'wfa_fluent' };
    }
    throw new Error(`Publish failed (HTTP ${resp.status}): malformed result body`);
  }

  const message = parsed?.result?.error?.message
    ?? parsed?.error?.message
    ?? parsed?.message
    ?? resp.statusText;

  if (message && message.includes(MISSING_ENDPOINT)) {
    return publishViaScript(sdk, flowIDs, actionIDs, scriptOptions);
  }

  throw new Error(`Publish failed (HTTP ${resp.status}): ${message}`);
}

/** Publish one flow through the ProcessFlow snapshot/version lifecycle. */
export async function publishFlowLifecycle(sdk, instance, flowId) {
  const flowRecord = sdk.get ? await sdk.get('sys_hub_flow', flowId) : null;
  const flowPath = `${instance}${PROCESSFLOW_PATH}/${encodeURIComponent(flowId)}`;
  // sys_hub_flow.scope is often omitted by the Table API for newly created
  // flows. The ProcessFlow definition carries the application scope needed by
  // its snapshot and version endpoints, so read it before constructing either.
  let scope = str(flowRecord, 'scope');
  let definitionResponse;
  if (!scope) {
    definitionResponse = await sdk.request(flowPath, { method: 'GET' });
    const initialDefinition = definitionResponse?.result?.data ?? definitionResponse?.data?.result?.data ?? definitionResponse?.data ?? definitionResponse?.result ?? definitionResponse;
    scope = str(initialDefinition, 'scope');
    if (!scope) throw new Error(`Flow ${flowId} has no transaction scope; refusing to publish`);
  }
  if (!definitionResponse) {
    definitionResponse = await sdk.request(`${flowPath}?sysparm_transaction_scope=${encodeURIComponent(scope)}`, { method: 'GET' });
  }
  const definition = definitionResponse?.result?.data ?? definitionResponse?.data?.result?.data ?? definitionResponse?.data ?? definitionResponse?.result ?? definitionResponse;
  if (!definition || typeof definition !== 'object') throw new Error(`Flow definition could not be read for ${flowId}`);
  const definitionScope = str(definition, 'scope');
  if (definitionScope && definitionScope !== scope) throw new Error(`Flow definition scope did not match saved flow ${flowId}`);
  const flowType = (str(definition, 'type') || str(flowRecord, 'type')).toLowerCase();
  const isSubflow = flowType === 'subflow';
  const publishUrl = isSubflow
    ? `${instance}${PROCESSFLOW_PATH}/${encodeURIComponent(flowId)}/subflow?sysparm_transaction_scope=${encodeURIComponent(scope)}`
    : `${instance}${PROCESSFLOW_PATH}/${encodeURIComponent(flowId)}/snapshot`;
  const snapshot = await sdk.request(publishUrl, {
    method: 'POST',
    body: JSON.stringify(definition),
  });
  // A flow that does not compile is answered with 200, an empty result.errorMessage and the reason inside result.data.
  const reason = str(snapshot?.result, 'errorMessage') || str(snapshot?.result?.data, 'errorMessage');
  if (snapshot?.errors?.length || reason) {
    throw new Error(`${isSubflow ? 'Subflow publish' : 'Flow snapshot'} failed for ${flowId}${reason ? `: ${reason.replace(/\.$/, '')}` : ''}. Nothing new was published; an earlier published version, if there is one, is unchanged.`);
  }
  const { version } = await createVerifiedFlowVersion(sdk, {
    instance, flowId, scope, type: 'Activate/Publish', annotation: isSubflow ? 'JSN subflow publish' : 'JSN flow publish',
  });
  const activeFlow = sdk.get ? await sdk.get('sys_hub_flow', flowId) : null;
  const active = String(activeFlow?.active?.value ?? activeFlow?.active ?? '').toLowerCase() === 'true';
  if (!active) throw new Error(`${isSubflow ? 'Subflow' : 'Flow'} ${flowId} publish did not persist active=true`);
  // A flow published before stays active, so active alone does not show that this publish worked.
  if (str(activeFlow, 'status').toLowerCase() === 'draft') throw new Error(`${isSubflow ? 'Subflow' : 'Flow'} ${flowId} is still a draft after publishing. An earlier published version, if there is one, keeps running. Open it in Flow Designer to see what it reports.`);
  return {
    flow_id: flowId,
    ...(isSubflow ? { type: 'subflow', via: 'processflow/subflow' } : {}),
    active,
    snapshot: snapshot?.result ?? snapshot,
    version,
    lifecycle: 'Activate/Publish',
  };
}

/**
 * Fallback: call FlowDesignerUtils.publishAll() through a background script.
 * Same code path the REST endpoint uses internally.
 */
export async function publishViaScript(sdk, flowIDs = [], actionIDs = [], { timeout, timeoutFlag } = {}) {
  const script = `
var helper = new FlowDesignerUtils();
var result = helper.publishAll({
  flows: ${JSON.stringify(flowIDs.map(sys_id => ({ sys_id, active: 'true', state: '' })))},
  actions: ${JSON.stringify(actionIDs.map(sys_id => ({ sys_id, active: 'true', state: '' })))}
});
gs.print('JSN_PUBLISH_RESULT:' + JSON.stringify(result));
`.trim();

  const out = await sdk.executeScript(script, 'global', { timeout, timeoutFlag });
  const text = typeof out === 'string' ? out : (out?.output ?? '');
  const match = text.match(/JSN_PUBLISH_RESULT:(\{.*\})/);
  if (!match) {
    throw new Error(
      'Publish fallback ran but returned no parseable result.\n'
      + 'The wfa_fluent endpoint is missing on this instance -- check that the '
      + 'ServiceNow IDE Platform and IDE Runtime Services plugins are active.',
    );
  }

  let result;
  try {
    result = JSON.parse(match[1]);
  } catch {
    throw new Error('Publish fallback returned malformed JSON result.');
  }
  const items = result?.items;
  const succeeded = result?.successCount;
  if (!result || typeof result !== 'object' || Array.isArray(result)
    || !Array.isArray(items)
    || !Number.isInteger(succeeded) || succeeded < 0 || succeeded > items.length) {
    throw new Error('Publish fallback returned a malformed result body.');
  }
  return {
    summary: { total: items.length, succeeded, failed: items.length - succeeded },
    results: items,
    via: 'FlowDesignerUtils',
  };
}

/**
 * Preflight: can this instance publish flows at all?
 *
 * The Now SDK swallows a missing endpoint at debug level, so an install can
 * report success while every flow it deployed stays inert. This surfaces it.
 */
export async function publishDoctor(sdk) {
  const checks = [];

  const defs = await sdk.list('sys_ws_definition', qs({
    sysparm_query: 'service_id=wfa_fluent',
    sysparm_fields: 'sys_id,name,base_uri,active',
    sysparm_limit: '5',
  }));
  const def = defs.find(candidate => str(candidate, 'active') === 'true'
    && str(candidate, 'base_uri') === '/api/now/wfa_fluent');
  const defUsable = Boolean(def)
    && str(def, 'active') === 'true'
    && str(def, 'base_uri') === '/api/now/wfa_fluent';
  checks.push({
    name: 'wfa_fluent REST API',
    ok: defUsable,
    detail: def ? `${str(def, 'name')} at ${str(def, 'base_uri')}` : 'not found',
  });

  const defID = str(def, 'sys_id');
  const ops = await sdk.list('sys_ws_operation', qs({
    sysparm_query: defID
      ? `web_service_definition=${defID}^relative_path=/activate_flows`
      : 'relative_path=/activate_flows',
    sysparm_fields: 'sys_id,name,http_method,relative_path,active,web_service_definition',
    sysparm_limit: '5',
  }));
  const op = ops.find(candidate => str(candidate, 'active') === 'true'
    && str(candidate, 'http_method').toUpperCase() === 'POST'
    && str(candidate, 'relative_path') === '/activate_flows'
    && (!str(candidate, 'web_service_definition') || str(candidate, 'web_service_definition') === str(def, 'sys_id')));
  const opUsable = Boolean(op)
    && str(op, 'active') === 'true'
    && str(op, 'http_method').toUpperCase() === 'POST'
    && str(op, 'relative_path') === '/activate_flows';
  checks.push({
    name: 'POST /activate_flows operation',
    ok: opUsable,
    detail: op ? `${str(op, 'http_method')} ${str(op, 'relative_path')}` : 'not found',
  });

  // sys_plugins is commonly blocked by an API-level ACL even for admins, so
  // treat this as supporting evidence: report it when readable, skip it when
  // not. The endpoint checks above are the load-bearing ones -- if they pass,
  // publishing works regardless of what we can see here.
  let plugins = null;
  try {
    plugins = await sdk.list('sys_plugins', qs({
      sysparm_query: 'nameSTARTSWITHServiceNow IDE',
      sysparm_fields: 'name,active',
      sysparm_limit: '20',
    }));
  } catch {
    checks.push({
      name: 'ServiceNow IDE plugins',
      ok: true,
      skipped: true,
      detail: 'not checked — no read access to sys_plugins',
    });
  }

  if (plugins) {
    for (const wanted of ['ServiceNow IDE Platform', 'ServiceNow IDE Runtime Services']) {
      const p = plugins.find(x => str(x, 'name') === wanted);
      checks.push({
        name: wanted,
        ok: Boolean(p) && str(p, 'active') === 'true',
        detail: p ? (str(p, 'active') === 'true' ? 'active' : 'inactive') : 'not found',
      });
    }
  }

  return { ok: checks.every(c => c.ok), checks };
}

/**
 * Is this flow actually going to run?
 *
 * Every check here corresponds to a way a flow can look completely healthy in
 * the UI and still never execute.
 */
export async function flowStatus(sdk, sysID, { flow: read, trigger } = {}) {
  // A caller that already read the flow row (with master_snapshot and version) or started readFlowTrigger passes them.
  const flow = read || await sdk.get('sys_hub_flow', sysID);
  if (!flow) throw new Error(`No flow found with sys_id ${sysID}`);

  const name = str(flow, 'name');
  const type = str(flow, 'type');
  const checks = [];

  // Saving a published flow makes its row a draft while the published snapshot keeps running: an active flow still runs, without any later changes.
  const snapshot = str(flow, 'master_snapshot');
  const changed = Boolean(snapshot) && str(flow, 'status').toLowerCase() === 'draft';
  checks.push({
    name: 'Published',
    ok: Boolean(snapshot),
    ...(changed ? { warning: true } : {}),
    detail: changed ? `snapshot ${snapshot} is the published version, but the saved flow is a draft -- any later changes are not live until it is published`
      : snapshot ? `snapshot ${snapshot}` : 'never published -- the flow is inert',
  });

  // version selects which generation of instance tables the publisher reads.
  // At 1 it looks in the (empty) v1 tables and publish fails with the very
  // misleading "No Trigger instance found in the flow definition".
  // Flows built on the older engine have no version, and their published copies
  // still run. A blank version without a published snapshot is not that case.
  const version = str(flow, 'version');
  const older = !version && Boolean(snapshot);
  checks.push({
    name: 'Engine version',
    ok: version === '2' || older,
    detail: version === '2' ? 'version 2'
      : `version ${version || 'unset'} -- ${older ? 'built on an older engine, which does not stop its published version running' : 'publish will fail misleadingly; expected 2'}`,
  });

  // The flow record is the liveness gate, NOT the trigger registration row --
  // deactivating a flow leaves sys_flow_record_trigger.active = 1 behind.
  const active = str(flow, 'active') === 'true';
  checks.push({
    name: 'Active',
    ok: active,
    detail: active ? 'active' : 'inactive -- will not run',
  });

  if (type === 'subflow') {
    checks.push({ name: 'Trigger', ok: true, detail: 'subflow -- invoked, no trigger expected' });
    return { flow: { sysID, name, type }, ok: checks.every(c => c.ok), checks };
  }

  const trig = await triggerInfo(sdk, sysID, trigger);
  if (!trig) {
    checks.push({ name: 'Trigger', ok: false, detail: 'no trigger instance found — a flow needs exactly one' });
    return { flow: { sysID, name, type }, ok: false, checks };
  }

  // Only record triggers register a row in sys_flow_record_trigger. Scheduled
  // and application triggers (service_catalog, inbound_email, sla_task,
  // knowledge_management, ...) are dispatched elsewhere, so the registration
  // and condition checks below simply do not apply to them.
  if (!trig.type.startsWith('record_')) {
    checks.push({
      name: 'Trigger',
      ok: true,
      detail: `${trig.type} — not a record trigger, no sys_flow_record_trigger registration expected`,
    });
    return { flow: { sysID, name, type, triggerType: trig.type }, ok: checks.every(c => c.ok), checks };
  }

  const table = trig.table;
  if (!table) {
    checks.push({ name: 'Trigger', ok: false, detail: `${trig.type} trigger has no table set` });
    return { flow: { sysID, name, type, triggerType: trig.type }, ok: false, checks };
  }

  const regs = await sdk.list('sys_flow_record_trigger', qs({
    sysparm_query: `table=${table}`,
    sysparm_fields: 'sys_id,table,condition,active,on_insert,on_update,on_delete',
    sysparm_limit: '100',
  }));

  // NOTE: sys_flow_record_trigger has no column linking a row back to its
  // flow. Keep the table-level evidence useful, but never report it as proof
  // that this particular flow is registered.
  const scope = `${table} (table-wide — registrations cannot be attributed to a single flow)`;

  checks.push({
    name: 'Table registrations',
    ok: true,
    skipped: true,
    detail: regs.length
      ? `${regs.length} registration(s) on ${scope}`
      : `no registration on ${table}`,
  });
  checks.push({
    name: 'Trigger registered',
    ok: true,
    skipped: true,
    detail: regs.length
      ? `cannot verify registration for this flow: ${regs.length} registration(s) found on ${scope}`
      : `cannot verify registration for this flow: no registration on ${table}`,
  });

  // An empty/null condition is never matched -- it does not mean "always".
  // Flow Designer writes "^EQ" for "no condition"; tools that write "" produce
  // a flow that reports published + active and silently never fires.
  const nullCondition = regs.filter(r => !str(r, 'condition'));
  if (regs.length) {
    checks.push({
      name: 'Trigger condition',
      ok: true,
      skipped: true,
      detail: nullCondition.length === 0
        ? `all ${regs.length} registration(s) on ${table} have a condition set`
        : `${nullCondition.length} of ${regs.length} registration(s) on ${scope} have an empty condition — those never fire (expected "^EQ" for "no condition")`,
    });
  }

  return { flow: { sysID, name, type, table }, ok: checks.every(c => c.ok), checks };
}

/**
 * The flow's trigger type, decoded trigger inputs and table when it is a
 * record trigger. Returns null when the flow has no trigger instance at all.
 */
export async function readFlowTrigger(sdk, flowSysID) {
  for (const tbl of ['sys_hub_trigger_instance_v2', 'sys_hub_trigger_instance']) {
    let rows;
    try {
      rows = await sdk.list(tbl, qs({
        sysparm_query: `flow=${flowSysID}`,
        sysparm_fields: 'sys_id,trigger_type,trigger_inputs',
        sysparm_limit: '5',
      }));
    } catch { continue; } // table may not exist on this release
    for (const row of rows) {
      const type = str(row, 'trigger_type');
      if (!type) continue;
      // trigger_inputs is gzip+base64 JSON: the full denormalized input list
      // for the trigger type, of which we only want the record inputs.
      const inputs = decodeGzipJson(row?.trigger_inputs);
      const values = {};
      if (Array.isArray(inputs)) {
        for (const input of inputs) {
          if (input && input.name) values[input.name] = input.value == null ? '' : String(input.value);
        }
      } else if (tbl === 'sys_hub_trigger_instance' && type.startsWith('record_')) {
        // The older engine keeps each input as a variable value instead.
        const stored = await sdk.listStrict('sys_variable_value', qs({
          sysparm_query: `document=${tbl}^document_key=${str(row, 'sys_id')}`,
          sysparm_fields: 'variable.element,value',
          sysparm_display_value: 'false',
          sysparm_limit: '100',
        }));
        for (const input of stored) values[str(input, 'variable.element')] = str(input, 'value');
      }
      return {
        table: values.table || null,
        type,
        condition: values.condition ?? '',
        run_flow_in: values.run_flow_in || undefined,
        run_on_extended: values.run_on_extended || undefined,
        run_when_user_setting: values.run_when_user_setting || undefined,
        trigger_strategy: values.trigger_strategy || undefined,
        inputs: values,
      };
    }
  }
  return null;
}

async function triggerInfo(sdk, flowSysID, read = readFlowTrigger(sdk, flowSysID)) {
  const trigger = await read;
  return trigger ? { type: trigger.type, table: trigger.table } : null;
}

function qs(obj) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(obj)) p.set(k, v);
  return p;
}

function str(record, field) {
  const v = record?.[field];
  if (v && typeof v === 'object') return String(v.value ?? v.display_value ?? '');
  return v == null ? '' : String(v);
}
