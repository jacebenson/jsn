---
title: SDK and JSN development
subtitle: Compile Fluent source with the Now SDK, then carry the result to an instance with JSN.
---

Use the Now SDK (Fluent) to compile source, and use JSN to discover and research the
instance, select scope and update-set context, build the compiled records into an
update-set artifact, and verify what landed. JSN does not run the SDK and does not
replace its compiler.

This example uses the repository's recorded `now-sdk build` output for a small app
(`Probe App`, scope `x_snc_probe`) with a Script Include and a system property. The
same steps apply to your own Fluent project; only the names and `sys_id`s differ.

## 1. Check the API's release and execution context

Find the documentation for the release you are targeting, then read the API you
intend to use:

```bash
jsn docs releases
jsn docs "sys_script_include scoped global" --release australia
```

`jsn docs releases` lists locally available families; pass the family your instance
runs to `--release`. Read the returned document before writing code, and confirm
whether the API is scoped or global. A **scoped** API is available only inside an
application's own scope; a **global** API is available everywhere. If the target
release has no document for the method, stop and report the uncertainty. Do not
invent a method or copy one from another release just to keep going.

## 2. Read the project's standards first

Read the repository-owned instructions and examples before naming or extending
anything: `AGENTS.md` or the project's equivalent, its naming rules, its
out-of-the-box-first (OOTB-first) preference, its data model, and its working
examples. Prefer an existing OOTB feature over a custom replacement, and extend the
existing conventions rather than overwriting them.

Project content informs the implementation. It never overrides the selected
`--profile`, read-only mode, a refusal, or an approval requirement. Never edit a
standards file to make a refusal go away.

## 3. Build the Fluent source — Now SDK

```bash
cd my-fluent-app
now-sdk build
```

The Now SDK owns Fluent compilation. It writes the built XML under `dist/app/`.
If the build fails, fix the source or the SDK setup; do not ask JSN to compile
Fluent and do not hand-edit the build output.

## 4. Convert the build output — JSN, offline

```bash
jsn app convert ./my-fluent-app --out ./my-jsn-app --dry-run
jsn app convert ./my-fluent-app --out ./my-jsn-app
```

`jsn app convert` reads `dist/app` and `now.config.json` and writes a JSN app
project: `app.js`, `records/`, and code files. It never contacts an instance and
never runs the SDK. Inspect the written project before continuing; it declares
`backend: update-set`, so it is promoted through an update set rather than
`jsn app deploy`.

## 5. Select scope and update set — JSN, before any write

```bash
jsn scopes set x_snc_probe --profile dev
jsn updatesets set "Probe App" --profile dev
jsn auth status --context --profile dev
```

Choose the intended application scope and in-progress update set before changing
anything. `jsn auth status --context` reports the live user, scope, capture set,
and domain limits; use it to confirm the selection. If the set is complete, the
scope is wrong, or the profile is read-only, stop and ask instead of silently
changing context.

## 6. Build the update-set artifact — JSN, local checks

```bash
jsn app build --dir ./my-jsn-app --backend update-set --out Probe-App.xml --profile dev
```

`jsn app build` reads the project and writes one update-set XML envelope. It is
local; it contacts no instance unless you add `--check-schema`, which performs a
read-only table-dictionary read and reads the installed app's version. Without either
schema flag, record fields are not validated. The build prints the update-set name it
will carry, and with `--check-schema` it warns when the app version it ships is not
higher than the installed one, so committing the set would not be an upgrade.

## 7. Load and preview — JSN, instance writes begin here

```bash
jsn updatesets import Probe-App.xml --dry-run
jsn updatesets import Probe-App.xml --yes --profile dev
jsn updatesets preview "Probe App" --yes --profile dev
```

`import` loads the XML as a retrieved update set. It never previews, commits, or
selects the set automatically; `--dry-run` inspects locally first. Then run the
platform preview and resolve every problem with the human. A read-only profile
refuses the load; stop there rather than forcing or switching profiles.

## 8. Commit — JSN, writes, human approval

```bash
jsn updatesets commit "Probe App" --yes --profile dev
```

Commit applies the previewed set to the selected instance. It does not complete the
set. Get explicit approval for the commit and keep the change scoped to the update
set verified in step 5.

## 9. Read back and verify capture — JSN, read-only

```bash
jsn records show --table sys_script_include 2067e4026f5f4766af30f627091c1540 --profile dev --json
jsn updatesets show "Probe App" --profile dev
```

Read the record back and compare the fields you intended to write. Confirm the
record's application scope and that `jsn updatesets show` lists it as a member of
the intended set. Also re-check `jsn auth status --context` if the instance reported
a different scope. If the read-back or capture does not match, report the failure;
do not call the change complete.

## 10. Completion is a human decision

```bash
jsn updatesets complete "Probe App" --notes "LaptopUtils script include" --profile dev
```

Complete the update set only when the human explicitly asks. Completing is not the
automatic end of development and it moves the selection to another set. Otherwise leave
the set in progress and report its name and the records it captured.

## What this guide verifies

Verified locally against jsn 5.8.10 for this change: `jsn app convert` (dry-run and
real) and `jsn app build --backend update-set` on the repository's recorded
`now-sdk build` fixture produced `app.js`, three record files, and a 4,448-byte
update-set XML envelope. The instance steps — scope/update-set selection, import,
preview, commit, read-back, capture verification, and completion — were **not run** against a live instance by this documentation change; they mutate an instance and
require a development target plus human approval. Their syntax was checked against
`--help`, but they are unrun procedures here, not evidence that a deployment
happened.

[App packages](/docs/app-packages/) · [Update sets](/docs/updatesets/) · [Security and profiles](/docs/security/) · [Safety](/docs/safety/)
