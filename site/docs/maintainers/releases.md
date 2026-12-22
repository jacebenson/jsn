---
title: Release maintenance
---

Source-only release channels and maintenance notes.

## Releases and channels

## Install and update

For the newest changes from `main`, including changes that may be unstable:

```bash
npm install -g @jacebenson/jsn@dev
```

Dev builds check the dev channel for updates during normal use, at most once
per day. Run `jsn version --check` to check immediately. To install the newest
dev build, run `jsn upgrade` (alias: `jsn update`). It preserves your installed
channel and skips installation when no newer version is available. Use
`--dry-run` to print the npm command without network access or installation,
`--force` to reinstall, or `--channel dev|latest` to switch channels explicitly.
For example, `jsn upgrade --channel latest` returns to stable. npm installation
permissions still apply; the command does not elevate privileges automatically.

## Supported versions

Only the current release and the two preceding releases in each channel are
supported (three stable releases and three dev builds). For example, with
stable `4.3.11`, versions `4.3.11`, `4.3.10`, and `4.3.9` are supported.
Update to the newest version in your channel before reporting an issue.

Publishing uses npm trusted publishing (OIDC) and advances the channel's dist-tag.
CI/CD does not deprecate older versions or require an `NPM_TOKEN` secret. Older
versions remain available; their availability does not extend the support window.

The optional maintenance script `scripts/deprecate-old-versions.mjs` can preview
older versions with `node scripts/deprecate-old-versions.mjs latest` (or `dev`).
Applying deprecations with `--apply` requires npm authentication and
`NODE_AUTH_TOKEN`; it is separate from publishing. The script requires the
checkout's package version to match the channel's current npm tag.

## Publishing from the repository

Package commands run in `cli/`; the repository root is private and must not be published.
Production releases use the manual `Release: Prepare production release` workflow (`release-prod.yml`)
with `patch`, `minor`, or `major`. Dispatching it authorizes the full Ubuntu,
macOS and Windows offline CLI suite and the disposable `vendor-2` live YAML
acceptance suite (writes to disposable test resources, cleaned up per scenario);
no separate environment approval is required. It opens a generated release pull
request changing only `cli/package.json` and `cli/package-lock.json`; it never
merges, tags or publishes. The same workflow runs the full all-platform CLI
suite plus the `vendor-2` live YAML acceptance gate for that exact commit,
creates pending `Release validation` and required `Tests` checks on the exact
candidate SHA, then updates those same checks to terminal success only if
`prepare`, CLI validation and live acceptance all pass, otherwise terminal
failure. Ordinary `ci.yml` preserves the `Tests` job name for normal PRs and main
pushes, but uses `Release PR checks` on generated `release/v*` pull requests and
runs only ordinary affected-application checks there. It never invokes the
release verifier, so it cannot race or duplicate the authoritative `Tests`
check; required `Tests` on a release PR exists solely as exact-SHA release
evidence. The strict release-gate verifier still requires completed successful
trusted-main workflow metadata and exact candidate SHA when finalization uses
it. Merging the pull
request is the release authorization. The finalizer (`release-finalize.yml`)
detects the merged version bump, ensures one immutable version tag on the
merged commit, creates the GitHub release from generated notes, and dispatches
npm publishing for that exact tag. If validation fails or `main` advances,
close the pull request and run `Release: Prepare production release` again. A
missing, skipped or failing gate blocks the release. Do not push release tags or
publish locally as a substitute.

Pushes to `main` are validated once by CI, then promoted to `dev` and published
as a prerelease under npm's `dev` tag. Promotion triggers on that commit's
completed CI run, and the publish job refuses any commit without a passing
post-merge run, so a change is never on the dev channel ahead of its tests.
Release merges are normal reviewed `main` commits and the finalizer explicitly
dispatches promotion.

Versions include the workflow run number and attempt
(for example, `4.3.9-dev.123.1`); they do not move npm's stable `latest` tag.
The npm trusted publisher for `publish-dev.yml` must authorize the repository's
`dev` GitHub environment, alongside the production publishing configuration.

See [contribution rules](../../../AGENTS.md) and the workflow definitions under
[.github/workflows](../../../.github/workflows/).

## What ships in a release

A release publishes everything merged to `main` since the previous tag. There is
no long-lived release branch and no cherry-pick step, so the decision about what
ships belongs at the merge button, not at release time. The generated release
pull request only records the version bump, lockfile update, release notes and
release marker for the tree already on `main`; merging it authorizes tagging and
publishing that exact merged commit.

Before merging, answer one question: would this be fine on a user's machine
tonight? If yes, merge. If no, leave the pull request open. An open pull request
is the holding area, and a change that misses one release ships in the next one.
Nothing needs a label or a tag to be picked up, because a tag records a release
rather than an individual change.

Merged something that turned out to be wrong? Revert it in a pull request and
release again. Do not cherry-pick around it: `main` stays the single source of
truth, and `git log <previous-tag>..<new-tag>` lists exactly what shipped.

Do not let pull requests age. One that cannot merge within about a week should be
closed and reopened when it is ready, because a stale pull request drifts from
`main` and its CI results stop describing the current code.

## Shell tab-completion removed

JSN no longer provides `jsn completion` or the hidden shell generation interface.
Users may remove previously installed JSN completion snippets from shell startup
files and completion directories. Old snippets invoking the generator no longer
work. Use `jsn --help`, `jsn <command> --help`, or `jsn find --json` instead.
Command aliases and interactive record pickers are unchanged.