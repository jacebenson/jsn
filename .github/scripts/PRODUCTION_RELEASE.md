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
`npm ci`, and retains tests, lint, the prod environment and npm OIDC publishing.
Moving a tag after verification cannot change the selected source commit.
Main ancestry means reachable history, not only the current main tip.

## Release pull requests

`release-prod.yml` is the manual Prepare release workflow (`patch`, `minor`,
`major`). It checks out canonical `main`, refuses when a release pull request is
already open or the version tag exists, bumps only `cli/package.json`
and `cli/package-lock.json`, pushes a `release/vX.Y.Z` branch and opens a pull
request. It does not merge, tag, publish or push to `main`.

The same workflow then validates that exact release pull request commit with
`cli.yml` (`full_suite: true`) and the release-approved `vendor-2` YAML
live-acceptance gate (`yaml-live-acceptance.yml`). Only after both jobs succeed does its
evidence job publish `Release validation` and the required `Tests` check runs on
the exact candidate SHA through the Checks API. It does not add a workflow job
named `Tests`. Because a bot-created pull request does not trigger ordinary
`pull_request` CI, this automatic check publication is the supported path; no
manual `Tests` rerun is needed. Ordinary release-branch `Tests` in `ci.yml`
still verifies the exact head SHA has the successful `Release validation` check
tied to a successful trusted-main `release-prod.yml` run, so checks from an
older commit cannot satisfy an updated branch. Merging the pull request is the
release authorization. If validation fails or `main` advances, close the pull
request and run Prepare release again. An abandoned branch is reused only if
its previous PRs are closed and unmerged, its commit is the automation-owned
version-only bump, and the tag does not exist. An exact SHA lease prevents
overwriting a concurrently changed branch.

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

Release acceptance is gated by the dedicated `release-acceptance-approval`
environment with required reviewers. `yaml-live-acceptance.yml` validates the
candidate from canonical `main`, waits for that approval job, then executes the
candidate in `vendor-2` using the existing environment variables/secrets without
a vendor-2 reviewer rule. Routine acceptance on `vendor-2` runs unattended; the
separate `pdi` reviewer rule is unchanged. Publication approval is the release
PR merge. See `.github/scripts/acceptance/yaml-demo/README.md` for the workflow
inputs, secrets, BLOCKED allowlist, fork limitation and evidence requirements.

## Trust boundary

This is repository workflow hardening, not an independent authorization rule
at npm or GitHub. GitHub loads a tag-push workflow from the tagged revision,
and a manual workflow from its selected ref. A revision that replaces the
workflow itself could remove the checks. Older tags may contain the old
workflow. Release preparation and live acceptance run only from canonical
`main` with an immutable candidate SHA; candidate code runs only after trusted
provenance validation. Main policy and GitHub-hosted runner tools are trusted.
External enforcement would require separately managed repository/environment
ref restrictions or publisher policy. The live acceptance approval relies on the
repository's `release-acceptance-approval` environment configuration. No live
publishing or OIDC exchange is exercised by the local tests.

`.github/tests/production-release.test.js` and
`.github/tests/release-pr-flow.test.js` document the intentional workflow
ordering and source-selection invariants alongside offline Git fixtures.
Run them with `node --test .github/tests/production-release.test.js
.github/tests/release-pr-flow.test.js`, or use `npm run test:workflows` for the
complete workflow-tooling suite, after `npm --prefix cli ci --ignore-scripts`.
