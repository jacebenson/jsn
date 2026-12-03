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
     - `command-verbs` vocabulary & subcommand budgets
     - Auth, credential storage, and read-only profile refusals
     - Mutation guards (`--yes` preview vs. write, scope/update-set verification)
     - Query safety & destructive action refusals

4. **Two-tier verification.**
   - **PR CI (fast)**: Lean outcome/contract suite + lint.
   - **Live / Acceptance (on `main`)**: Real end-to-end checks against a live ServiceNow instance.

## Target Budget
- Aim for **5–10 high-signal outcome tests per command family** rather than 30–75 internal unit tests.
- When adding a new command, add outcome tests that cover:
  1. Happy path (human + `--json` / `--get`)
  2. Read-only / dry-run / preview refusal (writes nothing)
  3. Invalid input / missing / ambiguous record refusal
  4. Unverified write / read-back mismatch (exits nonzero)
