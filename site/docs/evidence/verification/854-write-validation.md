# Issue 854: generic write validation on a live PDI

Executed 2026-12-13 against the disposable PDI recorded as `https://example.service-now.com`
(profile redacted per the evidence README). Every mutation ran in the task-owned global
update set `jsn854-audit-20261213`, with the scope and set asserted on each command.
The machine-readable report is [854-write-validation.json](854-write-validation.json).
This file and the JSON are both committed; the raw captures are hashed in the JSON
`sources` section and are not committed because they contain the observed hostname.

## Candidates

- Original domain matrix: `d5121199eece9b9e1bbaa07e0aea87f73b004f31`.
- Original 16-step follow-up probes: `2e80b93beaf6094ba3827a9ae60816942eed06d1`.
- New bulk/tables candidate probes: `da6f4effdff14a66e6b2e52216abd830eff2214e`.
- Final code/test commit and CI head: `d3c5ab54580abfa4dfbf085a00b0461abc910f77`.

The SHA distinguishes the revision each capture exercised; it is not a claim that any
older run covered the later fixes. The new live probes ran before the group/user create
coverage landed; that later slice is unit-verified only.

## Inventory

The capability registry reports **81** mutating commands:
**36** table-context, **21** operational
and **24** other (36 + 21 + 24 = 81).

The table-context set is enumerated in the JSON. **35** of the **36** were driven
`create -> show -> update -> show -> delete -> verify absent`: **33 passed,
2 blocked, 0 failed**, with no rows left behind. The remaining
table-context command, `spwidgets`, is create-only and is reported separately, never as a
full pass. The **45 non-table commands** are listed in the JSON and are explicitly **not**
covered by this matrix; only the targeted checks below were run for named commands.

## Domains

| Result | Count | Commands |
| --- | --- | --- |
| Pass | 33 | `aliases`, `appmenu`, `appmodules`, `asyncrules`, `b4rules`, `catalogscripts`, `cataloguipolicies`, `clientscripts`, `columns`, `datapolicies`, `email`, `fixscripts`, `includes`, `listcontrols`, `properties`, `records`, `relationships`, `restmessage`, `roles`, `rules`, `scheduledjobs`, `schedules`, `scriptactions`, `soapmessages`, `tables`, `triggers`, `uiactions`, `uimacros`, `uipages`, `uipolicies`, `usercriteria`, `uxscripts`, `views` |
| Blocked | 2 | `acls`, `privileges` |

Blocked is not verified. `acls` needs `security_admin` elevation (a security-state change
outside this task), and `privileges` is aborted by the platform's Cross Scope Privilege
Business Rule. `import load` is also blocked: the disposable staging table has no active
transform map, so nothing was sent.

## Original 16-step follow-up probes

The raw summary records **16 steps, all passed**, but they are not
16 validation checks: **10 checks**, **4 setup steps** and
**2 cleanup steps**. The JSON lists every check; the previous report's 9-item
list omitted the aggregate zero-rows check. Commands for these steps were not persisted in
the raw capture; the recorded probe script and its hash are the command provenance.

## New candidate probes (bulk and tables update)

**10 recorded steps, all passed**: **5 checks**,
**2 setup** and **3 cleanup**, on a disposable table created and
deleted in the same session. Each check's exact argv and rendered command are in the JSON.

- `bulk --set '{}'`: refused before count, preview or write; the seed row's `u_name` was unchanged.
- `bulk --set '{"u_bogus":1}'`: refused before count, preview or write; row unchanged.
- `bulk --set '{"u_name":"...","u_bogus":1}'`: the known key was written, the unknown key was
  warned about and sent, and the read-back reported the unknown key as not persisted (exit 1)
  instead of passing the write silently.
- `tables update` with only the create-owned `columns` array: refused before write; the label
  was unchanged.
- `tables update` with `label` plus `columns`: the label was written, and `columns` was warned
  about as an unknown `sys_db_object` column instead of being skipped as it was on create.

## Policy

Unknown fields stay advisory when complete metadata shows at least one supplied field is a
column. A denied or incomplete dictionary read produces no opinion (no warning, no refusal).
An ACL-filtered dictionary can return a field subset that looks complete; that subset cannot
be detected, so no refusal is claimed against it, and no identity, role, ACL or security
setting was changed to make a check pass. Payload shape is checked without metadata: an
empty object and a key that cannot be a field name are refused before any request. A refused
write prints no "the rest of the write still applies" advisory.

## Verification

- `npm test`: **3494 pass, 0 fail, 1 skipped** (3495 tests).
- `npm run lint`: clean.
- `node --test test/generic-write-validation.test.js`: **26 pass, 0 fail**.
