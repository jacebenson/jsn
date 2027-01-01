# Working on jsn

These instructions are for building jsn. For using it against ServiceNow,
see `cli/README.md` or `jsn skill show`.

## Ownership and entry points

Only `.github/`, `cli/` and `site/` belong at the repository root.
Do not recreate a root `docs/` directory.

- `cli/`: published Node.js 24+ ESM package, no build step or TypeScript.
  Entry: `cli/bin/jsn.js` → `cli/src/cli.js`.
- `site/`: Rails website, Markdown in `site/docs/`, assets in `site/static/`.
  Docker builds use the repository root and `site/Dockerfile`.
- `.github/`: CI workflows and repository-only automation.

Read the owning code and package manifest before changing a feature or dependency.
Maintainer references are [architecture](site/docs/maintainers/architecture.md),
[domain contracts](site/docs/maintainers/domain-model.md), and
[testing](site/docs/maintainers/testing.md). Consult relevant sections on demand;
keep documentation consistent with verified code and tests.

## CLI rules

Paths below are relative to `cli/`.

- Register command modules in `src/cli.js`; route handlers through `wrap(handler)`.
  Reuse `_simple.js` and `_ticket.js` factories for table and ticket CRUD.
- Declare capabilities in `src/capabilities.js` through the command definition.
  Instance requirements, daily checks and mutation guards derive from that registry;
  do not maintain parallel command-name or mutation-path lists.
- Preserve strict argument validation, aliases, help and machine discovery.
- Preserve instance, read-only, confirmation and capture-context safeguards.
  Rejected operations must not write. Never weaken a guard to make tests pass.
- Emit command data through `app.output`, not `console.log`. Preserve JSON
  envelopes, `--get` extraction and existing human output formats.

## Documentation

- Use plain, direct language in documentation, command help, and errors. Use
  the same term for the same concept and preserve exact command, API, field,
  and ServiceNow names. Explain actions and consequences without losing
  technical accuracy or safety limits. Apply this to text you change; do not
  rewrite unrelated wording or claim ASD-STE100 compliance.
- Do not append per-command reference sections or feature write-ups to
  `cli/README.md` or `README.md`; both are concise landing pages (enforced by
  `.github/scripts/check-docs.mjs`).
- Document command behavior, flags, examples, and caveats in the command's own
  definition (`cli/src/`) so `jsn <command> --help` and `jsn find` stay the
  single source of truth.
- For cross-cutting workflow changes, update the relevant existing guide in
  `site/docs/guides/`. Adding a new file under `site/docs/` requires maintainer
  approval in `site/config/guides.json` or `site/data/showcase-data.json`.

## Verification

From the repository root:

```sh
npm --prefix cli ci
npm test
npm run lint
```

Run focused tests first, then the full suite and lint before pushing. Keep the
actual exit status; do not hide failures behind output-filtering pipelines.
The offline CLI suite requires a valid, complete runner summary with no failures
or cancellations and preserves the runner's nonzero exit status. Test count and
runtime are informational, with no numeric gate. New tests are not automatic:
prefer extending existing mocked YAML workflow coverage or an existing focused
contract file. Add a new test only for a costly failure not already covered,
and do not replace deleted tests with bulk parameterized assertions just to
increase the count.
Use `node:test` and follow the **outcome-based testing** policy in `cli/TESTING.md`:
- Write 1–5 failing **CLI-boundary outcome tests** first (Red → Green) before implementing.
- Test observable CLI outcomes (exit code, stdout/JSON contract, and exact HTTP/SDK calls) rather than internal helper unit tests.
- Inject fixture credentials/transports rather than using personal profiles or keyrings.
- Always test failure paths, read-only/preview refusals, and zero writes on rejection.
- Do not add post-hoc unit tests that merely mirror internal helper implementations.
- Keep tests fast and non-repetitive: cap real-binary `bin/jsn.js` spawns to 1–2 per feature (run multi-case matrices in-process), do not re-test global `wrap()`/`declareCapabilities()` middleware per command, avoid multi-second real-time sleeps/polling, and target `< 2s` per test file.

Live integration tests can create and delete instance records. They require
explicit opt-in and a suitable target; the ordinary suite needs no instance.
Set `JSN_NO_VERSION_CHECK=1` and `JSN_NO_SKILL_CHECK=1` in CLI fixtures.

Website asset preparation and preview are `npm run docs` and
`npm run docs:serve` at the root. Website changes also need the relevant site
checks documented in `site/README.md` and the maintainer testing guide.

## Delivery

Use a feature branch and a PR against `main` at `github.com/jacebenson/jsn`.
Preserve unrelated working-tree changes. Report failed, skipped and unrun checks
honestly; a local pass does not replace CI on the exact PR revision.

Production releases use GitHub Actions. Let the release workflow update the
package version and lockfile; do not bump versions per change or push release
tags manually. Merging and releases require explicit authorization.
