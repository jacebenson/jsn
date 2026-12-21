# Synthetic acceptance app — server-side ATF and diagnostics

One data-only `yaml-demo` scenario using **one** disposable scoped app, fixture
role, table, and app-scoped capture update set. It uses JSN commands only and
no imported community application, credentials, profile names, or production
data.

**Status: live-proven on `dev506821`.** The scenario passed setup, both cases,
and cleanup with an active ATF browser runner (`sn_atf.runner.enabled=true`).
It remains listed in `PENDING_LIVE_SCENARIOS` because the browser-runner
prerequisite is not guaranteed in unattended runs.

- `setup`: snapshots scope/update-set context, reads the ATF plugin table
  (`sys_atf_test`) and `sn_atf.runner.enabled=true` **before any write**, then
  validates the ATF step configs and inputs with `atf create --dry-run` before
  creating the scoped app, update sets, fixture table/role/ACLs and disposable
  user.
- Case `ATF: disposable user, impersonation, fixture record field assertion`:
  grants the fixture role to a disposable user, creates a fixture record,
  validates and creates an ATF test, reads its inputs back, runs it, and
  asserts the result steps. The definition uses server-side ATF steps:
  - `Impersonate`: `user` (disposable user sys_id)
  - `Record Update`: `table`, `record_id`, `field_values=state=approved^status=set-by-atf^EQ`
  - `Record Validation`: `table`, `record_id`, `field_values=state=approved^status=set-by-atf^EQ`
- Case `Diagnostics: rejection, JSN evidence, known fix, same change succeeds`:
  creates a fixture Script Include and before-update business rule on the
  fixture table, then updates a record to `state=blocked`. Rejection uses
  `current.setAbortAction(true)` plus `gs.error`; a thrown exception in a
  before-update business rule is logged but does not block the write. The
  update is refused with `code: forbidden` (`HTTP 403`, business rule abort),
  the readback proves nothing persisted, the case reads evidence through
  `records inspect`, `rules list` and `logs list`, applies the known fix
  (`guard-allow.js.template`), and repeats the same change successfully.
- `cleanup`: deletes exact owned ATF result step rows, result row, ATF test,
  fixture and diagnostic records, business rule, Script Include, role grant and
  user; uninstalls the owned scoped app through the native `app uninstall` path;
  deletes owned update-set XML rows and update sets; restores the original scope
  and update set; verifies the app/scope/table/update set are absent and context
  matches the snapshot.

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
```

The scenario has no separate setup/run/cleanup entrypoints: `run.mjs` executes
`setup`, then the case, then `cleanup` in `finally`. The exact JSN commands for
each phase are the `argv` arrays in `scenario.yaml`; every step records its
actual exit code, CLI calls, JSON assertions and mismatch evidence in the runner
report.

## Live prerequisites and honest gaps

- A write-enabled admin profile on the approved instance with the `sn_atf` plugin
  installed and an active browser runner (`sn_atf.runner.enabled=true` and an
  online `sys_atf_agent`). Setup reads the property before the first fixture
  write.
- `atf run` saves only `execution_id` and `atf results` is called with that id;
  the scenario does not require a `result_id` that only the sn_cicd enrichment
  path returns.
- The ATF case uses server-side `Record Update` and `Record Validation` steps.
  Client-side form steps (`Open an Existing Record` / `Set Field Values`) are
  tracked separately; the form step timed out on `dev506821` even with
  `sys_element_mapping` rows.
- `app uninstall` uses ServiceNow's native `AppsAjaxProcessor.deleteApplication`
  path with the owned app selected as current scope. If the target refuses that
  worker or leaves the app-scoped update set/result rows behind, cleanup fails
  visibly and residual IDs must be reconciled; no raw `sys_app` table delete
  fallback is used.
- Offline tests (`cli/test/yaml-workflow-mocks.test.js`) drive the real CLI parser,
  guards, handlers and JSON envelopes against fixture transport/credentials. They
  do **not** execute the whole scenario through `run.mjs`, ServiceNow scripts,
  ATF execution, ACLs, or the native uninstall worker. Full scenario run remains
  a live-only prerequisite.
