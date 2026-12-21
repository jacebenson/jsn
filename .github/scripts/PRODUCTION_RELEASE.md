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

`release-prod.yml` is the manual Prepare release workflow (`patch`, `minor`,
`major`). It checks out canonical `main`, refuses when a release pull request is
already open or the version/tag/branch exists, generates `cli/package.json`,
`cli/package-lock.json`, `cli/CHANGELOG.md` and `.github/release-intent.json`,
pushes a `release/vX.Y.Z` branch, opens a pull request, and dispatches the
trusted `release-pr-gate.yml` from `main` with the pull request number and exact
candidate SHA. It does not merge, tag, publish or push to `main`.

`release-pr-gate.yml` itself runs from trusted `main` (never from the release
branch), verifies provenance using main policy (bot-authored
canonical-repository pull request, `release/vX.Y.Z` branch, up-to-date main
ancestry, exact allowed diff and marker consistency), then runs `cli.yml` with
`full_suite: true` and the protected `vendor-2` YAML live-acceptance gate
(`yaml-live-acceptance.yml`) against the exact candidate SHA. Its final evidence
job records a successful `Release validation` check run on that candidate SHA
through the checks API. That job is not named `Tests`, avoiding a context
collision with ordinary CI.

The ordinary required `Tests` aggregator in `ci.yml` refuses to pass a
generated `release/vX.Y.Z` pull request unless the exact head SHA has that
successful `Release validation` check tied to a successful trusted-main gate
workflow run. After the gate finishes, rerun the PR's CI workflow on the same
SHA so `Tests` observes the check. If main advances and the branch is stale,
merge current `main` into the release branch without other changes, dispatch
`release-pr-gate.yml --ref main -f pr=<PR> -f sha=<new head>`, wait for success,
and rerun `Tests` for the new head; alternatively close the PR, delete the
release branch when no tag exists, and rerun Prepare release. Merging the pull
request is the release authorization.

`release-finalize.yml` runs on a `main` push that changes the release marker and
supports a manual retry with the exact merged SHA. It verifies the merged pull
request is a canonical bot-authored release merge, the merged tree equals Git's
expected integration of the parent main and approved pull request head (supporting
normal and squash merges even if main advanced), the marker/version bump/allowed
diff are exact, and the commit is on canonical main. It then independently
queries GitHub for a successful `Release validation` check and the exact
trusted-main `release-pr-gate.yml` workflow run at the approved pull request head
SHA and PR number before creating or reusing the single immutable `vX.Y.Z` tag
(refusing a tag that points elsewhere), creating the GitHub release from the
approved notes, and dispatching `publish-prod.yml --ref main`,
`promote-main-to-dev.yml --ref main`, and observational acceptance for the
exact tag. Retrying the same version/commit reuses the same tag and SHA.
`publish-prod.yml` keeps its trusted-main verifier, full all-platform validation
of the immutable tag SHA, `prod` environment and npm OIDC trusted-publishing
identity. Before publishing it inspects the npm registry: a new version publishes
only when it is newer than `latest`; an already published version is a no-op
only after verifying its SLSA provenance came from canonical
`.github/workflows/publish-prod.yml` and its digest matches, and a retry can
never move `latest` backwards. Missing, mismatched or uncertain registry or
provenance state fails closed. Development publishing is unchanged.

The `vendor-2` and `pdi` environment required-reviewer protections remain
unchanged; unattended live-instance approval changes are separate scope. See
`.github/scripts/acceptance/yaml-demo/README.md` for the workflow inputs, secrets,
BLOCKED allowlist, fork limitation and evidence requirements.

## Trust boundary

This is repository workflow hardening, not an independent authorization rule
at npm or GitHub. GitHub loads a tag-push workflow from the tagged revision,
and a manual workflow from its selected ref. A revision that replaces the
workflow itself could remove the checks. Older tags may contain the old
workflow. Release validation and live acceptance are dispatched only from
canonical `main` with an immutable candidate SHA; branch-dispatched YAML is not
trusted, and candidate code runs only after trusted provenance validation. The
workflow loads its helper from canonical main, and the live workflow only runs
from main. That does not force a different workflow revision to run these
checks. Main policy and GitHub-hosted runner tools are trusted. A normal main
advance after the fetch does not invalidate ancestry; a later forced history
rewrite is outside this snapshot check.

External enforcement would require separately managed repository/environment
ref restrictions or publisher policy. This change does not edit those settings
or add approval steps. No live publishing or OIDC exchange is exercised by the
local tests.

`.github/tests/production-release.test.js` documents the intentional workflow
ordering and source-selection invariants alongside offline Git fixtures.
Run it with `node --test .github/tests/production-release.test.js`, or use
`npm run test:workflows` for the complete workflow-tooling suite, after
`npm --prefix cli ci --ignore-scripts`.