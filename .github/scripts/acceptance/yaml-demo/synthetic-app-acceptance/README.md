# Synthetic acceptance app — ATF and diagnostics

One data-only `yaml-demo` scenario with two readable cases sharing **one**
disposable scoped app, fixture role, table, and app-scoped capture update set.
It uses JSN commands only and no imported community application, credentials,
profile names, or production data.

- `setup`: snapshots scope/update-set context, creates the scoped app and table
  (with a generated fixture role and ACLs), verifies the scope/table do not
  already exist, and reads the created app/table back.
- Case `ATF: disposable user, impersonation, fixture form field assertion`:
  checks `sn_atf.runner.enabled=true`, creates a disposable user, grants the
  fixture role, creates a fixture form record, validates the ATF definition with
  `atf create --dry-run`, creates the test, reads step inputs back, runs the
  test, reads the result steps and companion `sys_atf_step` rows, and asserts
  the form field change persisted.
- Case `Diagnostics: rejection, JSN evidence, known fix, same change succeeds`:
  creates a rejecting Script Include and before-update business rule, attempts
  the blocked change and asserts a nonzero JSON failure with unchanged record
  readback, identifies the rule/include through `records inspect`, `rules list`,
  `logs list`, and `includes show`, applies the known Script Include fix, and
  verifies the same change now succeeds and persists.
- `cleanup`: deletes exact owned records, rule, include, role grant, user and
  ATF test, uninstalls the owned scoped app through the native
  `app uninstall` path, restores the original scope and update set, and verifies
  the app/scope/table/update set are absent and context matches the snapshot.

## Commands

From the repository root (after `npm --prefix cli ci`):

```sh
# Offline structural validation: no profile, credentials, CLI calls or writes
node .github/scripts/acceptance/yaml-demo/run.mjs \
  .github/scripts/acceptance/yaml-demo/synthetic-app-acceptance/scenario.yaml --validate

# Live run against an explicitly approved disposable development instance
node .github/scripts/acceptance/yaml-demo/run.mjs \
  .github/scripts/acceptance/yaml-demo/synthetic-app-acceptance/scenario.yaml \
  --profile <approved-profile> \
  --expect-instance https://<approved-dev-instance>.service-now.com \
  --expect-user <approved-admin-user> \
  --require-admin

# Full unattended local suite (runs this scenario serially because it changes scope)
node .github/scripts/acceptance/yaml-demo/run-all.mjs \
  --profile <approved-profile> \
  --expect-instance https://<approved-dev-instance>.service-now.com \
  --expect-user <approved-admin-user> \
  --require-admin \
  --expect-sha "$(git rev-parse HEAD)" \
  --out /path/outside/repo/run-dir
```

The scenario has no separate setup/run/cleanup entrypoints: `run.mjs` executes
`setup`, then the two `cases`, then `cleanup` in `finally`. The exact JSN
commands for each phase are the `argv` arrays in `scenario.yaml`; every step
records its actual exit code, CLI calls, JSON assertions and mismatch evidence in
the runner report.

## Live prerequisites and honest gaps

- Explicit approval of the development target and disposable scope. No live run
  was performed in the implementation lane; this artifact is offline-validated
  and mock-tested only.
- A write-enabled admin profile on the approved instance, with the `sn_atf`
  plugin installed and browser runner enabled (`sys_properties
  sn_atf.runner.enabled=true`). The ATF case asserts that property before any
  ATF write. Form steps require the ATF browser runner; creating a test
  definition alone is not a successful execution.
- The ATF step config display names and input names (`Impersonate User`/`user`,
  `Open a Form`/`table,record`, `Set Field Value`/`field,value`, `Assert field
  value`/`field,value`) must exist on the target. `atf create --dry-run` checks
  them read-only before the write; if an instance labels them differently, fix
  `assets/atf-form-test.yaml` from that read-only discovery rather than treating
  a skipped/failed run as passing.
- `app uninstall` uses ServiceNow's native `AppsAjaxProcessor.deleteApplication`
  path with the owned app selected as current scope. If the target refuses that
  worker or the app-scoped update set is not removed by it, cleanup fails
  visibly and the residual IDs must be reconciled; no `sys_app` table delete
  fallback is used.
- A deliberately broken expectation makes the runner fail (the generic runner
  self-tests cover exit/nonzero mismatch reporting; to prove it for this scenario
  against live, copy the scenario outside the repo and replace one expected
  `approved` with `broken`, then run it with the same flags). Unsupported,
  skipped, or unexecuted steps never count as passing.
- The offline mock case (`cli/test/yaml-workflow-mocks.test.js`) proves command
  sequence, guards, failure zero-write and cleanup rollback with fixture
  transport/credentials; it does not execute ServiceNow scripts, ATF browser
  steps, ACLs, or the native uninstall worker.
