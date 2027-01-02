# Diagnostics rejection/fix synthetic acceptance scenario

One data-only `yaml-demo` scenario for issue #1325 using **one** disposable
scoped app, fixture role, table, and app-scoped capture update set. It proves a
connected diagnostic loop with existing JSN commands only: a fixture
before-update business rule calls a fixture Script Include that deliberately
aborts a change, the CLI records the observable failure and zero persisted
change, existing inspection/search/log surfaces identify the rule, Script
Include, and syslog evidence, the known Script Include fix is applied, and the
same change succeeds.

**Status: live-proven directly on `dev366743`.** With explicit target/scope
approval, `run.mjs` executed setup, the diagnostics case, and cleanup: 55 CLI
calls, observable business-rule rejection (`exit: 1`, `code: forbidden`), zero
persisted change, `records inspect`/`rules`/`includes`/`logs` evidence, known
Script Include fix, same change persisted via independent readback, native app
uninstall, 22/22 cleanup steps, and exact original context restoration.
Independent post-run reads verified app/scope/table/include/rule/role/ACL and
owned update-set/XML absence. A live failure-injection run with a deliberately
wrong `code` expectation exited 1 with the mismatch recorded and still
completed 22/22 cleanup steps. It remains in `PENDING_LIVE_SCENARIOS` because
it has not yet been admitted to the default run-all/release gate inventory.

No imported community application, upstream XML/code, credentials, profile
names, or production data are used. The fixture Script Include, business rule,
table, and fix template are original synthetic fixtures under `assets/`.

## Prerequisites (explicitly approved live run)

- A write-enabled admin profile on the approved development instance, passed at
  runtime with `--profile`, `--expect-instance`, `--expect-user`, and
  `--require-admin`. No profile, host, or credential is stored in the scenario.
- Approval for disposable writes in one uniquely named (`${run.name}`) scoped
  app and its app-scoped capture update set, plus one owned global capture
  update set for cleanup accounting.
- The target allows `tables create` with a fixture role and generated ACLs,
  `app uninstall` through the native platform delete path, and exact
  `sys_update_xml` / `sys_update_set` cleanup after restoring context.
- An original current scope and update set that can be restored by exact
  `sys_id` after the run. The scenario never guesses or resolves cleanup IDs by
  name.

## Phases and observable evidence

The runner has no separate setup/run/cleanup entrypoints: `run.mjs` executes
`setup`, then the one case, then `cleanup` in `finally`. The exact JSN commands
for each phase are the `argv` arrays in `scenario.yaml`; every step records its
actual exit code, CLI calls, JSON assertions, mismatch evidence, and duration in
the runner report.

- `setup`: snapshots the exact scope/update-set/user context, verifies the
  unique fixture scope, Script Include name, business-rule name, and fixture
  table are absent before writes (re-running setup does not silently duplicate
  fixtures), creates one owned global capture set, verifies that owned capture
  context is writable, creates and reads back the disposable scoped app
  captured in it, selects the app scope, creates the app-scoped capture set,
  verifies writable selected context, creates the fixture table with its
  fixture role and generated ACLs, and reads the table back by exact name.
- Case `Diagnostics: rejection, JSN evidence, known fix, same change succeeds`:
  creates and reads back the rejecting Script Include and before-update
  business rule, creates a fixture record, attempts `state=blocked` and asserts
  the observable refusal (`exit: 1`, `ok: false`, `code: forbidden`), reads the
  record back unchanged, identifies the rule through `records inspect` and
  `rules list`, identifies the Script Include through `includes list` and
  `includes show`, reads `logs list` evidence for the deliberate rejection
  (bounded poll), applies the known `guard-allow.js.template` fix through
  `includes update --script-file`, reads the include back, repeats the same
  change successfully, and reads back the persisted `blocked`/`fixed` values.
- `cleanup`: selects the owned app scope/set, deletes and verifies absence of
  the exact owned diagnostic record, business rule, and Script Include,
  uninstalls the owned scoped app through the supported native `app uninstall`
  path, restores the original scope and update set by exact `sys_id`, verifies
  the complete original context, app/scope/table absence, deletes owned
  `sys_update_xml` rows and both owned capture sets, and verifies each is absent.

A deliberately broken expectation fails the runner (nonzero exit and `ok:
false`). Unsupported or skipped execution cannot count as passing: preflight
refusals stop before scenario steps, and a cleanup step skipped because a saved
placeholder is unresolved marks the run failed instead of reporting success.

## Commands

From the repository root (after `npm --prefix cli ci`):

```sh
# Offline structural validation: no profile, credentials, CLI calls, or writes
node .github/scripts/acceptance/yaml-demo/run.mjs \
  .github/scripts/acceptance/yaml-demo/diagnostics-rejection-fix/scenario.yaml --validate

# Offline runner regression tests (bad expectations, refusals, skipped cleanup)
node --test .github/scripts/acceptance/yaml-demo/runner.test.mjs \
  .github/scripts/acceptance/yaml-demo/preflight.test.mjs

# Offline CLI-boundary mocked coverage and zero-write refusal tests
node --test --test-name-pattern='diagnostics-rejection-fix|diagnostics acceptance offline' \
  cli/test/yaml-workflow-mocks.test.js

# Live run only after explicit approval of target and disposable scope
node .github/scripts/acceptance/yaml-demo/run.mjs \
  .github/scripts/acceptance/yaml-demo/diagnostics-rejection-fix/scenario.yaml \
  --profile <approved-profile> \
  --expect-instance https://<approved-dev-instance>.service-now.com \
  --expect-user <approved-admin-user> \
  --require-admin
```

There is no separate cleanup command; cleanup is the `cleanup` section run by
`run.mjs` in `finally`. If a live run fails mid-cleanup, reconcile by the
reported `${run.name}` and exact saved IDs with read-only commands before
retrying; never delete by display name.

## Source-backed commands used

Read from the owning CLI command families and `--help` at the branch base:

```text
jsn scopes current|list|set|create
jsn updatesets create|set
jsn records list|get|create|update|delete|delete-many|inspect
jsn tables create|show
jsn includes list|create|show|update|delete
jsn rules list|create|delete
jsn logs list
jsn app uninstall
```

No product command or runner feature was added for this scenario.

## Live prerequisites and honest gaps

- The scenario is live-proven directly on `dev366743` through `run.mjs`; it
  stays in `PENDING_LIVE_SCENARIOS` until it is admitted to the unattended
  run-all/release gate inventory.
- Offline mocked coverage (`cli/test/yaml-workflow-mocks.test.js`) drives the
  real CLI parser, guards, handlers, and JSON envelopes against an isolated
  fixture transport and credentials. It does **not** execute ServiceNow
  business rules, Script Includes, ACLs, syslog generation, or the native
  uninstall worker; those remain live-only proof.
- Native `app uninstall` requires the owned app to be the selected scope; the
  scenario selects it before cleanup. If the target refuses the native worker
  or leaves residual rows, cleanup fails visibly and residual IDs must be
  reconciled; no raw `sys_app` table-delete fallback is used.
- The scenario reads syslog with a 30-minute bounded poll. Log ingestion delay
  or retention outside that window is a live prerequisite, not a mocked pass.
