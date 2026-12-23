# JSN documentation sources

This directory is the single documentation source boundary. Rails publishes only
the guides allowlisted in `site/config/guides.json` at `/docs/<key>/` and the
feature references named by `site/data/showcase-data.json` on their feature page.

## Published guides

- [Install](guides/install.md), [connect an instance](guides/setup.md),
  [safety and mutations](guides/safety.md), [security and IT approval](guides/security.md),
  [output](guides/output.md)
- [Agent usage](guides/agents.md), [Local MCP server](guides/mcp.md),
  [CLI guide](guides/cli-guide.md), [CLI extensions](guides/extensions.md)
- [SDK and JSN development](guides/sdk-development.md)
- [Workflow preferences](guides/preferences.md)
- [Flows](guides/flows.md), [records](guides/records.md),
  [update sets](guides/updatesets.md), [MID Server](guides/midservers.md), [Discovery](guides/discovery.md),
  [Store applications](guides/store.md), [app packages](guides/app-packages.md)

## Feature references

- [Read-only upgrade preparation](features/servicenow-upgrade-preparation.md), rendered on
  `/features/servicenow-upgrade-preparation/`.

- [ServiceNow code search](features/servicenow-code-search-cli.md) — rendered on
  `/features/servicenow-code-search-cli/` in a default-closed details section.

## Source-only material

- [Architecture and decisions](maintainers/architecture.md)
- [Testing and parity reports](maintainers/testing.md)
- [Feature video brand](maintainers/feature-videos.md)
- [Release maintenance](maintainers/releases.md)

Maintainer documents are retained for contributors. They are not published as app
routes; there is no catch-all Markdown route. Old public guide and legacy URLs
redirect to the surviving page, section, or immutable archived artifact through
`site/config/legacy-guide-urls.json`.

Website data and public assets remain under `site/data/` and `site/static/`.
The ServiceNow corpus reader at `/documentation` is separate from these guides.
