import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const WORKFLOW = 'ci.yml';

// The only paths a release commit may change to inherit its parent's CI run.
const VERSION_ONLY = new Set(['cli/package.json', 'cli/package-lock.json']);

function ghListRuns(repo, sha) {
  const raw = execFileSync('gh', [
    'api',
    `repos/${repo}/actions/workflows/${WORKFLOW}/runs?head_sha=${sha}&per_page=100`,
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return JSON.parse(raw).workflow_runs ?? [];
}

function gitDescribe(sha, cwd) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const [self, ...parents] = git('rev-list', '--parents', '-n', '1', sha).split(/\s+/);
  if (self !== sha) throw new Error(`Commit ${sha} is not available in this checkout`);
  return {
    parents,
    changedFiles: parents.length === 1 ? git('diff', '--name-only', parents[0], sha).split('\n').filter(Boolean) : [],
  };
}

// The dev channel republishes a commit CI already validated. Re-running the
// suite in the publish job was a second, identical validation of the same tree;
// this refuses to publish unless a completed post-merge CI run covered the exact
// commit, and refuses while that run is still going.
//
// Release commits are pushed with GITHUB_TOKEN, so no push workflow runs for
// them. They inherit their parent's validation only when the entire difference
// is the version bump.
export function verifyDevSource({ repo, sha, cwd = process.cwd(), listRuns = ghListRuns, describeCommit = gitDescribe }) {
  if (!/^[a-f0-9]{40}$/.test(sha ?? '')) {
    throw new Error('Expected the full 40-character commit SHA being published to dev');
  }
  const runs = (listRuns(repo, sha) ?? []).filter(run => run.head_sha === sha);
  const pending = runs.filter(run => run.status !== 'completed');
  if (pending.length > 0) {
    throw new Error(`CI is still ${pending[0].status} for ${sha}; publish the dev channel only after it finishes`);
  }
  // A pull-request run can carry the same SHA after a fast-forward merge. The
  // post-merge push run is the one that describes the commit on main.
  const passed = runs.find(run => run.event === 'push' && run.conclusion === 'success');
  if (passed) return { sha, runId: passed.id, conclusion: passed.conclusion, via: 'ci' };

  const seen = runs.filter(run => run.event === 'push').map(run => run.conclusion).join(', ') || 'none';
  const { parents, changedFiles } = describeCommit(sha, cwd);
  if (parents.length !== 1) {
    throw new Error(`No passing CI run for ${sha} and it is not a single-parent version bump; nothing on the dev channel publishes unvalidated commits`);
  }
  const unexpected = changedFiles.filter(file => !VERSION_ONLY.has(file));
  if (changedFiles.length === 0 || unexpected.length > 0) {
    throw new Error(`The post-merge CI run for ${sha} did not succeed (${seen}) and its diff is not a version bump alone: ${unexpected.join(', ') || 'no changes'}`);
  }
  const parentRuns = (listRuns(repo, parents[0]) ?? []).filter(run => run.head_sha === parents[0]);
  const parentPending = parentRuns.filter(run => run.status !== 'completed');
  if (parentPending.length > 0) {
    throw new Error(`CI is still ${parentPending[0].status} for parent ${parents[0]}; publish the dev channel only after it finishes`);
  }
  const parentPassed = parentRuns.find(run => run.event === 'push' && run.conclusion === 'success');
  if (!parentPassed) {
    const parentSeen = parentRuns.filter(run => run.event === 'push').map(run => run.conclusion).join(', ') || 'none';
    throw new Error(`The post-merge CI run for parent ${parents[0]} did not succeed (${parentSeen})`);
  }
  return { sha, runId: parentPassed.id, conclusion: parentPassed.conclusion, via: 'version-bump', validatedSha: parents[0] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = verifyDevSource({
      repo: process.env.REPO,
      sha: process.argv[2],
    });
    const source = result.via === 'version-bump' ? `version bump over ${result.validatedSha}` : 'CI';
    console.log(`Verified run ${result.runId} passed for ${source} at ${result.sha}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
