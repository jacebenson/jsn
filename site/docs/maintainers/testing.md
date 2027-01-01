---
title: Maintainer testing guide
---

How jsn tests the CLI, what each test layer owns, and the rules for adding or
changing coverage.

## Test strategy

Test behavior at the boundary where it is observable, and put each behavior in
the cheapest layer that can prove it:

1. **Live YAML acceptance** proves real ServiceNow platform behavior: records,
   ACLs, approvals, Flow Designer, updates, cleanup and session context.
2. **Offline mocked YAML workflows** prove the real CLI command sequences,
   parsers, guards, JSON contracts, request payloads, denials and cleanup calls
   in-process without an instance or credentials.
3. **Focused contract tests** protect costly failures that a workflow cannot
   cover well: zero-write/confirmation guards, auth and redaction boundaries,
   malformed or inaccessible provider responses, XML/data-loss protections, and
   cross-platform path or line-ending behavior.

New tests are not automatic. Prefer extending existing workflow coverage over
adding another unit file. Add a focused unit test only when it defends one of
the costly failure classes above, and do not rewrite deleted tests as bulk
parameterized assertions just to increase the count.

## Running checks

From the repository root:

```sh
npm --prefix cli ci
npm test
npm run lint
npm run test:workflows
node .github/scripts/check-docs.mjs
```

- `npm test` runs the offline CLI suite and prints
  `Offline registered tests: N; duration: D ms (informational)`.
- `npm run test:workflows` runs GitHub tooling tests and selector/live-gate
  contract tests in `.github/tests/`.
- `node .github/scripts/check-docs.mjs` checks Markdown paths, relative links
  and packaged README paths without fetching external URLs.
- Run focused checks first during development, then the full suite and lint
  before pushing. Keep the actual exit status.

For the live acceptance suite, see `.github/scripts/acceptance/yaml-demo/README.md`.
The supported gate path is the protected GitHub workflow below; local runs use
the same runner and credentials setup documented there.

## Offline CLI suite

### Outcome policy

`cli/scripts/test.mjs` reads Node's final test-runner summary through
`cli/scripts/test-count-reporter.mjs` and preserves the runner's nonzero exit
status. A summary must have a positive registered count, nonnegative integer
outcome counts that add up to that total, and zero failures or cancellations.
Missing, malformed or incomplete summaries fail. `.github/workflows/cli.yml`
saves the summary on the Ubuntu lane and independently validates it with
`.github/scripts/check-test-budget.mjs` using the same rules.

Count and duration are informational; neither has a numeric gate. Duration is
reported from the final runner event when available. Coverage decisions follow
the outcome and costly-failure rules above.

Keep tests fast and deterministic: use fixture credentials/transports, no live
instance or real keyring, no multi-second sleeps or real-time polling loops, and
keep ordinary test files under about two seconds where practical. Do not weaken
assertions or guards to make a test pass; if a prerequisite is unavailable,
report the platform gap instead of faking state.

### Manual affected-test selector

`.github/scripts/affected-tests.mjs` remains available for local or manual
diagnosis, choosing offline CLI tests from
`git diff --name-status -z -M <base> <head>`. The selector is deliberately
small: an explicit `COMMAND_FAMILIES` map connects concrete command source files
or directories to focused test files; it does not infer a dependency graph.

For a selected diff it always runs all twelve offline mocked YAML workflow cases
(`cli/test/yaml-workflow-mocks.test.js`). Changed `.test.js` files run
themselves. It falls back to the complete offline suite for shared or unknown
source paths, dependencies/config (`cli/package*.json`), CLI tooling/scripts,
test helpers/fixtures/support, `.github`/CI, website or unknown repository paths,
empty diffs, deletions, renames, copies and unhandled diff statuses. It logs the
changed paths, families, fallback reason and selected tests. A selector error or
missing/empty/malformed selection fails loudly instead of running zero tests.

Automatic PR CI does not use the selector: PRs and ordinary pushes to `main` run
the full offline CLI suite on Ubuntu and run an explicit focused selection on
macOS and Windows from `.github/scripts/platform-cli-tests.mjs` (paths, quoting,
real subprocesses, credential backends and application packaging). That selection
must resolve to non-empty existing `cli/test/*.test.js` files and fails without a
full-suite fallback; it prints the selected file count. `.github/workflows/cli.yml` has no standalone manual trigger.
`release-prod.yml` (dispatched from trusted `main`) and `publish-prod.yml` call
that workflow with `full_suite: true` for the exact release pull request commit
and immutable tag commit, and gate release evidence/publish on it; the live YAML
gate also runs for the release candidate after the manual
`Release: Prepare production release` dispatch authorizes disposable `vendor-2`
writes, then executes in `vendor-2` without a separate approval job.
`release-prod.yml` creates pending `Release validation` and required `Tests`
checks as soon as the generated candidate PR exists, then always updates them in
place to terminal success only when `prepare`, CLI validation and live
acceptance all pass (otherwise terminal failure and a failed evidence job).
Ordinary `ci.yml` keeps `Tests` for normal PRs and uses `Release PR checks` on
generated release PRs, running only affected-application checks and never
invoking the release verifier, so it cannot race the authoritative `Tests`
check; required `Tests` on a release PR comes solely from exact-SHA release
evidence. Locally,
`--all`, `JSN_FULL_SUITE=1` or a manual `--out`/`JSN_SELECTED_TESTS_FILE` run
remain available for diagnosis.

### Optional checks

- **Mutation testing:** `npm --prefix cli run test:mutation` runs the opt-in
  Stryker check for `src/mutations.js` using `npm test`-style debug/assertion
  tests. Reports stay local under `cli/reports/mutation/`; it is not a CI gate.
- **Native packed-artifact smoke:** the opt-in `native-smoke-experiment` label
  runs the packaged-tarball smoke on same-repository PRs. It is separate from
  the required CLI matrix and does not alter shared runner settings.

## Offline mocked YAML workflows

`cli/test/yaml-workflow-mocks.test.js` has one normal `npm test` case for every
scenario directory under `.github/scripts/acceptance/yaml-demo/`, including the
two scenarios whose live prerequisites are expected to report `BLOCKED`.

`cli/test/helpers/yaml-workflow-mock.js` runs the real CLI parser, guards,
handlers and JSON envelopes in-process against a scripted HTTP transport. It
provides in-memory Table API CRUD plus per-scenario routes for attachments,
GraphQL, SLA/IRE scripts, XML export, import, and safe-edit/delete counts. It is
not a ServiceNow engine: it executes no scripts, flows, business rules,
transforms or ACLs, and never uses an instance, credentials or network. Generic
table queries only evaluate `=`, `!=`, `IN`, `STARTSWITH`, `ISNOTEMPTY` and
`ORDERBY`; unsupported tokens fail explicitly rather than matching every row, so
new query syntax needs an explicit scenario route.

Each mocked case proves command sequence, saved IDs/branching, expected denials
with zero writes, request payload shapes, bounded polling/assertions and cleanup
calls that can be proved offline. It does not copy live YAML assertions
line-for-line; live platform semantics stay in the YAML acceptance suite.

An inventory test compares scenario directories containing `scenario.yaml`, the
coverage map below and the declared mock cases. It fails on missing, stale or
unmatched mappings; a deliberately live-only scenario needs an explicit
live-only exception with a reason in the test and this map.

When coverage is warranted, add both an offline mock and a matching live YAML
scenario by default; when one leg is impractical, document why.

### Scenario-to-test coverage map

| YAML scenario | Mocked `npm test` case (in `yaml-workflow-mocks.test.js`) | Deliberately live-only |
| --- | --- | --- |
| `group-lifecycle` | `group-lifecycle scenario: setup, two update cases, exact delete and context readback` — context capture, absent read, setup create, two updates, exact delete. | Admin ACL/update-set capture and live session-picker stability. |
| `change-authorization-lifecycle` | `change-authorization-lifecycle scenario: change create, approval submit/approve, and exact cleanup` — change create, approval transitions, exact cleanup. | Provider approval records/ACL transitions and update-set capture. |
| `inbound-email-reply-notification` | `inbound-email-reply-notification scenario: config persistence, why evidence, and exact cleanup` — config persistence, script payload, why evidence, cleanup. | Inbound email delivery, script and condition evaluation. |
| `inbound-rest-automation` | `inbound-rest-automation scenario: scripted REST API, business rule, inbound incident, and exact cleanup` — API/rule payloads, endpoint call, cleanup. | Real scripted REST and rule execution, provider inserts/ACLs. |
| `5-import-transform-dedup` | `5-import-transform-dedup scenario: transform map, preview, sync load, repeat dedup and exact cleanup` — dry-run zero-write, sync load, dedup, cleanup. | Provider transform/coalesce execution and import processing; DDL cleanup stays live. |
| `6-flow-author-revision` | `6-flow-author-revision scenario: write-guard refusal, authored flow/version readback, unlock no-op, exact delete and cleanup` — refusal, readback, catalog variable lookup, unlock, delete. | Flow Designer GraphQL create/update, safe-edit lease, real publish/capture polling. |
| `7-incident-routing-sla` | `7-incident-routing-sla scenario: group/incident routing, SLA polling and repair preview, and cleanup` — routing, bounded retry, dry-run zero-write, cleanup. | Live SLA engine/background script execution, ACL priority lookup and repair plan. |
| `8-scoped-app-lifecycle` | `8-scoped-app-lifecycle scenario: BLOCKED prerequisite gate plus local init/build with zero instance writes` — expected blocked read, local build. | Live install/upgrade writes and provider app jobs; fixture provisioning stays live. |
| `9-update-set-promotion` | `9-update-set-promotion scenario: create, complete, export XML, offline inspect, restore context and delete set` — create/complete/export/offline inspect/cleanup. | Update-set ACL/complete semantics and server-side export XML generation. |
| `10-mid-ecc-discovery-ire` | `10-mid-ecc-discovery-ire scenario: BLOCKED MID prerequisite gate and read-only IRE preview payload` — expected blocked read, read-only preview. | Actual MID discovery/queue/events and live IRE insert execution. |
| `11-knowledge-attachment-search` | `11-knowledge-attachment-search scenario: article, attachment bytes, GraphQL readback, codesearch and cleanup` — article/attachment/hash query/codesearch/cleanup, plus attachment replace, delete, download-all and their refusals. | Real attachment transport, live KB GraphQL engine and code search index. |
| `catalog-approval-lifecycle` | `catalog-approval-lifecycle scenario: order, bounded approval poll, denial zero-write, task denial, close polls and cleanup` — order, poll, denial, task completion, cleanup. | Real non-admin actor ACLs, catalog flow provisioning/execution and generated records. |
| `synthetic-app-acceptance` | `synthetic-app-acceptance scenario: shared scoped app, ATF steps/run, diagnostics fix and exact cleanup` — offline mock of scoped app/table setup, server-side ATF steps/result readback, diagnostics rule-abort rejection/evidence/fix, native uninstall and context restore. | Real ATF step-config/input validation and browser-runner execution, provider ACLs, native app uninstall worker and app-scoped update-set capture. Live-proven on `dev506821`; still listed in `PENDING_LIVE_SCENARIOS` because the browser-runner prerequisite is not guaranteed in unattended runs. |

## Focused contract tests to keep

Keep direct, outcome-based contract tests for expensive or dangerous failures:

- **Zero-write and destructive guards:** read-only/preview/confirmation,
  scope/update-set selection, flow authoring write guards, record delete/revert/
  undelete/bulk, update-set import/delete, and app uninstall/publish
  planning and refusal.
- **Auth, credentials and redaction:** login/recovery, MFA, credential storage
  and transport, Basic/OAuth/session behavior, impersonation/elevation, and
  browser launch.
- **Malformed or inaccessible providers:** ACL/access errors, codesearch,
  decision tables, plugins/extensions/inventory, MCP, HTML/empty replies, and
  REST message logs.
- **Data loss and cross-platform behavior:** XML/update-set byte handling,
  CRLF/BOM and Windows paths, import/export, MID Server lifecycle/preflight,
  docs path containment, and credential storage paths.

Command wiring, help-text permutations, formatting variants, parser internals
and duplicate CRUD matrices belong in workflows or live acceptance, not new
unit files. Use `node:test`; test observable CLI outcomes (exit status, JSON
envelope, exact HTTP/SDK calls) rather than internal helpers.

## Live YAML acceptance

The live suite under `.github/scripts/acceptance/yaml-demo/` drives ordinary
`jsn` commands through real ServiceNow data workflows. Scenarios are data-only
YAML plus fixtures, declare owned resources, assert outcomes, and clean up their
owned rows and restore prior context. Credentials are generated at runtime and
passed through stdin; no passwords or secrets belong in scenario YAML, argv,
reports or logs.

### Protection and gate

`.github/workflows/yaml-live-acceptance.yml` is the reusable live YAML gate. It
is called via `workflow_call` only (no standalone manual trigger), accepts an
exact full `sha`, runs only from canonical `jacebenson/jsn`
`refs/heads/main`, and guards that the candidate commit is reachable from a
canonical origin branch. The `live-yaml` job waits on `validate`, uses
`vendor-2` only for the existing configuration and secrets, and has no
automatic PR or main-push trigger. The manual
`Release: Prepare production release` dispatch is the authorization for
disposable `vendor-2` test writes; there is no separate approval job or
environment dependency. Routine `acceptance.yml` reads on `vendor-2` remain
unattended; the separate `pdi` mutation reviewer rule is unchanged.
Same-repository PRs and release candidates are tested only through the trusted
`main` release prepare dispatch with the exact candidate SHA; branch-dispatched
YAML and fork PR heads are refused and cannot access environment secrets.

The workflow checks out the exact candidate SHA, verifies a clean worktree, runs
`run-all.mjs` with `--expect-sha`, evaluates the pinned gate, and uploads only
scrubbed `aggregate.md`, `aggregate.json`, `gate.json` and `report-*.json`
artifacts. Dirty or stale evidence is `INVALID` and fails. The gate requires
zero `FAIL`. Only the pinned allowlist in
`.github/scripts/acceptance/gate.mjs` may be `BLOCKED`:

- `8-scoped-app-lifecycle` — fresh scoped-app fixture absent
- `10-mid-ecc-discovery-ire` — no Up+validated MID Server

Any new, renamed or unconfirmed `BLOCKED` result fails. `release-prod.yml`
calls this workflow as a required job for the exact release pull request commit
alongside all-platform CLI validation, creates pending `Release validation` and
required `Tests` checks for that candidate SHA, and updates them to terminal
success only after all jobs pass (otherwise terminal failure, including
finalizing already-created pending checks when `prepare` partially fails);
ordinary `Tests` on release branches is renamed `Release PR checks` and reports
affected-application checks only without invoking the release verifier.
`release-finalize.yml`
tags the merged version bump and dispatches publication; keep the required
`Tests` check as the PR status check. The live YAML gate is a protected
manual/release evidence lane, not a normal feature PR job.

The workflow reuses the existing environment configuration names
(`JSN_VERIFY_ENABLED`, `JSN_INSTANCE_URL`, optional `JSN_OAUTH_CLIENT_ID`,
`JSN_OAUTH_TOKEN`, `JSN_OAUTH_REFRESH_TOKEN`) with in-memory OAuth refresh and an
isolated non-secret admin profile. Raw credentials or instance host/origin are
never logged or uploaded.

Operator commands, scenario authoring, actor fixtures and troubleshooting live
in `.github/scripts/acceptance/yaml-demo/README.md`. Do not upload or describe
mock output as live acceptance; a passing offline mock does not replace the
protected live gate.

## Brief history

Early suites were AI-generated and unit-heavy (thousands of tests). They were
pruned twice in favor of this smaller workflow-first suite, offline mocked CLI
workflows for every YAML scenario, and the protected live YAML acceptance gate.
