# JSN documentation website and API

The site is a public documentation service and JSN feature/video library.
Visitors search and read without downloading an index or creating an account.
The SQLite documentation index stays on the server. Website accounts are only
for publishing administration and are separate from ServiceNow/CLI credentials.

## Local development

From the repository root, prepare site assets/data (no npm install in `docs/`):

```sh
npm --prefix cli ci
npm run docs
cd site
bin/bundle install
bin/rails db:prepare
bin/dev
```

Open http://localhost:3000/documentation. `bin/dev` runs the web server and a
separate daily sync worker. The first sync downloads a verified database snapshot from
`https://jsn.jace.pro/docs-index/manifest.json`, then checks the public
`https://github.com/ServiceNow/ServiceNowDocs.git` repository's `australia` branch.
If the revision matches, it skips cloning and indexing. If the snapshot is
unavailable or invalid, it clones GitHub and builds the FTS5 index instead. Search reports that preparation is in progress until
that initial build is published. Existing indexes remain searchable during later
builds. There is no account requirement for the public API or documentation.

Use `bin/bundle` to bypass the host's unconfigured Bundler shim. Current Node.js LTS, Git, Ruby 3.4, and the existing npm/gem dependencies
are required. No queue service or additional package dependencies were added.

## Sync and recovery

```sh
bin/rails docs:sync  # explicit sync; uses an OS lock to prevent overlapping runs
bin/docs-worker     # standalone scheduler if web and sync run separately
```

The worker checks after startup and at most once per 24 hours after success.
Failures retry after one hour. It runs only while this process/container runs;
this is not a machine-wide cron installation. `bin/serve` supervises web and
worker processes and forwards shutdown signals. `DOCS_SYNC_DISABLED=1 bin/dev`
runs only the web server. Sync output goes to process logs; a sanitized summary
is exposed at `/api/docs/status` and on the admin page. Detailed failures remain
in `storage/docs/status.json` and the worker logs.

The service owns `storage/docs/source`; never point it at a developer's checkout.
It fetches the upstream branch, then reuses `cli/src/commands/docs/ingest.js` and
`refresh.js`. First build omits semantic embeddings; searches use FTS5.
Subsequent revisions incrementally apply additions, edits and deletions to a
SQLite backup of the published index. Unchanged Git revisions skip rebuilding.
The staged database must be nonempty, have zero ingestion errors, and pass SQLite
and FTS integrity checks before an atomic rename publishes it. An interrupted or
failed build leaves the last good index in place. The next run retries safely.

Configuration:

- `DOCS_STORAGE_DIR`: persistent docs storage (default `site/storage/docs`).
- `DOCS_RELEASES`: comma-separated release families, newest first (for example
  `australia,brazil,zurich,yokohama,xanadu,store`). The first entry is the
  default served family. Every family except legacy `australia` stores its own index,
  `snapshots/` and `status.json` under `DOCS_STORAGE_DIR/releases/<family>/`;
  `australia` always keeps the original flat layout, even when it is not the
  default or is removed from the registry. Changing the default never moves or
  relabels existing corpora. The index's `meta.source_branch` identifies its
  family; missing identity is accepted only for legacy flat Australia indexes.
  Mismatched or unreadable identities fail instead of serving or republishing
  another family's corpus. Legacy build rows without a release also belong to
  Australia, not the configurable default. Per-family publication
  state lives in `DOCS_STORAGE_DIR/releases.json`. Removing a family from this
  list stops syncing it but does not delete its index, snapshots or archived
  state.
- `DOCS_SOURCE_URL`: public source clone URL (default ServiceNowDocs above).
- `DOCS_SOURCE_BRANCH`: release branch used when `DOCS_RELEASES` is not set
  (default `australia`). With a registry, each family's name is its branch.
- `NODE_BIN`: optional Node executable for the Rails sync task.
- `NODE`: optional Node executable for the shared search adapter.

The metadata database in `storage/development.sqlite3` (or production equivalent)
contains accounts and video links, not the documentation corpus. Back up both
storage areas. A clone plus published and staging indexes needs more disk space
than just one database.

## Public REST API

```text
GET /api/docs/search?q=GlideRecord&limit=20&offset=0
GET /api/docs/search?q=GlideRecord&bundle=api&release=brazil
GET /api/docs/document?path=some/path.md&release=brazil
GET /api/docs/123?revision=<revision-from-search>&release=brazil
GET /api/docs/status?release=brazil
GET /api/docs/releases
```

`release` selects a documentation family; omitting it serves the default
(first) family. Every response echoes the served `release` at the top level. An
unknown family is a 400 whose message lists the valid families, and a malformed
family name is also a 400 (never a 404). `GET /api/docs/releases` returns
`releases` entries with `release`, `default`, `state`, `revision`, `documents`,
`publishedAt` and `archivedAt`; archived families remain searchable and
downloadable. A missing state file returns an empty list.

Search returns `query`, `revision`, `total`, `count`, `limit`, `offset` and
`results` (ID, path, title, bundle, type, release, snippet). Read returns
`revision` and `document` including the Markdown `body`. Search text is plain
words, not executable FTS syntax; words are combined with AND. Queries are capped
at 200 characters/20 terms, pages at 50 results, offsets at 10000. Unknown docs
return 404, invalid search inputs 400, unavailable indexes 503, and a mismatched
revision on read 409. Paths are stable references; numeric IDs are scoped to an
index revision. Send the search revision when following an ID.

API responses may be cached for one minute. API traffic is limited to 120
requests per minute per client IP in process memory; browser search has its own
same-sized limit. Limits reset on restart and are per process. Configure a
reverse-proxy limit for a shared production-wide policy. No authentication token
is needed. The CLI uses these endpoints through `jsn docs search`, `show`, and `status`.
Use `JSN_DOCS_URL=http://localhost:3000` to test the local site. The production
default is `https://jsn.jace.pro`, which requires deploying this service.

## Administration and recordings

Public signup is disabled. Existing administrators can log in at `/login`.
Create an administrator from a terminal with hidden password input:

```sh
bin/rails admin:create
```

Passwords require 8–128 characters, use salted PBKDF2-HMAC-SHA256 via Ruby OpenSSL,
and browser sessions are revocable SQLite records with a 30-day lifetime.
Forms use Rails CSRF protection. No email/password recovery service is configured.
Login attempts are limited in memory. Existing ordinary accounts have no admin
access and no public registration route remains.

At `/admin`, review sync status and publish an HTTPS recording URL per feature.
Direct MP4/WebM links render a native video player; hosted watch-page URLs open at
the provider. Clear a URL to remove a video. The app does not upload video files.
Feature and documentation pages remain public. The feature catalog comes from
`site/data/showcases.js`, exported during asset preparation. Rails owns `/`,
`/features`, and allowlisted Markdown guides at `/docs/`. No static HTML
generator runs. See `site/docs/README.md` for the publication boundary and URL map.

## Tests

After preparing assets, from `site/`:

```sh
RAILS_ENV=test bin/rails db:prepare
bin/bundle exec ruby -Itest -e 'Dir["test/*_test.rb"].each { |f| require_relative f }'
node --test test/sync-docs.test.mjs
```

Tests cover public API/search/reads, input limits, revision mismatch, sanitized
Markdown, account/session security, video publishing, Markdown guides/legacy redirects, and
Git fixture additions/edits/deletions, unchanged revisions, and failed publication.

## snbench benchmark results

`/snbench` publishes Jace Benson's ServiceNow tool benchmark. Filter by tool,
model or track. A server-rendered SVG plots score against query-selected cost,
output tokens or agent seconds. The ranked agent table reports PASS@1 with n,
per-task cost, output tokens and turns. Resource totals sum attempts within task
before averaging tasks; the secondary aggregate table reports per-attempt means.
Efficiency means lowest reported USD per score point and does not validate prices.
The primary matrix always shows the 34-task snbench 0.1.0
inventory, grouped by category, with attempt counts, task pass rates and expandable
per-task cost, time and token means. Row totals are raw attempt counts across
explicitly labeled tracks, not agent scores. Column totals use task weighting.
Partial flags use the README's three-attempt example as a reference target because
result files do not declare planned replication counts. Follow a run for
individual attempt checks, seconds, tokens, cost, turns and shell execution counts.
Agent rows
are separate from oracle/nop controls and from other benchmark/task digests and
instance builds. Attempts are averaged within task, then tasks have equal weight.
Repeated runs contribute attempts to the same task. Fractional tasks passed is
the sum of those task means. Missing measurements are shown as unavailable.
Fixture setup failures remain in scores and total attempt time, but do not erase
agent-resource averages for other tasks. Token, cost, turn and agent-time metrics
exclude setup-failed attempts and expose task coverage; missing usage after an
agent ran remains unknown, not zero. Existing snapshots need no data rewrite.
The page has compact model-family and CLI filter rows. CLI pill borders use the
same colors as the chart markers, replacing the redundant legend.

From `site/`, after `bin/rails db:prepare`:

```sh
bin/rails 'snbench:import[/absolute/path/to/snbench/results]'
# Curated local sample, including a clearly labeled synthetic nop fixture:
bin/rails snbench:import
```

Imports are transactional per run and immutable by `run_id`. Identical retries
are no-ops; conflicting snapshots fail rather than overwrite published history.
No public ingestion endpoint or automatic seed is added. See
`test/fixtures/snbench/README.md` for sample provenance. Import measured results,
not synthetic test controls, for publication. No production deployment is part
of this feature.

## Deployment

Build from the repository root using `site/Dockerfile`. It includes the existing
Node ingester and starts `bin/serve` with the daily worker. Persist
`/app/site/storage` and set `SECRET_KEY_BASE`. The reverse proxy terminates TLS;
production Rails assumes HTTPS. Keep its public search/read endpoints available
without a proxy login wall. Hosting and proxy configuration are not changed by
this repository. The Docker image requires a separate deployment/build check.

Legacy snapshot registry routes (`/docs-index/*`, `/internal/docs-builds`) remain
for compatibility with earlier work and require a published snapshot manifest;
they are not prerequisites for the public search/read service. Release-aware
clients use `/docs-index/releases/<family>/manifest.json`, `/download` and
`/artifacts/<file>`; the legacy `/docs-index/manifest.json` and `/download` keep
serving the default family. An unknown family on a snapshot route is a 404, and
archived families stay downloadable. Snapshot publication still uses
`DOCS_PUBLISH_TOKEN`. The CLI release process remains independent from the Rails
service.

## Documentation presentation

The reader reuses the CLI's already-vendored Marked parser and DOMPurify (served
locally, without a CDN). A readable server-rendered fallback is enhanced with
GitHub-style Markdown tables, code coloring/copy controls, heading permalinks,
contents navigation, and local links between documents. `markdown.js` normalizes
known upstream HTML/Markdown block-boundary defects only for display and excludes
fenced/indented code. Stored Markdown and REST bodies remain original. Regression
fixtures use malformed source rather than editing the upstream documentation.

Run renderer compatibility tests with `node --test test/markdown.test.mjs`.

Search results prefer the upstream frontmatter `description`, cleaned of inline
Markdown and shortened at a sentence boundary when possible. Missing descriptions
fall back to the first prose paragraph, skipping headings, tables and code.
Results include `summary`, `summary_source` and `category`; original snippets and
Markdown remain available separately. Product/classification/path metadata supplies
the category rather than displaying an empty bundle/type separator.

## Staging and homepage introduction

This migration changes the image build, not any running application or hosting
configuration. Production deployment requires a separate approval. For an isolated
local preview without corpus syncing, run `site/bin/preview [PORT]` from any
directory. It uses your installed Ruby/bundle (optional `PREVIEW_RUBY`), stores
state under `site/tmp/preview`, and binds loopback. `site/bin/preview --test`
prepares an isolated test database and runs the complete Rails suite.
Markdown edits are visible on refresh without rebuilding or duplicating prose.

The homepage reserves the main video area for the introductory walkthrough.
Until footage has been recorded and edited, it deliberately says “Video coming
soon.” Its ten chapter descriptions follow the install/connect/update-set/build/
test/complete story. Admins can later publish the “Homepage introduction” URL;
MP4/WebM links become a native player, while watch-page links open the recording.

## Deployment change filters

Keep the Docker build context at repository root and Dockerfile at `site/Dockerfile`.
For Coolify automatic deployments, watch `site/**`, `site/docs/**`,
`cli/src/commands/docs/**`, `cli/package.json`, `cli/package-lock.json`, and
`site/scripts/build-docs-site.mjs`. Website CI uses the same application boundaries.
Coolify watch paths are application settings and must be set when this branch is deployed.

The Rails documentation adapter invokes `cli/src/commands/docs/index-worker.js`;
search SQL and summaries belong to that shared Node engine. The CLI can also
run its JSON-only HTTP adapter directly with `node cli/src/commands/docs/server.js`
from the repository root, using the same sync worker. Set `JSN_DOCS_HOST`,
`JSN_DOCS_PORT`, and optionally `JSN_DOCS_RELEASE` to configure it. The CLI browser
UI and `jsn docs --serve` have been removed; the Rails website remains independent.
The website owns its Marked and DOMPurify copies under
`site/app/assets/javascripts/vendor/`; its reader and guide renderer do not depend
on the removed CLI public directory.

## Container database bootstrap

Only an empty documentation storage directory uses the hosted snapshot. Existing
volumes retain their index. Daily updates continue to check GitHub; the hosted
snapshot never replaces that update source. A changed Git revision is applied
with the existing incremental refresh; download or sync failures leave the last
working database available. Custom Git sources skip the default hosted seed.
`DOCS_BOOTSTRAP_MANIFEST_URL` can point to a compatible snapshot mirror.

After each successful sync, the service publishes a consistent SQLite backup
under `storage/docs/snapshots/`. The public manifest and immutable compressed
artifacts contain only the documentation corpus, never website accounts or CLI
credentials. Checksums, compressed/uncompressed size bounds, SQLite schema,
integrity and source revision are verified before a seed is installed. The
primary hosted service can build from GitHub when no seed exists, so its initial
startup does not depend on downloading its own database successfully.
