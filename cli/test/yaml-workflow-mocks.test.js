import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createYamlWorkflowMock, failure, json, IDS } from './helpers/yaml-workflow-mock.js';
import { quoteShellArg } from '../src/helpers.js';

const yaml = createRequire(new URL('../package.json', import.meta.url))('js-yaml');
const REPO = fileURLToPath(new URL('../..', import.meta.url));
const RUN = 'jsn-yaml-demo-mock';
const RUN_SLUG = RUN.replaceAll('-', '_');

test('group-lifecycle scenario: setup, two update cases, exact delete and context readback', async t => {
  const mock = await createYamlWorkflowMock(t);
  // YAML: .github/scripts/acceptance/yaml-demo/group-lifecycle/scenario.yaml
  const context = await mock.run(['scopes', 'current']);
  assert.equal(context.exit, 0, context.stderr);
  assert.equal(context.envelope.data.user, 'fixture');
  assert.equal(context.envelope.data.writes_ready, true);

  const missing = await mock.run(['groups', 'list', '--query', `name=${RUN}`, '--limit', '1']);
  assert.equal(missing.envelope.data.count, 0);

  const created = await mock.run(['groups', 'create', '--data', JSON.stringify({ name: RUN, description: `Created by ${RUN}` })]);
  assert.equal(created.exit, 0, created.stdout + created.stderr);
  const groupId = created.envelope.data.sys_id;
  assert.match(groupId, /^[0-9a-f]{32}$/);
  assert.deepEqual(mock.writes().map(req => `${req.method} ${req.pathname}`), ['POST /api/now/table/sys_user_group']);

  // Case 1 and case 2 from the scenario's cases[] both update the shared setup fixture.
  for (const [description, payload] of [
    [`Case one updated by ${RUN}`, { description: `Case one updated by ${RUN}` }],
    [`Case two updated by ${RUN}`, { description: `Case two updated by ${RUN}` }],
  ]) {
    const updated = await mock.run(['groups', 'update', groupId, '--data', JSON.stringify(payload)]);
    assert.equal(updated.exit, 0, updated.stdout + updated.stderr);
    assert.equal(updated.envelope.data.sys_id, groupId);
    assert.equal(updated.envelope.data.description, description);
    const read = await mock.run(['groups', 'list', '--query', `sys_id=${groupId}`, '--columns', 'name,description', '--limit', '1']);
    assert.equal(read.envelope.data.count, 1);
    assert.equal(read.envelope.data.records[0].description, description);
  }

  const deleted = await mock.run(['groups', 'delete', groupId, '--force']);
  assert.equal(deleted.exit, 0, deleted.stdout + deleted.stderr);
  assert.equal(deleted.envelope.data.identifier, groupId);
  const absent = await mock.run(['groups', 'list', '--query', `sys_id=${groupId}`, '--limit', '1']);
  assert.equal(absent.envelope.data.count, 0);
  const restored = await mock.run(['scopes', 'current']);
  assert.equal(restored.envelope.data.scope, context.envelope.data.scope);
  assert.equal(restored.envelope.data.update_set.sys_id, context.envelope.data.update_set.sys_id);
  assert.equal(restored.envelope.data.user, 'fixture');
});

test('change-authorization-lifecycle scenario: change create, approval submit/approve, and exact cleanup', async t => {
  const mock = await createYamlWorkflowMock(t);
  // YAML: .github/scripts/acceptance/yaml-demo/change-authorization-lifecycle/scenario.yaml
  const context = await mock.run(['scopes', 'current']);
  assert.equal(context.exit, 0, context.stderr);
  const missing = await mock.run(['changes', 'list', '--query', `short_description=${RUN}`, '--limit', '2']);
  assert.equal(missing.envelope.data.count, 0);
  const user = await mock.run(['users', 'list', '--query', 'user_name=fixture', '--columns', 'user_name,sys_id', '--limit', '2']);
  assert.equal(user.envelope.data.count, 1);
  const userId = user.envelope.data.records[0].sys_id;
  assert.equal(userId, IDS.user);

  const created = await mock.run(['changes', 'create', '--data', JSON.stringify({
    short_description: `Change authorization lifecycle ${RUN}`,
    description: `Created by ${RUN}`,
  })]);
  assert.equal(created.exit, 0, created.stdout + created.stderr);
  const changeId = created.envelope.data.sys_id;
  const changeNumber = created.envelope.data.number;
  assert.equal(changeNumber, 'CHG0010001');
  const createCall = mock.requestsTo('POST', '/api/now/table/change_request');
  assert.equal(createCall.length, 1);
  assert.equal(createCall[0].json().short_description, `Change authorization lifecycle ${RUN}`);

  const shown = await mock.run(['changes', 'show', changeId, '--identifier-field', 'sys_id', '--display-values', 'raw']);
  assert.equal(shown.exit, 0, shown.stdout + shown.stderr);
  assert.equal(shown.envelope.data.number, changeNumber);
  const submitted = await mock.run(['approvals', 'submit', 'change_request', changeId, '--force']);
  assert.equal(submitted.exit, 0, submitted.stdout + submitted.stderr);
  assert.equal(submitted.envelope.data.approval, 'requested');
  const afterSubmit = await mock.run(['changes', 'show', changeId, '--identifier-field', 'sys_id', '--display-values', 'raw']);
  assert.equal(afterSubmit.envelope.data.approval, 'requested');

  const approval = await mock.run(['records', 'create', '--table', 'sysapproval_approver', '--data', JSON.stringify({
    state: 'requested', approver: userId, sysapproval: changeId, document_id: changeId,
    source_table: 'change_request', short_description: `Change authorization lifecycle ${RUN}`,
  }), '--expect-scope', 'global', '--expect-update-set', 'Fixture Set']);
  assert.equal(approval.exit, 0, approval.stdout + approval.stderr);
  const approvalId = approval.envelope.data.sys_id;
  const pending = await mock.run(['approvals', 'show', approvalId]);
  assert.equal(pending.exit, 0, pending.stdout + pending.stderr);
  assert.equal(pending.envelope.data.approval.state, 'requested');
  assert.equal(pending.envelope.data.approval.pending, true);
  assert.equal(pending.envelope.data.approval.approver_sys_id, userId);
  assert.equal(pending.envelope.data.approval.sysapproval, changeId);
  assert.equal(pending.envelope.data.target.sys_id, changeId);

  const approved = await mock.run(['approvals', 'approve', approvalId, '--force', '--comments', `Approved by ${RUN}`]);
  assert.equal(approved.exit, 0, approved.stdout + approved.stderr);
  assert.equal(approved.envelope.data.state, 'approved');
  const approveWrite = mock.requests.find(req => req.method === 'PUT' && req.pathname === `/api/now/table/sysapproval_approver/${approvalId}`);
  assert.ok(approveWrite);
  assert.deepEqual(approveWrite.json(), { state: 'approved', comments: `Approved by ${RUN}` });
  const persisted = await mock.run(['approvals', 'show', approvalId]);
  assert.equal(persisted.envelope.data.approval.state, 'approved');
  assert.equal(persisted.envelope.data.approval.pending, false);
  const listed = await mock.run(['approvals', 'list', '--state', 'approved', '--query', `sys_id=${approvalId}`, '--limit', '2']);
  assert.equal(listed.envelope.data.count, 1);
  assert.equal(listed.envelope.data.records[0].approval_id, approvalId);

  const deletedApproval = await mock.run(['records', 'delete', '--table', 'sysapproval_approver', '--sys-id', approvalId, '--force', '--expect-scope', 'global', '--expect-update-set', 'Fixture Set']);
  assert.equal(deletedApproval.exit, 0, deletedApproval.stdout + deletedApproval.stderr);
  assert.equal((await mock.run(['records', 'list', '--table', 'sysapproval_approver', '--query', `sys_id=${approvalId}`, '--limit', '1'])).envelope.data.count, 0);
  const deletedChange = await mock.run(['changes', 'delete', changeId, '--identifier-field', 'sys_id', '--force']);
  assert.equal(deletedChange.exit, 0, deletedChange.stdout + deletedChange.stderr);
  assert.equal((await mock.run(['changes', 'list', '--query', `sys_id=${changeId}`, '--limit', '1'])).envelope.data.count, 0);
  assert.equal((await mock.run(['changes', 'list', '--query', `short_description=${RUN}`, '--limit', '1'])).envelope.data.count, 0);
  const finalContext = await mock.run(['scopes', 'current']);
  assert.equal(finalContext.envelope.data.scope, context.envelope.data.scope);
  assert.equal(finalContext.envelope.data.update_set.sys_id, context.envelope.data.update_set.sys_id);
});

test('inbound-email-reply-notification scenario: config persistence, why evidence, and exact cleanup', async t => {
  const mock = await createYamlWorkflowMock(t);
  // YAML: .github/scripts/acceptance/yaml-demo/inbound-email-reply-notification/scenario.yaml
  const context = await mock.run(['scopes', 'current']);
  assert.equal(context.envelope.data.writes_ready, true);
  const scriptFile = path.join(REPO, '.github/scripts/acceptance/yaml-demo/inbound-email-reply-notification/assets/inbound-reply.js');
  assert.equal((await mock.run(['email', 'list', '--query', `name=${RUN} reply`, '--limit', '1'])).envelope.data.count, 0);
  assert.equal((await mock.run(['notifications', 'list', '--query', `name=${RUN} notification`, '--limit', '1'])).envelope.data.count, 0);

  const incident = await mock.run(['incidents', 'create', '--data', JSON.stringify({
    short_description: `Inbound email reply incident ${RUN}`,
    description: `Acceptance fixture for inbound email reply notification ${RUN}`,
  })]);
  assert.equal(incident.exit, 0, incident.stdout + incident.stderr);
  const incidentId = incident.envelope.data.sys_id;
  const incidentNumber = incident.envelope.data.number;
  const shownIncident = await mock.run(['incidents', 'show', incidentNumber, '--display-values', 'raw']);
  assert.equal(shownIncident.envelope.data.sys_id, incidentId);
  const user = await mock.run(['users', 'list', '--query', 'user_name=fixture', '--columns', 'user_name,sys_id', '--limit', '2']);
  const userId = user.envelope.data.records[0].sys_id;

  const action = await mock.run(['email', 'create', '--data', JSON.stringify({
    name: `${RUN} reply`, active: false, type: 'Reply', table: 'incident',
    description: `Acceptance fixture ${RUN}; mailbox delivery is not simulated`, sys_scope: 'global',
  }), '--script-file', scriptFile, '--expect-scope', 'global', '--expect-update-set', 'Fixture Set']);
  assert.equal(action.exit, 0, action.stdout + action.stderr);
  const actionId = action.envelope.data.sys_id;
  assert.equal(action.envelope.data.name, `${RUN} reply`);
  const actionPost = mock.requestsTo('POST', '/api/now/table/sysevent_in_email_action')[0];
  assert.equal(actionPost.json().sys_scope, 'global');
  assert.match(actionPost.json().script, /runInboundAction/);

  const notification = await mock.run(['records', 'create', '--table', 'sysevent_email_action', '--data', JSON.stringify({
    name: `${RUN} notification`, collection: 'incident', active: false, generation_type: 'engine',
    action_insert: false, action_update: true, condition: `number=${incidentNumber}`,
    recipient_users: userId, subject: `Reply received for ${RUN}`,
    message_html: `<p>Incident reply configuration for ${RUN}</p>`, sys_scope: 'global',
  }), '--expect-scope', 'global', '--expect-update-set', 'Fixture Set']);
  assert.equal(notification.exit, 0, notification.stdout + notification.stderr);
  const notificationId = notification.envelope.data.sys_id;
  const listed = await mock.run(['notifications', 'list', '--query', `name=${RUN} notification`, '--limit', '1']);
  assert.equal(listed.exit, 0, listed.stdout + listed.stderr);
  assert.equal(listed.envelope.data.count, 1);
  assert.equal(listed.envelope.data.records[0].name, `${RUN} notification`);

  const why = await mock.run(['notifications', 'why', 'incident', incidentNumber, 'fixture', '--include-inactive']);
  assert.equal(why.exit, 0, why.stdout + why.stderr);
  assert.equal(why.envelope.data.record.sys_id, incidentId);
  assert.equal(why.envelope.data.user.user_name, 'fixture');
  assert.equal(why.envelope.data.coverage.active_only, false);

  const deletes = [
    ['email', 'delete', actionId, '--force', '--expect-scope', 'global', '--expect-update-set', 'Fixture Set'],
    ['records', 'delete', '--table', 'sysevent_email_action', '--sys-id', notificationId, '--force', '--expect-scope', 'global', '--expect-update-set', 'Fixture Set'],
    ['records', 'delete', '--table', 'incident', '--sys-id', incidentId, '--force'],
  ];
  for (const args of deletes) {
    const result = await mock.run(args);
    assert.equal(result.exit, 0, `${args.join(' ')}: ${result.stdout}${result.stderr}`);
  }
  assert.equal((await mock.run(['email', 'list', '--query', `sys_id=${actionId}`, '--limit', '1'])).envelope.data.count, 0);
  assert.equal((await mock.run(['records', 'list', '--table', 'sysevent_email_action', '--query', `sys_id=${notificationId}`, '--limit', '1'])).envelope.data.count, 0);
  assert.equal((await mock.run(['records', 'list', '--table', 'incident', '--query', `sys_id=${incidentId}`, '--limit', '1'])).envelope.data.count, 0);
  assert.equal((await mock.run(['scopes', 'current'])).envelope.data.user, 'fixture');
});

test('inbound-rest-automation scenario: scripted REST API, business rule, inbound incident, and exact cleanup', async t => {
  const API_ID = '2'.repeat(32);
  const API_BASE = '/api/x_fixture';
  const INCIDENT_ID = '3'.repeat(32);
  let mock;
  const route = req => {
    if (req.method === 'POST' && req.pathname === '/api/now/table/sys_ws_definition') {
      const created = { ...(req.json() || {}), sys_id: API_ID, namespace: 'x_fixture', base_uri: API_BASE };
      mock.add('sys_ws_definition', created);
      return json({ result: created }, { status: 201 });
    }
    if (req.method === 'POST' && req.pathname === `${API_BASE}/incident`) {
      const body = req.json() || {};
      const incident = {
        sys_id: INCIDENT_ID, number: 'INC0050001', short_description: body.short_description,
        description: `Automated by inbound REST integration: ${body.short_description}`, sys_class_name: 'incident',
      };
      mock.add('incident', incident);
      mock.add('task', incident);
      return json({ result: { result: { sys_id: INCIDENT_ID, short_description: body.short_description } } });
    }
    return undefined;
  };
  mock = await createYamlWorkflowMock(t, { route });
  // YAML: .github/scripts/acceptance/yaml-demo/inbound-rest-automation/scenario.yaml
  assert.equal((await mock.run(['scopes', 'current'])).envelope.data.writes_ready, true);
  assert.equal((await mock.run(['records', 'list', '--table', 'sys_ws_definition', '--query', `name=${RUN} inbound REST`, '--limit', '1'])).envelope.data.count, 0);
  assert.equal((await mock.run(['records', 'list', '--table', 'sys_ws_definition', '--query', 'service_id=jsn_yaml_inbound_rest_automation', '--limit', '1'])).envelope.data.count, 0);

  const scriptDir = path.join(REPO, '.github/scripts/acceptance/yaml-demo/inbound-rest-automation/assets');
  const created = await mock.run(['scrapi', 'create', '--name', `${RUN} inbound REST`, '--service-id', 'jsn_yaml_inbound_rest_automation',
    '--resource', `receive=POST:/incident:${path.join(scriptDir, 'receive.js')}`,
    '--description', `Acceptance fixture ${RUN}; inserts an incident through the scripted REST operation`,
    '--expect-scope', 'global', '--expect-update-set', 'Fixture Set']);
  assert.equal(created.exit, 0, created.stdout + created.stderr);
  assert.equal(created.envelope.data.api_definition.sys_id, API_ID);
  assert.deepEqual(created.envelope.data.operations[0], { name: 'receive', method: 'POST', relative_path: '/incident' });
  const definitionPost = mock.requestsTo('POST', '/api/now/table/sys_ws_definition')[0];
  assert.equal(definitionPost.json().service_id, 'jsn_yaml_inbound_rest_automation');
  const operationPost = mock.requestsTo('POST', '/api/now/table/sys_ws_operation')[0];
  assert.equal(operationPost.json().http_method, 'POST');
  assert.match(operationPost.json().operation_script, /runInboundRest|short_description|result/);

  const shown = await mock.run(['scrapi', 'show', API_ID]);
  assert.equal(shown.exit, 0, shown.stdout + shown.stderr);
  assert.equal(shown.envelope.data.definition.sys_id, API_ID);
  assert.equal(shown.envelope.data.definition.base_uri, API_BASE);
  assert.equal(shown.envelope.data.resources[0].name, 'receive');
  assert.equal(shown.envelope.data.resources[0].method, 'POST');
  const op = await mock.run(['records', 'list', '--table', 'sys_ws_operation', '--query', `web_service_definition=${API_ID}`, '--columns', 'name,http_method,relative_path,active', '--limit', '2', '--display-values', 'raw']);
  assert.equal(op.envelope.data.count, 1);
  const operationId = op.envelope.data.records[0].sys_id;

  const rule = await mock.run(['rules', 'create', '--data', JSON.stringify({
    name: `Inbound REST ${RUN}`, collection: 'incident', when: 'before', active: true,
    action_insert: true, action_update: false, action_delete: false, order: 100,
    filter_condition: `short_description=${RUN}`, sys_scope: 'global',
  }), '--script-file', path.join(scriptDir, 'rule.js'), '--expect-scope', 'global', '--expect-update-set', 'Fixture Set']);
  assert.equal(rule.exit, 0, rule.stdout + rule.stderr);
  const ruleId = rule.envelope.data.sys_id;
  const ruleShow = await mock.run(['rules', 'show', ruleId, '--display-values', 'raw']);
  assert.equal(ruleShow.exit, 0, ruleShow.stdout + ruleShow.stderr);
  assert.equal(ruleShow.envelope.data.name, `Inbound REST ${RUN}`);
  assert.equal(ruleShow.envelope.data.collection, 'incident');
  assert.equal(ruleShow.envelope.data.when, 'before');

  const inbound = await mock.run(['rest', `${API_BASE}/incident`, '--method', 'POST', '--data',
    JSON.stringify({ short_description: RUN, description: 'pending' }),
    '--expect-scope', 'global', '--expect-update-set', 'Fixture Set']);
  assert.equal(inbound.exit, 0, inbound.stdout + inbound.stderr);
  assert.equal(inbound.envelope.data.result.result.short_description, RUN);
  const read = await mock.run(['incidents', 'list', '--query', `sys_id=${INCIDENT_ID}`, '--columns', 'short_description,description', '--limit', '2', '--display-values', 'raw']);
  assert.equal(read.envelope.data.count, 1);
  assert.equal(read.envelope.data.records[0].description, `Automated by inbound REST integration: ${RUN}`);

  for (const args of [
    ['records', 'delete', '--table', 'incident', '--sys-id', INCIDENT_ID, '--force'],
    ['rules', 'delete', ruleId, '--force', '--expect-scope', 'global', '--expect-update-set', 'Fixture Set'],
    ['records', 'delete', '--table', 'sys_ws_operation', '--sys-id', operationId, '--force', '--expect-scope', 'global', '--expect-update-set', 'Fixture Set'],
    ['records', 'delete', '--table', 'sys_ws_definition', '--sys-id', API_ID, '--force', '--expect-scope', 'global', '--expect-update-set', 'Fixture Set'],
  ]) {
    const result = await mock.run(args);
    assert.equal(result.exit, 0, `${args.join(' ')}: ${result.stdout}${result.stderr}`);
  }
  assert.equal((await mock.run(['records', 'list', '--table', 'incident', '--query', `sys_id=${INCIDENT_ID}`, '--limit', '1'])).envelope.data.count, 0);
  assert.equal((await mock.run(['rules', 'list', '--query', `sys_id=${ruleId}`, '--limit', '1'])).envelope.data.count, 0);
  assert.equal((await mock.run(['records', 'list', '--table', 'sys_ws_operation', '--query', `sys_id=${operationId}`, '--limit', '1'])).envelope.data.count, 0);
  assert.equal((await mock.run(['records', 'list', '--table', 'sys_ws_definition', '--query', `sys_id=${API_ID}`, '--limit', '1'])).envelope.data.count, 0);
  assert.equal((await mock.run(['scopes', 'current'])).envelope.data.update_set.name, 'Fixture Set');
});

test('7-incident-routing-sla scenario: group/incident routing, SLA polling and repair preview, and cleanup', async t => {
  const SLA_ID = '4'.repeat(32);
  let whyCalls = 0;
  let mock;
  const route = req => {
    if (req.method === 'POST' && req.pathname === '/api/now/table/incident') {
      const body = req.json();
      const incident = { ...body, sys_id: '7'.repeat(32), number: 'INC0070001', priority: '3', state: '1', sys_class_name: 'incident' };
      mock.add('incident', incident);
      mock.add('task', incident);
      return json({ result: incident }, { status: 201 });
    }
    if (req.pathname === '/sys.scripts.do' && req.method === 'GET') {
      return { status: 200, body: '<html><input name="sysparm_ck" type="hidden" value="csrf-token"></html>', headers: { 'content-type': 'text/html' } };
    }
    if (req.pathname === '/sys.scripts.do' && req.method === 'POST') {
      if (req.bodyText.includes('JSN_SLA_WHY')) {
        whyCalls += 1;
        if (whyCalls === 1) return failure(503, 'Temporary SLA probe failure');
        const payload = {
          found: true, case_sensitive: false,
          definitions: [{ sys_id: SLA_ID, condition_class: 'SLAConditionBase', when_to_cancel: null, when_to_resume: null,
            conditions: { start: true, pause: false, resume: false, stop: false, cancel: false }, errors: [], changes: [] }],
        };
        return { status: 200, body: `<html><PRE>JSN_SLA_WHY:${JSON.stringify(payload)}</PRE></html>`, headers: { 'content-type': 'text/html' } };
      }
      return failure(500, 'unexpected repair script in preview');
    }
    return undefined;
  };
  mock = await createYamlWorkflowMock(t, {
    route,
    tables: {
      contract_sla: [{ sys_id: SLA_ID, name: 'Priority response', collection: 'incident', active: 'true', type: 'response', duration_type: '', duration: '4 hours', schedule_source: 'no_schedule' }],
      dl_u_priority: [{ sys_id: '8'.repeat(32), active: 'true', impact: '2', urgency: '2', priority: '3', order: '100' }],
      sys_properties: [{ sys_id: '5'.repeat(32), name: 'com.snc.sla.repair.enabled', value: 'true' }],
      sys_choice: [{ sys_id: '9'.repeat(32), name: 'incident', element: 'close_code', value: 'Resolved by caller', label: 'Resolved by caller', inactive: 'false', sequence: '1' }],
    },
  });
  // YAML: .github/scripts/acceptance/yaml-demo/7-incident-routing-sla/scenario.yaml
  const group = await mock.run(['groups', 'create', '--data', JSON.stringify({ name: RUN, description: `Routing acceptance group ${RUN}` })]);
  assert.equal(group.exit, 0, group.stdout + group.stderr);
  const groupId = group.envelope.data.sys_id;
  const incident = await mock.run(['incidents', 'create', '--data', JSON.stringify({ short_description: RUN, description: `Routing acceptance incident ${RUN}` }),
    '--priority', '3', '--field', `assignment_group=${groupId}`]);
  assert.equal(incident.exit, 0, incident.stdout + incident.stderr);
  const incidentId = incident.envelope.data.sys_id;
  const incidentNumber = incident.envelope.data.number;
  assert.equal(incident.envelope.data.priority, '3');
  mock.add('task_sla', { sys_id: '6'.repeat(32), task: incidentId, sla: { value: SLA_ID, display_value: 'Priority response' }, stage: 'in_progress', active: 'true', has_breached: 'false', start_time: '2026-12-16 00:00:00' });

  const raw = await mock.run(['incidents', 'list', '--query', `sys_id=${incidentId}`, '--columns', 'sys_id,number,short_description,priority,state,assignment_group', '--limit', '1', '--display-values', 'raw']);
  assert.equal(raw.envelope.data.count, 1);
  assert.equal(raw.envelope.data.records[0].priority, '3');
  const task = await mock.run(['slas', 'task', incidentNumber]);
  assert.equal(task.exit, 0, task.stdout + task.stderr);
  assert.equal(task.envelope.data.task.sys_id, incidentId);
  assert.equal(task.envelope.data.task.table, 'incident');
  assert.equal(task.envelope.data.count, 1);

  // Bounded poll: the first script response is transient, the retry succeeds within attempts=3.
  let why;
  for (let attempt = 1; attempt <= 3; attempt++) {
    why = await mock.run(['slas', 'why', incidentNumber]);
    if (why.exit === 0) break;
  }
  assert.equal(why.exit, 0, why.stdout + why.stderr);
  assert.equal(whyCalls, 2);
  assert.equal(why.envelope.data.task.sys_id, incidentId);
  assert.equal(why.envelope.data.more, false);
  assert.equal(why.envelope.data.more_task_slas, false);

  const code = await mock.run(['records', 'list', '--table', 'sys_choice', '--query', 'name=incident^element=close_code^inactive=false^ORDERBYsequence', '--columns', 'value', '--limit', '1', '--display-values', 'raw']);
  assert.equal(code.exit, 0, code.stdout + code.stderr);
  assert.equal(code.envelope.data.records[0].value, 'Resolved by caller');
  const resolved = await mock.run(['incidents', 'update', incidentNumber, '--field', 'state=6', '--field', `close_notes=Resolved by ${RUN}`, '--field', 'close_code=Resolved by caller']);
  assert.equal(resolved.exit, 0, resolved.stdout + resolved.stderr);
  assert.equal(resolved.envelope.data.state, '6');
  assert.equal(resolved.envelope.data.close_notes, `Resolved by ${RUN}`);

  const repair = await mock.run(['slas', 'repair', incidentNumber]);
  assert.equal(repair.exit, 0, repair.stdout + repair.stderr);
  assert.equal(repair.envelope.data.dry_run, true);
  assert.equal(repair.envelope.data.writes_performed, false);
  assert.equal(repair.envelope.data.count, 1);
  assert.equal(repair.envelope.data.records[0].task.sys_id, incidentId);
  assert.equal(mock.requestsTo('PUT', `/api/now/table/incident/${incidentId}`).length, 1);

  for (const args of [
    ['incidents', 'delete', incidentNumber, '--force'],
    ['groups', 'delete', groupId, '--force'],
  ]) {
    const result = await mock.run(args);
    assert.equal(result.exit, 0, `${args.join(' ')}: ${result.stdout}${result.stderr}`);
  }
  assert.equal((await mock.run(['incidents', 'list', '--query', `sys_id=${incidentId}`, '--limit', '1', '--columns', 'sys_id'])).envelope.data.count, 0);
  assert.equal((await mock.run(['groups', 'list', '--query', `sys_id=${groupId}`, '--limit', '1'])).envelope.data.count, 0);
});

test('8-scoped-app-lifecycle scenario: BLOCKED prerequisite gate plus local init/build with zero instance writes', async t => {
  const mock = await createYamlWorkflowMock(t);
  // YAML: .github/scripts/acceptance/yaml-demo/8-scoped-app-lifecycle/scenario.yaml
  // run-all blocks suite 8 unless one fresh disposable sys_app fixture is present.
  const context = await mock.run(['scopes', 'current']);
  assert.equal(context.exit, 0, context.stderr);
  const gate = await mock.run(['records', 'list', '--table', 'sys_app', '--query', 'name=jsn Acceptance Fixture^scopeSTARTSWITHx_', '--columns', 'sys_id,name,scope,version', '--limit', '2', '--display-values', 'raw']);
  assert.equal(gate.exit, 0, gate.stdout + gate.stderr);
  assert.equal(gate.envelope.data.count, 0, 'absent fixture is the expected BLOCKED prerequisite');
  assert.equal(mock.writes().length, 0, 'prerequisite read writes nothing');

  const installDir = path.join(mock.directory, 'install');
  const init = await mock.run(['app', 'init', '--dir', installDir, '--name', 'jsn Acceptance Fixture', '--scope', 'x_fixture', '--sys-id', IDS.workflow, '--version', '10.0.0', '--backend', 'package']);
  assert.equal(init.exit, 0, init.stdout + init.stderr);
  assert.equal(init.envelope.data.app, 'jsn Acceptance Fixture');
  assert.equal(init.envelope.data.scope, 'x_fixture');
  assert.equal(init.envelope.data.sys_id, IDS.workflow);
  assert.equal(init.envelope.data.version, '10.0.0');
  assert.equal(init.envelope.data.written_to_instance, false);
  const zip = path.join(mock.directory, 'install.zip');
  const build = await mock.run(['app', 'build', '--dir', init.envelope.data.dir, '--out', zip]);
  assert.equal(build.exit, 0, build.stdout + build.stderr);
  assert.equal(build.envelope.data.version, '10.0.0');
  assert.equal(build.envelope.data.backend, 'package');
  assert.equal(build.envelope.data.records, 0);
  assert.equal(build.envelope.data.entries, 2);
  assert.equal(build.envelope.data.deletes, 0);
  assert.equal(build.envelope.data.written_to_instance, false);
  assert.equal(fs.existsSync(zip), true);
  assert.equal(mock.writes().length, 0, 'local init/build contact no instance and write nothing');
});

test('10-mid-ecc-discovery-ire scenario: BLOCKED MID prerequisite gate and read-only IRE preview payload', async t => {
  let mock;
  const route = req => {
    if (req.method === 'POST' && req.pathname === '/api/now/identifyreconcile/query') {
      const payload = req.json();
      return json({ result: { items: payload.items.map(item => ({ className: item.className, operation: 'insert', sysId: '9'.repeat(32) })), relations: [] } });
    }
    if (req.method === 'POST' && req.pathname === '/api/now/identifyreconcile') return failure(500, 'write endpoint must not be called');
    return undefined;
  };
  mock = await createYamlWorkflowMock(t, { route });
  // YAML: .github/scripts/acceptance/yaml-demo/10-mid-ecc-discovery-ire/scenario.yaml
  const context = await mock.run(['scopes', 'current']);
  assert.equal(context.exit, 0, context.stderr);
  const gate = await mock.run(['midservers', 'list', '--query', 'status=Up^validated=true', '--columns', 'sys_id,name,status,validated', '--limit', '1']);
  assert.equal(gate.exit, 0, gate.stdout + gate.stderr);
  assert.equal(gate.envelope.data.count, 0, 'no Up+validated MID Server is the expected BLOCKED prerequisite');

  const payloadPath = path.join(mock.directory, 'reconcile-preview.json');
  const payload = { items: [{ className: 'cmdb_ci_server', values: { name: `jsn-ire-preview-${RUN}` } }] };
  fs.writeFileSync(payloadPath, JSON.stringify(payload));
  const preview = await mock.run(['cmdb', 'reconcile', payloadPath]);
  assert.equal(preview.exit, 0, preview.stdout + preview.stderr);
  assert.equal(preview.envelope.data.dry_run, true);
  assert.equal(preview.envelope.data.written, false);
  assert.equal(preview.envelope.data.endpoint, '/api/now/identifyreconcile/query');
  assert.deepEqual(preview.envelope.data.written_sys_ids, []);
  assert.equal(preview.envelope.data.items.length, 1);
  const query = mock.requestsTo('POST', '/api/now/identifyreconcile/query');
  assert.equal(query.length, 1);
  assert.deepEqual(query[0].json(), payload);
  assert.equal(mock.writes().filter(req => req.pathname !== '/api/now/identifyreconcile/query').length, 0, 'IRE preview writes no records');
});


test('11-knowledge-attachment-search scenario: article, attachment bytes, GraphQL readback, codesearch and cleanup', async t => {
  const ARTICLE_ID = 'b'.repeat(32);
  const SUMMARY_ID = 'c'.repeat(32);
  const ATTACHMENT_ID = 'd'.repeat(32);
  const BASE_ID = 'e'.repeat(32);
  const attachmentAsset = path.join(REPO, '.github/scripts/acceptance/yaml-demo/11-knowledge-attachment-search/assets/attachment.txt');
  const attachmentBytes = fs.readFileSync(attachmentAsset);
  const attachmentHash = createHash('sha256').update(attachmentBytes).digest('hex');
  const storedBytes = new Map();
  let mock;
  const route = req => {
    if (req.method === 'POST' && req.pathname === '/api/now/table/kb_knowledge') {
      const body = req.json();
      const row = { ...body, sys_id: ARTICLE_ID, number: 'KB0010001', summary: { value: SUMMARY_ID } };
      mock.add('kb_knowledge', row);
      mock.add('kb_knowledge_summary', { sys_id: SUMMARY_ID, article: ARTICLE_ID });
      return json({ result: row }, { status: 201 });
    }
    if (req.pathname === '/api/now/attachment/file' && req.method === 'POST') {
      const row = {
        sys_id: ATTACHMENT_ID, table_name: req.searchParams.get('table_name'),
        table_sys_id: req.searchParams.get('table_sys_id'), file_name: req.searchParams.get('file_name'),
        content_type: 'text/plain', size_bytes: String(req.bodyBuffer.length), hash: attachmentHash,
        sys_created_by: 'fixture', sys_created_on: '2026-12-16 00:00:00',
      };
      storedBytes.set(ATTACHMENT_ID, req.bodyBuffer);
      mock.add('sys_attachment', row);
      return json({ result: row }, { status: 201 });
    }
    if (req.pathname === '/api/now/attachment' && req.method === 'GET') {
      const query = req.searchParams.get('sysparm_query') || '';
      const match = query.match(/table_sys_id=([0-9a-f]{32})/);
      const rows = mock.table('sys_attachment').filter(row => !match || row.table_sys_id === match[1]);
      return json({ result: rows });
    }
    if (req.method === 'GET' && req.pathname.startsWith('/api/now/attachment/') && req.pathname.endsWith('/file')) {
      const id = req.pathname.split('/')[4];
      return storedBytes.has(id) ? { status: 200, body: storedBytes.get(id), headers: { 'content-type': 'application/octet-stream' } } : failure(404, 'missing attachment');
    }
    if (req.method === 'GET' && req.pathname === '/api/now/table/sn_codesearch_table') {
      return json({ result: [] });
    }
    if (req.method === 'POST' && req.pathname === '/api/now/graphql') {
      const query = req.json()?.query || '';
      if (query.includes(`LIKE${RUN}`)) {
        const tables = [...query.matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)\(queryConditions:/g)].map(match => match[1]);
        return json({ data: { GlideRecord_Query: Object.fromEntries([...new Set(tables)].map(table => [table, { _results: [] }])) } });
      }
      const article = mock.table('kb_knowledge').find(row => row.sys_id === ARTICLE_ID) || {};
      const value = field => ({ value: field ?? '' });
      return json({ data: { GlideRecord_Query: { kb_knowledge: { _results: [{
        sys_id: value(article.sys_id), number: value(article.number), short_description: value(article.short_description),
        workflow_state: value(article.workflow_state), text: value(article.text),
        kb_knowledge_base: value(typeof article.kb_knowledge_base === 'object' ? article.kb_knowledge_base?.value : article.kb_knowledge_base),
      }] } } } });
    }
    return undefined;
  };
  mock = await createYamlWorkflowMock(t, {
    route,
    tables: { kb_knowledge_base: [{ sys_id: BASE_ID, title: 'IT', active: 'true' }] },
  });
  // YAML: .github/scripts/acceptance/yaml-demo/11-knowledge-attachment-search/scenario.yaml
  const context = await mock.run(['scopes', 'current']);
  assert.equal(context.exit, 0, context.stderr);
  const author = await mock.run(['records', 'list', '--table', 'sys_user', '--query', 'user_name=fixture', '--columns', 'sys_id,user_name', '--limit', '2', '--display-values', 'raw']);
  assert.equal(author.envelope.data.count, 1);
  const authorId = author.envelope.data.records[0].sys_id;
  const base = await mock.run(['records', 'list', '--table', 'kb_knowledge_base', '--query', 'title=IT^active=true', '--columns', 'sys_id,title,active', '--limit', '2', '--display-values', 'raw']);
  assert.equal(base.envelope.data.count, 1);
  const baseId = base.envelope.data.records[0].sys_id;
  assert.equal((await mock.run(['records', 'list', '--table', 'kb_knowledge', '--query', `short_description=${RUN}`, '--limit', '1'])).envelope.data.count, 0);

  const article = await mock.run(['records', 'create', '--table', 'kb_knowledge', '--data', JSON.stringify({
    short_description: RUN, text: `<p>JSN knowledge fixture ${RUN}</p>`, kb_knowledge_base: baseId,
    author: authorId, workflow_state: 'draft',
  })]);
  assert.equal(article.exit, 0, article.stdout + article.stderr);
  assert.equal(article.envelope.data.sys_id, ARTICLE_ID);
  assert.equal(article.envelope.data.number, 'KB0010001');
  const persisted = await mock.run(['records', 'list', '--table', 'kb_knowledge', '--query', `sys_id=${ARTICLE_ID}`, '--columns', 'sys_id,number,short_description,workflow_state,kb_knowledge_base,author,text', '--limit', '1', '--display-values', 'raw']);
  assert.equal(persisted.envelope.data.count, 1);
  assert.equal(persisted.envelope.data.records[0].text, `<p>JSN knowledge fixture ${RUN}</p>`);

  const upload = await mock.run(['attachments', 'upload', attachmentAsset, '--table', 'kb_knowledge', '--sys-id', ARTICLE_ID, '--name', `jsn-${RUN}.txt`, '--force']);
  assert.equal(upload.exit, 0, upload.stdout + upload.stderr);
  assert.equal(upload.envelope.data.sys_id, ATTACHMENT_ID);
  assert.equal(upload.envelope.data.file_name, `jsn-${RUN}.txt`);
  assert.equal(upload.envelope.data.recordsys_id, ARTICLE_ID);
  const list = await mock.run(['attachments', 'list', '--sys-id', ARTICLE_ID, '--table', 'kb_knowledge']);
  assert.equal(list.envelope.data.count, 1);
  assert.equal(list.envelope.data.attachments[0].file_name, `jsn-${RUN}.txt`);
  assert.equal(list.envelope.data.attachments[0].size_bytes, String(attachmentBytes.length));
  assert.equal(list.envelope.data.attachments[0].hash, attachmentHash);
  const downloadPath = path.join(mock.directory, 'download.txt');
  const download = await mock.run(['attachments', 'download', ATTACHMENT_ID, '--out', downloadPath, '--overwrite']);
  assert.equal(download.exit, 0, download.stdout + download.stderr);
  assert.equal(download.envelope.data.bytes, attachmentBytes.length);
  assert.deepEqual(fs.readFileSync(downloadPath), attachmentBytes);

  const graphql = await mock.run(['graphql', '--query', `query { GlideRecord_Query { kb_knowledge(queryConditions: "sys_id=${ARTICLE_ID}", pagination: {limit: 1, offset: 0}) { _results { sys_id { value } number { value } short_description { value } workflow_state { value } text { value } kb_knowledge_base { value } } } } }`, '--expect-scope', 'global', '--expect-update-set', 'Fixture Set', '--force']);
  assert.equal(graphql.exit, 0, graphql.stdout + graphql.stderr);
  assert.equal(graphql.envelope.data.data.GlideRecord_Query.kb_knowledge._results[0].sys_id.value, ARTICLE_ID);
  assert.equal(graphql.envelope.data.data.GlideRecord_Query.kb_knowledge._results[0].short_description.value, RUN);
  const codesearch = await mock.run(['codesearch', 'search', RUN, '--limit', '5']);
  assert.equal(codesearch.exit, 0, codesearch.stdout + codesearch.stderr);
  assert.equal(codesearch.envelope.data.status, 'complete');
  assert.equal(codesearch.envelope.data.configuration.status, 'complete');
  assert.equal(codesearch.envelope.data.count, 0);

  assert.equal((await mock.run(['scopes', 'set', 'global'])).exit, 0);
  assert.equal((await mock.run(['updatesets', 'set', IDS.updateSet])).exit, 0);
  const deleteAttachment = await mock.run(['records', 'delete', '--table', 'sys_attachment', '--sys-id', ATTACHMENT_ID, '--force']);
  assert.equal(deleteAttachment.exit, 0, deleteAttachment.stdout + deleteAttachment.stderr);
  assert.equal((await mock.run(['attachments', 'list', '--sys-id', ARTICLE_ID, '--table', 'kb_knowledge'])).envelope.data.count, 0);
  for (const args of [
    ['records', 'delete', '--table', 'kb_knowledge', '--sys-id', ARTICLE_ID, '--force'],
    ['records', 'delete', '--table', 'kb_knowledge_summary', '--sys-id', SUMMARY_ID, '--force'],
  ]) {
    const result = await mock.run(args);
    assert.equal(result.exit, 0, `${args.join(' ')}: ${result.stdout}${result.stderr}`);
  }
  assert.equal((await mock.run(['records', 'list', '--table', 'kb_knowledge', '--query', `sys_id=${ARTICLE_ID}`, '--limit', '1'])).envelope.data.count, 0);
  assert.equal((await mock.run(['records', 'list', '--table', 'kb_knowledge_summary', '--query', `sys_id=${SUMMARY_ID}`, '--limit', '1'])).envelope.data.count, 0);
  assert.equal((await mock.run(['scopes', 'current'])).envelope.data.user, 'fixture');
});

test('5-import-transform-dedup scenario: transform map, preview, sync load, repeat dedup and exact cleanup', async t => {
  const STAGE = `u_jsn_stage_${RUN_SLUG}`;
  const TARGET = `u_jsn_item_${RUN_SLUG}`;
  const STAGE_TABLE_ID = '1'.repeat(32);
  const TARGET_TABLE_ID = '2'.repeat(32);
  const IMPORT_ROW_PARENT = '3'.repeat(32);
  const MAP_ID = '4'.repeat(32);
  const ENTRY_KEY_ID = '5'.repeat(32);
  const ENTRY_VALUE_ID = '6'.repeat(32);
  const TARGET_ROW_ID = '7'.repeat(32);
  let loads = 0;
  let mock;
  const route = req => {
    if (req.method === 'POST' && req.pathname === `/api/now/import/${STAGE}`) {
      loads += 1;
      const row = req.json();
      const target = mock.table(TARGET)[0];
      if (loads === 1) {
        mock.add(TARGET, { sys_id: TARGET_ROW_ID, u_key: row.u_key, u_value: row.u_value });
        return json({ import_set: 'ISET0010001', result: [{ status: 'inserted', table: TARGET, sys_id: TARGET_ROW_ID }] });
      }
      target.u_value = row.u_value;
      return json({ import_set: 'ISET0010002', result: [{ status: 'updated', table: TARGET, sys_id: TARGET_ROW_ID }] });
    }
    return undefined;
  };
  mock = await createYamlWorkflowMock(t, {
    route,
    tables: {
      sys_db_object: [
        { sys_id: STAGE_TABLE_ID, name: STAGE, super_class: IMPORT_ROW_PARENT },
        { sys_id: IMPORT_ROW_PARENT, name: 'sys_import_set_row', super_class: '' },
        { sys_id: TARGET_TABLE_ID, name: TARGET, super_class: '' },
      ],
      sys_dictionary: [
        { sys_id: '8'.repeat(32), name: STAGE, element: 'u_key', internal_type: 'string', reference: '' },
        { sys_id: '9'.repeat(32), name: STAGE, element: 'u_value', internal_type: 'string', reference: '' },
        { sys_id: 'a'.repeat(32), name: 'sys_import_set_row', element: 'sys_id', internal_type: 'string', reference: '' },
      ],
      sys_transform_map: [{
        sys_id: MAP_ID, name: `JSN Import ${RUN}`, source_table: STAGE, target_table: TARGET, active: 'true', order: '100',
        run_business_rules: 'false', enforce_mandatory_fields: 'false', copy_empty_fields: 'false',
        create_new_record_on_empty_coalesce_fields: 'false', run_script: 'false', script: '',
      }],
      sys_transform_entry: [
        { sys_id: ENTRY_KEY_ID, map: MAP_ID, source_field: 'u_key', target_field: 'u_key', coalesce: 'true',
          coalesce_empty_fields: 'false', use_source_script: 'false', choice_action: 'ignore', date_format: '', source_script: '' },
        { sys_id: ENTRY_VALUE_ID, map: MAP_ID, source_field: 'u_value', target_field: 'u_value', coalesce: 'false',
          coalesce_empty_fields: 'false', use_source_script: 'false', choice_action: 'ignore', date_format: '', source_script: '' },
      ],
    },
  });
  // YAML: .github/scripts/acceptance/yaml-demo/5-import-transform-dedup/scenario.yaml
  const context = await mock.run(['scopes', 'current']);
  assert.equal(context.exit, 0, context.stderr);
  assert.equal(context.envelope.data.writes_ready, true);

  const maps = await mock.run(['import', 'maps', STAGE]);
  assert.equal(maps.exit, 0, maps.stdout + maps.stderr);
  assert.equal(maps.envelope.data.matched_by, 'source_table');
  assert.equal(maps.envelope.data.maps[0].sys_id, MAP_ID);
  assert.deepEqual(maps.envelope.data.maps[0].coalesce, ['u_key']);
  assert.equal((await mock.run(['records', 'list', '--table', STAGE, '--query', `u_key=${RUN}`, '--columns', 'sys_id,u_key,u_value', '--limit', '5', '--display-values', 'raw'])).envelope.data.count, 0);

  const rowsFile = path.join(mock.directory, 'rows.json');
  const repeatFile = path.join(mock.directory, 'rows-repeat.json');
  fs.writeFileSync(rowsFile, JSON.stringify([{ u_key: RUN, u_value: 'initial' }]));
  fs.writeFileSync(repeatFile, JSON.stringify([{ u_key: RUN, u_value: 'repeat' }]));

  const preview = await mock.run(['import', 'load', STAGE, '--file', rowsFile, '--limit', '10']);
  assert.equal(preview.exit, 0, preview.stdout + preview.stderr);
  assert.equal(preview.envelope.data.dry_run, true);
  assert.equal(preview.envelope.data.rows, 1);
  assert.deepEqual(preview.envelope.data.columns, ['u_key', 'u_value']);
  assert.equal(preview.envelope.data.transform_maps[0].name, `JSN Import ${RUN}`);
  assert.equal(loads, 0, 'dry-run preview sends no Import Set API write');

  const first = await mock.run(['import', 'load', STAGE, '--file', rowsFile, '--limit', '10', '--yes']);
  assert.equal(first.exit, 0, first.stdout + first.stderr);
  assert.equal(first.envelope.data.total, 1);
  assert.equal(first.envelope.data.sent, 1);
  assert.equal(first.envelope.data.failed, 0);
  assert.equal(first.envelope.data.counts.inserted, 1);
  assert.equal(first.envelope.data.results[0].status, 'inserted');
  assert.equal(first.envelope.data.results[0].table, TARGET);
  assert.equal(loads, 1);
  const importPosts = mock.requestsTo('POST', `/api/now/import/${STAGE}`);
  assert.deepEqual(importPosts[0].json(), { u_key: RUN, u_value: 'initial' });

  const second = await mock.run(['import', 'load', STAGE, '--file', repeatFile, '--limit', '10', '--yes']);
  assert.equal(second.exit, 0, second.stdout + second.stderr);
  assert.equal(second.envelope.data.results[0].status, 'updated');
  assert.equal(loads, 2);
  assert.equal(mock.table(TARGET).filter(row => row.u_key === RUN).length, 1, 'repeat load reuses the coalesced target row');
  assert.equal(mock.table(TARGET)[0].u_value, 'repeat');
  const persisted = await mock.run(['records', 'list', '--table', TARGET, '--query', `u_key=${RUN}`, '--columns', 'sys_id,u_key,u_value', '--limit', '5', '--display-values', 'raw']);
  assert.equal(persisted.envelope.data.count, 1);
  assert.equal(persisted.envelope.data.records[0].u_value, 'repeat');

  for (const args of [
    ['records', 'delete', '--table', TARGET, '--sys-id', TARGET_ROW_ID, '--force'],
    ['records', 'delete', '--table', 'sys_transform_entry', '--sys-id', ENTRY_KEY_ID, '--force', '--expect-scope', 'global', '--expect-update-set', 'Fixture Set'],
    ['records', 'delete', '--table', 'sys_transform_entry', '--sys-id', ENTRY_VALUE_ID, '--force', '--expect-scope', 'global', '--expect-update-set', 'Fixture Set'],
    ['records', 'delete', '--table', 'sys_transform_map', '--sys-id', MAP_ID, '--force', '--expect-scope', 'global', '--expect-update-set', 'Fixture Set'],
  ]) {
    const result = await mock.run(args);
    assert.equal(result.exit, 0, `${args.join(' ')}: ${result.stdout}${result.stderr}`);
  }
  assert.equal((await mock.run(['records', 'list', '--table', TARGET, '--query', `sys_id=${TARGET_ROW_ID}`, '--limit', '1', '--display-values', 'raw'])).envelope.data.count, 0);
  assert.equal((await mock.run(['records', 'list', '--table', 'sys_transform_entry', '--query', `map=${MAP_ID}`, '--limit', '1', '--display-values', 'raw'])).envelope.data.count, 0);
  assert.equal((await mock.run(['records', 'list', '--table', 'sys_transform_map', '--query', `sys_id=${MAP_ID}`, '--limit', '1', '--display-values', 'raw'])).envelope.data.count, 0);
  assert.equal((await mock.run(['scopes', 'current'])).envelope.data.update_set.name, 'Fixture Set');
});

test('9-update-set-promotion scenario: create, complete, export XML, offline inspect, restore context and delete set', async t => {
  const REMOTE_SET_ID = '1'.repeat(32);
  const REMOTE_SYS_ID = '2'.repeat(32);
  let exportedName = '';
  let mock;
  const route = req => {
    if (req.method === 'GET' && req.pathname === '/sys.scripts.do') {
      return { status: 200, body: '<html><input name="sysparm_ck" type="hidden" value="csrf-token"></html>', headers: { 'content-type': 'text/html' } };
    }
    if (req.method === 'GET' && req.pathname === '/fluent_update_set_export.do') {
      const row = mock.table('sys_update_set').find(item => item.sys_id === req.searchParams.get('sysparm_sys_id'));
      exportedName = row?.name || '';
      const xml = `<unload><sys_remote_update_set action="INSERT_OR_UPDATE"><sys_id>${REMOTE_SET_ID}</sys_id><remote_sys_id>${REMOTE_SYS_ID}</remote_sys_id><name>${exportedName}</name><state>loaded</state></sys_remote_update_set></unload>`;
      return { status: 200, body: xml, headers: { 'content-type': 'application/xml' } };
    }
    return undefined;
  };
  const profile = { instance_url: 'https://fixture.invalid', auth_method: 'basic', username: 'fixture', read_only: false };
  mock = await createYamlWorkflowMock(t, { route, profiles: { fixture: { ...profile, skip_confirmations: true }, confirming: { ...profile, skip_confirmations: false } } });
  // YAML: .github/scripts/acceptance/yaml-demo/9-update-set-promotion/scenario.yaml
  const initial = await mock.run(['updatesets', 'current']);
  assert.equal(initial.exit, 0, initial.stdout + initial.stderr);
  const context = initial.envelope.data;
  const missing = await mock.run(['updatesets', 'list', '--query', `name=${RUN}`, '--columns', 'sys_id,name,state', '--limit', '1']);
  assert.equal(missing.envelope.data.count, 0);
  const sources = await mock.run(['updatesets', 'sources', '--query', 'active=true', '--limit', '5']);
  assert.equal(sources.exit, 0, sources.stdout + sources.stderr);
  assert.equal(sources.envelope.data.table, 'sys_update_set_source');

  const created = await mock.run(['updatesets', 'create', '--name', RUN, '--description', `Acceptance promotion fixture ${RUN}`, '--scope', 'global']);
  assert.equal(created.exit, 0, created.stdout + created.stderr);
  const setId = created.envelope.data.sys_id;
  assert.equal(created.envelope.data.name, RUN);
  assert.equal(created.envelope.data.state, 'in progress');
  const selected = await mock.run(['updatesets', 'current']);
  assert.equal(selected.envelope.data.scope, 'global');
  assert.equal(selected.envelope.data.update_set.sys_id, setId);
  assert.equal(selected.envelope.data.update_set.name, RUN);
  assert.equal(selected.envelope.data.update_set.state, 'in progress');
  assert.equal(selected.envelope.data.session.update_set_sys_id, setId);
  const rawRead = await mock.run(['records', 'get', '--table', 'sys_update_set', '--sys-id', setId, '--display-values', 'raw']);
  assert.equal(rawRead.envelope.data.name, RUN);
  assert.equal(rawRead.envelope.data.state, 'in progress');

  // --notes-file refusals write nothing; a profile that confirms shows the file's lines, then the YAML step's --notes completes.
  const notesFile = path.join(mock.directory, 'notes.txt');
  fs.writeFileSync(notesFile, `Acceptance fixture ${RUN}\nSecond line from a file\n`);
  const completeWith = (notes, options) => mock.run(['updatesets', 'complete', RUN, ...notes, '--expect-scope', 'global', '--expect-update-set', RUN, ...(options ? [] : ['--force'])], options);
  const writesBefore = mock.writes().length;
  const both = await completeWith(['--notes', 'inline', '--notes-file', notesFile]);
  assert.notEqual(both.exit, 0);
  assert.match(both.stdout + both.stderr, /Give --notes or --notes-file, not both\. Nothing was completed\./);
  const unreadable = await completeWith(['--notes-file', path.join(mock.directory, 'missing.txt')]);
  assert.notEqual(unreadable.exit, 0);
  assert.match(unreadable.stdout + unreadable.stderr, /--notes-file: cannot read .*missing\.txt \(ENOENT\)\. Nothing was completed\./);
  const unconfirmed = await completeWith(['--notes-file', notesFile], { profile: 'confirming' });
  assert.notEqual(unconfirmed.exit, 0);
  assert.match(unconfirmed.envelope.error, new RegExp(`New notes:\n- Acceptance fixture ${RUN}\n- Second line from a file`));
  for (const part of [`--notes-file ${quoteShellArg(notesFile)}`, '--expect-scope global', `--expect-update-set ${quoteShellArg(RUN)}`]) assert.ok(unconfirmed.envelope.hint.includes(part), unconfirmed.envelope.hint);
  assert.doesNotMatch(unconfirmed.envelope.hint, /Second line/);
  assert.equal(mock.writes().length, writesBefore, 'a refused complete writes nothing');
  const completed = await completeWith(['--notes', `Acceptance fixture ${RUN}`]);
  assert.equal(completed.exit, 0, completed.stdout + completed.stderr);
  assert.equal(completed.envelope.data.update_set, RUN);
  assert.equal(completed.envelope.data.sys_id, setId);
  assert.equal(completed.envelope.data.state, 'complete');
  const completeCall = mock.requests.find(req => req.method === 'PUT' && req.pathname === `/api/now/table/sys_update_set/${setId}`);
  assert.equal(completeCall.json().state, 'complete');
  assert.match(completeCall.json().description, new RegExp(`- Acceptance fixture ${RUN}`));
  assert.equal((await mock.run(['records', 'get', '--table', 'sys_update_set', '--sys-id', setId, '--display-values', 'raw'])).envelope.data.state, 'complete');

  const outFile = path.join(mock.directory, `${RUN}.xml`);
  const exported = await mock.run(['updatesets', 'export', RUN, '--out', outFile]);
  assert.equal(exported.exit, 0, exported.stdout + exported.stderr);
  assert.equal(exported.envelope.data.update_set, RUN);
  assert.equal(exported.envelope.data.sys_id, setId);
  assert.equal(exported.envelope.data.out, outFile);
  assert.equal(exportedName, RUN);
  assert.equal(fs.existsSync(outFile), true);
  const inspected = await mock.run(['updatesets', 'import', outFile, '--dry-run']);
  assert.equal(inspected.exit, 0, inspected.stdout + inspected.stderr);
  assert.equal(inspected.envelope.data.dry_run, true);
  assert.equal(inspected.envelope.data.name, RUN);
  assert.equal(inspected.envelope.data.count, 0);
  assert.deepEqual(inspected.envelope.data.members, []);
  assert.equal(mock.writes().filter(req => req.pathname.includes('sys_upload') || req.pathname.includes('import')).length, 0, 'dry-run inspection performs no instance write');

  const restoreScope = await mock.run(['scopes', 'set', context.scope_sys_id]);
  assert.equal(restoreScope.exit, 0, restoreScope.stdout + restoreScope.stderr);
  assert.equal(restoreScope.envelope.data.sys_id, context.scope_sys_id);
  const restoreSet = await mock.run(['updatesets', 'set', context.update_set.sys_id]);
  assert.equal(restoreSet.exit, 0, restoreSet.stdout + restoreSet.stderr);
  assert.equal(restoreSet.envelope.data.sys_id, context.update_set.sys_id);
  assert.equal(restoreSet.envelope.data.update_set, context.update_set.name);
  const restored = await mock.run(['updatesets', 'current']);
  assert.equal(restored.envelope.data.update_set.sys_id, context.update_set.sys_id);
  assert.equal(restored.envelope.data.update_set.name, context.update_set.name);
  assert.equal(restored.envelope.data.session.update_set_sys_id, context.session.update_set_sys_id);
  assert.equal(restored.envelope.data.user, 'fixture');

  const deleted = await mock.run(['records', 'delete', '--table', 'sys_update_set', '--sys-id', setId, '--force', '--expect-scope', context.scope_sys_id, '--expect-update-set', context.update_set.name]);
  assert.equal(deleted.exit, 0, deleted.stdout + deleted.stderr);
  assert.equal((await mock.run(['records', 'list', '--table', 'sys_update_set', '--query', `sys_id=${setId}`, '--limit', '1'])).envelope.data.count, 0);
});

test('catalog-approval-lifecycle scenario: order, bounded approval poll, denial zero-write, task denial, close polls and cleanup', async t => {
  const ITEM_ID = '1'.repeat(32);
  const RITM_ID = '2'.repeat(32);
  const REQUEST_ID = '3'.repeat(32);
  const TASK_ID = '4'.repeat(32);
  const APPROVAL_ID = '5'.repeat(32);
  const FLOW_CONTEXT_ID = '6'.repeat(32);
  const RITM_NUMBER = 'RITM0010001';
  const TASK_NUMBER = 'SCTASK0010001';
  let denyApprovalWrite = true;
  let denyTaskWrite = true;
  let approvalListCalls = 0;
  let orderBody = null;
  let mock;
  const approvalRow = () => mock.table('sysapproval_approver').find(row => row.sys_id === APPROVAL_ID);
  const route = req => {
    if (req.method === 'GET' && req.pathname === `/api/sn_sc/servicecatalog/items/${ITEM_ID}`) {
      return json({ result: { sys_id: ITEM_ID, name: RUN, short_description: `Owned by ${RUN}`, sys_class_name: 'sc_cat_item', active: 'true', can_order: true,
        variables: [{ name: 'approval_note', label: 'Approval note', type: 1, friendly_type: 'single_line_text', mandatory: true }] } });
    }
    if (req.method === 'POST' && req.pathname === `/api/sn_sc/servicecatalog/items/${ITEM_ID}/order_now`) {
      orderBody = req.json();
      return json({ result: { request_id: REQUEST_ID, request_number: 'REQ0010001', table: 'sc_request', sys_id: REQUEST_ID, number: 'REQ0010001' } });
    }
    if (req.method === 'GET' && req.pathname === '/api/now/table/sysapproval_approver' && req.query.includes('state=requested') && !req.query.includes('sys_id=')) {
      approvalListCalls += 1;
      if (approvalListCalls === 1) return json({ result: [] });
    }
    if (req.method === 'PUT' && req.pathname === `/api/now/table/sysapproval_approver/${APPROVAL_ID}` && denyApprovalWrite) {
      return failure(403, 'ACL Exception Update Failed due to security constraints');
    }
    if (req.method === 'PUT' && req.pathname === `/api/now/table/sc_task/${TASK_ID}` && denyTaskWrite) {
      return failure(403, 'Insufficient rights to update sc_task');
    }
    return undefined;
  };
  mock = await createYamlWorkflowMock(t, {
    route,
    tables: {
      sc_cat_item: [{ sys_id: ITEM_ID, name: RUN, short_description: `Owned by ${RUN}`, sys_class_name: 'sc_cat_item', active: 'true', flow_designer_flow: '' }],
      sc_req_item: [{ sys_id: RITM_ID, number: RITM_NUMBER, state: '1', approval: 'requested', request: REQUEST_ID, cat_item: ITEM_ID, short_description: `Owned by ${RUN}`, requested_for: IDS.user }],
      sc_request: [{ sys_id: REQUEST_ID, number: 'REQ0010001', state: '1', requested_for: IDS.user }],
      sc_task: [{ sys_id: TASK_ID, number: TASK_NUMBER, state: '1', assignment_group: '9'.repeat(32), request_item: RITM_ID, short_description: `Fulfill ${RUN} set` }],
      sysapproval_approver: [{ sys_id: APPROVAL_ID, state: 'requested', approver: IDS.user, sysapproval: RITM_ID, document_id: RITM_ID, source_table: 'sc_req_item', comments: '', order: '', due_date: '', sys_updated_on: '2026-12-16 00:00:00', sys_updated_by: 'fixture' }],
      sys_flow_context: [{ sys_id: FLOW_CONTEXT_ID, flow: '7'.repeat(32), state: 'running' }],
    },
  });
  // YAML: .github/scripts/acceptance/yaml-demo/catalog-approval-lifecycle/scenario.yaml
  const initial = await mock.run(['scopes', 'current']);
  assert.equal(initial.exit, 0, initial.stdout + initial.stderr);
  const original = initial.envelope.data;
  const ownedSet = await mock.run(['updatesets', 'create', '--name', `${RUN} set`, '--description', `Owned capture set for ${RUN}`, '--scope', original.scope]);
  assert.equal(ownedSet.exit, 0, ownedSet.stdout + ownedSet.stderr);
  const ownedSetId = ownedSet.envelope.data.sys_id;
  const selected = await mock.run(['scopes', 'current']);
  assert.equal(selected.envelope.data.update_set.name, `${RUN} set`);
  assert.equal(selected.envelope.data.update_set.sys_id, ownedSetId);
  assert.equal(selected.envelope.data.scope, original.scope);

  const order = await mock.run(['catalogitems', 'order', ITEM_ID, '--variables', JSON.stringify({ approval_note: `Requested by ${RUN}` }), '--force']);
  assert.equal(order.exit, 0, order.stdout + order.stderr);
  assert.equal(order.envelope.data.submitted, true);
  assert.equal(order.envelope.data.request_id, REQUEST_ID);
  assert.deepEqual(order.envelope.data.requested_items, [{ sys_id: RITM_ID, number: RITM_NUMBER }]);
  assert.deepEqual(orderBody, { sysparm_quantity: 1, variables: { approval_note: `Requested by ${RUN}` } });

  // Bounded poll from the scenario (attempts=30): first list is empty, second returns the generated approval.
  let polled;
  let pollAttempts = 0;
  for (let attempt = 1; attempt <= 3; attempt++) {
    pollAttempts = attempt;
    polled = await mock.run(['approvals', 'list', '--state', 'requested', '--mine']);
    if (polled.exit === 0 && polled.envelope.data.count === 1) break;
  }
  assert.equal(polled.exit, 0, polled.stdout + polled.stderr);
  assert.equal(pollAttempts, 2);
  assert.equal(approvalListCalls, 2);
  assert.equal(polled.envelope.data.records[0].approval_id, APPROVAL_ID);

  const generated = await mock.run(['records', 'list', '--table', 'sys_flow_context', '--query', `flow=${'7'.repeat(32)}`, '--columns', 'sys_id', '--limit', '10']);
  assert.equal(generated.envelope.data.count, 1);
  const shown = await mock.run(['approvals', 'show', APPROVAL_ID]);
  assert.equal(shown.exit, 0, shown.stdout + shown.stderr);
  assert.equal(shown.envelope.data.approval.state, 'requested');
  assert.equal(shown.envelope.data.target.sys_id, RITM_ID);

  // Expected denial: requester's approve attempt is rejected by the provider ACL; nothing is written.
  const deniedApprove = await mock.run(['approvals', 'approve', APPROVAL_ID, '--force', '--comments', `Denied ${RUN}`]);
  assert.equal(deniedApprove.exit, 1, deniedApprove.stdout + deniedApprove.stderr);
  assert.equal(deniedApprove.envelope.ok, false);
  assert.equal(deniedApprove.envelope.code, 'forbidden');
  assert.equal(approvalRow().state, 'requested');
  assert.equal(approvalRow().comments, '');
  assert.equal(mock.requestsTo('PUT', `/api/now/table/sysapproval_approver/${APPROVAL_ID}`).length, 1);
  const unchangedApproval = await mock.run(['approvals', 'show', APPROVAL_ID]);
  assert.equal(unchangedApproval.envelope.data.approval.state, 'requested');

  denyApprovalWrite = false;
  const approved = await mock.run(['approvals', 'approve', APPROVAL_ID, '--force', '--comments', `Approved by ${RUN}`]);
  assert.equal(approved.exit, 0, approved.stdout + approved.stderr);
  assert.equal(approved.envelope.data.state, 'approved');
  assert.equal(approvalRow().state, 'approved');
  assert.equal((await mock.run(['approvals', 'show', APPROVAL_ID])).envelope.data.approval.state, 'approved');

  const taskList = await mock.run(['records', 'list', '--table', 'sc_task', '--query', `request_item=${RITM_ID}`, '--columns', 'sys_id,number,state,assignment_group,request_item,short_description', '--display-values', 'raw', '--limit', '5']);
  assert.equal(taskList.envelope.data.count, 1);
  const taskShown = await mock.run(['tasks', 'show', TASK_NUMBER, '--display-values', 'raw']);
  assert.equal(taskShown.envelope.data.number, TASK_NUMBER);
  assert.equal(taskShown.envelope.data.state, '1');

  // Expected denial: approver cannot complete the task; state and close notes stay untouched.
  const deniedTask = await mock.run(['tasks', 'update', TASK_NUMBER, '-f', 'state=3', '-f', `close_notes=Denied ${RUN}`]);
  assert.equal(deniedTask.exit, 1, deniedTask.stdout + deniedTask.stderr);
  assert.equal(deniedTask.envelope.ok, false);
  assert.equal(deniedTask.envelope.code, 'forbidden');
  assert.equal(mock.table('sc_task')[0].state, '1');
  assert.equal(mock.table('sc_task')[0].close_notes, undefined);
  const openTask = await mock.run(['tasks', 'show', TASK_NUMBER, '--display-values', 'raw']);
  assert.equal(openTask.envelope.data.state, '1');
  assert.equal(openTask.envelope.data.close_notes || '', '');

  denyTaskWrite = false;
  const completed = await mock.run(['tasks', 'update', TASK_NUMBER, '-f', 'state=3', '-f', `close_notes=Completed by ${RUN}`]);
  assert.equal(completed.exit, 0, completed.stdout + completed.stderr);
  assert.equal(mock.table('sc_task')[0].state, '3');
  assert.equal(mock.table('sc_task')[0].close_notes, `Completed by ${RUN}`);
  // The live flow's terminal Update Record actions close the RITM and request header.
  Object.assign(mock.table('sc_req_item')[0], { state: '3', approval: 'approved', close_notes: `Completed by ${RUN}` });
  Object.assign(mock.table('sc_request')[0], { state: '3', close_notes: `Completed by ${RUN}` });
  const closedRitm = await mock.run(['records', 'get', '--table', 'sc_req_item', '--sys-id', RITM_ID, '--columns', 'number,state,request,approval,close_notes', '--display-values', 'raw']);
  assert.equal(closedRitm.envelope.data.state, '3');
  assert.equal(closedRitm.envelope.data.approval, 'approved');
  const closedRequest = await mock.run(['records', 'get', '--table', 'sc_request', '--sys-id', REQUEST_ID, '--columns', 'number,state,close_notes', '--display-values', 'raw']);
  assert.equal(closedRequest.envelope.data.state, '3');

  for (const args of [
    ['records', 'delete', '--table', 'sysapproval_approver', '--sys-id', APPROVAL_ID, '--force'],
    ['records', 'delete', '--table', 'sc_task', '--sys-id', TASK_ID, '--force'],
    ['requests', 'delete', RITM_NUMBER, '--force'],
    ['records', 'delete', '--table', 'sc_request', '--sys-id', REQUEST_ID, '--force'],
    ['records', 'delete', '--table', 'sys_flow_context', '--sys-id', FLOW_CONTEXT_ID, '--force'],
  ]) {
    const result = await mock.run(args);
    assert.equal(result.exit, 0, `${args.join(' ')}: ${result.stdout}${result.stderr}`);
  }
  assert.equal((await mock.run(['records', 'list', '--table', 'sysapproval_approver', '--query', `sys_id=${APPROVAL_ID}`, '--limit', '1'])).envelope.data.count, 0);
  assert.equal((await mock.run(['records', 'list', '--table', 'sc_task', '--query', `sys_id=${TASK_ID}`, '--limit', '1'])).envelope.data.count, 0);
  assert.equal((await mock.run(['records', 'list', '--table', 'sc_request', '--query', `sys_id=${REQUEST_ID}`, '--limit', '1'])).envelope.data.count, 0);

  const restoreSet = await mock.run(['updatesets', 'set', original.update_set.sys_id]);
  assert.equal(restoreSet.exit, 0, restoreSet.stdout + restoreSet.stderr);
  const restored = await mock.run(['scopes', 'current']);
  assert.equal(restored.envelope.data.update_set.sys_id, original.update_set.sys_id);
  assert.equal(restored.envelope.data.update_set.name, original.update_set.name);
  assert.equal(restored.envelope.data.user, 'fixture');
  const deleteSet = await mock.run(['records', 'delete', '--table', 'sys_update_set', '--sys-id', ownedSetId, '--force', '--expect-scope', original.scope, '--expect-update-set', original.update_set.name]);
  assert.equal(deleteSet.exit, 0, deleteSet.stdout + deleteSet.stderr);
  assert.equal((await mock.run(['records', 'list', '--table', 'sys_update_set', '--query', `sys_id=${ownedSetId}`, '--limit', '1'])).envelope.data.count, 0);
});

test('6-flow-author-revision scenario: write-guard refusal, authored flow/version readback, unlock no-op, exact delete and cleanup', async t => {
  const FLOW_ID = 'a'.repeat(32);
  const CREATE_UPDATE_ID = 'b'.repeat(32);
  const CREATE_AUTOSAVE_ID = 'c'.repeat(32);
  const UPDATE_AUTOSAVE_ID = 'd'.repeat(32);
  let statsCalls = [];
  let mock;
  const route = req => {
    if (req.method === 'GET' && req.pathname.startsWith('/api/now/stats/')) {
      const table = req.pathname.split('/').pop();
      const query = req.query;
      const match = query.match(/^(?:flow|model|sys_id)=([0-9a-f]{32})(?:\^|$)/);
      const key = query.startsWith('flow=') ? 'flow' : query.startsWith('model=') ? 'model' : 'sys_id';
      const count = match ? mock.table(table).filter(row => String(row[key]) === match[1]).length : 0;
      statsCalls.push({ table, key, count });
      return json({ result: { stats: { count } } });
    }
    if (req.method === 'POST' && req.pathname === '/api/now/graphql') {
      const query = req.json()?.query || '';
      if (query.includes('safeEdit')) {
        if (query.startsWith('mutation')) return json({ data: { global: { snFlowDesigner: { safeEdit: { deleteResult: { deleteSuccess: true, id: FLOW_ID } } } } } });
        return json({ data: { global: { snFlowDesigner: { safeEdit: { status: { canUserEdit: false, currentEditor: null } } } } } });
      }
    }
    if (req.method === 'DELETE' && req.pathname === `/api/now/table/sys_hub_flow/${FLOW_ID}`) {
      const remove = (table, key) => {
        const rows = mock.table(table);
        for (let index = rows.length - 1; index >= 0; index -= 1) if (String(rows[index][key]) === FLOW_ID) rows.splice(index, 1);
      };
      remove('sys_hub_flow', 'sys_id');
      remove('sys_hub_flow_version', 'flow');
      return json({ result: { sys_id: FLOW_ID } });
    }
    return undefined;
  };
  mock = await createYamlWorkflowMock(t, { route });
  // YAML: .github/scripts/acceptance/yaml-demo/6-flow-author-revision/scenario.yaml
  // The live scenario creates/updates a full Flow Designer graph (GraphQL patch + read-back);
  // this mocked case proves the write guard, version-row preservation and exact cleanup boundaries.
  const context = await mock.run(['scopes', 'current']);
  assert.equal(context.exit, 0, context.stderr);
  assert.equal((await mock.run(['flows', 'list', '--query', `name=${RUN}`, '--limit', '1', '--columns', 'sys_id,name'])).envelope.data.count, 0);

  const manifestFile = path.join(mock.directory, 'flow-create.json');
  fs.writeFileSync(manifestFile, JSON.stringify({ name: RUN, scope: 'global', trigger: { type: 'record_create_or_update', table: 'incident' } }));
  const refused = await mock.run(['flows', 'create', '--data-file', manifestFile, '--force']);
  assert.equal(refused.exit, 2, refused.stdout + refused.stderr);
  assert.equal(refused.envelope.ok, false);
  assert.equal(refused.envelope.code, 'usage_error');
  assert.match(refused.envelope.error, /require intended scope and update set|Supply --expect-scope/);
  assert.equal(mock.writes().length, 0, 'refused flow creation performs zero writes');
  assert.equal(mock.requestsTo('POST', '/api/now/processflow/flow').length, 0);
  assert.equal((await mock.run(['flows', 'list', '--query', `name=${RUN}`, '--limit', '1', '--columns', 'sys_id,name'])).envelope.data.count, 0);

  mock.add('sys_hub_flow', {
    sys_id: FLOW_ID, name: RUN, active: 'false', status: 'draft', sys_scope: 'global', scope: 'global', type: 'flow',
    sys_updated_on: '2026-12-16 00:00:00', master_snapshot: '', latest_snapshot: '', version_record: UPDATE_AUTOSAVE_ID, version: '1',
  });
  mock.add('sys_hub_flow_version', { sys_id: CREATE_UPDATE_ID, flow: FLOW_ID, type: 'update', sys_created_on: '2026-12-16 00:00:00' });
  mock.add('sys_hub_flow_version', { sys_id: CREATE_AUTOSAVE_ID, flow: FLOW_ID, type: 'Autosave', sys_created_on: '2026-12-16 00:00:01' });
  mock.add('sys_hub_flow_version', { sys_id: UPDATE_AUTOSAVE_ID, flow: FLOW_ID, type: 'Autosave', sys_created_on: '2026-12-16 00:00:02' });

  const listed = await mock.run(['flows', 'list', '--query', `sys_id=${FLOW_ID}`, '--limit', '1', '--columns', 'sys_id,name']);
  assert.equal(listed.exit, 0, listed.stdout + listed.stderr);
  assert.equal(listed.envelope.data.count, 1);
  assert.equal(listed.envelope.data.records[0].sys_id, FLOW_ID);
  assert.equal(listed.envelope.data.records[0].name, RUN);
  const updateVersions = await mock.run(['records', 'list', '--table', 'sys_hub_flow_version', '--query', `flow=${FLOW_ID}^type=update`, '--columns', 'sys_id,type,flow', '--limit', '10', '--display-values', 'raw']);
  assert.equal(updateVersions.envelope.data.count, 1);
  assert.equal(updateVersions.envelope.data.records[0].type, 'update');
  const versions = await mock.run(['records', 'list', '--table', 'sys_hub_flow_version', '--query', `flow=${FLOW_ID}`, '--columns', 'sys_id,type,flow', '--limit', '10', '--display-values', 'raw']);
  assert.equal(versions.envelope.data.count, 3);
  assert.equal(versions.envelope.data.records.filter(row => row.type === 'Autosave').length, 2);
  for (const id of [CREATE_UPDATE_ID, CREATE_AUTOSAVE_ID, UPDATE_AUTOSAVE_ID]) {
    const exact = await mock.run(['records', 'list', '--table', 'sys_hub_flow_version', '--query', `sys_id=${id}`, '--columns', 'sys_id,type,flow', '--limit', '1', '--display-values', 'raw']);
    assert.equal(exact.envelope.data.count, 1);
  }

  const unlocked = await mock.run(['flows', 'unlock', FLOW_ID, '--force']);
  assert.equal(unlocked.exit, 0, unlocked.stdout + unlocked.stderr);
  assert.equal(unlocked.envelope.data.released, false);
  assert.equal(unlocked.envelope.data.before.canUserEdit, false);
  assert.equal(unlocked.envelope.data.before.currentEditor, null);

  const deleted = await mock.run(['flows', 'delete', FLOW_ID, '--expect-scope', 'global', '--expect-update-set', 'Fixture Set', '--force']);
  assert.equal(deleted.exit, 0, deleted.stdout + deleted.stderr);
  assert.equal(deleted.envelope.data.flow.id, FLOW_ID);
  assert.equal(deleted.envelope.data.removed.sys_hub_flow_version, 3);
  assert.equal(Object.values(deleted.envelope.data.remaining).every(count => count === 0), true);
  const deleteCalls = mock.requests.filter(req => req.method === 'DELETE' && req.pathname === `/api/now/table/sys_hub_flow/${FLOW_ID}`);
  assert.equal(deleteCalls.length, 1);
  assert.equal(statsCalls.filter(call => call.table === 'sys_hub_flow_version').map(call => call.count).join(','), '3,0');
  assert.equal((await mock.run(['flows', 'list', '--query', `sys_id=${FLOW_ID}`, '--limit', '1', '--columns', 'sys_id,name'])).envelope.data.count, 0);
  assert.equal((await mock.run(['records', 'list', '--table', 'sys_hub_flow_version', '--query', `flow=${FLOW_ID}`, '--columns', 'sys_id', '--limit', '10', '--display-values', 'raw'])).envelope.data.count, 0);
  const final = await mock.run(['scopes', 'current']);
  assert.equal(final.envelope.data.scope, context.envelope.data.scope);
  assert.equal(final.envelope.data.update_set.sys_id, context.envelope.data.update_set.sys_id);
  assert.equal(final.envelope.data.user, 'fixture');
});

test('synthetic-app-acceptance scenario: shared scoped app, ATF steps/run, diagnostics fix and exact cleanup', async t => {
  const APP_ID = '1'.repeat(32), SET_ID = '2'.repeat(32), ROLE_ID = '3'.repeat(32);
  const TEST_ID = '4'.repeat(32), RESULT_ID = '5'.repeat(32), PROGRESS_ID = '6'.repeat(32);
  const INCLUDE_ID = '7'.repeat(32), RULE_ID = '8'.repeat(32);
  const SCRIPT_DIR = path.join(REPO, '.github/scripts/acceptance/yaml-demo/synthetic-app-acceptance/assets');
  let mock, guardFixed = false, createSeq = 0;
  const route = req => {
    const table = req.pathname.split('/').pop();
    if (req.method === 'POST' && req.pathname === '/api/now/table/sys_app') {
      const created = { ...(req.json() || {}), sys_id: APP_ID };
      mock.add('sys_app', created);
      mock.add('sys_scope', { sys_id: APP_ID, scope: created.scope, name: created.name });
      return json({ result: created }, { status: 201 });
    }
    if (req.method === 'POST' && req.pathname === '/api/now/table/sys_update_set') {
      const created = { ...(req.json() || {}), sys_id: SET_ID, state: 'in progress', application: APP_ID };
      mock.add('sys_update_set', created);
      return json({ result: created }, { status: 201 });
    }
    if (req.method === 'POST' && ['sys_db_object', 'sys_dictionary', 'sys_choice', 'sys_user_role'].includes(table)) {
      const body = req.json() || {};
      const created = { ...body, sys_id: table === 'sys_user_role' ? ROLE_ID : `9${String(++createSeq).padStart(31, '0')}` };
      if (table === 'sys_db_object') created.super_class = body.super_class ?? '';
      mock.add(table, created);
      return json({ result: created }, { status: 201 });
    }
    if (req.method === 'POST' && req.pathname === '/api/now/table/sys_user_has_role') {
      const created = { ...(req.json() || {}), sys_id: 'h'.repeat(32), inherited: 'false' };
      mock.add('sys_user_has_role', created);
      return json({ result: created }, { status: 201 });
    }
    if (req.method === 'GET' && req.pathname === '/api/now/table/sys_security_acl') {
      return json({ result: mock.table('sys_security_acl') }, { headers: { 'X-Total-Count': '4' } });
    }
    if (req.method === 'GET' && req.pathname === '/api/now/table/sys_security_acl_role') {
      return json({ result: mock.table('sys_security_acl_role') }, { headers: { 'X-Total-Count': '4' } });
    }
    if (req.method === 'GET' && req.pathname === '/api/now/table/syslog') {
      const rows = mock.table('syslog').filter(row => String(row.message).startsWith('JSN synthetic guard rejected state=blocked'));
      return json({ result: rows }, { headers: { 'X-Total-Count': String(rows.length) } });
    }
    if (req.method === 'POST' && req.pathname === '/api/now/table/sys_script_include') {
      const created = { ...(req.json() || {}), sys_scope: `x_${RUN_SLUG}`, sys_id: INCLUDE_ID };
      mock.add('sys_script_include', created);
      return json({ result: created }, { status: 201 });
    }
    if ((req.method === 'PATCH' || req.method === 'PUT') && req.pathname === `/api/now/table/sys_script_include/${INCLUDE_ID}`) {
      const row = mock.table('sys_script_include').find(item => item.sys_id === INCLUDE_ID);
      Object.assign(row, req.json() || {});
      guardFixed = true;
      return json({ result: row });
    }
    if (req.method === 'POST' && req.pathname === '/api/now/table/sys_script') {
      const created = { ...(req.json() || {}), sys_scope: `x_${RUN_SLUG}`, sys_id: RULE_ID };
      mock.add('sys_script', created);
      return json({ result: created }, { status: 201 });
    }
    if ((req.method === 'PATCH' || req.method === 'PUT') && req.pathname.startsWith('/api/now/table/') && req.pathname.includes('_record/')) {
      const body = req.json() || {};
      if (body.state === 'blocked' && !guardFixed) return failure(500, 'JSN synthetic guard rejected state=blocked');
      return undefined;
    }
    if (req.method === 'POST' && req.pathname === '/xmlhttp.do') {
      return { status: 200, body: `<?xml version="1.0"?><xml answer="${PROGRESS_ID}"/>`, headers: { 'content-type': 'application/xml' } };
    }
    if (req.method === 'GET' && req.pathname === `/api/now/table/sys_execution_tracker/${PROGRESS_ID}`) {
      for (const tableName of ['sys_app', 'sys_scope', 'sys_update_set', 'sys_db_object', 'sys_user_role']) {
        const rows = mock.table(tableName);
        for (let i = rows.length - 1; i >= 0; i--) {
          if (rows[i].sys_id === APP_ID || rows[i].sys_id === SET_ID || rows[i].sys_id === ROLE_ID) rows.splice(i, 1);
        }
      }
      const objects = mock.table('sys_db_object');
      for (let i = objects.length - 1; i >= 0; i--) if (String(objects[i].name).includes('_record')) objects.splice(i, 1);
      return json({ result: { sys_id: PROGRESS_ID, state: 'successful', message: 'Deleted' } });
    }
    if (req.method === 'POST' && req.pathname === '/api/sn_cicd/tests/run_test') {
      return json({ result: { links: { progress: { id: PROGRESS_ID }, results: { id: RESULT_ID } } } });
    }
    if (req.method === 'GET' && req.pathname === `/api/sn_cicd/progress/${PROGRESS_ID}`) {
      return json({ result: { status: '2', percent_complete: 100, links: { results: { id: RESULT_ID } } } });
    }
    if (req.method === 'GET' && req.pathname === `/api/sn_cicd/tests/test/results/${RESULT_ID}`) {
      return json({ result: { test_status: 'passed', test_name: 'JSN 1157 ATF synthetic' } });
    }
    return undefined;
  };
  const tables = {
    sys_glide_object: [{ sys_id: 'g1', name: 'string', super_class: '' }, { sys_id: 'g2', name: 'choice', super_class: '' }],
    sys_db_object: [
      { sys_id: 'd1', name: 'sys_db_object', super_class: '', is_extendable: 'true' },
      { sys_id: 'd2', name: 'sys_dictionary', super_class: '', is_extendable: 'true' },
      { sys_id: 'd3', name: 'sys_choice', super_class: '', is_extendable: 'true' },
      { sys_id: 'd4', name: 'sys_metadata', super_class: '', is_extendable: 'true' },
    ],
    sys_dictionary: [{ sys_id: 'x1', name: 'sys_db_object', element: 'name', super_class: '' }],
    sys_security_acl: ['create', 'read', 'write', 'delete'].map((op, i) => ({ sys_id: `a${i}`, name: 'x_jsn_test_record', type: 'record', operation: op, active: 'true' })),
    sys_security_acl_role: ['create', 'read', 'write', 'delete'].map((op, i) => ({ sys_id: `ar${i}`, sys_security_acl: `a${i}`, sys_user_role: ROLE_ID })),
    sys_properties: [{ sys_id: 'p1', name: 'sn_atf.runner.enabled', value: 'true' }],
    sys_atf_test: [{ sys_id: TEST_ID, name: `JSN 1157 ATF ${RUN}`, active: 'true' }],
    sys_atf_step: [1, 2, 3, 4].map(order => ({ sys_id: String(order).repeat(32), test: TEST_ID, order: String(order), active: 'true', step_config: 'cfg', description: `step ${order}` })),
    sys_variable_value: [{ sys_id: 'v1', document: 'sys_atf_step', document_key: '1'.repeat(32), variable: { element: 'user', internal_type: 'string' }, 'variable.element': 'user', 'variable.internal_type': 'string', value: 'jsn_atf', order: '1' }],
    sys_atf_test_result: [{ sys_id: RESULT_ID, test: TEST_ID, status: 'passed', start_time: '2026-12-17 00:00:00', end_time: '2026-12-17 00:00:01' }],
    sys_atf_test_result_step: [1, 2, 3, 4].map(order => ({ sys_id: `s${order}`, test_result: RESULT_ID, order: String(order), step: 'cfg', status: 'passed', summary: '', output: '', start_time: '2026-12-17 00:00:00', end_time: '2026-12-17 00:00:01' })),
    syslog: [{ sys_id: 'l1', message: 'JSN synthetic guard rejected state=blocked', level: '2', source: `JSNGuard_${RUN_SLUG}`, sys_created_on: '2026-12-17 00:00:00' }],
  };
  mock = await createYamlWorkflowMock(t, { route, tables });
  // YAML: .github/scripts/acceptance/yaml-demo/synthetic-app-acceptance/scenario.yaml
  const context = await mock.run(['scopes', 'current']);
  assert.equal(context.envelope.data.writes_ready, true);
  assert.equal((await mock.run(['scopes', 'list', '--query', `scope=x_${RUN_SLUG}`, '--limit', '2'])).envelope.data.count, 0);
  const app = await mock.run(['scopes', 'create', '--name', `JSN 1157 Fixture ${RUN}`, '--scope', `x_${RUN_SLUG}`, '--expect-scope', 'global', '--expect-update-set', 'Fixture Set']);
  assert.equal(app.exit, 0, app.stdout + app.stderr);
  assert.equal(app.envelope.data.sys_id, APP_ID);
  assert.equal((await mock.run(['records', 'get', '--table', 'sys_app', '--sys-id', APP_ID, '--display-values', 'raw'])).envelope.data.scope, `x_${RUN_SLUG}`);
  await mock.run(['scopes', 'set', APP_ID]);
  const set = await mock.run(['updatesets', 'create', '--name', `${RUN} set`, '--description', 'fixture', '--scope', APP_ID]);
  assert.equal(set.envelope.data.sys_id, SET_ID);
  const selected = await mock.run(['scopes', 'current']);
  assert.equal(selected.envelope.data.writes_ready, true);
  assert.equal(selected.envelope.data.update_set.sys_id, SET_ID);
  const table = await mock.run(['tables', 'create', '-f', `name=x_${RUN_SLUG}_record`, '-f', 'label=JSN Synthetic Record', '--column', 'state:choice:State', '--column', 'status:string:Status', '--role', `x_${RUN_SLUG}.user`, '--expect-scope', APP_ID, '--expect-update-set', `${RUN} set`]);
  assert.equal(table.exit, 0, table.stdout + table.stderr);
  assert.equal(table.envelope.data.verified, true);
  assert.equal(table.envelope.data.role.sys_id, ROLE_ID);
  const tableName = `x_${RUN_SLUG}_record`;

  // ATF prerequisite, disposable user/role grant, form record and step/run evidence.
  assert.equal((await mock.run(['records', 'list', '--table', 'sys_properties', '--query', 'name=sn_atf.runner.enabled', '--limit', '1', '--display-values', 'raw'])).envelope.data.records[0].value, 'true');
  const user = await mock.run(['users', 'create', '--username', `jsn_${RUN_SLUG}`, '--name', `JSN 1157 User ${RUN}`, '--email', `${RUN_SLUG}@example.invalid`, '--data', '{"active":"true"}']);
  assert.equal(user.exit, 0, user.stdout + user.stderr);
  const userId = user.envelope.data.sys_id;
  const granted = await mock.run(['userroles', 'add', '--role', `x_${RUN_SLUG}.user`, '--user', userId, '--yes']);
  assert.equal(granted.exit, 0, granted.stdout + granted.stderr);
  assert.equal(granted.envelope.data.verified, true);
  assert.equal(granted.envelope.data.granted[0].user_name, `jsn_${RUN_SLUG}`);
  const formRecord = await mock.run(['records', 'create', '--table', tableName, '--data', '{"state":"new","status":"pending"}']);
  assert.equal(formRecord.exit, 0, formRecord.stdout + formRecord.stderr);
  const steps = await mock.run(['atf', 'steps', TEST_ID, '--full']);
  assert.equal(steps.exit, 0, steps.stdout + steps.stderr);
  assert.equal(steps.envelope.data.steps.count, 4);
  assert.equal(steps.envelope.data.steps.records[0].inputs[0].name, 'user');
  const ran = await mock.run(['atf', 'run', TEST_ID, '--force', '--timeout', '120']);
  assert.equal(ran.exit, 0, ran.stdout + ran.stderr);
  assert.equal(ran.envelope.data.status, 'passed');
  const result = await mock.run(['atf', 'results', RESULT_ID, '--logs']);
  assert.equal(result.exit, 0, result.stdout + result.stderr);
  assert.equal(result.envelope.data.result_record.status, 'passed');
  assert.deepEqual(result.envelope.data.steps.records.map(step => step.status), ['passed', 'passed', 'passed', 'passed']);

  // Diagnostics: rejecting include/rule, failure with zero persisted change, read-only evidence, known fix retry.
  const guardClass = `JSNGuard_${RUN_SLUG}`;
  assert.equal((await mock.run(['includes', 'list', '--query', `name=${guardClass}`, '--limit', '1'])).envelope.data.count, 0);
  const rejectScript = `var ${guardClass} = Class.create();\n${guardClass}.prototype = { validate: function() { throw new Error('JSN synthetic guard rejected state=blocked'); }, type: '${guardClass}' };\n`;
  const include = await mock.run(['includes', 'create', '--data', JSON.stringify({ name: guardClass, api_name: `x_${RUN_SLUG}.${guardClass}`, active: 'true', sys_scope: APP_ID, script: rejectScript }), '--expect-scope', APP_ID, '--expect-update-set', `${RUN} set`]);
  assert.equal(include.exit, 0, include.stdout + include.stderr);
  assert.equal(include.envelope.data.sys_id, INCLUDE_ID);
  assert.equal(include.envelope.data.name, guardClass);
  const rule = await mock.run(['rules', 'create', '--data', JSON.stringify({ name: `JSN Guard Rule ${RUN}`, collection: tableName, when: 'before', active: 'true', action_update: 'true', sys_scope: APP_ID, script: `(function executeRule(current) { new ${guardClass}().validate(current); })(current);` }), '--expect-scope', APP_ID, '--expect-update-set', `${RUN} set`]);
  assert.equal(rule.exit, 0, rule.stdout + rule.stderr);
  assert.equal(rule.envelope.data.sys_id, RULE_ID);
  const diagRecord = await mock.run(['records', 'create', '--table', tableName, '--data', '{"state":"new","status":"pending"}']);
  const diagId = diagRecord.envelope.data.sys_id;
  const rejected = await mock.run(['records', 'update', '--table', tableName, '--sys-id', diagId, '--data', '{"state":"blocked","status":"should-not-persist"}']);
  assert.equal(rejected.exit, 1);
  assert.equal(rejected.envelope.ok, false);
  assert.match(rejected.envelope.error, /synthetic guard rejected/);
  const unchanged = await mock.run(['records', 'get', '--table', tableName, '--sys-id', diagId, '--display-values', 'raw']);
  assert.equal(unchanged.envelope.data.state, 'new');
  assert.equal(unchanged.envelope.data.status, 'pending');
  const inspected = await mock.run(['records', 'inspect', tableName, diagId]);
  assert.equal(inspected.exit, 0, inspected.stdout + inspected.stderr);
  assert.equal(inspected.envelope.data.businessRules[0].name, `JSN Guard Rule ${RUN}`);
  const searched = await mock.run(['rules', 'list', '--query', `collection=${tableName}^active=true`, '--columns', 'sys_id,name,collection,when', '--limit', '5', '--display-values', 'raw']);
  assert.equal(searched.envelope.data.count, 1);
  assert.equal(searched.envelope.data.records[0].sys_id, RULE_ID);
  const rejectionLog = await mock.run(['logs', 'list', '--since', '30m', '--query', 'messageSTARTSWITHJSN synthetic guard rejected state=blocked', '--columns', 'sys_created_on,level,source,message', '--limit', '1']);
  assert.equal(rejectionLog.exit, 0, rejectionLog.stdout + rejectionLog.stderr);
  assert.equal(rejectionLog.envelope.data.count, 1);
  assert.equal(rejectionLog.envelope.data.records[0].source, guardClass);
  assert.equal((await mock.run(['includes', 'show', INCLUDE_ID, '--display-values', 'raw'])).envelope.data.sys_id, INCLUDE_ID);
  const allowTemplate = fs.readFileSync(path.join(SCRIPT_DIR, 'guard-allow.js.template'), 'utf8');
  const allowPath = path.join(mock.directory, 'guard-allow.js');
  fs.writeFileSync(allowPath, allowTemplate.replaceAll('${run.slug}', RUN_SLUG));
  const fixed = await mock.run(['includes', 'update', INCLUDE_ID, '--script-file', allowPath, '--expect-scope', APP_ID, '--expect-update-set', `${RUN} set`]);
  assert.equal(fixed.exit, 0, fixed.stdout + fixed.stderr);
  const allowed = await mock.run(['records', 'update', '--table', tableName, '--sys-id', diagId, '--data', '{"state":"blocked","status":"fixed"}']);
  assert.equal(allowed.exit, 0, allowed.stdout + allowed.stderr);
  assert.equal(allowed.envelope.data.state, 'blocked');
  assert.equal((await mock.run(['records', 'get', '--table', tableName, '--sys-id', diagId, '--display-values', 'raw'])).envelope.data.status, 'fixed');

  // Cleanup: exact config/data deletes, native uninstall, context restore and absence reads.
  assert.equal((await mock.run(['rules', 'delete', RULE_ID, '--force', '--expect-scope', APP_ID, '--expect-update-set', `${RUN} set`])).exit, 0);
  assert.equal((await mock.run(['includes', 'delete', INCLUDE_ID, '--force', '--expect-scope', APP_ID, '--expect-update-set', `${RUN} set`])).exit, 0);
  assert.equal((await mock.run(['userroles', 'remove', '--role', ROLE_ID, '--user', userId, '--expect-count', '1', '--yes'])).envelope.data.verified, true);
  const deletedUser = await mock.run(['users', 'delete', userId, '--force']);
  assert.equal(deletedUser.exit, 0, deletedUser.stdout + deletedUser.stderr);
  assert.equal(deletedUser.envelope.data.identifier, userId);
  assert.equal(deletedUser.envelope.data.message, 'User deleted');
  const uninstalled = await mock.run(['app', 'uninstall', APP_ID, '--yes', '--wait', '300']);
  assert.equal(uninstalled.exit, 0, uninstalled.stdout + uninstalled.stderr);
  assert.equal(uninstalled.envelope.data.uninstalled, true);
  await mock.run(['scopes', 'set', 'global']);
  await mock.run(['updatesets', 'set', context.envelope.data.update_set.sys_id]);
  const restored = await mock.run(['scopes', 'current']);
  assert.equal(restored.envelope.data.scope, context.envelope.data.scope);
  assert.equal(restored.envelope.data.update_set.sys_id, context.envelope.data.update_set.sys_id);
  assert.equal((await mock.run(['records', 'list', '--table', 'sys_app', '--query', `sys_id=${APP_ID}`, '--limit', '1'])).envelope.data.count, 0);
});

test('synthetic acceptance offline: read-only and provider-denied refusals write nothing', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-synthetic-readonly-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configDir = path.join(dir, 'servicenow');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({
    default_profile: 'fixture',
    profiles: { fixture: { instance_url: 'http://127.0.0.1:9', auth_method: 'basic', username: 'fixture', skip_confirmations: true, read_only: true } },
  }));
  const refused = spawnSync(process.execPath, [
    path.join(REPO, 'cli/bin/jsn.js'), '--profile', 'fixture', 'scopes', 'create',
    '--name', 'Blocked', '--scope', 'x_blocked', '--expect-scope', 'global', '--expect-update-set', 'Fixture Set', '--json',
  ], {
    cwd: REPO, encoding: 'utf8', timeout: 20000,
    env: { ...process.env, HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: path.join(dir, 'cache'), JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_SESSION_CACHE: '1' },
  });
  assert.equal(refused.status, 1, refused.stderr || refused.stdout);
  assert.equal(JSON.parse(refused.stdout).code, 'read_only');
  // The unreachable instance URL proves the guard refused before any network/write request.

  let denied;
  const route = req => (req.method !== 'GET' && req.pathname === '/api/now/table/sys_app') ? failure(403, 'Insufficient rights to create sys_app') : undefined;
  denied = await createYamlWorkflowMock(t, { tables: { sys_app: [] }, route });
  const unauthorized = await denied.run(['scopes', 'create', '--name', 'Denied', '--scope', 'x_denied', '--expect-scope', 'global', '--expect-update-set', 'Fixture Set']);
  assert.notEqual(unauthorized.exit, 0, unauthorized.stdout);
  assert.equal(unauthorized.envelope.ok, false);
  assert.equal(unauthorized.envelope.code, 'forbidden');
  assert.equal(denied.table('sys_app').length, 0);
});

test('synthetic acceptance runner: validates scenario and refuses unauthorized write with no committed mutation', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-synthetic-runner-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runMjs = path.join(REPO, '.github/scripts/acceptance/yaml-demo/run.mjs');
  const scenario = path.join(REPO, '.github/scripts/acceptance/yaml-demo/synthetic-app-acceptance/scenario.yaml');
  const validation = spawnSync(process.execPath, [runMjs, scenario, '--validate'], { cwd: REPO, encoding: 'utf8', timeout: 20000 });
  assert.equal(validation.status, 0, validation.stderr || validation.stdout);
  const validated = JSON.parse(validation.stdout);
  assert.equal(validated.valid, true);
  assert.equal(validated.cases, 2);

  const refusalScenario = path.join(dir, 'refusal.yaml');
  const log = path.join(dir, 'fake.log');
  fs.writeFileSync(refusalScenario, [
    'run:', '  prefix: jsn-refusal', 'steps:', '  - name: unauthorized write refused',
    '    argv: [deny, records, create, --table, sys_app, --data, "{}"]',
    '    expect:', '      exit: 1', '      ok: false', '      code: forbidden', 'cleanup: []', '',
  ].join('\n'));
  const fake = path.join(REPO, '.github/scripts/acceptance/yaml-demo/test-fixtures/fake-jsn.mjs');
  const refusal = spawnSync(process.execPath, [runMjs, refusalScenario, '--profile', 'selected', '--expect-instance', 'https://dev.example.com', '--expect-user', 'admin'], {
    cwd: REPO, encoding: 'utf8', timeout: 20000,
    env: { ...process.env, JSN_YAML_DEMO_CLI: fake, JSN_YAML_DEMO_TEST_LOG: log },
  });
  assert.equal(refusal.status, 0, refusal.stderr || refusal.stdout);
  const report = JSON.parse(refusal.stdout);
  assert.equal(report.ok, true);
  const commands = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line).args);
  assert.equal(commands.filter(args => args.includes('deny')).length, 1);
  assert.ok(commands.every(args => (args.includes('auth') && args.includes('status')) || args.includes('deny')), 'only preflight reads and the refused mutation were invoked');
});

test('synthetic acceptance preflight: provider ATF step configs and inputs validate read-only before any write', async t => {
  const configs = [
    ['c-imp', 'Impersonate', [['user', 'true']]],
    ['c-open', 'Open an Existing Record', [['table', 'true'], ['record_id', 'true'], ['form_ui', 'false']]],
    ['c-set', 'Set Field Values', [['table', 'true'], ['field_values', 'true']]],
    ['c-val', 'Field Values Validation', [['table', 'true'], ['conditions', 'true']]],
  ];
  const tables = {
    sys_atf_step_config: configs.map(([sys_id, name]) => ({ sys_id, name, active: 'true' })),
    atf_input_variable: configs.flatMap(([model_id, , inputs]) => inputs.map(([element, mandatory]) => ({
      sys_id: `${model_id}-${element}`.slice(0, 32).padEnd(32, '0'), model_id, element, mandatory, default_value: '', active: 'true',
    }))),
  };
  const mock = await createYamlWorkflowMock(t, { tables });
  const asset = path.join(REPO, '.github/scripts/acceptance/yaml-demo/synthetic-app-acceptance/assets/atf-form-test.yaml');
  const definition = yaml.load(fs.readFileSync(asset, 'utf8')
    .replaceAll('${run.name}', RUN)
    .replaceAll('${atf_user_name}', 'fixture.user')
    .replaceAll('${table_name}', 'u_fixture')
    .replaceAll('${record_id}', 'a'.repeat(32)));
  const ok = await mock.run(['atf', 'create', '--data', JSON.stringify(definition), '--dry-run', '--expect-scope', 'global', '--expect-update-set', 'Fixture Set']);
  assert.equal(ok.exit, 0, ok.stdout + ok.stderr);
  assert.equal(ok.envelope.data.dry_run, true);
  assert.equal(ok.envelope.data.steps[1].inputs.record_id, 'a'.repeat(32));
  assert.equal(mock.writes().length, 0);

  const unknown = structuredClone(definition);
  unknown.name = `${RUN} unknown`;
  unknown.steps[0].step_config = 'Impersonate User';
  const refused = await mock.run(['atf', 'create', '--data', JSON.stringify(unknown), '--dry-run', '--expect-scope', 'global', '--expect-update-set', 'Fixture Set']);
  assert.notEqual(refused.exit, 0, refused.stdout);
  assert.equal(refused.envelope.ok, false);
  assert.match(refused.envelope.error, /No ATF step config/);
  assert.equal(mock.writes().length, 0);
});

test('offline mock helper fails explicitly on unsupported encoded-query predicates', async t => {
  const mock = await createYamlWorkflowMock(t, {
    tables: { sys_user_group: [{ sys_id: '1'.repeat(32), name: 'Seeded' }] },
  });
  for (const query of ['nameLIKEfoo', 'nameCONTAINSfoo']) {
    const url = `https://fixture.invalid/api/now/table/sys_user_group?${new URLSearchParams({ sysparm_query: query })}`;
    await assert.rejects(() => fetch(url), error => {
      assert.match(error.message, /Unsupported encoded-query predicate in offline YAML mock/);
      assert.ok(error.message.includes(`"${query}"`));
      assert.match(error.message, /explicit scenario route/);
      return true;
    });
  }
  assert.equal(mock.table('sys_user_group').length, 1, 'fixture rows are untouched');
});

// Scenarios intentionally covered by live YAML only, mapped to the reason they
// have no offline mock case. Keep in sync with the coverage map in
// site/docs/maintainers/testing.md.
const LIVE_ONLY_SCENARIOS = new Map();

test('coverage inventory: live YAML scenarios match the testing coverage map and mock cases', () => {
  const yamlRoot = path.join(REPO, '.github/scripts/acceptance/yaml-demo');
  const liveScenarios = fs.readdirSync(yamlRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && fs.existsSync(path.join(yamlRoot, entry.name, 'scenario.yaml')))
    .map(entry => entry.name)
    .sort();
  const liveSet = new Set(liveScenarios);

  const testingDoc = fs.readFileSync(path.join(REPO, 'site/docs/maintainers/testing.md'), 'utf8').replace(/\r\n/g, '\n');
  const section = testingDoc.split('### Scenario-to-test coverage map\n')[1]?.split('\n## ')[0] ?? '';
  const rows = [...section.matchAll(/^\|\s*`([^`]+)`\s*\|\s*`([^`]+)`/gm)]
    .map(([, scenario, testTitle]) => ({ scenario, testTitle }));
  const mapped = new Map(rows.map(row => [row.scenario, row.testTitle]));

  const testSource = fs.readFileSync(path.join(REPO, 'cli/test/yaml-workflow-mocks.test.js'), 'utf8').replace(/\r\n/g, '\n');
  const mockCases = [...testSource.matchAll(/^test\('([^']+)', async t =>/gm)]
    .map(match => match[1])
    .filter(title => title.includes(' scenario: '));
  const mockCaseSet = new Set(mockCases);
  const mapTitles = new Set(rows.map(row => row.testTitle));

  assert.equal(mapped.size, rows.length, 'coverage map has duplicate scenario rows');
  assert.deepEqual(
    liveScenarios.filter(id => !mapped.has(id) && !LIVE_ONLY_SCENARIOS.has(id)), [],
    'live scenarios missing from coverage map (add a mock case or documented live-only exception)'
  );
  assert.deepEqual(
    [...mapped.keys()].filter(id => !liveSet.has(id)), [],
    'coverage map has stale scenario directories that do not exist'
  );
  assert.deepEqual(
    rows.filter(row => !mockCaseSet.has(row.testTitle)).map(row => `${row.scenario} -> ${row.testTitle}`), [],
    'coverage map names a mock case that is not declared in yaml-workflow-mocks.test.js'
  );
  assert.deepEqual(
    [...mockCaseSet].filter(title => !mapTitles.has(title)), [],
    'mock cases are missing from the testing coverage map'
  );
  assert.deepEqual(
    [...LIVE_ONLY_SCENARIOS].filter(([id, reason]) => !liveSet.has(id) || mapped.has(id) || !String(reason).trim()).map(([id]) => id), [],
    'live-only exceptions must name an existing unmapped scenario and include a reason'
  );
});
