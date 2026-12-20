import { assertSafeExactMatch } from './helpers.js';
import { AppError, CodeAPI } from './errors.js';
import { secondsFromMillis } from './flow-context.js';
import { RECORD_TRIGGER_FAMILY, triggerFamily } from './flow-triggers.js';

const FLOW_ENDPOINT = '/api/now/processflow/flow';

function valueOf(value) {
  if (value && typeof value === 'object') return String(value.value ?? value.sys_id ?? value.display_value ?? '');
  return value == null ? '' : String(value);
}

// The transaction scope must be a raw scope identifier. A reference's display
// value is only a label and is never accepted as the scope to dispatch.
function rawScope(value) {
  if (value && typeof value === 'object') return String(value.value ?? value.sys_id ?? '');
  return value == null ? '' : String(value);
}

function savedFlowScope(flow) {
  return rawScope(flow.sys_scope) || rawScope(flow.scope);
}

function findArray(value, key) {
  if (!value || typeof value !== 'object') return [];
  if (Array.isArray(value[key])) return value[key];
  for (const item of Array.isArray(value) ? value : Object.values(value)) {
    const found = findArray(item, key);
    if (found.length) return found;
  }
  return [];
}

function flowData(response) {
  return response?.result?.data ?? response?.data?.result?.data ?? response?.data ?? response?.result ?? response;
}

function findTrigger(definition) {
  return findArray(definition, 'triggerInstances')[0] || findArray(definition, 'trigger_instances')[0] || null;
}

function inputValue(trigger, name) {
  const input = (trigger?.inputs || trigger?.triggerInputs || []).find(item => item?.name === name);
  return valueOf(input?.value ?? input?.displayValue);
}

export function deriveRecordTrigger(definition) {
  const trigger = findTrigger(definition);
  if (!trigger) throw new Error('Flow definition has no trigger instance');
  // `type` is the family; `triggerType` is only the picker category ("Record").
  // triggerFamily keeps a deliberate legacy fallback for saved instances that
  // predate the split.
  const type = triggerFamily(trigger);
  if (type !== RECORD_TRIGGER_FAMILY) throw new Error(`Flow test supports only ${RECORD_TRIGGER_FAMILY} triggers; found ${type || 'unknown'}`);
  const table = inputValue(trigger, 'table');
  if (!table) throw new Error('Flow definition record trigger has no table');
  return { trigger, type, table };
}

function booleanFlag(value) {
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return undefined;
}

// The test endpoint answers 200 with errorMessage/errorCode when the platform will not run the flow.
function dispatchRefusal(response) {
  const result = response?.result;
  if (response == null || result === null) return 'the test endpoint returned no answer';
  if (result?.errorMessage) return result.errorMessage;
  if (result?.errorCode !== undefined && !['0', 0].includes(result.errorCode)) return `the test endpoint returned errorCode ${result.errorCode}`;
  return '';
}

function parseJsonObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch { /* not JSON */ }
  }
  return null;
}

function classifyState(stateRaw, explicitSuccess, explicitCompleted) {
  const state = String(stateRaw || '').toLowerCase();
  const succeeded = ['success', 'succeeded', 'complete', 'completed'].includes(state);
  const failed = ['failed', 'failure', 'error', 'cancelled', 'canceled'].includes(state);
  const completed = explicitCompleted === true || succeeded || failed;
  const success = failed || explicitSuccess === false
    ? false
    : completed && (succeeded || explicitSuccess === true) ? true : undefined;
  return { status: completed ? 'completed' : 'accepted', success };
}

function classifyResponse(response) {
  const data = flowData(response);
  const isBareId = typeof data === 'string' && /^[0-9a-f]{32}$/i.test(data.trim());
  const contextId = isBareId
    ? data.trim()
    : (data?.contextId || data?.context_id || data?.sys_id || data?.execution_id || '');
  const state = isBareId ? '' : valueOf(data?.state ?? data?.status).toLowerCase();
  const succeeded = ['success', 'succeeded'].includes(state);
  const failed = ['failed', 'failure', 'error', 'cancelled', 'canceled'].includes(state);
  const completed = (!isBareId && (booleanFlag(data?.completed) === true || booleanFlag(data?.finished) === true))
    || succeeded
    || failed
    || ['complete', 'completed'].includes(state);
  const explicitSuccess = isBareId ? undefined : booleanFlag(data?.success ?? data?.successful);
  const success = failed || explicitSuccess === false
    ? false
    : completed && (succeeded || explicitSuccess === true) ? true : undefined;
  return {
    accepted: true,
    status: completed ? 'completed' : 'accepted',
    success,
    context_id: contextId || undefined,
    response: data,
  };
}

async function readExecutionContext(sdk, contextId) {
  if (!contextId || !/^[0-9a-f]{32}$/i.test(contextId)) return null;
  let record = null;
  try {
    if (sdk.get) {
      record = await sdk.get('sys_flow_context', contextId);
    } else if (sdk.list) {
      const rows = await sdk.list('sys_flow_context', new URLSearchParams({
        sysparm_query: `sys_id=${contextId}`,
        sysparm_limit: '1',
        sysparm_display_value: 'all',
      }));
      record = Array.isArray(rows) ? rows[0] : null;
    }
  } catch {
    return null;
  }
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  // Only a persisted record whose own sys_id matches the requested context is
  // evidence. Never synthesize an identity from the request or accept a
  // placeholder/empty object as an execution record.
  const recordId = rawScope(record.sys_id);
  if (!/^[0-9a-f]{32}$/i.test(recordId) || recordId.toLowerCase() !== contextId.toLowerCase()) return null;
  const state = valueOf(record.state);
  if (!state.trim()) return null;
  const errorMessage = valueOf(record.error_message) || null;
  const runTime = valueOf(record.run_time) || null;
  const attributes = parseJsonObject(valueOf(record.attributes));
  const outputs = parseJsonObject(valueOf(record.outputs))
    || parseJsonObject(record.outputs)
    || parseJsonObject(valueOf(record.output_data))
    || parseJsonObject(attributes?.outputs)
    || null;
  return {
    record: {
      sys_id: recordId,
      state,
      error_message: errorMessage,
      run_time: runTime,
      run_time_seconds: secondsFromMillis(runTime),
    },
    outputs,
    // A non-empty provider error_message is a failure even when the state says
    // Complete; preserve the message and make the CLI exit nonzero.
    classified: classifyState(state, errorMessage ? false : undefined, errorMessage ? true : undefined),
  };
}

export async function testFlow(sdk, instance, identifier, recordOrOptions) {
  const isOptionsObj = recordOrOptions && typeof recordOrOptions === 'object' && !Array.isArray(recordOrOptions);
  const recordId = isOptionsObj ? recordOrOptions.record : recordOrOptions;
  const inputs = isOptionsObj ? recordOrOptions.inputs : undefined;

  if (inputs !== undefined && (inputs === null || typeof inputs !== 'object' || Array.isArray(inputs))) {
    throw new Error('--inputs must be a JSON object; subflow was not dispatched');
  }
  if (recordId !== undefined && recordId !== null && String(recordId).trim() !== '' && !/^[0-9a-f]{32}$/i.test(String(recordId))) {
    throw new Error('--record must be a 32-character sys_id; flow was not dispatched');
  }

  const flowIdentifier = String(identifier);
  assertSafeExactMatch(flowIdentifier);
  const isId = /^[0-9a-f]{32}$/i.test(flowIdentifier);
  const flowRows = await sdk.list('sys_hub_flow', new URLSearchParams({
    sysparm_query: `${isId ? 'sys_id' : 'name'}=${flowIdentifier}`,
    sysparm_limit: '2',
    sysparm_display_value: 'all',
    sysparm_fields: 'sys_id,name,sys_scope,scope,type',
  }));
  if (!flowRows.length) throw new Error(`Flow not found: ${identifier}`);
  if (flowRows.length > 1) throw new Error(`Flow identifier is ambiguous: ${identifier}`);
  const flow = flowRows[0];
  const flowId = valueOf(flow.sys_id);
  const scope = savedFlowScope(flow);
  if (!scope) throw new Error(`Flow ${flowId} has no transaction scope; flow was not dispatched`);
  const response = await sdk.request(`${instance}${FLOW_ENDPOINT}/${encodeURIComponent(flowId)}?sysparm_transaction_scope=${encodeURIComponent(scope)}`, { method: 'GET' });
  const definition = flowData(response);
  const definitionScope = rawScope(definition.scope);
  if (definitionScope && definitionScope !== scope) throw new Error(`Flow ${flowId} definition scope did not match the saved record; flow was not dispatched`);

  const flowType = (valueOf(definition?.type) || valueOf(flow.type)).toLowerCase();
  if (flowType === 'subflow') {
    if (recordId !== undefined && recordId !== null && String(recordId).trim() !== '') {
      throw new Error(`Subflow ${flowId} does not take --record; pass --inputs '<json>' instead; subflow was not dispatched`);
    }
    const subflowInputs = inputs ?? {};
    const body = {
      ...definition,
      flow: definition,
      outputMap: subflowInputs,
      runOnThread: true,
      tracingEnabled: false,
    };
    let dispatch;
    try {
      dispatch = await sdk.request(`${instance}${FLOW_ENDPOINT}/${encodeURIComponent(flowId)}/test?sysparm_transaction_scope=${encodeURIComponent(scope)}`, {
        method: 'POST',
        body: JSON.stringify(body),
      });
    } catch (error) {
      throw new Error(`Subflow test dispatch failed for ${flowId}: ${error.message}`, { cause: error });
    }
    const classified = classifyResponse(dispatch);
    const refusal = dispatchRefusal(dispatch);
    if (refusal) {
      const data = flowData(dispatch);
      const contextId = classified.context_id || (typeof data === 'string' && /^[0-9a-f]{32}$/i.test(data) ? data : '');
      throw new AppError(CodeAPI, `Subflow test dispatch failed for ${flowId}: ${refusal}${contextId ? ` (flow context ${contextId})` : ''}`,
        `jsn did not retry. Check the flow with jsn flows status ${flowId}.`);
    }
    const context = await readExecutionContext(sdk, classified.context_id);
    const dispatchData = flowData(dispatch);
    const outputs = context?.outputs
      ?? (dispatchData && typeof dispatchData === 'object' ? (parseJsonObject(dispatchData.outputs) || parseJsonObject(dispatchData.outputMap)) : null)
      ?? null;
    const mergedStatus = context?.classified?.status ?? classified.status;
    const mergedSuccess = context?.classified?.success !== undefined ? context.classified.success : classified.success;
    return {
      flow: { id: flowId, name: valueOf(flow.name), type: 'subflow' },
      inputs: subflowInputs,
      outputs,
      ...(context?.record ? { execution: context.record } : {}),
      ...classified,
      status: mergedStatus,
      success: mergedSuccess,
    };
  }

  if (inputs !== undefined) {
    throw new Error(`Flow ${flowId} is not a subflow; use --record <sys_id> to test a record-triggered flow; flow was not dispatched`);
  }
  if (!recordId || !String(recordId).trim()) throw new Error('Flow test requires --record <sys_id>');
  const trigger = deriveRecordTrigger(definition);
  const records = await sdk.list(trigger.table, new URLSearchParams({
    sysparm_query: `sys_id=${recordId}`,
    sysparm_limit: '1',
    sysparm_fields: 'sys_id',
  }));
  if (!records.length) throw new Error(`Record ${recordId} was not found in trigger table ${trigger.table}; flow was not dispatched`);
  const body = {
    ...definition,
    flow: definition,
    outputMap: { current: recordId, table_name: trigger.table },
    runOnThread: true,
    tracingEnabled: false,
  };
  let dispatch;
  try {
    dispatch = await sdk.request(`${instance}${FLOW_ENDPOINT}/${encodeURIComponent(flowId)}/test?sysparm_transaction_scope=${encodeURIComponent(scope)}`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  } catch (error) {
    throw new Error(`Flow test dispatch failed for ${flowId}: ${error.message}`, { cause: error });
  }
  const outcome = classifyResponse(dispatch);
  const refusal = dispatchRefusal(dispatch);
  if (refusal) {
    // actions test reads the context id as a bare sys_id in result.data.
    const data = flowData(dispatch);
    const contextId = outcome.context_id || (typeof data === 'string' && /^[0-9a-f]{32}$/i.test(data) ? data : '');
    throw new AppError(CodeAPI, `Flow test dispatch failed for ${flowId}: ${refusal}${contextId ? ` (flow context ${contextId})` : ''}`,
      `jsn did not retry. Check the flow with jsn flows status ${flowId} and its runs with jsn flows executions --record ${recordId}.`);
  }
  const context = await readExecutionContext(sdk, outcome.context_id);
  const mergedStatus = context?.classified?.status ?? outcome.status;
  const mergedSuccess = context?.classified?.success !== undefined ? context.classified.success : outcome.success;
  return {
    flow: { id: flowId, name: valueOf(flow.name) },
    trigger: { type: trigger.type, table: trigger.table },
    record: recordId,
    ...(context?.record ? { execution: context.record } : {}),
    ...outcome,
    status: mergedStatus,
    success: mergedSuccess,
  };
}
