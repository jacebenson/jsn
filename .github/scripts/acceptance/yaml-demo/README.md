# YAML scenario proof

A tiny, data-only proof for driving the real `jsn` CLI. No callbacks, loops,
generic XML generator, or registry layer: YAML lists `argv` arrays and plain
expectations. Scenarios are business-only; host and profile come from runtime
flags, never scenario constants.

For normal PR feedback, `cli/test/yaml-workflow-mocks.test.js` maps one offline
`npm test` case to each runnable scenario here (including expected-`BLOCKED`
prerequisite gates). The mock replaces only the HTTP transport and runs the real
CLI in-process; see the scenario-to-test coverage map in
`site/docs/maintainers/testing.md`. Live YAML remains the proof for platform
engine and provider behaviour.

## Run

From the repository root, with dev dependencies available (`cli/node_modules`
or `npm --prefix cli ci`):

```sh
node .github/scripts/acceptance/yaml-demo/run.mjs \
  .github/scripts/acceptance/yaml-demo/group-lifecycle/scenario.yaml --validate

node .github/scripts/acceptance/yaml-demo/run.mjs \
  .github/scripts/acceptance/yaml-demo/group-lifecycle/scenario.yaml \
  --profile dev506821 \
  --expect-instance https://dev506821.service-now.com \
  --expect-user admin \
  --require-admin
```

Unattended run-all (`run-all.mjs`, ordinary Node, plain child processes of
`run.mjs`, no AI runtime):

```sh
node .github/scripts/acceptance/yaml-demo/run-all.mjs \
  --profile dev506821 \
  --expect-instance https://dev506821.service-now.com \
  --expect-user admin \
  --require-admin \
  --expect-sha "$(git rev-parse HEAD)" \
  --out /path/to/run-dir
```

Real non-admin Basic-auth profiles for scenarios that name actors (`profile:
requester|approver|fulfiller`) come from a private 0600 actors file mapping each
symbolic name to `{ profile, config_dir }`; `config_dir` is an isolated private
0700 `XDG_CONFIG_HOME` root. The catalog helper provisions run-owned human users
without a direct `web_service_access_only` override, grants the declared minimal
roles, reads back exact raw identity/`web_service_access_only` plus direct and
effective role evidence before any Basic login, creates isolated Basic profiles,
runs the scenario with `--actors-file`, and cleans users, role links, profiles
and temp files in `finally` without printing passwords. Provisioning failures
before the callback retain structured allowlisted provisioning/cleanup evidence
(including the cleanup result) and scrub generated secrets; `run-all.mjs`
records that evidence as `actor_provisioning`/`actor_cleanup` in the failure
aggregate.

```sh
node .github/scripts/acceptance/yaml-demo/catalog-actors.mjs \
  --profile dev366743 \
  --expect-instance https://dev366743.service-now.com \
  --expect-user admin \
  --require-admin \
  --report /path/outside/repo/report.json
```

The helper exports `withCatalogActors(options, callback)` and
`runCatalogScenario(options)`. `run-all.mjs` uses `withCatalogActors` for
`catalog-approval-lifecycle`, passing the private temporary actors file and
cleaning the actor users, role links, profiles and temp files afterward. A
direct `run.mjs` invocation with actor steps needs `--actors-file PRIVATE_JSON`;
without it the runner refuses before any CLI call.

`run-all.mjs` verifies runtime preflight, snapshots the original context, creates
and selects ONE owned in-progress capture update set, runs the independent
`5-import-transform-dedup`, `group-lifecycle`, `change-authorization-lifecycle`,
`inbound-rest-automation`, `inbound-email-reply-notification`,
`6-flow-author-revision` and `7-incident-routing-sla` scenarios concurrently,
then serializes `11-knowledge-attachment-search`, `catalog-approval-lifecycle`
(with actor provisioning) and `9-update-set-promotion` (suite 9 last). It
serializes ServiceNow session-picker reads and context-guarded steps across the
concurrent processes with a lock under `--out`, because concurrent picker reads
for one authenticated profile are not reliable. It restores the original
scope/update set before deleting only the owned capture rows and owned update
set, verifies the original context, owned-set absence and actor cleanup, and
exits nonzero on any scenario failure, read failure or cleanup failure. It runs
read-only prerequisite checks for suites 8 and 10 and reports them `BLOCKED` with
exact reasons rather than running or faking passes. Each child report,
`aggregate.json` and `aggregate.md` are written under `--out` (including the
suite 9 export XML moved there).

Every aggregate records the tested source identity: full 40-character
`git head SHA`, `clean_worktree` boolean, worktree cleanliness at start and end,
and whether HEAD stayed unchanged. Pass `--expect-sha FULL_SHA` to require the
tested checkout to match one exact candidate commit. A dirty start/end worktree,
a failed Git read, a HEAD change during the run, or a SHA mismatch makes
`aggregate.source.evidence_valid` false, marks `aggregate.ok` false/status
`FAIL`, labels `aggregate.md` as **STALE OR DIRTY EVIDENCE (INVALID)**, and
exits nonzero. Evidence from a dirty or stale checkout is never usable PR or
release evidence.

### Live workflow and release gate

`.github/workflows/yaml-live-acceptance.yml` is the reusable live YAML gate. It
has only `workflow_call`, with one required exact input: `sha`, a full
40-character lowercase commit SHA.

- **When it runs:** there is no automatic PR, main-push or standalone manual
  trigger, because ordinary PR CI receives no protected instance secrets. The
  manual `Release: Prepare production release` workflow (`release-prod.yml`),
  dispatched from canonical `main`, calls it via `workflow_call` for the exact
  generated release branch commit after creating the release pull request. That
  manual dispatch is the authorization for disposable `vendor-2` test writes;
  no separate release acceptance approval job or environment is required. No
  automatic lane runs writes on the older acceptance workflow.
- **Fork limitation:** the workflow is only loadable from canonical
  `jacebenson/jsn` on `refs/heads/main`, and the guard accepts only a commit
  reachable from canonical origin branches (`main` or a same-repository branch).
  Branch-dispatched YAML is not trusted (this workflow has no dispatch trigger).
  Fork PR heads are not present in canonical branch refs and are refused; fork
  PRs cannot access the environment or its secrets automatically. Fork
  contributors need a maintainer to mirror the commit on a same-repository
  branch/PR before live evidence can be produced.
- **Environment and authorization:** the `live-yaml` job depends only on
  `validate`, uses the `vendor-2` environment only for its existing
  configuration and secrets, and has no separate reviewer job. Scenario cleanup
  removes owned rows and restores prior context. Routine acceptance on `vendor-2`
  stays unattended; the separate `pdi` review rule is unchanged. Secrets are
  never available to PRs from forks or to the unprivileged validation job.
- **Configuration:** no new secrets are introduced. The `vendor-2` environment uses
  `JSN_VERIFY_ENABLED=true`, `JSN_INSTANCE_URL`, optional
  `JSN_OAUTH_CLIENT_ID` as variables, and `JSN_OAUTH_TOKEN` (legacy fallback)
  plus `JSN_OAUTH_REFRESH_TOKEN` as secrets — the same names and protected OAuth
  pattern as `.github/workflows/acceptance-target.yml`. The runner refreshes in
  memory with `oauth-environment.mjs`, seeds only a non-secret isolated
  `acceptance-ci` OAuth admin profile (`read_only: false`) in a private temporary
  home, passes the refreshed access token only by child environment, and removes
  the private directory on exit. Raw tokens, refresh tokens, instance origin and
  host are scrubbed from logs and uploaded artifacts.
- **Runner SHA cleanliness:** the workflow validates the candidate SHA from
  canonical `main` using a trusted guard script, checks out only that exact SHA,
  verifies `HEAD` equals the input SHA and the worktree is clean before
  installing dependencies or running the suite, and writes outputs under the
  runner temp directory (outside the checkout). `run-all.mjs` independently
  captures the start/end full SHA and clean-worktree boolean with
  `--expect-sha`; any mismatch or dirty state fails the run and is visibly marked
  invalid in `aggregate.json`/`aggregate.md`.
- **Artifacts and gate:** the script runs the full unattended `run-all.mjs`
  against the canonical vendor-2 target with `--require-admin`, evaluates the aggregate with
  `gate.mjs`, writes sanitized `aggregate.md`, `aggregate.json`, `gate.json` and
  scrubbed per-scenario `report-*.json` files, appends the sanitized summary to
  the workflow step summary, and exits nonzero on any refusal, failure, invalid
  source identity or gate violation. The sanitized artifact is uploaded with the
  exact SHA and run/attempt in its name.
- **BLOCKED policy:** the gate requires zero `FAIL`, all results `PASS`, and the
  exact pinned runnable scenario inventory in `EXPECTED_PASS_SCENARIOS` (verified
  against the `yaml-demo/*/scenario.yaml` directories) appearing once each. The
  inventory covers ten runnable scenarios (all in the required PASS gate/run-all
  inventory); missing, incomplete, duplicate or
  unexpected result entries fail the gate. Only the pinned explicit
  allowlist (`PINNED_BLOCKED`) in `.github/scripts/acceptance/gate.mjs` may
  report `BLOCKED`: `8-scoped-app-lifecycle` (confirmed prerequisite: fresh
  disposable scoped app fixture absent, uninstall/reset unsupported) and
  `10-mid-ecc-discovery-ire` (confirmed prerequisite: no Up+validated MID
  Server). A new scenario name, a changed reason, duplicate or unconfirmed
  blocked entry, missing pinned `BLOCKED` entry, or any unexpected `BLOCKED`
  path fails the gate, and reported counts/path totals must reconcile with the
  exact expected inventory.
- **Gate visibility:** in `Release: Prepare production release`
  (`release-prod.yml`, dispatched from `main`), the reusable workflow is the
  `Live YAML acceptance gate` job. After creating the candidate PR, `prepare`
  creates pending `Release validation` and required `Tests` checks on the exact
  candidate SHA. The final `Record release validation result` job uses
  `always()` and requires `prepare`, `cli-validation` and `live-acceptance` with
  no `continue-on-error`; it updates those same check runs to terminal `success`
  only when all three pass, otherwise `failure` (and fails the job). Existing
  pending checks are still finalized to failure when `prepare` partially failed
  if the candidate SHA is available. Ordinary `ci.yml` keeps the `Tests` job
  name for normal PRs and uses `Release PR checks` on generated release PRs, so
  only the release workflow owns the required `Tests` result there. The ordinary
  aggregate runs affected-application checks only and never invokes the release
  verifier; required `Tests` remains pending/failed unless release evidence
  completes it successfully for the exact candidate SHA. Keep the existing
  required `Tests` check in branch protection/rulesets for PR merges; the live
  gate remains a release-only lane, not a normal feature PR check.

### New coverage rule

Most behavior changes do not automatically need a new test. Add coverage only
when it protects a costly failure, a real user workflow, a safety/guard
contract, or a provider interaction worth proving. When new coverage is
warranted, the default is **both** an offline mocked workflow test under
`cli/test/` and a matching live YAML E2E scenario under
`.github/scripts/acceptance/yaml-demo/`. If one leg is impractical, record the
explicit live-only or mock-only reason and update the scenario-to-mock coverage
map in the same change.

`--validate` is offline: it parses the scenario and assets without a profile,
credentials, or CLI call. Live runs require `--profile NAME` and
`--expect-instance URL`; `--expect-user NAME` and `--require-admin` are optional.
The runner loads `js-yaml` through `createRequire` from `cli/package.json`
(existing dev dependency; nothing is added) and invokes `cli/bin/jsn.js`.

## Preflight before any scenario step

1. `auth status --local --details --json` with `--profile NAME` selects the row
   by `.name` (never `profiles[0]`) and compares the normalized origin with
   `--expect-instance` exactly. No live request happens before this check.
2. `auth status --details --json` verifies the live identity and origin; if
   `--expect-user` is set, `verified_as` must match it. The verified user becomes
   `${runtime.user}`.
3. With `--require-admin`, `users roles <runtime.user> --role admin --json` must
   prove a visible active `admin` row for that exact user. This is positive
   role-row proof (`coverage: visible_rows_only`), not a claim that absence is
   complete; no positive row refuses before any scenario command.

Any preflight refusal stops before scenario steps and `cleanup`.

## Operational rules

- **Real discovery first**: run one batched real-response discovery (CLI help/schema plus read-only identity and resource reads) and save the actual JSON shapes before writing expectations. Do not guess field types or assert on cosmetic delete messages.
- **One owner end-to-end**: one worker owns a live scenario through implementation, offline regression, live run, reconciliation and cleanup. No handoffs or concurrent live writers on the same profile.
- **Shared fixtures per suite**: create one owned fixture in `setup`, reuse it across named `cases`, and remove it once in `cleanup` (`finally`). Do not recreate the same fixture per case.
- **Frozen, boring runner**: keep `run.mjs` data-only and small; after its regression tests pass, freeze it for the live run. Do not add per-scenario hooks, callbacks, loops, schedulers or concurrency DSL.
- **Safe independent parallelism only**: ordinary independent read-only probes may run concurrently (for example `Promise.all` over two `groups list` queries). Keep profile picker, impersonation, shared update-set context and all writes exclusive. Report actual measured `process.hrtime.bigint()` timings and CLI call counts; never invent speedup claims.

## Scenario contract

- `${run.name}` is generated once per run from `run.prefix` (timestamp + random
  hex); `${run.slug}` is the same value with underscores for table/identifier
  names; `${runtime.user}` comes from live preflight; saved variables such as
  `${group_id}` come from a step's `save` JSONPath.
- A scenario uses either the legacy flat `steps:` list or grouped
  `setup:` + `cases:` sections (not both). `setup` runs once before any case;
  each `cases` item has a unique `name` and its own `steps:` that reuse setup
  variables and saved IDs. The first failed case stops later cases, and
  `cleanup` still runs once in `finally`.
- `argv` is an array of CLI arguments. Steps only interpolate `${...}` strings.
- `profile: symbolic_name` runs that step under the actors-file profile and
  isolated `XDG_CONFIG_HOME`/`XDG_CACHE_HOME`; default steps stay on the admin
  `--profile` and its environment. The actors file must be mode 0600, each
  `config_dir` mode 0700, and ambient `SN_*`/`SERVICENOW_*` variables are
  removed for actor spawns so stored profile credentials are used. No actor
  profile name or secret is written in scenario YAML.
- `data_file` names a scenario-relative YAML asset. The runner interpolates it,
  parses YAML, and writes a task-local JSON file with mode `0600`; `${data_file}`
  in `argv` is that JSON path passed to the CLI's real `--data-file` option.
- `save` maps a variable to a dotted JSONPath in the `--json` envelope.
- `expect.exit` checks the process exit; `expect.json` checks dotted JSONPath
  equality against strings/booleans/numbers/arrays/objects. `expect.ok` defaults
  to `true`; `expect.ok: false` with a nonzero `expect.exit` and optional
  `expect.code` asserts an expected denial. A JSON envelope is still required
  for expected failures (missing/non-JSON output fails), unexpected success
  fails, and failed steps never `save`.
- Every `preflight`, `setup`, `step` and `cleanup` outcome reports its
  `duration_ms` (monotonic `process.hrtime.bigint()`) and actual `calls`; the
  report `summary` aggregates `duration_ms`, `cli_calls`, `setup`, per-case
  `cases` and `cleanup` counts.
- `cleanup` runs in `finally` after normal-step failure. A cleanup step whose
  placeholders are unresolved (for example no saved `group_id`) is skipped
  without running the CLI; it never substitutes a guessed ID or resolves by name.
  The skipped cleanup step marks the run failed (`ok: false`, nonzero exit) so
  skipped cleanup cannot count as passing. Mark the run retained and reconcile
  by `${run.name}` with a read; never delete by name. If create/update is
  ambiguous or times out, stop and reconcile with a read before any retry.

## Observed CLI contract used here

Read from the owning CLI on `1e50125f7` and its help:

```text
jsn auth status --local --details --json
jsn auth status --details --json
jsn users roles <user_name> --role admin --json
jsn groups create --data-file <json>
jsn groups update <identifier> --data-file <json>
jsn groups delete <identifier> --force
jsn groups list --query "<encoded query>" --columns name,description --limit 1
```

`groups` is declared `mutationContext: 'operational'` in
`cli/src/command-families.js`, so `groups create|update|delete` are mutations
without a customization capture-context guard. The scenario records
`jsn scopes current`, saves its user, and proves scope, update set, session
picker values and `context_user` unchanged after cleanup.

## Isolated runner and preflight regression tests

```sh
node --test .github/scripts/acceptance/yaml-demo/runner.test.mjs \
  .github/scripts/acceptance/yaml-demo/preflight.test.mjs \
  .github/scripts/acceptance/yaml-demo/catalog-actors.test.mjs
```

The fixture fake CLI returns two profiles with the selected runtime profile
second, so index-0 selection fails. Tests cover selected-by-name success, wrong
origin refusal with zero scenario calls, offline `--validate` with no profile or
CLI call, live user mismatch refusal, missing visible admin role refusal, shared
setup/cases/cleanup call counts and timings, cleanup after a failed case, actor
profile/env isolation, private actors-file/config-dir permission refusals, and
expected-denial `expect.ok:false`/`code` behavior including missing-envelope and
unexpected-success failures. Catalog actor tests cover human create payload
without a direct WSAO override, pre-login identity/WSAO and direct/effective role
readback evidence, clear mismatch refusal, partial-provisioning failure cleanup
retention, and scrubbed secrets. `JSN_YAML_DEMO_CLI` is the test-only CLI path
seam.


## Catalog approval lifecycle scenario

`catalog-approval-lifecycle/scenario.yaml` is a larger data-only scenario using
real non-admin Basic-auth actor profiles from `catalog-actors.mjs`: run-owned
requester/approver/fulfiller users, separate approval and fulfillment groups,
catalog item + variable + UI policy/action + client script, service-catalog flow
with native `Ask For Approval` (approval group) followed by native
`Create Catalog Task` (fulfillment group, `ah_table_name: sc_task`,
`ah_requested_item`, `ah_short_description`, `ah_fields.assignment_group`,
`ah_wait: "1"`), then native `Update Record` on the RITM (`table_name:
sc_req_item`, `values: {state: "3", close_notes: "Completed by ..."}`) and on
the request header (`record: {{Service Catalog_1.request_item.request}}`,
`table_name: sc_request`, same state/close notes) so the waiting task action
only closes both records after fulfillment returns; item flow link, publish,
requester ordering, bounded poll for the platform-generated approval, approver
show/approve, expected-denial checks that requester cannot approve and approver
cannot complete the task (with admin readback unchanged), fulfiller task
completion, bounded-poll persisted approval/task/RITM/request terminal reads,
flow edit/save readback via export, and exact-ID cleanup in dependency order.

- Live-passed on `dev366743` (exclusive writer) on 2026-12-16 with real Basic
  profiles: 42 steps, 29 cleanup outcomes, 77 CLI calls, 94.0s runner duration.
  Requester and approver held only `snc_basic_auth_api_access`; fulfiller held
  `snc_basic_auth_api_access` + `sn_request_write`. The business role was
  proven necessary: with only the Basic role, fulfiller `records list sc_task`
  returned HTTP 403 "Insufficient rights to query records"; live `sc_task`
  read/write ACLs name `sn_request_write` (and broader itil/catalog roles).
  No actor received admin, requester received no approval role, and approver
  received no task-write role. All actor `--impersonate` usage was removed.
  Actor cleanup removes the owned actor's remaining inherited
  `sys_user_has_role` rows before deleting the user, so exact role-link
  verification does not race ServiceNow's asynchronous inherited-role cleanup.
- Live evidence: requester `approvals approve` returned HTTP 403 `forbidden`
  ("ACL Exception Update Failed due to security constraints"); approver
  `tasks update` returned HTTP 403 `forbidden`; admin readbacks confirmed the
  approval stayed `requested` and task stayed `state=1` with empty
  `close_notes` before the approver decision and fulfiller completion.
- Product gap root cause, live-verified fix: before the fix, after fulfiller
  closed the task (`state=3`, `close_notes` persisted, admin readback
  confirmed), persisted `sc_req_item.state` stayed `"1"` (Open),
  `sc_req_item.approval` was `approved`, and `sc_request.state` stayed `"1"`
  (Open). Closing `sc_task` only releases the `Create Catalog Task` wait; the
  flow had no terminal transition action or stages, so no RITM/request state
  change followed. The flow now adds native `Update Record` actions after the
  waiting task action: one sets RITM `state=3` (Closed Complete) and
  `close_notes`, and a second sets the request header `state=3` and close notes.
  A first live run proved RITM reached `3` with persisted close notes while
  `sc_request` stayed `1` (flow-engine RITM closure did not roll up to the
  request header), so the request-header action is required. The next live run
  passed with RITM `state=3`/approval `approved`, request `state=3`, both close
  notes `Completed by <run>`, export assertions for actions 2 and 3, actor
  cleanup and all 29 exact scenario cleanup steps passing. Provider inputs come
  from saved live exports of ServiceNow flows (`record`, `table_name`, `values`)
  and the `request_item.request` dot-walk. Separate stage concern: this custom
  flow defines no flow stages, so RITM `Stage` is not reported; adding stages
  needs live confirmation of `componentIndexes` semantics because stock-flow
  exports contain index `0` while jsn `validateStages` currently requires
  integers `>= 1`.
- Flow action limits confirmed without writes: ServiceNow docs state catalog
  state-closure rollups for execution plans only and show `Update Record` on
  `sc_req_item` (`State=Closed Complete`, `close_notes`) as the workflow action
  that closes the request; `Create Catalog Task` with Wait only pauses until the
  task is no longer active. Closing `sc_task` alone is not an OOB RITM closure.
- It creates a unique owned capture update set (`${run.name} set`) before any
  customization write, verifies it is current, uses that owned set in every
  `--expect-update-set` guard, restores the original update set before deleting
  owned capture rows and the owned set, and verifies original IDs, session
  picker values and admin identity unchanged. It never inserts
  `sysapproval_approver` directly and never creates passwords in scenario YAML
  or argv.
- Flow recipe evidence: `flows schemas` (service_catalog trigger), live action
  definitions `Ask For Approval` (`approval_conditions` rule
  `ApprovesRejectsAnyG[<group_sys_id>]`) and `Create Catalog Task`, exported
  instance flows showing `{{Service Catalog_1.request_item}}` and
  `sc_cat_item.flow_designer_flow`, and the #1132 action-read preservation fix
  for Flow Designer provider metadata normalization. The `ah_wait` input is a
  string `"1"` in the manifest because Flow Designer GraphQL rejects a boolean
  value for that input (observed provider error `BooleanValue ... Expected
  StringValue`).
- UI policy/script persistence is not browser runtime validation.

Validate offline:

```sh
node .github/scripts/acceptance/yaml-demo/run.mjs \
  .github/scripts/acceptance/yaml-demo/catalog-approval-lifecycle/scenario.yaml --validate
```

Runner additions are small: `file` writes an interpolated scenario-relative
asset to a task-local `0600` file exposed as `${file}`; `poll: { attempts,
delay_ms }` retries a step's exact `expect` up to a fixed bound; `profile`
selects a private actor mapping from `--actors-file`; and `expect.ok:false` plus
optional `expect.code` supports expected denials without weakening JSON
envelope checks. No callbacks, loops, registries or executable YAML.

## Scenario inventory and actual status

All listed `scenario.yaml` files pass offline YAML validation; that is not a
live pass or proof their provider assumptions are correct.

- `group-lifecycle/`: shared setup creates one owned group, two named cases
  update its description and read back by exact id, and cleanup deletes that id
  once plus verifies absence and unchanged context. Live-passed through run-all.
- `catalog-approval-lifecycle/`: real Basic-auth requester → order →
  platform-generated approval → approver approve → fulfiller task completion →
  flow edit/export, with owned capture context and expected-denial checks.
  Live-passed directly via `catalog-actors.mjs` on `dev366743` and through
  `run-all.mjs` actor provisioning on `dev506821`; no direct
  `sysapproval_approver` insert and no actor impersonation. The terminal
  `Update Record` actions close both RITM and request header to state `3` with
  close notes; live-passed with exact actor and scenario cleanup/context
  restoration.
- `8-scoped-app-lifecycle/`: blocked; no uninstall/reset procedure and no fresh
  disposable scoped app fixture exists. Do not delete `sys_app` to fake cleanup.
- `9-update-set-promotion/`: live-passed single-instance update-set
  create/complete/export and dry-run product inspection, **not** a two-instance
  promotion. After restoring the original context it deletes the exact owned
  completed set through guarded `records delete` and verifies absence.
- `change-authorization-lifecycle/`: live-passed operational approval flow, but
  not a routing proof: it directly inserts a `sysapproval_approver` row to make
  an approval available. It therefore does not prove approval routing.
- `inbound-rest-automation/`: live-passed scripted REST endpoint/operation,
  before-insert business rule, inbound POST that creates an incident, and exact
  cleanup; label names stay within the 40-char field limits by using a short
  unique `run.prefix`.
- `inbound-email-reply-notification/`: live-passed configuration persistence
  only; it does not send or receive mail and does not prove nested reply
  navigation or outbound delivery.
- `5-import-transform-dedup/`: live-passed self-provisioning fixture: creates
  uniquely run-owned staging (extending `sys_import_set_row`) and target tables,
  columns, transform map and coalesce field map, loads a row, reloads the same
  unique key with an updated value onto the same target, proves one persisted
  target with the updated value, and deletes exact owned rows, import set,
  target, map entries, map, columns and tables before verifying absence and
  unchanged context. It no longer requires pre-existing provider objects. The
  synchronous Import Set API keeps its set in `loading`, so repeat dedup uses a
  second load rather than the CLI's `import transform` (which refuses loading
  sets by design).
- `6-flow-author-revision/`: live-passed draft flow create, actual two version
  rows (provider `update` row plus `Autosave` row matching the version pointer),
  explicit release of the CLI's edit session, trigger revision adding one more
  `Autosave` row while preserving both creation rows by exact id, and cleanup.
- `7-incident-routing-sla/`: live-passed on `dev506821`; routing group, incident
  priority/assignment, SLA task reads, SLA `why`, resolve, and read-only
  `slas repair` preview with unchanged task SLA rows.
- `11-knowledge-attachment-search/`: live-passed owned `kb_knowledge` article
  create/readback, deterministic 78-byte attachment upload/list/download with
  sha256 and byte count proof, simple GraphQL `GlideRecord_Query` readback,
  configured codesearch availability smoke, exact attachment/article/summary
  cleanup and unchanged context. Knowledge API `search`/`show` are documented as
  blocked on `dev366743` because `sn_km_api` is absent; no table-read fallback is
  substituted for that proof.
- `10-mid-ecc-discovery-ire/`: blocked; read-only MID/ECC gate requires an
  Up+validated MID Server and a controlled host, neither present.
- `synthetic-app-acceptance/`: one disposable scoped app/table with one
  server-side ATF case — disposable user + fixture role impersonation,
  `Record Update`, and `Record Validation` — plus exact-ID cleanup, native app
  uninstall and context restoration. Live-proven on `dev506821` with an active
  ATF browser runner. Still listed in `PENDING_LIVE_SCENARIOS` because the
  browser-runner prerequisite is not guaranteed in unattended runs.
- `diagnostics-rejection-fix/`: standalone disposable scoped app/table fixture
  for the #1325 diagnostic loop without the ATF browser-runner prerequisite:
  pre-write context/identity checks, rejecting before-update business rule and
  Script Include (`setAbortAction(true)`), observable `forbidden` refusal with
  zero persisted change, `records inspect`/`rules list`/`includes list|show`/
  `logs list` evidence, known Script Include fix, same change succeeds, native
  app uninstall and exact cleanup/context restore. Live-proven directly on
  `dev366743` (success plus live failure-injection cleanup) and mock-tested;
  listed in `PENDING_LIVE_SCENARIOS` because it is not yet admitted to the
  default run-all/release gate inventory. See `diagnostics-rejection-fix/README.md`
  for exact setup/run/cleanup commands and live prerequisites.

All runnable local paths passed the unattended run-all on `dev506821` (10 PASS,
0 FAIL, suites 8 and 10 explicitly BLOCKED with confirmed prerequisite checks).
The last full local run recorded 12 paths, 269 scenario CLI calls plus private
actor provisioning, runner-only aggregate duration 559,280 ms, actor cleanup
`ok: true`, zero capture rows remaining, owned set absent and original context
restored. The runner remains data-only and `run-all.mjs` is a separate scheduler
that only spawns it and cleans up the one owned update set.

## Coverage map and removal boundary

This PR adds end-to-end coverage; it does **not** delete existing tests yet.
The tests below were inspected as overlap candidates for later removal only
after repeatable CI runs and deliberate-fault evidence prove replacement:

- `cli/test/catalog-variables.test.js`, `catalog-variables-add.test.js`:
  happy-path CRUD overlaps the catalog lifecycle; keep malformed input,
  confirmation, read-back and read-only refusal cases.
- `cli/test/catalog-order.test.js`, `catalog-requester.test.js`: happy ordering
  and Catalog API metadata overlap the catalog journey; keep denial, missing
  variable, truncated response, unknown state and no-resubmit guards.
- `cli/test/approvals-workflow.test.js`: mocked happy list/show/approve paths
  overlap the approval decision step; keep identity, escaping, drift and
  confirmation refusals.
- `cli/test/users.test.js`: happy create/update/delete overlaps group setup
  and catalog user fixtures; keep role, security and invalid-input checks.
- `cli/test/app-deploy.test.js`, `app-build-package.test.js` and
  `update-set-import.test.js` etc.: live provider paths are not replaced yet;
  suite 8 is blocked and suite 9 is single-instance export only. Keep wire,
  format and failure-contract tests.
- `cli/test/flow-delete-cli.test.js`, `flow-trigger-template-create.test.js`:
  retain safety and preservation cases; catalog and flow revision cover only
  successful provider lifecycles.
- `.github/tests/*acceptance*.test.js`: keep lifecycle, recovery, publication
  and zero-write guards; those are not duplicate business assertions.

The existing happy-path tests remain required until these workflows pass on
both GitHub OS lanes and their fault checks demonstrate the same coverage.