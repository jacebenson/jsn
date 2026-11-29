---
title: App packages
---

Build a local app project into a package and install it on an instance without guessing why the install failed.

## What this covers

`jsn app build --backend package` writes one native app-package zip from an
`app.yaml` project. `jsn app deploy` installs that package, waits for the install
tracker, and reads the application and every packaged record back.

Four things decide whether that install succeeds. Three of them are silent until
the install fails, so check them before naming a scope.

## 1. The scope prefix must match the instance's company code

Every instance has a company code that its own custom applications must use:

```sh
jsn properties show glide.appcreator.company.code
jsn properties show glide.appcreator.company.friendly_name
```

If the code is `8821`, a deployable scope is `x_8821_<name>`. A scope outside
`x_<code>_*` still uploads, then fails at install:

```text
Unable to install third party application 'x_jace_adv'
```

The instance log shows `InternalZipInstaller.installExpandedZipWithRollback`
followed by a full rollback. On the test instance that produced this note,
`x_8821_advprobe` installed at `Successful 100%`, while `x_jace_adv` and
`x_jace_probe3` failed. The prefix was the only difference.

Read the company code first, then name the scope. Do not reuse a scope from
another instance without checking its code.

## 2. Do not pre-create the scope

`app.sys_id` in `app.yaml` is the id the package **mints**. It is not the id of a
row that must already exist.

The package ships `scope/sys_app_<sys_id>.xml` and creates the application record
during install. If a `sys_scope`/`sys_app` row already exists for that scope —
for example, because `jsn scopes create` was run first — the install fails with:

```text
Scope 'x_8821_jace_adv' validation failed.
```

Delete the pre-created row and let the installer register the app. The installer
keeps the `sys_id` the package carries, so the project needs no change.

A scoped project must still declare a `sys_id`. The validator is right to demand
one; the mistake is creating the row before the install.

## 3. What a failed install can mean

`jsn app deploy` reports the tracker verdict, then points at the install log
because the reason is not in the upload response. The detail lives in
`sys_upgrade_history` and its `sys_upgrade_history_log` rows.

The installing user needs read access to both tables. A non-admin account that
installs the app can get HTTP 403 when reading them, which hides the reason for
the failure it just caused. Ask an instance admin to grant read access, or to
read the log for that tracker.

Check these in order:

| Symptom | Likely cause |
|---|---|
| `Unable to install third party application '<scope>'` and a rollback | Scope prefix does not match `glide.appcreator.company.code` |
| `Scope '<scope>' validation failed.` | A `sys_scope`/`sys_app` row already exists |
| Tracker reports failure, log read returns 403 | Account lacks read access to `sys_upgrade_history` / `sys_upgrade_history_log` |
| Readback disagreement after a successful tracker | The instance stored something different from the package; the deploy report lists every field |

A readback disagreement is a failed deploy in `jsn`, never a warning. Fix the
project or the instance data and redeploy; do not treat the install as done.

## 4. Intent flags are required for non-interactive writes

Building and deploying an app package does not need a capture context. Changing
customization metadata around it does.

Every non-interactive customization write fails unless it names the intended
selection:

```text
Noninteractive customization writes require intended scope and update set.
```

Supply both flags, matching what is already selected:

```sh
jsn records create --table sys_script --data '{...}' \
  --expect-scope x_8821_jace_adv \
  --expect-update-set "My set"
```

Select the context first; the flags assert a selection, they cannot create one:

```sh
jsn scopes set x_8821_jace_adv
jsn updatesets set "My set"
```

`--force` never overrides missing or mismatched intent. The same sentence now
appears in the `--help` of every command whose writes need it, including
`jsn tables create`, `jsn columns create`, `jsn records create` and
`jsn scopes create`.

## Preview before you install

`jsn app deploy --plan` reads the instance and writes nothing. It is the same
comparison the deploy makes after an install, run before one:

```sh
jsn app deploy --dir . --plan
```

It reports four lists:

| List | Meaning |
|---|---|
| `adds` | Packaged records the instance does not hold, including the `sys_app` row the package mints |
| `changes` | Packaged records the instance holds with at least one field that differs, field by field |
| `deletes` | Records the package explicitly tombstones. Record format v1 has no tombstone, so this is empty today |
| `unmanaged` | Records in the app's scope, on a table the package writes, that the package does not carry |

A change is decided by comparing the values the package carries with the values
the instance returns — never by an `sys_updated_on` heuristic. Code fields are
compared as bytes, so a script the instance rewrote is a difference the plan
names (package bytes, instance bytes, first differing byte).

The unmanaged list is the reason to run a plan on a shared development instance.
Another branch's records live in the same scope and in the same tables; the
package does not carry them, and a deploy never deletes them. The plan reports
them and leaves them alone. `deletes` only ever holds what the package
explicitly tombstones.

The plan requires no upload, no install tracker and no confirmation, so a
read-only profile can run it:

```sh
jsn auth status --local          # show the saved profile state, no instance request
jsn app deploy --dir . --profile ro --plan
```

Its exit code is 0 for a clean or partially differing plan. It exits 1 only for
a problem that blocks a deploy:

- the instance already owns the scope with a different application `sys_id`, so
  the installer would refuse a pre-created scope;
- a packaged `sys_id` already exists in a *different* scope, so the install
  would move that record into this app.

A table with no `sys_scope` column cannot be searched by scope. The plan names
it under `unscanned_tables` with the instance's own reason; that is a limit of
the report, not a deploy failure. The unmanaged scan reads at most 10,000 rows
per table and says so in its output; a table that returns that many is reported
as truncated rather than as complete.

Two plans with no local or instance change produce identical output, so the
JSON form is safe to diff in CI.

## Typical sequence

```sh
# 1. Check the instance's company code and name the scope to match.
jsn properties show glide.appcreator.company.code

# 2. Build the package locally. Nothing is uploaded.
jsn app build --dir . --backend package

# 3. Preview the install. Nothing is uploaded and nothing is written.
jsn app deploy --dir . --profile dev --plan

# 4. Install it. This writes to the instance.
jsn app deploy --dir . --profile dev --yes

# 5. Read the installed application record.
jsn records get sys_app <sys_id>
```

`jsn app build` never contacts an instance. `jsn app deploy --plan` reads the
target and writes nothing, so it runs on a read-only profile. A real
`jsn app deploy` requires a write-enabled profile and `--yes` to confirm the
target.

## Evidence status

The scope-prefix and pre-created-scope failures above were observed while
installing a 91-record scoped package on a development instance. They are
reported as seen, not as a complete list of install failures. The deploy
command's own upload, tracker and readback path is covered by the CLI test
suite.
