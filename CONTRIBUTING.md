# Contributing to JSN

JSN is the ServiceNow CLI published as `@jacebenson/jsn`. Contributions arrive as pull requests against `main` at [github.com/jacebenson/jsn](https://github.com/jacebenson/jsn). This page covers setup, the commands we run before merging, and what to expect from review.

## Prerequisites

- **Node.js LTS, 24 or newer** (`cli/package.json` declares `engines.node >= 24.0.0`). Older release lines are not supported.
- **npm** (the version bundled with your Node.js LTS install is fine).
- **git**.

## Setup and verify

Run these from the repository root:

```sh
npm --prefix cli ci
npm test
npm run lint
```

`npm test` and `npm run lint` delegate to the published package in `cli/`. Run focused tests first while iterating, then the full suite and lint before you open or update a PR. Keep the real exit status — do not hide failures behind output-filtering pipelines.

Tests use Node's built-in test runner. New behavior needs outcome tests at the CLI boundary (exit code, JSON/text output, and the exact HTTP or SDK calls), written before the implementation. The full strategy is in [`cli/TESTING.md`](cli/TESTING.md).

The ordinary suite needs no ServiceNow instance. Live integration tests can create and delete records; they are opt-in and are not part of PR CI.

## Repository layout

- `cli/` — the published package (`@jacebenson/jsn`), entry `cli/bin/jsn.js` → `cli/src/cli.js`.
- `site/` — the Rails 8 documentation site and public docs API.
- `.github/` — CI workflows, scripts, and the workflow test suite (`npm run test:workflows`).

Do not recreate a root `docs/` directory; documentation sources live under `site/docs/`.

## Pull request expectations

1. Branch from current `main` and open the PR against `main`.
2. Keep the change scoped to the issue or feature it addresses. Unrelated refactors belong in a separate PR.
3. Run the tests and lint above on the revision you push.
4. Report failed, skipped, and unrun checks honestly in the PR description. A local pass does not replace CI on the PR revision, and a live-instance check must be described as such or not claimed.
5. Do not add a version bump or a release tag to a PR.

## Review policy

All contributions are PR-gated. Outside contributors do not receive write access: push to your own fork or branch and open a PR, and do not open branches in the upstream repository or push directly to `main`. A maintainer reviews the diff, CI must pass on the PR revision, and the maintainer merges.

For branches inside this repository (maintainers), the same rule applies: use a feature branch and a PR. Do not push directly to `main` and do not approve your own PR.

## Releases

The release workflows own version bumps, tags, and npm publication. A maintainer
starts a release from the manual Prepare release workflow, which opens a
generated release pull request; merging that pull request authorizes tagging and
publishing the exact merged commit. Do not bump the package version, edit the
lockfile for a release, or push release tags in a PR. See
[`site/docs/maintainers/releases.md`](site/docs/maintainers/releases.md) for the
channels and publishing flow.

## Deeper detail

- CLI and repository rules for agents and maintainers: [`AGENTS.md`](AGENTS.md)
- Test strategy and outcome-based testing policy: [`cli/TESTING.md`](cli/TESTING.md)
- Maintainer testing guide, CI workflow tests, and parity reports: [`site/docs/maintainers/testing.md`](site/docs/maintainers/testing.md)
- Domain model and design contracts: [`site/docs/maintainers/domain-model.md`](site/docs/maintainers/domain-model.md)
- Architecture decisions: [`site/docs/maintainers/architecture.md`](site/docs/maintainers/architecture.md)
- Documentation source index: [`site/docs/README.md`](site/docs/README.md)

## License

JSN is MIT licensed. By contributing you agree your contribution is licensed under the same terms.
