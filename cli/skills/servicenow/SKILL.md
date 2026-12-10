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

Find commands with `jsn --help`, `jsn find "search words"`, and `jsn <command> --help`.
Always check `jsn find` before reaching for `records`, `eval`, or `rest`.

## Safety

- Verify the target instance and pass `--profile <name>` explicitly.
- Treat `eval` and `fixscripts run` as last resort: explain why, get approval, and never bypass ServiceNow protections.
- Honor delete confirmations and previews; get approval before destructive, impersonated, or Global + Default mutations. `--force` applies only to the approved operation.
- Check effective rules with `jsn preferences show --profile <p> --json` (denials cannot be forced past; never auto-create or auto-run tests).

## Development

1. Choose or create the application scope and update set.
2. Pass `--expect-scope <scope>` and `--expect-update-set <set>` on customization writes (or set `write_context` in `.servicenow/config.json`). Never derive intended values from current preferences; inspect context with `jsn auth status --context`.
3. Verify changes on the instance, report where they were captured, and complete the update set with notes when finished.
4. For incoming update sets: import XML, preview, resolve preview errors with the human, then commit and verify.

## Date-times

- Reads print date-times in the user's time zone; `--display-values raw` prints the stored UTC value.
- A write through `-f` or `--data` stores a date-time exactly as typed, as UTC, and converts nothing. Never copy a display value into a write: read the raw value first, or the stored time moves by the user's offset.
- A write whose payload holds `YYYY-MM-DD HH:MM[:SS]` returns a warning naming the field.

## Large fields

- For script, XML or other large fields, save the field with `jsn records show --table <table> <sys_id> --field <name> --out <file>`, edit the file, and write it back with `jsn records update --table <table> --sys-id <sys_id> -f <name>=@<file>`.
