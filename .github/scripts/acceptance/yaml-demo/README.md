# YAML scenario proof

A tiny, data-only proof for driving the real `jsn` CLI. No callbacks, loops,
generic XML generator, or registry layer: YAML lists `argv` arrays and plain
expectations. Scenarios are business-only; host and profile come from runtime
flags, never scenario constants.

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
  --out /path/to/run-dir
```

It verifies runtime preflight, snapshots the original context, creates and
selects ONE owned in-progress capture update set, runs the independent
`5-import-transform-dedup`, `group-lifecycle`, `change-authorization-lifecycle`,
`inbound-rest-automation`, `inbound-email-reply-notification`,
`6-flow-author-revision` and `7-incident-routing-sla` scenarios concurrently,
then serializes `catalog-approval-lifecycle` and `9-update-set-promotion` (suite
9 last). It restores the original scope/update set before deleting only the
owned capture rows and owned update set, verifies the original context and
owned-set absence, and exits nonzero on any scenario failure, read failure or
cleanup failure. It runs read-only prerequisite checks for suites 8 and 10 and
reports them `BLOCKED` with exact reasons rather than running or faking passes.
Each child report, `aggregate.json` and `aggregate.md` are written under `--out`
(including the suite 9 export XML moved there).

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
- `data_file` names a scenario-relative YAML asset. The runner interpolates it,
  parses YAML, and writes a task-local JSON file with mode `0600`; `${data_file}`
  in `argv` is that JSON path passed to the CLI's real `--data-file` option.
- `save` maps a variable to a dotted JSONPath in the `--json` envelope.
- `expect.exit` checks the process exit; `expect.json` checks dotted JSONPath
  equality against strings/booleans/numbers/arrays/objects.
- Every `preflight`, `setup`, `step` and `cleanup` outcome reports its
  `duration_ms` (monotonic `process.hrtime.bigint()`) and actual `calls`; the
  report `summary` aggregates `duration_ms`, `cli_calls`, `setup`, per-case
  `cases` and `cleanup` counts.
- `cleanup` runs in `finally` after normal-step failure. A cleanup step whose
  placeholders are unresolved (for example no saved `group_id`) is skipped
  without running the CLI; it never substitutes a guessed ID or resolves by name.
  Mark the run retained and reconcile by `${run.name}` with a read; never delete
  by name. If create/update is ambiguous or times out, stop and reconcile with a
  read before any retry.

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
  .github/scripts/acceptance/yaml-demo/preflight.test.mjs
```

The fixture fake CLI returns two profiles with the selected runtime profile
second, so index-0 selection fails. Tests cover selected-by-name success, wrong
origin refusal with zero scenario calls, offline `--validate` with no profile or
CLI call, live user mismatch refusal, missing visible admin role refusal, shared
setup/cases/cleanup call counts and timings, and cleanup after a failed case.
`JSN_YAML_DEMO_CLI` is the test-only CLI path seam.


## Catalog approval lifecycle scenario

`catalog-approval-lifecycle/scenario.yaml` is a larger data-only scenario: owned
requester/approver users, group + membership, catalog item + variable, catalog UI
policy + action, catalog client script, service-catalog flow with Ask For
Approval, item flow link, publish, requester impersonation, catalog order,
bounded poll for the platform-generated approval, approver impersonation and
approval, admin identity verification, flow edit/save readback via export, then
explicit cleanup in dependency order.
- Live-passed against `dev506821` through run-all. The service-catalog flow uses
  the real `Ask For Approval` action; the CLI fixes cover provider action
  parameter attribute ordering and published-flow action snapshot matching, and
  the scenario releases the CLI's own edit session before editing the published
  flow. Approval identity verification uses the impersonation session endpoint;
  `rest` is declared a mutation surface by the CLI, so the read-only GET identity
  check passes `--impersonate-writes` (it writes nothing).
- It creates a unique owned capture update set (`${run.name} set`) before any
  customization write, verifies it is current, uses that owned set in every
  `--expect-update-set` guard, and restores the original update set before
  deleting owned capture rows and the owned set. Original IDs and session
  picker values are captured first and verified unchanged at the end.
- It authors the `Ask For Approval` action only. **No fulfillment task
  (`Create Catalog Task`) is included**, so the scenario does not claim task
  creation or fulfillment. The sibling schema confirms that action exists, but
  a task fixture and its `sc_task` cleanup are not authored yet.
- It never inserts `sysapproval_approver` directly and creates no passwords.

Validate offline:

```sh
node .github/scripts/acceptance/yaml-demo/run.mjs \
  .github/scripts/acceptance/yaml-demo/catalog-approval-lifecycle/scenario.yaml --validate
```

Live run through run-all passed on `dev506821`. It is still an exclusive-writer
scenario because it creates and impersonates its own users and selected update
set; do not run it concurrently with another live writer.

Runner additions are small: a `file` step key writes an interpolated
scenario-relative file asset to a task-local `0600` file exposed as `${file}`
(for `catalogscripts --script-file`), and `poll: { attempts, delay_ms }` retries
a step's exact `expect` up to a fixed bound. No callbacks, loops, registries or
executable YAML.

All comma-bearing flow-sequence arguments are quoted (for example
`"approval_note:visible,mandatory"`), so YAML keeps them as one argv element.

Flow recipe evidence read from the instance: `flows schemas` (service_catalog
trigger), the live action definition route for Ask For Approval
(`approval_conditions` rule syntax `ApprovesRejectsAnyG[<group_sys_id>]` and
`due_date` JSON), and exported instance flows showing
`{{Service Catalog_1.request_item}}` and `sc_cat_item.flow_designer_flow`.
This scenario passed live through run-all, including platform-generated
approval, requester/approver impersonation, published-flow edit and export
readback, and full cleanup. Impersonation scope is the CLI `--impersonate`
temporary session with effective-user verification, not a separate non-admin
login. UI policy/script persistence is not browser runtime validation.

## Scenario inventory and actual status

All listed `scenario.yaml` files pass offline YAML validation; that is not a
live pass or proof their provider assumptions are correct.

- `group-lifecycle/`: shared setup creates one owned group, two named cases
  update its description and read back by exact id, and cleanup deletes that id
  once plus verifies absence and unchanged context. Live-passed on `dev506821`
  through run-all (14 CLI calls).
- `catalog-approval-lifecycle/`: request → platform-generated approval →
  approve → flow edit/export, with owned capture context. Live-passed through
  run-all; no direct `sysapproval_approver` insert and no fulfillment task is
  authored.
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
- `10-mid-ecc-discovery-ire/`: blocked; read-only MID/ECC gate requires an
  Up+validated MID Server and a controlled host, neither present.

All runnable local paths passed the unattended run-all on `dev506821`; suites 8
and 10 remain explicitly blocked with their read-only prerequisite checks
recorded in the aggregate report. The runner remains data-only (`run.mjs`, 204
lines); `run-all.mjs` is a separate 118-line scheduler that only spawns it and
cleans up the one owned update set.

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
