---
title: ServiceNow code search reference
---

Use `jsn codesearch search <term>` for literal, read-only code search across ServiceNow artifacts.
Flow internals are not code artifacts. Use `jsn flows search <term>` instead.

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

The backend sends only read-only `query { GlideRecord_Query { ... } }`
requests to `POST /api/now/graphql` through the normal authenticated SDK.
jsn does not fall back to the old `sn_codesearch` search endpoint, run eval,
download Flows, or write instance configuration. Cookie/session bootstrap and
OAuth refresh keep the SDK's normal behavior. Read-only profiles can use this command.

Flow internals need **`jsn flows search`** separately. Searching
`sys_variable_value.value` searches that table only. It does not decode Flow
definitions or claim to exhaust them.

### Catalog and instance configuration

`cli/src/codesearch-catalog.js` is the explicit table and field catalog. Its historical
baseline is [Jace Benson's public issue #91](https://github.com/arnoudkooi/SN-Utils/issues/91),
not the SN Utils extension's maintained index. It covers scripts, dictionary
qualifiers and defaults, UI XML/HTML, portal widgets, email, transforms, variables,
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
corrected to `programmatic_content`. Script includes include `description`, and
widgets include CSS. jsn deliberately does not copy the historical active-only
filters: inactive source can still be relevant. jsn makes no universal table-schema
claim; plugins, releases, and permissions vary.

jsn checks fields as it reads them. An explicit `Cannot query field` validation
error lets the search continue with the remaining
fields, but jsn records the original requested fields and `unsupportedFields` and
keeps that table's report **partial**. Unknown tables are **unsupported**. A field
object missing from a row stops that table. A null field object (a protected
script, or a field that is not a column) is never treated as an empty searchable
field: jsn searches the record's other fields, counts the records and names the
fields in `unreadable` and `unreadableFields` in the table's `data.coverage` entry,
keeps the table **partial**, and moves on to the next record.
An ordinary present `{value: null}` is an empty value. Access denials stop the
command; jsn never misreports them as absent schema. jsn sees a field
that is not a column only when the table returns rows. It does not guess a static
dictionary or ancestry model.

The command also reads `sn_codesearch_table` for the selected
`search_group.name` and layers its `search_fields` and `additional_filter` over
the catalog. `--search-group` is still accepted (default
`sn_devstudio.Studio Search Group`). It selects the **configuration overlay**, not
a replacement search engine. You can select a configured custom table with
`--table`. Multiple configured filters for a table form alternative `NQ` branches;
each branch keeps the term and explicit scope restriction. Missing or unreadable
configuration is disclosed as partial, so jsn never labels curated-only results
complete. The configuration read is capped at 1000 entries; overflow is partial.
jsn refuses configured script expressions or ordering/control directives for
that source. It does not execute or silently drop them. A terminal `^EQ` is normalized.

### Requests

Each GraphQL request searches up to ten tables, and at most four requests run at
once. When a request fails, jsn splits it and retries until the table that fails
it is alone: it splits in halves, or goes straight to single tables when the
request took over 20 seconds, ran out of execution time, or was rate limited.
Those tables stay single for later pages. A table that fails alone is reported
under `coverage`; the tables that shared its request are still searched. After
three single tables are slow, or three requests are rate limited, jsn starts
nothing more and marks each table not read to the end. `--table` keeps the ordinary
request timeout. jsn requests the first page of every table before a small
`--limit` can end the search.
A request jsn stops waiting for may still be running on the instance. An access
denial still ends the command.

### Limits and coverage

The compatible row shape stays under `data.records`:
`table, name, field, lines, matches, context, sys_id`. There is one row per
matching record and field. `count` and `fieldCount` count rows. `recordCount`
counts distinct matching source records. `matchCount` counts literal,
case-insensitive, non-overlapping occurrences, not context lines. `lines` contains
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
in the searched population. It is not proof that inaccessible artifacts do not exist.

| Option | Default | Meaning |
| --- | --- | --- |
| `--limit`, `-l` | 100 | Maximum matching records (not field rows) |
| `--include-ux` | false | Also search the UI Builder page tables in a whole-catalog search |
| `--page-size` | 250 | Requested offset window; maximum 1000 |
| `--max-pages` | 20 | Pages per table; maximum 1000 |
| `--max-requests` | 1000 | Data requests including configuration and retries; maximum 10000 |

The request count measures SDK data calls. It does not include extra HTTP
requests for normal SDK authentication, session bootstrap, or recovery. Those
keep their existing SDK bounds and timeout behavior.

Windows advance by the **requested page size**, never by the returned count.
Short pages do not prove completion. An empty page proves the visible, stable
query is exhausted. IDs must be present, unique, and strictly increasing
under `ORDERBYsys_id`. Duplicate or reversed IDs make the table partial.
The result is not a transactional snapshot: concurrent edits and deletes, and
ACL-hidden records, remain provider visibility limits. jsn does not fabricate a
provider total or claim ACL-independent completeness.

`status` is `complete` only when every selected table was exhausted without gaps
or unsupported fields, and configuration was readable. jsn reports limits,
malformed responses, transport and provider errors, omitted fields, and unstable
pagination under `coverage` with fetched counts, page counts, and reasons.
All-unsupported searches report `unsupported`; mixed supported/unsupported
searches report `partial`. Partial and unsupported reports are successful
envelopes with explicit states. Authentication and authorization failures are
nonzero command errors. jsn checks GraphQL `errors` inside successful HTTP/result
envelopes explicitly. Reaching the record limit counts as partial, even if the
final returned record happened to be the last match. Records come back in catalog
order, so a limit drops matches from later tables first. A later table that was
searched and had no matches stays `complete`.

`--scope` always restricts results. `--no-all-scopes` requires an explicit
`--scope` instead of silently using an unknown current application. Table and
field names must be identifiers. Terms are literal, not regex or encoded queries.
jsn rejects carets, newlines, NUL, and `javascript:` before transport because
encoded queries have no reliable literal escape for those controls. jsn
JSON-escapes quotes and backslashes inside the GraphQL query string.

### Verification

Offline injected-transport tests and a local authenticated HTTP fixture cover
paging, budgets, schema and access failures, configured custom fields and filters,
read-only profiles, literal safety, occurrence counts, and every format and extraction:

```sh
cd cli
node --test test/codesearch.test.js
cd ..
npm test
npm run lint
```

The following image shows verbatim stdout from that authenticated offline
fixture test. It is not live-instance evidence.

![Offline fixture terminal output](../../static/images/codesearch-graphql-offline-fixture.png)

The implementation worker does not run instance probes. Live acceptance should
compare the same fields, term, and scope against independently paginated Table API
reads, including the final empty GraphQL window. The operator's existing evidence
shows why short pages cannot end paging and why `description` must be
included when comparing script includes. Those earlier probes are protocol
evidence, not proof that every table or this final revision passed live.