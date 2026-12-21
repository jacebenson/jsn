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
pushes a `release/vX.Y.Z` branch, opens a pull request, and dispatches
`release-pr-gate.yml` on that branch. It does not merge, tag, publish or push to
`main`.

`release-pr-gate.yml` verifies the release pull request provenance from trusted
main policy (bot-authored canonical-repository pull request, `release/vX.Y.Z`
branch, up-to-date main ancestry, exact allowed diff and marker consistency),
then runs `cli.yml` with `full_suite: true` for the exact release commit and the
protected `vendor-2` YAML live-acceptance gate (`yaml-live-acceptance.yml`). Its
final `Tests` job requires every gate to succeed. Merging the pull request is the
release authorization.

`release-finalize.yml` runs on a `main` push that changes the release marker and
supports a manual retry with the exact merged SHA. It verifies the merged pull
request is a canonical bot-authored release merge, the merged tree equals the
approved pull request head tree, the marker/version bump/allowed diff are exact,
and the commit is on canonical main; then it creates or reuses the single
immutable `vX.Y.Z` tag (refusing a tag that points elsewhere), creates the
GitHub release from the approved notes, and dispatches `publish-prod.yml --ref
main`, `promote-main-to-dev.yml --ref main`, and observational acceptance for
the exact tag. Retrying the same version/commit reuses the same tag and SHA.
`publish-prod.yml` keeps its trusted-main verifier, full all-platform validation
of the immutable tag SHA, `prod` environment and npm OIDC trusted-publishing
identity. Development publishing is unchanged.

The `vendor-2` and `pdi` environment required-reviewer protections remain
unchanged; unattended live-instance approval changes are separate scope. See
`.github/scripts/acceptance/yaml-demo/README.md` for the workflow inputs, secrets,
BLOCKED allowlist, fork limitation and evidence requirements.

## Trust boundary

This is repository workflow hardening, not an independent authorization rule
at npm or GitHub. GitHub loads a tag-push workflow from the tagged revision,
and a manual workflow from its selected ref. A revision that replaces the
workflow itself could remove the checks. Older tags may contain the old
workflow. The updated workflow refuses non-main manual dispatches and loads
its helper from canonical main, so candidate source cannot supply its own
verifier within this workflow. That does not force a different workflow
revision to run these checks. Main policy and GitHub-hosted runner tools are
trusted. A normal main advance after the fetch does not invalidate ancestry;
a later forced history rewrite is outside this snapshot check.

External enforcement would require separately managed repository/environment
ref restrictions or publisher policy. This change does not edit those settings
or add approval steps. No live publishing or OIDC exchange is exercised by the
local tests.

`.github/tests/production-release.test.js` documents the intentional workflow
ordering and source-selection invariants alongside offline Git fixtures.
Run it with `node --test .github/tests/production-release.test.js`, or use
`npm run test:workflows` for the complete workflow-tooling suite, after
`npm --prefix cli ci --ignore-scripts`.