import { execFileSync } from 'node:child_process';

// Full commit identity and cleanliness of the exact checkout that produced
// evidence. A short SHA, dirty worktree, or moving HEAD can never qualify as
// valid evidence.
export function parseExpectedSHA(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !/^[a-f0-9]{40}$/.test(value)) {
    throw new Error('Expected candidate SHA must be a full 40-character lowercase hex commit SHA');
  }
  return value;
}

export function captureSourceState(cwd) {
  try {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (!/^[a-f0-9]{40}$/.test(head)) throw new Error('git rev-parse HEAD returned an invalid commit SHA');
    const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { head, clean: status.trim() === '', error: null };
  } catch (error) {
    return { head: null, clean: false, error: error.message };
  }
}

export function evaluateSourceIdentity({ start, end, expectedSHA = null }) {
  const expected = parseExpectedSHA(expectedSHA);
  const head = start?.head ?? null;
  const headValid = typeof head === 'string' && /^[a-f0-9]{40}$/.test(head);
  const sameHead = Boolean(headValid && end?.head === head);
  const cleanWorktree = Boolean(start?.clean === true && end?.clean === true && sameHead);
  const shaMatchesExpected = expected ? Boolean(headValid && head === expected) : null;
  const reasons = [];
  if (start?.error) reasons.push(`git source read failed at start: ${start.error}`);
  if (end?.error) reasons.push(`git source read failed at end: ${end.error}`);
  if (!headValid) reasons.push('tested git head SHA unavailable');
  if (start && start.clean !== true) reasons.push('worktree dirty at start');
  if (end && end.head !== head) reasons.push('git head changed during run (stale evidence)');
  if (end && end.clean !== true) reasons.push('worktree dirty at end');
  if (expected && !shaMatchesExpected) reasons.push(`tested head ${head || 'unknown'} does not match expected ${expected}`);
  return {
    git_head_sha: head,
    clean_worktree: cleanWorktree,
    clean_worktree_at_start: start?.clean === true,
    clean_worktree_at_end: end?.clean === true,
    head_unchanged: sameHead,
    expected_sha: expected,
    sha_matches_expected: shaMatchesExpected,
    evidence_valid: reasons.length === 0,
    invalid_reasons: reasons,
  };
}
