## Description
<!-- What changed and why? -->

## Type of Change
- [ ] Bug fix
- [ ] New feature
- [ ] Refactoring
- [ ] Documentation
- [ ] Tests/tooling

## New coverage decision
<!-- Coverage is added only when it protects a costly failure, a real user workflow,
a safety/guard contract, or a provider interaction worth proving. Most behavior
changes do not automatically need a new test. WHEN new coverage is warranted,
the default is BOTH an offline mocked workflow test under cli/test/ and a matching
live YAML E2E scenario under .github/scripts/acceptance/yaml-demo/. -->
- New behavior covered here:
- Offline mocked workflow test (cli/test/...):
- Matching live YAML scenario (.github/scripts/acceptance/yaml-demo/...):
- If one leg is impractical, explain why and update the scenario-to-mock coverage map in this PR:

## Shipping
<!-- Merging to main publishes this in the next release. Merge only when it is safe to ship; leave it open otherwise. -->

## Testing
<!-- What did you run? Include focused or live verification if relevant. -->

## Live YAML acceptance evidence
<!-- Required when this PR claims live YAML acceptance coverage or changes the live
YAML suite/workflow. A checkbox, "tested locally", or an unsupported claim does not
satisfy this section. Release candidates run the `vendor-2` live YAML gate via the
manual `Release: Prepare production release` workflow for the exact full commit SHA
(.github/workflows/yaml-live-acceptance.yml); feature PRs must document a
same-environment manual run.
Paste or link the sanitized aggregate.md in a PR comment; never include credentials or
instance URLs. Gate policy: zero FAIL is required; only the pinned BLOCKED allowlist
(8-scoped-app-lifecycle and 10-mid-ecc-discovery-ire with confirmed prerequisites) is
accepted, and any new or unconfirmed BLOCKED path fails the gate. -->

- Tested full git head SHA (40 characters):
- Exact command:
- Result counts: PASS = ___ / FAIL = ___ / BLOCKED = ___
- Cleanup and original context restored (confirm actor cleanup, owned update set/rows absent, original scope/update set restored):
- Sanitized `aggregate.md` pasted below or linked in a PR comment (link the comment or include the sanitized output):
- Workflow run / artifact link (if run in GitHub Actions):

## Related Issues
<!-- Link to related issues or PRs. -->