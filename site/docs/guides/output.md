---
title: Output and record context
---

Choose a human or machine format, then understand record metadata and related-list counts that accompany output.

## JSN output and automation

## Human output first, structured output when needed

Most commands are designed to be useful at a terminal. Add JSON output when another tool needs stable structured data.

```bash
jsn records list --table incident --limit 10
jsn records list --table incident --limit 10 --json
```

Keep the command and profile visible in scripts. That makes automation easier to review and reduces accidental cross-instance changes.

### A default format

A shell, CI job, or agent harness can set one format for every command instead of passing a flag on each call:

```bash
export SERVICENOW_FORMAT=csv
jsn records list --table incident --limit 10   # prints what --csv prints
```

The same default can sit in a config file as `"format": "csv"`: the user config (`$XDG_CONFIG_HOME/servicenow/config.json`, or `~/.config/servicenow/config.json`) or a project's `.servicenow/config.json` in the current directory.

- It takes the names `--format` takes, in any case: `auto`, `json`, `markdown` (or `md`), `styled`, `quiet`, `csv`, `tsv`.
- Precedence is a format flag (`--format`, `--json`, `--csv`, `--tsv`, `--markdown`, `--styled`, `--quiet`, or `--get`, which extracts from JSON) > `SERVICENOW_FORMAT` > the project config > the user config > `auto`.
- An invalid format prints one warning on stderr naming the variable or the file, and the command continues with `auto`; stdout is unchanged.
- The default sets how results are printed; it is not a flag. A check that refuses a flag combination, such as `records show --field` with `--csv`, does not count it.

### What a write prints

A create or update prints the record's id and name, the fields you sent, the fields the command saw change, and, for a customization, the scope and update set it landed in. Add `--full` for the whole record and every check.

```bash
jsn incidents update INC0010001 -f state=2 --json
jsn incidents update INC0010001 -f state=2 --json --full
```

- `meta.omitted` says what was left out (with `--quiet`, `--csv` and `--tsv`, a line on stderr). It counts the other fields, and names a value over 500 characters that the instance stored as you sent it, such as a script.
- A field the instance did not store as sent still prints its stored value, with a warning on stderr and, in JSON, in `meta.warnings`.
- `context.instance_url` names the instance that was written to.
- `flows create` and `flows update` leave out `processflow`, the whole flow definition, and `payload`, the update set's XML copy of it; `actions create` and `actions update` leave out `definition`.
- `--get` and `--out` work on the whole result, so a script that extracts a field reads it as before. A script that parses the JSON of a write and needs a field it did not send adds `--full`.

[Browse the full feature catalog](/features/).

## Dynamic record metadata

`forms show <table> --view <name>` reads shared form layouts and related-list
metadata through the normal output controller (including `--json` and `--get`).
Generic `records get` presentation and request count are unchanged.

- **Hierarchy & form layout:** Follows `sys_db_object.super_class` for inherited
  layouts and resolves `sys_ui_form` → `sys_ui_form_section` → `sys_ui_section` →
  `sys_ui_element`. Custom views do not silently fall back to `Default view`, and
  personalized user layouts are excluded.
- **Related lists:** Combines configured related-list entries with discoverable
  dictionary references. Only `query_status: reference` describes an ordinary
  static reference query; `platform_required` marks scripted/advanced relationships
  (never executed), and `unavailable` marks relations that cannot be safely
  described from visible metadata.
- **Coverage:** Reports `observed` or `partial` with explicit warnings for
  ACL-denied, truncated, ambiguous, or capped sources. A successful empty read
  means no visible metadata, not proof that hidden metadata does not exist.

## Related-list counts and lazy navigation

Specialized record `show` commands (tickets, requests, and factory table commands)
can opt into supplementary related-list counts with `--related` and `--view <name>`.
Generic `records get` is unchanged.

- Adds `_related` to the record with each considered list's observed count (or
  `count: null` with `status: unavailable`), a `nonempty` list of actionable
  `records list` commands bound to the parent ID and active profile/instance, and
  coverage warnings.
- Counts use the ServiceNow Aggregate API (`sysparm_count=true`) and never fall
  back to fetching full record lists. Denied, failed, or malformed responses stay
  `unavailable` rather than `0`.
- Only safe AND-only literal configured filters are counted; scripted relationships,
  OR/NQ branches, or hidden filters remain `unavailable` with no aggregate request.
- `--related-limit <n>` adjusts the default 50-list bound (1–1000). Skipped
  descriptors stay explicitly listed as unavailable.