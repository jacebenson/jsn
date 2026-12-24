---
title: Records
---

Query, create, update, delete, bulk-edit, and watch records on any ServiceNow table.

## Querying and reading records

```bash
# List records with an encoded query and specific fields
jsn records list --table incident --query "priority=1^active=true" --fields number,short_description,state --limit 25

# A large list: save the rows to a new file and print only a summary and a sample
jsn records list --table cmdb_ci_server --fields name,ip_address,os --limit 5000 --out servers.json

# Get one record by sys_id or identifier (the table can also come first: jsn records show incident INC0010001)
jsn records show INC0010001 --table incident
jsn records get --table incident --sys-id 0123456789abcdef0123456789abcdef
jsn records get --table incident --identifier INC0010001 --identifier-field number

# Count matching records
jsn records aggregate --table incident --query "active=true" --count
```

Without `--fields` (or `--columns`), common tables such as `incident` list their usual columns. Any other table lists `sys_id` and whichever of `number`, `name`, `title`, `short_description`, `label` and `sys_updated_on` it has.

jsn validates `--query` before sending, so misspelled field names or malformed operators fail fast instead of silently returning unfiltered rows. This includes a filter a shell has cut short: jsn refuses a lone field name, or a filter ending at `>`, `>=`, `<`, or `<=` with no value, before sending any request.

### Quoting a filter on Windows

Windows `cmd.exe` treats an unquoted `>` or `<` as output redirection. An unquoted operator in a filter cuts the argument at the operator, sends the rest of the filter to a file, and leaves jsn with a lone field name. PowerShell 5.1 has the same problem. Keep the operator inside quotes:

```bat
jsn records aggregate --table change_request --query '"sys_created_on>javascript:gs.daysAgoStart(7)"' --json
```

Or avoid `>` entirely with ServiceNow's relative operator (`RELATIVEGT` is "relative, after"):

```bash
jsn records aggregate --table change_request --query "sys_created_onRELATIVEGT@day@ago@7" --json
```

[Query operators reference](https://sn.jace.pro/docs/operators/) lists every encoded operator, including the relative family (`RELATIVEGT`, `RELATIVELT`, `RELATIVEGE`, `RELATIVELE`, `RELATIVEEE`).

The same rule applies anywhere a filter is typed: `--query`, `--filter` and `-q` are all shell arguments, and an unquoted `<` is a redirect too.

A sorted list ends its sort on `sys_id`, in the direction of your last sort key. Rows that tie on your sort keep one order from page to page.

Lists print date-times as display values in the signed-in user's time zone. When those are not UTC, the output carries a warning naming the offset (for example `UTC-08:00`). Pass `--display-values raw` for the stored UTC values.

Writes are the other half of that rule. A date-time in `-f` or `--data` goes to the Table API exactly as typed, and the stored value is UTC. A time copied from a list or `show` is a display value and moves by your zone offset when written back. Read the record with `--display-values raw` first, or use the raw value from `--display-values both`. A write whose payload carries a date-time of the shape `YYYY-MM-DD HH:MM[:SS]` returns a warning naming the field; nothing is converted.

A password field prints as its type, `[hidden: password]` or `[hidden: password2]`, in every `--display-values` mode and in the record a create or update prints back; an unset one prints as empty. `show --field` refuses one, and a write whose value is that text is refused before anything is sent. `jsn diff record` still reports a password that differs, without its values. A password in `-f` or `--data` is saved by a write of its own that makes the instance encrypt it, after the other fields, so a create with a password is an insert and then an update, and an insert rule or mandatory policy that needs the password finds none. `--write-mode metadata` refuses one, since the XML import would store it as readable text. An `update-many` preview does not repeat an inline `--data` that sets one. `jsn rest`, `jsn eval`, `jsn graphql` and XML exports return what the instance returns.

A conditions field, such as an SLA's `start_condition`, takes the encoded query (`active=true^priority=1`). Some show as display text (`Active = true .and. Priority = 1 - Critical`). jsn refuses a write of that text before sending anything, so read the record with `--display-values raw` and send the raw value.

## Creating, updating, and deleting

```bash
# Create a record
jsn records create --table incident -f short_description="VPN down" -f urgency=2

# Update a record, named by sys_id, or by number or name matched exactly (the table can also come first: jsn records update incident INC0010001)
jsn records update --table incident --sys-id 0123456789abcdef0123456789abcdef -f state=2
jsn records update INC0010001 --table incident -f state=2

# Edit a large field, such as a script, in a file: save it, edit it, then send it back
jsn records get --table sys_script_include --sys-id 0123456789abcdef0123456789abcdef --field script --out script.js
jsn records update --table sys_script_include --sys-id 0123456789abcdef0123456789abcdef -f script=@script.js --expect-scope global --expect-update-set "My Feature"

# Delete a record (asks first; with no terminal, refuses until your user approves and you add --yes).
# On a group membership or direct role row, the refusal names groupmembers remove or userroles remove, which preview first.
jsn records delete --table incident --sys-id 0123456789abcdef0123456789abcdef --yes
```

Use `--data '{"field":"value"}'` or `--data-file payload.json` for larger payloads. When a Table API write is blocked on metadata fields, `--write-mode metadata --yes` writes via XML import (note: XML import skips business rules). For an update-tracked table (`sys_metadata`), after the write jsn asks the platform's update manager, in a background script, to recapture the live complete record into the verified selected update set and verifies the stored update XML against the live record XML snapshot, rather than reading a client snapshot and importing it back; a capture failure names the record and warns that its capture may be partial. The comparison skips the columns the platform itself never saves to an update set (dictionary attribute `saver_exempt=exempt_always`, such as `sys_class_path` on `sys_db_object`), unless you supply one: then the capture is reported as incomplete. A `sys_dictionary` create needs `name` and `element` (no `element` when `internal_type` is `collection`, the table's own row), and a `sys_documentation` create needs `name` and `language`, because the import files the change under those names; without them jsn refuses before writing. It refuses before writing when the capture path or session update set cannot be verified. That import needs a UI session from a Basic profile with a password or an OAuth profile, and tracked-table recapture needs background script access. A browser-session (gck) or token profile has no password, so jsn refuses before any sign-in and `--yes` does not bypass it; use the instance's Import XML manually instead. Only failed password logins count toward `glide.user.max_unlock_attempts` and can lock the account; this refusal spends no attempt.

`records create` and `update` warn on stderr when a field sent was not stored (`--strict` exits non-zero). An encrypted password never reads back as it was sent, so jsn compares it with what the field held before the write, and one that did not change is reported as not stored. Ticket, `users`, `groups create` and table family create and update print the same per-field warning, except families with their own write path, such as `catalogscripts` and the guided `cataloguipolicies create`. Work notes and comments are not compared, since they read back as the whole journal, and neither are `sys_` fields such as `sys_scope`. Fields whose dictionary type is `html` or `translated_html` are compared after normalizing the sanitizer's entity encoding, added `rel` tokens on links, and whitespace between tags; a difference limited to those changes prints an information line and `--strict` still passes, while other field types and real HTML changes still fail. The `--write-mode metadata` retry appears only when the mismatched fields are writable and the active profile can open the XML import session: it is omitted for `sys_remote_update_set`, `sys_` fields, and browser-session (gck) or token profiles. When `records create` or `update` drops `cat_variable` on `catalog_script_client`, the warning instead points to `jsn catalogscripts update <sys_id> --variable <name|sys_id>`, which writes that field through a background script.

### Changing or deleting many records

```bash
# The same fields on every record a query matches
jsn records bulk --table incident --query "active=true^priority=5" -f priority=4 --execute

# Each record its own fields, from one JSON array: preview, then write
jsn records update-many --table incident --data '[{"sys_id":"<sys_id>","impact":"3"},{"sys_id":"<sys_id>","impact":"2"}]'
jsn records update-many --table incident --data '[{"sys_id":"<sys_id>","impact":"3"},{"sys_id":"<sys_id>","impact":"2"}]' --yes
jsn records update-many --table sys_user --data-file moves.json --yes

# Every record a query matches, such as a list of sys_ids: preview, then delete
jsn records delete-many --table cmn_department --query "sys_idIN<sys_id>,<sys_id>"
jsn records delete-many --table cmn_department --query "sys_idIN<sys_id>,<sys_id>" --expect-count 2 --yes
```

Without `--execute`, `bulk` previews the matching count and changes without writing. `--execute` asks first; with no terminal, add `--yes` once the write is approved.

`update-many` takes a JSON array with one object per record, its `sys_id` and the fields to set on it, inline with `--data` or from a file with `--data-file`. Without `--yes` it shows each record's current and new values and writes nothing. Before the first write it refuses the whole batch if any record is not on the table, or if any record's fields or customization scope would be refused by `records update`. It then updates each record through the Table API and reads every one back; a failed write, an empty reply or a field that did not persist exits nonzero. `--limit` (default 200) caps the batch.

`delete-many` previews the count and a sample; `--yes` with `--expect-count` deletes, then checks that nothing matching is left. `records delete` removes one record, and refuses a comma list of sys_ids with the `delete-many` preview for them.

## Watching a ServiceNow record

`jsn records watch` streams live changes to one record or an encoded query over ServiceNow's Asynchronous Message Bus (AMB), instead of polling.

```bash
jsn records watch --table incident --sys-id 0123456789abcdef0123456789abcdef --timeout 300 --json
jsn records watch --table incident --identifier INC0010001 --identifier-field number --max-events 1 --json
jsn records watch --table incident --query "priority=1^active=true" --timeout 300 --json
```

### Key options

- `--timeout <seconds>` — stop automatically after a bounded duration.
- `--max-events <n>` — exit cleanly after receiving `n` change events.
- `--json` — emit one NDJSON event per line (`connected`, `change`, `reconnected`, `done`) for scripts and agents.
- `--query <encoded>` — watches every record matching the query now or later (validated before subscribing).

### Notes

- **Auth:** Uses your active profile's session/credentials. Requires read access to the target table and AMB access on the instance.
- **Reconnects:** Reconnects automatically on transient drops and emits a `reconnected` event. Events that occurred while disconnected are not replayed.
- **Cancellation:** Press `Ctrl+C` (or send `SIGINT`/`SIGTERM`) to unsubscribe cleanly.