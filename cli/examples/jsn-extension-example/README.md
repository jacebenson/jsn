# jsn-extension-example

Minimal `PATH`-based extension for `jsn`. When `jsn-example` is installed on your `PATH`, running `jsn example ...` dispatches directly to it.

## Install locally

```bash
cd cli/examples/jsn-extension-example
npm link
```

Verify that `jsn-example` is on your `PATH`:

```bash
which jsn-example
```

## Usage

Read up to 3 incidents (JSON):

```bash
jsn example read
```

Create an incident (automatically refused when targeting a read-only profile via `--profile` / `JSN_PROFILE`):

```bash
jsn --profile prod example write "Smoke test from extension"
```

When you pass `--profile <name>` before `example`, `jsn` sets `JSN_PROFILE=<name>` and `JSN_EXTENSION=example` in the extension's environment so nested `jsn` calls automatically inherit the selected profile and its read-only guards.
