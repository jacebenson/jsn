// jsn access-analyzer check: can this user create, read, write or delete here, and what stops
// them? Three sources: the Access Analyzer's live ACL evaluation (a background script that saves
// nothing), the active before-query business rules on the table and its parents (the b4rules
// filter), and a read of the record as that user. Nothing missing or malformed reads as allowed.
// Without --record the analyzer answers for the table, and there is no record to read.
// --with-role asks the analyzer about that role on its own: no documented call adds a
// role to a user (the Access Simulator is a page), so the answer is never worded as that.
import { AppError, CodeAPI, errNotFound, errNotFoundHint, errUsage, errUsageHint } from './errors.js';
import { findUser } from './impersonation.js';
import { isSysId, resolveRecord, unwrapSysId } from './resolve-record.js';

const OPERATIONS = ['create', 'read', 'write', 'delete'];
const ACL_RESULTS = ['passed', 'blocked', 'skipped', 'undefined'];
const MARK = 'JSN_ACCESS_CHECK:';
const RULE_LIMIT = 50;
// The Access Analyzer application's own id, from its ServiceNow Store listing
// (source_app_id for scope sn_access_analyzer); the same id App Manager uses.
const ANALYZER_APP_ID = '21d5e77677171110638cfe21fe5a993c';
const malformed = () => new AppError(CodeAPI, 'The access evaluation returned no readable result.');
const TABLE_LEVEL_NOTE = 'No --record was given, so this is a table-level answer: the analyzer checks roles and security attributes, not ACL conditions or scripts, so a user can be allowed here and still be refused a record. Give --record to check those too.';
const NOT_EVALUATED_NOTE = 'For an admin the analyzer evaluates no ACL at table level and answers "allowed", even where an ACL with the admin override off refuses them. jsn reports that as not known; give --record for an answer that evaluates the ACLs.';
const ROLE_NOTE = 'The analyzer evaluated the role on its own, not the user with the role added; an ACL condition or script that looks at the user can answer differently.';

const isName = value => Boolean(value) && !/^-|[\^\p{Cc}]/u.test(value);

// `check` can ask about a table as a whole; `run` always needs a record. An empty --record is
// refused rather than read as "no record": it is usually a shell variable that was not set.
export function parseCheckOptions({ user, table, record, operations, withRole }, { recordOptional = false } = {}) {
  const name = typeof user === 'string' ? user.trim() : '';
  if (!isName(name)) throw errUsage('--user must be a user_name or sys_id.');
  if (typeof table !== 'string' || !/^[a-z0-9_]{1,80}$/.test(table)) throw errUsage('--table must be a table name, such as incident.');
  const whole = recordOptional && record === undefined;
  if (!whole && !isSysId(record)) throw errUsage('--record must be the record\'s 32-character sys_id.');
  const ops = [...new Set(String(operations ?? (whole ? 'create,read,write,delete' : 'read,write,delete')).split(',').map(op => op.trim().toLowerCase()))];
  if (ops.some(op => !OPERATIONS.includes(op))) throw errUsage('--operations takes create, read, write and delete, separated by commas.');
  const role = withRole === undefined ? '' : String(withRole).trim();
  if (withRole !== undefined && (!isName(role) || /[\\^=<>~!*,]/.test(role))) throw errUsage('--with-role must be one role name or sys_id.');
  return { user: name, table, record: whole ? '' : record.toLowerCase(), operations: ops, role };
}

// Inputs are validated above (table [a-z0-9_], record, user and role hex), so they are safe inside quotes.
// The analyzer's answer embeds HTML, which script output strips, so only the fields used are printed.
// Array.isArray, not a truth test: an empty array is false in the instance's global-scope engine.
function evaluationScript(userSysId, roleSysId, { table, record, operations }) {
  return `(function () {
  var out = {}, gr = new GlideRecord('${table}');
  if (!gr.isValid()) out.missing = 'table';
  ${record ? `else if (!gr.get('${record}')) out.missing = 'record';\n  ` : ''}else if (typeof sn_access_analyzer == 'undefined' || !sn_access_analyzer.CrossScopeGetDebugLogsAPI) out.missing = 'analyzer';
  else {
    var h = new TableUtils('${table}').getTables(); out.tables = [];
    for (var i = 0; i < h.size(); i++) out.tables.push(String(h.get(i)));
    evaluate(out, '${userSysId}', 'User');${roleSysId ? `
    out.role = {};
    try { evaluate(out.role, '${roleSysId}', 'Role'); } catch (e) { out.role = { thrown: String(e).replace(/[<>]/g, ' ') }; }` : ''}
  }
  function evaluate(into, entitySysId, entityType) {
    var r = JSON.parse(new sn_access_analyzer.CrossScopeGetDebugLogsAPI().getDebugLogs({ entitySysId: entitySysId, entityType: entityType,
      targetResource: 'record', targetName: '${table}', targetRecord: '${record}', targetOperations: ${JSON.stringify(operations)}, shouldPersistResult: false }));
    into.error = r.error; into.errorMessage = r.errorMessage; into.ops = {};
    for (var op in r.securityDebug) {
      var d = r.securityDebug[op], results = [], rules = [], acls = [];
      (d.debugLogs || []).forEach(function (l) {
        if (l.logType == 'BusinessRuleInfo') rules.push(String(l.sysId));
        if (l.logType == 'SecurityRulesInfo') results.push(String(l.returnCodeDisplayValue));
        if (l.logType == 'SecurityRulesInfo') (l.acls || []).forEach(function (a) {
          acls.push({ sys_id: a.sysId, path: a.path, decision_type: a.aclDecisionType, roles: a.roles, checks: { applies_to: a.appliesToConditionResult,
            roles: a.rolesResult, condition: a.conditionResult, script: a.scriptResult, security_attribute: a.securityAttributeResult,
            reference: a.controlledByReference && a.controlledByReference.evalResult } });
        });
      });
      into.ops[op] = { status: d.status, results: results, rules: rules, acls: acls, empty_log: Array.isArray(d.debugLogs) && d.debugLogs.length === 0 };
    }
  }
  gs.print('${MARK}' + JSON.stringify(out));
})();`;
}

function aclResult(checks) {
  if (checks.applies_to === 'FALSE') return { result: 'not_applicable', failed_checks: [] };
  const failed = Object.keys(checks).filter(key => checks[key] === 'FALSE');
  if (failed.length) return { result: 'failed', failed_checks: failed };
  return { result: Object.values(checks).includes('TRUE') ? 'passed' : 'not_evaluated', failed_checks: [] };
}

// One evaluation's answer per operation; anything missing or unreadable throws.
// For a table, the analyzer answers an admin "allowed" with an empty log, even where an ACL with the admin override off refuses them (seen live on 6.2.1), so that answer is not repeated.
function readOperations(answer, names, record) {
  return names.map(op => {
    const d = answer.ops?.[op];
    if (!d || typeof d.status !== 'boolean' || !Array.isArray(d.acls) || !Array.isArray(d.rules)) throw malformed();
    if (!record && d.empty_log === true) return { operation: op, allowed: null, acl_result: 'not_evaluated', acls: [] };
    const results = Array.isArray(d.results) ? d.results.map(result => String(result).toLowerCase()) : [];
    if (!results.length || results.some(result => !ACL_RESULTS.includes(result))) throw malformed();
    if (d.acls.some(acl => !acl || !isSysId(acl.sys_id) || !acl.checks || typeof acl.checks !== 'object')) throw malformed();
    // Any block decides; passed needs every entry passed; otherwise the analyzer left the ACLs undecided.
    const aclState = results.includes('blocked') ? 'blocked' : results.find(result => result !== 'passed') || 'passed';
    return { operation: op, allowed: d.status, acl_result: aclState, acls: d.acls.map(acl => ({ ...acl, ...aclResult(acl.checks) })) };
  });
}

const operationState = op => ({ blocked: 'blocked by ACL', passed: op.allowed ? 'allowed' : 'denied by the analyzer, though no ACL blocks it', not_evaluated: 'not known (the analyzer evaluated no ACL)' }[op.acl_result]
  ?? `${op.allowed ? 'allowed' : 'denied'} by the analyzer, ACL check ${op.acl_result}`);
const notKnown = operations => Boolean(operations?.some(op => op.allowed === null));
// Some of what was asked has no answer, for the user or the role: the command exits 1.
export const unanswered = data => notKnown(data.operations) || Boolean(data.with_role) && (!data.with_role.evaluated || notKnown(data.with_role.operations));
const stateList = operations => operations.map(op => `${op.operation} ${operationState(op)}`).join('; ');

// The analyzer's overall status also counts query rules, so ACL claims rest on its ACL result alone.
function verdict(name, operations, read, rules) {
  const acl = operations.find(op => op.operation === 'read');
  if (!acl) return { returned: `A read as ${name} returns this record.`, not_returned: `A read as ${name} does not return this record.`, refused: `The instance refused a read as ${name}.` }[read];
  if (acl.acl_result === 'blocked') return read === 'returned' ? `ACLs block ${name} from reading this record, yet a read as ${name} returned it.` : `ACLs block ${name} from reading this record.`;
  if (read === 'returned') return `${name} can read this record.`;
  if (acl.acl_result !== 'passed') {
    return read === 'refused'
      ? `The analyzer did not decide the ACLs (${acl.acl_result}), and the instance refused a read as ${name}.`
      : `The analyzer did not decide the ACLs (${acl.acl_result}), and a read as ${name} does not return this record; check the before-query rules listed.`;
  }
  // A query rule filters rows and never refuses, so a refusal points elsewhere.
  if (read === 'refused') return `ACLs allow ${name} to read this record, but the instance refused a read as ${name}.`;
  return rules.length
    ? `ACLs allow ${name} to read this record, but a read as ${name} does not return it; a before-query rule listed is the likely cause.`
    : `ACLs allow ${name} to read this record, but a read as ${name} does not return it, and no active before-query rule is on these tables.`;
}

// Resolve the identity to analyze. Both live commands run a server-side evaluation
// as --user, which a browser-session profile cannot do without a UI session of its own.
export async function resolveAnalyzedUser(sdk, options, verb) {
  if ((await sdk.authProvider?.getCredentials())?.auth_method === 'gck') throw errUsageHint(`access-analyzer ${verb} cannot use a browser-session profile: it evaluates access as --user on a UI session of its own.`, `Use a basic or OAuth profile: jsn --profile <name> access-analyzer ${verb} ...`);
  return findUser(sdk, `${isSysId(options.user) ? 'sys_id' : 'user_name'}=${options.user}`, options.user);
}

export function analyzerAppManagerUrl(sdk) {
  const base = String(sdk?.baseURL || '').replace(/\/+$/, '');
  return base ? `${base}/now/app-manager/home/app/id/${ANALYZER_APP_ID}/` : '';
}

export function missingAnalyzerFallbackCommands(user, table) {
  const who = user || '<user>';
  const tbl = table || '<table>';
  return [
    `  jsn users roles ${who} --why`,
    `  jsn acls list --query "name=${tbl}^ORnameSTARTSWITH${tbl}.^active=true"`,
    `  jsn b4rules list --query "collection=${tbl}^active=true"`,
  ].join('\n');
}

async function findRoleToCheck(sdk, options, userSysId) {
  if (!options.role) return null;
  const record = await resolveRecord(sdk, { table: 'sys_user_role', identifier: options.role, matchField: 'name', resource: 'Role', fields: ['name'], displayValue: 'false', partial: false, fieldOption: null });
  const role = { sys_id: unwrapSysId(record), name: record.name };
  if (!isSysId(role.sys_id) || typeof role.name !== 'string' || !role.name) throw new AppError(CodeAPI, `Looking up "${options.role}" in sys_user_role did not return a usable role.`);
  const held = await sdk.listStrict('sys_user_has_role', new URLSearchParams({ sysparm_query: `user=${userSysId}^role=${role.sys_id}^state=active`, sysparm_fields: 'sys_id,user,role', sysparm_limit: '1', sysparm_display_value: 'false' }));
  if (held.some(row => row?.user !== userSysId || row.role !== role.sys_id)) throw malformed();
  return { ...role, held_by_user: held.length > 0 };
}

// A role the analyzer cannot evaluate is reported as that, beside the user's own answer.
function roleAnswer(role, answer, names, record) {
  const failed = reason => ({ role, evaluated: false, reason, operations: [] });
  if (!answer) return failed('the analyzer returned no answer for it');
  if (answer.thrown) return failed(String(answer.thrown));
  if (answer.error !== 0) return failed(String(answer.errorMessage || 'no reason given'));
  try { return { role, evaluated: true, operations: readOperations(answer, names, record) }; } catch { return failed('the analyzer returned no readable result for it'); }
}

function roleVerdict(user, operations, answer) {
  const { role } = answer;
  if (!answer.evaluated) return `The analyzer could not evaluate the role ${role.name} (${answer.reason}), so what it allows is not known.`;
  const opened = answer.operations.filter((op, i) => op.allowed && op.acl_result === 'passed' && operations[i].allowed === false).map(op => op.operation);
  return `The role ${role.name} on its own: ${stateList(answer.operations)}.${opened.length ? ` ${user} is refused ${opened.join(', ')} now and the role alone is not.` : ''}${role.held_by_user ? ` ${user} already holds ${role.name}.` : ''}`;
}

// asUser(userSysId, read) runs read(sdk) as that user and returns its result.
export async function checkAccess(sdk, input, { asUser }) {
  const options = parseCheckOptions(input, { recordOptional: true });
  const { table, record } = options;
  const user = await resolveAnalyzedUser(sdk, options, 'check');
  const role = await findRoleToCheck(sdk, options, user.sys_id);

  const output = await sdk.executeScript(evaluationScript(user.sys_id, role?.sys_id, options), 'global', { rollback: false });
  const line = String(output).match(/JSN_ACCESS_CHECK:(\{[^\r\n]*\})/);
  if (!line) throw malformed();
  let out;
  try { out = JSON.parse(line[1]); } catch { throw malformed(); }
  if (out.missing === 'table') throw errNotFound('table', table);
  if (out.missing === 'record') throw errNotFound(`${table} record`, record);
  if (out.missing === 'analyzer') {
    const appManagerUrl = analyzerAppManagerUrl(sdk);
    throw errNotFoundHint(
      'Access Analyzer API',
      'sn_access_analyzer.CrossScopeGetDebugLogsAPI',
      `Install or enable the Access Analyzer application (sn_access_analyzer)${appManagerUrl ? ` in App Manager: ${appManagerUrl}` : ' on the instance'}. Without it, inspect access manually with:\n${missingAnalyzerFallbackCommands(user.user_name || options.user, table)}`,
    );
  }
  if (out.error !== 0) throw new AppError(CodeAPI, `Access Analyzer could not evaluate access: ${out.errorMessage || 'no reason given'}.`);
  if (!Array.isArray(out.tables) || !out.tables.length || out.tables.some(name => !/^[a-z0-9_]{1,80}$/.test(name))) throw malformed();
  const operations = readOperations(out, options.operations, record);

  // A query rule on global runs for every table.
  const ruleRows = await sdk.listStrict('sys_script', new URLSearchParams({
    sysparm_query: `when=before^action_query=true^active=true^collectionIN${[...out.tables, 'global'].join(',')}^ORDERBYorder^ORDERBYname`,
    sysparm_fields: 'sys_id,name,collection,order,condition', sysparm_limit: String(RULE_LIMIT + 1), sysparm_display_value: 'false',
  }));
  if (ruleRows.some(row => !row || !isSysId(row.sys_id))) throw malformed();
  const ran = new Set(options.operations.flatMap(op => out.ops[op].rules));
  const rules = ruleRows.slice(0, RULE_LIMIT).map(row => ({ ...row, ran_in_evaluation: ran.has(row.sys_id) }));

  let read = 'not_checked';
  if (record) {
    const rows = await asUser(user.sys_id, as => as.listStrict(table, new URLSearchParams({ sysparm_query: `sys_id=${record}`, sysparm_fields: 'sys_id', sysparm_limit: '1', sysparm_display_value: 'false' }))
      .catch(error => { if (error?.status === 403) return null; throw error; }));
    if (rows !== null && (!Array.isArray(rows) || (rows.length && rows[0]?.sys_id !== record))) throw malformed();
    read = rows === null ? 'refused' : rows.length ? 'returned' : 'not_returned';
  }

  const create = operations.find(op => op.operation === 'create');
  const answer = record
    ? `${verdict(user.user_name, operations, read, rules)}${create ? ` Create: ${operationState(create)}.` : ''}`
    : `Table-level check (roles and security attributes only) of ${user.user_name} on ${table}: ${stateList(operations)}.`;
  const withRole = role && roleAnswer(role, out.role, options.operations, record);
  const notes = [...(record ? [] : [TABLE_LEVEL_NOTE]), ...(notKnown(operations) || notKnown(withRole?.operations) ? [NOT_EVALUATED_NOTE] : []), ...(withRole?.evaluated ? [ROLE_NOTE] : [])];
  return {
    user, table, record, tables: out.tables, operations,
    before_query_rules: rules, before_query_rules_more: ruleRows.length > RULE_LIMIT,
    read_as_user: read,
    ...(withRole ? { with_role: withRole } : {}),
    verdict: withRole ? `${answer} ${roleVerdict(user.user_name, operations, withRole)}` : answer,
    ...(notes.length ? { notes } : {}),
  };
}

function operationLines(operations) {
  const lines = [];
  for (const op of operations) {
    lines.push(`${op.operation}: ${operationState(op)}`);
    for (const acl of op.acls) {
      const roles = Array.isArray(acl.roles) && acl.roles.length ? `, roles ${acl.roles.join(', ')}` : '';
      const result = acl.result === 'failed' ? `failed on ${acl.failed_checks.join(', ')}` : acl.result.replace('_', ' ');
      lines.push(`  ${acl.decision_type} ${acl.path}${roles}: ${result} [${acl.sys_id}]`);
    }
  }
  return lines;
}

export function formatAccessCheck(data) {
  const lines = [`Live access check for ${data.user.user_name} on ${data.table}${data.record ? ` ${data.record}` : ', table level'} (no analysis saved)`];
  lines.push(...operationLines(data.operations));
  if (data.with_role) {
    lines.push(`Role ${data.with_role.role.name} on its own${data.with_role.evaluated ? ':' : `: could not be evaluated (${data.with_role.reason})`}`);
    lines.push(...operationLines(data.with_role.operations).map(line => `  ${line}`));
  }
  lines.push(`Active before-query rules on ${[...data.tables, 'global'].join(', ')}: ${data.before_query_rules.length ? '' : 'none'}`.trimEnd());
  for (const rule of data.before_query_rules) lines.push(`  ${rule.name} (${rule.collection}, order ${rule.order})${rule.ran_in_evaluation ? ', ran during the evaluation' : ''} [${rule.sys_id}]`);
  if (data.before_query_rules_more) lines.push(`  More than ${RULE_LIMIT}; see jsn b4rules list.`);
  if (data.record) lines.push(`Read as ${data.user.user_name}: ${{ returned: 'the record was returned', not_returned: 'the record was not returned', refused: 'refused (HTTP 403)' }[data.read_as_user]}`);
  lines.push(data.verdict, ...(data.notes || []));
  return lines.join('\n');
}
