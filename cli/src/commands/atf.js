// ATF (Automated Test Framework) commands — top-level `jsn atf`
//
// Reference: todo.md item 3. `atf create` (src/atf-create.js) authors a test
// from the shape `atf steps` prints.
//
// Run endpoints are tried in order (see scheduleTestRun):
//   1. POST /api/sn_cicd/tests/run_test       (modern CICD API — real path per
//      now-sdk cicd/operations.ts: tests.run_test, NOT /test/run); a 403 here
//      is a missing role and stops the ladder
//   2. POST /api/sn_atf/rest/test             (ATF plugin REST)
//   3. POST /api/now/atf/test/{id}/run        (legacy)
//   4. POST /api/now/table/sys_atf_test_result (last resort, mutation-gated)
//
// Polling (sn_cicd path): dispatch returns result.links.progress.id; poll
// GET /api/sn_cicd/progress/{id} whose status is 0=pending, 1=running,
// 2=successful, 3=error, 4=canceled. The progress tracker's successful flag
// IS the pass/fail source of truth (now-sdk atf-results.ts). On terminal,
// fetch result.links.results.id for enrichment (test_status / counts).
//
// Run is a mutation (it schedules tests that act on records), so it's gated
// by confirmAction + registered in MUTATION_COMMANDS for read-only profiles.

import path from 'node:path';
import { deferredFamilyDefinition } from '../command-families.js';
import {
  getStringField, interactiveList, parseDataArg,
  resolveFieldsParam, assertSafeExactMatch, confirmAction, lookaheadLimit, cutList,
} from '../helpers.js';
import { AppError, CodeForbidden, errUsage, errNotFound } from '../errors.js';
import { assertResultId, readAtfResultDetail, formatAtfResult } from '../atf-results.js';
import { readAtfSteps, formatAtfSteps } from '../atf-steps.js';
import { normalizeAtfDefinition, planAtfCreate, executeAtfCreate, formatCreatePlan, formatCreateResult, planSuiteCreate, executeSuiteCreate, formatSuitePlan, formatSuiteResult } from '../atf-create.js';

// run/run-suite schedule tests that act on records (top-level only).

// sn_cicd progress statuses (now-sdk poller.ts)
const PROGRESS_PENDING = '0';
const PROGRESS_RUNNING = '1';
const PROGRESS_SUCCESSFUL = '2';
const PROGRESS_ERROR = '3';
const PROGRESS_CANCELED = '4';
const PROGRESS_TERMINAL = new Set([PROGRESS_SUCCESSFUL, PROGRESS_ERROR, PROGRESS_CANCELED]);

// Terminal statuses for sys_atf_test_result (older instances that expose a status field)
const TERMINAL_TABLE_STATUSES = new Set(['passed', 'failed', 'error', 'canceled', 'cancelled', 'skipped']);
// A run that ended in any of these exits 1 (sn_cicd results normalize failure to failed).
const FAILED_RUN_STATUSES = new Set(['failed', 'error', 'canceled', 'cancelled']);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * True when the API error means "endpoint/plugin missing" — safe to fall
 * through the ladder. Some instances report a missing endpoint as 404,
 * others as 400 with ServiceNow's "Requested URI does not represent any
 * resource" body (e.g. when the sn_cicd API isn't enabled).
 */
export function isEndpointMissing(err) {
  if (err?.status === 404 || err?.status === 403) return true;
  if (err?.status === 400 && /Requested URI does not represent any resource/.test(err.message || '')) return true;
  return false;
}

/** A CICD 403 means the account lacks the role (CICD API docs), not that the API is absent. */
function cicdRoleError(err, entity) {
  return new AppError(CodeForbidden, `This account cannot run ATF ${entity}s through the CICD API (HTTP 403); nothing was started.`,
    'The account needs the admin role or sn_cicd.sys_ci_automation.', 403, err);
}

/** Extract an execution/result id from a run response (legacy/plugin shapes). */
export function pickExecutionId(resp) {
  if (!resp || typeof resp !== 'object') return '';
  if (typeof resp.result === 'string') return resp.result;
  const inner = resp.result && typeof resp.result === 'object' ? resp.result : null;
  const src = inner || resp;
  for (const key of ['result_id', 'sys_id', 'tracker_id', 'progress_id', 'id']) {
    const v = src?.[key];
    if (v == null) continue;
    if (typeof v === 'object') {
      if (v.value) return String(v.value);
      if (v.display_value) return String(v.display_value);
    } else if (v) {
      return String(v);
    }
  }
  return '';
}

/** Extract result.links.progress.id (sn_cicd dispatch shape). */
export function pickProgressId(resp) {
  if (!resp || typeof resp !== 'object') return '';
  const inner = resp.result && typeof resp.result === 'object' ? resp.result : null;
  const src = inner || resp;
  return src?.links?.progress?.id || src?.progress_id || src?.tracker_id || '';
}

/** Extract result.links.results.id (sn_cicd dispatch shape), else legacy ids. */
export function pickResultId(resp) {
  if (!resp || typeof resp !== 'object') return '';
  if (typeof resp.result === 'string') return resp.result;
  const inner = resp.result && typeof resp.result === 'object' ? resp.result : null;
  const src = inner || resp;
  return src?.links?.results?.id || src?.result_id || src?.sys_id || '';
}

/**
 * Resolve an ATF test/suite by sys_id or name.
 * @returns {Promise<object>} raw record
 */
export async function resolveAtf(app, table, id, label) {
  assertSafeExactMatch(id);
  const isSysID = /^[0-9a-fA-F]{32}$/.test(id);
  const params = new URLSearchParams();
  params.set('sysparm_query', isSysID ? `sys_id=${id}` : `name=${id}`);
  params.set('sysparm_limit', '1');
  params.set('sysparm_display_value', 'all');
  const records = await app.sdk.list(table, params);
  if (!records || records.length === 0) throw errNotFound(label, id);
  return records[0];
}

/**
 * Collect the test sys_ids that belong to a suite (M2M table).
 * Deduped, in suite-member order.
 */
export async function suiteTestIds(app, suiteSysID) {
  const params = new URLSearchParams();
  params.set('sysparm_query', `test_suite=${suiteSysID}`);
  params.set('sysparm_limit', '500');
  params.set('sysparm_fields', 'test');
  const m2m = await app.sdk.list('sys_atf_test_suite_test', params);
  return [...new Set(m2m.map((r) => getStringField(r, 'test')).filter(Boolean))];
}

/**
 * Build the encoded query for a suite-filtered test list. Chunks the IN
 * clause (URL-length safety) and ANDs the user's query on top.
 */
export function buildSuiteQuery(userQuery, testIds) {
  if (!testIds || testIds.length === 0) return '';
  const chunks = [];
  for (let i = 0; i < testIds.length; i += 150) chunks.push(testIds.slice(i, i + 150).join(','));
  const inQuery = chunks.map((c) => `sys_idIN${c}`).join('^OR');
  return userQuery ? `${userQuery}^${inQuery}` : inQuery;
}

/**
 * Schedule a single ATF test run via the endpoint ladder.
 * @returns {Promise<{executionId, progressId, resultId, kind: 'sn_cicd_test'|'table', via}>}
 */
export async function scheduleTestRun(app, testSysID) {
  const base = app.sdk.baseURL;
  // 1) sn_cicd (modern) — params are QUERY params per the API spec
  //    (openapi/sn_cicd-CICD_ATF_Test_Execution_API.json: test_sys_id in:query)
  try {
    const resp = await app.sdk.request(`${base}/api/sn_cicd/tests/run_test?test_sys_id=${encodeURIComponent(testSysID)}`, {
      method: 'POST',
    });
    const progressId = pickProgressId(resp);
    const resultId = pickResultId(resp);
    if (!progressId && !resultId) throw errUsage('sn_cicd tests/run_test returned no progress/result link');
    return { executionId: resultId || progressId, progressId, resultId, kind: 'sn_cicd_test', via: 'sn_cicd' };
  } catch (err) {
    if (err?.status === 403) throw cicdRoleError(err, 'test');
    if (!isEndpointMissing(err)) throw err;
  }
  // 2) sn_atf REST (ATF plugin)
  try {
    const resp = await app.sdk.request(`${base}/api/sn_atf/rest/test`, {
      method: 'POST',
      body: JSON.stringify({ test_id: testSysID }),
    });
    const executionId = pickExecutionId(resp);
    if (!executionId) throw errUsage('sn_atf/rest/test returned no result id');
    return { executionId, progressId: '', resultId: executionId, kind: 'table', via: 'sn_atf' };
  } catch (err) {
    if (!isEndpointMissing(err)) throw err;
  }
  // 3) legacy
  try {
    const resp = await app.sdk.request(`${base}/api/now/atf/test/${testSysID}/run`, { method: 'POST' });
    const executionId = pickExecutionId(resp);
    if (!executionId) throw errUsage('legacy ATF run returned no result id');
    return { executionId, progressId: '', resultId: executionId, kind: 'table', via: 'legacy' };
  } catch (err) {
    if (!isEndpointMissing(err)) throw err;
  }
  // 4) table insert — last resort, mutation-gated by the command's confirm
  const created = await app.sdk.create('sys_atf_test_result', { test: testSysID, status: 'scheduled' });
  const executionId = getStringField(created, 'sys_id');
  if (!executionId) throw errUsage('Table-insert fallback returned no sys_id');
  return { executionId, progressId: '', resultId: executionId, kind: 'table', via: 'table_insert' };
}

/**
 * Schedule an ATF suite run.
 * @returns {Promise<{executionId, progressId, resultId, kind: 'sn_cicd_suite'|'table', via}>}
 */
export async function scheduleSuiteRun(app, suiteSysID) {
  const base = app.sdk.baseURL;
  // 1) sn_cicd (modern) — test_suite_sys_id is a QUERY param per the API spec
  //    (openapi/sn_cicd-CICD_ATF_Suite_Execution_API.json)
  try {
    const resp = await app.sdk.request(`${base}/api/sn_cicd/testsuite/run?test_suite_sys_id=${encodeURIComponent(suiteSysID)}`, {
      method: 'POST',
    });
    const progressId = pickProgressId(resp);
    const resultId = pickResultId(resp);
    if (!progressId && !resultId) throw errUsage('sn_cicd testsuite/run returned no progress/result link');
    return { executionId: resultId || progressId, progressId, resultId, kind: 'sn_cicd_suite', via: 'sn_cicd' };
  } catch (err) {
    if (err?.status === 403) throw cicdRoleError(err, 'suite');
    if (!isEndpointMissing(err)) throw err;
  }
  // 2) sn_atf REST (ATF plugin)
  try {
    const resp = await app.sdk.request(`${base}/api/sn_atf/rest/suite`, {
      method: 'POST',
      body: JSON.stringify({ suite_id: suiteSysID }),
    });
    const executionId = pickExecutionId(resp);
    if (!executionId) throw errUsage('sn_atf/rest/suite returned no result id');
    return { executionId, progressId: '', resultId: executionId, kind: 'table', via: 'sn_atf' };
  } catch (err) {
    if (!isEndpointMissing(err)) throw err;
  }
  throw errUsage(
    'No ATF run API available (sn_cicd and sn_atf both unreachable).\n' +
    'Verify the ATF plugin is installed and API access is enabled on the instance.'
  );
}

/** Fetch GET /api/sn_cicd/progress/{id}; null when the endpoint is missing. */
async function fetchCicdProgress(app, progressId) {
  try {
    const resp = await app.sdk.request(`${app.sdk.baseURL}/api/sn_cicd/progress/${progressId}`, { method: 'GET' });
    const r = resp?.result && typeof resp.result === 'object' ? resp.result : (resp ?? {});
    return {
      status: String(r.status ?? ''),
      percent: Number(r.percent_complete ?? 0),
      message: r.status_message ?? '',
      detail: r.status_detail ?? '',
      links: r.links ?? {},
      raw: r,
    };
  } catch (err) {
    if (!isEndpointMissing(err)) throw err;
    return null;
  }
}

/** Map an sn_cicd progress status to a word. */
function progressStatusWord(status) {
  switch (status) {
    case PROGRESS_PENDING: return 'pending';
    case PROGRESS_RUNNING: return 'running';
    case PROGRESS_SUCCESSFUL: return 'passed';
    case PROGRESS_ERROR: return 'error';
    case PROGRESS_CANCELED: return 'canceled';
    default: return 'unknown';
  }
}

/**
 * Fetch one sn_cicd result record; null when the endpoint is missing.
 * Instances disagree about whether a single test run links to the test or
 * the suite result endpoint (the progress tracker's links.results.url is
 * authoritative), so try both segments on 404.
 */
async function fetchCicdResult(app, resultId, kind) {
  const segments = kind === 'sn_cicd_test'
    ? ['tests/test/results', 'testsuite/results']
    : ['testsuite/results', 'tests/test/results'];
  let lastErr = null;
  for (const segment of segments) {
    try {
      const resp = await app.sdk.request(`${app.sdk.baseURL}/api/sn_cicd/${segment}/${resultId}`, { method: 'GET' });
      const r = resp?.result && typeof resp.result === 'object' ? resp.result : (resp ?? {});
      const links = r.links ?? {};
      const resultUrl = links.results?.url || '';
      const norm = (s) => String(s || '').toLowerCase().replace('failure', 'failed');
      if (segment === 'testsuite/results') {
        return {
          execution_id: resultId,
          status: norm(r.test_suite_status || r.test_status) || 'complete',
          test_suite_name: r.test_suite_name ?? '',
          passed: Number(r.rolledup_test_success_count ?? 0),
          failed: Number(r.rolledup_test_failure_count ?? 0),
          error_count: Number(r.rolledup_test_error_count ?? 0),
          skipped: Number(r.rolledup_test_skip_count ?? 0),
          output: r.output ?? '',
          url: resultUrl,
          raw: r,
        };
      }
      return {
        execution_id: resultId,
        status: norm(r.test_status || r.test_suite_status) || 'unknown',
        test: r.test_name ?? '',
        output: r.output ?? '',
        url: resultUrl,
        raw: r,
      };
    } catch (err) {
      if (!isEndpointMissing(err)) throw err;
      lastErr = err;
    }
  }
  if (lastErr) return null;
  return null;
}

/** Fetch a result from the sys_atf_test_result tables; null when not found. */
export async function fetchTableResult(app, executionId) {
  for (const table of ['sys_atf_test_result', 'sys_atf_test_suite_result']) {
    try {
      const rec = await app.sdk.get(table, executionId);
      if (rec) return normalizeTableResult(rec, table);
    } catch (err) {
      if (!isEndpointMissing(err)) throw err;
    }
  }
  return null;
}

/** Normalize a sys_atf_test_result / sys_atf_test_suite_result row. */
function normalizeTableResult(rec, table) {
  const statusRaw = String(getStringField(rec, 'status') || '').toLowerCase();
  const endTime = getStringField(rec, 'end_time');
  const output = getStringField(rec, 'output');
  const failing = getStringField(rec, 'first_failing_step');
  let status = statusRaw || 'unknown';
  if (!statusRaw) {
    if (failing) status = 'failed';
    else if (endTime && output) status = 'passed';
    else if (endTime) status = 'complete';
    else if (getStringField(rec, 'start_time')) status = 'running';
  }
  return {
    execution_id: getStringField(rec, 'sys_id'),
    table,
    test: getStringField(rec, 'test') || getStringField(rec, 'test_suite'),
    status,
    started: getStringField(rec, 'sys_created_on') || '',
    updated: getStringField(rec, 'sys_updated_on') || '',
    raw: rec,
  };
}

function isTerminalTable(rec) {
  const status = String(getStringField(rec, 'status') || '').toLowerCase();
  if (TERMINAL_TABLE_STATUSES.has(status)) return true;
  const endTime = getStringField(rec, 'end_time');
  const output = getStringField(rec, 'output');
  const json = getStringField(rec, 'test_result_json');
  const failing = getStringField(rec, 'first_failing_step');
  return !!(endTime && (output || json || failing));
}

/**
 * Fetch an execution result by trying every source (used by `results`):
 * sn_cicd test result → sn_cicd suite result → progress tracker (following
 * its links.results.id for enrichment) → tables.
 */
export async function fetchAnyResult(app, executionId) {
  for (const kind of ['sn_cicd_test', 'sn_cicd_suite']) {
    const res = await fetchCicdResult(app, executionId, kind);
    if (res) return res;
  }
  const prog = await fetchCicdProgress(app, executionId);
  if (prog) {
    const base = {
      execution_id: executionId,
      status: progressStatusWord(prog.status),
      percent: prog.percent,
      message: prog.message,
      detail: prog.detail,
      raw: prog.raw,
    };
    const linkedResultId = prog.links?.results?.id || '';
    if (linkedResultId) {
      for (const kind of ['sn_cicd_test', 'sn_cicd_suite']) {
        const res = await fetchCicdResult(app, linkedResultId, kind);
        if (res) {
          return { ...base, result_id: linkedResultId, ...res, raw: res.raw };
        }
      }
    }
    return base;
  }
  return fetchTableResult(app, executionId);
}

/**
 * Poll an execution until it reaches a terminal state.
 * sn_cicd kinds poll the progress tracker, then enrich with the result
 * record; table kinds poll sys_atf_test_result directly.
 * @returns {Promise<object>} normalized result
 */
export async function pollExecution(app, { executionId, progressId, resultId, kind }, timeoutMs = 120000, intervalMs = 2000) {
  const start = Date.now();
  if (kind === 'sn_cicd_test' || kind === 'sn_cicd_suite') {
    let last = null;
    while (Date.now() - start < timeoutMs) {
      const prog = progressId ? await fetchCicdProgress(app, progressId) : null;
      if (prog && PROGRESS_TERMINAL.has(prog.status)) {
        const trackerStatus = progressStatusWord(prog.status);
        // The dispatch response often only carries the progress link; the
        // results link appears once the run completes. Follow it when present,
        // then fall back to the dispatch result id.
        let enriched = null;
        const linkedResultId = prog.links?.results?.id || '';
        if (linkedResultId) {
          for (const k of ['sn_cicd_test', 'sn_cicd_suite']) {
            const r = await fetchCicdResult(app, linkedResultId, k);
            if (r) { enriched = r; break; }
          }
        }
        if (!enriched && resultId && resultId !== progressId) {
          enriched = await fetchCicdResult(app, resultId, kind);
        }
        const status = enriched?.status && enriched.status !== 'unknown' ? enriched.status : trackerStatus;
        return {
          execution_id: resultId || progressId,
          progress_id: progressId,
          ...(enriched ? { result_id: enriched.execution_id, ...enriched } : {}),
          status,
          tracker: { status: prog.status, percent: prog.percent, message: prog.message, detail: prog.detail },
        };
      }
      last = prog;
      await sleep(intervalMs);
    }
    throw errUsage(
      `ATF run still ${last?.message || 'running'} after ${Math.round(timeoutMs / 1000)}s. ` +
      `Check later with: jsn atf results ${progressId || executionId}`
    );
  }

  // Table-based kinds (sn_atf / legacy / table insert)
  while (Date.now() - start < timeoutMs) {
    const rec = await fetchTableResult(app, executionId);
    if (rec && isTerminalTable(rec)) return rec;
    await sleep(intervalMs);
  }
  throw errUsage(
    `ATF run still running after ${Math.round(timeoutMs / 1000)}s. ` +
    `Check later with: jsn atf results ${executionId}`
  );
}

async function listRecords(app, table, columns, query, limit) {
  const params = new URLSearchParams();
  params.set('sysparm_limit', String(lookaheadLimit(limit)));
  params.set('sysparm_display_value', 'all');
  const fields = resolveFieldsParam(columns);
  if (fields) params.set('sysparm_fields', fields);
  if (query) params.set('sysparm_query', query);
  return app.sdk.list(table, params);
}

function outputList(app, table, columns, rows, limit, extra = {}) {
  const { records, cut, more } = cutList(rows, limit);
  app.ok({
    table,
    count: records.length,
    columns,
    ...cut,
    records,
    context: { instance_url: app.getEffectiveInstance() },
    ...extra,
  }, { summary: `${records.length} record(s)${more}` });
}

async function handleRun(app, argv, { entity, label, scheduled }) {
  if (!argv.wait) {
    app.ok({
      execution_id: scheduled.executionId,
      progress_id: scheduled.progressId,
      entity: label,
      status: 'scheduled',
      via: scheduled.via,
      poll: `jsn atf results ${scheduled.executionId}`,
    }, {
      summary: `Scheduled ATF ${entity}: ${label} (${scheduled.via}). Poll with: jsn atf results ${scheduled.executionId}`,
      breadcrumbs: [
        { action: 'results', cmd: `jsn atf results ${scheduled.executionId}`, description: 'Fetch the execution result' },
      ],
    });
    return;
  }
  const defaultTimeout = entity === 'suite' ? 300 : 120;
  const timeoutMs = (argv.timeout || defaultTimeout) * 1000;
  const result = await pollExecution(app, scheduled, timeoutMs);
  app.ok({
    execution_id: scheduled.executionId,
    progress_id: scheduled.progressId,
    entity: label,
    via: scheduled.via,
    ...result,
  }, { summary: `ATF ${entity} ${label}: ${result.status}` });
  if (FAILED_RUN_STATUSES.has(result.status) || [PROGRESS_ERROR, PROGRESS_CANCELED].includes(result.tracker?.status)) process.exitCode = 1;
}

export function atfCmd(wrap) {
  return {
    ...deferredFamilyDefinition('atf'),
    builder: (yargs) => {
      return yargs
        .command({
          command: 'list',
          aliases: ['ls'],
          describe: 'List ATF tests (optionally filtered by suite)',
          builder: (y) => y
            .option('query', { type: 'string', describe: 'Encoded query (e.g. "nameLIKElogin" or "active=true")' })
            .option('suite', { type: 'string', describe: 'Only tests in this suite (name or sys_id)' })
            .option('columns', { alias: ['c', 'fields'], type: 'string', describe: 'Comma-separated columns' })
            .option('limit', { alias: 'l', type: 'number', default: 50, describe: 'Max records' }),
          handler: wrap(async (argv, app) => {
            const columns = argv.columns ? argv.columns.split(',') : ['name', 'sys_class_name', 'active', 'sys_updated_on'];

            if (argv.suite) {
              app.requireInstance();
              const suite = await resolveAtf(app, 'sys_atf_test_suite', argv.suite, 'ATF suite');
              const suiteID = getStringField(suite, 'sys_id');
              const ids = await suiteTestIds(app, suiteID);
              const query = buildSuiteQuery(argv.query, ids);
              if (!query) {
                outputList(app, 'sys_atf_test', columns, [], argv.limit, { suite: getStringField(suite, 'name') });
                return;
              }
              const records = await listRecords(app, 'sys_atf_test', columns, query, argv.limit);
              outputList(app, 'sys_atf_test', columns, records, argv.limit, { suite: getStringField(suite, 'name') });
              return;
            }

            const picked = await interactiveList({
              app, table: 'sys_atf_test', singular: 'ATF test', columns, limit: argv.limit,
              query: argv.query, labelField: 'name',
              formatLabel: (r) => `${getStringField(r, 'name')} [${getStringField(r, 'sys_class_name') || '?'}]`,
            });
            if (picked === undefined) return; // user cancelled
            if (picked) {
              const sysID = getStringField(picked, 'sys_id');
              return app.ok(picked, {
                summary: `ATF test: ${getStringField(picked, 'name')}`,
                breadcrumbs: [
                  { action: 'run', cmd: `jsn atf run ${sysID}`, description: 'Run this test' },
                ],
              });
            }

            const records = await listRecords(app, 'sys_atf_test', columns, argv.query, argv.limit);
            outputList(app, 'sys_atf_test', columns, records, argv.limit);
          }),
        })
        .command({
          command: 'suites',
          aliases: ['ls-suite'],
          describe: 'List ATF test suites; suites create <name> makes one and adds tests to it',
          builder: (y) => y
            .option('query', { type: 'string', global: false, describe: 'Encoded query' })
            .option('columns', { alias: ['c', 'fields'], type: 'string', global: false, describe: 'Comma-separated columns' })
            .option('limit', { alias: 'l', type: 'number', default: 50, global: false, describe: 'Max records' })
            .command({
              command: 'create <name>',
              describe: 'Create a suite and add tests to it in the order given',
              builder: (p) => p.strict()
                .positional('name', { describe: 'New suite name', type: 'string' })
                .option('test', { type: 'array', string: true, describe: 'Test sys_id or exact name; repeat for each, in run order' })
                .option('dry-run', { type: 'boolean', default: false, describe: 'Resolve the suite name and every test, print the plan; write nothing' })
                .epilogue([
                  'The suite name must be free and every test must match exactly one test; otherwise nothing is written.',
                  'Tests run in the order given (member order 100, 200, ...). The suite is written in your selected scope and update set, then read back.',
                  'Examples:',
                  '  jsn atf suites create "Smoke" --test "Login works" --test "Logout works" --dry-run',
                  '  jsn atf suites create "Smoke" --test 0a1b...  # then: jsn atf create --data-file t.json --suite "Smoke"',
                ].join('\n')),
              handler: wrap(async (argv, app) => {
                app.requireInstance();
                const plan = await planSuiteCreate(app.sdk, { name: argv.name, tests: argv.test ?? [] });
                const context = { instance_url: app.getEffectiveInstance(), table: 'sys_atf_test_suite' };
                if (argv.dryRun === true) {
                  const preview = { dry_run: true, writes_performed: false, ...plan, context };
                  Object.defineProperty(preview, '_formatted', { value: formatSuitePlan(plan), enumerable: false });
                  return app.ok(preview, { summary: `Dry run: suite ${plan.suite.name} with ${plan.tests.length} test(s) passes the instance's checks; nothing written` });
                }
                const result = await executeSuiteCreate(app.sdk, plan);
                const data = { dry_run: false, ...result, context };
                Object.defineProperty(data, '_formatted', { value: formatSuiteResult(data), enumerable: false });
                const id = result.suite.sys_id;
                app.ok(data, {
                  summary: result.verified ? `Created and read back suite ${plan.suite.name} (${id}) with ${result.tests.count} test(s)`
                    : result.failure && id ? `Created suite ${id} with ${result.tests.count} of ${plan.tests.length} test(s), then failed at test ${result.failure.index + 1}: ${result.failure.error || 'no sys_id returned'}`
                      : result.failure?.error ? `Nothing was created: the suite insert failed: ${result.failure.error}`
                        : result.failure ? `The suite insert returned no sys_id, so it may or may not exist; look for suite ${plan.suite.name} before retrying`
                        : `Created suite ${id}, but the readback differs: ${result.mismatches.join('; ')}`,
                  ...(id ? { breadcrumbs: [{ action: 'tests', cmd: `jsn atf list --suite ${id}`, description: 'List its tests' }, { action: 'run', cmd: `jsn atf run-suite ${id}`, description: 'Run it' }] } : {}),
                });
                if (!result.verified) process.exitCode = 1;
              }),
            }),
          handler: wrap(async (argv, app) => {
            const columns = argv.columns ? argv.columns.split(',') : ['name', 'description', 'sys_updated_on'];
            const picked = await interactiveList({
              app, table: 'sys_atf_test_suite', singular: 'ATF suite', columns, limit: argv.limit,
              query: argv.query, labelField: 'name',
              formatLabel: (r) => {
                const desc = getStringField(r, 'description');
                return `${getStringField(r, 'name')}${desc ? ` — ${desc}` : ''}`;
              },
            });
            if (picked === undefined) return; // user cancelled
            if (picked) {
              const sysID = getStringField(picked, 'sys_id');
              let count = 0;
              try { count = (await suiteTestIds(app, sysID)).length; } catch { /* non-critical */ }
              return app.ok(picked, {
                summary: `ATF suite: ${getStringField(picked, 'name')}`,
                breadcrumbs: [
                  count > 0 ? { action: 'tests', cmd: `jsn atf list --suite "${getStringField(picked, 'name')}"`, description: `${count} test(s) in suite` } : null,
                  { action: 'run', cmd: `jsn atf run-suite ${sysID}`, description: 'Run the whole suite' },
                ].filter(Boolean),
              });
            }

            const records = await listRecords(app, 'sys_atf_test_suite', columns, argv.query, argv.limit);
            outputList(app, 'sys_atf_test_suite', columns, records, argv.limit);
          }),
        })
        .command({
          command: 'run <test>',
          describe: 'Run an ATF test (sys_id or name). Mutation — requires confirmation',
          builder: (y) => y
            .positional('test', { describe: 'Test sys_id or name', type: 'string' })
            .option('wait', { type: 'boolean', default: true, describe: 'Wait for completion (--no-wait to schedule and return immediately)' })
            .option('timeout', { type: 'number', describe: 'Poll timeout in seconds (default 120)' })
            .option('force', { type: 'boolean', default: false, describe: 'Skip confirmation' }),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            await confirmAction(app, argv, `Run ATF test "${argv.test}"?`, { destructive: false });
            const test = await resolveAtf(app, 'sys_atf_test', argv.test, 'ATF test');
            const scheduled = await scheduleTestRun(app, getStringField(test, 'sys_id'));
            await handleRun(app, argv, { entity: 'test', label: getStringField(test, 'name'), scheduled });
          }),
        })
        .command({
          command: 'run-suite <suite>',
          describe: 'Run an ATF test suite (sys_id or name). Mutation — requires confirmation',
          builder: (y) => y
            .positional('suite', { describe: 'Suite sys_id or name', type: 'string' })
            .option('wait', { type: 'boolean', default: true, describe: 'Wait for completion (--no-wait to schedule and return immediately)' })
            .option('timeout', { type: 'number', describe: 'Poll timeout in seconds (default 300)' })
            .option('force', { type: 'boolean', default: false, describe: 'Skip confirmation' }),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            await confirmAction(app, argv, `Run ATF suite "${argv.suite}"?`, { destructive: false });
            const suite = await resolveAtf(app, 'sys_atf_test_suite', argv.suite, 'ATF suite');
            const scheduled = await scheduleSuiteRun(app, getStringField(suite, 'sys_id'));
            await handleRun(app, argv, { entity: 'suite', label: getStringField(suite, 'name'), scheduled });
          }),
        })
        .command({
          command: 'results <id>',
          describe: 'Show an ATF result with every step in order, or a suite result with its failed tests\' failed steps (id from run/run-suite)',
          builder: (y) => y.strict()
            .positional('id', { describe: 'Execution/result/progress sys_id', type: 'string' })
            .option('logs', { type: 'boolean', default: false, describe: 'Also show the result\'s log lines (sys_atf_test_result_item)' }),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            assertResultId(argv.id);
            // The instance returns sys_ids in lower case, and the detail read checks identity exactly.
            const id = argv.id.toLowerCase();
            const result = await fetchAnyResult(app, id);
            if (!result) throw errNotFound('ATF execution', id);
            const resultId = result.result_id || result.execution_id || id;
            let detail = null, warning = `No step detail: no readable sys_atf_test_result or sys_atf_test_suite_result has sys_id ${resultId}. A run still in progress has no result yet, or ACLs hide it.`;
            try {
              if (/^[0-9a-f]{32}$/i.test(resultId)) detail = await readAtfResultDetail(app.sdk, resultId, { logs: argv.logs });
            } catch (err) {
              // The result itself was read; a denied detail table leaves it as it was before steps were added.
              if (err.status !== 403) throw err;
              warning = `No step detail: the profile may not read ${err.table} (HTTP 403).`;
            }
            if (!detail) return app.ok({ ...result, warnings: [warning] }, { summary: `ATF result ${argv.id}: ${result.status}` });
            const data = { ...result, ...detail };
            Object.defineProperty(data, '_formatted', { value: formatAtfResult(data), enumerable: false });
            const failed = detail.steps.records.filter(step => ['failure', 'error'].includes(step.status)).length;
            app.ok(data, { summary: `ATF result ${argv.id}: ${result.status}; ${detail.failed_tests ? `${detail.failed_tests.count} failed test(s), ${detail.failed_suites.count} failed child suite(s), ` : ''}${detail.steps.count} step(s) read, ${failed} failed` });
          }),
        })
        .command({
          command: 'steps <test>',
          describe: 'List a test\'s steps in order with the inputs set on each, scripts included',
          builder: (y) => y.strict()
            .positional('test', { describe: 'Test sys_id or exact name', type: 'string' })
            .option('full', { type: 'boolean', default: false, describe: 'Show script inputs whole instead of their first 20 lines' }),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            const data = await readAtfSteps(app.sdk, argv.test, { full: argv.full });
            if (!data) throw errNotFound('ATF test', argv.test);
            Object.defineProperty(data, '_formatted', { value: formatAtfSteps(data), enumerable: false });
            app.ok(data, { summary: `${data.test.name}: ${data.steps.count} step(s)` });
          }),
        })
        .command({
          command: 'create',
          describe: 'Create a test with its steps in order and their inputs, from JSON in the shape atf steps prints',
          builder: (y) => y.strict()
            .option('data-file', { type: 'string', describe: 'Test definition JSON file' })
            .option('data', { type: 'string', describe: 'Test definition as JSON' })
            .option('name', { type: 'string', describe: 'Test name, in place of the definition\'s' })
            .option('suite', { type: 'string', describe: 'Also add the test to this suite (sys_id or exact name)' })
            .option('dry-run', { type: 'boolean', default: false, describe: 'Check the definition against the instance and print the plan; write nothing' })
            .epilogue([
              'The definition is {"name", "description", "active", "steps": [{"step_config", "active", "description", "notes", "inputs"}]}.',
              'step_config is a sys_atf_step_config sys_id or exact name; inputs is {"<input name>": "<value>"} or a list of {name, value}.',
              'An input written {"file": "<path>"} is read from that file, relative to --data-file, so a server script step can keep its script in a .js file.',
              'The output of "jsn atf steps <test> --full --json" is accepted as it is, so a test can be copied: pass --name for the new one.',
              'Step configs, input names and mandatory inputs are checked against the instance first; a test name already in use is refused. Nothing is written then.',
              'Steps are numbered 1, 2, 3 in the order given. The test is written in your selected scope and update set, then read back.',
              'A step config can write its own step description as the step is saved, in place of the one given; replaced_descriptions lists each. Any other difference exits 1.',
              'Examples:',
              '  jsn atf create --data-file login-test.json --dry-run',
              '  jsn atf steps "Login works" --full --json > login.json && jsn atf create --data-file login.json --name "Login works (copy)" --suite "Smoke"',
            ].join('\n')),
          handler: wrap(async (argv, app) => {
            app.requireInstance();
            if (!argv['data-file'] && argv.data === undefined) throw errUsage('Give the test definition with --data-file or --data. Nothing was written.');
            const baseDir = argv['data-file'] ? path.dirname(path.resolve(argv['data-file'])) : process.cwd();
            const plan = await planAtfCreate(app.sdk, normalizeAtfDefinition(parseDataArg(argv), { name: argv.name, baseDir }), { suite: argv.suite });
            const context = { instance_url: app.getEffectiveInstance(), table: 'sys_atf_test' };
            if (argv.dryRun === true) {
              const preview = { dry_run: true, writes_performed: false, ...plan, context };
              Object.defineProperty(preview, '_formatted', { value: formatCreatePlan(plan), enumerable: false });
              return app.ok(preview, { summary: `Dry run: ${plan.test.name} with ${plan.steps.length} step(s) passes the instance's checks; nothing written` });
            }
            const result = await executeAtfCreate(app.sdk, plan, { scope: app.mutationContext?.application_id });
            const data = { dry_run: false, ...result, context };
            Object.defineProperty(data, '_formatted', { value: formatCreateResult(data), enumerable: false });
            const id = result.test.sys_id, replaced = result.replaced_descriptions.map(item => item.step);
            app.ok(data, {
              summary: result.verified ? `Created and read back ${plan.test.name} (${id}) with ${result.steps.count} step(s)${replaced.length ? `; the instance replaced the description given for step ${replaced.join(', ')}` : ''}`
                : result.failure && id ? `Created ${id} with ${result.steps.count} of ${plan.steps.length} step(s), then failed at ${result.failure.stage}: ${result.failure.error || 'no sys_id returned'}`
                  : result.failure ? `Nothing was created: the test insert failed: ${result.failure.error || 'no sys_id returned'}`
                    : `Created ${id}, but the readback differs: ${result.mismatches.join('; ')}`,
              ...(id ? { breadcrumbs: [{ action: 'steps', cmd: `jsn atf steps ${id}`, description: 'Read the test back' }, { action: 'run', cmd: `jsn atf run ${id}`, description: 'Run it' }] } : {}),
            });
            if (!result.verified) process.exitCode = 1;
          }),
        });
    },
    handler: (argv) => {
      if (argv._[1]) return; // a subcommand ran — its own handler handled it
      console.log('Manage ServiceNow Automated Test Framework (ATF).\n');
      console.log('Commands:');
      console.log('  list               List ATF tests (--suite <name> filters)');
      console.log('  suites             List ATF test suites');
      console.log('  suites create      Create a suite and add tests to it in order');
      console.log('  run <test>         Run a test by sys_id or name (polls by default)');
      console.log('  run-suite <suite>  Run a suite by sys_id or name');
      console.log('  results <id>       Show a result and its steps (--logs adds log lines)');
      console.log('  steps <test>       List a test\'s steps and their inputs');
      console.log('  create             Create a test with its steps and inputs from JSON');
      console.log('\nRun "jsn atf <command> --help" for details.');
      console.log('\nRun is a mutation: it schedules tests that act on records.');
      console.log('  Confirm when prompted, or pass --force / profile skip_confirmations.');
    },
  };
}
