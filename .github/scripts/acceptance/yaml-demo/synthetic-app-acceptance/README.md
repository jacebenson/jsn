# Synthetic acceptance app — ATF and diagnostics

One data-only `yaml-demo` scenario with two readable cases sharing **one**
disposable scoped app, fixture role, table, and app-scoped capture update set.
It uses JSN commands only and no imported community application, credentials,
profile names, or production data.

**Status: pending live proof.** The scenario is offline-validated, coverage-mapped
and mock-tested only. It is listed in `PENDING_LIVE_SCENARIOS` in
`.github/scripts/acceptance/gate.mjs` and is intentionally **excluded from the
required PASS gate inventory and the default `run-all.mjs` live suite** until a
live run passes on an approved disposable target.

- `setup`: first snapshots scope/update-set context and reads the ATF plugin
  table (`sys_atf_test`) plus `sys_properties sn_atf.runner.enabled=true` **before
  any write**. Then it creates the scoped app, app-scoped capture update set and
  fixture table/role/ACLs, verifies the unique scope/table do not already exist,
  and reads the created app/table back.
- Case `ATF: disposable user, impersonation, fixture form field assertion`:
  creates a disposable user, grants the fixture role, creates a fixture form
  record, validates the ATF definition with `atf create --dry-run`, creates the
  test, reads step inputs back, runs the test, reads the result via the run's
  `execution_id` (so both sn_cicd and table/legacy result paths work), and
  asserts the result steps, companion `sys_atf_step` rows and persisted form
  field change.
- Case `Diagnostics: rejection, JSN evidence, known fix, same change succeeds`:
  creates a rejecting Script Include whose record `name`, `api_name` and JS
  class are aligned as `JSNGuard_${run.slug}` / `x_${run.slug}.JSNGuard_${run.slug}`
  (unique per run), plus a before-update business rule calling that class.
  It attempts the blocked change and asserts the expected `api_error` failure
  with unchanged record readback, identifies the rule/include through `records
  inspect`, `rules list`, a specific rejection-message `logs list` query and
  `includes show`, applies the known Script Include fix and verifies the same
  change now succeeds and persists.
- `cleanup`: deletes exact owned ATF result step rows, result row, ATF test,
  records, rule, include, role grant and user; uninstalls the owned scoped app
  through the native `app uninstall` path; restores the original scope and update
  set; verifies the app/scope/table/update set are absent and context matches the
  snapshot.

## Commands

From the repository root (after `npm --prefix cli ci`):

```sh
# Offline structural validation: no profile, credentials, CLI calls or writes
node .github/scripts/acceptance/yaml-demo/run.mjs \
  .github/scripts/acceptance/yaml-demo/synthetic-app-acceptance/scenario.yaml --validate

# Live run against an explicitly approved disposable development instance (only after approval)
node .github/scripts/acceptance/yaml-demo/run.mjs \
  .github/scripts/acceptance/yaml-demo/synthetic-app-acceptance/scenario.yaml \
  --profile <approved-profile> \
  --expect-instance https://<approved-dev-instance>.service-now.com \
  --expect-user <approved-admin-user> \
  --require-admin
```

The scenario has no separate setup/run/cleanup entrypoints: `run.mjs` executes
`setup`, then the two `cases`, then `cleanup` in `finally`. The exact JSN
commands for each phase are the `argv` arrays in `scenario.yaml`; every step
records its actual exit code, CLI calls, JSON assertions and mismatch evidence in
the runner report. It is not in the default `run-all.mjs` list; add it only after
live proof.

## Live prerequisites and honest gaps

- **Not live-proven in this change.** Explicit approval of the development target
  and disposable scope is still required before any live run.
- A write-enabled admin profile on the approved instance with the `sn_atf` plugin
  installed and browser runner enabled (`sn_atf.runner.enabled=true`). Setup reads
  both prerequisites before the first fixture write. Form steps require the ATF
  browser runner; creating a test definition alone is not a successful execution.
- The ATF step config display names and input names (`Impersonate User`/`user`,
  `Open a Form`/`table,record`, `Set Field Value`/`field,value`, `Assert field
  value`/`field,value`) must exist on the target. `atf create --dry-run` checks
  them read-only before the write; if an instance labels them differently, fix
  `assets/atf-form-test.yaml` from that read-only discovery rather than treating
  a skipped/failed run as passing.
- `atf run` saves only `execution_id` and `atf results` is called with that id;
  the scenario does not require a `result_id` that only the sn_cicd enrichment
  path returns.
- The diagnostic rejection expects `api_error`, verifies the record was not
  changed, and checks a `logs list` entry whose message starts with the specific
  Script Include rejection text (`JSN synthetic guard rejected state=blocked`).
  If the target logs the exception differently, that assertion fails visibly.
- `app uninstall` uses ServiceNow's native `AppsAjaxProcessor.deleteApplication`
  path with the owned app selected as current scope. If the target refuses that
  worker or leaves the app-scoped update set/result rows behind, cleanup fails
  visibly and residual IDs must be reconciled; no raw `sys_app` table delete
  fallback is used.
- A deliberately broken expectation makes the runner fail (the generic runner
  self-tests cover exit/nonzero mismatch reporting; no live sabotage run was done
  here). Unsupported, skipped, or unexecuted steps never count as passing.
- Offline tests (`cli/test/yaml-workflow-mocks.test.js`) drive the real CLI parser,
  guards, handlers and JSON envelopes against fixture transport/credentials. They
  include read-only and provider-denied (403) refusals with zero persisted writes,
  plus the scenario's `--validate` check through the real runner. They do **not**
  execute the whole scenario through `run.mjs`, ServiceNow scripts, ATF browser
  steps, ACLs, or the native uninstall worker. Full scenario run remains a
  live-only prerequisite.
