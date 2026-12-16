# Suite 9 — update-set promotion

Plain YAML scenario in the `yaml-demo` format. Replaces the rejected large
suite-9 framework; no custom executor, callbacks or XML parser.

## Prerequisites (approved, live run)

- A write-enabled runtime `--profile` (target instance) whose current scope and
  update set are **in progress** and restorable. Cleanup restores the exact
  saved scope/update-set sys_ids; a completed/ignored original set cannot be
  selected again by `updatesets set`.
- Approval for: creating one uniquely named (`${run.name}`) update set in
  `global` scope, completing it, and restoring the original context.
- An active configured remote update-set source is only *observed* (read-only)
  through `updatesets sources`; no remote credentials are read or printed.
- Writable local working directory for the exported `${run.name}.xml`. The
  exported XML is intentionally retained for review; remove the local file
  after inspection (it is not an instance write).

## Retention / reset

The created completed update set is retained on the target as platform
history. This suite does not delete it: there is no supported destructive
update-set delete path in the scenario surface, and deleting `sys_update_set`
rows is an operator reset, not cleanup. The created set has no members
(`count: 0`), so promotion mechanics are proven without leaving captured
metadata behind.

## Cross-instance honesty (unavailable gate)

The two-profile read-only comparison
`jsn updatesets diff --source <profile> --target <profile>` needs two distinct
runtime profiles. The current plain YAML runner accepts one runtime `--profile`
and has no source/target placeholders, so this suite does **not** fake a
two-profile diff or hardcode a second profile/origin. Cross-instance behavior
covered here is the read-only `updatesets sources` flag plus the product's
export/import inspection path. Run two-profile `diff` manually (or through a
runner that supplies both runtime profiles) rather than inventing values here.

## Source-backed commands used

Read from `cli/src/commands/updatesets.js`, `cli/src/commands/scopes.js` and
`--help` at the branch base:

```text
jsn updatesets current --json
jsn updatesets list --query "<encoded>" --columns ... --limit ... --json
jsn updatesets sources --query "<encoded>" --limit ... --json
jsn updatesets create --name <name> --description <text> --scope global --json
jsn records get --table sys_update_set --sys-id <id> --display-values raw --json
jsn updatesets complete <name> --notes <text> --expect-scope <scope> --expect-update-set <name> --force --json
jsn updatesets export <name> --out <file.xml> --json
jsn updatesets import <file.xml> --dry-run --json
jsn scopes set <scope-sys-id> --json
jsn updatesets set <set-sys-id> --json
```

`updatesets import --dry-run` is the product's own local XML inspection
(`inspectUpdateSetXML` in `cli/src/update-set-xml.js`); the scenario asserts its
summary instead of parsing XML itself. `--display-values raw` is used for the
identity/state readbacks.

## Run / validate

```sh
node <yaml-demo>/run.mjs \
  .github/scripts/acceptance/yaml-demo/9-update-set-promotion/scenario.yaml --validate

node <yaml-demo>/run.mjs \
  .github/scripts/acceptance/yaml-demo/9-update-set-promotion/scenario.yaml \
  --profile <runtime-target-profile> --expect-instance <https://target> --require-admin
```
