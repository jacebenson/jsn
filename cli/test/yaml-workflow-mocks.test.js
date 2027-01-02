import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cmdbReconciliationScenarios } from './helpers/cmdb-reconciliation-scenario.js';
import { createYamlWorkflowMock, failure, json, text, IDS } from './helpers/yaml-workflow-mock.js';
import { quoteShellArg } from '../src/helpers.js';
import { isMutationCommand } from '../src/mutations.js';
import { yargs } from '../src/cli-adapter.js';
import { cmdbCmd } from '../src/commands/cmdb.js';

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

  // create --on saves a change condition byte for byte. ServiceNow rejects one with --event, and a row filter has no earlier version to compare.
  for (const [element, internal_type, reference] of [['assigned_to', 'reference', 'sys_user'], ['assignment_group', 'reference', 'sys_user_group'], ['state', 'string', ''], ['priority', 'integer', '']]) {
    mock.add('sys_dictionary', { sys_id: createHash('md5').update(element).digest('hex'), name: 'problem', element, internal_type, reference });
  }
  const create = (condition, trigger = ['--on', 'update']) => mock.run(['notifications', 'create', `${RUN} change`, '--table', 'problem', ...trigger, '--condition', condition,
    '--fields', 'assigned_to', '--subject', 'Changed', '--body', 'Changed', '--expect-scope', 'global', '--expect-update-set', 'Fixture Set']);
  for (const condition of ['assigned_toISEMPTY^assignment_groupVALCHANGES^assignment_groupISNOTEMPTY^EQ', 'stateCHANGESFROMMINING_DATA^stateCHANGESTOON_HOLD^ORstateCHANGESTOERROR^EQ']) {
    const saved = await create(condition);
    assert.equal(saved.exit, 0, saved.stdout + saved.stderr);
    assert.equal(mock.writes().at(-1).json().condition, condition);
  }
  const writes = mock.writes().length;
  for (const [condition, reason] of [
    ['no_such_fieldVALCHANGES', /"no_such_field" is not visible on problem/],
    ['stateCHANGESTO6^no_such_fieldCHANGESFROM1', /"no_such_field" is not visible on problem/],
    ['stateVALCHANGESTO6', /VALCHANGES takes no value/],
    ['stateCHANGES', /such as VALCHANGES, CHANGESFROM, CHANGESTO/],
    ['state CHANGESTO 6 AND priority = 1', /"state " is not a valid field path/],
    ['priority=1&assignment_groupVALCHANGES', /joins conditions with &/],
  ]) {
    const refused = await create(condition);
    assert.equal(refused.exit, 2, condition + refused.stdout);
    assert.match(`${refused.envelope.error} ${refused.envelope.hint}`, reason);
  }
  const event = await create('stateCHANGESTO6', ['--event', 'problem.assigned']);
  assert.equal(event.exit, 2, event.stdout);
  assert.match(event.envelope.error, /containing CHANGES .*--event.*--on insert,update/);
  assert.deepEqual(mock.requestsTo('GET', 'sysevent_register'), []);
  const filtered = await mock.run(['records', 'delete-many', '--table', 'problem', '--query', 'priority=1^assignment_groupVALCHANGES', '--yes', '--expect-count', '1', '--limit', '1']);
  assert.equal(filtered.exit, 2, filtered.stdout);
  assert.match(filtered.envelope.error, /no recognised operator/);
  const read = await mock.run(['records', 'list', '--table', 'problem', '--query', 'priority=1&assignment_groupVALCHANGES', '--limit', '1']);
  assert.equal(read.exit, 0, read.stdout);
  assert.equal(mock.writes().length, writes);
  mock.add('sysevent_register', { sys_id: createHash('md5').update('problem.assigned').digest('hex'), event_name: 'problem.assigned', table: 'problem' });
  const ordinary = await create('priority=1', ['--event', 'problem.assigned']);
  assert.equal(ordinary.exit, 0, ordinary.stdout + ordinary.stderr);
  assert.equal(mock.writes().at(-1).json().condition, 'priority=1');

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

  // A made-up change operator is saved as sent and named in a warning. A real operator, and a term jsn cannot read, get none.
  const conditionWarnings = async (verb, filter_condition, fields = {}) => {
    const saved = await mock.run(['rules', ...verb, '--data', JSON.stringify({ ...fields, filter_condition }), '--expect-scope', 'global', '--expect-update-set', 'Fixture Set']);
    assert.equal(saved.exit, 0, saved.stdout + saved.stderr);
    assert.equal(mock.writes().at(-1).json().filter_condition, filter_condition);
    return saved.envelope.meta?.warnings;
  };
  const noOperator = (term, field) => `The condition term "${term}" uses an operator ServiceNow does not have. Use ${field}VALCHANGES for any change, or ${field}CHANGESTO<value> or ${field}CHANGESFROM<value> for one value.`;
  assert.deepEqual(await conditionWarnings(['create'], 'state=6^stateCHANGES^EQ', { name: `Condition ${RUN}`, collection: 'incident', when: 'after' }), [noOperator('stateCHANGES', 'state')]);
  assert.deepEqual(await conditionWarnings(['update', ruleId], 'active=true^caller_id.vipHASCHANGED^ORpriority CHANGES FROM 1^NQu_date_2CHANGES^EQ'),
    [noOperator('caller_id.vipHASCHANGED', 'caller_id.vip'), noOperator('priority CHANGES FROM 1', 'priority'), noOperator('u_date_2CHANGES', 'u_date_2')]);
  for (const condition of [
    'stateVALCHANGES^ORpriorityCHANGESTO1^NQstateCHANGESFROM6^assigned_toISEMPTY^EQ',
    'numberMATCH_PATCHANGE*^end_dateMORETHANstart_date@hour@before@0^caller_idDYNAMIC90d1921e5f510100a9ad2572f2b477fe^opened_by=javascript:gs.getUserID()^EQ',
    '\nstateVALCHANGES^short_descriptionLIKECHANGES^correlation_id=^EQ',
    '',
  ]) assert.equal(await conditionWarnings(['update', ruleId], condition), undefined, condition);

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
  const resolved = await mock.run(['incidents', 'update', incidentNumber, '--field', 'state=6', '--field', `close_notes=Resolved by ${RUN}`, '--field', 'close_code=Resolved by caller', '--full']);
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
  let mock, reply, answer, attached, deniedTable, omittedRuleColumn, omittedSourceColumn;
  const route = req => {
    if (answer && req.pathname === '/api/now/table/ecc_queue') {
      if (req.method === 'POST') mock.add('ecc_queue', { ...req.json(), sys_id: 'b1'.repeat(16), state: 'ready' });
      const rows = req.method === 'POST' ? mock.table('ecc_queue').at(-1) : req.query.includes('^NQresponse_to=') ? [...mock.table('ecc_queue'), answer] : mock.table('ecc_queue');
      return json({ result: rows });
    }
    if (attached && req.pathname === '/api/now/attachment') return json({ result: [{ sys_id: 'd1'.repeat(16), table_sys_id: answer.sys_id, file_name: 'ecc_queue.xml', size_bytes: String(attached.length) }] });
    if (attached && req.pathname === `/api/now/attachment/${'d1'.repeat(16)}/file`) return new Response(attached);
    if (deniedTable && req.pathname === `/api/now/table/${deniedTable}`) return failure(403, 'Denied by ACL');
    if (omittedRuleColumn && req.method === 'GET' && req.pathname === '/api/now/table/cmdb_reconciliation_definition') {
      const match = req.query.match(/applies_toIN([^^]+)/);
      const classes = match ? match[1].split(',') : [];
      const rows = mock.table('cmdb_reconciliation_definition')
        .filter(row => row.active === 'true' && (!classes.length || classes.includes(row.applies_to)))
        .map(row => Object.fromEntries(Object.entries(row).filter(([name]) => name !== omittedRuleColumn)));
      return json({ result: rows }, { headers: { 'X-Total-Count': String(rows.length) } });
    }
    if (omittedSourceColumn && req.method === 'GET' && req.pathname === '/api/now/table/cmdb_datasource_last_update') {
      const recordMatch = req.query.match(/recordIN([^^]+)/), attributeMatch = req.query.match(/attributeIN([^^]+)/);
      const records = recordMatch ? recordMatch[1].split(',') : [], attributes = attributeMatch ? attributeMatch[1].split(',') : [];
      const rows = mock.table('cmdb_datasource_last_update')
        .filter(row => (!records.length || records.includes(String(row.record))) && (!attributes.length || attributes.includes(String(row.attribute))))
        .map(row => Object.fromEntries(Object.entries(row).filter(([name]) => name !== omittedSourceColumn)));
      return json({ result: rows }, { headers: { 'X-Total-Count': String(rows.length) } });
    }
    if (reply && req.method === 'POST' && req.pathname.startsWith('/api/now/identifyreconcile')) return json({ result: Array.isArray(reply) ? { items: reply, relations: [] } : reply });
    if (req.method === 'POST' && req.pathname === '/api/now/identifyreconcile/query') {
      const payload = req.json();
      return json({ result: { items: payload.items.map(item => ({ className: item.className, operation: 'insert', sysId: '9'.repeat(32) })), relations: [] } });
    }
    if (req.method === 'POST' && req.pathname === '/api/now/identifyreconcile') return failure(500, 'write endpoint must not be called');
    return undefined;
  };
  // A refusal ends the process, so refused runs go to a child whose read-only profile points at a server that counts what arrives.
  let arrived = 0;
  const server = http.createServer((request, response) => { arrived++; response.writeHead(500).end(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const profile = { instance_url: 'https://fixture.invalid', auth_method: 'basic', username: 'fixture', skip_confirmations: true, read_only: false };
  mock = await createYamlWorkflowMock(t, { route, profiles: { fixture: profile, locked: { ...profile, instance_url: `http://127.0.0.1:${server.address().port}`, read_only: true } } });
  // YAML: .github/scripts/acceptance/yaml-demo/10-mid-ecc-discovery-ire/scenario.yaml
  const context = await mock.run(['scopes', 'current']);
  assert.equal(context.exit, 0, context.stderr);
  const gate = await mock.run(['midservers', 'list', '--query', 'status=Up^validated=true', '--columns', 'sys_id,name,status,validated', '--limit', '1']);
  assert.equal(gate.exit, 0, gate.stdout + gate.stderr);
  assert.equal(gate.envelope.data.count, 0, 'no Up+validated MID Server is the expected BLOCKED prerequisite');

  await cmdbReconciliationScenarios();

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
  // The preview is a read, so a read-only profile runs it; either flag that would write is refused before any request.
  const posted = mock.writes().length;
  const lockedPreview = await mock.run(['cmdb', 'reconcile', payloadPath], { profile: 'locked' });
  assert.equal(lockedPreview.exit, 0, lockedPreview.stdout + lockedPreview.stderr);
  assert.deepEqual([lockedPreview.envelope.data.dry_run, lockedPreview.envelope.data.written], [true, false]);
  assert.deepEqual(mock.writes().slice(posted).map(req => req.pathname), ['/api/now/identifyreconcile/query']);
  assert.deepEqual([{}, { yes: false }, { source: 'ServiceNow' }, { yes: true }, { force: true }, { yes: false, force: true }].map(flags => isMutationCommand({ _: ['cmdb', 'reconcile'], ...flags })), [false, false, false, true, true, true]);
  for (const flags of [['--yes'], ['--no-yes', '--force']]) {
    const refused = await new Promise(resolve => execFile(process.execPath, [path.join(REPO, 'cli/bin/jsn.js'), '--profile', 'locked', 'cmdb', 'reconcile', payloadPath, ...flags, '--json'], { timeout: 20000 }, (error, stdout) => resolve({ exit: error?.code, stdout })));
    assert.deepEqual([refused.exit, JSON.parse(refused.stdout).code], [1, 'read_only'], flags.join(' '));
  }
  assert.equal(arrived, 0, 'a refused reconcile sends nothing');

  // A probe answer: piped with no format option the reply gives its size and the command that saves it; a named format, --full, --get and --out keep all of it.
  {
    const MID = 'a1'.repeat(16), OUTPUT = 'b1'.repeat(16), INPUT = 'c1'.repeat(16);
    mock.add('ecc_agent', { sys_id: MID, name: 'worker1', status: 'Up', validated: 'true' });
    const probe = ['midservers', 'execute', 'worker1', '--topic', 'HorizontalDiscoveryProbe', '--source', '192.0.2.10', '--skip-sensor', '--interval', '250'];
    const collect = ['midservers', 'result', OUTPUT], piped = { json: false };
    const answerWith = (body, error_string = '') => { answer = { sys_id: INPUT, queue: 'input', response_to: OUTPUT, state: 'processed', error_string, payload: `<results><result>${body}</result></results>` }; };
    const long = 'x'.repeat(10000), expected = { mid_server: 'worker1', topic: 'HorizontalDiscoveryProbe', source: '192.0.2.10', output_sys_id: OUTPUT, input_sys_id: INPUT, state: 'processed', error: '', stdout: '', stderr: '' };
    const url = `https://fixture.invalid/ecc_queue.do?sys_id=${INPUT}`;
    answerWith(`<output>${long}</output>`);
    const executed = await mock.run(probe, piped), queued = mock.table('ecc_queue').length;
    const collected = await mock.run(collect, piped);
    for (const reply of [executed, collected]) {
      assert.equal(reply.exit, 0, reply.stdout + reply.stderr);
      assert.ok(Buffer.byteLength(reply.stdout) < 1024, `${Buffer.byteLength(reply.stdout)} bytes`);
      assert.deepEqual(reply.envelope, { ok: true, data: { ...expected, payload_bytes: Buffer.byteLength(answer.payload), url }, notice: `Whole answer: jsn midservers result ${OUTPUT} --out <file> --profile fixture` });
    }
    assert.deepEqual((await mock.run(collect)).envelope, { ok: true, data: { ...expected, payload: answer.payload, url } });
    assert.equal((await mock.run([...collect, '--full'], piped)).data.payload, answer.payload);
    assert.equal((await mock.run([...collect, '--get', 'data.payload'], piped)).envelope, answer.payload);
    const saved = path.join(mock.directory, 'answer.json');
    assert.equal((await mock.run([...collect, '--out', saved], piped)).exit, 0);
    assert.equal(JSON.parse(fs.readFileSync(saved, 'utf8')).data.payload, answer.payload, 'the command the notice names saves the whole answer');
    // Output that fits is still there to read; output that does not is left out by name, never cut in place.
    answerWith('<stdout>host-a</stdout><stderr>none</stderr>');
    const small = (await mock.run(collect, piped)).data;
    assert.deepEqual([small.stdout, small.stderr, small.payload_bytes], ['host-a', 'none', Buffer.byteLength(answer.payload)]);
    answerWith(`<stdout>é${long}</stdout><stderr>${long}</stderr>`, long);
    const large = await mock.run(collect, piped);
    assert.ok(Buffer.byteLength(large.stdout) < 1024, `${Buffer.byteLength(large.stdout)} bytes`);
    assert.deepEqual([large.data.stdout, large.data.stdout_bytes, large.data.stderr, large.data.stderr_bytes], [undefined, 10002, undefined, 10000]);
    assert.match(large.data.error, /^x{100,}…$/);
    assert.equal(mock.table('ecc_queue').length, queued, 'collecting an answer queues nothing');
    // Sensors delete an attached answer once they have processed it, so a short reply could name an answer that is already gone.
    answerWith(`<output>${long}</output>`);
    attached = answer.payload;
    answer.payload = '<see_attachment/>';
    assert.equal((await mock.run(probe.filter(arg => arg !== '--skip-sensor'), piped)).data.payload, attached);
    assert.deepEqual([(await mock.run(probe, piped)).data].map(data => [data.payload, data.payload_bytes]), [[undefined, attached.length]]);
    attached = undefined;
    answerWith(`<stdout>é${long}</stdout>`);
    // Command is a shell command's own output, which the caller asked for.
    mock.table('ecc_queue').length = 0;
    const command = await mock.run(['midservers', 'execute', 'worker1', '--command', 'hostname', '--interval', '250'], piped);
    assert.deepEqual([command.data.payload, command.data.stdout, command.data.payload_bytes, command.envelope.notice], [answer.payload, `é${long}`, undefined, undefined]);
    answer = undefined;
  }

  // Field preview: one server whose rules, recorded sources and held back fields differ per field, beside a record the reply says nothing more about.
  const WEB = '1'.repeat(32), DB = '2'.repeat(32), OLD_OWNER = '3'.repeat(32), NEW_OWNER = '4'.repeat(32);
  mock.add('cmdb_ci_server', { sys_id: WEB, sys_class_name: { value: 'cmdb_ci_linux_server', display_value: 'Linux Server' }, name: 'web1', os: 'Linux', ram: '8192', ip_address: '10.0.0.1', asset_tag: '', owned_by: { value: OLD_OWNER, display_value: 'Pat Lee' } });
  mock.add('cmdb_ci_server', { sys_id: DB, sys_class_name: 'cmdb_ci_server', name: 'db1', os: 'Linux', ram: '4096', asset_tag: 'A2', comments: 'old' });
  const ancestry = (...names) => Object.fromEntries(names.flatMap((name, level) => [[`${'super_class.'.repeat(level)}name`, name], [`${'super_class.'.repeat(level)}super_class`, names[level + 1] ? 'f'.repeat(32) : '']]));
  mock.add('sys_db_object', ancestry('cmdb_ci_linux_server', 'cmdb_ci_server', 'cmdb_ci'));
  mock.add('sys_db_object', ancestry('cmdb_ci_server', 'cmdb_ci'));
  const rule = (digit, applies_to, discovery_source, priority, attributes, extra) => mock.add('cmdb_reconciliation_definition', { sys_id: digit.repeat(32), applies_to, discovery_source, priority, attributes, condition: '', active: 'true', ...extra });
  rule('5', 'cmdb_ci_linux_server', 'ServiceNow', '10', '');
  rule('c', 'cmdb_ci_linux_server', 'ImportSet', '20', '');
  rule('6', 'cmdb_ci', 'Manual Entry', '20', 'os,owned_by');
  rule('7', 'cmdb_ci', 'ImportSet', '5', 'os', { condition: 'nameSTARTSWITHweb^EQ' });
  rule('8', 'cmdb_ci_linux_server', 'Inactive', '1', 'os', { active: 'false' });
  rule('a', 'cmdb_ci_server', 'Filtered', '1', 'os,asset_tag', { condition: 'nameSTARTSWITHdb^EQ' });
  rule('b', 'cmdb_ci_server', 'Discovery', '1', 'ram');
  rule('3', 'cmdb_ci', 'ImportSet', '2', 'ram');
  rule('d', 'cmdb_ci', 'Discovery', '1', 'asset_tag');
  rule('e', 'cmdb_ci', 'ImportSet', '2', 'asset_tag');
  rule('0', 'cmdb_ci', 'ImportSet', '30', 'owned_by');
  rule('1', 'cmdb_ci', 'Discovery', '1', 'comments', { condition: 'nameSTARTSWITHdb^EQ' });
  rule('2', 'cmdb_ci', 'ImportSet', '2', 'comments');
  rule('9', 'cmdb_ci_win_server', 'Elsewhere', '1', 'os');
  // The class column holds the base table, as on an instance.
  mock.add('cmdb_datasource_last_update', { record: WEB, class: 'cmdb_ci', attribute: 'os', discovery_source: 'ImportSet', updated_on: '2026-12-01 02:03:04' });
  mock.add('cmdb_datasource_last_update', { record: WEB, class: 'cmdb_ci', attribute: 'name', discovery_source: 'ServiceNow', updated_on: '2026-12-01 02:03:04' });
  const fieldPayload = { items: [
    { className: 'cmdb_ci_server', values: { name: 'web1', os: 'Windows', ram: 16384, ip_address: '10.0.0.1', asset_tag: 'A1', owned_by: NEW_OWNER, u_gone: 'x' } },
    { className: 'cmdb_ci_server', values: { name: 'db1', os: 'AIX', ram: null, asset_tag: 'A3', comments: 'new' } },
    { className: 'cmdb_ci_server', values: { name: 'new1', os: 'Linux' } },
    { className: 'cmdb_ci_server', values: { os: 'Linux' } },
  ] };
  const fieldPath = path.join(mock.directory, 'reconcile-fields.json');
  fs.writeFileSync(fieldPath, JSON.stringify(fieldPayload));
  reply = [
    { className: 'cmdb_ci_server', operation: 'UPDATE', sysId: WEB, inputIndices: [0], maskedAttributes: ['os', 'owned_by'] },
    { className: 'cmdb_ci_server', operation: 'UPDATE', sysId: DB, inputIndices: [1] },
    { className: 'cmdb_ci_server', operation: 'INSERT', sysId: 'Unknown', inputIndices: [2] },
    { className: 'cmdb_ci_server', operation: 'UPDATE', sysId: WEB, inputIndices: [3], errorCount: 1, errors: [{ error: 'MISSING_MATCHING_ATTRIBUTES', message: 'no name' }] },
  ];
  const before = mock.requests.length;
  const fields = await mock.run(['cmdb', 'reconcile', fieldPath, '--source', 'ServiceNow']);
  assert.equal(fields.exit, 1, 'an item error still fails the preview');
  const [web, db, added, broken] = fields.envelope.data.items;
  const field = (item, name) => item.fields.find(entry => entry.field === name);
  assert.deepEqual(web.held_back, ['os', 'owned_by']);
  assert.deepEqual(web.fields.map(entry => entry.field), ['os', 'ram', 'ip_address', 'asset_tag', 'owned_by', 'u_gone']);
  // Rules naming the field beat the nearer class's rule for every field; inactive and unrelated rules never match.
  assert.deepEqual(field(web, 'os'), { field: 'os', current: 'Linux', current_display: 'Linux', sent: 'Windows', differs: true, held_back: true,
    source: { state: 'recorded', name: 'ImportSet', updated_on: '2026-12-01 02:03:04' }, unprotected: false,
    rules: [{ sys_id: 'a'.repeat(32), class: 'cmdb_ci_server', source: 'Filtered', priority: '1', condition: 'nameSTARTSWITHdb^EQ' }, { sys_id: '7'.repeat(32), class: 'cmdb_ci', source: 'ImportSet', priority: '5', condition: 'nameSTARTSWITHweb^EQ' }, { sys_id: '6'.repeat(32), class: 'cmdb_ci', source: 'Manual Entry', priority: '20', condition: null }] });
  assert.deepEqual([field(web, 'owned_by').current_display, field(web, 'owned_by').differs, field(web, 'owned_by').source, field(web, 'owned_by').unprotected], ['Pat Lee', true, { state: 'none_found' }, false], 'a field the engine held back is protected');
  assert.deepEqual([field(web, 'ip_address').differs, field(web, 'ip_address').unprotected, field(web, 'ip_address').rules[0].source], [false, true, 'ServiceNow'], 'a value that already matches can still be overwritten by the second source');
  assert.deepEqual([field(web, 'ram').rules.map(entry => entry.source), field(web, 'ram').source, field(web, 'ram').unprotected, field(db, 'ram').unprotected], [['Discovery'], { state: 'none_found' }, false, false], 'one source with a rule shuts out the rest, even those with a broader rule');
  assert.equal(field(web, 'asset_tag').unprotected, false, 'an empty value has nothing to protect');
  assert.deepEqual([field(web, 'u_gone').current, field(web, 'u_gone').differs], [null, null], 'a field missing from the reply is unreadable, not changed');
  assert.deepEqual([db.held_back, db.fields.map(entry => entry.field), field(db, 'os').held_back], [null, ['os', 'ram', 'asset_tag', 'comments'], null]);
  // A filter is not evaluated: it never hides the rule behind it, and it leaves open which sources rank.
  assert.deepEqual([field(db, 'os').rules.map(entry => entry.source), field(db, 'os').unprotected], [['Filtered', 'ImportSet', 'Manual Entry'], null]);
  assert.deepEqual([field(db, 'asset_tag').rules.map(entry => entry.source), field(db, 'asset_tag').unprotected], [['Filtered', 'Discovery', 'ImportSet'], null]);
  assert.equal(field(db, 'comments').unprotected, null);
  assert.deepEqual([added.fields, added.fields_not_compared, broken.fields, broken.fields_not_compared], [null, 'new record', null, 'the engine reported an error']);
  assert.match(fields.envelope.data.warnings.join('\n'), /More than one source has a reconciliation rule[^\n]*no recorded source was found[^\n]*lower-priority source can overwrite them: cmdb_ci_server "web1": ip_address\. /);
  assert.match(fields.envelope.data.warnings.join('\n'), /did not report which fields a reconciliation rule would hold back.*--yes lists the ones/);
  const previewReads = mock.requests.slice(before).filter(req => req.pathname.startsWith('/api/now/table/') && /cmdb|sys_db_object/.test(req.pathname));
  assert.deepEqual(previewReads.map(req => req.pathname.split('/').pop()), ['cmdb_ci_server', 'sys_db_object', 'cmdb_reconciliation_definition', 'cmdb_datasource_last_update']);
  assert.ok(previewReads.every(req => req.method === 'GET' && Number(req.searchParams.get('sysparm_limit')) > 0), 'every extra read is a bounded GET');
  assert.equal(mock.requestsTo('POST', '/api/now/identifyreconcile').filter(req => !req.pathname.endsWith('/query')).length, 0);

  // The stored value written another way is no difference: a reference by name, zero fractions of a second, an equal number in a number column.
  const samePath = path.join(mock.directory, 'reconcile-same.json');
  fs.writeFileSync(samePath, JSON.stringify({ items: [{ className: 'cmdb_ci_server', values: { name: 'db1', ram: '4096.0', capacity: '880.390625', os_version: '9.0', maker: 'Acme', owned_by: 'Sam Roe', install_date: '2026-12-17 09:02:54.000000000', warranty: '2026-12-17 09:02:54.500' } }] }));
  const saved = { reply, row: mock.table('cmdb_ci_server').find(row => row.sys_id === DB) };
  reply = [{ className: 'cmdb_ci_server', operation: 'UPDATE', sysId: DB, inputIndices: [0] }];
  Object.assign(saved.row, { capacity: '880', os_version: '9', maker: { value: OLD_OWNER, display_value: 'Acme' }, owned_by: { value: OLD_OWNER, display_value: 'Pat Lee' }, install_date: '2026-12-17 09:02:54', warranty: '2026-12-17 09:02:54' });
  const differing = async () => {
    const start = mock.requests.length, { data } = (await mock.run(['cmdb', 'reconcile', samePath])).envelope;
    return { fields: data.items[0].fields.filter(entry => entry.differs).map(entry => entry.field), warning: data.warnings.find(text => /column type/.test(text)), named: data.warnings.find(text => /display name only/.test(text)), reads: mock.requests.slice(start).filter(req => req.pathname.endsWith('/sys_dictionary')) };
  };
  const untyped = await differing();
  assert.deepEqual([untyped.fields, untyped.warning], [['ram', 'capacity', 'os_version', 'owned_by', 'warranty'], 'The column type of ram, os_version could not be read, so an equal number written another way, such as 1960 and 1960.0, is shown as different.']);
  assert.equal(untyped.named, 'Matched by display name only: maker. If another record has the same name, the engine may choose that one, and this preview does not show it.');
  mock.add('sys_dictionary', { sys_id: '1'.repeat(32), name: 'cmdb_ci_server', element: 'ram', internal_type: 'integer' });
  mock.add('sys_dictionary', { sys_id: '2'.repeat(32), name: 'cmdb_ci', element: 'os_version', internal_type: 'string' });
  const typed = await differing();
  assert.deepEqual([typed.fields, typed.warning], [['capacity', 'os_version', 'owned_by', 'warranty'], undefined]);
  assert.deepEqual(typed.reads.map(req => [req.method, req.searchParams.get('sysparm_query'), req.searchParams.get('sysparm_limit')]), [['GET', 'nameINcmdb_ci_server,cmdb_ci^elementINram,os_version', '501']]);
  // One field name, two classes: a number on the Linux server, text on the server.
  const linuxRow = mock.table('cmdb_ci_server').find(row => row.sys_id === WEB);
  fs.writeFileSync(samePath, JSON.stringify({ items: [WEB, DB].map(() => ({ className: 'cmdb_ci_server', values: { slots: '8.0' } })) }));
  reply = [WEB, DB].map((sysId, index) => ({ className: 'cmdb_ci_server', operation: 'UPDATE', sysId, inputIndices: [index] }));
  linuxRow.slots = saved.row.slots = '8';
  mock.add('sys_dictionary', { sys_id: '3'.repeat(32), name: 'cmdb_ci_linux_server', element: 'slots', internal_type: 'integer' });
  mock.add('sys_dictionary', { sys_id: '4'.repeat(32), name: 'cmdb_ci_server', element: 'slots', internal_type: 'string' });
  const perClass = (await mock.run(['cmdb', 'reconcile', samePath])).envelope.data;
  assert.deepEqual(perClass.items.map(item => item.fields.filter(entry => entry.differs).map(entry => entry.field)), [[], ['slots']]);
  delete linuxRow.slots; delete saved.row.slots;
  reply = saved.reply;
  for (const name of ['capacity', 'os_version', 'maker', 'owned_by', 'install_date', 'warranty']) delete saved.row[name];

  reply = reply.slice(0, 2);
  const human = (await mock.run(['cmdb', 'reconcile', fieldPath, '--styled'])).stdout;
  assert.match(human, /os: Linux → Windows \| held back by a reconciliation rule \| source: ImportSet at 2026-12-01 02:03:04 UTC \| rules: Filtered \(priority 1, filter not checked\), ImportSet \(priority 5, filter not checked\), Manual Entry \(priority 20\)/);
  assert.match(human, /ip_address: 10\.0\.0\.1 \(already matches\) \| source: none recorded \| rules: ServiceNow \(priority 10\), ImportSet \(priority 20\)/);

  assert.match(human, /ram: 4096 → \(empty\) \(by default a rule's source cannot clear a value\)/);

  // A denied read is unknown: never "none recorded", "no rule" or "no differences".
  deniedTable = 'cmdb_datasource_last_update';
  const noSources = await mock.run(['cmdb', 'reconcile', fieldPath]);
  assert.equal(noSources.exit, 0, noSources.stdout + noSources.stderr);
  assert.ok(noSources.envelope.data.items[0].fields.every(entry => entry.source.state === 'unknown' && entry.unprotected === null));
  assert.match(noSources.envelope.data.warnings.join('\n'), /Recorded sources could not be read/);
  deniedTable = 'cmdb_reconciliation_definition';
  const noRules = await mock.run(['cmdb', 'reconcile', fieldPath]);
  assert.ok(noRules.envelope.data.items[0].fields.every(entry => entry.rules === null && entry.unprotected === null));
  assert.match(noRules.envelope.data.warnings.join('\n'), /rules could not be read/);
  deniedTable = 'cmdb_ci_server';
  const noValues = await mock.run(['cmdb', 'reconcile', fieldPath]);
  assert.equal(noValues.envelope.data.items[0].fields, null);
  assert.match(noValues.envelope.data.items[0].fields_not_compared, /could not be read/);
  assert.match((await mock.run(['cmdb', 'reconcile', fieldPath, '--styled'])).stdout, /Fields not compared: current values could not be read/);
  deniedTable = undefined;
  // A parent class hidden from the user leaves the class's rules unknown, beside a class that reads in full.
  const linux = mock.table('sys_db_object').find(row => row.name === 'cmdb_ci_linux_server'), parent = linux['super_class.name'];
  linux['super_class.name'] = '';
  const hiddenParent = (await mock.run(['cmdb', 'reconcile', fieldPath])).envelope.data;
  assert.deepEqual([field(hiddenParent.items[0], 'os').rules, field(hiddenParent.items[1], 'os').rules.length], [null, 3]);
  assert.match(hiddenParent.warnings.join('\n'), /rules are unknown for cmdb_ci_linux_server: the parent classes could not be read/);
  linux['super_class.name'] = parent;

  // ServiceNow omits a column the user cannot read. That is unknown, never empty: a rule without
  // attributes is not whole-class, a rule without a condition is not unfiltered, and a source row
  // without discovery_source is not "none recorded". Explicit empty columns still count as empty.
  const omitColumn = async (table, column, run) => {
    const rows = mock.table(table).filter(row => Object.hasOwn(row, column));
    const saved = rows.map(row => row[column]);
    for (const row of rows) delete row[column];
    try {
      return await run();
    } finally {
      rows.forEach((row, i) => { row[column] = saved[i]; });
    }
  };
  for (const column of ['sys_id', 'attributes', 'discovery_source', 'priority', 'condition']) {
    const result = await omitColumn('cmdb_reconciliation_definition', column, () => mock.run(['cmdb', 'reconcile', fieldPath]));
    assert.equal(result.exit, 0, result.stdout + result.stderr);
    const entries = result.envelope.data.items.slice(0, 2).flatMap(item => item.fields);
    assert.ok(entries.length > 0 && entries.every(entry => entry.rules === null && entry.unprotected === null), `omitted rule ${column} is unknown, not no rule or a matching rule`);
    assert.ok(result.envelope.data.warnings.some(warning => warning.includes('Reconciliation rules could not be read') && warning.includes(`omitted ${column}`)));
  }
  // The query still matches applies_to on the server even when the response omits that column.
  omittedRuleColumn = 'applies_to';
  try {
    const result = await mock.run(['cmdb', 'reconcile', fieldPath]);
    assert.equal(result.exit, 0, result.stdout + result.stderr);
    const entries = result.envelope.data.items.slice(0, 2).flatMap(item => item.fields);
    assert.ok(entries.length > 0 && entries.every(entry => entry.rules === null && entry.unprotected === null), 'omitted rule applies_to is unknown, not no rule or a matching rule');
    assert.ok(result.envelope.data.warnings.some(warning => warning.includes('Reconciliation rules could not be read') && warning.includes('omitted applies_to')));
  } finally {
    omittedRuleColumn = undefined;
  }
  // Omitting the condition on just the nearer class's unfiltered-style rule must not stop at it and hide the parent rule.
  const nearest = mock.table('cmdb_reconciliation_definition').find(row => row.sys_id === 'a'.repeat(32));
  const nearestCondition = nearest.condition;
  delete nearest.condition;
  try {
    const result = await mock.run(['cmdb', 'reconcile', fieldPath]);
    assert.ok(result.envelope.data.items.slice(0, 2).flatMap(item => item.fields).every(entry => entry.rules === null && entry.unprotected === null));
    assert.ok(result.envelope.data.warnings.some(warning => warning.includes('Reconciliation rules could not be read') && warning.includes('omitted condition')));
  } finally {
    nearest.condition = nearestCondition;
  }
  for (const column of ['record', 'attribute', 'discovery_source']) {
    omittedSourceColumn = column;
    let result;
    try {
      result = await mock.run(['cmdb', 'reconcile', fieldPath]);
    } finally {
      omittedSourceColumn = undefined;
    }
    assert.equal(result.exit, 0, result.stdout + result.stderr);
    const entries = result.envelope.data.items.slice(0, 2).flatMap(item => item.fields);
    assert.ok(entries.length > 0 && entries.every(entry => entry.source.state === 'unknown' && entry.unprotected === null), `omitted source ${column} is unknown, not none recorded`);
    assert.ok(result.envelope.data.warnings.some(warning => warning.includes('Recorded sources could not be read') && warning.includes(`omitted ${column}`)));
  }
  const omittedClass = await omitColumn('cmdb_ci_server', 'sys_class_name', () => mock.run(['cmdb', 'reconcile', fieldPath]));
  assert.equal(omittedClass.exit, 0, omittedClass.stdout + omittedClass.stderr);
  assert.deepEqual([omittedClass.envelope.data.items[0].fields, omittedClass.envelope.data.items[0].fields_not_compared],
    [null, "the record's class could not be read: cmdb_ci_server omitted sys_class_name"]);
  const restored = await mock.run(['cmdb', 'reconcile', fieldPath]);
  assert.ok(field(restored.envelope.data.items[0], 'ip_address').rules.some(rule => rule.source === 'ServiceNow'), 'an explicit empty attributes column is still whole-class');
  assert.ok(field(restored.envelope.data.items[0], 'os').rules.some(rule => rule.source === 'Manual Entry'), 'an explicit empty condition column is still unfiltered');
  assert.equal(field(restored.envelope.data.items[0], 'ip_address').source.state, 'none_found');
  assert.equal(mock.requestsTo('POST', '/api/now/identifyreconcile').filter(req => !req.pathname.endsWith('/query')).length, 0, 'omitted-column previews write nothing');

  reply = [{ ...reply[0], operation: 'UPDATE_WITH_UPGRADE' }];
  assert.match((await mock.run(['cmdb', 'reconcile', fieldPath, '--styled'])).stdout, /Fields not compared: this update would change the record's class/);

  // Past the cap the rest say so, and the write path adds no reads.
  reply = Array.from({ length: 52 }, () => ({ className: 'cmdb_ci_server', operation: 'UPDATE', sysId: WEB, inputIndices: [0] }));
  const many = await mock.run(['cmdb', 'reconcile', fieldPath]);
  assert.equal(many.envelope.data.items.filter(item => item.fields).length, 50);
  assert.match(many.envelope.data.warnings[0], /^2 matched record\(s\) were not compared/);
  reply = [{ className: 'cmdb_ci_server', operation: 'UPDATE', sysId: WEB, inputIndices: [0], maskedAttributes: ['os'] }];
  const beforeWrite = mock.requests.length;
  const written = await mock.run(['cmdb', 'reconcile', fieldPath, '--yes']);
  assert.equal(written.exit, 0, written.stdout + written.stderr);
  assert.deepEqual([written.envelope.data.items[0].held_back, 'fields' in written.envelope.data.items[0]], [['os'], false]);
  assert.equal(mock.requests.slice(beforeWrite).filter(req => /cmdb/.test(req.pathname)).length, 0);

  // Why each item matched: the engine's identifier entry and every attempt, in its order, for items and related items.
  const ENTRY = '4'.repeat(32), attempt = (attemptResult, attributes, searchOnTable, identifierName = 'Hardware Rule') => ({ attemptResult, identifierName, attributes, hybridEntryCiAttributes: [], searchOnTable });
  const attemptPayload = { items: [
    { className: 'cmdb_ci_linux_server', values: { name: 'web1' }, lookup: [{ className: 'cmdb_serial_number', values: { serial_number: 'SN-0001' } }] },
    { className: 'cmdb_ci_server', values: { name: 'new1' } },
    { className: 'cmdb_ci_server', values: { name: 'old1' } },
  ], relations: [{ parent: 0, child: 1, type: 'Depends on::Used by' }] };
  const attemptPath = path.join(mock.directory, 'reconcile-attempts.json');
  fs.writeFileSync(attemptPath, JSON.stringify(attemptPayload));
  const lookup = { className: 'cmdb_serial_number', operation: 'INSERT', inputIndices: [{ mainIndex: 0, subIndex: 0 }], errorCount: 0, errors: [] };
  reply = {
    items: [
      { className: 'cmdb_ci_linux_server', operation: 'UPDATE', sysId: DB, inputIndices: [0], identifierEntrySysId: ENTRY, maskedAttributes: ['os', 'ram'], relatedItems: [lookup, { className: 'cmdb_ci_network_adapter', inputIndices: [{ mainIndex: 0, subIndex: 1 }], markers: [], mergedPayloadIds: [] }],
        identificationAttempts: [attempt('SKIPPED', ['serial_number', 'serial_number_type'], 'cmdb_serial_number'), attempt('MATCHED', ['name'], ['cmdb_ci_hardware'])] },
      { className: 'cmdb_ci_server', operation: 'INSERT', sysId: 'Unknown', inputIndices: [1], identifierEntrySysId: 'Unknown',
        identificationAttempts: [{ info: 'sys_object_source NO_MATCH', attemptResult: 'NO_MATCH', identifierName: '', attributes: [], hybridEntryCiAttributes: [] }, attempt('MULTI_MATCH', ['name'], 'cmdb_ci_hardware')] },
      { className: 'cmdb_ci_server', operation: 'UPDATE', sysId: WEB, inputIndices: [2] },
    ],
    relations: [{ className: 'cmdb_rel_ci', operation: 'INSERT', inputIndices: [0] }],
  };
  const explained = await mock.run(['cmdb', 'reconcile', attemptPath]);
  assert.equal(explained.exit, 0, explained.stdout + explained.stderr);
  const [matched, unmatched, silent] = explained.envelope.data.items;
  assert.deepEqual([matched.identifier_entry, matched.attempts], [ENTRY, [
    { rule: 'Hardware Rule', attributes: ['serial_number', 'serial_number_type'], hybrid_attributes: [], table: 'cmdb_serial_number', result: 'SKIPPED', info: null },
    { rule: 'Hardware Rule', attributes: ['name'], hybrid_attributes: [], table: 'cmdb_ci_hardware', result: 'MATCHED', info: null },
  ]]);
  assert.deepEqual(matched.related_items.map(item => [item.kind, item.className, item.operation, item.sys_id, item.attempts]), [['related_item', 'cmdb_serial_number', 'INSERT', null, null], ['related_item', 'cmdb_ci_network_adapter', 'UNKNOWN', null, null]]);
  assert.deepEqual([unmatched.identifier_entry, unmatched.attempts[0]], ['Unknown', { rule: null, attributes: [], hybrid_attributes: [], table: null, result: 'NO_MATCH', info: 'sys_object_source NO_MATCH' }]);
  assert.deepEqual([silent.identifier_entry, silent.attempts], [null, null], 'a reply that says nothing about identification is not an empty list of attempts');

  const why = (await mock.run(['cmdb', 'reconcile', attemptPath, '--styled'])).stdout;
  assert.match(why, new RegExp(`web1" — UPDATE \\[${DB}\\] \\(OK\\)\\n +Matched entry: Hardware Rule by name on cmdb_ci_hardware \\[${ENTRY}\\]\\n +Attempt 1: Hardware Rule by serial_number, serial_number_type on cmdb_serial_number: SKIPPED[^\\n]*\\n +Attempt 2: Hardware Rule by name on cmdb_ci_hardware: MATCHED\\n`));
  assert.match(why, /Related item: cmdb_serial_number[^\n]* — INSERT \(OK\)\n +Related item: cmdb_ci_network_adapter[^\n]* — operation not reported\n/);
  assert.match(why, /Matched entry: none\n +Attempt 1: no rule named: NO_MATCH \(sys_object_source NO_MATCH\)\n +Attempt 2: Hardware Rule by name on cmdb_ci_hardware: MULTI_MATCH/);
  assert.match(why, /old1" — UPDATE[^\n]*\n +Identification: not reported/);

  for (const [flag, separator] of [['--csv', ','], ['--tsv', '\t']]) {
    const rows = (await mock.run(['cmdb', 'reconcile', attemptPath, flag])).stdout.trimEnd().split('\n');
    assert.equal(rows[0], ['kind', 'item', 'class', 'operation', 'sys_id', 'identifier_entry', 'attempt', 'rule', 'attributes', 'hybrid_attributes', 'table', 'result', 'info', 'errors', 'held_back', 'dry_run'].join(separator));
    // Two attempts, two related items, two attempts, an item with none reported, and the relation: nothing in the reply is left out.
    assert.deepEqual(rows.slice(1).map(row => row.split(separator)[0]), ['item', 'item', 'related_item', 'related_item', 'item', 'item', 'item', 'relation'], flag);
    assert.ok(rows[1].includes(`${separator}1${separator}Hardware Rule${separator}`) && rows[1].includes('SKIPPED') && rows[2].endsWith(['2', 'Hardware Rule', 'name', '', 'cmdb_ci_hardware', 'MATCHED', '', '', separator === ',' ? '"os,ram"' : 'os,ram', 'true'].join(separator)), rows.join('\n'));
    assert.ok(rows[7].endsWith([WEB, ...Array(10).fill(''), 'true'].join(separator)), rows[7]);
  }

  // A match on the source's own key names no rule: what the reply says about it is the matched entry.
  reply = { items: [{ ...reply.items[2], identificationAttempts: [{ info: 'sys_object_source MATCHED', attemptResult: 'MATCHED', identifierName: '', attributes: [], hybridEntryCiAttributes: [] }] }], relations: [] };
  assert.match((await mock.run(['cmdb', 'reconcile', attemptPath, '--styled'])).stdout, /Matched entry: sys_object_source MATCHED\n/);

  // Dynamic IRE names no rule on any attempt, and its reply says "dynamic" whether or not something matched.
  const ownKey = { info: 'sys_object_source SKIPPED', attemptResult: 'SKIPPED', identifierName: '', attributes: ['source_name', 'source_native_key'], hybridEntryCiAttributes: [], searchOnTable: 'sys_object_source' };
  const byDynamic = attributes => ({ attemptResult: 'MATCHED', attributes, hybridEntryCiAttributes: [], searchOnTable: 'cmdb_ci_hardware' });
  reply = { items: [{ ...reply.items[0], identifierEntrySysId: 'dynamic', identificationAttempts: [ownKey, byDynamic(['name']), byDynamic(['name', 'fqdn'])] }], relations: [] };
  assert.match((await mock.run(['cmdb', 'reconcile', attemptPath, '--styled'])).stdout, /Matched entry: Dynamic IRE, which uses no identification rule \[dynamic\]\n +Attempt 1: by source_name, source_native_key on sys_object_source: SKIPPED [^\n]*\n +Attempt 2: by name on cmdb_ci_hardware: MATCHED\n +Attempt 3: by name, fqdn on cmdb_ci_hardware: MATCHED\n/);
  reply.items[0].identificationAttempts = [ownKey];
  assert.match((await mock.run(['cmdb', 'reconcile', attemptPath, '--styled'])).stdout, /Matched entry: none \[dynamic\]\n/);

  // A related item the engine refused fails the run, as an item or a relation does.
  reply.items[0].relatedItems = [{ ...lookup, errorCount: 1, errors: [{ error: 'INVALID_INPUT_DATA', message: 'no serial' }] }];
  const refusedRelated = await mock.run(['cmdb', 'reconcile', attemptPath]);
  assert.deepEqual([refusedRelated.exit, refusedRelated.envelope.data.has_error, refusedRelated.envelope.data.errored_items.map(item => [item.kind, item.errors])], [1, true, [['related_item', ['INVALID_INPUT_DATA: no serial']]]]);
  assert.match((await mock.run(['cmdb', 'reconcile', attemptPath, '--csv'])).stdout, /related_item,[^\n]*INVALID_INPUT_DATA: no serial/);

  // identify is the same simulation under its own name: the same request and answer, both labelled, on a read-only profile too.
  reply.items[0].relatedItems = [lookup];
  reply.relations = [{ className: 'cmdb_rel_ci', operation: 'INSERT', inputIndices: [0] }];
  const MODE = 'Identification only: the reply reports no reconciliation result, and nothing was written to the CMDB.';
  const sentBefore = mock.writes().length;
  const identified = await mock.run(['cmdb', 'identify', attemptPath, '--source', 'ServiceNow'], { profile: 'locked' });
  const sent = mock.writes().slice(sentBefore);
  assert.equal(identified.exit, 0, identified.stdout + identified.stderr);
  assert.deepEqual([sent.map(req => req.pathname), sent[0].searchParams.get('sysparm_data_source'), sent[0].json()], [['/api/now/identifyreconcile/query'], 'ServiceNow', attemptPayload]);
  const reconciled = await mock.run(['cmdb', 'reconcile', attemptPath, '--source', 'ServiceNow'], { profile: 'locked' });
  assert.deepEqual(identified.envelope, reconciled.envelope, 'one path, so the two commands cannot drift apart');
  assert.deepEqual([identified.envelope.data.mode, identified.envelope.data.relations.length], [MODE, 1]);
  assert.match(identified.envelope.data.rerun, /cmdb reconcile \S+ --source ServiceNow --yes/);
  for (const command of ['identify', 'reconcile']) {
    const text = (await mock.run(['cmdb', command, attemptPath, '--styled'])).stdout;
    assert.ok(text.includes(`Mode: ${MODE}`) && /Relations \(1\):/.test(text), text);
  }
  assert.equal(written.envelope.data.mode, 'Identification and reconciliation: the engine was asked to write.');
  reply.items[0].maskedAttributes = ['os'];
  assert.match((await mock.run(['cmdb', 'identify', attemptPath])).envelope.data.mode, /^Simulation: the engine reported the fields reconciliation would hold back/, 'the label follows the reply');
  // It never writes: --yes, and --force that stands for it, are refused before any request with the command that does write.
  for (const flag of ['--yes', '--force']) {
    const sent = mock.requests.length;
    const refused = await mock.run(['cmdb', 'identify', attemptPath, flag]);
    assert.deepEqual([refused.exit, refused.envelope.code, mock.requests.length - sent], [2, 'usage_error', 0], flag);
    assert.match(refused.envelope.hint, /jsn .*cmdb reconcile \S+ --yes/);
  }
  const help = [], write = process.stdout.write;
  process.stdout.write = chunk => { help.push(String(chunk)); return true; };
  try { await yargs(['cmdb', 'identify', '--help']).command(cmdbCmd(fn => fn)).parse(); } finally { process.stdout.write = write; }
  assert.match(help.join(''), /--source /);
  assert.doesNotMatch(help.join(''), /^ +--yes/m, 'help does not offer the option it refuses');
  assert.equal(isMutationCommand({ _: ['cmdb', 'identify'] }), false);
  for (const words of [['identify'], ['simulate'], ['identification', 'simulator'], ['which', 'ci', 'would', 'match']]) {
    const [first] = (await mock.run(['find', ...words])).envelope.data.results;
    assert.equal(first?.invocation, 'jsn cmdb identify <payload>', words.join(' '));
  }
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
  let mock, uploads = 0, broken = null;
  // This table has no number or name, and ServiceNow leaves a field a table lacks out of the row without an error.
  const BASE_ROW = { sys_id: BASE_ID, title: 'IT', active: 'true', sys_updated_on: '2026-11-02 03:04:05' };
  const route = req => {
    if (req.method === 'GET' && req.pathname === '/api/now/table/kb_knowledge_base') {
      const fields = req.searchParams.get('sysparm_fields').split(',');
      const rows = req.query.startsWith('title=None') ? [] : [Object.fromEntries(Object.entries(BASE_ROW).filter(([field]) => fields.includes(field)))];
      return json({ result: rows }, { headers: { 'X-Total-Count': String(rows.length) } });
    }
    if (req.method === 'POST' && req.pathname === '/api/now/table/kb_knowledge') {
      const body = req.json();
      const row = { ...body, sys_id: ARTICLE_ID, number: 'KB0010001', summary: { value: SUMMARY_ID } };
      mock.add('kb_knowledge', row);
      mock.add('kb_knowledge_summary', { sys_id: SUMMARY_ID, article: ARTICLE_ID });
      return json({ result: row }, { status: 201 });
    }
    if (req.pathname === '/api/now/attachment/file' && req.method === 'POST') {
      const reused = broken === 'same id' && mock.table('sys_attachment').findIndex(item => item.file_name === req.searchParams.get('file_name'));
      const sys_id = broken === 'same id' ? mock.table('sys_attachment').splice(reused, 1)[0].sys_id : uploads++ ? createHash('md5').update(`upload-${uploads}`).digest('hex') : ATTACHMENT_ID;
      const bytes = broken === 'truncate' ? req.bodyBuffer.subarray(1) : req.bodyBuffer;
      const row = {
        sys_id, table_name: broken === 'other table' ? 'task' : req.searchParams.get('table_name'),
        table_sys_id: req.searchParams.get('table_sys_id'), file_name: req.searchParams.get('file_name'),
        content_type: broken === 'own type' ? 'text/plain' : req.headers['content-type'], size_bytes: String(bytes.length),
        ...(broken === 'no hash' ? {} : { hash: createHash('sha256').update(bytes).digest('hex') }),
        sys_created_by: 'fixture', sys_created_on: '2026-12-16 00:00:00',
      };
      storedBytes.set(sys_id, bytes);
      mock.add('sys_attachment', row);
      return json({ result: row }, { status: 201 });
    }
    if (req.pathname === '/api/now/attachment' && req.method === 'GET') {
      const query = req.searchParams.get('sysparm_query') || '';
      const match = query.match(/table_sys_id=([0-9a-f]{32})/);
      const rows = mock.table('sys_attachment').filter(row => !match || row.table_sys_id === match[1]);
      const offset = Number(req.searchParams.get('sysparm_offset') || 0);
      return json({ result: rows.slice(offset, offset + Number(req.searchParams.get('sysparm_limit') || 1000)) });
    }
    const one = req.pathname.match(/^\/api\/now\/attachment\/([0-9a-f]{32})$/);
    if (one && broken === 'delete' && req.method === 'DELETE') return failure(403, 'delete refused');
    if (one && broken === 'delete ignored' && req.method === 'DELETE') return { status: 204, body: null };
    if (one) {
      const index = mock.table('sys_attachment').findIndex(row => row.sys_id === one[1]);
      if (index < 0) return failure(404, 'No Record found');
      if (req.method === 'GET') return json({ result: mock.table('sys_attachment')[index] });
      mock.table('sys_attachment').splice(index, 1);
      return { status: 204, body: null };
    }
    if (req.method === 'GET' && req.pathname.startsWith('/api/now/attachment/') && req.pathname.endsWith('/file')) {
      const id = req.pathname.split('/')[4];
      if (broken === id) return failure(403, 'file refused');
      if (broken === `cut ${id}`) return { status: 200, body: 'not the file', headers: {} };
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
  const profile = { instance_url: 'https://fixture.invalid', auth_method: 'basic', username: 'fixture', read_only: false };
  mock = await createYamlWorkflowMock(t, { route, profiles: { fixture: { ...profile, skip_confirmations: true }, confirming: { ...profile, skip_confirmations: false } } });
  // YAML: .github/scripts/acceptance/yaml-demo/11-knowledge-attachment-search/scenario.yaml
  const context = await mock.run(['scopes', 'current']);
  assert.equal(context.exit, 0, context.stderr);
  const author = await mock.run(['records', 'list', '--table', 'sys_user', '--query', 'user_name=fixture', '--columns', 'sys_id,user_name', '--limit', '2', '--display-values', 'raw']);
  assert.equal(author.envelope.data.count, 1);
  const authorId = author.envelope.data.records[0].sys_id;
  const base = await mock.run(['records', 'list', '--table', 'kb_knowledge_base', '--query', 'title=IT^active=true', '--columns', 'sys_id,title,active', '--limit', '2', '--display-values', 'raw']);
  assert.equal(base.envelope.data.count, 1);
  const baseId = base.envelope.data.records[0].sys_id;
  // Without --columns, a table with no preset answers with what names its records, in one read, and only the columns it has.
  mock.requests.length = 0;
  const named = await mock.run(['records', 'list', '--table', 'kb_knowledge_base', '--limit', '1']);
  assert.deepEqual(named.envelope.data.records, [{ sys_id: BASE_ID, title: 'IT', sys_updated_on: '2026-11-02 03:04:05' }]);
  assert.deepEqual(named.envelope.data.columns, ['sys_id', 'title', 'sys_updated_on']);
  assert.deepEqual([named.envelope.data.missing_columns, named.envelope.data.warnings], [undefined, undefined]);
  assert.deepEqual(mock.requests.filter(req => req.pathname.startsWith('/api/now/')).map(req => req.pathname), ['/api/now/table/kb_knowledge_base']);
  // No row says which columns the table has, so none is claimed.
  const empty = await mock.run(['records', 'list', '--table', 'kb_knowledge_base', '--query', 'title=None', '--limit', '1']);
  assert.deepEqual([empty.envelope.data.count, empty.envelope.data.columns, empty.envelope.data.missing_columns], [0, ['sys_id'], undefined]);
  // Columns the caller named, and a table's own preset, still report what came back without them.
  const asked = await mock.run(['records', 'list', '--table', 'kb_knowledge_base', '--columns', 'title,number', '--limit', '1']);
  assert.deepEqual([asked.envelope.data.records, asked.envelope.data.columns, asked.envelope.data.missing_columns], [[{ sys_id: BASE_ID, title: 'IT' }], ['title', 'number'], ['number']]);
  const preset = await mock.run(['records', 'list', '--table', 'sys_user', '--limit', '1']);
  assert.equal(mock.requestsTo('GET', '/api/now/table/sys_user').at(-1).searchParams.get('sysparm_fields'), 'sys_id,user_name,name,email,active');
  assert.deepEqual([preset.envelope.data.columns, preset.envelope.data.missing_columns], [['user_name', 'name', 'email', 'active'], ['email', 'active']]);
  assert.equal((await mock.run(['records', 'list', '--table', 'kb_knowledge', '--query', `short_description=${RUN}`, '--limit', '1'])).envelope.data.count, 0);

  const article = await mock.run(['records', 'create', '--table', 'kb_knowledge', '--data', JSON.stringify({
    short_description: RUN, text: `<p>JSN knowledge fixture ${RUN}</p>`, kb_knowledge_base: baseId,
    author: authorId, workflow_state: 'draft',
  }), '--full']);
  assert.equal(article.exit, 0, article.stdout + article.stderr);
  assert.equal(article.envelope.data.sys_id, ARTICLE_ID);
  assert.equal(article.envelope.data.number, 'KB0010001');
  const persisted = await mock.run(['records', 'list', '--table', 'kb_knowledge', '--query', `sys_id=${ARTICLE_ID}`, '--columns', 'sys_id,number,short_description,workflow_state,kb_knowledge_base,author,text', '--limit', '1', '--display-values', 'raw']);
  assert.equal(persisted.envelope.data.count, 1);
  assert.equal(persisted.envelope.data.records[0].text, `<p>JSN knowledge fixture ${RUN}</p>`);
  // Article numbers are not unique on the instance: a pre-existing article shares this one's number.
  const DUPLICATE_ARTICLE_ID = 'f'.repeat(32);
  const UNIQUE_ARTICLE_ID = '8'.repeat(32);
  mock.add('kb_knowledge', { sys_id: DUPLICATE_ARTICLE_ID, number: 'KB0010001', short_description: 'Preexisting duplicate number', workflow_state: 'draft' });
  mock.add('kb_knowledge', { sys_id: UNIQUE_ARTICLE_ID, number: 'KB0010002', short_description: 'Preexisting unique number', workflow_state: 'draft' });

  const upload = await mock.run(['attachments', 'upload', attachmentAsset, '--table', 'kb_knowledge', '--sys-id', ARTICLE_ID, '--name', `jsn-${RUN}.txt`, '--force']);
  assert.equal(upload.exit, 0, upload.stdout + upload.stderr);
  assert.equal(upload.envelope.data.sys_id, ATTACHMENT_ID);
  assert.equal(upload.envelope.data.file_name, `jsn-${RUN}.txt`);
  assert.equal(upload.envelope.data.recordsys_id, ARTICLE_ID);
  assert.deepEqual([upload.envelope.data.content_type, upload.envelope.data.size_bytes, upload.envelope.data.verified], ['text/plain', attachmentBytes.length, 'sha256']);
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

  // The owned record by its exact sys_id; a number alone is not enough to find it, and a duplicated number is refused.
  const on = ['--table', 'kb_knowledge', '--sys-id', ARTICLE_ID];
  const attachments = (...args) => mock.run(['attachments', ...args]);
  const kept = () => mock.table('sys_attachment').map(row => row.sys_id);
  const sent = async (args, options) => { const before = mock.writes().length; const result = await mock.run(['attachments', ...args], options); return [result, mock.writes().slice(before).map(req => `${req.method} ${req.pathname}`)]; };
  const byNumber = await attachments('list', '--table', 'kb_knowledge', '--record', 'KB0010001');
  assert.deepEqual([byNumber.exit, byNumber.envelope.code], [1, 'ambiguous']);
  const [ambiguousReplace, ambiguousWrites] = await sent(['replace', attachmentAsset, '--table', 'kb_knowledge', '--record', 'KB0010001', '--name', `jsn-${RUN}.txt`, '--force']);
  assert.deepEqual([ambiguousReplace.exit, ambiguousReplace.envelope.code, ambiguousWrites], [1, 'ambiguous', []]);
  assert.match(ambiguousReplace.envelope.error, /Multiple Record found matching exact number: KB0010001/);
  const uniqueNumber = await attachments('list', '--table', 'kb_knowledge', '--record', 'KB0010002');
  assert.deepEqual([uniqueNumber.exit, uniqueNumber.envelope.data.sys_id, uniqueNumber.envelope.data.table, uniqueNumber.envelope.data.count], [0, UNIQUE_ARTICLE_ID, 'kb_knowledge', 0]);
  assert.match((await attachments('list', '--sys-id', 'KB0010001')).envelope.error, /Add --table/);
  // --table filters, and says where the files it left out are; an image field's file counts as the table's own.
  mock.add('sys_attachment', { sys_id: '1'.repeat(32), table_name: 'ZZ_YYkb_knowledge', table_sys_id: ARTICLE_ID, file_name: 'image', size_bytes: '1' });
  mock.add('sys_attachment', { sys_id: '2'.repeat(32), table_name: 'incident', table_sys_id: ARTICLE_ID, file_name: 'other.txt', size_bytes: '1' });
  const filtered = await attachments('list', ...on);
  assert.deepEqual([filtered.envelope.data.count, filtered.envelope.data.other_tables], [2, ['incident']]);
  assert.equal((await attachments('list', '--sys-id', ARTICLE_ID)).envelope.data.count, 3);
  for (const name of ['image', 'other.txt']) {
    const [elsewhere, writes] = await sent(['replace', attachmentAsset, ...on, '--name', name]);
    assert.deepEqual([elsewhere.envelope.code, writes], ['not_found', []], name);
  }
  // Rejected input sends nothing at all, not even a read.
  for (const args of [['upload', attachmentAsset, ...on, '--content-type', 'text'], ['upload', path.join(mock.directory, 'missing.txt'), ...on], ['replace', attachmentAsset, '--table', 'kb knowledge', '--sys-id', ARTICLE_ID], ['delete', 'KB0010001'], ['download-all', '--record', 'KB0010001', '--out', mock.directory]]) {
    const before = mock.requests.length, result = await attachments(...args);
    assert.notEqual(result.exit, 0, args.join(' '));
    assert.equal(mock.requests.length, before, args.join(' '));
  }
  mock.table('sys_attachment').splice(1, 2);
  // Found through a parent table, the record's own class is the table its files are under; a second page is read too.
  mock.add('task', { sys_id: '3'.repeat(32), number: 'INC0010009', sys_class_name: 'incident' });
  for (let i = 0; i < 1001; i++) mock.add('sys_attachment', { sys_id: String(i).padStart(32, '0'), table_name: 'incident', table_sys_id: '3'.repeat(32), file_name: 'many.txt' });
  for (const record of ['INC0010009', '3'.repeat(32)]) {
    const many = await attachments('list', '--table', 'task', '--record', record);
    assert.deepEqual([many.envelope.data.table, many.envelope.data.count, many.envelope.data.other_tables], ['incident', 1001, undefined]);
  }
  mock.table('sys_attachment').splice(1, 1001);

  // Every byte value and an accented name survive; a type the name does not give stays generic unless it is set.
  const binary = path.join(mock.directory, 'Résumé été.bin2');
  fs.writeFileSync(binary, Buffer.from(Array.from({ length: 256 }, (_, i) => 255 - i)));
  for (const [args, type] of [[[], 'application/octet-stream'], [['--content-type', 'image/x-fixture'], 'image/x-fixture'], [['--name', 'Plan.PDF'], 'application/pdf']]) {
    const [result] = await sent(['upload', binary, ...on, ...args]);
    assert.equal(result.exit, 0, result.stdout);
    assert.equal(result.envelope.data.content_type, type);
    assert.deepEqual(storedBytes.get(result.envelope.data.sys_id), fs.readFileSync(binary));
  }
  const accented = kept().slice(1, 3);
  assert.deepEqual(mock.table('sys_attachment').slice(1, 3).map(row => row.file_name), ['Résumé été.bin2', 'Résumé été.bin2']);

  // Two files with one name: replace refuses and lists both, an upload says so, and a whole-record download keeps every one.
  const [several, severalWrites] = await sent(['replace', binary, ...on]);
  assert.deepEqual([several.exit, several.envelope.code, severalWrites], [1, 'ambiguous', []]);
  for (const id of accented) assert.ok(several.envelope.error.includes(id), several.envelope.error);
  const [prompted, promptedWrites] = await sent(['upload', binary, ...on], { profile: 'confirming' });
  assert.deepEqual([prompted.envelope.code, promptedWrites], ['confirmation_required', []]);
  assert.match(prompted.envelope.error, /already has 2 files named/);
  const folder = path.join(mock.directory, 'all');
  broken = accented[1];
  const partial = await attachments('download-all', ...on, '--out', folder);
  assert.deepEqual([partial.exit, partial.envelope.data.downloaded, partial.envelope.data.failed.map(row => row.sys_id)], [1, 3, [accented[1]]]);
  broken = `cut ${accented[1]}`;
  const cut = await attachments('download-all', ...on, '--out', path.join(mock.directory, 'cut'));
  assert.deepEqual([cut.exit, cut.envelope.data.downloaded, cut.envelope.data.failed.map(row => row.sys_id)], [1, 3, [accented[1]]]);
  broken = null;
  const clash = await attachments('download-all', ...on, '--out', folder);
  assert.notEqual(clash.exit, 0);
  assert.match(clash.envelope.error, /already there.*Nothing was downloaded/s);
  fs.writeFileSync(path.join(folder, 'Plan.PDF'), 'local edit');
  const all = await attachments('download-all', ...on, '--out', folder, '--overwrite');
  assert.deepEqual([all.exit, all.envelope.data.count, all.envelope.data.downloaded, all.envelope.data.failed], [0, 4, 4, []]);
  assert.deepEqual(fs.readdirSync(folder).map(name => name.normalize('NFC')).sort(), ['Plan.PDF', 'Résumé été (2).bin2', 'Résumé été.bin2', `jsn-${RUN}.txt`].sort());
  for (const file of all.envelope.data.files) assert.deepEqual(fs.readFileSync(file.out), storedBytes.get(file.sys_id));

  // Delete asks, removes one attachment by its id, and an unknown id writes nothing.
  const [refused, refusedWrites] = await sent(['delete', accented[1]], { profile: 'confirming' });
  assert.deepEqual([refused.envelope.code, refusedWrites], ['confirmation_required', []]);
  broken = 'delete ignored';
  const [ignored] = await sent(['delete', accented[1]]);
  assert.deepEqual([ignored.exit, ignored.envelope.code], [1, 'write_error']);
  broken = null;
  const [removed, removedWrites] = await sent(['delete', accented[1], '--force'], { profile: 'confirming' });
  assert.deepEqual([removed.envelope.data.sys_id, removed.envelope.data.file_name, removedWrites], [accented[1], 'Résumé été.bin2', [`DELETE /api/now/attachment/${accented[1]}`]]);
  const [unknown, unknownWrites] = await sent(['delete', accented[1], '--force']);
  assert.deepEqual([unknown.exit, unknown.envelope.code, unknownWrites], [1, 'not_found', []]);

  // Replace checks the new copy before it removes the old one, so every failure leaves the original.
  fs.writeFileSync(binary, Buffer.from([0, 255, 13, 10, 0]));
  const original = accented[0];
  const [unapproved, unapprovedWrites] = await sent(['replace', binary, ...on], { profile: 'confirming' });
  assert.deepEqual([unapproved.envelope.code, unapprovedWrites], ['confirmation_required', []]);
  const [absent, absentWrites] = await sent(['replace', binary, ...on, '--name', 'absent.txt']);
  assert.deepEqual([absent.envelope.code, absentWrites], ['not_found', []]);
  broken = 'truncate';
  const [damaged, damagedWrites] = await sent(['replace', binary, ...on]);
  assert.deepEqual([damaged.exit, damaged.envelope.code, damagedWrites], [1, 'attachment_unverified', ['POST /api/now/attachment/file']]);
  assert.match(damaged.envelope.error, new RegExp(`\\. The original ${original} was not removed`));
  assert.ok(kept().includes(original));
  broken = 'other table';
  const [misplaced] = await sent(['upload', binary, ...on, '--name', 'misplaced.bin']);
  assert.deepEqual([misplaced.exit, misplaced.envelope.code], [1, 'attachment_unverified']);
  broken = 'truncate';
  const [plain] = await sent(['upload', binary, ...on, '--name', 'damaged.bin']);
  assert.deepEqual([plain.exit, plain.envelope.code], [1, 'attachment_unverified']);
  // Some instances store the type they work out, so a type that was asked for and not kept is said.
  broken = 'own type';
  const [typed] = await sent(['upload', binary, ...on, '--name', 'typed.txt', '--content-type', 'text/csv; charset=UTF-8']);
  assert.deepEqual([typed.exit, typed.envelope.data.content_type, typed.envelope.data.content_type_sent], [0, 'text/plain', 'text/csv; charset=UTF-8']);
  const [untyped] = await sent(['upload', binary, ...on, '--name', 'untyped.csv']);
  assert.deepEqual([untyped.envelope.data.content_type, untyped.envelope.data.content_type_sent], ['text/plain', undefined]);
  broken = null;
  for (const id of kept().slice(-5)) assert.equal((await attachments('delete', id)).exit, 0);
  broken = 'delete';
  const [leftover] = await sent(['replace', binary, ...on]);
  assert.deepEqual([leftover.exit, leftover.envelope.code], [1, 'attachment_not_removed']);
  assert.match(leftover.envelope.hint, new RegExp(`attachments delete ${original}`));
  assert.ok(kept().includes(original));
  broken = null;
  assert.equal((await attachments('delete', kept().at(-1))).exit, 0);
  // An instance that overwrote the file under its old id leaves nothing to delete.
  broken = 'same id';
  const [inPlace, inPlaceWrites] = await sent(['replace', binary, ...on]);
  assert.deepEqual([inPlace.envelope.data.sys_id, inPlaceWrites], [original, ['POST /api/now/attachment/file']]);
  assert.ok(kept().includes(original));
  // With no hash to compare, the stored file is downloaded and compared instead.
  broken = 'no hash';
  const [replaced, replacedWrites] = await sent(['replace', binary, ...on]);
  broken = null;
  assert.equal(replaced.exit, 0, replaced.stdout);
  assert.deepEqual([replaced.envelope.data.replaced, replaced.envelope.data.verified], [original, 'bytes']);
  assert.deepEqual(replacedWrites, ['POST /api/now/attachment/file', `DELETE /api/now/attachment/${original}`]);
  assert.deepEqual(storedBytes.get(replaced.envelope.data.sys_id), Buffer.from([0, 255, 13, 10, 0]));
  assert.ok(!kept().includes(original));
  for (const id of kept().slice(1)) assert.equal((await attachments('delete', id)).exit, 0);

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
  const deleteAttachment = await mock.run(['attachments', 'delete', ATTACHMENT_ID, '--force']);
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
  let refusePicker = false;
  let movesTo = '';
  let mock;
  const route = req => {
    if (refusePicker && req.method === 'PUT' && req.pathname.endsWith('/concoursepicker/updateset')) return failure(403, 'Picker refused');
    // Completing the selected set can move the session to a Default set.
    if (movesTo && req.method === 'PUT' && req.json()?.state === 'complete') mock.context.updateSet = movesTo;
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

  const created = await mock.run(['updatesets', 'create', '--name', RUN, '--description', `Acceptance promotion fixture ${RUN}`, '--scope', 'global'], { profile: 'confirming' });
  assert.equal(created.exit, 0, created.stdout + created.stderr);
  const setId = created.envelope.data.sys_id;
  assert.equal(created.envelope.data.name, RUN);
  assert.equal(created.envelope.data.state, 'in progress');
  assert.match(created.envelope.data.note, new RegExp(`^Completing this set puts "${context.update_set.name}" back as current; to go back sooner: jsn updatesets set ${context.update_set.sys_id}\\. `));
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
  const completeWith = (notes, options) => mock.run(['updatesets', 'complete', RUN, ...notes, '--expect-scope', 'global', '--expect-update-set', RUN, ...(options ? [] : ['--yes'])], options);
  const writesBefore = mock.writes().length;
  // One refusal names everything the run still needs, and the command holds it all.
  const bare = await mock.run(['updatesets', 'complete', RUN], { profile: 'confirming' });
  assert.notEqual(bare.exit, 0);
  for (const part of ['This command also needs --notes <what changed>.', 'add --yes once your user approves', `updatesets complete ${quoteShellArg(RUN)} `, `--expect-scope global --expect-update-set ${quoteShellArg(RUN)} --notes '<what changed>' --yes`]) assert.ok(bare.envelope.hint.includes(part), bare.envelope.hint);
  const noNotes = await completeWith([], { profile: 'confirming' });
  assert.match(noNotes.envelope.hint, /--notes '<what changed>' --yes\nExisting Description:\nAcceptance promotion fixture/);
  process.env.JSN_MCP_PIN = JSON.stringify({ profile: 'confirming', instance: profile.instance_url, readOnly: false });
  try {
    const client = await completeWith([], { profile: 'confirming' });
    assert.match(client.envelope.hint, /^Rerun with the notes\nExisting Description:/);
  } finally { delete process.env.JSN_MCP_PIN; }
  const forced = await completeWith(['--force'], { profile: 'confirming' });
  assert.match(forced.envelope.hint, / --force.* --notes '<what changed>'$/);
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
  assert.ok(unconfirmed.envelope.hint.endsWith(' --yes'), unconfirmed.envelope.hint);
  assert.equal(mock.writes().length, writesBefore, 'a refused complete writes nothing');
  // The Description updatesets create copied from the name is nobody's words, so completing over it asks nothing.
  const plain = `${RUN}-plain`, named = ['--expect-scope', 'global', '--expect-update-set', plain];
  assert.equal((await mock.run(['updatesets', 'create', '--name', plain, '--scope', 'global'], { profile: 'confirming' })).exit, 0);
  const unneeded = await mock.run(['updatesets', 'complete', plain], { profile: 'confirming' });
  assert.notEqual(unneeded.exit, 0);
  assert.doesNotMatch(unneeded.envelope.hint, /--yes/);
  const unasked = await mock.run(['updatesets', 'complete', plain, '--notes', 'Plain work', ...named], { profile: 'confirming' });
  assert.equal(unasked.exit, 0, unasked.stdout + unasked.stderr);
  assert.equal(unasked.envelope.data.description, `${plain}\n\n- Plain work`);
  const completed = await completeWith(['--notes', `Acceptance fixture ${RUN}`, '--yes'], { profile: 'confirming' });
  assert.equal(completed.exit, 0, completed.stdout + completed.stderr);
  assert.equal(completed.envelope.data.update_set, RUN);
  assert.equal(completed.envelope.data.sys_id, setId);
  assert.equal(completed.envelope.data.state, 'complete');
  assert.deepEqual([completed.envelope.context.mutation.user, completed.envelope.context.mutation.source], [undefined, 'named_update_set']);
  const completeCall = mock.requests.find(req => req.method === 'PUT' && req.pathname === `/api/now/table/sys_update_set/${setId}`);
  assert.equal(completeCall.json().state, 'complete');
  assert.match(completeCall.json().description, new RegExp(`- Acceptance fixture ${RUN}`));
  // Completing goes back to the set that was current before create, in a separate command and without a second write to that set.
  assert.deepEqual(completed.envelope.data.current_update_set, { name: context.update_set.name, sys_id: context.update_set.sys_id });
  assert.equal(completed.envelope.data.note, `"${context.update_set.name}" in global is current again, as it was before "${RUN}" was created.`);
  assert.equal((await mock.run(['updatesets', 'current'])).envelope.data.session.update_set_sys_id, context.update_set.sys_id);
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

  // Going back crosses applications: its application is selected too, even when completing already moved the session to that set.
  const APP = '3'.repeat(32), globalDefault = '4'.repeat(32);
  mock.add('sys_scope', { sys_id: APP, scope: 'x_promo', name: 'Promo' });
  mock.add('sys_update_set', { sys_id: globalDefault, name: 'Default', state: 'in progress', is_default: 'true', application: 'global' });
  for (const moves of [false, true]) {
    assert.equal((await mock.run(['updatesets', 'set', globalDefault])).exit, 0);
    const name = `${RUN} app ${moves}`;
    const inApp = await mock.run(['updatesets', 'create', '--name', name, '--scope', APP]);
    assert.equal(inApp.exit, 0, inApp.stdout + inApp.stderr);
    assert.deepEqual([mock.context.scope, Object.hasOwn(inApp.data, 'switch_back')], [APP, false]);
    movesTo = moves && globalDefault;
    const closed = await mock.run(['updatesets', 'complete', name, '--notes', 'Done', '--force', '--expect-scope', APP, '--expect-update-set', name]);
    movesTo = '';
    assert.equal(closed.exit, 0, closed.stdout + closed.stderr);
    assert.deepEqual([closed.data.current_update_set, closed.data.scope], [{ name: 'Default', sys_id: globalDefault }, { name: 'global', sys_id: 'global' }]);
    assert.match(closed.data.note, /^"Default" in global is current again.*It is a Default set, and changes made now are captured there\.$/);
    assert.deepEqual([mock.context.scope, mock.context.updateSet], ['global', globalDefault]);
  }
  assert.equal((await mock.run(['updatesets', 'set', context.update_set.sys_id])).exit, 0);

  // An earlier set that was closed since, or that the picker refuses, is not put back: the set still completes and says where the selection is.
  const fixtureSet = mock.table('sys_update_set').find(row => row.sys_id === context.update_set.sys_id);
  for (const [name, spoil, note] of [
    ['closed', () => { fixtureSet.state = 'complete'; }, new RegExp(`^"${RUN} closed" is complete but still your current update set, .*"${context.update_set.name}", current before it was created, is complete, so it was not put back\\.`)],
    ['refused', () => { refusePicker = true; }, new RegExp(`^"${RUN} refused" is complete but still your current update set, .*"${context.update_set.name}" was current before it was created but could not be selected again \\(.+\\): jsn updatesets set ${context.update_set.sys_id}\\. The selected scope may have changed`)],
  ]) {
    const next = (await mock.run(['updatesets', 'create', '--name', `${RUN} ${name}`, '--scope', 'global'])).envelope.data;
    spoil();
    const closing = await mock.run(['updatesets', 'complete', '--notes', 'Done', '--force', '--expect-scope', 'global', '--expect-update-set', `${RUN} ${name}`]);
    assert.equal(closing.exit, 0, closing.stdout + closing.stderr);
    assert.equal(closing.envelope.data.state, 'complete');
    assert.match(closing.envelope.data.note, note);
    assert.equal(Object.hasOwn(closing.envelope.data, 'current_update_set'), false);
    assert.equal(mock.context.updateSet, next.sys_id);
    fixtureSet.state = 'in progress'; refusePicker = false;
    assert.equal((await mock.run(['updatesets', 'set', context.update_set.sys_id])).exit, 0);
  }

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
  const MODEL_ID = 'e'.repeat(32);
  const ITEM = { sys_id: '1'.repeat(32), name: 'Standard Laptop' };
  const definition = { id: FLOW_ID, scope: 'global', flowCatalogVariableModelId: MODEL_ID };
  const lookupReply = { data: { availableList: [
    { id: '2'.repeat(32), name: 'optional_label', label: 'Optional Software', type: 'string', mandatory: false, readonly: false, children: [], table: 'item_option_new', attributes: {} },
    { id: '6'.repeat(32), name: 'typed_label', label: 'Older label', type: 'string', mandatory: false, readonly: false, children: [], table: 'item_option_new', attributes: { catalogType: '11' } },
    { id: '3'.repeat(32), name: 'acrobat', label: 'Adobe Acrobat', type: 'boolean', mandatory: true, readonly: false, children: [], table: 'item_option_new', attributes: { catalogType: '7', catalogTypeLabel: 'CheckBox' } },
    { id: '4'.repeat(32), name: 'devices', label: 'Devices', type: 'array.object', mandatory: false, readonly: false, children: [{ id: '5'.repeat(32), name: 'quantity', table: '' }], table: 'item_option_new_set', attributes: { child_type: 'object', child_name: 'devices' } },
  ] }, errorMessage: '', errorCode: 0 };
  let lookupStatus = 200, lookupFault = '';
  let statsCalls = [];
  let mock;
  const route = req => {
    if (req.method === 'GET' && req.pathname === '/api/now/table/sc_cat_item') return json({ result: [ITEM.name, ITEM.sys_id].some(value => req.query.endsWith(`=${value}`)) ? [ITEM] : [] });
    if (req.method === 'GET' && req.pathname === `/api/now/processflow/flow/${FLOW_ID}`) return json({ result: { data: definition } });
    if (req.method === 'POST' && req.pathname.endsWith('/service_get_catalog_variables')) {
      // The instance answers an empty 500 when the sys_id in the path is not a catalog item, and when a row on the item has no name.
      const status = req.pathname.includes(`/flow/${ITEM.sys_id}/`) ? lookupStatus : 500;
      return status === 200 ? json({ result: lookupReply }) : text(lookupFault, { status });
    }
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

  const lookup = item => mock.run(['flows', 'catalog-variables', RUN, '--catalog-item', item]);
  const styled = item => mock.run(['flows', 'catalog-variables', RUN, '--catalog-item', item, '--styled'], { json: false });
  const lookups = () => mock.requestsTo('POST', '/service_get_catalog_variables');
  const found = await lookup(ITEM.name);
  assert.equal(found.exit, 0, found.stdout + found.stderr);
  assert.equal(found.data.catalog_item, ITEM.sys_id);
  assert.deepEqual(found.data.variables.map(variable => variable.name), ['acrobat', 'devices']);
  assert.deepEqual(found.data.layout_rows, ['optional_label', 'typed_label'], 'a label holds no answer, so a step cannot select it');
  assert.equal(found.data.catalog_variables_input, `${'3'.repeat(32)}:item_option_new,${'4'.repeat(32)}:item_option_new_set`);
  assert.match((await styled(ITEM.sys_id)).stdout, /^2 catalog variable\(s\) on Standard Laptop; catalog_variables input: 3{32}:item_option_new,[^]*acrobat {2}boolean, mandatory {2}Adobe Acrobat\n[^]*Layout only, left out: optional_label, typed_label/);
  assert.deepEqual(lookups()[0].json(), { flow_catalog_model: MODEL_ID, includeMultiRowVariableSets: true, selectedVariables: '' });
  definition.flowCatalogVariableModelId = '';
  delete lookupReply.data.availableList[0].attributes;
  const scoped = await mock.run(['flows', 'catalog-variables', RUN, '--catalog-item', ITEM.sys_id, '--scope', '7'.repeat(32)]);
  assert.equal(scoped.data?.count, 3, 'a flow saved without a variable model reads the item; a row without attributes is listed');
  const scopes = [mock.requestsTo('GET', `/processflow/flow/${FLOW_ID}`), lookups()].map(calls => calls.at(-1).searchParams.get('sysparm_transaction_scope'));
  assert.deepEqual(scopes, ['global', '7'.repeat(32)], '--scope is for the lookup; the flow is read in its own scope');
  const sent = lookups().length, requests = mock.requests.length;
  assert.equal((await mock.run(['flows', 'catalog-variables', RUN])).exit, 2);
  assert.equal(mock.requests.length, requests, 'no catalog item, no request');
  const unknown = await lookup('9'.repeat(32));
  assert.equal(unknown.envelope.code, 'not_found', unknown.stdout);
  assert.match(unknown.envelope.error, /Catalog item/);
  delete definition.flowCatalogVariableModelId;
  assert.match((await lookup(ITEM.sys_id)).envelope.error, /without its flowCatalogVariableModelId/);
  assert.equal(lookups().length, sent, 'an unknown item or an unreadable flow is refused before the lookup');
  definition.flowCatalogVariableModelId = MODEL_ID;
  for (const reply of [{ data: {} }, { data: { availableList: [{ name: 'acrobat' }] } }, { data: { availableList: [] }, errorMessage: 'Not allowed' }]) {
    Object.assign(lookupReply, reply);
    assert.match((await lookup(ITEM.sys_id)).envelope.error, /no readable variable list/, `${JSON.stringify(reply)} is not an item without variables`);
  }
  Object.assign(lookupReply, { data: { availableList: [] }, errorMessage: '' });
  assert.match((await styled(ITEM.sys_id)).stdout, /^No variables were readable on Standard Laptop: the item has no active ones, or ACLs hide them/);
  lookupStatus = 500;
  const nameless = await lookup(ITEM.sys_id);
  assert.deepEqual([nameless.exit, nameless.envelope.code], [1, 'api_error']);
  assert.match(nameless.envelope.error, /1{32} \(status 500\).*a row on the item has no name/);
  assert.match(nameless.envelope.hint, /jsn catalogitems variables 1{32} --json.*each active one .*<sys_id>:item_option_new, and a multi-row set, not its columns, as <sys_id>:item_option_new_set/);
  lookupFault = '{"error":{"message":"Transaction cancelled","detail":"maximum execution time exceeded"}}';
  assert.match((await lookup(ITEM.sys_id)).envelope.error, /Transaction cancelled: maximum execution time exceeded/, 'a 500 that gives a reason keeps it');
  lookupStatus = 403;
  assert.equal((await lookup(ITEM.sys_id)).envelope.code, 'forbidden', 'only a 500 is put down to the item');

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
    if ((req.method === 'PATCH' || req.method === 'PUT') && req.pathname.startsWith(`/api/now/table/x_${RUN_SLUG}_record/`)) {
      const body = req.json() || {};
      if (body.state === 'blocked' && !guardFixed) {
        return failure(403, `Operation Failed: Operation against file 'x_${RUN_SLUG}_record' was aborted by Business Rule 'JSN Guard Rule ${RUN}^${'b'.repeat(32)}'\nBusiness Rule Stack:JSN Guard Rule ${RUN}`);
      }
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
      return json({ result: { test_status: 'success', test_name: 'JSN 1157 ATF synthetic' } });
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
    sys_atf_step: [1, 2, 3].map(order => ({ sys_id: String(order).repeat(32), test: TEST_ID, order: String(order), active: 'true', step_config: 'cfg', description: `step ${order}` })),
    sys_variable_value: [{ sys_id: 'v1', document: 'sys_atf_step', document_key: '1'.repeat(32), variable: { element: 'user', internal_type: 'string' }, 'variable.element': 'user', 'variable.internal_type': 'string', value: 'jsn_atf', order: '1' }],
    sys_atf_test_result: [{ sys_id: RESULT_ID, test: TEST_ID, status: 'success', start_time: '2026-12-17 00:00:00', end_time: '2026-12-17 00:00:01' }],
    sys_atf_test_result_step: [1, 2, 3].map(order => ({ sys_id: `s${order}`, test_result: RESULT_ID, order: String(order), step: 'cfg', status: 'success', summary: '', output: '', start_time: '2026-12-17 00:00:00', end_time: '2026-12-17 00:00:01' })),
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
  assert.equal(steps.envelope.data.steps.count, 3);
  assert.equal(steps.envelope.data.steps.records[0].inputs[0].name, 'user');
  const ran = await mock.run(['atf', 'run', TEST_ID, '--force', '--timeout', '120']);
  assert.equal(ran.exit, 0, ran.stdout + ran.stderr);
  assert.equal(ran.envelope.data.status, 'success');
  const result = await mock.run(['atf', 'results', RESULT_ID, '--logs']);
  assert.equal(result.exit, 0, result.stdout + result.stderr);
  assert.equal(result.envelope.data.result_record.status, 'success');
  assert.deepEqual(result.envelope.data.steps.records.map(step => step.status), ['success', 'success', 'success']);

  // Diagnostics: rejecting include/rule, failure with zero persisted change, read-only evidence, known fix retry.
  const guardClass = `JSNGuard_${RUN_SLUG}`;
  assert.equal((await mock.run(['includes', 'list', '--query', `name=${guardClass}`, '--limit', '1'])).envelope.data.count, 0);
  const rejectScript = fs.readFileSync(path.join(SCRIPT_DIR, 'include.yaml'), 'utf8').replace(/\r\n/g, '\n').split('script: |\n')[1].replaceAll('${run.slug}', RUN_SLUG);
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
  assert.equal(rejected.envelope.code, 'forbidden');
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
    ['c-upd', 'Record Update', [['table', 'true'], ['record_id', 'true'], ['field_values', 'true'], ['enforce_security', 'false'], ['assert_type', 'false']]],
    ['c-val', 'Record Validation', [['table', 'true'], ['record_id', 'true'], ['field_values', 'false'], ['enforce_security', 'false'], ['assert_type', 'false']]],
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
    .replaceAll('${atf_user_id}', 'a'.repeat(32))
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

test('diagnostics-rejection-fix scenario: rejection, JSN evidence, known fix, same change succeeds and exact cleanup', async t => {
  const APP_ID = '1'.repeat(32), SET_ID = '2'.repeat(32), GLOBAL_SET_ID = 'c'.repeat(32), ROLE_ID = '3'.repeat(32);
  const INCLUDE_ID = '7'.repeat(32), RULE_ID = '8'.repeat(32), PROGRESS_ID = '6'.repeat(32);
  const SCENARIO = path.join(REPO, '.github/scripts/acceptance/yaml-demo/diagnostics-rejection-fix/scenario.yaml');
  const SCRIPT_DIR = path.join(REPO, '.github/scripts/acceptance/yaml-demo/diagnostics-rejection-fix/assets');
  assert.ok(fs.existsSync(SCENARIO), 'diagnostics rejection/fix scenario exists');
  const includeTemplate = fs.readFileSync(path.join(SCRIPT_DIR, 'include.yaml'), 'utf8').replaceAll('${run.name}', RUN).replaceAll('${run.slug}', RUN_SLUG).replaceAll('${run.short}', RUN_SLUG).replaceAll('${app_id}', APP_ID);
  const includeAsset = yaml.load(includeTemplate);
  const ruleAsset = yaml.load(fs.readFileSync(path.join(SCRIPT_DIR, 'rule.yaml'), 'utf8').replaceAll('${run.name}', RUN).replaceAll('${run.slug}', RUN_SLUG).replaceAll('${table_name}', `x_${RUN_SLUG}_record`).replaceAll('${app_id}', APP_ID));
  const allowTemplate = fs.readFileSync(path.join(SCRIPT_DIR, 'guard-allow.js.template'), 'utf8');
  assert.match(includeAsset.script, /setAbortAction\(true\)/);
  assert.match(ruleAsset.script, new RegExp(`JSNGuard_${RUN_SLUG}`));
  assert.match(allowTemplate, /return true/);

  let mock, guardFixed = false, createSeq = 0;
  const tableName = `x_${RUN_SLUG}_record`;
  const route = req => {
    const table = req.pathname.split('/').pop();
    if (req.method === 'GET' && req.pathname === '/api/now/table/sys_db_object' && req.searchParams.get('sysparm_query') === `name=${tableName}`) {
      const rows = mock.table('sys_db_object').filter(row => row.name === tableName);
      return json({ result: rows }, { headers: { 'X-Total-Count': String(rows.length) } });
    }
    if (req.method === 'GET' && req.pathname === '/api/now/stats/sys_dictionary') {
      const count = mock.table('sys_dictionary').filter(row => row.name === tableName).length;
      return json({ result: { stats: { count } } });
    }
    if (req.method === 'GET' && req.pathname === '/api/now/stats/sys_update_xml') {
      const match = String(req.searchParams.get('sysparm_query') || '').match(/^update_set=([0-9a-f]{32})/);
      const count = mock.table('sys_update_xml').filter(row => !match || row.update_set === match[1]).length;
      return json({ result: { stats: { count } } });
    }
    if (req.method === 'POST' && req.pathname === '/api/now/table/sys_app') {
      const created = { ...(req.json() || {}), sys_id: APP_ID };
      mock.add('sys_app', created);
      mock.add('sys_scope', { sys_id: APP_ID, scope: created.scope, name: created.name });
      return json({ result: created }, { status: 201 });
    }
    if (req.method === 'POST' && req.pathname === '/api/now/table/sys_update_set') {
      const body = req.json() || {};
      const global = String(body.name || '').includes('global set');
      const created = { ...body, sys_id: global ? GLOBAL_SET_ID : SET_ID, state: 'in progress', application: global ? 'global' : APP_ID };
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
    if ((req.method === 'PATCH' || req.method === 'PUT') && req.pathname.startsWith(`/api/now/table/${tableName}/`)) {
      const body = req.json() || {};
      if (body.state === 'blocked' && !guardFixed) {
        return failure(403, `Operation Failed: Operation against file '${tableName}' was aborted by Business Rule 'JSN Guard Rule ${RUN}^${'b'.repeat(32)}'\nBusiness Rule Stack:JSN Guard Rule ${RUN}`);
      }
      return undefined;
    }
    if (req.method === 'POST' && req.pathname === '/xmlhttp.do') {
      return { status: 200, body: `<?xml version="1.0"?><xml answer="${PROGRESS_ID}"/>`, headers: { 'content-type': 'application/xml' } };
    }
    if (req.method === 'GET' && req.pathname === `/api/now/table/sys_execution_tracker/${PROGRESS_ID}`) {
      for (const tableNameToClear of ['sys_app', 'sys_scope', 'sys_db_object', 'sys_dictionary', 'sys_choice', 'sys_user_role']) {
        const rows = mock.table(tableNameToClear);
        for (let i = rows.length - 1; i >= 0; i--) {
          if (rows[i].sys_id === APP_ID || rows[i].name === tableName || String(rows[i].name || '').startsWith(`x_${RUN_SLUG}`)) rows.splice(i, 1);
        }
      }
      return json({ result: { sys_id: PROGRESS_ID, state: 'successful', message: 'Deleted' } });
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
      { sys_id: 'd5', name: 'sys_update_xml', super_class: '', is_extendable: 'true' },
    ],
    sys_dictionary: [
      { sys_id: 'x1', name: 'sys_db_object', element: 'name', super_class: '' },
      { sys_id: 'x2', name: 'sys_update_xml', element: 'update_set', internal_type: 'reference', reference: 'sys_update_set', super_class: '' },
    ],
    sys_security_acl: ['create', 'read', 'write', 'delete'].map((op, i) => ({ sys_id: `a${i}`, name: tableName, type: 'record', operation: op, active: 'true' })),
    sys_security_acl_role: ['create', 'read', 'write', 'delete'].map((op, i) => ({ sys_id: `ar${i}`, sys_security_acl: `a${i}`, sys_user_role: ROLE_ID })),
    syslog: [{ sys_id: 'l1', message: 'JSN synthetic guard rejected state=blocked', level: '2', source: `JSNGuard_${RUN_SLUG}`, sys_created_on: '2026-12-17 00:00:00' }],
    sys_update_xml: [{ sys_id: 'u1', update_set: SET_ID }, { sys_id: 'u2', update_set: GLOBAL_SET_ID }],
  };
  mock = await createYamlWorkflowMock(t, { route, tables });
  const validation = spawnSync(process.execPath, [path.join(REPO, '.github/scripts/acceptance/yaml-demo/run.mjs'), SCENARIO, '--validate'], { cwd: REPO, encoding: 'utf8', timeout: 20000 });
  assert.equal(validation.status, 0, validation.stderr || validation.stdout);
  const validated = JSON.parse(validation.stdout);
  assert.equal(validated.valid, true);
  assert.equal(validated.cases, 1);

  // Setup: context, absence checks, owned app/table and readbacks before the diagnostic case.
  const context = await mock.run(['scopes', 'current']);
  assert.equal(context.exit, 0, context.stderr || context.stdout);
  assert.equal(context.envelope.data.user, 'fixture');
  assert.equal((await mock.run(['scopes', 'list', '--query', `scope=x_${RUN_SLUG}`, '--limit', '2'])).envelope.data.count, 0);
  assert.equal((await mock.run(['includes', 'list', '--query', `name=JSNGuard_${RUN_SLUG}`, '--limit', '1'])).envelope.data.count, 0);
  assert.equal((await mock.run(['rules', 'list', '--query', `name=JSN Guard Rule ${RUN}`, '--limit', '1'])).envelope.data.count, 0);
  const globalSet = await mock.run(['updatesets', 'create', '--name', `${RUN} global set`, '--description', `Diagnostics fixture ${RUN}`]);
  assert.equal(globalSet.exit, 0, globalSet.stdout + globalSet.stderr);
  assert.equal(globalSet.envelope.data.sys_id, GLOBAL_SET_ID);
  assert.equal(globalSet.envelope.data.state, 'in progress');
  const globalSelected = await mock.run(['scopes', 'current']);
  assert.equal(globalSelected.envelope.data.scope, 'global');
  assert.equal(globalSelected.envelope.data.update_set.sys_id, GLOBAL_SET_ID);
  assert.equal(globalSelected.envelope.data.update_set.name, `${RUN} global set`);
  assert.equal(globalSelected.envelope.data.writes_ready, true);
  const app = await mock.run(['scopes', 'create', '--name', `JSN 1325 Diagnostics ${RUN}`, '--scope', `x_${RUN_SLUG}`, '--expect-scope', 'global', '--expect-update-set', `${RUN} global set`]);
  assert.equal(app.exit, 0, app.stdout + app.stderr);
  assert.equal(app.envelope.data.sys_id, APP_ID);
  assert.equal(app.envelope.data.scope, `x_${RUN_SLUG}`);
  assert.equal((await mock.run(['records', 'get', '--table', 'sys_app', '--sys-id', APP_ID, '--display-values', 'raw'])).envelope.data.scope, `x_${RUN_SLUG}`);
  assert.equal((await mock.run(['scopes', 'set', APP_ID])).exit, 0);
  const appSet = await mock.run(['updatesets', 'create', '--name', `${RUN} set`, '--description', `Diagnostics fixture ${RUN}`, '--scope', APP_ID]);
  assert.equal(appSet.exit, 0, appSet.stdout + appSet.stderr);
  assert.equal(appSet.envelope.data.sys_id, SET_ID);
  const selected = await mock.run(['scopes', 'current']);
  assert.equal(selected.envelope.data.scope, `x_${RUN_SLUG}`);
  assert.equal(selected.envelope.data.scope_sys_id, APP_ID);
  assert.equal(selected.envelope.data.update_set.sys_id, SET_ID);
  assert.equal(selected.envelope.data.writes_ready, true);
  assert.equal((await mock.run(['records', 'list', '--table', 'sys_db_object', '--query', `name=${tableName}`, '--limit', '1'])).envelope.data.count, 0);
  const tableDoc = yaml.load(fs.readFileSync(path.join(SCRIPT_DIR, 'table.yaml'), 'utf8').replaceAll('${run.short}', RUN_SLUG));
  const table = await mock.run(['tables', 'create', '--data', JSON.stringify(tableDoc), '--role', `x_${RUN_SLUG}.user`, '--expect-scope', APP_ID, '--expect-update-set', `${RUN} set`]);
  assert.equal(table.exit, 0, table.stdout + table.stderr);
  assert.equal(table.envelope.data.verified, true);
  assert.equal(table.envelope.data.role.sys_id, ROLE_ID);
  assert.equal(table.envelope.data.name, tableName);
  const tableReadback = await mock.run(['tables', 'show', tableName, '--display-values', 'raw']);
  assert.equal(tableReadback.exit, 0, tableReadback.stdout + tableReadback.stderr);
  assert.equal(tableReadback.envelope.data.name, tableName);

  // Diagnostics: deliberate rejection, zero persisted change, JSN evidence, known fix and retry.
  const guardClass = `JSNGuard_${RUN_SLUG}`;
  const include = await mock.run(['includes', 'create', '--data', JSON.stringify({
    name: guardClass, api_name: `x_${RUN_SLUG}.${guardClass}`, description: `Synthetic diagnostic fixture ${RUN}`,
    active: 'true', client_callable: 'false', sys_scope: APP_ID, script: includeAsset.script,
  }), '--expect-scope', APP_ID, '--expect-update-set', `${RUN} set`]);
  assert.equal(include.exit, 0, include.stdout + include.stderr);
  assert.equal(include.envelope.data.sys_id, INCLUDE_ID);
  assert.equal(include.envelope.data.name, guardClass);
  const includeSearch = await mock.run(['includes', 'list', '--query', `name=${guardClass}`, '--columns', 'sys_id,name,api_name,active', '--limit', '1', '--display-values', 'raw']);
  assert.equal(includeSearch.envelope.data.count, 1);
  assert.equal(includeSearch.envelope.data.records[0].sys_id, INCLUDE_ID);
  const rule = await mock.run(['rules', 'create', '--data', JSON.stringify({
    name: `JSN Guard Rule ${RUN}`, collection: tableName, when: 'before', active: 'true',
    action_insert: 'false', action_update: 'true', action_delete: 'false', order: '100',
    filter_condition: 'state=blocked', sys_scope: APP_ID, script: ruleAsset.script,
  }), '--expect-scope', APP_ID, '--expect-update-set', `${RUN} set`]);
  assert.equal(rule.exit, 0, rule.stdout + rule.stderr);
  assert.equal(rule.envelope.data.sys_id, RULE_ID);
  assert.equal(rule.envelope.data.name, `JSN Guard Rule ${RUN}`);
  assert.equal(rule.envelope.data.collection, tableName);
  assert.equal(rule.envelope.data.when, 'before');
  const diag = await mock.run(['records', 'create', '--table', tableName, '--data', '{"state":"new","status":"pending"}']);
  assert.equal(diag.exit, 0, diag.stdout + diag.stderr);
  const diagId = diag.envelope.data.sys_id;
  assert.equal(diag.envelope.data.state, 'new');
  const rejected = await mock.run(['records', 'update', '--table', tableName, '--sys-id', diagId, '--data', '{"state":"blocked","status":"should-not-persist"}']);
  assert.equal(rejected.exit, 1, rejected.stdout);
  assert.equal(rejected.envelope.ok, false);
  assert.equal(rejected.envelope.code, 'forbidden');
  assert.match(rejected.envelope.error, /aborted by Business Rule/);
  const unchanged = await mock.run(['records', 'get', '--table', tableName, '--sys-id', diagId, '--display-values', 'raw']);
  assert.equal(unchanged.envelope.data.state, 'new');
  assert.equal(unchanged.envelope.data.status, 'pending');
  const inspected = await mock.run(['records', 'inspect', tableName, diagId]);
  assert.equal(inspected.exit, 0, inspected.stdout + inspected.stderr);
  assert.equal(inspected.envelope.data.table, tableName);
  assert.equal(inspected.envelope.data.sys_id, diagId);
  assert.equal(inspected.envelope.data.businessRules[0].name, `JSN Guard Rule ${RUN}`);
  assert.deepEqual(inspected.envelope.data.flows, []);
  const searched = await mock.run(['rules', 'list', '--query', `collection=${tableName}^active=true`, '--columns', 'sys_id,name,collection,when', '--limit', '5', '--display-values', 'raw']);
  assert.equal(searched.exit, 0, searched.stdout + searched.stderr);
  assert.equal(searched.envelope.data.count, 1);
  assert.equal(searched.envelope.data.records[0].sys_id, RULE_ID);
  assert.equal(searched.envelope.data.records[0].name, `JSN Guard Rule ${RUN}`);
  assert.equal(searched.envelope.data.records[0].when, 'before');
  const rejectionLog = await mock.run(['logs', 'list', '--since', '30m', '--query', 'messageSTARTSWITHJSN synthetic guard rejected state=blocked', '--columns', 'sys_created_on,level,source,message', '--limit', '1']);
  assert.equal(rejectionLog.exit, 0, rejectionLog.stdout + rejectionLog.stderr);
  assert.equal(rejectionLog.envelope.data.table, 'syslog');
  assert.equal(rejectionLog.envelope.data.count, 1);
  const shownInclude = await mock.run(['includes', 'show', INCLUDE_ID, '--display-values', 'raw']);
  assert.equal(shownInclude.exit, 0, shownInclude.stdout + shownInclude.stderr);
  assert.equal(shownInclude.envelope.data.sys_id, INCLUDE_ID);
  assert.equal(shownInclude.envelope.data.name, guardClass);
  const allowPath = path.join(mock.directory, 'guard-allow.js');
  fs.writeFileSync(allowPath, allowTemplate.replaceAll('${run.slug}', RUN_SLUG));
  const fixed = await mock.run(['includes', 'update', INCLUDE_ID, '--script-file', allowPath, '--expect-scope', APP_ID, '--expect-update-set', `${RUN} set`]);
  assert.equal(fixed.exit, 0, fixed.stdout + fixed.stderr);
  assert.equal(fixed.envelope.data.sys_id, INCLUDE_ID);
  assert.equal(fixed.envelope.data.name, guardClass);
  assert.equal(guardFixed, true);
  const allowed = await mock.run(['records', 'update', '--table', tableName, '--sys-id', diagId, '--data', '{"state":"blocked","status":"fixed"}']);
  assert.equal(allowed.exit, 0, allowed.stdout + allowed.stderr);
  assert.equal(allowed.envelope.data.state, 'blocked');
  assert.equal(allowed.envelope.data.status, 'fixed');
  const fixedRead = await mock.run(['records', 'get', '--table', tableName, '--sys-id', diagId, '--display-values', 'raw']);
  assert.equal(fixedRead.envelope.data.state, 'blocked');
  assert.equal(fixedRead.envelope.data.status, 'fixed');

  // Cleanup: exact IDs, supported native uninstall, owned capture rows/sets, and context restore.
  assert.equal((await mock.run(['scopes', 'set', APP_ID])).exit, 0);
  assert.equal((await mock.run(['updatesets', 'set', SET_ID])).exit, 0);
  const deletedRecord = await mock.run(['records', 'delete', '--table', tableName, '--sys-id', diagId, '--force']);
  assert.equal(deletedRecord.exit, 0, deletedRecord.stdout + deletedRecord.stderr);
  assert.equal(deletedRecord.envelope.data.message, 'Record deleted');
  assert.equal((await mock.run(['records', 'list', '--table', tableName, '--query', `sys_id=${diagId}`, '--limit', '1'])).envelope.data.count, 0);
  const deletedRule = await mock.run(['rules', 'delete', RULE_ID, '--force', '--expect-scope', APP_ID, '--expect-update-set', `${RUN} set`]);
  assert.equal(deletedRule.exit, 0, deletedRule.stdout + deletedRule.stderr);
  assert.equal(deletedRule.envelope.data.deleted, true);
  assert.equal((await mock.run(['rules', 'list', '--query', `sys_id=${RULE_ID}`, '--limit', '1'])).envelope.data.count, 0);
  const deletedInclude = await mock.run(['includes', 'delete', INCLUDE_ID, '--force', '--expect-scope', APP_ID, '--expect-update-set', `${RUN} set`]);
  assert.equal(deletedInclude.exit, 0, deletedInclude.stdout + deletedInclude.stderr);
  assert.equal(deletedInclude.envelope.data.deleted, true);
  assert.equal((await mock.run(['includes', 'list', '--query', `sys_id=${INCLUDE_ID}`, '--limit', '1'])).envelope.data.count, 0);
  const uninstalled = await mock.run(['app', 'uninstall', APP_ID, '--yes', '--wait', '300']);
  assert.equal(uninstalled.exit, 0, uninstalled.stdout + uninstalled.stderr);
  assert.equal(uninstalled.envelope.data.uninstalled, true);
  assert.equal(uninstalled.envelope.data.written_to_instance, true);
  assert.equal(uninstalled.envelope.data.readback.sys_app, 'absent');
  assert.equal(uninstalled.envelope.data.readback.sys_scope, 'absent');
  assert.equal((await mock.run(['scopes', 'set', context.envelope.data.scope_sys_id])).exit, 0);
  assert.equal((await mock.run(['updatesets', 'set', context.envelope.data.update_set.sys_id])).exit, 0);
  const restored = await mock.run(['scopes', 'current']);
  assert.equal(restored.envelope.data.scope, context.envelope.data.scope);
  assert.equal(restored.envelope.data.scope_sys_id, context.envelope.data.scope_sys_id);
  assert.equal(restored.envelope.data.update_set.sys_id, context.envelope.data.update_set.sys_id);
  assert.equal(restored.envelope.data.update_set.name, context.envelope.data.update_set.name);
  assert.equal(restored.envelope.data.user, context.envelope.data.user);
  assert.equal((await mock.run(['records', 'list', '--table', 'sys_app', '--query', `sys_id=${APP_ID}^ORscope=x_${RUN_SLUG}`, '--limit', '1'])).envelope.data.count, 0);
  assert.equal((await mock.run(['records', 'list', '--table', 'sys_db_object', '--query', `name=${tableName}`, '--limit', '1'])).envelope.data.count, 0);
  const appXmlCount = await mock.run(['records', 'list', '--table', 'sys_update_xml', '--query', `update_set=${SET_ID}`, '--columns', 'sys_id', '--limit', '1']);
  assert.equal(appXmlCount.envelope.data.pagination.total, 1);
  const deletedAppXml = await mock.run(['records', 'delete-many', '--table', 'sys_update_xml', '--query', `update_set=${SET_ID}`, '--expect-count', '1', '--yes']);
  assert.equal(deletedAppXml.exit, 0, deletedAppXml.stdout + deletedAppXml.stderr);
  const deletedAppSet = await mock.run(['records', 'delete', '--table', 'sys_update_set', '--sys-id', SET_ID, '--force']);
  assert.equal(deletedAppSet.exit, 0, deletedAppSet.stdout + deletedAppSet.stderr);
  assert.equal(deletedAppSet.envelope.data.message, 'Record deleted');
  assert.equal((await mock.run(['records', 'list', '--table', 'sys_update_set', '--query', `sys_id=${SET_ID}`, '--limit', '1'])).envelope.data.count, 0);
  const globalXmlCount = await mock.run(['records', 'list', '--table', 'sys_update_xml', '--query', `update_set=${GLOBAL_SET_ID}`, '--columns', 'sys_id', '--limit', '1']);
  assert.equal(globalXmlCount.envelope.data.pagination.total, 1);
  const deletedGlobalXml = await mock.run(['records', 'delete-many', '--table', 'sys_update_xml', '--query', `update_set=${GLOBAL_SET_ID}`, '--expect-count', '1', '--yes']);
  assert.equal(deletedGlobalXml.exit, 0, deletedGlobalXml.stdout + deletedGlobalXml.stderr);
  const deletedGlobalSet = await mock.run(['records', 'delete', '--table', 'sys_update_set', '--sys-id', GLOBAL_SET_ID, '--force']);
  assert.equal(deletedGlobalSet.exit, 0, deletedGlobalSet.stdout + deletedGlobalSet.stderr);
  assert.equal(deletedGlobalSet.envelope.data.message, 'Record deleted');
  assert.equal((await mock.run(['records', 'list', '--table', 'sys_update_set', '--query', `sys_id=${GLOBAL_SET_ID}`, '--limit', '1'])).envelope.data.count, 0);
});

test('diagnostics acceptance offline: read-only and provider-denied writes change nothing', async t => {
  const APP_ID = '1'.repeat(32);
  const SCRIPT_DIR = path.join(REPO, '.github/scripts/acceptance/yaml-demo/diagnostics-rejection-fix/assets');
  const includeAsset = yaml.load(fs.readFileSync(path.join(SCRIPT_DIR, 'include.yaml'), 'utf8')
    .replaceAll('${run.name}', RUN).replaceAll('${run.slug}', RUN_SLUG).replaceAll('${run.short}', RUN_SLUG).replaceAll('${app_id}', APP_ID));
  const payload = JSON.stringify({
    name: `JSNGuard_${RUN_SLUG}`, api_name: `x_${RUN_SLUG}.JSNGuard_${RUN_SLUG}`,
    active: 'true', client_callable: 'false', sys_scope: APP_ID, script: includeAsset.script,
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsn-diagnostics-readonly-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configDir = path.join(dir, 'servicenow');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({
    default_profile: 'fixture',
    profiles: { fixture: { instance_url: 'http://127.0.0.1:9', auth_method: 'basic', username: 'fixture', skip_confirmations: true, read_only: true } },
  }));
  const refused = spawnSync(process.execPath, [
    path.join(REPO, 'cli/bin/jsn.js'), '--profile', 'fixture', 'includes', 'create',
    '--data', payload, '--expect-scope', APP_ID, '--expect-update-set', 'Fixture Set', '--json',
  ], {
    cwd: REPO, encoding: 'utf8', timeout: 20000,
    env: { ...process.env, HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: path.join(dir, 'cache'), JSN_NO_VERSION_CHECK: '1', JSN_NO_SKILL_CHECK: '1', JSN_NO_SESSION_CACHE: '1' },
  });
  assert.equal(refused.status, 1, refused.stderr || refused.stdout);
  assert.equal(JSON.parse(refused.stdout).code, 'read_only');
  // The unreachable instance URL proves the guard refused before any network/write request.

  const route = req => (req.method === 'POST' && req.pathname === '/api/now/table/sys_script_include')
    ? failure(403, 'Insufficient rights to create sys_script_include') : undefined;
  const mock = await createYamlWorkflowMock(t, {
    route, context: { scope: APP_ID, scopeName: `x_${RUN_SLUG}` }, tables: { sys_script_include: [] },
  });
  const before = mock.writes().length;
  const denied = await mock.run(['includes', 'create', '--data', payload, '--expect-scope', APP_ID, '--expect-update-set', 'Fixture Set']);
  assert.notEqual(denied.exit, 0, denied.stdout);
  assert.equal(denied.envelope.ok, false);
  assert.equal(denied.envelope.code, 'forbidden');
  assert.equal(mock.table('sys_script_include').length, 0);
  assert.deepEqual(mock.writes().slice(before).map(req => `${req.method} ${req.pathname}`), ['POST /api/now/table/sys_script_include']);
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
