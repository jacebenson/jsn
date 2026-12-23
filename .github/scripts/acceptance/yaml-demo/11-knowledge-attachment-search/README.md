# Suite 11 — knowledge article + attachment + GraphQL

Small deterministic live scenario for one owned `kb_knowledge` article, one
attachment upload/list/download, a read-only GraphQL `GlideRecord_Query`
readback of the persisted article/content, and a read-only code-search
availability check.

## Run

```sh
node .github/scripts/acceptance/yaml-demo/run.mjs \
  .github/scripts/acceptance/yaml-demo/11-knowledge-attachment-search/scenario.yaml --validate

node .github/scripts/acceptance/yaml-demo/run.mjs \
  .github/scripts/acceptance/yaml-demo/11-knowledge-attachment-search/scenario.yaml \
  --profile dev366743 \
  --expect-instance https://dev366743.service-now.com
```

Live-passed on `dev366743` (`admin`) with 22 CLI calls and 9 cleanup steps:
article create/readback, attachment upload/list/download, GraphQL readback,
code-search completeness smoke, and full cleanup + context verification.
The deterministic attachment asset is 78 bytes with sha256
`57d90936e0f2d88f6a0aab3e526072ef4ad668e20e05d8c0c4b641fa585c6295`.

The `attachments replace` step, the upload checks and the `attachments delete`
cleanup were added later. The whole scenario, with them, passed on a second
instance on 20 December 2026.

Attachment steps target the owned article by its saved `sys_id`, because article
numbers are not unique on an instance and a duplicated number makes the CLI
correctly refuse ambiguous number lookups.

## Blocked prerequisite: Knowledge API (`sn_km_api`)

`jsn knowledge search` and `jsn knowledge show` were live-probed on
`dev366743` and both refuse with exit 1, `code: "api_error"`:

```text
The Knowledge API (sn_km_api) is not installed or enabled on this instance.
```

The CLI intentionally does not fall back to direct `kb_knowledge` table reads
for that API proof. These two commands are therefore **not** included as
passing steps in `scenario.yaml`; the article persistence is proven through
`records` readback and the GraphQL query instead. On an instance with
`sn_km_api` enabled, add the knowledge search/show steps separately rather
than treating the table read as Knowledge API proof.

## Codesearch note

`sn_codesearch_table` configuration is present and complete on `dev366743`
(55 curated/config tables, status `complete`), so the scenario includes a
read-only `codesearch search ${run.name}` availability smoke expecting no
match. The curated code-search catalog does **not** include `kb_knowledge`, so
this is not article-text search proof. On an instance without that
configuration, that single step is the optional/blocked code-search
prerequisite.

## Cleanup observations

Creation of a `kb_knowledge` article through the Table API also creates a
`kb_knowledge_summary` row (and a `kb_version` row that the platform cascades
away on article delete). The summary row is not cascaded by `records delete`
on `kb_knowledge`, so the scenario saves its sys_id and deletes it explicitly,
then verifies article, summary, and attachment absence and restores/verifies
the original scopes-current context. Runner-managed `data_file`/`file` temp
paths are removed in the runner's `finally` cleanup.
