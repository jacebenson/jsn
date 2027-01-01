# JSN CLI Testing Strategy (Outcome-Based)

JSN follows an **outcome-based testing** strategy inspired by Matt Pocock and Lauren Tan (`poteto`):

## Core Principles

1. **Test the public CLI boundary, not internal helpers.**
   - Prefer invoking `jsn <command>` (or the command handler with a fake HTTP/SDK boundary) and asserting **user-visible outcomes**: exit code, stdout/JSON contract, and the exact API calls made.
   - Refactoring internal helpers should not break tests if the CLI behavior is unchanged.

2. **Red → Green → Refactor (no post-hoc "rubber-stamp" unit tests).**
   - Write 1–5 failing outcome tests *before* implementing a feature or bugfix.
   - Do not generate dozens of unit tests after implementation that merely mirror internal helper logic.

3. **Keep high-signal safety & contract invariants.**
   - Always keep tests for:
     - Auth, credential storage, and read-only profile refusals
     - Mutation guards (`--yes` preview vs. write, scope/update-set verification)
     - Query safety & destructive action refusals

4. **Two-tier verification.**
   - **PR CI (fast)**: Lean outcome/contract suite + lint.
   - **Live / Acceptance (on `main`)**: Real end-to-end checks against a live ServiceNow instance.

## Outcome policy

`npm test` requires a valid, complete final Node test-runner summary with a
positive registered count, nonnegative integer outcome counts that add up to
that total, and zero failures or cancellations. It preserves the runner's
nonzero exit status. CI independently validates the saved summary with
`node .github/scripts/check-test-budget.mjs <summary.json>`.

Count and duration are informational; neither has a numeric gate. Keep coverage
focused on observable outcomes and costly failures.

- **New tests are not automatic.** Prefer extending an existing offline mocked
  workflow scenario (`test/yaml-workflow-mocks.test.js`) or an existing
  focused contract file. Add a new unit/contract test only for a costly
  failure not already covered — destructive/zero-write safeguards,
  auth/redaction, malformed/inaccessible provider behavior, or cross-platform
  paths/line endings. Do not replace deleted tests with equivalent bulk
  parameterized assertions just to increase the count.
- Aim for **5–10 high-signal outcome tests per command family** rather than 30–75 internal unit tests.
- **Speed & non-repetition rules:**
  - **Cap real-binary spawns (1–2 per feature):** Use at most 1–2 `bin/jsn.js` subprocess spawns to prove CLI wiring/exit codes; run multi-case matrices and rejection tables in-process (against `buildCLI()` or the command module), never in a sequential `spawnSync` loop.
  - **Do not re-test global middleware per command:** If a command uses `wrap()` and `declareCapabilities()`, do not add per-command tests just to re-prove `--json`, `--get`, `--help`, unknown-flag rejection, or generic read-only refusal — those are verified by the central contract suite. Only test behavior unique to that command.
  - **No multi-second real-time sleeps or polling:** Inject short timeouts (`<= 200ms`) or no-op `wait` hooks in fixtures instead of sleeping 2–4s.
  - **Per-file speed budget (`< 2s`):** A test file taking more than ~2s is a smell (usually a subprocess loop or a real-time sleep) and should be tightened before merging.
- When adding a new command, add outcome tests that cover:
  1. Happy path (human + `--json` / `--get`)
  2. Read-only / dry-run / preview refusal (writes nothing)
  3. Invalid input / missing / ambiguous record refusal
  4. Unverified write / read-back mismatch (exits nonzero)

## Native packed-artifact smoke pilot (#1126)

This is an additive, opt-in experiment; it does not replace or weaken the
required full Ubuntu suite and focused macOS/Windows platform checks in
`.github/workflows/cli.yml` or the required `Tests` job in
`.github/workflows/ci.yml`.

- **Tooling (workflow-only, not distributed):** `.github/scripts/native-smoke.mjs`,
  `.github/tests/native-smoke.test.js`, and
  `.github/workflows/native-smoke-experiment.yml`.
- **How it runs:** label a same-repository PR `native-smoke-experiment`. The
  workflow is read-only (`contents: read`, no secrets), runs only for
  same-repository PR heads (never fork PRs even when labeled), and reuses the
  current `ubuntu`, `macos` (self-hosted `local-macos`) and `windows`
  (self-hosted `local-windows`) matrix labels and runner selection. It does not
  modify shared runner settings such as Windows Defender exclusions. A
  `workflow_dispatch` cannot exercise this definition before it is merged to
  main, so label opt-in is the experiment trigger.
- **What it measures:** `npm pack` the current `cli/`, install the tarball into an
  isolated task directory whose HOME/config/cache/data paths contain spaces and
  Unicode, invoke the installed `bin/jsn.js`, create/switch/remove two fixture
  Basic profiles, verify fixture credential files are owned by the current user
  and private (`0700`/`0600` where applicable), perform a synthetic authenticated
  loopback REST read preserving spaces/Unicode/CRLF/pipes, pull an application
  into a directory tree (`jsn app pull`), and generate/parse update-set XML
  (`jsn app build`) verifying script content, scope and CRLF preservation.
- **Report and cost:** one bounded `report.json` per OS records artifact identity
  (name/version/SHA-256/entries), per-step and total wall-clock durations,
  outcomes, and explicit gaps. `cost` is a runner-wall-clock proxy only unless
  real billing data is separately verified; baseline timings are collected by
  the separate issue #1126 inventory, not inferred here.
- **Blocked/unverified lanes:** native OS keyring secret ownership and browser
  launch/callback lifecycle are reported separately as `blocked`/`unverified`
  rather than passed. This revision stores isolated fixture credentials in the
  private config-file store; the smoke never consults or modifies the host
  keyring/browser or personal profiles. The synthetic loopback fixture permits
  only the Basic authentication bootstrap POST `/angular.do` and requires all
  data API requests to be authenticated `GET`s.
- **Fault proof:** adversarial tests cover missing/forbidden/traversal tarball
  entries, tampered package identity/version, missing or CRLF-mutated downloaded
  files, and malformed/mutated XML payloads/scope so the check fails for the
  intended reason.
- **Proposed, not enforced:** when adding or changing a feature, update/extend
  an existing live workflow acceptance scenario first, and add a new scenario
  only when none covers the behavior. This is a proposal for review in #1126,
  not a new repository policy or required check.
- **No network in `test:workflows` by default:** pure workflow, parser and
  fault tests run hermetically; the real `npm pack`/`npm install` executable
  smoke tests are skipped unless `JSN_NATIVE_SMOKE_E2E=1` is set. Run the
  opt-in lane with `JSN_NATIVE_SMOKE_E2E=1 node --test .github/tests/native-smoke.test.js`.
  npm always runs as `node npm-cli.js` (never a shell fallback), the actual
  installed `.bin/jsn` platform shim is verified and invoked, and the loopback
  CLI environment clears host proxy/TLS variables with `NO_PROXY=127.0.0.1,localhost`.
- **Rollback:** remove
  `.github/workflows/native-smoke-experiment.yml`,
  `.github/scripts/native-smoke.mjs`,
  `.github/tests/native-smoke.test.js`, and this section. Existing required CI
  gates are untouched by the experiment. Measured baseline timings and the
  existing live workflow map are recorded in
  `site/docs/maintainers/testing.md`; they do not complete issue #1126 or
  approve a live approval workflow.
