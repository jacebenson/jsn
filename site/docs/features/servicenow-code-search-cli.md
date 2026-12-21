---
title: ServiceNow code search reference
---

Use `jsn codesearch search <term>` for literal, read-only code search across ServiceNow artifacts.
Flow internals are not code artifacts: use `jsn flows search <term>` instead.

```sh
jsn codesearch search GlideAjax --limit 5
jsn codesearch search approval --scope x_my_app --limit 5
jsn codesearch search Abstract --table sys_script_include --limit 2000 --json
jsn codesearch search my_element_id --include-ux
```

## How the search works

```sh
jsn codesearch search GlideAjax
jsn codesearch search Abstract --table sys_script_include --limit 2000 --json
jsn codesearch search current --table sys_script --scope x_my_app --max-pages 40
jsn codesearch search script --table sys_variable_value --get data.coverage
```

The backend is exclusively read-only `query { GlideRecord_Query { ... } }`
requests sent with `POST /api/now/graphql` through the normal authenticated SDK.
There is no old `sn_codesearch` search endpoint fallback, eval, Flow download,
or instance configuration write. Cookie/session bootstrap and OAuth refresh
retain the SDK's normal behavior. Read-only profiles can use this command.

Flow internals require **`jsn flows search`** separately. Searching
`sys_variable_value.value` searches that table only; it does not decode or claim
to exhaust Flow definitions.

### Catalog and instance configuration

`cli/src/codesearch-catalog.js` is the explicit table/field catalog. Its historical
baseline is [Jace Benson's public issue #91](https://github.com/arnoudkooi/SN-Utils/issues/91),
not the SN Utils extension's maintained index. It covers scripts, dictionary
qualifiers/defaults, UI XML/HTML, portal widgets, email, transforms, variables,
legacy workflow definitions, workspace and UI Builder code (client scripts, script
includes, data broker transforms, scriptlets and GraphQL brokers, screen and route
conditions, composite data sources, sitemap scripts, custom component bundles,
widgets and widget actions, diagnostic rules, declarative actions), the JSON that
holds UI Builder pages (macroponent composition, data, props, events, state and
layout; screen configuration and event mappings; component and controller
presets), GraphQL resolvers and remote table scripts.

The four UI Builder page tables (`sys_ux_macroponent`, `sys_ux_screen`,
`sys_ux_component_preset`, `sys_ux_controller_preset`) hold large JSON columns
that are slow to scan, so a whole-catalog search leaves them out unless
`--include-ux` is given, and says so in one line and in `data.skipped`.
`--table` with one of them searches it on its own. The historical `programmitc_content` typo is
corrected to `programmatic_content`; script includes include `description`, and
widgets include CSS. Historical active-only filters are deliberately not copied:
inactive source can still be relevant. There is no universal table-schema claim;
plugins, releases and permissions vary.

Fields are checked as they are read. An explicit `Cannot query field` validation
error permits searching the remaining
fields, but records the original requested fields and `unsupportedFields` and
keeps that table/report **partial**. Unknown tables are **unsupported**. A field
object missing from a row stops that table. A null field object (a protected
script, or a field that is not a column) is never an empty searchable field: the
record's other fields are searched, `unreadable` and `unreadableFields` in the
table's `data.coverage` entry count the records and name the fields, the
table stays **partial**, and the search goes on to the next record.
An ordinary present `{value: null}` is an empty value. Access denials abort the
command instead of being misrepresented as absent schema. A field
that is not a column is seen only when the table returns rows. No static
dictionary/ancestry model is guessed.

The command also reads `sn_codesearch_table` for the selected
`search_group.name`, layering its `search_fields` and `additional_filter` over
the catalog. `--search-group` remains accepted (default
`sn_devstudio.Studio Search Group`); it selects the **configuration overlay**, not
a replacement search engine. A configured custom table can be selected with
`--table`. Multiple configured filters for a table form alternative `NQ` branches;
each branch retains the term and explicit scope restriction. Missing/unreadable
configuration is disclosed as partial, so curated-only results are never labeled
complete. The configuration read is bounded to 1000 entries; overflow is partial.
Configured script expressions or ordering/control directives are refused for
that source, not executed or silently dropped. A terminal `^EQ` is normalized.

### Requests

Each GraphQL request searches up to ten tables, and at most four requests run at
once. A request that fails is split and retried until the table that fails it is
alone: in halves, or straight to single tables when it took over 20 seconds, ran
out of execution time or was rate limited; those tables stay single for later
pages. A table that fails alone is reported
under `coverage`; the tables that shared its request are still searched. After
three single tables are slow, or three requests are rate limited, nothing more is
started and each table not read to the end says so. `--table` keeps the ordinary
request timeout. The first page of every table is requested before a small
`--limit` can end the search.
A request jsn stops waiting for may still be running on the instance. An access
denial ends the command as before.

### Limits and coverage

The compatible row shape stays under `data.records`:
`table, name, field, lines, matches, context, sys_id`. There is one row per
matching record/field. `count` and `fieldCount` are row counts; `recordCount`
is distinct matching source records, and `matchCount` counts literal,
case-insensitive non-overlapping occurrences, not context lines. `lines` contains
only matching 1-based line numbers. The first matching line is a compact excerpt
(240 characters; a longer line, as in a minified bundle, shows the 240 characters
from a little before the match, marked with `...`); full source is not returned by the command.

A field whose value parses as a JSON object or array also gets `paths`: one
`{path, context}` entry for each key or value that holds the term, such as
`composition[3].elementId` or `data[0].definition.id`, with the excerpt of that
value. `context` is then the first path and its value. A key whose value is a
multi-line string shows its first line. `paths` keeps the first 50 per field and
`pathCount` counts them all; styled output lists the first ten. A field that does not parse,
or whose term matches only across JSON punctuation, keeps the line excerpt.
Custom component bundles (`sys_ux_lib_source_script`) come back whole when they
match, so that table is read ten matching records a page: with the default `--max-pages`
it stops at 200 matching bundles and says `page budget` under `coverage`.

JSON, CSV, Markdown, styled, quiet, auto, and `--get` use the existing output
controller. `_formatted` is non-enumerable and is not part of machine data.
Styled output includes counts, coverage warnings, and the separate Flow-search
hint. CSV retains the established flat row schema, with `paths` as JSON text on rows that have it; use JSON or `--get data.coverage`
for detailed completeness evidence. Empty output means no **visible** matches
in the searched population, not proof that inaccessible artifacts do not exist.

| Option | Default | Meaning |
| --- | --- | --- |
| `--limit`, `-l` | 100 | Maximum matching records (not field rows) |
| `--include-ux` | false | Also search the UI Builder page tables in a whole-catalog search |
| `--page-size` | 250 | Requested offset window; maximum 1000 |
| `--max-pages` | 20 | Pages per table; maximum 1000 |
| `--max-requests` | 1000 | Data requests including configuration and retries; maximum 10000 |

The request count measures SDK data calls, not extra HTTP requests for normal
SDK authentication, session bootstrap or recovery. Those keep their existing
SDK bounds and timeout behavior.

Windows advance by the **requested page size**, never by returned count.
Short pages do not establish completion. An empty page establishes exhaustion
of the visible, stable query. IDs must be present, unique and strictly increasing
under `ORDERBYsys_id`; duplicates or reversed IDs make the table partial.
The result is not a transactional snapshot: concurrent edits/deletes and
ACL-hidden records remain provider visibility limits. There is no fabricated
provider total or claim of ACL-independent completeness.

`status` is `complete` only when every selected table exhausted without gaps or
unsupported fields and configuration was readable. Limits, malformed responses,
transport/provider errors, omitted fields and unstable pagination are reported
under `coverage` with fetched counts, page counts and reasons. All-unsupported
searches report `unsupported`; mixed supported/unsupported searches report
`partial`. Partial/unsupported reports are successful envelopes with explicit
states; authentication/authorization failures are nonzero command errors.
GraphQL `errors` inside successful HTTP/result envelopes are checked explicitly.
Reaching the record limit is conservatively partial, even if the final returned
record happened to be the last match. Records are returned in catalog order, so a
limit drops the matches of later tables first; a later table that was searched
and had no matches stays `complete`.

`--scope` always restricts results; `--no-all-scopes` requires explicit `--scope`
rather than silently using an unknown current application. Table/field names
must be identifiers. Terms are literal (not regex or encoded queries). Carets,
newlines, NUL and `javascript:` are rejected before transport because encoded
queries have no reliable literal escape for those controls. Quotes/backslashes
are JSON-escaped inside the GraphQL query string.

### Verification

Offline injected-transport tests and a local authenticated HTTP fixture exercise
paging, budgets, schema/access failures, configured custom fields/filters,
read-only profiles, literal safety, occurrence counts, every format and extraction:

```sh
cd cli
node --test test/codesearch.test.js
cd ..
npm test
npm run lint
```

The following image renders verbatim stdout from that authenticated offline
fixture test. It is not live-instance evidence.

![Offline fixture terminal output](../../static/images/codesearch-graphql-offline-fixture.png)

The implementation worker does not run instance probes. Live acceptance should
compare the same fields/term/scope against independently paginated Table API
reads, including the final empty GraphQL window. The operator's existing evidence
shows why short pages cannot terminate paging and why `description` must be
included when comparing script includes. Those earlier probes are protocol
evidence, not proof that every table or this final revision passed live.
