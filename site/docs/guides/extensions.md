---
title: CLI extensions
---

Extend `jsn` with your own subcommands by placing an executable named `jsn-<name>` on your `PATH`. When you run `jsn <name> ...`, JSN dispatches to `jsn-<name>` if no built-in command has that name.

## Minimal example

Create an executable `jsn-hello` somewhere on `PATH` (for example `~/.local/bin/jsn-hello`):

```bash
#!/usr/bin/env bash
set -euo pipefail

if [[ "${1:-}" == "--jsn-describe" ]]; then
  printf '%s\n' '{"describe":"Greet the active ServiceNow profile","keywords":["hello","greet"],"commands":[{"invocation":"jsn hello [name]","description":"Print a greeting using the active profile"}]}'
  exit 0
fi

name="${1:-world}"
echo "Hello ${name} (extension=${JSN_EXTENSION:-hello}, profile=${JSN_PROFILE:-default})"
```

Make it executable and run it through `jsn`:

```bash
chmod +x ~/.local/bin/jsn-hello
jsn hello
jsn hello team --profile dev
jsn find hello
```

## Discovery and dispatch

- **Naming:** `<name>` must match `^[a-z0-9][a-z0-9_-]*$` (case-insensitive). Path separators, `..`, and shell metacharacters are rejected.
- **Built-in precedence:** Built-in `jsn` commands always win. An extension cannot shadow a built-in command.
- **`PATH` lookup:** JSN searches directories in `PATH` in order. Empty `PATH` segments are skipped, and the current working directory or `.servicenow/` is never searched unless explicitly present in `PATH`.
- **Windows:** JSN checks `PATHEXT` (default `.EXE;.CMD;.BAT;.COM`) for `jsn-<name><ext>`. `.cmd` and `.bat` wrappers run via `cmd.exe`.
- **Execution:** Extensions run with inherited `stdin`/`stdout`/`stderr`, and `jsn` exits with the extension's exact exit code or signal.

## Environment variables

When dispatching a command, JSN inherits your current environment and adds:

| Variable | Value |
| --- | --- |
| `JSN_EXTENSION` | The `<name>` token being dispatched (without the `jsn-` prefix). |
| `JSN_PROFILE` | Set to the selected profile name when a profile is passed to `jsn`. |

## Self-description (`--jsn-describe`)

Implement `--jsn-describe` so your extension appears in `jsn find` and help output. When invoked with `--jsn-describe`, print a single line of JSON to `stdout` and exit:

```json
{
  "describe": "Short summary of the extension",
  "keywords": ["tag1", "tag2"],
  "commands": [
    {
      "invocation": "jsn myext run <target>",
      "description": "What this subcommand does"
    }
  ]
}
```

Protocol rules:

- **Own commands only:** Every `commands[].invocation` must start with `jsn <name>` (or equal `jsn <name>`). Entries for other commands are ignored.
- **Limits:** Up to 20 `keywords` and 20 `commands`; strings are whitespace-normalized and truncated (200 chars; 80 chars for keywords). Total output is capped at 64 KB with a 2-second timeout.
- **Sanitized environment:** `--jsn-describe` runs with `stdin` closed and only basic process variables (`PATH`, `PATHEXT`, `HOME`, `USERPROFILE`, `SYSTEMROOT`, `WINDIR`, `COMSPEC`, `TEMP`, `TMP`, `TMPDIR`, `LANG`, `LC_ALL`, plus `JSN_EXTENSION`). Never expect credentials or session state during `--jsn-describe`.
- **Caching:** JSN caches the first line of output in `extensions-v1.json` under its cache directory, keyed by executable path and file modification time (`mtime`). Editing or reinstalling the binary automatically refreshes the cache.
