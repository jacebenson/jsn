# Issue 854: generic write validation on a live PDI

Executed 2026-12-13 against `dev506821` with the candidate CLI from PR #1103.
Every mutation ran in the task-owned global update set `jsn854-audit-20261213`,
with the scope and set asserted on each command. The sanitized machine-readable
report is [854-write-validation.json](854-write-validation.json).

## Inventory

The capability registry reports **81** mutating commands: **36** table-context,
**21** operational and **24** other. The 36 table-context commands reconcile as
**35** full-cycle domains plus **1** create-only exclusion, `spwidgets`
(36 + 21 + 24 = 81).

## Generic domains

35 domains were driven `create -> show -> update -> show -> delete -> verify
absent`: **33 passed, 2 blocked, 0 failed**, with no rows left behind.

| Result | Count | Commands |
| --- | --- | --- |
| Pass | 33 | see the JSON domain evidence |
| Blocked | 2 | `acls`, `privileges` |

Blocked is not verified. `acls` needs `security_admin` elevation (a
security-state change outside this task), and `privileges` is aborted by the
platform's Cross Scope Privilege Business Rule. Import sets remain blocked for
the same reason as before: `import load` needs an active transform map on the
disposable staging table, so nothing was sent.

## Exclusions, machine-readable

- `spwidgets` (`sp_widget`): **create-only**. Create from files was verified and
  the row was deleted over the Table API; update and delete are not exposed by
  the command and are not claimed.
- `notifications` (`sysevent_email_action`): hand-written family with its own
  flags, inactive by default; not driven live in this audit.
- `acls`, `privileges`, `import`: blocked as above.

The JSON `exclusions` array carries the same facts with explicit
`coverage`/`verified`/`reason` fields so a report can count them instead of
reading prose.

## Review-follow-up probes

16 candidate live checks, **16 passed**, on a disposable table created and
deleted in the same session:

- `tables create --dry-run` with a `columns` array: exit 0, no spurious
  "columns is not a column" warning.
- `records create --data '{}'`: refused before any request, zero rows.
- `records create --data '{"bad-field":1}'`: refused as an illegal field name,
  zero rows.
- all-unknown create (`-f u_bogus=1`) and bogus system field
  (`-f sys_bogus=1`): refused, zero rows.
- all-unknown update: refused; `sys_updated_on` and the stored value unchanged.
- real system field plus an unknown one
  (`sys_class_name=incident -f u_bogus=1`): written with only the advisory for
  `u_bogus`.
- ticket families (`incidents` and `tickets`): all-unknown update refused, the
  stored `short_description` unchanged.

## Policy

Unknown fields stay advisory when the dictionary read is complete and at least
one supplied field is a column. A denied or incomplete dictionary read produces
no opinion (no warning, no refusal). Payload shape is checked without metadata:
an empty object and a key that cannot be a field name are refused before any
request. A refused write prints no "the rest of the write still applies"
advisory.
