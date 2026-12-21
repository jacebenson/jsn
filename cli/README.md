# JSN: ServiceNow CLI

Read ServiceNow records, inspect platform metadata, search documentation, and make explicit changes from your terminal or AI agent.

[npm](https://www.npmjs.com/package/@jacebenson/jsn) · [GitHub](https://github.com/jacebenson/jsn) · [JSN docs](https://jsn.jace.pro/docs/install/)

## Install and connect

Use the current [Node.js LTS release](https://nodejs.org/en/about/previous-releases) and npm on macOS, Linux, or Windows. Older Node.js release lines are not supported.

```sh
npm install -g @jacebenson/jsn
jsn setup
```

Setup connects a named profile to your instance. Its default preset allows writes, so enable read-only mode before exploring. See [setup and authentication](https://jsn.jace.pro/docs/setup/).

For unreleased changes, use `npm install -g @jacebenson/jsn@dev`; see [channels and updates](https://github.com/jacebenson/jsn/blob/main/site/docs/maintainers/releases.md).

### Slow instances and HTTP timeouts

REST reads and auth/session checks share one request budget, so a slow instance or VPN gets one knob instead of two hidden constants:

```sh
jsn records list --table incident --timeout 180
JSN_HTTP_TIMEOUT=180 jsn records list --table incident
```

The flag beats the environment variable, which beats the built-in defaults (60s for REST, 30s for auth and browser-session checks). Values are whole seconds, 1 to 86400; anything else is a usage error before a request is sent. The budget covers the whole request including the body read. Node's `fetch` exposes no connect-only timeout, so there is no separate connect phase. Commands that take their own `--timeout` (ATF polling, scripts, `records watch`) keep that meaning, so set `JSN_HTTP_TIMEOUT` when you need both. See [setup and authentication](https://jsn.jace.pro/docs/setup/).

### Behind a proxy

`jsn` uses Node's global `fetch`, so a corporate proxy is enabled by the launch environment, not by jsn flags:

```sh
NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://proxy.corp.example:8080 jsn records list --table incident
```

Node 24+ reads `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` only when `NODE_USE_ENV_PROXY=1` is set before the process starts; setting it later does nothing. If a proxy is configured without that opt-in, the failed request's hint names it instead of printing a bare `fetch failed`. See [setup and authentication](https://jsn.jace.pro/docs/setup/).

## Read and discover

```sh
jsn records list --table incident --query "active=true" --limit 5 --json
jsn find --table incident
jsn columns list --table incident     # every column, inherited ones included, and what each references
jsn columns show incident.priority    # dictionary entry, whether it is audited and its choices, inherited from task
jsn docs "GlideRecord" --limit 5
jsn --help
```

Instance reads use your selected profile; add `--profile <name>` to choose another. Documentation search uses the hosted service by default and needs no ServiceNow connection; with a profile selected and no release named, it reads the instance's release to choose the documentation family. Use `jsn <command> --help` for options or `jsn --all-commands --help` for the full reference.

## The instance's clock

```sh
jsn platform time
jsn platform time --get data.utc
```

Reads the instance's current time from the Date header of a Table API response
and prints it in UTC, as raw date-times are stored, and in your time zone, as
reads print them. Your zone is your user record's, else `glide.sys.default.tz`,
else the platform default America/Los_Angeles, and the output says which. No
script runs, so a read-only profile can use it. `jsn eval --sandbox` cannot
read it: the platform prints nothing from a sandbox run and refuses `gs.print`
there.

```sh
jsn platform time --user abel.tuter
jsn platform date 2031-02-03T04:05:06Z "03/02/2031 09:30:00" "gs.daysAgoStart(2)"
jsn platform date "2031-02-03 09:00:00" --user abel.tuter --from-user
jsn platform business-hours "8-5 weekdays excluding holidays" --hours 36
```

`--user` adds that user's zone, date and time formats and wall clock, and the
system's. `date` asks the platform what each string becomes as a GlideDateTime,
or what a `gs.*` relative date resolves to now, in UTC and as displayed, and
flags a value that loses its time (ISO 8601 with a `T` keeps only the date), one
it cannot read, and a day and month that could be either way round.
`business-hours` gives when that many hours on a schedule, starting now, end,
with its entries and holidays. The query parser (`GET /api/now/ui/query_parse`)
and two client-callable script includes (`TimeSpanScheduler`,
`SLADefinitionAJAX`) do the work, so no script runs.

## Why a user holds a role

```sh
jsn users roles <user> --profile <name>
jsn users roles <user> --why --role <role>
jsn users roles <user> --why --json
```

`users roles` lists the user's `sys_user_has_role` rows, joined on raw sys_ids
(`--limit` 1–1000, default 100, with `pagination.has_more`). Row ACLs can hide
rows, so an empty list does not prove the user lacks a role. `--why` asks the
platform's User Role Inheritance API, which needs `user_admin`, for every path
to each role: a direct grant, a chain of contained roles, or a group. Groups
appear by the name the platform prints; the API returns no sys_ids. A missing,
denied or malformed reply is an error, never an empty answer.

`jsn roles show <role>` also lists the roles that role directly contains, read
from `sys_user_role_contains` on the role's raw sys_id (first 100, with
`has_more`). Nested contains are not expanded; `--no-essential` skips the read.

```sh
jsn roles create --name x_app.editor --description "Edits app records" --grantable --assignable-by admin
jsn roles update x_app.editor --elevated-privilege --no-can-delegate
```

`roles create` and `roles update` take `--name`, `--description`,
`--elevated-privilege`, `--grantable`, `--can-delegate` and `--assignable-by`
beside `-f` and `--data`; a flag not given is not sent. `--assignable-by` takes a
role name or sys_id and writes its raw sys_id, refusing before the write when no
role matches.

```sh
jsn roles add-contained x_acme.manager x_acme.user          # preview
jsn roles add-contained x_acme.manager x_acme.user --yes
jsn roles remove-contained x_acme.manager x_acme.user --yes
```

`add-contained` writes the one `sys_user_role_contains` row that makes the first
role contain the second, and `remove-contained` deletes it. Without `--yes` each
previews how many users hold the first role and so gain or lose the second. Both
refuse a role containing itself, a link that is already there or not there, and
exit nonzero unless the read-back agrees.

```sh
jsn acls for incident.short_description
jsn acls for incident.short_description --json
```

`acls for <table>.<field>` lists every record ACL that applies to one field, for
read, write, create and delete: the table rules and the field rules, from the
exact name through parent tables to the `*` wildcards and data type rules
(`*.[string]`). Each shows where it comes from, its roles, security attribute,
condition, script, Applies To, decision type and whether it is active.

It marks which rules the platform uses. A user must pass the table rules and the
field rules. Within each, the platform takes the nearest name that has Deny Unless
rules, where every one must pass, and separately the nearest name that has Allow If
rules, where any one is enough. Deny Unless rules on the field's data type must
pass as well. When those fail it does not go on to a further name, so an Allow If
rule on `incident.*` changes nothing while `incident.priority` has an active Allow
If rule for every record. In JSON, `use` is `all_must_pass`, `any_is_enough`,
`not_used`, `inactive`, or `unclear` when the rows do not settle it. When an operation has no active rule on the field itself, the output says so
and names the rule used instead, so a create rule that differs from the write rule
is in plain sight.

Some ACLs and required roles are hidden from the Table API, even for an admin.
The command compares the rows with the instance's own counts and says where any
are missing.
The list is the rules, not a verdict for a user: for the operations it takes,
`access-analyzer check` gives one for a record, and `access-analyzer run --field`
for the field on a profile that is not read-only.

```sh
jsn acls create -f name=x_acme_case.cost -f operation=write --role x_acme.manager --role x_acme.finance
jsn acls add-role x_acme_case x_acme.reader --operation read          # preview
jsn acls add-role x_acme_case x_acme.reader --operation read --yes
jsn acls remove-role <acl sys_id> x_acme.writer --yes
```

`acls create --role` makes the ACL with its Requires role list in one call; a
user needs any one listed role. Every role is found before the first write. The
ACL is inserted inactive, given its roles, cleared of any role the platform adds
by itself (with Explicit Roles on, a new ACL without roles gets `snc_internal`),
and made active only when its roles read back as exactly the ones given, so a
failure part way leaves it inactive.

`add-role` writes the `sys_security_acl_role` row that puts a role on an ACL's
Requires role list, and `remove-role` deletes it; `jsn acls show` lists the
roles. ACL names repeat across operations, so a name needs `--operation` when it
matches more than one ACL, and a wildcard name (`incident.*`) needs the sys_id.
The preview shows the ACL's roles now. Removing the last role is refused unless
`--allow-no-roles`, since an ACL with no role listed passes its role check for
every user.

All three exit nonzero unless the read-back agrees and the selected update set
holds each row's capture (`INSERT_OR_UPDATE`, or `DELETE` for a removed row).

## Why a user cannot sign in

```sh
jsn users access <user>
jsn users access <user> --limit 50 --json
jsn users access <user> --get data.sign_in
jsn users unlock <user>          # preview
jsn users unlock <user> --yes
jsn users password <user>                      # preview
jsn users password <user> --password-stdin --yes < password-file
```

`users access` reads the user's `active`, `locked_out`, `password_needs_reset`,
`failed_attempts`, `last_login_time`, `web_service_access_only` and
`internal_integration_user`, says which of them block sign-in, and lists the
newest `login.failed` events for the user name (`--limit` 1–100, default 10).
Event rows rotate out after a few days, and a locked-out user's attempts write
none, so an empty list proves nothing. A password reset on its own lets the UI
ask for a new password and refuses API calls. The password, SSO, MFA and IP
rules are not checked. Read-only.
## Grant a role directly

```sh
jsn userroles list --query "user.user_name=abel.tuter^inherited=false"
jsn userroles add --role itil --user abel.tuter,beth.anglin    # preview
jsn userroles add --role itil --user abel.tuter --yes
jsn userroles remove --role itil --user abel.tuter --expect-count 1 --yes
```

`add` creates one `sys_user_has_role` row per user and skips users who already
hold the role directly; a user who holds it only through a group still gets a
direct row. `remove` deletes only rows with `inherited=false`, so a role held
through a group or a containing role stays, and `--yes` needs the
`--expect-count` its preview printed. Both preview without `--yes`, take up to
100 users, read the rows back, and exit nonzero unless every change is there.

`users unlock` refuses a user who is not locked out. With `--yes` it sets
`locked_out` to false and `failed_attempts` to 0, reads the user back, and exits
nonzero unless both changed. It leaves `password_needs_reset` alone, since an
admin may have forced it, and then says what still blocks.

`users password` previews without `--yes`. With `--yes --password-stdin` it reads
one password line from stdin (never from arguments), PATCHes `sys_user` with
`sysparm_input_display_value=true` to set `user_password` and
`password_needs_reset=false`, reads the user back, and makes one Basic Auth
request as the account. The password is never printed or included in errors; a
rejected write, an unconfirmed flag, or a rejected Basic Auth request exits
nonzero. The instance's active password policy applies. If Basic Auth
restrictions are enforced, a test account also needs an allowed role such as
`snc_basic_auth_api_access` (`jsn users basic-auth` shows the allowed roles;
`jsn userroles add --role snc_basic_auth_api_access --user <user> --yes` assigns
it).
## User preferences on the instance

```sh
jsn userprefs list abel.tuter --name list_        # the user's own rows, each with its default
jsn userprefs show rowcount                       # the default and every user who overrides it
jsn userprefs get rowcount --user abel.tuter      # the value that applies: their row, else the default
jsn userprefs set rowcount 50 --user abel.tuter   # preview; add --yes to write
jsn userprefs set-default rowcount 50 --expect-scope global --expect-update-set "My set" --yes
jsn userprefs unset rowcount --user abel.tuter --yes
jsn userprefs copy --from abel.tuter --to beth.anglin --yes
jsn userprefs reset abel.tuter --expect-count 4 --yes
```

These read and write `sys_user_preference`; `jsn preferences` is jsn's own
settings and never touches the instance. A user's row holds their value; the
row with an empty user is the default every other user gets, and changing it
changes the value for all of them, so its preview counts the users who keep
their own. A default is captured in the current update set and needs an
intended scope and update set; a user's row is not captured. Every write
previews without `--yes`, refuses an unknown user or a value that does not fit
the preference's type before writing, reads the rows back and exits nonzero
unless they match. `reset --yes` needs the `--expect-count` its preview
printed. The update set and application scope selections (`sys_update_set`,
`updateSetForScope*`, `apps.current_app`) and the keys the platform marks
do-not-modify are never written: `set` and `unset` refuse them, `copy` and
`reset` skip them. A user who is signed in keeps the values their session
loaded until they sign in again.
## Blocked cross-scope calls

```sh
jsn privileges requests                                  # requested, denied, invalidated
jsn privileges requests --target-scope x_acme_core --status all
jsn privileges requests --source-scope "Payroll Sync" --json
jsn privileges allow <request>                           # preview; add --yes to write
```

A call that Restricted Caller Access blocks files a `sys_restricted_caller_access`
row, which stays at Requested until the target application's admin allows it.
`privileges requests` lists those rows newest first, with the calling scope and
script, the target and the status (`--limit` 1–1000, default 20, with
`pagination.has_more`). They are separate from the `sys_scope_privilege` rows
that `privileges list` reads, so allowing a privilege leaves the request
blocked. Scopes match by scope, name or sys_id and filter on raw sys_ids.
ACLs can hide rows, so an empty list means no readable rows, not none.
## Which table holds a sys_id

```sh
jsn records find <sys_id>
jsn records find <sys_id> --get data.table
```

Tries `sys_metadata` and `task` through the Table API, then background scripts
of up to 20 seconds each query the base tables that have a sys_id field
(children included), skipping remote and virtual tables. `--max-tables` and `--time-limit` bound the
search; a limit reached is reported as not found within the bound, and a miss
exits 1. The scripts write no records of their own, but they run server-side code
as `jsn eval` does, so read-only profiles refuse `find` and it needs a user who
may run background scripts.
`privileges allow` sets one request to Allowed, refuses one that already is,
and reads it back, exiting nonzero unless the row says Allowed. With
application administration on, only the target application's admins can allow
it. The row is an application file, so the write needs a capture context.

## A field's choices

```sh
jsn choices list incident priority
jsn choices create incident priority --value 5 --label Planning --sequence 500   # preview
jsn choices create incident priority --value 5 --label Planning --yes
jsn choices update incident priority 5 --label Planning --no-inactive --yes
jsn choices delete incident priority 5 --yes
```

`choices list` resolves the column the way `jsn columns show` does, reads
`sys_choice` for every table in the hierarchy, and marks each set owned or
inherited. The most specific table with an active choice supplies the effective
list and parents are not merged, so an inherited row is not part of `incident`'s
list once `incident` defines its own. Row ACLs can hide rows, so an empty set
does not prove the field has none.

Writes preview unless `--yes`, need a write-enabled profile and the capture
context any customization write needs, and read the row back; a write whose
read-back disagrees exits 1. A value defined on more than one choice set is
refused rather than guessed, and an inherited choice is refused unless
`--set <parent>` names where to change it, because that changes every table
inheriting the parent. `--set` also decides a create on a field whose choices
live on a parent: the parent (shared) or this table (its own set replaces the
inherited list). Choice rows have no update name of their own: a change is
captured through the set, whose update name is `sys_choice_<table>_<element>`,
and the result names that set, its update name and the update set.

## Give one table its own field settings

```sh
jsn columns override incident.priority --default 5 \
  --expect-scope global --expect-update-set "Incident defaults"
```

`columns override` changes an inherited column on one table, and on the tables
that extend it, with a dictionary override (`sys_dictionary_override`). The
parent's dictionary entry stays as it is. It works out the base table, which
an override needs before it has any effect, and adds to the table's existing
override instead of making a second. A column the table defines itself is
refused: change that one with `jsn columns update`. Without `--yes` it shows what
would change; like the write, the preview needs a writable profile and a capture
context.

## Create a table with its columns

```sh
jsn tables create -f name=u_asset_check -f label="Asset check" --extends task --column u_serial:string:Serial --no-acls --dry-run
jsn tables create -f name=u_asset_check -f label="Asset check" --column u_serial:string:Serial --no-acls --expect-scope global --expect-update-set "My set"
jsn tables create --data-file table.json --role x_acme_app.user --expect-scope x_acme_app --expect-update-set "My set"
jsn tables create -f name=u_key_loan -f label="Key loan" --extends task --role u_key_loan_user --expect-scope global --expect-update-set "My set"
```

Each `--column name:type[:label]` becomes a `sys_dictionary` row. A reference,
choices or other dictionary fields go in a `columns` array in `--data` or
`--data-file`, for example
`{"name":"u_demo","columns":[{"name":"u_status","type":"choice","choices":["new","done"]},{"name":"u_owner","type":"reference","reference":"sys_user"}]}`;
each choice becomes a `sys_choice` row. Before the first write jsn checks the
names, that the table is new, that the parent is extendable, and that each type
and referenced table exists; with the capture context verified, the name must
carry the selected scope's prefix (`u_` in global). Inserts stop at the first
failure, every record made is read back and listed, and a failure or a
difference exits 1. `--dry-run` makes the checks and writes nothing.

Say who gets access: `--role <name>` or `--no-acls`. With neither, and no
`create_access_controls` in the payload, jsn stops with nothing written, in a
`--dry-run` too. `--no-acls` makes a table with no ACLs of its own, so only
admin can use it (beyond any ACLs on its parent). `--role <name>` does
what the New Table form's Create access controls does: it sets `user_role` and
`create_access_controls`, making the role first when none has that name, and the
platform writes create, read, write and delete ACLs that require the role. jsn
reads them back and exits 1 when any is missing. Grant the role afterwards with
`jsn grouproles add --group <group> --role <role> --yes`.

## Form and list layouts

```sh
jsn forms set incident --fields "number,caller_id,.split,state,priority"   # preview
jsn forms set incident --section Notes --fields "work_notes,comments,activity.xml" --yes
jsn lists set incident --view ess --fields "number,short_description,caller_id.email" --yes
```

`forms set` replaces one section of a table's form for a view (`--section`
names it by caption; empty is the main section), and `lists set` replaces the
shared list layout's columns. Other sections, personal lists and related-list
layouts are left alone. Before anything is written, every name is checked
against the dictionary of the table and the tables it extends, each dot-walk
hop must be a reference, and formatters must be active `sys_ui_formatter` rows;
splits are `.begin_split`, `.split` and `.end_split`. A field another section of
the form already holds, a `--section` that matches a caption only in case, and
a section holding annotations, charts or embedded lists (which `--fields` cannot
name) are refused. Writes preview the before and after unless `--yes`, and need
a write-enabled profile and the capture context any customization write needs.
A new section (with its `sys_ui_form` link, and the form itself in a view that
has none) or list is created when the view has none. The new element rows go in first and the old
ones are deleted only when every insert landed (a failed insert takes the new
rows out again), then the layout is read back; anything short of the order
asked for exits 1. Last, the layout is captured into the selected update set
through a `GlideUpdateManager2` background script (the same background-script
service `jsn eval` uses), because ServiceNow does not capture `sys_ui_list` or
`sys_ui_section` on a plain Table API write. The script refuses unless the
session's update set is the selected one, records the layout and its element
rows there, and never moves a row from another set. jsn then parses the update
XML and requires the exact parent and the ordered elements, types and positions
that were written. A capture that cannot run, lands in another set, or does not
match exits 1. Re-running the same layout is not a failure: verification is the
parsed XML, not a changed timestamp.

## Record version history

```sh
jsn records versions sys_script_include <sys_id>
jsn records versions sys_script_include MyUtil --identifier-field name --diff 2
jsn records versions sys_script <sys_id> --get data.latest_update.update_set_state.value
```

Lists a record's `sys_update_version` history newest first (1 is the newest),
and every `sys_update_xml` capture with its update set and that set's state,
newest first and bounded by `--limit`. `--diff N` compares
version N to the current version on raw values, line by line for scripts. Current
means the version in state current, as the platform's Compare to Current uses; the
live record is not read. Read-only. No versions does not mean unchanged: only
records tracked by update sets have them.

```sh
jsn records revert sys_script_include MyUtil --identifier-field name
jsn records revert sys_script_include <sys_id> --version 2
jsn records revert sys_script_include <sys_id> --version <sys_update_version sys_id>
```

`records revert` puts a record back to its base system version (the newest
upgrade or Store app version), or with `--version` to any earlier version, given
by its number in `records versions` (1 is the newest) or its sys_id. It
runs the platform's Revert to this version in a background script after a
confirmation that names the fields it changes, then reads back the new current
version and the live record. A record created on the instance has no base
version, so revert it to one of its own versions with `--version`.

```sh
jsn records history incident INC0010001
jsn records history incident <sys_id> --field assigned_to --since 2026-11-01
jsn records history incident <sys_id> --get data.changes.0.user
```

`records history` lists one record's field changes from `sys_audit`, newest
first: when (UTC), who, field, old and new value. Each read is keyed on the
record's raw sys_id and bounded (`--limit` 1-200). A deleted record's history
still reads by sys_id. An empty history names the audit setting that applies
(table or field not audited, inserts not audited) and is never reported as
unchanged. For a record update sets track, a note names `records versions` and
`records revert --version`, which put a whole earlier version back. Read-only.

## Group membership

```sh
jsn groups show "Service Desk"                     # the group, its members and its roles
jsn groupmembers list --query "group.name=Service Desk"
jsn groupmembers add --group "Service Desk" --user abel.tuter,beth.anglin    # preview
jsn groupmembers add --group "Service Desk" --user abel.tuter --yes
jsn groupmembers remove --group "Service Desk" --user abel.tuter --expect-count 1 --yes
jsn groups update "Service Desk" --manager beth.anglin --email desk@example.com
```

`add` creates one `sys_user_grmember` row per user and skips users already in
the group; `remove` deletes every row for the users, and `--yes` needs the
`--expect-count` its preview printed. Both match the group and users exactly,
preview without `--yes`, take up to 100 users, read the rows back, and exit
nonzero unless every change is there.

`groups update` takes `--name`, `--manager`, `--description` and `--email`
alongside `-f` and `--data`. `--manager` is matched exactly on `user_name` or
sys_id and written as the raw sys_id; `--manager ""` clears it.
The four flags are read back after the write, and the command exits 1 naming
any that did not take.

```sh
jsn grouproles add --group "Service Desk" --role itil    # preview
jsn grouproles add --group "Service Desk" --role itil --yes
```

Child groups inherit a group's roles, so `grouproles add` previews the groups
under the group and how many visible members of that tree would get the role;
`--yes` writes the one `sys_group_has_role` row and reads it back, exiting 1 when
the row is not there. A name two groups share is refused.

`groups show` reads the group's first 100 `sys_user_grmember` and
`sys_group_has_role` rows by its raw sys_id and prints them under the record;
row ACLs can hide rows, so an empty list does not prove the group has none.
`--no-essential` skips both reads.

```sh
jsn customizations revert --scope sn_hr_core
jsn customizations revert --scope sn_hr_core --confirm <token>
```

`customizations revert` does the same for every customised file of a Store or
repository application, 100 files a run, after a preview and its token. Files
added on the instance are listed, never deleted.

## Files on a record

```sh
jsn attachments list --table incident --record INC0010001
jsn attachments download-all --table incident --record INC0010001 --out ./files
jsn attachments upload ./report.pdf --table incident --record INC0010001
jsn attachments replace ./report.pdf --table incident --record INC0010001
jsn attachments delete <attachment-id>
```

`--sys-id` and `--record` are one option: a sys_id, or with `--table` a number
or name. With `--table`, only files stored under the record's own table count
(an incident named through `task` is on `incident`); files the same sys_id has
under another table are named. `upload` and `replace` send the type the filename
gives, or the one in `--content-type`. An instance that checks file types may
store its own, or refuse the file; the result shows the type stored. They then
compare the stored file with the local one, by the SHA-256 the instance reports
or else by downloading it, and fail if they differ. `replace` deletes the old file only
after that check, and refuses when several files share the name. `download-all`
keeps files that share a name as `name (2).ext`, and exits 1 if any file fails.

## Where a record is used

```sh
jsn records references sys_user_group <sys_id> --plan
jsn records references sys_user_group "Service Desk" --identifier-field name
jsn records references sys_user_group "Service Desk" --identifier-field name --mode system --scripts --json
```

Lists every record that holds the record's sys_id. The default, `--mode data`,
searches reference and list fields on ordinary tables, catalog answers and
workflow variable values. `--mode system` searches configuration: fields on
tables that extend `sys_metadata`, conditions and encoded queries, properties,
templates and defaults, with script fields under `--scripts`. Neither mode
searches the record's own child items (journal, attachments, audit, approvals)
or log tables. Counts run one at a time before any rows are read; a count with
no answer in 20 seconds is cancelled on the instance, and three slow or
rate-limited counts stop the run. Tables over 100,000 rows are scanned only with `--include-large`. The
output ends with what was not searched; a run with a gap is partial and exits
1. Flows are not searched. Read-only.

## What a CI's outage affects

```sh
jsn cmdb relationships --ci web01 --impact
jsn cmdb relationships --ci web01 --impact --via associations
```

`--impact` walks `cmdb_rel_ci` upstream from the CI, up to `--depth` levels, and
adds the services linked to each CI it walks in the service association table,
`svc_ci_assoc`, which a service map fills: a service can be there with no
relationship to the CI. `source` names the table each link came from, and
`operational_status` shows which of those CIs and services are in use and which
are retired. An associated service is listed once, under the first CI it is
found on. When `svc_ci_assoc` cannot be read, or `--type` limits the walk to one
relationship type, a warning says the associations are not included and the
relationships are still listed. A CI whose relationships cannot be read is
reported too.

Both tables are read unless `--via` picks one: `--via relationships` walks
`cmdb_rel_ci` alone, and `--via associations` reads `svc_ci_assoc` alone. When
nothing can be read from the tables asked for, the command fails.

## Saved Access Analyzer evidence

```sh
jsn access-analyzer list --limit 20 --profile <name>
jsn access-analyzer show <request-id> --json
jsn access-analyzer show <result-id> --format styled
jsn access-analyzer show <request-id> --get data.request.user.value
jsn access-analyzer check --user abel.tuter --table incident --record <sys_id>
jsn access-analyzer check --user abel.tuter --table incident --operations create --with-role itil
jsn access-analyzer run --user abel.tuter --table incident --record <sys_id> --operations read,write
jsn access-analyzer run --user abel.tuter --table incident --record <sys_id> --field state --save
```

`list` and `show` read saved `sn_access_analyzer_request`,
`sn_access_analyzer_access_result`, and `sn_access_analyzer_debug_log` records.
They never evaluate access or save an analysis. The Access Analyzer application
and read permissions on its tables are required; denied or unavailable table
reads fail rather than appearing as empty evidence. ACL-filtered empty reads
cannot prove access or absence of saved data.

IDs must be exact 32-character hexadecimal sys_ids. Each command supports
`--limit` (1–200) and `--offset` (default 0). JSON includes `pagination.has_more`
and `next_offset` from one-row lookahead, not a total count. `show` preserves
per-operation execution IDs; these are not shared run IDs and do not imply
that outcomes belong to the request's last run. `show` takes either id: a request prints one line per operation, an operation result prints its checks ordered by log sequence then sys_id, and the JSON `kind` says which was found. A sys_id is unique per table, not across tables, so a request wins if an id exists in both.

`check` evaluates access live and saves no analysis. It runs the Access Analyzer's
own evaluation as a background script without a rollback context (`--operations`
takes `create`, `read`, `write` and `delete`),
lists the active before-query business rules on the table, its parents and
`global` (the `b4rules` filter), and reads the record as `--user` through
`--impersonate`'s session. "Blocked by ACL" comes from the analyzer's ACL result
alone, since its overall decision also counts query rules; an ACL step it
skipped or left undefined is shown as undecided, never as allowed. When ACLs allow the
read but the read as the user returns nothing, it says a listed rule is the
likely cause. It needs a basic or OAuth profile that can run background scripts
and impersonate, and each run leaves an impersonation entry in the instance's logs.
Without `--record` the answer is for the table, as for a create, and `--operations`
defaults to `create,read,write,delete`; with `--record` it defaults to
`read,write,delete`. For a table the analyzer checks roles and security attributes
but not ACL conditions or scripts, the output says so, and no record is read as the
user. An admin's table-level answer with an empty ACL log is reported as not known,
and the command exits 1; give `--record` for an answer that evaluates the ACLs.
`--with-role <role>` also evaluates that role on its own and prints it beside the
user's answer. The analyzer does not evaluate a user with a role added, so the two
are reported apart; when it cannot evaluate the role the output says what the role
allows is not known, and the command exits 1.
Raw reference values and display labels are retained in JSON; joins use raw IDs.
Passed, Blocked, Skipped and Undefined remain distinct. A record-availability
failure with Business Rule evidence is not automatically an ACL failure.

`run` performs the same live evaluation but prints what the provider checked:
one line per ACL and business rule with its path, sys_id, status and the
provider's return code and display value, then an overall allowed/blocked
verdict per operation. `--field` evaluates that field's ACLs and paths instead
of the record-level ones. It sends `shouldPersistResult: false` and writes
nothing. The script uses `CrossScopeGetDebugLogsAPI().getDebugLogs` where the
installed release publishes it and `CrossScopeEvaluateAccessAPI().evaluateAccess`
otherwise; if the instance has no public evaluation API, or the caller scope is
not a registered extension point, the provider's refusal is reported as a
failure — `run` never falls back to a weaker local check.

`--save` also persists the analysis through the provider. It is a mutation: a
read-only profile is refused, and the command asks for confirmation. After the
evaluation it reads `sn_access_analyzer_request` for this identity and target
and reports only a request that appeared during the run; if none appeared, the
command fails rather than pointing at an older saved analysis. Because `run` can
persist, the whole subcommand is declared write-class for read-only profiles.

## User criteria

```sh
jsn usercriteria list --query "active=true"
jsn usercriteria show "Any user for KB"
jsn usercriteria create -f name="Service desk only" -f group=<group_sys_id> \
  --expect-scope global --expect-update-set "Catalog access"
jsn usercriteria check abel.tuter "Request a laptop"
jsn usercriteria check abel.tuter --article KB0010001
jsn usercriteria check abel.tuter --kb IT
```

Replace `<group_sys_id>` with the group's sys_id.

`usercriteria` (alias `uc`) reads and writes `user_criteria`. `show` also lists
the catalog items that name the criteria in their Available for
(`sc_cat_item_user_criteria_mtom`) and Not available for
(`sc_cat_item_user_criteria_no_mtom`) lists, up to 100 of each, joined on the
criteria's raw sys_id; `--no-essential` skips both reads. A criteria record is a
customization, so `create`, `update` and `delete` need `--expect-scope` and
`--expect-update-set`, as other customization writes do, and `update` and
`delete` refuse a record outside the current application scope.

`check <user> <item>` says whether the user can see the catalog item and which of
its active Available for and Not available for criteria match them; Not available
for overrides Available for. Criteria scripts run only on the server, so it runs
one background script that asks the evaluators the platform's User Criteria
Diagnostics uses. The script writes nothing and records no rollback context; the
instance logs the run, as it does every background script. When the verdict
differs from what the criteria alone predict, it says something else decided,
such as the admin role. Criteria scripts that read the session
instead of `user_id` evaluate as you. Category and catalog criteria are not
checked.

`check <user> --article <number or sys_id>` and `check <user> --kb <title or
sys_id>` answer the same question for knowledge: whether the user can read the
article or knowledge base, or contribute to it. The script lists the knowledge
base's active Can Read, Cannot Read, Can Contribute and Cannot Contribute
criteria and the article's own Can Read and Cannot Read, marks which match, and
takes the verdict from Knowledge's User Criteria Diagnostics (`KBDiagnostics`).
Cannot overrides Can. It says when the owner, a manager, `knowledge_admin` (not
on a scoped knowledge base) or the article's ownership group bypasses the
criteria, and prints `glide.knowman.block_access_with_no_user_criteria`,
`glide.knowman.apply_article_read_criteria` and
`glide.knowman.search.apply_role_based_security`. The diagnostics do not check
the article's roles or the read ACL, so the output names the roles the user
lacks and the `jsn access-analyzer check` command that gives the ACL's answer.
An article number means its published version, or its latest when none is published.

## Who can see a catalog item

```sh
jsn catalogitems access "Request a laptop"
jsn catalogitems access add "Request a laptop" "Service desk only" \
  --expect-scope global --expect-update-set "Catalog access"
jsn catalogitems access remove "Request a laptop" "Contractors" --not-available \
  --expect-scope global --expect-update-set "Catalog access" --yes
```

`access <item>` shows the user criteria in the item's Available for and Not
available for lists. `access add` and `access remove` change one entry, in
Available for unless `--not-available` is given. Both preview without `--yes`,
say what the change does to who can see the item, and read the lists back.

Not available for wins over Available for, and an item with no active Available
for criteria is open to everyone else. So `access remove` refuses to take off
the last active one unless `--allow-everyone` is given. For one user's answer, with
the criteria that matched, use `jsn usercriteria check`.

## Knowledge bases and stale articles

```sh
jsn knowledge bases
jsn knowledge bases IT
jsn knowledge audit --kb IT --older-than 180
jsn knowledge audit --limit 1000 --out audit.json
```

`bases` shows each knowledge base's owner, managers, version, article validity
days, the publish and retire flow or workflow it runs, and its Can Read, Cannot
Read, Can Contribute and Cannot Contribute user criteria. The workflow runs when
its field is filled and its dictionary entry is active, as the platform decides;
otherwise the flow does. A base with no Can Read or no Can Contribute criteria is
flagged with what that means: with
`glide.knowman.block_access_with_no_user_criteria` true, only knowledge admins,
the owner and managers (and, for reading, contributors) get in; with it false,
or not set (ServiceNow's fallback is false), everyone can read and any user with
a role can contribute. When the profile cannot read the property or the
dictionary, it says so instead of guessing.

`audit` counts published articles past their Valid to date or with it blank,
which ServiceNow leaves out of search and no job retires; drafts and reviews not
updated in `--older-than` days (default 90); and published translations whose
parent article is retired, when the translation plugin's `parent` field exists.
It then lists up to `--limit` rows of each (default 10). Both commands read
tables directly, so they show what the profile can read; `search` and `show` go
through the Knowledge API's access checks.

## Writing knowledge articles

```sh
jsn knowledge create --kb IT --category "IT / Email" --title "Reset your mail password" --text-file reset.html --yes
jsn knowledge templates --kb IT
jsn knowledge create --kb IT --template "How To" --title "Reset your mail password" -f kb_introduction=@intro.html -f kb_instructions=@steps.html --yes
jsn knowledge update KB0010001 -f kb_instructions=@steps.html --yes
jsn knowledge publish KB0010001 --yes
jsn knowledge checkout KB0010001 --yes
jsn knowledge retire KB0010001 --replacement KB0010002 --yes
```

`create` inserts a draft through the Table API; the instance sets its number,
first version and Valid to (from the base's Article validity, or 2100-01-01 when
that is blank), and jsn reads it back. `checkout`, `publish`, `retire`,
`republish` and `recall` have no REST API, and setting `workflow_state` directly
would skip the base's flows, approvals and versioning. Each runs one background
script that asks the check the article form's button asks (`KBKnowledge.canPublish`,
`KBVersioning.canCheckout` and so on) and, with `--yes`, calls the Knowledge
method the button calls, then reads the article back. An approval flow leaves a
published article in review, or a retired one pending retirement, and the output
says so. Without `--yes` only the check runs, and the preview names the flow the
base will run. The script runs as the profile's user. A number acts on the
article's latest version.

## Knowledge blocks

```sh
jsn knowledge blocks --kb IT
jsn knowledge blocks KBB0010001
jsn knowledge block-enable IT --yes
jsn knowledge block-create --kb IT --title "Sydney office hours" --text-file hours.html --can-read "Sydney staff" --yes
jsn knowledge publish KBB0010001 --yes
jsn knowledge block-add KBB0010001 --article KB0010001 --yes
jsn knowledge block-audit --kb IT
```

Blocks need the Knowledge Blocks plugin (`com.snc.knowledge_blocks`). A block is
a `kb_knowledge_block` row, a class of `kb_knowledge`, so `publish`, `checkout`,
`recall` and `retire` act on blocks too; `retire` asks what the block form's
Retire asks, so a block an article holds retires only when
`glide.knowman.allow_retire_block` is true. `blocks` lists each block with the
current article versions that hold it, from `m2m_kb_to_block_history`.
`block-create`, `block-update` (drafts) and `block-enable` are Table API writes
read back afterwards. `block-add` and `block-remove` have no REST API: one
background script asks what the article form's Add Blocks button asks, adds the
snippet `KBBlock.insertBlockSnippet` makes to the end of a draft Standard
article's Text (or takes it out), and saves, so the platform's own rules
validate it and record it. `block-audit` counts published blocks in no article,
retired or expired blocks still in current articles, and bases with blocks on
and none made. Every write previews unless `--yes`.

## Article templates

Article templates come with Knowledge Management Advanced. `templates` lists
each one's table (a child of `kb_knowledge`), the fields it adds and the bases
that offer it: a base that lists templates offers only those, and one that lists
none offers every active template, as the form's picker does. `create --template`
inserts into the template's table and `-f <column>=value` sets its fields;
`update` changes a draft's title, category, Text or template fields with one
PATCH on its own table. Both refuse an inactive template, one the base does not
offer, a column the template lacks, a value of the wrong type and an empty
mandatory field, and both read the article back.

```sh
jsn knowledge template-create troubleshooting --description "Symptom, cause, fix" --inactive --expect-scope global --expect-update-set "KB templates" --yes
jsn knowledge template-field troubleshooting Symptom --type html --mandatory --order 100 --expect-scope global --expect-update-set "KB templates" --yes
jsn knowledge template-update troubleshooting --active --expect-scope global --expect-update-set "KB templates" --yes
```

`template-create`, `template-field` and `template-update` write the rows the
Article Template form saves (`kb_article_template` and
`kb_article_template_definition`), and the platform's business rules make the
template's table (`u_kb_template_<name>`, extending `kb_knowledge`) and each
field's column (`u_kb_<label>`). These are application files, so the writes need
an intended scope and update set. A template or field cannot be deleted
afterwards; `--no-active` retires it, and a field's type is fixed once it exists.

## Data policies

```sh
jsn datapolicies list --table incident --query active=true
jsn datapolicies show "Incident caller required"
jsn datapolicies create -f short_description="Incident caller required" \
  -f model_table=incident -f conditions="priority=1" \
  --expect-scope global --expect-update-set "Incident policies"
```

`datapolicies` (aliases `datapolicy`, `dp`) reads and writes `sys_data_policy2`,
the server-side policies that make fields mandatory or read-only. `list --table`
includes the policies a table inherits from the tables it extends, as
`uipolicies list --table` does. `show` finds a policy by its short description
and lists its rules from `sys_data_policy_rule`, up to 100, joined on the
policy's raw sys_id; `--no-essential` skips that read. A data policy is a
customization, so `create`, `update` and `delete` need `--expect-scope` and
`--expect-update-set`, and `update` and `delete` refuse a policy outside the
current application scope. Rules are written with `jsn records create --table
sys_data_policy_rule`.

## Catalog UI policies

```sh
jsn cataloguipolicies list --item "Standard Laptop"
jsn cataloguipolicies show "Asset tag for hardware"
```

`cataloguipolicies` (aliases `cataloguipolicy`, `cup`) reads and writes
`catalog_ui_policy`. `list --item` takes an item's exact name or sys_id and
lists its policies with those on the variable sets it includes
(`io_set_item`, up to 50 sets): a set's policy has `variable_set` and no
`catalog_item`, yet applies on every item that includes the set. A `--query`
pinned on `catalog_item=<sys_id>` warns when it leaves such policies out.
`applies_catalog`, `applies_req_item` and `applies_sc_task` say where a policy
runs: the item's order form, the requested item form and the catalog task form.
A policy that hides a variable on the order form alone leaves it showing on the
other two. `show` has every field, with the setting for records made by a record
producer.
`show` finds a policy by its short description and lists its actions from
`catalog_ui_policy_action` in order, up to 100, joined on the policy's raw
sys_id: each action's variable, by name and as the `IO:<sys_id>` stored in
`catalog_variable`, and whether it makes it visible, mandatory or read-only
(`true`, `false`, or `ignore` for leave alone); `--no-essential` skips that
read.

```sh
jsn cataloguipolicies create --item "Standard Laptop" --name "Asset tag for hardware" \
  --when request_type=hardware --action asset_tag:visible,mandatory --yes
```

With `--item` or `--variable-set`, `create` writes a policy, its condition and
its actions, naming variables by name; they are stored as `IO:<sys_id>`.
`--when` takes `variable=value` or `variable!=value`, several joined by `^`, all
of which must hold. Each `--action` is `variable:settings`, the settings drawn
from `visible`/`hidden`, `mandatory`/`optional`, `readonly`/`editable` and
`clear`; anything not named is left alone. The policy runs on load and reverses
when false unless `--no-on-load` or `--no-reverse`. Anything outside those
forms, an unknown or repeated variable, or a name the item already uses is
refused before anything is written. Without `--yes` it previews. The Table API
drops an action's policy and variable, so the policy and its actions go in
through one background script, then are read back; a failure or a difference
exits 1. Without `--item` or `--variable-set`, `create` inserts `-f` and
`--data` fields as before.

```sh
jsn cataloguipolicies add-action "Asset tag for hardware" serial_number --set visible,readonly --yes
jsn cataloguipolicies remove-action "Asset tag for hardware" notes --yes
```

`add-action` adds one action to a policy, on a variable of its item or variable
sets, with the same settings as `--action`; a variable that already has an
action on the policy is refused. It writes through a background script, as
`create` does. `remove-action` deletes the policy's action on that variable
over the Table API, and server side if the row is still there. Each previews
without `--yes`, reads back after writing, and exits 1 unless the read-back
agrees.

## Inbound email

```sh
jsn email queue
jsn email why <sys_id>
jsn email test --from ana@example.com --to support@example.com --subject "Re: INC0010001 Printer jams" --body "Still jams"
jsn email reprocess <sys_id>
```

`email test` says which inbound email flow or inbound action would take a
message, in order, and why each of the others would not. It reads only, and
creates no message. It classes the message as forward, reply or new, names the
record a reply would match and whether that came from the watermark, the number
in the subject or `--in-reply-to`, then walks the active flows with an inbound
email trigger and the inbound actions. A condition script is not run. Where the
answer rests on one, on a field the sample does not set or on a table you cannot
read, the result is `may_run` with the reason.

`email reprocess` puts one received email through inbound processing again.
Without `--yes` it writes nothing: it shows the record the email made or
updated, its earlier runs still in the event log, what the email log says handled
it, and what would take it this time. With `--yes` it runs the script of the
instance's own **Reprocess Email** action, in a session with the admin role, and
confirms the `email.read` event that queues. ServiceNow works through the queue
in its own time, so check the result by previewing again. The inbound flows and
actions run again, which can create a second record, add the same reply again and
send mail. Mail that was not received, and an email already waiting in the queue,
are refused. A read-only profile can preview with `--dry-run`.

## Outbound email notifications

```sh
jsn notifications list --query "collection=incident^active=true"
jsn notifications show "Incident opened and unassigned" --format styled
jsn notifications show <sys_id> --get data._delivery
jsn notifications why incident INC0010007 abel.tuter
jsn notifications preview "Incident Opened and Unassigned" incident INC0010007
jsn notifications create "P1 assigned" --table incident --on insert,update --condition "priority=1" --fields assigned_to --subject 'P1 ${number}' --body '<p>${short_description}</p>' --dry-run
jsn notifications create "Incident assigned" --table incident --event incident.assigned --groups "Service Desk" --template "Branded"
```

`list`, `show` and `why` read `sysevent_email_action` and never render or send
email. `list` shows what sends each notification, who it targets, its weight
and the winning body; template bodies are read in one bounded batch. `show`
adds `_delivery`: what sends the notification (a record insert or update with
its condition, an event, or a flow) and which body is used. A template with a
body replaces the notification's own `message_html`; an empty template body
leaves it in play. Mail script names come from the body in use. A template
that cannot be read is reported `unavailable`, never as the notification's own
body, and plain-text notifications are `unsupported`.

`why <table> <number|sys_id> <user>` attributes the engine's own evidence for
one record: `notification_engine.process` events (parm1 is the notification),
event-named rows, linked `sys_email` rows, and `syslog_email` inclusion or
exclusion lines when that table is readable. It shows the user's active flag,
email, notification setting, devices and subscriptions, plus the instance
switches that decide whether an absent email means anything. When nothing was
logged it says so and shows the recipient configuration and the record's own
values in those fields; it never recomputes the platform's recipient rules.
Flow-triggered notifications are counted as not covered. A 403 on
`syslog_email` is rendered as unavailable, never as zero.

`show` and `why` say when a recipient group has its own email address and
Include members off (`recipients.include_members`): the platform then emails
only that address, not the group's members. `why` also checks the groups the
record's recipient fields name, such as its assignment group. Approval
notifications reach every member, so they are not checked. A recipient group
that cannot be read is listed as unknown (`unread`), and a failed read is
reported unavailable; neither is taken as Include members on.

`preview <notification> <table> <number|sys_id>` calls the platform's
NotificationSimulator over `xmlhttp.do` the same way `jsn scan` calls
ScanAjaxProcessor. It is declared as a mutation because it runs mail scripts:
read-only profiles refuse it and it asks for confirmation (`--yes` for
automation). It sends no email, and it reports `sys_email`, `sysevent` and
`syslog_email` counts before and after the call so a write would be visible.
Its answer contains no recipient rows and does not explain inclusion or
exclusion; use `why` for that.

`create <name>` writes one `sysevent_email_action` record. It needs a trigger
(`--event` for a registered event, or `--on insert`, `update` or both, with an
optional `--condition`), at least one recipient (`--users`, `--groups`, or
`--fields` naming the table's reference, list or email fields), and either
`--subject` with `--body` or an existing `--template`. The table, event
registration, recipient fields, users, groups, template and condition are all
checked before the write, and any failure writes nothing. A new notification
can send email, so it is created inactive unless `--active` is given. The
record is read back. Like other customization writes it needs an intended
scope and update set (`--expect-scope` and `--expect-update-set` in scripts);
`--dry-run` needs neither, prints the record and writes nothing.

## Certificates, OIDC providers and JWT providers

```sh
jsn certs list --active
jsn certs show "Okta signing"
jsn oidc list
jsn oidc show Okta
jsn jwt list
jsn jwt keys
jsn oidc check Okta
jsn oidc check --url https://accounts.google.com/.well-known/openid-configuration
jsn certs audit --days 60
pbpaste | jsn jwt decode --oidc Okta
jsn jwt decode --file token.txt --cert "Okta signing"
```

`certs list` gives each X.509 certificate and keystore with its subject,
issuer, expiry and days left, soonest first, and every record that uses it:
JWT signing keys and verifier maps, SAML assertion keystores, protocol profiles
(mutual TLS) and the HTTP connections, REST messages and methods, SOAP messages
and functions and OAuth registries on them, email accounts, SOAP functions,
WS-Security profiles, Azure service principals and push applications. `certs show` adds the thumbprints (SHA-1, its `x5t`, SHA-256) and
key type parsed from the stored PEM. `oidc list` and `oidc show` give each OIDC
provider configuration's metadata URL, issuer, the claim matched to a user
field, how long the metadata and JWKS are cached, JTI checks, claim validations,
and the OAuth OIDC registries and protected resources that use it. `jwt list`,
`jwt show` and `jwt keys` give each JWT provider's signing key, algorithm,
keystore certificate and its expiry, claims, and the OAuth registries and
profiles that name it. All are read-only; passwords and client secrets are
never read.

`oidc check` fetches a provider's public discovery document and JWKS from this
machine, with no credentials, and says whether they answer, whether the issuer
matches the provider's Issuer URI (or the one its metadata URL implies), and
which signing algorithms and keys are offered; it exits 1 on a finding.
`certs audit` names certificates expiring within `--days`, expired ones still
used, JWT keys whose keystore is missing or of a type the instance cannot sign from, active OIDC
providers whose metadata or JWKS does not answer, and OIDC claim validations
with no value and no lookup path. `jwt decode` reads a token from `--file` or
standard input, never from an argument, and shows its header, claims and times
as UTC and whether it has expired; `--jwks`, `--oidc`, `--cert` or `--pem-file`
checks its signature (RS, PS, ES and EdDSA), and `--oidc` also checks the
issuer. The token is never sent anywhere or printed.

```sh
jsn oidc create --name Entra --metadata-url https://login.microsoftonline.com/<tenant>/v2.0/.well-known/openid-configuration \
  --user-claim preferred_username --user-field user_name --expect-scope global --expect-update-set "OIDC" --yes
jsn jwt key-update "Box key" --kid box-2 --x5t --dry-run
jsn jwt create --name Box --key "Box key" --expiry 300 --dry-run
jsn jwt claim-add --provider Box --name aud --value https://api.box.com/oauth2/token --dry-run
jsn jwt claim-update <claim sys_id> --value <new value> --dry-run
```

`oidc create` and `update`, `jwt create` and `update`, `jwt key-update`, and
`jwt claim-add` and `claim-update` write the fields each form sets with the
Table API. Each previews until `--yes` (`--dry-run` previews on a
read-only profile), checks every input before a request, sends only the fields
that differ, reads the record back and exits 1 when a field did not hold. They
are application files captured in the selected update set, so a write needs
`--expect-scope` and `--expect-update-set`. A JWT key is created on the JWT Keys
form, because the instance opens its keystore with the Signing Key Password,
which jsn never sets. `key-update` changes RSA keys on a Java or BC FIPS
keystore; HMAC and KMF keys, password fields and OAuth registries are left to
their forms.

## Register an event

```sh
jsn events register x_acme.order.sent --table x_acme_order --fired-by "Order sent" \
  --expect-scope x_acme --expect-update-set "Order events"
jsn events fire x_acme.order.sent --table x_acme_order --record <sys_id> --dry-run
```

Notifications and script actions can use an event only once it is in the event
registry (`sysevent_register`). `events register` previews without `--yes`,
refuses a name already registered and one longer than the 40 characters the
platform keeps, and reads the registration back. In a scoped app the name has to
start with the scope, as here; the table can be in any scope. It raises nothing: a server script does that
with `gs.eventQueue`, or `events fire` does it once. `jsn triggers` lists,
changes and deletes registrations.

## OAuth clients and application registries

```sh
jsn oauthclients list --type client --active
jsn oauthclients show "Acme sync"
jsn oauthclients audit --max-refresh-days 30
jsn oauthclients create --name "Acme sync" --user acme.integration --auth-scopes acme_api --secret-file ./acme.secret --expect-scope global --expect-update-set "My set" --yes
jsn oauthclients update "Acme sync" --refresh-lifespan 2592000 --no-active --expect-scope global --expect-update-set "My set" --yes
```

For moving an integration off Basic Auth to an inbound OAuth client. `list` and
`show` read `oauth_entity` with its client ID, grant, token lifespans, scope
restriction, auth scopes and user; `show` adds its OAuth profiles, what uses it
(inbound auth profiles, OAuth credentials, REST messages) and a count of its
unexpired tokens. `audit` flags active clients whose refresh tokens never expire
or outlast `--max-refresh-days`, clients with no scope restriction, and inactive
registries still in use. `create` makes a client credentials or authorization
code client the way the Application Registry form does; jsn makes the secret,
writes it only to the new `--secret-file` (mode 0600) and never prints it. Client
secrets and tokens are never read. `update` refuses the registry jsn itself signs
in with.

## HTTP connections and their credentials

```sh
jsn connections list --limit 50
jsn connections show "<connection name>" --format styled
jsn connections show <sys_id> --get data.credential.table
jsn connections plan
jsn connections oauth-credential --name "Acme API" --client-id abc123 \
  --client-secret-file ./acme.secret --token-url https://auth.acme.example/oauth/token \
  --expect-scope global --expect-update-set "Auth hardening" --yes
jsn connections repoint --rest-message "Acme orders" --oauth "Acme API default_profile" \
  --expect-scope global --expect-update-set "Auth hardening"
```

`plan` lists the HTTP connections on a Basic Auth credential and the REST
messages and functions set to Basic Auth, with the command that moves each.
`oauth-credential` makes what an outbound OAuth 2.0 client credentials call
needs: an OAuth provider registry with the remote system's client ID, secret and
token URL, its default profile, and an OAuth 2.0 credential. jsn reads the
secret from the file and never prints it, and the insert's reply does not carry
it back. `repoint` points a connection at an OAuth 2.0 credential, or a REST
message or function at an OAuth profile, and previews first. The old Basic
credential or profile stays, and the preview prints the command that switches
back (`--basic`).

`list` reads `http_connection` with its connection alias, URL or host, active
flag, and its credential's name, type and table. `show` gives one connection
and, for an OAuth 2.0 credential, adds its OAuth profile, grant type and
Application Registry entry. Every read names its fields, so passwords, keys, client secrets
and tokens are never requested; `oauth_credential` is never read. A credential row hidden by ACLs keeps its name with type `null`; a 403 on
any read fails the command rather than giving partial results.

## Moving off Basic Auth

```sh
jsn basicauth status
jsn basicauth users --blocked
jsn basicauth audit --days 14
```

ServiceNow's Basic Auth restriction (Brazil) refuses a Basic Auth API call
once enforcement starts, unless the account is web service access only, has
MFA set up and sends a one-time password, is an allowed user, or holds an
allowed role such as `snc_basic_auth_api_access`. `status` says which mode the
instance is in (off, tracking or enforcing), when enforcement starts and
whether its job is scheduled, and compares each setting with ServiceNow's
recommended value. `users` lists the accounts the platform recorded using Basic
Auth, with usage, last seen, decision, roles, MFA and UI sign-in, and whether
enforcement blocks each one (`jsn users basic-auth` gives the same list).
`audit` names what still uses Basic Auth and what replaces each: accounts that
can sign in to the UI, integration accounts with admin, MID Server users,
refused calls in the system log, API access policies that accept a Basic Auth
profile, and the REST and SOAP messages, HTTP connections, credentials and
profiles that send it. Every read names its fields, so no password is read.

```sh
jsn basicauth decide svc.legacy wsao --elevate security_admin
jsn basicauth set allow-snc-external false --expect-scope global \
  --expect-update-set "Basic Auth hardening" --elevate security_admin
```

`decide <user> maintain|revoke|wsao|default` does what Execute decision does on
the account's Basic Auth User Exceptions row: it records the decision, grants
`snc_basic_auth_api_access` (maintain) or makes the account web service access
only (wsao), marks the row carried out, and reads it all back. Revoke removes no
role, as on the page, and the preview says when the account would still pass.
The platform locks a row once its decision is carried out, so `decide` refuses
it and names the command that changes the account instead. `set` changes one
restriction setting (`active`, `default-decision`, `allowed-roles`,
`allowed-users`, `allow-wsao`, `allow-snc-external` or `enforcement-date`),
checking roles, users and dates first; allowed users are stored as sys_ids,
which is what the gate compares. A new enforcement date turns enforcement off
until then and reschedules the enforcement job, which `set` checks. Both preview
without `--yes`, and both need `security_admin`, held for the one command by
`--elevate security_admin` once your user approves it. A property change is
captured in the current update set, so `set` needs the intended scope and
update set.

## Schedules and their entries

```sh
jsn schedules list --query "time_zoneISNOTEMPTY"
jsn schedules show "8-5 weekdays excluding holidays" --format styled
jsn schedules create -f name="Berlin support" -f time_zone=Europe/Berlin
jsn schedules entries list "Berlin support"
jsn schedules entries add "Berlin support" --name "Weekdays 9-5" --start "2026-12-07 09:00" --end "2026-12-07 17:00" --repeat weekdays
jsn schedules entries add "DE holidays" --name "Christmas Day" --start 2026-12-25 --all-day --type exclude --repeat yearly
jsn schedules entries update <entry sys_id> --start "2026-12-07 08:30" --end "2026-12-07 17:30"
```

`list`, `show`, `create`, `update` and `delete` work on `cmn_schedule` like any
record command; `show` adds the schedule's entries and child schedules. A
`time_zone` on create or update must be an active choice in the instance's own
zone list (`sys_user` time zone choices), spelled exactly. The platform saves
anything else as empty, with no error, which makes the schedule floating; out
of the box only 25 zones are active, and no Australian one is. An empty
`time_zone` makes the schedule floating on purpose.

`entries` reads and writes `cmn_schedule_span`. Times are wall clock in the
schedule's time zone, `YYYY-MM-DD HH:MM`, with no `Z` or offset, and are stored
the way the platform stores them (`20261207T090000`). Entries the platform's
form saved in UTC (`20261206T220000Z`) are listed converted to the schedule's
zone, with the stored value beside them. The Table API's display value is
converted to the caller's session zone instead, so these commands never use it.
`add` and `update` check every option before sending anything, then read the
saved entry back and compare it; `update` takes the entry's sys_id and rewrites `--start` and
`--end` together. Entries are data, so they need no update set; the schedule
record itself is an application file and does.

## REST API keys, HMAC and access policies

```sh
jsn apikeys list --user svc.acme
jsn apikeys create --name "Acme sync" --user svc.acme --expires +90d --yes
jsn apikeys revoke "Acme sync" --yes
jsn apikeys hmac list
jsn apikeys hmac secret --name acme --user svc.acme --secret-file ./acme.hmac --yes
jsn apipolicies profiles
jsn apipolicies audit --namespace now
jsn apipolicies create --name "Locations by OAuth" --api "Table API" --method GET \
  --tables cmn_location --profiles "OAuth token" --expect-scope global --expect-update-set "Auth hardening" --yes
jsn apipolicies update "Locations by OAuth" --no-active --expect-scope global --expect-update-set "Auth hardening" --yes
```

API keys and HMAC are the shared-secret replacements for Basic Auth. jsn never
reads a key's token or a shared secret. The platform makes an API key's token
on insert, and `create` prints the link to the key's form, where it can be
copied. For an HMAC shared secret, jsn makes the secret and writes it only to
the new 0600 file named by `--secret-file`.

A REST API access policy names the inbound auth profiles a REST API accepts.
An API no active policy covers accepts any authentication the instance allows,
Basic Auth included. `apipolicies audit` lists those APIs from the REST API
catalogue, and the policies that still map a Basic Auth profile. `create`
checks the API, version, method and resource against the catalogue before it
writes, and refuses a second active policy for the same configuration. The
Table API drops a policy's API, version and resource, so `create` writes the
policy through the XML import, as `records create --write-mode metadata` does,
and recaptures it into the update set. That needs a UI session from a Basic
profile with a password or an OAuth profile. Policies
and HMAC configurations are application files, so their writes need
`--expect-scope` and `--expect-update-set`; keys and shared secrets are data.

## Table cleanup rules

```sh
jsn cleanup list --table sys_email
jsn cleanup show "Old emails" --format styled
jsn cleanup preview "Old emails"
jsn cleanup update "Old emails" --age 90d --conditions "mailboxISNOTEMPTY" --dry-run
```

The platform's table cleaner deletes old records by the rules in
`sys_auto_flush`. A rule stores its age in seconds, so 90 is a minute and a half,
not 90 days; these commands show the age in plain units beside the stored
number. `list --table` includes rules on the tables that table extends, because
those delete its records too. `show` adds what else goes with each record and
whether the rule will run, and its last run from the cleaner's log
(`sys_dm_run`). A rule does not run while it is inactive, while it has a match
field but no age, or while its table's data management policy (`sys_dm_policy`)
is off; a policy you cannot read is reported as unknown.

`preview` counts the records the rule matches now, by class when the table has
child tables, with the oldest as examples. `update` takes an age with its unit
(`90d`, `12h`, `30m`, `45s`; a bare number is refused), a Date/Time match field
and conditions, shows the count now and with the change, and writes nothing
until `--yes`. It then reads the rule back and exits 1 when a value did not hold.
Rules are captured in update sets, so `update` needs `--expect-scope` and
`--expect-update-set`; only a `--dry-run` preview needs neither. Table rotation and the Disable Table Cleaner attribute
also stop the cleaner, and jsn does not check for them. With Cascade delete on,
a record that refers to a deleted one is deleted too only where that reference
field's own delete rule says so; `show` lists those fields.

## AI agents and MCP servers

```sh
jsn aiagents list
jsn aiagents show "Triage agent"
jsn aiagents runs --agent "Triage agent" --failed
jsn aiagents audit
jsn mcpservers list
jsn aiagents create --name "Change agent" --instructions-file change.md --expect-scope global --expect-update-set "AI agents" --yes
jsn aiagents add-tool "Change agent" --tool "Create incident" --expect-scope global --expect-update-set "AI agents" --yes
jsn mcpservers add-client --client Cursor --type redirect_url --pattern cursor://auth --elevate security_admin --yes
```

`aiagents` reads AI Agent Studio. `list` and `workflows` give agents and agentic
workflows with their tools, member agents and triggers; `show` gives one agent's
config, each tool with what it is built on, its workflows and its triggers, and
names any link to a missing record. `runs` lists recent executions and, for one
that failed, the agent and tool where it failed and the reason. `audit` finds
agents with no tools, links to missing tools or agents, tools built on a missing
action, subflow, skill, catalog item or topic, and triggers that start an
inactive workflow or agent. When AI Agent Studio is not installed, each says so.
`mcpservers list` shows the MCP servers the instance serves with the tools each
exposes, MCP server connections with their auth scopes, the known MCP client
patterns (add `--elevate security_admin` to read them) and the external servers
AI agents call.

The writes preview until `--yes`, then read every record back. `aiagents`
creates and updates agents (with their config and a first version), tools, an
agent's tool links, agentic workflows (with their team and members) and
workflow triggers, and switches each on or off with `--active` or
`--no-active`. `mcpservers` creates and updates auth scopes, only for a server
that an MCP server connection names, and known-client patterns, which need
`--elevate security_admin`. AI Agent Studio records and auth scopes are
application files, so those writes take `--expect-scope` and
`--expect-update-set`. A write that fails stops the rest and names what was
written. Nothing runs an agent, and a new agent or workflow gets no access ACL:
set who may use it in AI Agent Studio.

## AI Search configuration

```sh
jsn aisearch status
jsn aisearch apps
jsn aisearch profile "Service Portal Default Search Profile"
```

`status` says whether AI Search is on, as the AI Search Status page does, then
gives each indexed source's last ingestion (state, records, errors, warnings),
the tables in it with errors, its indexed record count from the daily stats job,
and which sources were never indexed or changed since. `apps` lists each search
application configuration with its engine (AI Search or Zing), profile, result
and Genius Results limits, typo handling and exact match, and flags an
application whose profile is Draft or New. `profile` shows a search profile's
state, search sources and their conditions, dictionaries with term counts,
result improvement rules and their actions, Genius Results and the applications
that use it, and says plainly when it has unpublished changes:
searches use only what was published. All three are read-only; indexing,
publishing and running a search are not covered.

## AI logs

```sh
jsn ailogs conversations --since 7d --state faulted
jsn ailogs conversation <sys_id>
jsn ailogs calls --skill "Incident summarisation" --errors
jsn ailogs call <sys_id> --content
jsn ailogs usage --by model --since 30d
jsn ailogs assists
```

`conversations` lists Virtual Agent conversations by user, topic, channel, state
and time, and `conversation-stats` counts them by state with live agent
handoffs and the topics run, fallback topics included. `conversation` shows one
as a transcript: each message with the topic it ran under, the NLU predictions
with their confidence, the handoff, and any generative AI calls it made.
`calls` lists generative AI calls (`sys_generative_ai_log`) with skill, model,
tokens, time and error code; `call` shows one with its detail, metadata and
usage rows, and the prompt and response only with `--content`. `usage` sums
calls, errors, tokens and assists by skill, model or day, and warns when a
model's logging is off or sampled. `assists` reads the entitlement tables.
Message text, utterances, prompts and responses never appear in a list or a
summary. When a table is missing or refused, the error names the role it
needs: the generative AI log takes admin, and the entitlement tables take
`sn_sub_man.admin`. All are read-only.
## Virtual Agent assistants

```sh
jsn assistants list
jsn assistants show "HR assistant"
jsn assistants channels
jsn assistants audit
jsn assistants create --name "HR assistant" --condition u_liveagent_portal=hr --order 100 --expect-scope global --expect-update-set "VA setup"
jsn assistants promote "HR assistant" "Order laptop" --order 10 --expect-scope global --expect-update-set "VA setup" --yes
```

An assistant is a Custom Greetings and Setup record (`sys_cs_context_profile`).
`show` gives its setup topics, with the ones it takes from the Default chat
experience marked, its promoted topics, search mapping and profile, messages,
tools, preferred skills and linked assistants. `channels` lists each messaging
channel's providers and identities, the commands turned off on it, and which
assistant a conversation gets. `audit` finds no fallback assistant, setup and
promoted topics that are inactive or of the wrong discovery, search mappings and
sources that point at missing applications, tables or knowledge bases, topics no
active assistant offers, and rows of deleted assistants.

`create`, `update`, `set-topic`, `unset-topic`, `promote`, `demote`,
`add-search`, `remove-search`, `add-tool`, `remove-tool`, `set-message`,
`unset-message`, `command-off` and `command-on` preview without `--yes`, refuse
what the platform's form and business rules refuse before writing anything, and
read every change back. They are captured in update sets, so they need
`--expect-scope` and `--expect-update-set`. Which channels and portals an
assistant is displayed on, its branding and its persona belong to the Now Assist
in Virtual Agent plugin and are not covered.

## Virtual Agent topics

```sh
jsn vatopics list --model llm
jsn vatopics show "Order a laptop" --scripts
jsn vatopics audit --min-words 25
jsn vatopics update "Order a laptop" --discoverable false --dry-run
jsn vatopics update "Order a laptop" --discoverable false --expect-scope global --expect-update-set "VA tidy" --yes
```

`list` gives each topic how it is discovered (LLM on its description, NLU on its
intent and model, keyword on its key phrases), whether it is active, and
Assistant Designer's status: draft, published, or with unpublished changes when
the design was saved after the last publish. `show` walks one topic's flow from
Start, node by node, with the topic blocks, subflows, actions and script
includes each node calls and whether they exist and are active, its scripts and
branch conditions, its variables and the topics that call it. `audit` reads
every topic and flags active, discoverable LLM topics with a missing or short
description, unpublished changes, designs never published, and calls to missing
or inactive blocks, subflows, actions and script includes. An ACL hides system
topics' designs, so their flow is read from the published design.

`update` turns a topic on or off and changes whether it is discoverable or
visible, the compiled topic's flags that the Asset library's toggles set. It
previews the old and new values and writes nothing until `--yes`, then writes only
what differs, reads the topic back, and exits 1 when a value did not hold. The
description, name and LLM settings are the design's, which only the `maint` role
may write, so they stay with Assistant Designer; so do creating, copying and
publishing a topic and editing its flow, which have no documented API.


## Now Assist skills

```sh
jsn nowassist list --family ITSM --state published
jsn nowassist show "Resolution notes"
jsn nowassist audit --all
jsn nowassist deactivate "Resolution notes" --expect-scope global --expect-update-set "Now Assist setup" --yes
jsn nowassist in-product "Resolution notes" on --expect-scope global --expect-update-set "Now Assist setup" --yes
jsn nowassist set "ServiceNow Otto Context Menu" enable_granular_feedback=false --var-set "Configure experience" --expect-scope sn_wwna --expect-update-set "Otto tuning" --yes
```

`list` gives each Now Assist skill's state (Draft, Published and the rest),
whether it is on (as AI Admin Hub records it), whether it shows in the product
and in mobile, the roles it is limited to, its family as workflow > product >
feature, and any AI Admin Hub override, which often hides a skill. `--family`
takes in the families below the one named. `show` gives what a skill
runs: its OneExtend capability, the providers that can run it with their LLM
connection and which is active and the default, each provider's prompts with
their version and state (`--json` carries the prompt text), the inputs and
outputs, the settings in each var set with whether a value is set or the
default, and its applicability. `audit` names skills that are on but not In
Product Active, have no active or default provider, have no finalized prompt, or
have no roles or applicability rule, and any skill whose family or capability is
missing. It checks skills that are on with no override, or every skill with
`--all`. All three are read-only and never run a skill.

`activate`, `deactivate` and `set` make the call AI Admin Hub's own pages make,
a POST to its REST API, so the platform keeps the status row, In Product and
In Mobile, the Now Assist panel applicability, the guardrails and the guided
setup in step. `in-product` sets In Product Active (`--mobile`: In Mobile
Active) on the skill's status row, as ServiceNow's docs describe. Each
previews until `--yes` and reads back what it wrote; a write that did not take
exits 1. A skill's status row is an application file in global and a var set
is one in its app's scope, so the platform captures each write in the selected
update set: pass `--expect-scope` and `--expect-update-set` naming that scope
and a set in it. `set` names variables as `jsn nowassist show` lists them, and
takes `true` or `false` for a boolean. Activating a skill with no var sets also
turns on In Product Active, as AI Admin Hub does; one with var sets is set up
in AI Admin Hub's guided setup first. None of them runs a skill or calls an LLM.

## SLAs on a record

```sh
jsn slas list --table incident --active
jsn slas show "Priority 1 resolution (4 hour)" --format styled
jsn slas task INC0010001
jsn slas task INC0010001 --get data.breached
jsn slas why INC0010001
jsn slas why INC0010001 "Priority 1 resolution (4 hour)" --format styled
jsn slas repair INC0010002 INC0010003
jsn slas repair INC0010002 INC0010003 --yes
```

`list` reads SLA definitions (`contract_sla`) with their table, type and target,
duration or relative duration, schedule, active flag and scope; `--table` and
`--active` filter it, and `--no-active` lists only inactive ones. `show` takes a
name or sys_id and adds the start, pause, resume, stop, reset and cancel
conditions with their readable text, the time zone source, retroactive start,
condition class and the flow or workflow the definition runs, and a note naming
`records versions` and `records revert --version` for its earlier versions.

`task <number|sys_id>` lists every `task_sla` on one record with its definition,
stage, breach flag, start, planned end (breach) and stop times in UTC, business
elapsed and percentage, business time left and active flag. The record is found
through `task`, so a number of any task table works, and a number two tables
share is refused with each one's table and sys_id. Task SLAs are joined by the
record's sys_id; it returns the first 100 by start time and says when more
exist. An unreadable breach flag is reported as unknown, and an empty result
says ACLs can hide rows. All three are reads and work on read-only profiles.

`why <number|sys_id> [definition]` tests each active definition on the record's
own table (the SLA engine matches the table exactly), or the one named, and says
whether it is attached or why it would not attach: inactive, another table, no
start condition, the start condition not matching, or the stop or cancel
condition matching too. A definition whose start condition matches with nothing
stopping it attaches only when the record is next saved, so that verdict names
the `jsn records update` that saves a work note on it, which starts the SLA
from now, and `jsn slas repair`, which rebuilds it from the record's history. One background script loads the record and each
definition and tests the start, pause and stop conditions (and resume or cancel
when they are set to a condition) with the call the engine's `SLAConditionBase`
makes, honouring `com.snc.sla.condition.case_sensitive`; it writes nothing and
records no rollback context. Conditions are tested against the record as saved,
so a changes operator reads as no match. A definition with its own condition
class is decided by that class, so only its condition strings are tested, and
contract and service offering rules are not tested. It needs a profile that can
run background scripts and tests at most 100 definitions.

`repair <number|sys_id>...` rebuilds the task SLAs on up to 20 records with the
platform's `SLARepair` script include, as the task form's Repair SLAs link
does. The platform has no REST API for a repair. Without `--yes` it previews:
it finds every record first (a missing record, or a number two tables share,
stops the whole run), checks that `com.snc.sla.repair.enabled` is true, runs
`why` on each record and lists its task SLAs and the definitions a repair would
attach, and writes nothing. With `--yes`, one background script, fixed inside
jsn and given only the validated tables and sys_ids, checks the property again
and calls `repairBySysId` for each record, with a rollback context. A repair
deletes every task SLA on the record and rebuilds them from its history with
the definitions as they are now, so start and breach times come from the
history, SLA flows run again and can notify, and the platform writes an SLA
repair log. jsn then reads each record's task SLAs back and reports what was
added and removed. It exits 1 when a record was not repaired, when its task
SLAs are the same rows as before, or when a definition the preview expected is
still missing. A record named twice is repaired once. It needs a write profile
that can run background scripts; read-only profiles are refused before any
request.

## Reports

```sh
jsn reports list --table incident --type bar
jsn reports list --owner admin --scope global --limit 20
jsn reports show "Open Incidents by Assignment" --format styled
jsn reports show <sys_id> --get data.sharing.visible_to
jsn reports create --title "Open P1 by group" --table incident --type bar --filter "active=true^priority=1" --group-by assignment_group
jsn reports create --title "Open P1 by group" --table incident --type bar --filter "active=true^priority=1" --group-by assignment_group --groups "Service Desk" --yes
jsn reports update "Open P1 by group" --filter "active=true^priorityIN1,2" --group-by category --yes
```

`list` reads `sys_report` with each report's table, type, group-by field,
aggregate and its field, who it is visible to, required roles, scope and
creator; `--table`, `--type`, `--owner` (the creator's user name) and `--scope`
filter it. `show` takes a title or sys_id and adds the filter with its readable
text, trend field, list fields, report source, the owner of a report visible
only to its owner, the users and groups in `sys_report_users_groups`, and the
Core UI homepages and dashboard tabs whose portal sections hold the report.
Platform Analytics dashboards copy a report's settings into their own widgets
and keep no link to it, so they are not listed. A 403 on any read fails the
command rather than giving partial results.

`create` writes a bar, horizontal_bar, pie, donut, semi_donut, list or
single_score report. Without `--yes` it previews the record and how many rows
the filter matches now, and writes nothing. It checks the title is unused, and
the table, `--group-by` and `--field` columns, filter, roles, groups and users,
before the first write. A new report is visible to you only; `--visible-to
everyone` (with optional `--roles`) or `--groups` and `--users` share it.
`--groups` and `--users` share it with only those groups and users, so they take
no `--visible-to`; given both, the command is refused and the refusal prints the
same command without `--visible-to`. Every row is read back, and a write that
does not read back exits 1.

`update <report>` changes a report in place with the same flags, except
`--table`, and writes only the fields that change; the preview lists each
change. Sharing is left as it is unless `--visible-to`, `--roles`, `--groups`
or `--users` is given, and `--groups` and `--users` replace the share rows. A
stored dynamic filter or dot-walked group-by is kept as it is.

## Find a REST API

```sh
jsn scrapi search attachment upload --method POST
jsn scrapi search change --namespace sn_chg_rest --json
jsn scrapi spec "Table API" > table-api.json
jsn scrapi spec "Attachment API" --yaml > attachment-api.yaml
```

`search` reads the catalogue the instance's REST API Explorer uses, out-of-the-box and scripted
APIs alike; every word must appear, in any case, in the API name, route or descriptions. Each row's
`route` is the path `jsn rest` takes. `--namespace` reads only that namespace, and an unknown one
is an error naming the nearest. `spec` prints the API's OpenAPI 3 document as the instance gives
it (`--json` wraps it in the envelope); a name several APIs match is refused with the candidates
and their namespaces. Both are reads and work on read-only profiles.

## Create a Service Portal widget

```sh
jsn spwidgets create --id acme-hello --name "Acme hello" --template hello.html --css hello.scss \
  --client-script client.js --server-script server.js --link link.js --option-schema options.json \
  --provider acmeStore --dry-run
jsn spwidgets show acme-hello --identifier-field id
```

Each part is read from a file; a part left out keeps the platform default. Before the first write
jsn reads every file, parses the option schema (a JSON array), checks that no widget uses the id
and finds each Angular provider by name or sys_id, and any failure writes nothing. It then creates
the `sp_widget`, links each provider through `m2m_sp_ng_pro_sp_widget`, and reads both back; a
difference exits nonzero and names the widget. `--dry-run` does the reads and checks and writes
nothing; like the write, it needs a writable profile and a capture context. Updating and deleting
widgets stay with `jsn records`.

## Create a Service Portal page

```sh
jsn sppages create --id acme-home --title "Acme home" --widget acme-hello --roles itil --dry-run
jsn sppages show acme-home
```

A page shows nothing until it holds a container, a row, a column and a widget
instance. `sppages create` makes all five records with one full-width column,
for one widget named by id or sys_id. Before the first write it checks that no
page uses the id and finds the widget and every role; the platform itself
accepts a role that does not exist. Without `--roles` any signed-in user can
open the page. If a step fails, the error names each record already created and
the command that deletes them. All five are read back, and a difference exits
nonzero. `--dry-run` checks everything and writes nothing, so it works on a
read-only profile and needs no capture context.

## Read Service Portal content

```sh
jsn portals list
jsn portals show sp                     # pages, theme, main menu, catalogs and knowledge bases
jsn portals menu "SP Header Menu"       # items as a tree; items linking to no page are flagged
jsn portals theme Coral                 # header, footer, CSS variables, CSS and JS includes in order
jsn sppages tree index                  # containers, rows, columns, widget instances and options
jsn spwidgets where widget-simple-list  # pages, the portals and menus that reach them, themes, embeds
jsn portals audit --limit 50
```

All are Table API reads. A record that is linked but does not read back is shown as missing, which
is also how a record the profile's user cannot read looks. `audit` reads up to 2000 rows of each
table it checks and reports widget instances with a missing widget, pages that no portal, menu item,
link or list instance, route map or instance option names, menu items that link to no page,
portals pointing at a missing page, theme or menu, and cloned widgets not changed since the clone.
Widget code is not read, so a page that only code opens is reported as unlinked.

## Change Service Portal content

```sh
jsn spwidgets update acme-card --template card.html --server-script server.js --provider acmeStore
jsn sppages update acme_home --title "Acme home" --roles itil
jsn sppages add-widget acme_home --widget widget-simple-list --option table=incident --option maximum_entries=5
jsn sppages set-options <instance-id> --option maximum_entries=10 --unset filter
jsn sppages move-widget <instance-id> --column <column-id> --order 2
jsn sppages remove-widget <instance-id>
jsn portals update acme --homepage acme_home --theme "Acme theme" --menu "Acme menu" --css-var '$brand-primary=#0b5394'
jsn portals theme-set "Acme theme" --css-var '$navbar-inverse-bg=#111' --unset-css-var '$old'
jsn portals menu-create --title "Acme menu"
jsn portals item-add "Acme menu" --label Requests --page my_requests
jsn portals item-update <item-id> --order 50 --no-active
```

Each one also takes `--expect-scope <scope> --expect-update-set <set>`, left out above. Each previews
the change field by field and writes nothing until `--yes`; with `--yes` it writes
only the fields that differ and reads them back. These are application files, so each needs a
writable profile and the capture context, the preview included, and the record changed must be in
the scope named. A base system widget is refused: clone it first with `jsn spwidgets clone`. Widget options are checked
against the widget's option schema and field list, and a column against the page, before anything
is written. Instance and column ids come from `jsn sppages tree <page>`, menu item ids from
`jsn portals menu <menu>`.

## Develop a Service Portal widget

```sh
jsn spwidgets clone widget-simple-list --id acme-list --name "Acme list" --yes
jsn spwidgets pull acme-list --dir widgets/acme-list      # one file a part; --force to overwrite
jsn spwidgets update acme-list --dir widgets/acme-list    # preview, then --yes
jsn spwidgets schema-set acme-list --option '{"name":"max","type":"integer","label":"Maximum"}' --remove old
jsn spwidgets run acme-list --option max=3 --input '{"action":"refresh"}'
jsn spwidgets options-audit --widget acme-list
```

The writes take `--expect-scope` and `--expect-update-set` as above. `clone` follows the platform's
Clone Widget action: the clone lands in the capture scope with the same dependencies and Angular
providers, and a clone of a base widget is recorded against it so upgrades can be compared; Angular
ng-templates are not copied, as the platform does not copy them. `run` executes the server script on
the instance as a background script, with `data`, `options` (schema defaults filled in), `input` and
`$sp` set, and prints `data`; a script that writes records writes them, so it needs a profile that
may run scripts, as `jsn eval` does. `options-audit` reads up to 2000 instances and reports option
names the widget does not declare, integer, boolean, choice and reference values that do not fit,
required options not set, and options that are not valid JSON.



## Announcements

```sh
jsn announcements list --live
jsn announcements audit
jsn announcements portal create --title "Mail outage tonight" --end +6h --style Urgent --portals sp,esc \
  --expect-scope global --expect-update-set "Comms" --yes
jsn announcements banner create --title "Mail outage tonight" --end +6h --color critical --apps "Unified Navigation" --yes
jsn announcements banner expire <sys_id> --yes
```

Two kinds share the command. A portal announcement (`announcement`) shows in
Service Portal by its types (Banner, Widget) and its portal list, every portal
when the list is empty. A banner announcement (`sys_ux_banner_announcement`)
shows in the Next Experience apps whose banner config it is mapped to. `list`
and `show` say whether each is live, scheduled, expired or off, where it shows
and to whom; `show` adds a portal announcement's dismissal count (a banner's
dismissals live in the user's session only). `audit` finds portal announcements
still active after their end, announcements mapped to nothing that shows them,
and live ones with no end.

`create`, `update` and `expire` preview unless `--yes`. Every flag and name is
checked before the first write, including the platform's own before rules: the
start must come before the end, and a banner for specified users needs a role
or group. The record and its mappings are read back, and a difference exits 1.
`expire` sets the end to now; `portal expire --off` clears Active instead. A
portal announcement is an application file, so its writes need
`--expect-scope` and `--expect-update-set`; a banner is data and needs neither.

## Portal taxonomies and topics

```sh
jsn taxonomy list
jsn taxonomy show Employee
jsn taxonomy topic "Technology services / Network / VPN"
jsn taxonomy where KB0000011
jsn taxonomy audit Employee
jsn taxonomy add-topic Employee --parent "Technology services" --name Collaboration --expect-scope global --expect-update-set Taxonomy
jsn taxonomy connect "Technology services / Collaboration" KB0000011 --yes
```

These are the content taxonomies Employee Center and Service Portal browse by,
not Virtual Agent topics. `list` gives each taxonomy with the portals that show
it, its managers and contributors; `show` draws its topic tree with the content
connected to each topic and below it; `topic` gives one topic with its template,
user criteria, subtopics and connected content; `where` gives the topics an
article (any version), catalog item or quick link is connected to. `audit` finds
active topics with nothing in or below them, inactive topics that still hold
content, connections to outdated records (each content type's own condition)
or to records that are gone, duplicates, and topics whose parent is missing.

`create` and `update` change a taxonomy; `add-topic` and `update-topic` add,
rename, move, reorder, activate and deactivate topics; `connect` and
`disconnect` link content to a topic; `add-contributor` and
`remove-contributor` change who may contribute.
Each previews until `--yes`, and refuses before the first write what the
instance's own rules would refuse: a slash in a topic name, a second topic of
that name, a move into the topic's own subtree, an inactive topic, a record
already connected. Taxonomies, topics and contributor rows are application
files, so those writes need a capture context; connections are data.

## Deploy a built AIUX frontend

Build the frontend with your own toolchain (Vite, esbuild, etc.) and deploy the
built artifact with jsn. JSN core has no bundler dependency; `vite`/`vite dev` is
not called by jsn.

```sh
npx vite build                         # writes dist/index.html + local CSS/JS assets
jsn aiux deploy ./dist --dry-run       # check artifact resolution and plan only
jsn aiux deploy ./dist --target spwidget \
  --expect-scope x_acme --expect-update-set "AIUX" --json
```

`--target uipage` (default) writes a `sys_ui_page`; `--target spwidget` writes a
`sp_widget` plus its page/container/row/column/instance graph; `--target aiux`
refuses with native-SDK guidance. `--name`, `--description`, `--public` and the
usual global `--profile`, `--json`, `--get` and `--out` options apply. The
artifact must be built: an entry `dist/index.html` (or `index.html`), local
link/script files, and no unbuilt module imports. Local CSS and JavaScript are
inlined into the record payload; multiple scripts are emitted in document order.
The `sp_widget.name` display name is bounded to the provider's 40-character limit
while the full metadata description is stored in `sp_widget.description`.
Missing/remote assets, path or symlink escapes, `@import`, non-data CSS `url(...)`,
and other unhandled HTML resources are refused before any write. Deploys are
exact-name upserts that refuse ambiguous or foreign-scope records, read the
stored fields and widget graph back, and report any already-written record IDs
if a later step fails. `--dry-run` makes no instance requests and works on a
read-only profile; a real deploy still needs a writable profile and intended
scope/update-set context.

## Legacy Core UI dashboards

```sh
jsn coreuidashboards list --group "Service desk"
jsn coreuidashboards show "Incident Overview"
jsn coreuidashboards tabs --name incident
jsn coreuidashboards audit
```

These are the responsive dashboards of Core UI (`pa_dashboards`), apart from
the Platform Analytics dashboards (`par_dashboard`) of `jsn dashboards` below.
`show` gives a dashboard's tabs in order with each tab's page and canvas, its
permissions, breakdown sources and group, the Platform Analytics dashboard it
was migrated to, and any migration bridge row
(`par_coreui_migration_bridge_dashboard`). `tabs` lists each `pa_tabs` row with
its page and canvas and the dashboards that hold it, marking a link to a
dashboard that is not on the instance. An instance with no Core UI dashboards
lists none and exits 0.

`audit` reads the dashboards, tabs, tab links, breakdown sources and
permissions, then names link rows whose dashboard, tab or homepage is not on
the instance, tabs whose page or canvas is not, dashboards naming a Platform
Analytics dashboard that is not, and tabs that no dashboard on the instance
holds.

## Fix scripts

```sh
jsn fixscripts list --query "nameLIKEimpact"
jsn fixscripts create -f name="Lower incident impact" --script-file fix.js \
  --expect-scope global --expect-update-set "Data fixes"
jsn fixscripts show "Lower incident impact" --field script --out fix-stored.js
jsn fixscripts run "Lower incident impact" \
  --expect-scope global --expect-update-set "Data fixes" --yes
```

A fix script (`sys_script_fix`) is a customization record, so `create`, `update`
and `delete` need `--expect-scope` and `--expect-update-set` from the task, as
other customization writes do, and the platform captures the record in that
update set. `--script-file fix.js` sends the file byte for byte; the script
families (`includes`, `rules`, `asyncrules`, `b4rules`, `clientscripts`,
`uiactions`, `uxscripts`, `scriptactions`, `scheduledjobs`, `email`,
`catalogscripts`) all take it on `create` and `update`. Creating a fix
script does not run it; the platform runs one on its own only when an
application that holds it is installed or upgraded.

`run` previews unless `--yes`, then runs the stored script unchanged as a
background script in the fix script's own scope, which must be the intended
scope, with a rollback context when Record for rollback is ticked. It is the
`jsn eval` path: `--timeout` (default 240 seconds, inside the five minutes
after which ServiceNow's load balancer drops the request) and Ctrl-C cancel it
on the instance, and the preview states the timeout. After a run with a
rollback context `jsn eval rollback <execution>` undoes it. It does
not start the platform's Run Fix Script worker, so no progress worker or fix
script log is written, and it ignores the record's Unloadable setting:
customizations the script writes are captured in the intended update set.

## Performance Analytics

```sh
jsn pa indicators list --type automated --scores
jsn pa indicators show "Number of open incidents"
jsn pa scores "Number of open incidents" --from 2026-12-01 --to 2026-12-21 --breakdown <breakdown>
jsn pa jobs show "[PA Incident] Daily Data Collection"
jsn pa jobs log "[PA Incident] Daily Data Collection"
jsn pa audit --check unmapped-breakdowns
```

`jsn pa <noun> <verb>` covers indicators, indicator sources (`pa_cubes`),
breakdowns and breakdown sources (`pa_dimensions`) with their mappings, data
collection jobs (`sysauto_pa`) and their logs, targets and thresholds. `show`
joins by raw sys_id: an indicator's source and conditions, its breakdowns and
whether a mapping covers its facts table (a mapping on `task` covers
`incident`), the jobs that collect it with their last run, and its latest
scores. Scores come from the Scorecards API (`/api/now/pa/scorecards`), so
formula indicators are calculated and the indicator's frequency applies, as on
the platform's own widgets. `audit` lists automated indicators no active job
collects, active jobs whose last run collected with errors, breakdowns with no
mapping for an indicator's facts table, formulas that name missing indicators,
and collected indicators with no recent score.

The writes follow the PA forms: one record per Table API call, so the
platform's own business rules still run, and each previews until `--yes`.

```sh
jsn pa sources create --name "Open incidents" --table incident --conditions active=true
jsn pa indicators create --name "Open P1 incidents" --source "Open incidents" --conditions priority=1 --unit "#" --direction minimize
jsn pa indicators create --name "Reassignments per incident" --formula "[[Reassignments]] / [[Open incidents]]"
jsn pa breakdowns map "Assignment Group" --table task --field assignment_group
jsn pa indicators add-breakdown "Open P1 incidents" --breakdown "Assignment Group"
jsn pa targets create --indicator "Open P1 incidents" --value 5 --from 2027-01-01
jsn pa jobs create --name "Open P1 history" --run on_demand --start-ago 30 --end-ago 0
jsn pa jobs add-indicator "Open P1 history" --indicator "Open P1 incidents"
jsn pa jobs run "Open P1 history" --yes
```

jsn refuses before writing what the platform would refuse or collect nothing
from: an automated indicator whose frequency differs from its source's, a
field that cannot be summed, conditions on fields the table lacks, a taken
name, a breakdown with no mapping on the indicator's facts table or a table it
extends, a formula indicator in a job, a second target for one element. Every
field written is read back; one that reads back differently exits 1 and names
it. `jobs run` does what the job's Execute Now button does, then waits for the
run's log and lists its warnings and errors. A historic collection is a job
with a wide `--start-ago`, run once. Configuration writes are application files
captured in the update set, so they take `--expect-scope` and
`--expect-update-set`; `jobs run` writes scores and logs only.

## Platform Analytics dashboards

```sh
jsn dashboards list --query "active=true^nameLIKEincident"
jsn dashboards show "Incident Management"
jsn dashboards show <sys_id> --json --get data.widgets.0.reads
jsn dashboards access "Incident Management" --user abel.tuter
jsn dashboards filters "Incident Management"
jsn dashboards audit --query "active=true"
jsn dashboards create "Service desk" --tab "Open work" \
  --expect-scope global --expect-update-set "Dashboards" --yes
jsn dashboards add-widget "Service desk" --type bar --table incident \
  --filter "active=true" --group-by priority --title "Open by priority" \
  --expect-scope global --expect-update-set "Dashboards" --yes
jsn dashboards add-filter "Service desk" --name Priority --field incident.priority \
  --expect-scope global --expect-update-set "Dashboards" --yes
jsn dashboards update "Service desk" --name "Service desk (old)" --active false ...
jsn dashboards clone "Incident Management" --name "Incident Management (mine)" ...
jsn dashboards share "Service desk" --group "Service Desk" --write ...
jsn dashboards unshare "Service desk" --role itil ...
jsn dashboards tabs add "Service desk" --name "Closed" ...
jsn dashboards tabs update "Service desk" Closed --name "Resolved" ...
jsn dashboards widgets move "Service desk" <widget> --x 24 --width 24 ...
jsn dashboards widgets remove "Service desk" <widget> ...
jsn dashboards tabs remove "Service desk" Resolved ...
jsn dashboards delete "Service desk (old)" ...
```

`show` joins the dashboard's tabs, canvases and widgets (`par_dashboard`,
`par_dashboard_tab`, `par_dashboard_canvas`, `par_dashboard_widget`) and decodes
each widget's stored props: the table and filter, or the indicator, that it
reads, with its metrics and group-by fields, and the tables and fields a filter
widget narrows. Widgets above the tabs are listed first. When a canvas's
`layout` copy names widgets that have no row, or misses one that does, `show`
says so. Indicators are shown by sys_id. A widget that places a library
visualisation and keeps no data source of its own shows its visualisation's
(`reads_from: "library"`), and a missing library row is named. Each data widget
says whether it follows dashboard filters, each Filter widget says what it lists
values from, and widget groups are listed when the instance has any.

`access` lists the dashboard's `par_dashboard_permission` rows (one user, group
or role each, granting read, write and share; an owner row grants all three)
and the experiences that show it, and says when no row grants read, so only
admin and dashboard_admin can open it. `--user` adds that user's rights and the
row or role that gives each, matching rows to the user's roles
(`sys_user_has_role`, inherited ones included) and groups by sys_id.

`filters` lists each Filter widget and, for each of its targets, the widgets it
narrows: widgets reading the target's table, or whose indicator has the
target's breakdown (`pa_indicator_breakdowns`), unless they ignore filters.

`audit` checks up to 100 dashboards at a time (`--query`, `--limit`,
`--offset`) for widgets reading a missing table, indicator, library
visualisation or component; layout copies that disagree with the widget rows (a
canvas with no copy, as Fluent leaves it, is not a finding); filters that apply
to no widget; active dashboards only admins can open; and permission rows naming
no one, a missing user, group or role, or an inactive user or group. A role
grants only while its `sys_user_has_role` row is active. When ACLs keep rows
from the profile (the count is higher than the rows returned), `access` and
`audit` say so and draw no conclusion from the missing rows.

`create` writes the dashboard, the canvas above its tabs, one tab and that
tab's canvas, the rows the Platform Analytics editor and the Fluent Dashboard
API make. It previews unless `--yes`, refuses a name already in use before
writing, and reads the four rows back; a step that fails names the rows
already written and exits nonzero.

`add-widget` places one widget below the lowest widget on a tab: a `score`
(COUNT, or SUM, AVG, MIN or MAX of a number `--field`), a `bar` or `donut`
grouped by `--group-by`, or a `list` of `--columns`, over `--table` with an
optional `--filter`. It takes the dashboard's exact name or sys_id, never a
partial name. The tab, table, fields and filter are checked before anything is
written. It writes the widget row and adds the widget to the tab
canvas's `layout` copy, then reads both back; a failed layout update names the
widget row it left behind. On a canvas with no layout copy (as Fluent leaves
it) the copy stays empty and the platform keeps laying the canvas out from rows.

Every write below previews unless `--yes`, takes the dashboard's exact name or
sys_id, checks the dashboard's scope against the capture context, reads every
row it depends on before writing, and reads the result back; a write that fails
part way names what it left behind.

- `update` changes the name (unused by any other dashboard), description or
  active flag.
- `clone` (alias `duplicate`) copies the dashboard, tabs, canvases, widgets,
  widget groups and saved filters with new sys_ids, rewriting the layout copies
  and the filter links (`filtersFollowing`, `cascadeScope`) to the copies, and
  adds an owner permission row for the profile's user, as Duplicate in the
  library does. Other permission rows and experiences are not copied. A
  technical dashboard (one in an experience) is refused.
- `delete` shows what the platform's cascade removes (tabs, canvases, widgets,
  permission rows, experiences, saved filters, per-user settings) and refuses a
  dashboard a scheduled export includes, or a technical dashboard.
- `share` writes or changes one `par_dashboard_permission` row for a `--user`,
  `--group` or `--role`: read, plus `--write` and `--share`. `unshare` deletes
  it. Owner rows are never changed or removed.
- `tabs add|update|remove` add an empty tab (with its canvas) after the last,
  rename one (the platform ignores an order change made this way), or remove one; the platform cascades a tab's removal
  to its canvas and widgets, which the preview lists. The last tab stays.
- `widgets move|remove` place a widget within its tab (`--x`, `--y`,
  `--width`, `--height` on the 48-column grid) or remove it, keeping the
  canvas's `layout` copy in step. The platform ignores a change to a widget's
  canvas, so a widget cannot move to another tab.
- `add-filter` adds a Filter widget above the tabs listing the values of a
  choice-list or reference `--field` (table.field), narrowing each `--target`
  table.field (default the field itself), several values at a time unless
  `--single`. `jsn dashboards filters` then shows the widgets it narrows.

## Platform Analytics visualisations

```sh
jsn visualizations list --query "nameLIKEincident"
jsn visualizations show "Incidents by channel" --user abel.tuter
jsn visualizations create --name "Open P1 incidents" --type score --table incident \
  --filter "active=true^priority=1" --expect-scope global --expect-update-set "Dashboards" --yes
jsn visualizations update "Open P1 incidents" --filter "active=true^priority<=2" ...
jsn visualizations share "Open P1 incidents" --group "Service Desk" --write ...
jsn visualizations unshare "Open P1 incidents" --group "Service Desk" ...
jsn dashboards add-widget "Service desk" --visualization "Open P1 incidents" --tab Overview ...
jsn visualizations delete "Open P1 incidents" ...
```

`show` (aliases `usage`, `access`) gives what a library visualisation
(`par_visualization`) reads, its `par_visualization_permission` rows (one user,
group or role each; a row grants read, `write` and `can_share` add the rest; the
owner row grants all three), and where it is used: the dashboard widgets that
place it and the scheduled exports (`par_export_visualization` in a
`sysauto_par` schedule) that send it. `--user` gives that user's rights and the
row or role (`admin`, `viz_admin`) that grants each; a visualisation with no
row the user matches is not shown to them.

`create` writes a score, bar, donut or list over a table, as `dashboards
add-widget` would, and an owner row for the profile's user. `update` changes the
name, description, active flag, or the filter of a visualisation with one table
source. `share` and `unshare` write or delete one row for a `--user`, `--group`
or `--role`; owner rows are never changed. `delete` refuses a visualisation that
any dashboard widget or scheduled export uses. Each previews unless `--yes`,
checks the visualisation's scope against the capture context, and reads the
result back. `dashboards add-widget --visualization` places a library
visualisation on a tab with its component and properties, linked to it.

## Platform Analytics scheduled exports

```sh
jsn analytics-exports list
jsn analytics-exports show "Weekly service desk"
jsn analytics-exports create --name "Weekly service desk" --dashboard "Service desk" \
  --visualization "Open P1 incidents" --user abel.tuter --group "Service Desk" \
  --run weekly --time 08:00:00 --expect-scope global --expect-update-set "Dashboards" --yes
jsn analytics-exports update "Weekly service desk" --active false ...
jsn analytics-exports run "Weekly service desk" --yes
jsn analytics-exports delete "Weekly service desk" ...
```

A scheduled export is a `sysauto_par` row whose `to_export` lists
`par_export_dashboard` and `par_export_visualization` items and whose
notification (`par_notification_email` with a
`par_notification_email_recipients` row) names who gets the files. `list` and
`show` give each schedule's items, recipients, run type, next run
(`sys_trigger`) and recent runs (`par_export_job`). `create`, `update`, `run`
and `delete` go through `/api/now/par_scheduled_export`, the API the Schedule
export screen uses, so its access checks and side rows are the platform's.
`create` sends to instance users and groups only, never to typed addresses.
`update` changes the name or active flag and sends the current items back
unchanged. `run` is Execute now: it starts the export and waits up to 20 seconds for
the run to show, as a `par_export_job` row or as the email it queues for the
schedule's recipients (`sys_email`). Whether that email leaves the instance is
up to its outbound mail settings. Each previews unless `--yes`.

## Performance Analytics configuration

```sh
jsn pa groups show "Service desk"
jsn pa groupmembers add --group "Service desk" --indicator "Number of open incidents" \
  --expect-scope global --expect-update-set "PA" --yes
jsn pa bucketgroups show "Incident Age Ranges (Days)"
jsn pa buckets create --group "Age (days)" --name "0-7 days" --start 0 --end 7 \
  --expect-scope global --expect-update-set "PA" --yes
jsn pa scripts create --name "Incident age" --table incident --fields opened_at \
  --script-file age.js --expect-scope global --expect-update-set "PA" --yes
jsn pa config-audit --check buckets,groups
```

`jsn pa` reads and writes the records behind the Performance Analytics forms:
indicator groups (`groups`, and their members in `groupmembers`), `units`,
`scripts`, `bucketgroups` and `buckets`, `timeseries` (read only), chart and
target colour schemes (`chartschemes`, `targetschemes`) and business calendar
`retention`. Each noun has `list` and `show`; the writable ones have `create`
(`add` for a group member) and `update`, which preview unless `--yes`.

A write resolves every name it is given to one record, checks what the form's
business rules check, and writes nothing when a check fails: an indicator whose
calendar differs from the group's, a bucket that overlaps another in its group
(a bucket holds Start up to but not including End), a script that reads a
`current.<column>` its fields do not list, a script's facts table changing while
something uses it, target range limits that do not rise. It goes through the
Table API, so the platform's own rules still run, and reads the record back.
Most of these tables are application files, so their writes need
`--expect-scope` and `--expect-update-set`. `config-audit` reports bucket gaps
and overlaps, groups with no indicators, scripts nothing uses, element filters
that leave no elements, and exclusions that do nothing.

```sh
jsn pa indicatorbreakdowns add --indicator "Number of open incidents" --breakdown Priority \
  --expect-scope global --expect-update-set "PA" --yes
jsn pa matrixexclusions add --indicator "Number of open incidents" --breakdown Priority --with Category \
  --expect-scope global --expect-update-set "PA" --yes
jsn pa jobexclusions add --job "[PA Incident] Daily Data Collection" \
  --indicator "Number of open incidents" --breakdown "Assignment Group" \
  --expect-scope global --expect-update-set "PA" --yes
jsn pa elementfilters show "Groups I manage"
```

The links between indicators and breakdowns have their own nouns:
`indicatorbreakdowns` (add, change order or visibility), `matrixexclusions` (a
breakdown pair left out of the matrix), `timeseriesexclusions`, `jobexclusions`
(a breakdown a collection job leaves out for one indicator), `manualelements`
for manual breakdowns, and `elementfilters` on breakdown sources, whose `show`
counts the elements a filter leaves. An automated breakdown must have a mapping
on the indicator source's facts table or one of its parents; both breakdowns of
a matrix pair must already be on the indicator; a job exclusion warns when the
job does not collect the indicator with "Exclude these breakdowns". A link's
breakdown cannot change once made, because the platform deletes the exclusions
that name the old one: add a new link instead.

## Performance Analytics health and job runs

```sh
jsn pa health
jsn pa health --since 30 --limit 20
jsn pa runs list --state error
jsn pa runs list --job "[ITSM Analytics] Daily Data Collection" --since 30
jsn pa runs show <run>
jsn pa runs sources --since 1
```

`health` reads, in one command, what an admin checks when scores look wrong:

- each active collection job's latest run in the window (`--since`, default 7 days), flagged when it
  ended with errors or warnings or is still collecting after an hour, the states Analytics Center's
  overview flags;
- what is collecting now, and scheduled jobs that have not run in the window, with when they last ran;
- the slowest indicator source runs;
- automated indicators collected by a scheduled job whose latest score is more than two collection
  periods old, or that have no score at all, and job links to an indicator that no longer exists;
- the last PA diagnostics run and its error, warning and information counts, and the score cache's
  row counts.

A daily, weekly or monthly job is flagged as not run only when the window is at least its period;
on-demand, run-once and calendar jobs, and jobs not due in the window, are counted but not flagged.
When the window holds more job logs than jsn reads, the output says so and lists the jobs whose
latest state it did not read. With no readable active job it says so, never that all is well.
Ages are measured on the instance's clock.

`runs list` reads `pa_job_run_stats`, newest first: each run's state, the error and warning codes the
collector recorded (such as `ERROR_INVALID_CONFIG`), its node and how many indicators it collected.
`runs show <run>` adds each indicator source the run collected from `pa_indicator_source_run_stats`:
its time, records processed, scores written, heap and whether it read a database view.
`runs sources` ranks source runs by time; the table has no duration column, so jsn ranks the latest
1,000 in the window. All three are reads and work on read-only profiles.

## Performance Analytics diagnostics

```sh
jsn pa diagnostics list --severity error
jsn pa diagnostics show "Indicator source with missing facts table"
jsn pa diagnostics findings --record <sys_id>
jsn pa diagnostics history
jsn pa diagnostics history <run>
jsn pa diagnostics run --table pa_cubes --record <sys_id>
jsn pa diagnostics run --diagnostic "Collection job ended with an error" --yes
jsn pa diagnostics mark <message> --state work_in_progress --yes
```

These read and run the PA Diagnostics plugin's checks. `list` gives each diagnostic's severity,
the table it checks and its open findings. `show` adds what it checks and how to fix what it finds.
`findings` lists the records flagged by the latest run; `--record` answers why one indicator, job,
source or widget is flagged. `history` lists runs, and with a run's sys_id lists the messages it
wrote.

`run` previews the active diagnostics it would evaluate, then with `--yes` starts the plugin's own
processor, the one the Execute Diagnostics actions and a PA record's Run Diagnostics link call. It
waits for the run and reports it. A run writes one message per problem record, adds new findings
and deletes findings no longer found, for the diagnostics and the record it checks. With
`--table` and `--record` only that record's findings change. It needs the
`sn_pa_diagnostics.pa_diagnostic` role (admin has it).

`mark` sets a message's state to `new`, `work_in_progress` or `fixed`, the one field its form
lets an admin change. It previews first and reads each message back. A finding stays open until a
run no longer finds the problem. The plugin ships its diagnostics read-only, so jsn does not
create or edit them.

## Performance Analytics usage and score cache

```sh
jsn pa usage --unused
jsn pa usage --sort users --limit 50
jsn pa cache
jsn pa cache --indicator "Number of open incidents"
```

`usage` reads Usage Insights' per-indicator roll-up, `pa_indicator_aggregated_metrics`, which the
daily PA Indicator Aggregated Metrics Table Refresh job rewrites: views, unique users, when last
viewed, average load time, whether collection is on and whether the indicator is above the row
count limit. `--unused` lists indicators that are collected but have never been viewed, the ones
worth turning off. `--sort` ranks by `views`, `users` or `load`. Average load time has its own
read ACL; when this user cannot read it jsn says so and refuses to rank by it rather than rank
every indicator as zero.

`cache` reads `pa_cached_scores`, one row per indicator (or indicator, breakdown and element),
date range and score limit, and counts `pa_dm_single_score_cache`. An entry whose scores changed
before its indicator's latest score change holds older scores than the indicator has now. The
platform has no action that clears the cache, so jsn only reads it. Both are reads.

## KPI Signals

```sh
jsn pa signals summary
jsn pa signals list --indicator "Number of open incidents" --state all
jsn pa signals show <signal>
jsn pa signals config "Number of open incidents" --breakdown <breakdown> --element <element>
jsn pa signals enable "Number of open incidents" --points 14 --trend linear --add-responsible <user> --yes
jsn pa signals detect "Number of open incidents" --yes
jsn pa signals dismiss <signal> --note "Backlog from the holiday freeze" --yes
jsn pa signals reset-baseline <signal> --note "New intake process" --yes
jsn pa signals disable "Number of open incidents" --yes
```

KPI Signals applies process behaviour charts to an indicator, or to one element of one of its breakdowns.
`summary` lists the indicators it watches with their active configurations, open signals and how many
of the `pa.xmr.processes.limit` configurations are used. `list` reads signals (`--state open`, the
default, `closed` or `all`; `--type short-run`, `long-run`, `outlier`, `manual-reset` or `anti-signal`;
`--from` and `--to` on the signal's first date). `show` adds the baseline, the configuration and each
dismissal or baseline reset with its note. `config` reads what the KPI Signals panel shows, or the
defaults it would start from for a KPI never configured.

`enable` switches watching on, or changes the baseline start, number of scores, trend and responsible
users; `disable` switches it off and keeps the configuration and past signals; `detect` checks an active
KPI now, as opening it in KPI Details does; `dismiss` and `reset-baseline` act on an open signal with
the reason. Each previews until `--yes`, writes through the KPI Signals API the panel uses
(`/api/now/pa/predictive`), then reads the result back and exits 1 when it does not match. When a KPI
would have nobody responsible, `enable` adds the signed-in user, as the panel's Make me responsible does.
These are data records, so no update set captures them.

## Legacy Performance Analytics widgets

```sh
jsn pawidgets list --type score --indicator "Number of open incidents"
jsn pawidgets show "Average resolution time"
jsn pawidgets usage --limit 100
jsn pawidgets audit
```

These are the Core UI widgets (`pa_widgets`) that responsive dashboards and
homepages show, apart from the Platform Analytics dashboards above. `show`
gives a widget's indicator, breakdowns, extra indicators
(`pa_widget_indicators`) and elements, the pages it sits on, and any migration
bridge row (`par_coreui_migration_bridge_component`) naming the Platform
Analytics component made from it. A widget sits on a page as a portal section
whose `sys_id` preference holds the widget's sys_id; `usage` says whether each
page is a dashboard tab (`pa_tabs`) or a homepage, and which dashboards hold the
tab, marking a link to a dashboard that is not on the instance. The widget's own
Dashboard count field is shown beside what jsn found, because the two can
disagree.

`audit` reads every widget and widget indicator row and names indicators and
breakdowns that are not on the instance, widgets with nothing to show, widgets
on no page, and widgets the platform's Migrate PA Widget action will not
migrate (Workbench and text widgets, treemap, funnel, pyramid, spider and
relative compare, previous period charts).

```sh
jsn pawidgets create --name "Open incidents by priority" --type breakdown \
  --indicator "Number of open incidents" --breakdown Priority \
  --expect-scope global --expect-update-set "PA widgets" --yes
jsn pawidgets update "Open incidents by priority" --visualization donut \
  --expect-scope global --expect-update-set "PA widgets" --yes
```

`create` and `update` write score, time series and breakdown widgets that show
one indicator. Without `--yes` they preview. The name must be unused, the
indicator must be on the instance, the breakdown must be one applied to that
indicator (so a name several breakdowns share still resolves), and the
visualization must be one the widget form offers for the type; any failure
writes nothing. A widget is an application file, so the write needs the scope
and update set it is captured in. `update` writes only the fields that change
and never the type, and refuses to change the indicator or breakdown of a widget
whose elements or extra indicators were chosen for them. Both read the row back.

```sh
jsn pawidgets migrate "Open incidents by priority" \
  --expect-scope global --expect-update-set "PA migration" --yes
```

`migrate` does what the platform's Migrate PA Widget list action does for one
widget: its condition, `SNC.MigrationServiceScriptable.migratePAWidget`, and
the re-save that puts the new visualization in the update set, in a background
script. The preview only reads, and refuses a widget the platform will not
migrate or one a migration bridge row already names a visualization for. The
platform has no undo for a widget migration; the legacy widget is left as it
is. The new `par_visualization` and its bridge row are read back.

## Outbound REST calls

```sh
jsn restmessage logs "Payroll API"
jsn restmessage logs "Payroll API" --status 5xx --limit 50
jsn restmessage logs <sys_id> --endpoint /employees --json
```

`logs` reads `sys_outbound_http_log`, newest first. A log row names the script that made the call,
not the REST message, so calls are matched by URL: it starts with the host of one of the endpoints
of the message and its methods, and contains the directory of one of them, the path up to its last
`/` before any `${variable}`. A call that `setEndpoint()` sent to another host or directory is not
found, and an endpoint whose host is a variable is listed as not matched. Basic logging, the
default, records no headers. Credential headers and query values are redacted and bodies are never
read. It is a read and works on read-only profiles.

## Core UI to Platform Analytics migration

```sh
jsn pamigration status
jsn pamigration status --limit 100 --json
```

`status` reads what the migration from Core UI dashboards, widgets and reports
to Platform Analytics has done, and changes nothing. It shows the properties
that switch the migration on and record a bulk run (a property that is not on
the instance is shown as absent, which reads as false), the summary the
Migration Center shows, counted as `global.MigrationStats` counts it, the
bridge rows for dashboards, components, dashboard elements and scheduled jobs,
newest first up to `--limit`, the Core UI ACLs a bulk activation turned off,
and how many Core UI dashboards (`pa_dashboards`) and PA widgets (`pa_widgets`)
no bridge row names yet. Every count is a Stats API aggregate.

## Plugins and their dependencies

```sh
jsn plugins show com.glide.ui.ng.amb
jsn plugins show com.snc.pa.premium --get data.inactive
jsn plugins show com.snc.pa.premium --json
jsn plugins compare com.snc.pa.premium --source pdi --target vendor
jsn plugins install com.snc.pa.premium
jsn plugins install com.glide.web_service_aggregate --yes
jsn plugins rollback com.glide.web_service_aggregate
jsn plugins rollback com.glide.web_service_aggregate --yes
jsn plugins plans
jsn plugins plans auto-upgrade-1795233217607 --get data.failed
```

`show` reads `v_plugin` by plugin id (never its `sys_id`, which differs on some rows) and walks
`requires` one level per query until every dependency is read, up to 50 levels and 2000 plugins;
a tree cut short says so and is marked incomplete. A plugin required more than once is read once,
and a cycle (including a plugin that requires itself) is named, not followed. `inactive` lists
the dependencies that are not active. A required id `v_plugin` does not list is reported as not
listed, with its state unknown, never as missing or not installed; the plugin id you name must be
listed, or `show` fails with not found. `compare <id>` narrows `jsn plugins compare` to the plugin
and the tree read on `--source`. Both are reads and work on read-only profiles.

`install` is a mutation. Without `--yes` it reads each tree and lists the inactive plugins
activation would pull in, required plugins first, and sends nothing. Several ids preview one
merged plan. `--yes` activates one plugin through `POST /api/sn_cicd/plugin/<id>/activate`
(admin or `sn_cicd.sys_ci_automation`), waits on its tracker (`--timeout`, `--poll-interval`),
and reads every plugin it listed back from `v_plugin`; only all of them active is success. An
active plugin, a blocked or unreadable install block, an incomplete tree, or more than one id is refused before
anything is sent. A wait that ends first keeps the tracker and exits 1; nothing is resent. A
request that times out, drops or gets a 5xx is reported as possibly started, never as rejected.

`rollback` is a mutation that deletes what an activation created. Without `--yes` it reads the
plugin from `v_plugin`, its newest rollback context (`sys_rollback_context`, type `plugin`,
`to_version` the plugin id), the plugins that context activated (its `sys_plugins` inserts), the
active plugins whose `requires` names it or one of those, and the row operations the context recorded, counted by
table, and sends nothing. `--yes` sends `POST /api/sn_cicd/plugin/<id>/rollback`, waits on its
tracker, and reads the plugin and the context back: success is the context reading `rolled_back`
and every plugin it activated inactive (after an upgrade's rollback, the plugin active at its
earlier version). Refused before anything is sent: an inactive plugin, one without rollback
support, no recorded context (plugin contexts expire after 15 days by default), a context that is
not the newest recorded plugin context (the platform rolls back only that one), or an active plugin
that requires it, or a plugin activated with it, and was not activated in the same context. Undoing a rollback means activating
the plugin again.

`plans` lists the batch install plans the platform records in `sys_batch_install_plan`, newest
first (`--limit`, default 20). `plans <name or sys_id>` shows one plan with its items from
`sys_batch_install_item`, joined on the plan's raw `sys_id`: each item's type, version, state and
the reason it failed. `failed` lists the failed and invalid items. Up to 1000 items are read; a
longer plan is marked incomplete. It is a read and works on read-only profiles.

## Catalog client scripts

```sh
jsn catalogscripts create --name "Clear asset tag" --item "Standard Laptop" --type onChange --variable request_type --ui-type all --script-file onchange.js
jsn catalogscripts update "Clear asset tag" --variable asset_tag
```

`catalogscripts create` and `update` take `--name`, `--item` or `--variable-set`
(a name, internal name or sys_id; each sets Applies to), `--type`
(`onLoad`, `onChange`, `onSubmit`), `--variable`, `--ui-type` (`all`, `desktop`,
`mobile`, stored as 10, 0, 1) and `--script-file`. `--variable` is for onChange
scripts and takes a variable name or a literal 32-character sys_id on the item,
on a variable set attached to it, or on the set; it is stored as `IO:<sys_id>`.
On `create`, `--variable` implies `--type onChange` when `--type` is omitted; an
explicit incompatible type is refused before writing. On `update`, the current
type is preserved unless `--type` is supplied, so a script whose current type is
incompatible needs an explicit `--type onChange`. The variable must belong to the
selected item or variable set, and an ambiguous name is refused. The Table API
drops `cat_variable`, so a write that sets it runs as a background script, then
reads the row back and exits 1 if any field did not land. Every variable and
target is resolved before the write; nothing is written when one fails.

## Choose output

Use the default terminal view for people, `--csv` or `--tsv` for flat rows, and `--json` when scripts need pagination, context, or errors. CSV/TSV do not fetch more pages or preserve both reference IDs and labels. Pagination notices go to stderr only when more results are explicitly known; silence does not prove completeness. Warnings, such as a column ServiceNow did not return, go to stderr as well. An empty list prints its header row when the command names its columns; otherwise, as with `--columns '*'`, it prints nothing. JSON retains reference objects only if the command has not already flattened them. See [output details](https://jsn.jace.pro/docs/output/).

## Slow patterns

```sh
jsn perf slow --limit 10
jsn perf slow --type scripts --order-by count --since 2026-11-01
jsn perf slow show <sys_id> --json
```

`perf slow` reads the platform's Slow Pattern logs (`sys_pattern` and its
subclasses for queries, scripts, transactions, events, mutexes and cache
builds), ranked by total time, run count or average time. `show` finds the
record's class itself and prints the full SQL and the stack trace that issued
it. Both are read-only Table API reads and need read access to those tables,
usually admin. `average` is in milliseconds and `total` is a duration; first
and last seen times are UTC, and `--since` compares with them in UTC.
`executable_sql` and `url` can hold literal values from live requests. An empty
or ACL-filtered list does not prove nothing is slow. `--limit` (1–200) and
`--offset` page the list; JSON has `pagination.has_more` from one-row lookahead.

```sh
jsn perf explain <sys_id> --yes
jsn perf suggest-index <sys_id> --yes
```

`perf explain` runs the platform's Explain Plan UI action
(`GlideAQueryExplanation.explainPlan`) through a background script, then reads
the plan rows back from `plan_execution` and its engine subclasses. It is a
write — it creates plan rows — so a read-only profile refuses it and it asks for
confirmation (or `--yes`). `perf suggest-index` does the same through
`SNC.IndexSuggestionAPI` and reads the `sys_index_suggestion` record back; it
creates a suggestion, never an index, and the API is MySQL-only. A status that
asks for fresh statistics, an engine that is not enabled, and a run that wrote
no readable rows are all failures carrying the platform's message. Both commands
are implemented from the platform's UI actions but have not been verified
against a live instance yet.

## ATF results

```sh
jsn atf results <result_sys_id>
jsn atf results <suite_result_sys_id> --json
jsn atf results <result_sys_id> --logs
jsn atf steps "<test name>" --full
jsn atf create --data-file login-test.json --dry-run
jsn atf steps "<test name>" --full --json > copy.json && jsn atf create --data-file copy.json --name "<new name>" --suite "<suite>"
jsn atf suites create "Smoke" --test "<test name>" --test <test_sys_id> --dry-run
```

`atf run` and `run-suite` wait for the result by default and exit 1 when the
run failed, errored or was canceled. A 403 from the CICD API stops before
anything runs and names the role it needs: admin or
`sn_cicd.sys_ci_automation`.

`atf results` takes the id `atf run` or `run-suite` printed, or a
`sys_atf_test_result` or `sys_atf_test_suite_result` sys_id. A test result
lists every step from `sys_atf_test_result_step` in order with its status and,
under each failed step, the assertion and error lines from its output. A suite
result lists its failed and errored tests with only their failed steps, and
the sys_ids of failed child suites to pass to `atf results` in turn.
`--logs` adds the run's log lines (`sys_atf_test_result_item`). A failed
step's output is kept whole in JSON; other text is cut at 16 KB with
`output_length` and `truncated`. Reads stop at 200 steps, 50 failed tests, 50 failed child suites
and 200 log lines, and say when more exist. All reads are read-only and joined on
raw sys_ids.

`atf steps` lists what a test does: its `sys_atf_step` rows in order, each with
the inputs set on it from `sys_variable_value`, named by the input's element.
A script input shows its first 20 lines; `--full` shows it whole. A name must
match one test exactly; a shared name is refused with each sys_id.

`atf create` makes a test from JSON in the same shape: a name and a list of
steps, each a step config (sys_id or exact name) with its inputs by name. An
input written `{"file": "check.js"}` is read from that file, relative to the
definition, which suits a server script step. The output of
`atf steps --full --json` is accepted as it is, so `--name` copies a test; an
input that names an earlier step of the source test by sys_id, as
`steps('<sys_id>')` does, is pointed at the new step. Before
anything is written it refuses a test name already in use, an unknown or shared
step config name, an input the config does not have and a mandatory input with
no default left out; `--dry-run` stops there. The test, its steps (numbered in
the order given) and their inputs are written in the selected scope and update
set, as the step form saves them, and then read back; `--suite` also adds it to
a suite. A step config can write its own step description in place of the one
given; the summary says for which steps, and `replaced_descriptions` lists them.
A failure part way reports the test and the steps it made, and exits 1.

`atf suites create <name>` makes a `sys_atf_test_suite` and adds each `--test`
(sys_id or exact name) to it in the order given, as member rows with order 100,
200 and so on. It refuses a suite name already in use, a test it cannot find or
that two tests share, and the same test given twice, with nothing written;
`--dry-run` stops there. The suite is written in the selected scope and update
set and read back with its members. A failure part way reports the suite and
the tests it added, and exits 1.

## Work safely

Use `jsn auth modify <profile> --read-only` to block instance writes. ServiceNow roles and ACLs still decide what you can access. Help and discovery may show a compact command list for the connected account; this is not an access grant or an exhaustive capability check.

Writes are not universally dry-run operations or confirmation prompts. Inspect each command's help, target profile, scope, and update set before changing anything. Use `--yes` or `--force` only for an approved operation; `--force` also approves a write into Global + Default. See [safety guidance](https://jsn.jace.pro/docs/safety/).

A customization write (a script, business rule, table or other application file) names where it lands with `--expect-scope` and `--expect-update-set`. When another scope or update set is selected, the write selects the named pair first, the way `jsn updatesets set` does, verifies it again and leaves it selected; it says so on stderr and in `context.mutation.diagnostics`, with the command that selects the previous set again. The switch comes before the command's own checks, so a preview or a write the command then refuses can leave the pair selected. A pair whose update set belongs to another application, is not in progress, or is Global + Default is refused before anything is switched, and a selection jsn cannot read is refused as before.

A create or update prints the record's id and name, the fields you set or that changed, the update set and any warnings. Add `--full` for the whole record; `--get` and `--out` always read all of it. See [what a write prints](https://jsn.jace.pro/docs/output/).

To run a command as another user, add `--impersonate <user_name or sys_id>`: `jsn records list --table incident --impersonate abel.tuter` shows what that user sees. It needs the admin or impersonator role and runs on a private session that is switched back and logged out afterwards. A record write as that user asks first in a terminal; elsewhere it runs only with `--impersonate-writes`, once your user has approved it, and the usual write guards still apply. Customization writes, `eval` and `rest` writes are refused under `--impersonate`.

## Elevated roles

ServiceNow holds `security_admin` and similar roles back until you elevate in your session. JSN reuses one session across commands, so it can do that too:

```bash
jsn elevate list                      # the roles you can elevate to, and which are on
jsn elevate enable security_admin     # asks first; --yes after your user approves
jsn elevate disable                   # turn every elevated role off
```

Every command on the profile is elevated, in any terminal, until `disable` or until the kept session lapses, at most ten minutes after `enable`. A browser-session (gck) profile shares its browser's elevation, until `disable` or that session ends. `enable` refuses a profile whose session ends with each command (environment credentials, a supplied token, Bitwarden, an MFA sign-in). Elevation does not skip JSN's write guards.

To hold a role for one command only, add `--elevate <role>` to it: `jsn acls create --data <json> --elevate security_admin`. JSN elevates the profile's session, runs the command, then turns the role off again, also when the command fails or is interrupted, and says so on stderr. A role that was already on stays on. It asks first, as `enable` does; elsewhere it runs only with `--elevate-yes`, once your user has approved. It works for a profile whose session ends with each command, but not for a supplied token or OAuth with `JSN_ALWAYS_WARM_SESSION=0`, which send their requests without the session. Other commands on the same profile hold the role too while this one runs.

## AI agents

Inspect the bundled skill with `jsn skill show`, then use `jsn skill install` to select your agent or `jsn skill install --target hermes` for Hermes. Reinstall after upgrading JSN; reinstalling replaces recorded copies, including local edits. See [agent installation](https://jsn.jace.pro/docs/agents/). Clients without a shell tool can run the local stdio server with `jsn mcp --profile <name>`; see [local MCP](https://jsn.jace.pro/docs/mcp/).

## Local prompt experiment

From the repository root, run `node cli/scripts/prompt-demo.mjs` in a terminal.
It uses synthetic servers only. Nothing connects to ServiceNow or changes profiles.
Type to filter, use arrows to move and Enter to select. Down past the last loaded
server fetches another page. Escape cancels. Ctrl+C or Ctrl+D exits the prompt.
The forms menu includes masked input, confirmation and a checklist. The editor
menu uses your `$VISUAL` or `$EDITOR`, falling back to `vi`.

From `cli/`, `npm ci` installs lint and test dependencies without Inquirer.
Run `npm run test:pty` for the Linux Python 3 PTY checks. `npm test` also collects
them. Mutation tooling is not part of normal installs. `npm run test:mutation`
fetches pinned Stryker 10.1.1 on demand and uses `stryker.config.json`, retaining
the offline mutation-safety tests. Its execution is separate from normal tests.

## Go deeper

- [CLI guide and feature workflows](https://jsn.jace.pro/docs/cli-guide/)
- [Documentation search and local hosting](https://jsn.jace.pro/docs/install/)
- [Feature library](https://jsn.jace.pro/#features)
- [Development and contributing](https://github.com/jacebenson/jsn#development-and-contributing)
- [MIT license](https://github.com/jacebenson/jsn/blob/main/LICENSE)
