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

## Being found by `jsn find`

`jsn find <words>` runs every `jsn-<name>` on your `PATH` once with `--jsn-describe` and searches the answer: one line of JSON.

```json
{"name":"example","describe":"Example extension: read and create incidents through jsn","keywords":["extension example"],"commands":[{"invocation":"jsn example read","description":"List up to 3 incidents as JSON"}]}
```

- Answer at once: `jsn` waits 2 seconds, closes stdin, passes no profile or credentials, and reads at most 64 KiB.
- Each `invocation` must start with `jsn <name>`; any other row is dropped. `find` splits it on spaces into `args`, so write one token per word and `<name>` for each value to fill in.
- The answer is cached by the program's path and modification time; reinstalling or editing the program asks again.
- A program that does not answer is still listed, by name only. A built-in command of the same name always wins, and the program is never run.
