# Change authorization lifecycle

Data-only YAML scenario. It needs a runtime profile with a selected scope and
in-progress update set because it captures `jsn scopes current` and verifies
that selection is unchanged. No instance, profile name, credential, or personal
record is stored here.

Procedure:
1. Capture the current scope/update-set context.
2. Prove the unique change description is absent.
3. Resolve the runtime user's exact sys_id.
4. Create one change request, then read it back by exact number.
5. Submit the change for approval (`approval=requested`), read back.
6. Create one exact requested `sysapproval_approver` row for that change and
   the runtime user (deterministic setup; no reliance on an instance workflow
   auto-generating approvals).
7. Read the pending approval and its change target through `approvals show`.
8. Approve that exact approval row; verify persisted state, pending flag, and
   approved-row listing.
9. Cleanup deletes the exact saved approval row and change request by known
   sys_id/number, verifies both absent, and verifies the scope/update-set
   context unchanged. Unresolved cleanup steps are skipped by the runner.

CLI commands traced from source/help on this branch:
- `jsn scopes current`
- `jsn changes list --query ... --limit ...`
- `jsn users list --query ... --columns user_name,sys_id --limit ...`
- `jsn changes create --data-file <json>`
- `jsn changes show <number> --display-values raw`
- `jsn approvals submit change_request <sys_id> --force`
- `jsn records create --table sysapproval_approver --data-file <json> --expect-scope <scope> --expect-update-set <set>`
- `jsn approvals show <approval_sys_id>`
- `jsn approvals approve <approval_sys_id> --force --comments <text>`
- `jsn approvals list --state approved --query "sys_id=<approval_sys_id>" --limit 2`
- `jsn records delete --table sysapproval_approver --sys-id <sys_id> --force ...`
- `jsn changes delete <number> --force`

Prerequisites: write-enabled profile with a selected in-progress capture context
(`scopes current` must succeed and match the intended task scope/update set);
the runtime user must be the approval row's approver and allowed to resolve its
own session identity. No live writes were run while building this scenario.

Validation: reference YAML runner `--validate` passed offline.
