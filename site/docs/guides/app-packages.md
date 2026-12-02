---
title: App packages
---

Start an app project locally, bring an existing application down into it, then build it into a package and install that package without guessing why the install failed.

## What this covers

`jsn app init` creates a project. `jsn app pull` fills it from an application
that already exists on an instance. `jsn app build --backend package` writes one
native app-package zip from that project. `jsn app deploy` installs the package,
waits for the install tracker, and reads the application and every packaged
record back.

## Starting a project

```sh
# A scoped application: name the scope and the application sys_id.
jsn app init --dir ./my-app --name "My App" --scope x_1234_my_app --sys-id <32 hex>

# Global is an explicit target. It is never inferred from the directory.
jsn app init --dir ./my-app --name "Global Work" --scope global
```

`init` writes `app.yaml`, `records/` and `code/`. It never contacts an instance:
creating the configuration does not create an application, and no directory
placement decides the scope. A scoped project must name the application `sys_id`
the instance holds. If you do not have it, pull the application you already have
instead of inventing one.

## Bringing an existing application down

```sh
jsn app pull x_1234_my_app --dir ./my-app
```

`pull` is read-only on the instance: every request is a GET, and only the local
project is written. It reads the application's `sys_metadata` rows, then reads
each record from its own table. Platform columns (`sys_*`, `api_name`) are
stripped, `script` and `javascript` columns are lifted into
`code/<table>/<slug>.<field>.js`, and every other value stays a field.

What it reports, rather than assumes:

- `records` is the pulled inventory: `records.total` and `records.by_table` count
  what the project now holds. `code_files` is a separate count of lifted code
  files, not part of the record total. Neither says what changed on disk.
- `written`, `removed` and `unchanged` are the comparison result, so use those to
  see the effect of a pull, not the inventory counts.
- `excluded.business_data_tables` names the application's own data tables. A
  project holds application metadata and code, not the application's records.
- `excluded.unreadable` lists records this account could not read. The pull
  refuses rather than writing a project that claims a completeness it does not
  have; `--partial` accepts the gap deliberately.
- `hidden_fields` names columns the account cannot read, so an empty value in
  the project is never mistaken for an empty value on the instance.
- `excluded.not_representable` names application-row fields `app.yaml` cannot
  carry.

A second pull of an unchanged application writes nothing: files are compared
byte-for-byte before they are replaced. A local edit that was never uploaded
blocks the pull by name, and `--force` replaces the project deliberately
(restoring the instance bytes and removing records the application no longer
has). `--dry-run` reports all of the above and writes nothing.

An application linked to a repository that also holds captured update versions
is refused (KB0715422): jsn will not guess which deployment model is the source
of truth.

## Four things decide whether an install succeeds

Three of them are silent until the install fails, so check them before naming a
scope.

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
| `deletes` | Records the package explicitly tombstones. The package backend refuses tombstones at build and deploy time (see below) |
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

# 2. Start from an application that already exists, or create the project.
jsn app pull x_8821_my_app --dir ./my-app
# or: jsn app init --dir ./my-app --name "My App" --scope x_8821_my_app --sys-id <32 hex>

# 3. Build the package locally. Nothing is uploaded.
jsn app build --dir ./my-app --backend package

# 4. Preview the install. Nothing is uploaded and nothing is written.
jsn app deploy --dir ./my-app --profile dev --plan

# 5. Install it. This writes to the instance.
jsn app deploy --dir ./my-app --profile dev --yes

# 6. Read the installed application record and pull it back to compare, both
#    on the same instance the deploy used.
jsn records get sys_app <sys_id> --profile dev
jsn app pull x_8821_my_app --dir ./my-app --profile dev
```

The last pull is the round trip's own check: an unchanged application writes
nothing, so any file it lists is a difference between the project and the
instance.

`jsn app init` and `jsn app pull` write only to the local project, and
`jsn app build` never contacts an instance. `jsn app deploy --plan` reads the
target and writes nothing, so it runs on a read-only profile. A real
`jsn app deploy` requires a write-enabled profile and `--yes` to confirm the
target.

## Validate record fields before an install

The installer ignores an element that is not a column on the target table, so a
typo'd field name would otherwise install cleanly and silently drop its value.
Both commands can check every record against the table dictionary first:

```sh
# One read-only dictionary read; the build still writes only a local file.
jsn app build --dir . --backend package --check-schema

# Save that dictionary once, then build with no instance at all (CI, review).
jsn app schema --dir . --out schema.json
jsn app build --dir . --backend package --schema schema.json
```

`jsn app deploy` performs the same dictionary read and refuses the deploy before
any upload request. `jsn app deploy --plan` runs that check before it reports a
diff, so a typo'd field is a plan problem instead of a surprise at install time. A field the table does not have, a table the dictionary does
not know, a sys_id pointing at a record the project rejected, a reference to the
wrong table, or a `sys_scope` naming another application each fail with the
record file named. A reference that cannot be resolved from the package alone is
counted as unverified instead of failing, so an ordinary `sys_user` reference
still builds.

A reference also accepts a packaged record whose table extends the declared one:
the cache records each table's ancestry (nearest first) under `hierarchy`, so a
reference to `task` accepts an `incident` record. A hand-written cache without
`hierarchy` degrades that case to unverified rather than rejecting it. A package
that ships `sys_db_object`/`sys_dictionary` rows may deploy the tables it creates:
those rows fill in a dictionary the target does not have yet, while the
instance's dictionary stays authoritative for tables it already knows. If a
record's table returns no columns at all, `deploy` and a build with `--schema` or
`--check-schema` fail closed instead of uploading unchecked fields, naming the
table and record and suggesting `--schema` or `sys_dictionary` read access.

Without `--schema` or `--check-schema`, `jsn app build` behaves as before and
says so in its output: `schema: not checked (fully offline build: record fields
were not validated)`.

## Deleting records

ServiceNow's app package installer ignores `action="DELETE"` members in
`/update/*.xml`: the upload succeeds, the tracker reports success, and the row
remains on the instance. Because of that, the package backend refuses any
project that contains a tombstone (`records/<table>/<slug>.deleted.json`) at
both `jsn app build --backend package` and `jsn app deploy` time, before any
archive is written or uploaded.

To remove a record on the instance, use one of two paths:

- Ship the deletion through the update-set backend (`jsn app build --backend update-set`),
  then import, preview, and commit the update set on the target instance.
- Delete the record directly on the instance with
  `jsn records delete --table <table> --sys-id <sys_id>` and remove the local
  tombstone file from `records/`.

## Evidence status

The scope-prefix and pre-created-scope failures above were observed while
installing a 91-record scoped package on a development instance. They are
reported as seen, not as a complete list of install failures. The deploy
command's own upload, tracker and readback path is covered by the CLI test
suite.
