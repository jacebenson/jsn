// Expected runnable YAML live scenarios. Every one must appear exactly once as
// PASS in the aggregate; missing, duplicated, or unexpected scenarios fail the
// gate. This inventory is pinned and verified against the yaml-demo scenario
// directories by the gate tests so adding a scenario cannot silently drift.
export const EXPECTED_PASS_SCENARIOS = Object.freeze([
  '5-import-transform-dedup',
  '6-flow-author-revision',
  '7-incident-routing-sla',
  '9-update-set-promotion',
  '11-knowledge-attachment-search',
  'catalog-approval-lifecycle',
  'change-authorization-lifecycle',
  'group-lifecycle',
  'inbound-email-reply-notification',
  'inbound-rest-automation',
]);

// Scenarios that are offline-validated/mock-tested but have not been proven on
// a live instance. They are not part of the required PASS inventory or the
// default run-all live suite until live evidence exists.
export const PENDING_LIVE_SCENARIOS = Object.freeze([
  'synthetic-app-acceptance',
]);

// Pinned BLOCKED allowlist for the unattended YAML live suite. Only these
// exact scenario/prerequisite pairs may report BLOCKED. A new, renamed,
// unconfirmed, or unexpected BLOCKED path fails the gate.
export const PINNED_BLOCKED = Object.freeze({
  '8-scoped-app-lifecycle': Object.freeze({
    prerequisite: 'fresh_scoped_app_fixture_absent',
    reason: 'Fresh disposable scoped app fixture absent; uninstall/reset unsupported',
  }),
  '10-mid-ecc-discovery-ire': Object.freeze({
    prerequisite: 'no_up_validated_mid_server',
    reason: 'No Up+validated MID Server',
  }),
});

const EXPECTED_PASS_COUNT = EXPECTED_PASS_SCENARIOS.length;
const EXPECTED_BLOCKED_COUNT = Object.keys(PINNED_BLOCKED).length;
const EXPECTED_TOTAL = EXPECTED_PASS_COUNT + EXPECTED_BLOCKED_COUNT;

export function evaluateYamlGate(aggregate, { expectedSHA = null } = {}) {
  const errors = [];
  if (!aggregate || typeof aggregate !== 'object' || Array.isArray(aggregate)) {
    return { ok: false, errors: ['aggregate is missing or malformed'], counts: null, blocked: [], source: null };
  }
  const summary = aggregate.aggregate || {};
  const results = Array.isArray(aggregate.results) ? aggregate.results : [];
  const blocked = Array.isArray(aggregate.blocked) ? aggregate.blocked : [];
  const source = aggregate.source || {};
  const cleanup = aggregate.cleanup || {};

  if (aggregate.status !== 'PASS' || aggregate.ok !== true) errors.push('aggregate status is not PASS');
  if (Number(summary.fail) !== 0) errors.push(`FAIL count must be 0, got ${summary.fail}`);
  const failedResults = results.filter(result => result?.status !== 'PASS');
  if (failedResults.length) errors.push(`non-PASS results present: ${failedResults.map(result => result?.test || 'unknown').join(', ')}`);
  if (Number(summary.blocked) !== blocked.length) errors.push(`blocked count ${summary.blocked} does not match ${blocked.length} blocked entries`);
  const total = Number(summary.pass) + Number(summary.fail) + Number(summary.blocked);
  if (!Number.isFinite(total) || total !== results.length + blocked.length) errors.push('aggregate paths total does not reconcile with results and blocked entries');
  if (summary.paths_total !== undefined && Number(summary.paths_total) !== total) errors.push(`aggregate paths_total ${summary.paths_total} does not reconcile with ${total} counted paths`);

  const expectedPass = new Set(EXPECTED_PASS_SCENARIOS);
  const pinnedBlocked = new Set(Object.keys(PINNED_BLOCKED));

  // Every expected runnable scenario must appear exactly once as a PASS result,
  // and no blocked or unknown scenario may appear in results.
  const seenResults = new Set();
  let resultCount = 0;
  for (const result of results) {
    resultCount += 1;
    const test = result?.test;
    if (typeof test !== 'string' || !test) {
      errors.push('result entry is missing its scenario name');
      continue;
    }
    if (seenResults.has(test)) errors.push(`duplicate PASS scenario: ${test}`);
    seenResults.add(test);
    if (pinnedBlocked.has(test)) {
      errors.push(`unexpected PASS result for pinned BLOCKED scenario: ${test}`);
      continue;
    }
    if (!expectedPass.has(test)) {
      errors.push(`unexpected PASS scenario not in expected inventory: ${test}`);
      continue;
    }
    if (result.status !== 'PASS') errors.push(`expected PASS scenario ${test} reported status ${result.status ?? 'unknown'}`);
  }
  for (const test of EXPECTED_PASS_SCENARIOS) {
    if (!seenResults.has(test)) errors.push(`missing expected PASS scenario: ${test}`);
  }
  if (resultCount !== EXPECTED_PASS_COUNT) errors.push(`result count ${resultCount} does not match expected ${EXPECTED_PASS_COUNT} runnable scenarios`);
  if (Number(summary.pass) !== EXPECTED_PASS_COUNT) errors.push(`PASS count ${summary.pass} does not match expected ${EXPECTED_PASS_COUNT} runnable scenarios`);

  // Every pinned BLOCKED scenario must appear exactly once with its exact
  // confirmed prerequisite reason, and no runnable or unknown scenario may be
  // reported BLOCKED.
  const seenBlocked = new Set();
  for (const item of blocked) {
    const test = item?.test;
    if (typeof test !== 'string' || !test) {
      errors.push('BLOCKED entry is missing its scenario name');
      continue;
    }
    if (seenBlocked.has(test)) errors.push(`duplicate BLOCKED scenario: ${test}`);
    seenBlocked.add(test);
    if (expectedPass.has(test)) {
      errors.push(`unexpected BLOCKED scenario for expected runnable scenario: ${test}`);
      continue;
    }
    const pinned = PINNED_BLOCKED[test];
    if (!pinned) {
      errors.push(`unexpected BLOCKED scenario not in pinned allowlist: ${test}`);
      continue;
    }
    if (item.reason !== pinned.reason) {
      errors.push(`BLOCKED scenario ${test} reason does not match pinned prerequisite ${pinned.prerequisite}`);
    }
    if (item.confirmed !== true) errors.push(`BLOCKED scenario ${test} prerequisite is not confirmed: ${pinned.prerequisite}`);
  }
  for (const test of pinnedBlocked) {
    if (!seenBlocked.has(test)) errors.push(`missing expected BLOCKED scenario: ${test}`);
  }
  if (blocked.length !== EXPECTED_BLOCKED_COUNT) errors.push(`BLOCKED count ${blocked.length} does not match expected ${EXPECTED_BLOCKED_COUNT} pinned scenarios`);
  if (Number(summary.blocked) !== EXPECTED_BLOCKED_COUNT) errors.push(`BLOCKED summary count ${summary.blocked} does not match expected ${EXPECTED_BLOCKED_COUNT} pinned scenarios`);
  if (total !== EXPECTED_TOTAL) errors.push(`aggregate paths total ${total} does not match expected ${EXPECTED_TOTAL} scenario inventory`);

  if (source.evidence_valid !== true) {
    const reasons = Array.isArray(source.invalid_reasons) && source.invalid_reasons.length
      ? source.invalid_reasons.join('; ') : 'unknown';
    errors.push(`source evidence invalid: ${reasons}`);
  }
  if (source.clean_worktree !== true) errors.push('clean-worktree boolean is not true');
  if (typeof source.git_head_sha !== 'string' || !/^[a-f0-9]{40}$/.test(source.git_head_sha)) {
    errors.push('tested full git head SHA is missing or invalid');
  }
  if (expectedSHA !== null && expectedSHA !== undefined) {
    if (typeof expectedSHA !== 'string' || !/^[a-f0-9]{40}$/.test(expectedSHA)) {
      errors.push('expected SHA must be a full 40-character lowercase hex commit SHA');
    } else if (source.git_head_sha !== expectedSHA || source.sha_matches_expected !== true) {
      errors.push(`tested SHA ${source.git_head_sha || 'unknown'} does not match expected ${expectedSHA}`);
    }
  }
  if (cleanup.ok !== true || cleanup.context_restored !== true) {
    errors.push('cleanup and original context restore are not both confirmed');
  }

  return {
    ok: errors.length === 0,
    errors,
    counts: {
      pass: Number(summary.pass) || 0,
      fail: Number(summary.fail) || 0,
      blocked: blocked.length,
    },
    blocked: blocked.map(item => ({
      test: item?.test ?? null,
      prerequisite: item?.test && PINNED_BLOCKED[item.test]?.prerequisite || null,
      confirmed: item?.confirmed === true,
    })),
    source: {
      git_head_sha: source.git_head_sha ?? null,
      clean_worktree: source.clean_worktree === true,
      evidence_valid: source.evidence_valid === true,
      expected_sha: source.expected_sha ?? null,
    },
  };
}
