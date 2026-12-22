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

Discover commands with `jsn --help`, `jsn find "search words"`, and `jsn <command> --help`.
Always check `jsn find` before reaching for `records`, `eval`, or `rest`. Do not keep a command catalog in this skill.

## Tool choice

The Now SDK (Fluent) owns source compilation. Use JSN for discovery, instance research, operations, and `app`/update-set workflows.

## Safety

- Verify the target instance and pass `--profile <name>` explicitly.
- Prefer dedicated JSN commands (found via `jsn find`) over raw `records` writes so platform rules, validations, and secret handling apply.
- Treat `eval` and `fixscripts run` as last resort: explain why, get approval, and never bypass ServiceNow protections.
- Honor previews and confirmations; get approval before destructive, impersonated, or Global + Default mutations (`--yes` confirms; use `--force` only when approved).
- Check effective rules with `jsn preferences show --profile <p> --json`.
- Never read, print, or pass a client secret, token, or API key on a command line.

## Development

1. Check target release docs before writing an API (`jsn docs releases`, `jsn docs "<terms>" --release <family>`). Report missing docs instead of inventing methods.
2. Pass `--expect-scope <scope>` and `--expect-update-set <set>` on customization writes (or set `write_context` in `.servicenow/config.json`). Inspect context with `jsn auth status --context`.
3. Read changes back to verify the record's scope and update set. Complete an update set only when explicitly asked.

## Queries, dates, and large results

- Quote `--query` filters safely (especially `<` and `>` on Windows).
- Reads print local time; writes store date-times as UTC. Use `--display-values raw` before copying a date-time into a write.
- Use `--out <file>` for large lists or script/XML fields, and `-f <field>=@<file>` to write them back.
