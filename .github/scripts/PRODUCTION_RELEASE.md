# Production publish guard

`publish-prod.yml` accepts only existing `vMAJOR.MINOR.PATCH` tags with no
leading zeroes or prerelease suffix. The tag must peel to a commit on the
history fetched from `https://github.com/jacebenson/jsn.git` main, and its
version must match `cli/package.json` at that commit. Branch names, arbitrary
SHAs and off-main tags are not publish inputs.

The verification job checks out canonical main, not the requested tag, and
runs its dependency-free verifier before any candidate package scripts. It
fetches the exact tag and complete main history, including when its starting
repository is shallow. Annotated and lightweight tags are supported. Tag-push
runs also compare the fetched tag with the event SHA. Publication checks out
only the verified immutable commit, checks HEAD and version again before
`npm ci`, and retains the prod environment and npm OIDC publishing. It relies
on the required all-platform `validation` job for the offline tests, lint and
`npm pack --dry-run` on that same immutable SHA instead of rerunning tests or
lint before publishing. Moving a tag after verification cannot change the
selected source commit.
Main ancestry means reachable history, not only the current main tip.

## Release pull requests

`release-prod.yml` is the manual `Release: Prepare production release` workflow
(`patch`, `minor`, `major`). Dispatching it authorizes the full offline CLI
suite and disposable `vendor-2` live YAML test writes (cleaned up per scenario);
no separate environment approval is required. It checks out canonical `main`,
refuses when a release pull request is already open or the version tag exists,
bumps only `cli/package.json` and `cli/package-lock.json`, pushes a
`release/vX.Y.Z` branch and opens a pull request. It does not merge, tag,
publish or push to `main`.

The same workflow then validates that exact release pull request commit with
`cli.yml` (`full_suite: true`) and the disposable `vendor-2` YAML
live-acceptance gate (`yaml-live-acceptance.yml`). After opening the pull
request it creates pending `Release validation` and `Tests` check runs on the
exact candidate SHA through the Checks API, then its `always()` evidence job
updates those same check runs in place to a terminal result: `success` only
when `prepare`, full CLI validation and live acceptance all succeed, otherwise
`failure` and a failed evidence job. If `prepare` fails after creating only one
pending check, the evidence job still finalizes that existing check to failure
whenever the candidate SHA is available, and fails without a false green. It
does not add a workflow job named `Tests`. Because a bot-created pull request
does not trigger ordinary `pull_request` CI, this automatic check publication is
the supported path; no manual `Tests` rerun is needed. Ordinary `ci.yml` keeps
the job name `Tests` for normal PRs and main pushes, but names its aggregate
`Release PR checks` on generated `release/v*` pull requests and runs only the
ordinary affected-application checks there. It never checks out or invokes the
release verifier, so it cannot produce a premature red check or race the
authoritative `Tests` check; required `Tests` on a release PR exists only as the
exact-SHA release evidence. The strict `verify-release-gate.mjs` verifier keeps
requiring a completed successful trusted-main `release-prod.yml` run with exact
candidate SHA and pull request metadata when finalization uses it. Merging the pull
request is the release authorization. If validation fails or `main` advances,
close the pull request and run `Release: Prepare production release` again. An
abandoned branch is reused only if its previous PRs are closed and unmerged,
its commit is the automation-owned version-only bump, and the tag does not
exist. An exact SHA lease prevents overwriting a concurrently changed branch.

`release-finalize.yml` runs on a `main` push that changes the version files. It
compares `cli/package.json` with its parent commit, verifies the lockfile
version, ensures one immutable `vX.Y.Z` tag points at the merged commit, creates
the GitHub release if missing, and dispatches `publish-prod.yml --ref main`,
`promote-main-to-dev.yml --ref main` and observational acceptance for the exact
tag. Pushing the tag with `GITHUB_TOKEN` starts no tag workflow, so those
explicit dispatches are required. `publish-prod.yml` keeps its trusted-main
verifier, full all-platform validation of the immutable tag SHA, `prod`
environment and npm OIDC trusted-publishing identity. Development publishing is
unchanged.

Dispatching `Release: Prepare production release` authorizes the disposable
`vendor-2` live YAML suite: `yaml-live-acceptance.yml` validates the candidate
from canonical `main`, then executes the candidate in `vendor-2` using the
existing environment variables/secrets with per-scenario cleanup. There is no
separate release-acceptance approval job or environment dependency. Routine
acceptance on `vendor-2` runs unattended; the separate `pdi` reviewer rule is
unchanged. Publication approval is the release PR merge. See
`.github/scripts/acceptance/yaml-demo/README.md` for the workflow inputs,
secrets, BLOCKED allowlist, fork limitation and evidence requirements.

## Trust boundary

This is repository workflow hardening, not an independent authorization rule
at npm or GitHub. GitHub loads a tag-push workflow from the tagged revision,
and a manual workflow from its selected ref. A revision that replaces the
workflow itself could remove the checks. Older tags may contain the old
workflow. Release preparation and live acceptance run only from canonical
`main` with an immutable candidate SHA; the manual
`Release: Prepare production release` dispatch is the authorization for
disposable vendor-2 write tests. Candidate code runs only after trusted
provenance validation. Main policy and GitHub-hosted runner tools are trusted.
External enforcement would require separately managed repository/environment
ref restrictions or publisher policy. No live publishing or OIDC exchange is
exercised by the local tests.

`.github/tests/production-release.test.js` and
`.github/tests/release-pr-flow.test.js` document the intentional workflow
ordering and source-selection invariants alongside offline Git fixtures.
Run them with `node --test .github/tests/production-release.test.js
.github/tests/release-pr-flow.test.js`, or use `npm run test:workflows` for the
complete workflow-tooling suite, after `npm --prefix cli ci --ignore-scripts`.
