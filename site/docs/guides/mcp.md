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
ServiceNow client. It pins the resolved profile, instance, read-only flag and AI
access at startup. Tool input is resolved through the CLI's own option map, so
aliases such as `--p`, `--i`, `--o` and `--select` cannot change those pinned
values or the output envelope. A post-parse check refuses a command if the
session still differs from the pinned session.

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
arguments. Keep stdout attached to the MCP transport. Startup failures are
written to stderr, never as a CLI envelope on the MCP stream.

## Tools

The server exposes three tools:

- `jsn_search` — find commands by task words or table. Each result's `args` can go
  to `jsn_execute` as it stands once its `<placeholders>` are filled in.
- `jsn_describe` — inspect one command path's parser-declared options,
  positionals, subcommands and safety metadata.
- `jsn_execute` — run one command with an argv array, for example
  `{"args":["incidents","list","--limit","5","--query","active=true"]}`.

`jsn_execute` never takes a shell string, and refuses `--yes` and `--force` in
tool input. The command runs through the same profile, read-only, AI-access, operation,
confirmation, scope/update-set, capture-context and validation guards as the
CLI.

## Approvals

Some commands refuse to run until a person approves them: a delete, for example,
or a customization in Global scope with the Default update set. When the client
declared the MCP `elicitation` capability (form mode), the server asks the person
through the client. The request shows the pinned profile and instance, what `jsn`
asks, and the exact command, with the `--yes` or `--force` it would run with.
Accepting runs that command once, with those arguments. The next call asks again.
Each question is put on its own: deleting a customization in Global + Default asks
about the update set, then about the delete.

A decline, a cancelled dialog, no answer within five minutes, or a client without
elicitation returns a structured `confirmation_required` refusal and changes no
record. Run the command in a terminal in that case. The scope and update set that
`--expect-scope` and `--expect-update-set` name may already be selected; the result
says so. If an approved command is cancelled or passes the deadline, its outcome is
unknown: check the target with a read before running it again. The profile, read-only,
AI-access, operation and scope/update-set guards run first and again on the
approved run, so an approval cannot pass a command they refuse.

The server relies on the client to show the request to a person. A client set up
to accept elicitation requests automatically, such as through a hook, approves on
that person's behalf.

A command that previews by default still only previews, so its write needs a
terminal. In Global + Default the update set question comes first even for a
preview. `--elevate`, `--impersonate` and the preview token of
`skipped-updates process` are not offered for approval either.

Host-file and unbounded operations stay in the CLI and are refused by MCP.
That includes attachment download/upload/replace, record and update-set import/export,
flow export, `logs follow`, `records watch`, `elevate enable`/`disable` and `--elevate`,
`document`, and MID Server commands. Configuration, authentication, local-index
and server commands are also outside the MCP surface. Ordinary bounded reads and
allowed record edits remain available.

## Privacy and limits

Only MCP protocol messages use stdout; diagnostics use stderr, and credentials
are not included in results. Records returned by a tool still leave the host
through the MCP client and can reach that client's model provider. Local MCP
avoids a Jace-hosted relay; it does not make the client's provider local.

Tool arguments and request lines are bounded, output is capped, and MCP
serializes requests over the single stdio connection with a bounded queue.
Commands run in a worker thread with a deadline (default 120 seconds,
`JSN_MCP_COMMAND_TIMEOUT_MS` to change it); a cancellation or stdin close
terminates the worker, so a background poller cannot outlive the request. The
process exits when the client closes stdin.

## Verification scope

The repository tests drive both the in-process MCP boundary and a real spawned
`jsn mcp` stdio client against a loopback fixture profile. They prove startup,
discovery, description, an allowed read, an exact intended edit request,
refusal paths with no record writes or host-file writes, approval requests that
are accepted, declined, cancelled and left unanswered, protocol framing,
oversized requests, a hanging-command deadline, malformed requests and
credential-free errors. Data is synthetic. A real ServiceNow acceptance run
needs a separately approved disposable target.
