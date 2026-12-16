# Suite 8 — scoped app build, install, upgrade

Plain YAML scenario in the `yaml-demo` format. No runner changes.

## Prerequisites (approved, live run)

- A write-enabled runtime `--profile` whose user may install app packages.
- One fresh, empty, disposable **scoped** application on the target named
  `jsn Acceptance Fixture` (`scope` starts with `x_`), version `<= 10.0.0`.
  The scenario reads its `sys_id`, name and scope; it never hardcodes an origin,
  profile, sys_id or scope.
- Explicit approval for the two package installs (`app deploy --yes`), which
  write the fixture app row on the instance.
- Local working directory where `app init` may create
  `${run.name}-install/`, `${run.name}-upgrade/`,
  `${run.name}-install.zip` and `${run.name}-upgrade.zip`.

## Uninstall is unsupported

`jsn app` exposes no uninstall command, and deleting the `sys_app` row is not a
safe way to clean up a scoped application (its records, scope and platform
history are not removed safely by that delete). This scenario never deletes the
app or its records. Retention, or an operator-approved reset to a fresh empty
fixture (`version <= 10.0.0`), is a prerequisite before rerunning. Cleanup only
proves the fixture app still exists and the selected scope/update-set context
is unchanged.

## Source-backed commands used

Read from `cli/src/commands/app.js` and `--help` at the branch base:

```text
jsn scopes current --json
jsn records list --table sys_app --query "<encoded>" --columns ... --limit ... --display-values raw --json
jsn app init --dir <dir> --name <name> --scope <scope> --sys-id <id> --version <version> --backend package --json
jsn app build --dir <dir> --out <zip> --json
jsn app deploy --dir <dir> --plan --json
jsn app deploy --dir <dir> --yes --json
jsn records get --table sys_app --sys-id <id> --display-values raw --json
```

`app init` and `app build` are local-only (`written_to_instance: false`).
`app deploy --plan` is read-only; `app deploy --yes` is the declared install
mutation. There is no separate upgrade command: upgrading is a second package
version deployed to the same `sys_id`/scope (`10.0.0` then `10.0.1`).

## Run / validate

```sh
# offline structural validation (no profile, CLI calls or writes)
node <yaml-demo>/run.mjs \
  .github/scripts/acceptance/yaml-demo/8-scoped-app-lifecycle/scenario.yaml --validate

# live run (requires the approved fixture and write profile)
node <yaml-demo>/run.mjs \
  .github/scripts/acceptance/yaml-demo/8-scoped-app-lifecycle/scenario.yaml \
  --profile <runtime-profile> --expect-instance <https://instance> --require-admin
```
