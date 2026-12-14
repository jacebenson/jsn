---
title: Local MCP server
---

Run JSN over local stdio for an MCP client that can launch an executable but
does not give its model a shell tool.

## Install and configure

JSN must be installed for the same user, and the named profile must already be
configured with its credentials:

```bash
npm install -g @jacebenson/jsn
jsn setup
jsn mcp --profile work
```

`jsn mcp` has no HTTP listener, hosted relay, separate login, or separate
ServiceNow client. It pins the profile selected at startup; tool input cannot
switch profiles or instances.

VS Code's `mcp.json` (workspace `.vscode/mcp.json` or user profile) uses:

```json
{
  "servers": {
    "jsn": {
      "type": "stdio",
      "command": "jsn",
      "args": ["mcp", "--profile", "work"]
    }
  }
}
```

Other clients that accept a command plus arguments use the same command and
arguments. Keep stdout attached to the MCP transport; diagnostics go to stderr.

## Tools

The server exposes three tools:

- `jsn_search` — find commands by task words or table.
- `jsn_describe` — inspect one command path's parser-declared options,
  positionals, subcommands and safety metadata.
- `jsn_execute` — run one command with an argv array, for example
  `{"args":["incidents","list","--limit","5","--query","active=true"]}`.

`jsn_execute` never takes a shell string and never adds `--yes` or `--force`.
The command runs through the same profile, read-only, AI-access, operation,
confirmation, scope/update-set, capture-context and validation guards as the
CLI. A write that needs approval returns a structured
`confirmation_required` refusal instead of hanging or treating the tool call as
approval. Configuration, authentication and local-index commands are outside
the MCP surface.

## Privacy and limits

Only MCP protocol messages use stdout; diagnostics use stderr, and credentials
are not included in results. Records returned by a tool still leave the host
through the MCP client and can reach that client's model provider. Local MCP
avoids a Jace-hosted relay; it does not make the client's provider local.

Tool arguments are bounded, output is capped, and MCP serializes requests over
the single stdio connection. The process exits when the client closes stdin.

## Verification scope

The implementation's MCP-boundary tests use a fixture profile and loopback
HTTP fixture. They prove discovery, description, an allowed read, an exact
intended edit request, refusal paths with no record writes, protocol framing,
malformed requests and credential-free errors. A real ServiceNow acceptance run
needs a separately approved disposable target.
