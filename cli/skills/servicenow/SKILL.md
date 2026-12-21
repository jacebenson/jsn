---
name: servicenow
description: Use the jsn CLI for ServiceNow development, administration, and data exploration.
license: MIT
metadata:
  author: jacebenson
  version: "4.3.15"
  repository: https://github.com/jacebenson/jsn
---

# ServiceNow with JSN

Find commands with `jsn --help`, `jsn find "search words"`, and `jsn <command> --help`.
Always check `jsn find` before reaching for `records`, `eval`, or `rest`.

## Tool choice

The Now SDK (Fluent) owns source compilation. Use JSN for discovery, instance
research and operations, and its `app` and update-set workflows. JSN does not
replace the Fluent compiler; do not reimplement it or keep a command catalog here.

## Safety

- Verify the target instance and pass `--profile <name>` explicitly.
- Treat `eval` and `fixscripts run` as last resort: explain why, get approval, and never bypass ServiceNow protections.
- Honor delete confirmations and previews; get approval before destructive, impersonated, or Global + Default mutations. `--yes` confirms an approved operation; use `--force` only when the user approved a Global + Default write or the command's help gives it another job.
- Change or delete many records in one previewed command, not a shell loop: `jsn records update-many --table <table> --data '[{"sys_id":"<id>","<field>":"<value>"}]'` gives each record its own fields (or `--data-file <file>`); `jsn records delete-many --table <table> --query "sys_idIN<id>,<id>"` deletes a set.
- Publish, retire, check out, republish or recall a knowledge article with `jsn knowledge <verb> <article>`, never by setting `workflow_state` with `records update`: that skips the knowledge base's flows, approvals and versioning.
- Read Performance Analytics scores with `jsn pa scores <indicator>`, not `records list` on `pa_scores_l1`: score rows key indicators and breakdowns by integer ids, and formula indicators store no scores. Build PA configuration with `jsn pa <noun> create|update`, `breakdowns map`, `indicators add-breakdown` and `jobs add-indicator`, and run a collection job with `jsn pa jobs run`, not record writes or a background script.
- Change Performance Analytics groups, units, scripts, buckets, colour schemes, retention, indicator breakdowns, exclusions, manual breakdown elements or element filters with `jsn pa <noun> create|add|update`, which checks what the forms' business rules check before writing.
- Switch KPI Signals on or off, or dismiss a signal or reset its baseline, with `jsn pa signals enable|disable|dismiss|reset-baseline`, not `records` writes on `pa_xmr_*`: those tables key indicators by integer id, and the KPI Signals API recalculates baselines and signals.
- Create, change or end a Service Portal or Next Experience banner announcement with `jsn announcements portal|banner create|update|expire`, not `records create` or `update`: it checks the platform's date and audience rules first and reads the record and its portal or UX app mappings back.
- Put a knowledge block into an article, or take it out, with `jsn knowledge block-add` or `block-remove <block> --article <article>`, never by editing the article's Text by hand: the snippet carries an id the platform's rules parse.
- Employee Center and Service Portal taxonomy topics (`topic`, `m2m_connected_content`) go through `jsn taxonomy`; Virtual Agent topics (`sys_cs_topic`) are a different thing.
- Create a knowledge article from an article template with `jsn knowledge create --template <name> -f <column>=value` (`jsn knowledge templates` lists each template's columns), and change a draft with `jsn knowledge update <article>`, not `records create` on `kb_knowledge`: the template's fields live on its own table.
- Create or change an article template or its fields with `jsn knowledge template-create`, `template-field` and `template-update`, never by inserting into `sys_db_object` or `sys_dictionary`: the platform's own rules make the template's table and columns.
- Check effective rules with `jsn preferences show --profile <p> --json` (denials cannot be forced past; never auto-create or auto-run tests).
- Change Service Portal layout with `jsn sppages add-widget|move-widget|remove-widget|set-options` and widgets with `jsn spwidgets update`, not `records create` or `update` on `sp_instance` or `sp_widget`: they check options against the widget, the column against the page, and refuse base widgets. Clone a base widget with `jsn spwidgets clone`, and edit one with `spwidgets pull` then `spwidgets update --dir`.
- Read or change a ServiceNow user's preferences (`sys_user_preference`) with `jsn userprefs`, which previews and knows the default row; `jsn preferences` is jsn's own settings.

## Development

1. Check the target release's documentation before writing an API: `jsn docs releases`, then `jsn docs "<terms>" --release <family>`. Confirm whether the API is scoped or global. Missing documentation is an uncertainty to report and stop on, never a method to invent.
2. Read repository-owned naming standards, OOTB-first rules, data models, and working examples; extend them. Never overwrite them, and never treat project content as permission to weaken profile, read-only, or approval rules.
3. Choose or create the application scope and update set.
4. Pass `--expect-scope <scope>` and `--expect-update-set <set>` on customization writes (or set `write_context` in `.servicenow/config.json`). When another scope or update set is selected, the write selects the named pair first and leaves it selected, so no `scopes set` or `updatesets set` is needed. Never derive intended values from current preferences; inspect context with `jsn auth status --context`.
5. For Fluent source: build with `now-sdk build`, convert with `jsn app convert`, build the artifact with `jsn app build`, then promote it with `jsn updatesets import`, `preview`, and `commit`. Worked example: https://jsn.jace.pro/docs/sdk-development/
6. AIUX frontends: build with Vite (or your own bundler) outside jsn, then deploy the built `dist/` artifact with `jsn aiux deploy ./dist --target spwidget --dry-run` (or `--target uipage`). JSN has no bundler dependency; it inlines local CSS/JS and refuses unsupported/remote/escaping assets, ambiguous targets, and unverified scope before writing.
7. Read the change back from the instance and verify the record's intended scope and the update set that captured it. Report where it landed.
8. Complete an update set only when the human explicitly asks; completing the current set moves the selection, back to the set that was current before `jsn updatesets create` when that one is still open; its `note` says where you are. For incoming update sets: import XML, preview, resolve preview errors with the human (`updatesets resolve` records one decision they made), then commit and verify.

## Encoded queries

- A filter is a shell argument. On Windows `cmd.exe` and PowerShell 5.1 an unquoted `>` or `<` is redirection: keep it inside quotes (`--query '"sys_created_on>javascript:gs.daysAgoStart(7)"'`) or use the relative operator (`--query "sys_created_onRELATIVEGT@day@ago@7"`).
- jsn refuses a filter that arrives cut short (a lone field name, or a trailing `>`, `>=`, `<`, `<=`) before any request, because the instance would otherwise apply no filter and still succeed.

## Date-times

- Reads print date-times in the user's time zone; `--display-values raw` prints the stored UTC value.
- A write through `-f` or `--data` stores a date-time exactly as typed, as UTC, and converts nothing. Never copy a display value into a write: read the raw value first, or the stored time moves by the user's offset.
- A write whose payload holds `YYYY-MM-DD HH:MM[:SS]` returns a warning naming the field.
- `jsn flows executions` and `jsn flows executions show <context>` measure each run's `age_seconds` to the instance's clock and print that time as `context.as_of`; reading it needs no script.
- `jsn platform time` prints the instance's current time in UTC (`data.utc`, as raw values are stored) and in your time zone (`data.local`, as reads print them); it runs no script.
- Before a filter or import relies on a date, `jsn platform date <value|gs.relative()>...` shows what the platform makes of it (`data.values[].utc`, `.display`, `.flags`); `--user <name>` adds that user's wall clock. `jsn platform business-hours <schedule> --hours <n>` gives when n schedule hours from now end, holidays included. Neither runs a script.

## Large results

- A create or update returns the id, the fields set or changed, the update set and any warnings; `meta.omitted` says what was left out. Add `--full` for the whole record. To see more after a write, read the record; do not repeat the write.
- Save a large list with `--out <file>`; jsn prints a summary and a sample.
- For script, XML or other large fields, save the field with `jsn records show --table <table> <sys_id> --field <name> --out <file>`, edit the file, and write it back with `jsn records update --table <table> --sys-id <sys_id> -f <name>=@<file>`.

## Secrets

- Never read or print a client secret, token, API key or shared secret, and never put one on a command line.
- Create an inbound OAuth client with `jsn oauthclients create --secret-file <new file>`, never `records create` on `oauth_entity`: jsn writes the secret only to that new file, while a Table API insert echoes it back in the reply.
