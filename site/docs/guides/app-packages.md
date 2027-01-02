---
title: App packages
---

Author, build, validate, and install source-controlled ServiceNow application projects with `jsn app`.

## Starting a project

```bash
# Initialize a new app project
jsn app init --dir ./my-app --name "My App" --scope x_myco_app --sys-id <sys_id>

# Or pull an existing application from your instance
jsn app pull x_myco_app --dir ./my-app
```

A project contains `app.js` (name, scope, sys_id) and a `records/` directory organized by table (`.json` or `.js` record files).

`jsn app convert <dir>` writes the same layout from a Now SDK (Fluent) project's `now-sdk build` output. A record the build deletes becomes a tombstone (see below), so the update set deletes it rather than writing a blank row. A `delete_multiple` instruction, which the SDK writes to clear a record's child rows (an ATF step's inputs, a flow's steps) before writing them again, becomes a scoped cleanup (see below): the update set ships the platform's `delete_multiple` instruction in the update member that installs the parent, before the current children are inserted (nested children included), so a child removed from source is removed on upgrade. The SDK's clear for a flow's parts ends in `^sys_idNOT IN<sys_id>,<sys_id>`, the parts the flow still has; that list is kept as written. A parent the build deletes can own a cleanup too: the instruction then ships in the update member that deletes it. `jsn app convert` refuses any other query that is not plain `field=value` equality, does not name the field that references one converted parent, or names no single converted parent; it never drops one silently.

A database index is not a record in the SDK's build: it is declared only in `dist/app/dictionary`, which neither an update set nor a jsn package carries. `jsn app convert` writes each one as a `sys_index` record under `records/sys_index/`, unique or not as declared, and the platform makes the index when the record lands, under a name it picks. It leaves out, and lists as skipped, the indexes the platform makes with the column: a plain one on a single reference column, and a unique one on a column that is itself unique. It refuses an index with no columns, an invalid column name, a repeated column, an unknown `unique` value, or two declarations for the same table and columns. Two cases to know: when a plain index's columns are the start of another index's on the same table, the platform keeps only the longer one; and an index removed from source, or given other columns, stays on an instance that already has it, unique or not. Drop it there by hand: a tombstone for a `sys_index` record fails the update set commit.

## Project & package format

### `app.js`

Every project starts with an `app.js` manifest at its root. `app.version` is required when `backend: package`:

```js
export default {
  version: 1,
  app: {
    name: 'Demo App',
    scope: 'x_myco_demo',
    sys_id: 'dddddddddddddddddddddddddddddddd',
    version: '1.0.0',
  },
  backend: 'package', // or: 'update-set'
  description: 'Demo application',
};
```

### Record files (`records/<table>/`)

Every record lives in a directory named after its ServiceNow table (`table` inside the file must match the directory name). Four file forms are supported:

1. **Inline script record (`<slug>.js`)** — script body at the top, one blank line, then `export default` metadata. `script: LaptopUtils` binds the top-level symbol in the file (or use a path from the project root like `'code/laptop-utils.js'`):

```js
var LaptopUtils = Class.create();
LaptopUtils.prototype.isStandard = function (model) {
  return model === 'ThinkPad';
};

export default {
  sys_id: '22222222222222222222222222222222',
  table: 'sys_script_include',
  fields: { name: 'LaptopUtils', active: 'true' },
  script: LaptopUtils,
};
```

A script column with another name goes under `code`, bound the same way: a `sys_module` record ends `code: { content: Offers }`.

A Now SDK build sends each server file twice: as a `sys_module` record and inside the script include, business rule or other record made from it. `jsn app convert` and `jsn app pull` write that script once, as `records/sys_module/<slug>/content.js`, and the other record names the file, so one edit changes both. The slug comes from the module's name after a convert, and is its sys_id after a pull:

```js
code: { script: 'records/sys_module/x_1234_loans-0.0.1-src-server-loans.js/content.js' },
```

If the two copies on the instance ever differ, `jsn app pull --force` writes each record its own script again; without `--force` the pull stops, as it does for any file it would replace.

2. **JSON record (`<slug>.json`)** — data-only records or records with lifted script files under `code/`:

```json
{
  "sys_id": "11111111111111111111111111111111",
  "table": "sys_script",
  "fields": { "name": "Demo Rule", "collection": "incident", "active": "true" },
  "code": { "script": "code/demo-rule.js" }
}
```

A `script` or `code` path starts at the project root, except that a `code` path beginning `./` is read from the record file's own directory. Column values always go inside `fields`: a file with them at the top level is refused with one line that shows the shape it should have. `jsn app init` and `jsn app build --help` print a working example of both JSON shapes.

Records may also include a one-level `children` array (`[{ sys_id, table, fields }]`) for child rows installed as a unit with the parent.

3. **Deletion tombstone (`<slug>.deleted.json`)** — written by `jsn app remove`. Missing files are never treated as deletes; only a `.deleted.json` tombstone emits a `DELETE`:

```json
{
  "sys_id": "22222222222222222222222222222222",
  "table": "sys_script_include",
  "deleted": true,
  "name": "LaptopUtils"
}
```

4. **Scoped cleanup (`<slug>.cleanup.json`)** — written by `jsn app convert` for a Now SDK `delete_multiple` instruction. It clears the rows of `table` whose fields match `query`, then the project's own records insert the current children. The query must be plain `field=value` terms joined by `^` (no `OR`, ranges or operators), optionally closed by one `sys_idNOT IN` list of up to 1,000 sys_ids to keep (never with `NQ`, whose second half the list would not reach), and `anchor_table`/`anchor_sys_id` must name a record the project ships or deletes. A project that deletes the anchor but still holds a row that belongs to it, and that the list does not keep, is refused. At least one term must be the field by which the cleared rows reference that record (`document_key=<anchor sys_id>`, or the inherited foreign key for a grouped child), with the anchor's identity as its value; a value the anchor merely shares (`value=shared`, a name or label) is refused because it would clear another parent's children. The anchor may itself be a nested record at any depth — a Flow action's snapshot nested under the action, with the step under the snapshot — and the reader resolves it exactly as the writer does; the instruction then rides in the top-level member that installs it. The build writes the instruction into that member's payload as a `delete_multiple` element before any insert of the cleared table, including nested children. The anchor's member is also ordered before any other member that ships a row the query actually matches (same table and same reference value); a member that merely carries the cleared table under another parent is not a dependency, so two grouped records that each own their own cleanup do not wait on each other:

```json
{
  "table": "sys_variable_value",
  "cleanup": true,
  "query": "document_key=22222222222222222222222222222222",
  "anchor_table": "sys_atf_step",
  "anchor_sys_id": "22222222222222222222222222222222"
}
```

A cleanup is an update-set feature. The package backend refuses a project that carries one rather than shipping an install that keeps a child the source removed; build with `--backend update-set` to ship it.

- Do not set `sys_scope` or `sys_update_name` manually — the builder generates both.
- Write a reference to a platform record by its name where the platform looks it up that way: a table's parent (`"super_class": "task"`), the role of a table, an ACL or a UI action, a contained role, and the view of a form, list, related list or UI action. A platform table has a different sys_id on every instance, so a sys_id copied from one leaves the table with no parent on the next. `jsn app convert` keeps the names the SDK build carries.
- To index a table's columns, write a `sys_index` record: `logical_table_name` (the table), `table` (the same name, which the instance resolves), `col_name_string` (the columns, in order, joined by commas), `index_col_name` (the same list) and `unique_index`. The platform replaces `index_col_name` with the columns' own sys_ids, but fails the whole install when it is empty or left out. No role can read `col_name_string` back, so a deploy verifies the rest of the record and lists the columns as unverified. Write no record for an index the table already has, such as the plain one every reference column gets: the platform skips the record, and the deploy reports it missing. An app that `now-sdk install` put on the instance has its indexes without records, so a package deployed over it reports each of them the same way. `jsn app build --backend package` refuses an explicit `sys_index` that names the index the platform makes with a single column: `unique_index=true` on a column with `unique=true`, or `unique_index=false` on a `reference` column, because the platform makes that index with the column and skips the record. Keep the column declaration, or set `unique` to `false` and keep the `sys_index` record for a non-reference column. A plain index on a unique column, a unique index on a reference column without `unique=true`, a missing or noncanonical `unique_index`, and a composite index that includes a unique or reference column are different indexes and stay allowed.
- A column a new record leaves out takes its default from the instance's dictionary. Write `""` to keep a column blank that has a default. A record that already exists keeps its value, except as described for tables and labels below.

### Built package archive (`.zip`)

When `backend: package`, `jsn app build` writes `<scope>-<version>.zip` matching ServiceNow's native "Install from file" layout:

```text
/package_inventory.csv          # format version (1.0.0) + <path>;<sha256> per file
/dictionary/<table>.xml         # table bootstrap descriptor (complete authored tables)
/scope/sys_app_<sys_id>.xml     # application record
/update/<table>_<sys_id>.xml    # INSERT_OR_UPDATE record (or DELETE tombstone)
/update/sys_dictionary_<table>_null.xml  # a table's own dictionary row, loaded after its columns
```

For a complete authored table (one `sys_db_object` record, its own `sys_dictionary` `collection` row, and typed column rows) whose `sys_db_object` record explicitly sets all four `read_access`, `create_access`, `update_access` and `delete_access` flags to `true`/`false`, and whose table name is bound to the app scope (`<scope>_...`, or `u_...` in Global), the package writes a supported `/dictionary/<table>.xml` bootstrap descriptor. It pins `db_object_id` to the authored `sys_db_object` sys_id, resolves `extends` to the parent table's name, and copies the explicit access flags, column types, exact `max_length` values, references, choices and unique flags in input record order. Absent optional fields (`attributes`, role lists, `caller_access`) are not synthesized, a choice with no language keeps it absent, and duplicate logical choices or duplicate columns/table definitions are refused before an artifact is written. Tables with omitted or non-boolean access flags, a valid external parent sys_id not in the package, or a partial table update without its own collection row keep the existing update-document route and get no descriptor; this is an honest safe fallback, not a descriptor-parity claim. Duplicate columns on a fallback table are likewise left on the pre-existing update path. Descriptors are listed in `package_inventory.csv` with their hashes and load before the table's records. Database indexes stay as `sys_index` records in `/update/` (convert writes them from the SDK's dictionary declarations), so the descriptor does not duplicate index declarations and makes no SDK descriptor-byte parity claim. Packages with no authored tables have no `/dictionary/` entries and keep the previous archive layout.

Before upload, `jsn app deploy` and `--plan` read `sys_db_object` by table name for every descriptor-bearing table. A table is allowed only when the target returns zero rows (new table), or exactly one row whose `sys_id` equals the authored `sys_db_object` sys_id and whose `sys_scope` equals this app's scope. A different `sys_id` (including a same-name row that natural-key readback would otherwise accept), a foreign or unreadable scope, duplicate name rows, or an unreadable lookup refuses the deploy with zero upload and appears as the same problem in `--plan`; the descriptor path never repins an existing table through key fallback. Existing-table upgrade and uninstall/reinstall behavior still requires live acceptance before release.

Rows on tables that do not extend `sys_metadata` are automatically wrapped as `sys_metadata_link` snapshots so both installs and upgrades apply them. A record with `"install": "new_only"` or `"install": "demo"` ships as itself in `/unload/` or `/unload.demo/`. A `new_only` record on a table the same package creates, or with a value in a column it adds, ships as a snapshot in `/update/`, after the package's table and column definitions, because `/unload/` loads before that table or column exists. An install from file loads `/unload/` every time, so redeploying puts a `new_only` record back to the package's values; `/unload.demo/` loads only with `--demo-data`. Without `--demo-data`, `jsn app deploy` and `--plan` name demo records under `skipped_records` instead of comparing them.

After the install, `jsn app deploy` reads every record back by sys_id and fails on any difference. Two rows of a table are the exception to the sys_id: the platform writes each column's label row (`sys_documentation`) itself, under a sys_id of its own, and a table's own row (`sys_db_object`) keeps its own sys_id (the package's on a new table, the instance's when the table already exists). The deploy finds a table row by its name and a label row by table, element and language, still compares every other field, scope included, and lists any row found under another sys_id under "rows the platform made". An absent `sys_choice_set` carrier for a table shipped with a bootstrap descriptor is verified through its installed `sys_choice` rows only when the carrier has the exact supported logical fields (`name`, `element`, `sys_class_name=sys_choice_set`, `sys_name=element`, `sys_package=<app sys_id>`, no other authored field), the table column's choices are present in the built descriptor's structured choice coverage, a strict read proves the carrier absent, and the built artifact matches the current project entries. Each required scope-less child choice field (excluding synthetic `sys_scope`/`sys_package`, not uploaded) must be returned equal and the actual `name`/`element` must match the carrier; any unread meaningful field, missing, duplicate, extra or different child choice fails. Carriers without a descriptor keep the exact carrier check. A `sys_dictionary` collection row (`element` empty, `internal_type` `collection`) uploaded with a blank `attributes` value accepts only the exact platform default `enforce_dot_walk_cross_scope_access=true` when the actual returned row proves the equal `name` key, empty `element` and `collection` type; an authored value, other value or missing/different returned shape remains a disagreement.

### Built update set (`.xml`)

When `backend: update-set`, `jsn app build` writes one retrieved update set for `jsn updatesets import`. The app's version ships only in the app's own row in `records/sys_app/`, which `jsn app convert` keeps from the SDK build (the SDK takes the version from `package.json`). Committing a set writes every field of that row, so it ships whole, must name a version, and must match `app.js` on name, scope and version. Convert leaves out a row with no version. A project without that record ships no version: the installed app keeps the one it has, and the build prints a warning. The package backend ships the same row as its scope document, or writes one from `app.js` when the project has none. It refuses a `records/sys_app` record for any other app.

Every record of a scoped app names the app in `sys_package` and `sys_scope`, unless its record file sets them, so a commit keeps the app's records in the app. A set built before jsn did this left them with no package; build the project again and commit the new set to repair them. A Global project's records are sent without either field. If the project is a custom app in the Global scope, check its records' package after a commit.

A commit also writes a table's row and a label's row whole: a setting the record leaves out goes back to its default on the instance. For a table that turns off `alter_access`, `actions_access` and `client_scripts_access`, so put them in the `sys_db_object` record when the app needs them. A column's row keeps the values its record leaves out.

### Installing at the same version

An install whose app version is not higher than the installed one is not an upgrade. A plain `jsn app build` stays local and cannot know what the instance holds, so the commands that already read the instance compare the two: `jsn app build --check-schema`, `jsn app deploy` and `jsn app deploy --plan`. Each reads the installed version from `sys_app` by scope, or from `sys_store_app` when the scope has no `sys_app` row, and reports it under `app_version` in the JSON (`status` is `upgrade`, `not_higher`, `not_installed` or `unknown`). When the project's version is not higher it adds a warning that names both versions and where to raise the project's: `app.version` in `app.js`, plus the `records/sys_app/` record for an update-set project, or `version` in the Now SDK project's `package.json` for one made by `jsn app convert`. Versions compare as dotted numbers, so 1.10.0 is higher than 1.9.0. The warning never stops the build or the install.

## Adding, building and removing records

```bash
# Write a record file with a new sys_id, with its script in a project file
jsn app add sys_script -f name="Set priority" -f collection=incident -f when=before -f action_insert=true -f active=true --script-file code/set-priority.js --dir ./my-app

# Validate and build an installable XML artifact
jsn app build --dir ./my-app --out ./my-app.xml

# Remove a record from the project (writes a tombstone)
jsn app remove sys_script/my_rule --dir ./my-app
```

`jsn app add <table>` writes `records/<table>/<slug>.json` and contacts no instance. The file name comes from the record's name, as `jsn app pull` names it, or from `--slug`. It reads the project back the way `jsn app build` does and keeps the file only when the record builds. It does not replace an existing file without `--force`, which rewrites the fields and script and keeps the sys_id; a file that also holds grouped children, an `install` policy or other code is left for you to edit. The script stays in its own file inside the project; `-f <field>=@<file>` stores a file's text in the record instead. Field names are not checked against the table until a build with `--schema` or `--check-schema`.

### A new table

A new table needs its own `sys_dictionary` record, with the type `collection` and no `element`, beside its `sys_db_object` record and its columns. The platform creates the table from that record: without it the other records install and there is no table.

```bash
jsn app add sys_db_object -f name=x_1_demo_loan -f label=Loan --dir ./my-app
jsn app add sys_dictionary -f name=x_1_demo_loan -f internal_type=collection --dir ./my-app
jsn app add sys_dictionary -f name=x_1_demo_loan -f element=state -f column_label=State -f internal_type=string -f max_length=40 --dir ./my-app
```

`jsn app deploy`, `jsn app deploy --plan` and a package build with `--check-schema` look for the table on the instance when that record is missing, and refuse the project if the table is not there. A build that reads no instance cannot tell a new table from a change to an existing one, so it warns instead, and so does an update-set build.

After an install, `jsn app deploy` checks the actual table for every `sys_db_object` row it read back, once per table name. The check uses the name on the installed row, so a partial update that omits `name` is still checked, and only for rows in the app's scope. A missing table (HTTP 400 `Invalid table`) is a readback disagreement and fails the deploy before flows and actions are published; an installed row with no valid table name or a foreign scope is reported without probing that name. Any other failure of the table read keeps its error classification, message, status and hint: authorization (403), authentication (401), transport failures and malformed responses fail the deploy instead of being reported as a missing table. The pre-install check keeps the same classification for failures before upload; it still treats a 403 as a table it cannot show, and only a missing table is refused as an invalid project.

## Four rules for clean installs

1. **Scope prefix must match the target instance's company code** (`x_<company_code>_<app>`).
2. **Do not pre-create the scope** on the target instance before installing the package.
3. **Keep `sys_id` values stable and unique** across top-level records and child records.
4. **Validate locally with `jsn app build`** before importing—build fails fast on a file with the wrong shape, missing script paths, or duplicate `sys_id`s and writes no partial artifact.
