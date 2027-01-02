# Domain model and implementation contracts

Maintainer reference for jsn concepts, safety boundaries and implementation
decisions. Paths in backticks are repository-relative unless stated otherwise;
CLI `src/` paths are relative to `cli/`. Read the relevant section when changing
that feature rather than loading this entire reference as agent instructions.

Code and executable tests establish current behavior. If they disagree with
this reference, investigate the mismatch and update the affected documentation
alongside the fix. This document does not override implementation evidence.

---

## Upgrade preparation briefing

A bounded, read-only evidence report for platform and Store upgrade preparation,
not an upgrade executor or readiness certification. Explicit primary instance
selection and explicit related-profile declarations prevent inferred topology.
Sources retain exact GET provenance, returned records, timestamps, access gaps
and bounds. Findings distinguish observed contradictions from missing, stale,
inaccessible and unchecked evidence. Activities carry source references,
dependencies and completion checks. Local target metadata is not fresh eligibility;
platform history is not the live node build; historical skips are not predictions;
missing retrieval is not missing backup. Technical workflow preservation and
later optional feature activation remain separate owner decisions.

## Instance subscription evidence

`subscriptions evidence` is a bounded, read-only observation report for the queried
instance. Entitlement-source observations, allocation-source observations, access,
consumption-source observations and installed Store/plugin hints remain separate.
A field's verified dictionary type permits a conservative projection, not a claim
about contractual authority or charging semantics. Verified references are metadata
only: no subscription-to-app joins or cross-source totals are inferred. Missing,
forbidden, hidden or malformed sources are unavailable, never zero rights or use;
a successful empty read means no visible rows. Collection time is not source
freshness, and even uncapped provider-visible reads do not establish ACL coverage.

Installed applications and plugin activation are possibilities, not purchased
rights, billable seats, production deployment or bills. Nonproduction installs do
not prove production use; the report does not detect or infer environment type.
ITOM source rows do not constitute a meter or a 90-day average. Access remains
unavailable because the existing SDK does not provide a bounded distinct-user
aggregate; role assignments must never be substituted for allocated/billable seats.
See `cli/src/commands/subscriptions.js` and its tests for the report implementation.

## Credential storage

Credentials and short-lived UI session records are stored in user-private files
under the global JSN config directory (`credentials/` and `sessions/`). On
POSIX, leaf secret directories must be `0700` and secret files must be `0600`;
symlinks, hard links, and group/world-writable paths fail closed with
`credential_storage_error` and never fall back to unsafe paths.

Helper failures may identify a closed setup/operation stage, such as policy
query, console encoding or native compilation. Only literal allowlisted stage
labels may reach user-visible errors; never exception/compiler output, request
content, environment values, source or paths. Stage diagnostics do not change
capability or policy refusal behavior. Synthetic native tests preserve the first
exercise failure and independently attempt every owned target's deletion and
absence readback. Cleanup failures remain failures and cannot replace the
primary error.

For the Windows PowerShell child only, omit inherited PSModulePath from a copy
of the process environment. PowerShell 7 normalizes this path for direct PS5.1
children, but cannot do so through an intermediate Node process. PS5.1 otherwise
autoloads incompatible PS7 modules before reaching its own system modules.
Let the selected host construct its default module paths; do not hardcode paths,
edit the parent's environment, drop secrets or discard execution-policy settings.
PowerShell 7 children retain their inherited module path. The native CI lane
launches production discovery from a real PowerShell 7 parent.

Each launch costs a PowerShell process plus the Add-Type compilation of the
native wrapper, so one command must not pay that per credential read. Reads are
cached for the lifetime of the process, and a command that inspects several
identities (`auth status`) primes them through one `read_many` request instead of
one launch per profile field. Writes and deletes clear the transport's read cache
before the native call (including other spellings of case-insensitive Windows
target names). A write is never cached, and failed readback clears observations:
a cached value must never mask material this process changed or a verification
that failed. The bounded cache is memory only, never persisted, scoped to the
process transport, and holds raw credential JSON so callers cannot corrupt it by
mutating a returned object. Batch responses are fully validated before any new
observations are cached; result completeness does not depend on cache capacity.
`read_many` keeps targets ordered and echoes each requested spelling exactly.
Legacy fallback remains lazy if priming fails: an unreadable fallback cannot
mask a valid primary entry.

Loopback CLI workflow fixtures explicitly preload a synthetic credential process
transport. PATH removal alone is not a portable storage fixture. The transport
reports empty secure reads/idempotent deletion and refuses secure writes, so
plaintext tests still require the real explicit opt-in and exercise actual file
persistence/deletion. Command, provider-request, permission and mutation assertions
remain active. Real missing/backend-error refusal belongs to storage security
tests; native CI separately proves real Windows vault behavior. A failed native
delete must not be turned into a successful logout merely because plaintext was
explicitly enabled.

## Subscription schedule catalog

Site-owned curated public-source schedule records in `site/config/subscription-schedules/` are the canonical data; packaged CLI copies are generated offline snapshots. An inventory entry is not a normalized meter, a source effective date is not contract applicability, and known catalog products can lack measurement adapters. Exact historical IDs never borrow a newer version's adapter. Public delivery and mutable cache refresh are separate, currently unimplemented contracts. Snapshot equality is a deliberate architecture invariant tested in `cli/test/subscription-catalog.test.js`.

A document is a unique source PDF URL, while a schedule record is an independently selectable product/version section with a stable ID; one historical multi-product document can produce multiple records. Normalized means its extracted sections have JSN-authored definitions/rules and provenance, not vendor approval or measured usage. Non-meter entitlement documents explicitly have no numeric meter. A fully read but internally contradictory source remains partial with literal source rows and unresolved conflicts rather than an invented conversion. SU:resource ratios preserve their source orientation, including unusual numerator values.

## Direct MID installation

An owned native ZIP installation, identified by `.jsn-mid-direct.json`, separate
from a Docker Compose installation. Prepared means extracted and configured but
not started. Started means the native launcher completed; registration requires
an instance read showing Up. Readiness additionally requires raw `validated=true`
after an explicitly approved platform Validate trust operation. Local Windows
direct mode uses a foreground console; remote Windows mode registers a uniquely
named vendor service under LocalService.

## Remote MID deployment

An SSH-targeted runtime with a private local ownership receipt and independently
verified remote ownership. Docker deployments bind an engine ID and labels to
exact container, volume, network and image names. Native deployments bind a UUID
marker and private directory to a Windows service executable/account or Linux
SSH-user process. Credentials travel on stdin, never in local receipts or SSH
arguments. Runtime start, instance registration Up and trust validation are
separate facts. Teardown must stop and verify the owned runtime before deleting
its files/resources or instance MID record; failure retains an uncertain receipt.
Once the record is deleted too, the receipt's directory is renamed to
`<directory>.removed-` and the first eight characters of the owner ID, so the same
name can be added again. If the record delete fails, the same command picks up from
there.

## Customization capture

A private local schema-versioned JSON report produced by bounded GET-only reads
of application metadata, scopes and upgrade history. Historical OOTB evidence,
caller-declared customer scope artifacts and unclassified metadata stay separate.
An upgrade skip is evidence of a past preserved customization, not a trusted
current OOTB baseline. The upgrade-history read is filtered server-side to the
preserved-customization dispositions, so a bounded budget reaches the evidence
and unmatched counts describe that filtered population. Every observed skipped
`file_name` is then resolved against visible `sys_metadata` with chunked
`sys_update_nameIN<chunk>` lookups, so the OOTB inventory covers the observed
skipped artifacts even though the broad `sys_metadata` read is an arbitrary
`sys_id`-ordered slice reported as a bounded sample rather than an inventory;
unresolved names and failed lookup chunks stay explicit. The bounded sample
describes only the unclassified and declared-customer categories. Non-global
scope is never ownership evidence. Coverage never infers exhaustion from a short
page: it compares the rows fetched with the Stats API count for the same query,
reports both, and reports `exhausted` only when the fetched rows account for the
available total. An unavailable count is reported as unknown. A 2xx table body
without a `result` array is a malformed envelope and makes that source
unavailable, never empty; comparing a report that has an unavailable or empty
source yields `unreliable` status so missing coverage is never read as mass
creation/deletion.
Missing ACL visibility, baseline and dependency analysis keep reports incomplete.
Comparisons use artifact table/sys_id identity and captured evidence, ignoring
local capture metadata and ordering. Observed additions/removals do not prove
creation/deletion. Saved review commands require no instance.

The SDK `readOnly` request option requires GET for the data request and
suppresses local credential last-seen writes unconditionally — a caller cannot
re-enable them by passing `touchLastSeen`. It preserves standard authentication,
including OAuth refresh and session/GCK bootstrap. Authentication POSTs and local
refreshed-credential storage are allowed; instance-record mutations and eval are not.
Upgrade history joins `file_name` to metadata `sys_update_name`. Raw dispositions
`4` and `104` identify preserved-customization skips; `reviewed_reverted` resolution
excludes that row. Display labels and other skip reasons are not equivalent evidence.

## Browser session import

An explicit `auth login --browser` operation launches a chosen installed
Chromium-family browser with a fresh temporary profile and waits for login.
Its loopback DevTools port is assigned automatically. It obtains the
page's `g_ck` and only cookies applicable to the current-user API URL, verifies
the current account, and persists standard `gck` credentials. It never chooses
between multiple matching tabs or imports a different account into an existing
named identity. Import is also available in setup's browser-session flow.
The login browser is closed and its temporary profile removed after completion,
cancellation, or failure. `--browser-url` retains an advanced connection path
that does not launch or close the user's existing browser.
Browser import is a credential acquisition path, not a fourth auth method;
Firefox and normal-profile browser integration remain future work.

## Runtime authentication recovery

Basic-auth TOTP is a pre-dispatch session gate, not credential renewal or an
authentication-method fallback. Basic normal requests, including Table/Stats/
Batch and public raw-response operations, bootstrap login to detect exact
`mfa_code_required`; other methods retain stateless REST warming policy. Without
an MFA challenge, stateless Basic REST keeps Basic Authorization rather than
using UI cookies/tokens as authentication proof. Public raw responses retain
caller-owned bodies and the shared bounded recovery/replay policy; only private
authentication exchanges bypass it. A masked six-digit code is ephemeral. Cookies,
CSRF and nonce remain on one challenge; a redirect alone is not success:
cookie-only `get_user` must return a token, and the current-user cookie/CSRF
probe must identify the selected Basic username before releasing the operation.
Every challenge HTTP exchange/body has an independent client-timeout deadline;
the operation deadline excludes human typing. Once recognized, any challenge
failure is terminal for the client and cannot dispatch, fall back to Basic,
re-prompt on later requests, or record a mutation outcome. Noninteractive output
gets `mfa_required`; failed verification gets sanitized `mfa_code_rejected`.
Interactive records propagates these structured errors and `PromptCancelled`
before count fallback/wrapping. Escape remains `Cancelled.` / exit 0. No TOTP
seed storage or local generation exists. See `site/docs/guides/setup.md` for the
fixture-only verification boundary and lifecycle.

OAuth defaults to the existing cookie-backed UI session, including Table,
Stats and Batch, with a matching user token and no Bearer header when the
session is usable. `JSN_ALWAYS_WARM_SESSION=0` explicitly selects header-only
OAuth on stateless-capable routes only; required UI endpoints and explicit
`stateful:true` take precedence. Value 1 retains forced session behavior.
Internal bootstrap bypass is not a public policy escape. Basic/TOTP, supplied
token and GCK semantics are unchanged. The pre-existing unavailable-session
Bearer fallback remains; HTTP 403 never triggers a warm/retry or mutation replay.
See `site/docs/guides/setup.md#oauth-request-transport` for precedence and limits.

`src/auth-recovery.js` creates the App-owned, identity-scoped recovery provider
passed to the SDK as `opts.recovery`. Its `recover({ status, kind })` returns
true only after replacing credentials. Its safe `error` supplies guidance
if the single retry is rejected. Only a classified authentication rejection may
recover: HTTP 401, a login redirect, or a login-page body (HTTP 403, 5xx,
network and abort are not rejections).

`src/session-recovery.js` owns classification and replay eligibility. Replay is
bounded to one attempt per request and one in-flight recovery per SDK client,
shared by concurrent requests through a session generation counter; a rejection
observed at an older generation replays with the rebuilt session instead of
recovering again. Recovery invalidates cookies, the user token and the warm-up
promise together, rebuilds the session, and verifies the current user through
the same `_setAuth` cookie/CSRF path before any replay; a different account or
an unverifiable session ends recovery without replaying.

Reads replay once after successful recovery. Writes and stateful processors
replay only on HTTP 401, which is definitive pre-execution; a login page or
redirect on a write is refused with an actionable error unless the caller
explicitly opts in. Store install/update are GET-shaped stateful requests;
`SDKClient.request` consumes their internal `stateful: true` policy before
constructing the HTTP request, so login-page/redirect recovery cannot resubmit
them. Ordinary read recovery and definitive HTTP 401 handling are unchanged.
Captured GCK/browser-session credentials are not renewable:
their rejection is reported with `recapture_required` and an explicit
`jsn auth refresh <profile> --browser` step. Uncertain mutation outcomes never
replay.

### Reused UI session

`src/auth/session-cache.js` keeps a sign-in's cookies and `X-UserToken` for
`SESSION_CACHE_TTL_SECONDS` (600 seconds) so a later command can skip
`/angular.do`. The record is keyed by a digest of the resolved instance,
profile, username and auth method and carries a SHA-256 fingerprint of the
current credential material; any difference or an expired record is deleted,
never reused. Distinct profiles for one instance/username have distinct keys,
so a save, load or clear for one never clobbers another. Storage is the same
backend as the credentials through optional
`loadSession`/`saveSession`/`deleteSession` methods on the credential store.
Session records live in the user-private `sessions/` directory under the global
JSN config directory, keyed by a SHA-256 hash of `(instance, username,
profileName, authMethod)`. Environment-supplied credentials, supplied tokens and GCK
credentials never write a cache record; a session opened by answering an MFA
challenge is not persisted. OAuth persistence additionally requires a
current-user probe proving the bootstrap produced an authenticated non-guest
session. `AuthManager.saveCredentials` (login, method-changing save, and OAuth
refresh) deletes every method record for that exact profile; the target profile
is threaded through a non-active profile-scoped SDK's refresh, so an active
profile's cache is untouched. `deleteCredentials`/`logout` delete every method
record for that exact profile; other profiles keep theirs. Any classified auth
rejection deletes the affected record before bounded recovery runs. A rejected
record that came from the cache is replaced by one fresh sign-in with the same
stored credentials, then the safe read is retried once; replay eligibility for
writes is unchanged. `--impersonate` constructs its own SDK without the cache
provider, and its root-session logout invalidates the real SDK session/cache on
success, command failure, cleanup failure, or SIGINT before exit, so no dead
record remains. Session restoration only supplies headers; it never skips the
existing MFA challenge or changes replay eligibility.

Session reuse covers user-private file storage. A `bitwarden` credential profile
continues to sign in per command; no vault session item is written.

OAuth refreshes an access token within five minutes of `expires_at` when a
refresh token exists. A rotated refresh token is saved; a refresh response that
omits one keeps the existing token, and a response with no access token or a
rejected refresh is a clear `auth_error` with no credential overwrite. The
provider's own refresh-token lifetime is outside JSN's control: when the IdP
rejects an otherwise valid stored refresh token, the recovery is a fresh login.

Browser profiles persist `reauth: auto | confirm | never`; missing means
`confirm`. Both `auto` and `confirm` require a prompt-capable invocation through
`canUsePicker`. The interactive `confirm` prompt defaults to Yes; explicitly
declining keeps the browser closed and does not replay the rejected command.
OAuth refreshes the selected credential identity; Basic never
renews. HTTP 401 is `auth_error` with status and recovery guidance and never
shows the body. HTTP 403 is `forbidden` with the redacted platform reason and
ACL/role guidance, except a business rule abort or a data policy refusal, which
names the rule or the policy and leaves the ACL and elevation advice out.

### Elevated roles

Role elevation is state on the UI session, so `src/elevation.js` changes only a
session a later command will use: the reused record must hold the cookies in
this process, or the profile must be a captured browser session. Anything else
is refused before the POST. What the user may elevate to, and what is on, comes
from `elevated_role_dialog.do`; `sys_user_role` hides the `security_admin` row
until the session is elevated. The form takes the whole set to hold, so the
request is the current set plus or minus the named roles. It is submitted once,
its redirect is not followed, and success means the dialog read back holds
exactly that set. A missing or malformed dialog is an error, never an empty
list; the one checkbox with an empty value that a user with no role to elevate
to is sent reads as no roles. A session learns its roles at sign-in, so a kept
session restored from the record that lacks the role `enable` names, or offers
`list` none, and holds no role elevated, is replaced once by a new sign-in
before the dialog is read again. A role turned on renews the record for the full
`SESSION_CACHE_TTL_SECONDS`; the cookies and token do not change, and asking
for a role already on renews nothing, since that skips the prompt. `enable` and
`disable` are operational mutations: refused on a read-only profile and under
`--impersonate`, whose session is discarded. Elevation grants no exemption from
any JSN guard.

`--elevate <roles>` holds roles for one command on the same session. It passes
the guards `elevate enable` does, and after the guards that run before a
handler (query validation, intent and capture context) it turns on only the
roles that are off, with the same prompt (`--elevate-yes` when no one can be
asked), runs the command, and turns those roles off again on success, failure,
SIGINT, SIGTERM and a closed stdout. Checks inside the handler, such as payload
parsing and its own `--yes` or `--force`, run with the role on; a refusal there
writes nothing and turns the role off again. A session that ends with
the process is accepted, since the role need not outlive it; a supplied token
and header-only OAuth are refused, because their Table calls skip the session.
A role that cannot be turned off is reported with `jsn elevate disable`, as an
error when the command itself succeeded. The commands `--impersonate` refuses
for reading through another profile, outliving the command or changing the
session are refused too.

## Authentication status

A status report separates saved credential availability from live connection
verification. Its default table and machine output omit user identity and
instance URLs; `auth status --details` explicitly reveals those fields, with
**User** as the identity column label. `--local` reports saved metadata without
an instance request. Profile names remain visible as selection identifiers.

## Authentication operations

The operations exported by `src/commands/auth.js` are the common implementation
for both `auth` command handlers and the human `setup` menu. The setup wizard
collects answers and calls `loginProfile`; it does not store credentials or
persist profiles independently. Login owns identity verification, preferences,
and saving. `--name` creates a new connection; `--profile` reconnects an existing
one. Defaults change only through a human choice, `--make-default`, or
`auth switch`. Public settings flags assign explicit values, so repeating a
bot's `auth modify` request is idempotent. Noninteractive commands never open
implicit prompts or browsers.

## Searchable list menus

Interactive list menus share `src/picker-ui.js` row and footer rendering on the
local prompt engine. Up/down never wrap; Enter selects and Escape cancels
immediately, including during loading. Printable letters (including q, j and k)
are search text, not navigation or exit shortcuts. Local select and checkbox
menus filter labels without changing their underlying values. Checkbox Space
toggles and Enter confirms all checked values, including hidden selections.
Setup retains optional section headings and resolves undefined on Escape;
ordinary menus throw `PromptCancelled`. Record pickers retain their existing
source/query semantics and resolve the selected choice object or undefined on
Escape. Navigation alone never dispatches a command or performs a mutation.
Explicit output formats and noninteractive calls retain their existing prompt
gates and output envelopes.

## CI search

`cmdb search` is a read-only, literal substring lookup across four common CI
identity fields. Every OR branch keeps the exact class restriction. Stable
name/sys_id ordering and one-row lookahead provide bounded pagination without
claiming an unreadable count is zero. Failed strict reads remain errors.

## CI reconciliation preview

`cmdb reconcile` declares `mutationWriteFlags`, so without `--yes` or `--force` it is a read
to every guard and runs on a read-only profile. It posts to the engine's query endpoint, then compares
the first 50 matched records field by field with bounded reads. A failed read is
reported as unknown, never as "no rule" or "no recorded source", and does not fail
the preview. A column ServiceNow omits because the user cannot read it is treated as
unknown too, never as an empty value, so a rule without its columns is not read as
whole-class or unfiltered and a source row without `discovery_source` is not "none
recorded". Values are compared as stored text, with three exceptions, because Discovery
sends them that way: a reference sent as its display value, a date-time with zero
fractions of a second, and in a number column an equal number written another way
(1960 and 1960.0). `sys_dictionary` supplies the column type, and is read only when a
value needs it, for the record's own class and the ones it extends. Without a type the field
stays shown as different and a warning says why. A name is not always unique, so a warning
lists the references that matched by name alone.

`cmdb identify` is that same simulation as a command that cannot write: both run
`runReconcile`, and `identify` refuses `--yes` and `--force` before any request. `mode`
says what the answer covers. It reads "Identification only" unless the reply carries
`maskedAttributes`: ServiceNow does not document whether `/query` evaluates reconciliation,
so jsn says only what the reply reports. Both commands read a payload file on the host, so
MCP refuses them.

Each item carries `identifier_entry` (the reply's
`identifierEntrySysId`, a `cmdb_identifier_entry` sys_id, or ServiceNow's own text
"Unknown" when nothing matched, or "dynamic" for a class that Dynamic IRE identifies
without rules, matched or not) and `attempts`, the engine's `identificationAttempts`
in its order. Related items carry both too, but ServiceNow documents only their class and
position for this endpoint. What the reply leaves out is null, never an empty list. An
error on a related item fails the run as an item's does. CSV and TSV print one row per
attempt; an entry with none, and each relation, keeps one row.

`held_back` comes only from the reply's `maskedAttributes`, which ServiceNow documents
for the IdentificationEngine script API but not for REST. On the Brazil release the
write reply carries it and the query reply omits it, so previews there show null and
the `--yes` result lists the fields. Nothing is inferred about blocked fields from the
rules themselves.

Rules are the active static ones (`cmdb_reconciliation_definition`). A rule that names
the field beats a rule for the whole class, then the nearest class wins. Filter
conditions are reported, not evaluated: a filtered rule never hides the next rule in
line, and `unprotected` is null when a filter decides which sources rank. Dynamic rules
are not read.

ServiceNow records the source of a value (`cmdb_datasource_last_update`) only once a rule
is enabled. With no recorded source, the engine still holds back every source without a
rule at the level that applies, but accepts any source that has one, whatever its
priority. So a value is `unprotected` only when that level ranks two or more sources; the
gap closes once the highest-priority source writes it. The table's `class` is the base
table, so rows are matched by record. Rows an ACL hides look the same as none recorded,
so the state is `none_found`. An update that would change the record's class is not
compared.

## CI reconciliation rules

`cmdb reconciliation show <class>` orders the sources that may update each attribute, from the
active rules on the class and every class it extends. The order follows ServiceNow's
documentation: a rule that names the attribute, then a rule for the whole class; within each,
the nearest class; at the same class a dynamic rule, then static rules by priority. Dynamic
rules count only while `glide.identification_engine.multisource_enabled` is not false.
Attributes with the same order and refresh rules share a row, and the rules that lose are in
`overridden` with the class whose rule beat them.

Sources compete by priority inside one `level` only, and sources that share a priority share a
`rank`. The next level is listed where every rule before it has a filter, because the filter is
shown and not evaluated, or where the CMDB 360 property cannot be read, so a dynamic rule may be
off. Staleness never moves a CI from one level to the next.

A data refresh rule (`cmdb_datasource_staleness`) stores its duration as a date counted from
1970-01-01. The one on the nearest class is used, and `refresh_rules` says why one has no effect.
ServiceNow's documentation does not say whether a class inherits a parent's refresh rule, so a
warning goes with one that is used that way. It does not settle one other case either: a dynamic
rule that names an attribute on a parent class, against a static rule for the whole child class.
There the rule that names the attribute is listed as the winner.

`cmdb reconciliation data <ci>` holds that order against one CI. The source that set a value is
the latest `cmdb_datasource_last_update` row for the attribute, and each source's own value comes
from its `cmdb_multisource_data` row: the `json` column, then the `colN` columns that
`cmdb_multisource_column_metadata` maps to attributes. ServiceNow does not document the shape of
that JSON, so anything but an object that names an attribute of the CI is reported as not
readable in full. `not_from_top_source` is true or false only where the rules settle it. It is
null where no rule covers the attribute, and null with a note where the rules do not settle it: a
filter, a dynamic rule, no recorded update or report from a source they allow, or a refresh rule
with no recorded update to measure. With no recorded source, the reported values decide it. A
value from a source that ranked first and has since gone stale is not flagged, because a refresh
rule only opens the attribute to the next update.

`cmdb reconciliation recompute` starts ServiceNow's own Recompute through
`/api/now/multisource_recompute`, the endpoint the CI Class Manager page uses. It is not in
the public REST reference. `mutationWriteFlags` names only `execute`, so the dry run is a read
to every guard; `--no-dry-run` alone never starts anything. ServiceNow counts the CIs that
have a stored report, not every CI of the class, takes no filter, and begins as soon as the
task is posted. That is why `--query` only picks the CIs the dry run samples and is refused with
`--execute`. ServiceNow answers 0 for a source name it does not know, so the name is checked
against the stored reports.

The sample is jsn's own comparison of stored reports with the rules, and differs from
`reconciliation data` in one way seen live: a recompute ignores data refresh rules, so the
top-ranked source wins even when it is stale. An attribute no source reported stays as it is,
and so does `last_discovered`; anything else a source reported is overwritten, whether or not a
rule covers it. The sample gives no value where a dynamic rule, a filter or a tie decides between
different reports, and counts those CIs as `not_settled`. Reports of CIs deleted since stay in the
table, so the count of reports for a source can be above the count of CIs.

`cmdb reconciliation export <class>` prints the rules a class owns as one JSON object: `class`,
`rules` (static), `dynamic_rules` and `refresh_rules`. Rules it inherits stay with the class that
owns them. `plan`, `apply` and `remove` work as they do for identification rules, with the same
answer for a write that stops part way. A refresh period is written as `7d`, `12h`, `1d 12h` or
`0`. The platform calculates the `name` of all three kinds of rule, so a file never holds one.

The checks add the platform's own rules: a source must be on the instance's discovery source
list, an attribute can be in one dynamic rule of a class only, and a dynamic rule needs CMDB 360.
jsn adds one of its own: two active rules may not rank one source for the same attribute and
filter, because the rules would then not say which rank counts.

Two platform rules would otherwise stop an apply part way. A new refresh rule is taken only while
the application that owns the class's table is selected, Global included. And each save of a
dynamic rule is refused while another dynamic rule's attributes hold the text of one of its names,
so `os` clashes with `os_version`. The writes go in an order that avoids this, and a plan that no
order gets through, such as two rules that swap an attribute, is refused with the two steps to take.

A plan warns about inherited rules that lose, sources that tie, and how many classes extend this
one and change with it. Writing a rule does not recompute any CI: the new order applies from the next update.

## CI identification rules

`cmdb identifiers show <class>` reports the identification rule in force: the nearest active
rule on the class or a class it extends, with at least one active entry, taken whole, as
ServiceNow derives it. Entries are listed in priority order. When a dependent rule has an
entry that allows fallback, the parent class's rule follows it.

For a dependent class it walks the containment and hosting rules defined on the class or on
any class it extends, up to eight levels, until a parent is independent. Alternatives are
listed once each and a cycle ends the walk with a warning. In `cmdb_metadata_containment`,
`parent_id` is another containment row, so the containing class is `parent_id.ci_type`, and a
row without one only names the top of a group. In `cmdb_metadata_hosting`, `parent_type` is
the hosted class and `child_type` the host. `relationship` gives each step's parent and child
as a payload must send them, with `is_reverse` applied.

Conditions are shown, never evaluated. `condition_applies` says whether IRE would use one: on a
regular entry only when `glide.identification_engine.enable_identifier_optional_condition` is
true, and null when that property has no row this user can read. Rows an ACL hides look the same
as none, so a missing rule is reported as none "that you can read".

`dynamic_ire` is true when `glide.identification_engine.dynamic_ire_enabled` is true, the class is
or extends `cmdb_ci_hardware`, and no active `cmdb_dynamic_ire_skip_class` row excludes it or a
class it extends. IRE then identifies it without the rule shown, and the explanation says so. It is
null when the property has no row this user can read, which is also how a release without Dynamic
IRE looks.

Inactive rules and entries are counted in `hidden`, and `--all` lists them. A read that fails
or omits a column fails the command; it is never shown as "no rule".

`cmdb identifiers export <class>` prints the rule a class owns as one JSON object: `class`,
`rule`, `entries` and `related_entries`, with the platform's column names. A class that inherits
its rule gets the inherited one written as a new rule of its own, without sys_ids. `plan <file>`
compares an edited file with what is stored and only reads, so it works on a read-only profile.
It lists every problem in one refusal, then shows each change in the order it has to be written,
the selected scope and update set, and the rule the class would use afterwards. A row with a
sys_id changes that row, and a row without one is added, unless the same row is stored already:
that is refused, so a file applied twice does not add its rows twice. A column the file leaves out keeps its
value. A stored row the file leaves out is kept and listed. With `--delete-missing` it is planned
as a delete, but only for a list the file holds: a file with no `related_entries` deletes none.

The checks cover the rows the file adds or changes: columns against `sys_dictionary`, conditions
as encoded queries, the reference column a lookup or related table needs, tied priorities, and a
dependent rule with no containment or hosting rule. A related entry may point at a class below
the rule's own, as the shipped hardware rule does. One that points at any other CI class is a
warning, because IRE never uses it. A file exported from one class and renamed to another is
refused while an entry still names the first class. The platform also excludes some attributes
from identification. That list is not readable, so only the write finds one. Containment and
hosting rules are read for the checks and never written.

`apply <file>` plans again from what is stored at that moment, then writes one row at a time and
reads each back. The first refusal, difference or missing answer stops the rest and exits 1. A
refused write is `failed`; one that got no clear answer is `unconfirmed`, because it may have been
written. `not_tried` lists the rest and `restore` the commands that put the written rows back,
last one first. A profile that turned off `operations.create`, `update` or `delete` gets no row
written when the plan holds one of those, whichever operation the command itself counts as. A new rule is inserted inactive and switched on after its entries, so a failure
part way leaves the class on the rule it had.

`remove <class>` deletes the rule a class owns, then checks that no row of it is left. The
platform deletes the entries with the rule. `--dry-run` shows the rule the class would fall back
to, the classes that inherit this one or may fall back to it, and the dependent classes that name
it as a parent. A rule that is not in force, because it is inactive or has no active entry, is
reported as such: removing it changes no class. The answer keeps the whole rule under `removed`,
and `apply` takes that saved answer to make it again. In a terminal the same file is printed.

## Record metadata reader

An invocation-scoped SDK-bound reader of shared form layouts, table inheritance,
and related-list definitions. It caches metadata reads in-process, uses optional
GET-only batching and bulk section queries, and reports coverage uncertainty.
It retrieves definitions rather than related record data. Static references can
be described declaratively; scripted relationships remain platform-required.
Generic record retrieval does not automatically fetch form metadata.

## Subscription population comparison

`subscriptions schedules` inspects a bundled dated public-source schedule offline.
`subscriptions estimate ITOM` compares current provider-visible exact-class CMDB
populations with that schedule. Product name alone does not establish SKU or
contract applicability. Omitting `--schedule` discloses a provisional dated
schedule assumption. `--assume-eligible` explicitly declares a hypothetical
managed/component-eligible activation scenario; only then are fractional category
units shown. This is not observed metering, a ceiling, purchased rights, pricing
or a compliance audit. Total units remain null.

The class metadata inventory is invocation-local, bounded to 20,000 definitions,
and compared with the provider Stats count. Missing definitions, partial metadata,
missing ancestry, ambiguous category overlap and unreadable aggregates remain
explicit. Exact-class queries avoid hierarchy duplication, including server versus
computer and scoped descendants. Other resource categories take precedence over
end-user computing devices. Container/image relationships and component eligibility
are not evaluated. `cmdb_ci_could_database` is preserved as an unresolved literal
source mapping. Unresolved monitored-object counting is unsupported. Reads use the
SDK `readOnly` policy; no instance records or historical usage are collected.

## Command

A yargs command module — one file in `src/commands/`, exported as
`<name>Cmd = (wrap) => ({...})`. Everything the user types after `jsn` maps to
one. Commands are the unit the CLI registers, guards, and renders output for.

- **Factory-built command** — a Command produced by a builder rather than
  hand-written: `buildDevCmd` (`src/commands/_generic.js`) covers most
  simple table CRUD, `buildTicketCommands` (`src/commands/_ticket.js`) covers
  incidents/changes/requests/tasks. One line of config → a full command family
  (list/show/create/update/delete, aliases, scope validation, pickers).
- **No-instance command** — a Command that runs without a configured
  ServiceNow instance (`help`, `version`, `setup`, `auth`,
  `skill`, `docs`). Declared via `noInstance: true` capability.
- **Mutation subcommand** — a subcommand that writes to the instance
  (`create`/`update`/`delete`/etc.). Declared via `mutationSubcommands`.
  Read-only profiles block these. See *capability registry*.

## Lazy command family

`src/command-families.js` owns lightweight root identity (signature, aliases,
description, summary) and eager capabilities for every family whose
implementation loads late. Each family declares its identity once in that
module and its implementation spreads the same identity rather than maintaining
a second help/alias declaration. Capability declarations must never be deferred
with the handler: the entire registry and mutation paths are complete at
`buildCLI()`, for the explicit families and for the families registered through
`deferredFamily(name, wrap)`. A deferred registration names the module and its
factory export; that module spreads `deferredFamilyDefinition(name)` and never
publishes a signature, alias, description or capability policy of its own.
Profile-backed families derive both from `record-command-profiles.js` through
`profile-command-definitions.js`, so the data that configures a builder also
defines its CLI surface. Use the deferred form for any
command family whose factory pulls a substantial subtree (table CRUD factories,
large command modules); leave genuinely shared infrastructure eager. Shared
App/SDK infrastructure remains eager; unrelated docs setup/storage helpers
must not be imported merely to configure another command.

The adapter loads a family's implementation when the normal option-aware path
resolver reaches its node, before child aliases, required options or middleware
are evaluated. There is no separate argv scanner. Node >=24's synchronous
`require(ESM)` preserves the existing synchronous registration/discovery API;
lazy implementation graphs must not introduce top-level await. This is a module
loading boundary, not CommonJS source conversion or a generated command catalog.

Root human help explicitly uses `commandRegistry({ shallow: true })`, which
reads root identity without promising child lists. Default `commandRegistry()`
(including JSON and `discover`) still builds every family for complete discovery.
Shared App/SDK infrastructure remains eager; unrelated docs setup/storage helpers
must not be imported merely to configure another command. The executable
module-hook assertions in `cli/test/lazy-families.test.js` protect this deliberate
architecture invariant, alongside parser and eager-policy behavior checks.

## Attachment transfer

`attachments` is the standalone owner of file listing, download, upload,
replacement and deletion.
`download`/`get` identifies the attachment itself, without requiring its parent;
`upload`/`add` identifies the destination table and parent record and declares a
mutation capability. The former `records attachments` subtree is removed.
`records get --attachments` remains an optional record-view enrichment. Download
metadata cannot choose directories or device filenames, and existing local
files require explicit `--overwrite`. Results use the normal output envelope.

An upload succeeds only when the stored file matches the local one: by the
SHA-256 the Attachment API reports, or by downloading it when that is absent or
differs. `replace` deletes the original after that check and never before, and
counts as a delete for `operations.delete`. A record's own class is
the attachment table, not the parent table it was named through. Files of image fields are stored under `ZZ_YY<table>`; they are listed
and downloaded with the record, and never replaced.

## Command discovery

`jsn find` searches the live command registrations used for dispatch. The
words typed after it are one query, quoted or not, as in `jsn docs`. Root
names, aliases, descriptions and child help paths are derived from the command
tree. Factory-built commands additionally expose their actual table/default
column configuration and supported view benefits through optional `discovery`
metadata on the command definition. This metadata is additive to the existing
root JSON registry; it is not a second command inventory or a mutation policy.

`data.commands` retains the original unranked group matching and object shape.
`data.results` is an additive, deterministic action suggestion list, bounded to
five results by default. Exact task phrases come first, then an action that the
query names, then other task-word matches, registered examples, option help,
action descriptions and broad group text. A query names an action when it holds
the whole of the action's own name or one of its aliases and no word, filler
included, outside the action's path and aliases; when more actions share that
name than the list can show, it names none of them. A named action's own task
phrases come before its bare form. A group that does not run itself is never
named. A top-level command, which root help already lists, is named only beside
a group's action, as `compare` is. A group's name can still name another group's
action: `events` names `midservers events`.
Equal scores go to the command whose registration matched in more places: one
for each matching task, example and option, and one for its own path, aliases
and description or, failing those, its group or table. Remaining ties sort by
invocation. Each command's best suggestion comes before any command's second,
so a command repeats only when fewer than five commands match. Human output
shows these suggestions first; exact-table searches also retain configured
columns and view benefits.

When no task, example, option, action or extension matches the whole search, the
results are partial matches instead: `match` is `partial`, `matched` lists the
query words found, and human output says so first. One suggestion per action is
ranked by the words found anywhere in its registration. A word that few actions
hold counts for more, and so does one in the action's name than one in its
description or tasks, then its examples, options and group. A partial match needs
a word in the name, description or tasks, two words when the query has more than
two, and enough rarity between them that common words such as `list` never match
alone. Connecting words such as `from` and `how`, and single letters, are left
out. A query word with an underscore that no registration mentions may be a
table, so a read that needs only `--table` is offered with it filled in:
`department cmn_department list` finds `records list --table cmn_department`. It
may as well be a field or a property, so it does not raise that row's rank, and
no write is ever offered on it.
Extensions come after every built-in partial match.

Extensions are the one source outside the registrations. A search with words
and no `--table` also lists the `jsn-<name>` programs on PATH that dispatch can
reach (a built-in name or alias always wins, and such a program is never run)
and asks each `jsn-<name> --jsn-describe` in parallel: 2 s each, stdin closed,
stdout capped at 64 KiB, no shell but cmd.exe for a Windows `.cmd`/`.bat`, and
an environment of `PATH`, `PATHEXT`, `HOME`, `USERPROFILE`, `SYSTEMROOT`,
`WINDIR`, `COMSPEC`, `TEMP`, `TMP`, `TMPDIR`, `LANG`, `LC_ALL` and
`JSN_EXTENSION` only. The first line is JSON:
`{ name, describe, keywords, commands: [{ invocation, description }] }`; a row
whose invocation does not start with `jsn <name>` is dropped, and a missing,
malformed or oversized answer lists the program by name only. What a program
printed is cached in the cache home's `extensions-v1.json` by executable path
and modification time; a timeout or failed start is asked again next time.
Extension rows score one point under the built-in tier each mirrors: 399 for a
keyword equal to the query, 374 when the query is the whole extension name,
199 when every word appears in its name, describe, keywords or the row, and one
less again for a row whose own invocation and description do not hold every
word. They carry
`match: "extension"` and `source: "extension"`; built-in rows have no `source`.

`--table` keeps the families configured for that exact table. Without search
words, `data.results` also keeps a family that declares the table as one it
queries, taken from the same capability declaration that query validation uses,
so `users` answers for `sys_user` and `flows` for `sys_hub_flow` and
`sys_flow_context`. With search words, `--table` keeps to the configured
families.

The adapter's opt-in `commandRegistry({ details: true })` walks visible nested
registrations and their inherited options. Action definitions can declare
`discoveryTasks: [{ phrases, args, description }]` and
`examples: [{ args, description }]`. `args` is an array of argv tokens after the
canonical action path, not shell code. Parser-required positionals and options
are added as explicit placeholders when absent. Task-specific payload values,
such as `work_notes=<text>`, belong in the owning annotation. Hidden or unknown
flags and stale typed example values cannot produce ranked suggestions. Default
registry consumers do not receive this additional internal detail.

Suggestions never dispatch handlers, contact an instance, select context or
infer actual identifiers. Required placeholders must be replaced before use;
parser-valid syntax is not proof of provider permissions or record validity.
`cli/test/ranked-discovery.test.js` covers task mappings, dynamic registrations,
visibility, stable ranking, extraction and intercepted parser validation.

After login or OAuth refresh, the selected profile caches a command audience
bound to its account and instance. A verified `admin` role shows the full
surface. Other authenticated accounts see a compact task and connection surface;
an unavailable role check also uses that compact presentation and records the
uncertainty. Existing profiles without a cached audience retain the full surface
until authentication is renewed. Root help, root JSON, `discover`, and root shell
discovery share this policy. `--all-commands` restores the full surface.
Explicit command paths are always registered; this is presentation, never an
ACL or an authorization claim. Role changes are picked up on authentication.

## Compact home and first-run welcome

`src/welcome.js`. Bare human-terminal `jsn` always shows a compact home instead
of the grouped catalog. An unconfigured installation points to `jsn setup` and,
secondarily, `jsn --help`. A configured home names the selected local profile
and offers a few next commands; it never verifies credentials, probes an
instance, or reaches the network. No config-path or version banner is needed.
The `.welcomed` marker controls only the once-only greeting, not home versus
catalog selection. Marker claiming remains exclusive and mode 0600.

Machine formats, piped output, agent/CI environments, `TERM=dumb`, and the
literal `JSN_NO_WELCOME=1` retain their existing discovery behavior. Explicit
`--help` is a concise task directory; `--all-commands --help` is the exhaustive
command and global-option reference; explicit `--profile`
retains its picker contract. The home is width-aware and never prompts.
Successful interactive setup add-connection wizards end with one authentication
confirmation and one next command, not a preset recap and status table. Safety
defaults remain visible before acceptance; explicit auth commands are unchanged.

## Capability registry

`src/capabilities.js`. The single source of truth for command metadata the
middleware cares about. Each Command declares its capabilities once at the
definition site via `declareCapabilities(name, caps)`; factories emit the
declaration automatically (e.g. `buildDevCmd`'s existing `readOnly` flag).

The middleware **derives** the skip-lists (instance guard, daily checks,
legacy context-header metadata) and the mutation-guard path list from this registry — it never
matches `argv._[0]` against hand-written string lists.

Capabilities: `mutationSubcommands`, `noInstance`, `skipDailyChecks`,
`skipContextHeader`. Auth and setup declare `skipContextHeader` so profile
management does not display or probe the old instance's scope/user/update set.
Daily checks remain independently controlled.

> Replaced: hand-maintained skip-lists in `cli.js` plus the hand-written
> mutation registry in `mutations.js`.

## Record resolver

`src/resolve-record.js`. One deep module that turns a human identifier into a
record. `resolveRecord(sdk, { table, identifier, matchField, resource })` → the
record (with display values) or a standard `not_found` error; `resolveSysId`
returns just the id; `isSysId` / `unwrapSysId` are the primitives.

Behind the interface: configured human-field precedence for nonhex identifiers,
explicit `identifierField` disambiguation (including legacy/nonhex sys_ids),
exact lookup followed by sys_id prefix then suffix. Each query requests at most
two rows; multiple matches fail with `ambiguous`, zero with `not_found`. Errors
carry machine-readable `resolution` metadata. Explicit human fields never use
partial matching. Writes and runs pass `partial: false` for the record they
change, delete, submit, copy or execute, and for the parent a create lands on,
so a name or number that matches nothing is `not_found` instead of a record
whose sys_id starts or ends with it. Reads keep the partial fallback. `isSysId`
remains a 32-hex precedence heuristic, not a claim that other values cannot be
sys_ids. Commands do "resolve → mutate → report."

`src/records-engine.js` supplies shared in-process list/get/create/update/delete
operations. Generic records, ticket and table factories call this engine while
retaining their payload, confirmation, scope, picker and output policies. Read
commands accept explicit `--display-values raw|display|both`; omitted preserves
existing reference representation. No engine operation spawns another CLI.
Password fields are hidden in what the engine returns (`src/password-mask.js`): the
platform masks only the display value, so `--display-values raw` requests both values and
returns the raw shape. Internal reads that need stored values pass `displayValue: 'false'`.
`createRecord` and `updateRecord` send a payload's nonempty password fields in a PATCH of
their own with `sysparm_input_display_value=true`, after the other fields: sent raw the
platform stores readable text, and the setting changes how dates and references are read.
Send a record payload that may hold a password through them, not through `sdk.create` or `sdk.update`.
`verifyWriteBack` counts a password as stored when its field changed from what it held before.
List commands warn when date-time display values are not UTC (`zoneWarnings`);
the offset comes from the raw value beside each display value, so it costs no
request. Write commands say the matching rule in their epilogue
(`DATE_TIME_WRITE_HELP` in `helpers.js`) and warn when the payload itself holds a
`YYYY-MM-DD HH:MM[:SS]` value (`writeZoneWarnings` beside `zoneWarnings`); the
request is unchanged, since converting there would need the user's zone and DST. `--since` on `logs list`, `events list`, `events backlog`, `email queue`,
`records deleted`, `records history` and `flows executions` (and its `--until`)
goes through `timeClause` in `src/time-window.js`: `30m`, `2h` and `7d` count
back exactly (`RELATIVEGE`, or `RELATIVELE` for `--until`; days as `dayofweek`,
since `@day@` matches no row), and a date is compared as UTC, as any zone-less
date literal in an encoded query is. A date or time that does not exist
(`2026-25-11`, `24:30`) is refused before any request: the instance reads it as
an empty date, which matches every row for `--since` and none for `--until`.

> Replaced: ~12 divergent hand-rolled "query by identifier, throw if empty"
> copies across `_ticket.js`, `users.js`, `tickets.js`, `_generic.js`,
> `catalog.js`.

## Record watch

`jsn records watch` observes one record, or every record matching an encoded
query, through an AMB record-watcher subscription instead of polling the
table. `src/amb.js` owns the protocol
(ServiceNow's `/amb` endpoint speaks Bayeux/CometD long-polling, not
socket.io, so no transport dependency is added) and event normalization;
`src/record-watch.js` owns the observation session — bounds, cancellation,
state fetching, reconnect backoff and gap reporting.

A **record-watch event** is what the notification itself carried: table,
record identity, operation and any change list or embedded record. A
**fetched state** is a separate follow-up read attached as `event.state`
with `source: "fetched"`; it is never merged into the notification, and a
failed read becomes `state_error` rather than changing the event. The
default `auto` policy fetches only when the notification lacks detail.
On a query channel the platform labels each event `entry`, `change` or
`exit` (emitted as `match`), so a record leaving the query is reported.
`--operation` and `--on-change` filter in `src/record-watch.js`, since AMB
offers no server-side filter for either.

A **gap** is the window between a dropped connection and a successful
re-subscription. Record watchers are best-effort delivery: the platform does
not replay missed events, so the stream reports the gap (and the summary
reports `complete: false`) instead of implying a continuous history.
Observation is bounded by `--timeout` seconds or `--max-events`; Ctrl+C
unsubscribes and disconnects. Scheduling, retries across runs and user
notification belong to the calling agent/runtime.

AMB authorizes like a browser session: it reads session cookies and ignores
a bearer or Basic header on its own. `SDKClient.ambSession()` supplies them
from a gck credential or a warmed UI session (basic and OAuth profiles), and
fails with recovery guidance when the profile cannot produce one. The
platform sends a user who cannot read a record its notifications with the
field values withheld; a query watch passes those through without `record`.
Watch is read-only.

## Record command profiles

`src/record-command-profiles.js` owns table/alias/default-column, identifier,
reference representation, list projection and essential/supplementary relationship
policy for the migrated table and ticket factories. `src/record-profiles.js`
validates immutable definitions and builds actual commands through the existing
factories. `buildRecordProfile` accepts an additional declarative definition;
`buildProfileCommand` selects a bundled one. Executable hooks (scope checks,
show enrichment, custom resolvers) remain code and extend the configured command.
The command's `recordProfile` metadata is the same validated definition used to
implement it; it is not a separate discovery-only map.

## Essential related records

A specialized record profile opts in through `relationships.essential` entries
(name, table, foreignKey, columns, ordering, bounded limit). Its show operation
reads those children in parallel and attaches `_essential` results with records,
loaded count, visible-row/ACL coverage, truncation and an exact retrieval hint.
`--no-essential` skips those reads. Unavailable sources stay explicit; they never
become successful empty arrays. Profile hooks remain composable. Generic get
and supplementary metadata/counts are separate and never fetch these children
implicitly. UI policies declare actions as essential, replacing console-only
output with the same children in JSON and human record sections. Roles declare
their directly contained roles from `sys_user_role_contains`.

## Constrained table views

A table factory's `extraQuery` defines a fixed list filter, not a default that a
user query replaces. `src/constrained-query.js` combines that filter with
literal AND predicates and ordering. OR/NQ/dynamic directives are rejected
before requests because encoded queries have no portable grouping syntax that
would preserve the fixed constraint. Generic records retain unrestricted
encoded-query support. `b4rules` specifically constrains `when=before` and the
Boolean `action_query=true`; rule order is not the classification.

## Session

The composite answer to "which instance am I talking to, as whom, with what
credentials and flags?" — effective instance URL, active profile (name +
`read_only`/`skip_confirmations` flags), username for credential keying.

`src/session.js` owns session resolution and application. Commands can select
an instance or profile without mutating the saved active profile. `--instance`
alone selects the one globally saved profile with that URL, as `--profile`
would; a project config cannot pick the account. The active profile stays when
it already has that URL or none does, and several matches are a usage error.
Commands outside the mutation guard (auth, setup) pick their own profile for an
instance argument.

The provider's authenticated HTTP session is separate from this local identity.
Concurrent requests on one SDK client share session initialization; failed
initialization can be retried by a later request.
Its effective application and capture update set are selected through the
concourse picker API in `src/context.js`, with session readback before success.
Writing a `sys_user_preference` row does not synchronize an already-warmed HTTP
session. When selecting an update set, select its application first, then the
set. A flow's explicit transaction scope does not select its capture update set.

## Output envelope

Everything a command emits goes through `app.output` (`src/output.js`).
Formats: `auto`, `json`, `markdown`, `styled`, `quiet`, `csv`, `tsv`, plus `--get`
(or `--select`) for JSON path extraction into the envelope.

Machine JSON is compact and omits top-level `summary` and `breadcrumbs`.
`--verbose` restores those coaching fields and two-space JSON indentation.
Record data, pagination, context, notices, errors and metadata are retained,
except that a create or update prints its short form by default (below).
Extraction uses the same resolver for dotted and bracket array indexes;
`--raw` prints selected strings without quotes and other selected values as
compact JSON. Extraction bypasses interactive selection. Human formats and
quiet's data-only shape are unchanged; quiet's short flag is now `-S`.
The adapter gives every declared `query` option the `-q` alias and rejects
`-q` on commands without query support.

Table API list reads suppress reference links by default through shared read
parameters. `--include-reference-links` omits that default; explicit provider
parameters from metadata and inspection callers still take precedence. Write
requests are unchanged. Counted list pagination adds boolean `hasMore`, derived
from offset, limit and total without another request. Unknown totals omit it.
CSV and TSV share flat-row projection and stderr-only notices: a pagination line
when `hasMore` or `has_more` is explicitly true, then each `data.warnings` entry
once, leaving out the list-cut warning the pagination line repeats. Markdown
prints the same warnings on stderr. The CSV and TSV header names every key any row has, in
first-seen order, so a later row's extra column is kept and empty where a row
lacks it. An empty list prints a header row from
`data.columns`, `sys_id` first; without columns it prints nothing. TSV uses real tab separators and LF record endings;
backslash, tab, LF and CR inside headers/cells are backslash-escaped in one pass.
These scalar formats prefer display labels over IDs and collapse null/missing
cells to empty strings; use JSON for retained structure and metadata.

- **Typed shapes / side-channel keys** — the declared way a command tells the
  styled writer what it's emitting: `records`/`columns`/`table`, `relationships`,
  `_context`, `_attachments`, `_variables`. Documented on `writeStyled`.
- **`_formatted`** — a Command may pre-render its styled view as a string on
  `data._formatted`; the writer prints it verbatim (and suppresses the raw
  field dump). JSON/quiet formats ignore it, so attach it non-enumerably
  (`Object.defineProperty`, as `catalogitems show` and flow inspection do) —
  an enumerable `_formatted` ships the rendered tree inside the envelope.
  This is the honest escape hatch — 15+ commands use it. Domain-specific
  visuals (e.g. `auth status` badges) belong in the Command that owns the
  domain, rendered into `_formatted` — **not** as special cases inside
  `output.js`.
- **One format resolution.** `resolveRequestedFormat(argv)` (`src/cli.js`) is
  the single policy for which format a command line asked for, and the format
  middleware applies it. A parse-time failure never reaches that middleware, so
  the failure renderer calls the same function on argv from
  `LocalCLI.parseGlobalOptions` (the adapter's own parse, in tolerant mode) —
  never a re-scan of raw tokens. Precedence: the shortcut flags
  (`--json`/`--quiet`/`--styled`/`--markdown`/`--csv`/`--tsv`) beat `--format`, and the
  last shortcut applied wins (`tsv` > `csv` > `markdown` > `styled` > `quiet` > `json`).

A create or update prints the record, the fields it set or changed and what went
wrong. `sdk.create` and `sdk.update` register each Table API reply with
`noteWrite` (`src/write-output.js`), and `App.ok` shortens registered replies for
every command; keys a command adds itself, such as a note or a verdict, always
print. A handler that read the record first passes it as `before`, so a field the
platform moved also prints. `meta.omitted` names what was left out, `meta.warnings`
repeats a failed write-back check in JSON, and `context.instance_url` names the
instance. `--full`, `--get` and `--out` read the whole result. A handler that
spreads a reply into a new object loses the registration and prints it whole, so
add keys with `Object.assign(reply, ...)`.

## Catalog ordering

`catalogitems search/describe/order` uses the native Service Catalog API for
requester access and fulfillment. Ordering is a declared mutation with its own
confirmation and read-only guard. It is exempt from development capture-context
selection because it submits runtime business requests, not metadata changes.
A preview only reads and never posts; unknown submission outcomes never cause
automatic replay. Inputs are catalog variables, not arbitrary fields on an RITM
or request header. Item inspection is one command — `catalogitems show`, with
`describe`/`inputs` as aliases — that resolves the item through the requester
catalog API first (by full sys_id, or by exact name through a bounded catalog
search of up to 100 matches) and reports which source answered
(`variables_source`). A search that fills the bound reports that it may be
truncated and asks for the full sys_id instead of claiming the item is not
requestable. A name that the catalog API cannot serve falls back to the
definition resolver for an admin/definition view. A 401/403 from the catalog API
is reported and is never bypassed through the Table API. When the catalog API
answers, it may also make one projected `sc_cat_item` read for definition-only
fields (`flow`, `workflow`, `delivery_plan`/`execution_plan`); a denial leaves
`definition_fields_read` false and never blocks the requester view. Provider
category objects are read by their `title` (not stringified as
`[object Object]`), and an absent `active` value stays `null` instead of being
invented. Questions keep their provider metadata — `{name, label, type,
friendly_type, mandatory, instance_supplied, active, read_only, order,
default_value, display_value, id, help_text, max_length, reference,
reference_qualifier, attributes, choices, group}` — plus required names and
`variable_tree`, which preserves container/variable-set nesting. A choice
reports its submitted `value` separately from its display `label`, so a caller
can answer with `128` while the requester sees `128 GB`. Layout entries
(containers, labels, HTML and rich text blocks, breaks, UI macros) are not
questions and are omitted from `variables`, but their children are still
walked, including children of an inactive container. If the catalog API returns
an item without a variable list, the definition fallback is tried; if that is
also denied, `variables_reported` is false and both errors are reported rather
than presenting an empty question list as fact. "Requested for" is
instance-supplied — the API marks it mandatory, the instance fills it from the
session, and `--requested-for` overrides it — so it is reported separately and
never blocks an order. `order` refuses a locally provable missing mandatory
answer before the confirmation boundary and reports unknown names without
blocking. `order_now` answers with the request (REQ); the requested item
(RITM) identity is a follow-up read whose failure still reports the placed order
and never triggers a resubmission. `catalogitems variables` is the definition view
for building items: it joins `item_option_new`, `io_set_item` and
`question_choice` on raw sys_ids, refuses a row that points at another item, set
or question, and reports each capped read's `has_more`. `catalogitems variables
add` is a customization (it needs scope and update set context), refuses every
invalid spec, an unattached or ambiguous set, an unknown table and a duplicate
name before its first write, and verifies the variable and choices by read-back.

## Case views

`cases` reads the caller's own accessible cases through the authenticated Table
API; nothing here changes a record. "Case" is application-specific, so the table
is detected from the known case applications in presentation order
(`sn_customerservice_case`, then `sn_hr_core_case`), named with `--table`, or
selected with `--hr`. Detection distinguishes a table that is not installed
(available: false) from access denied (HTTP 403, `forbidden`) and never reports
an unreadable source as an empty result. `cases tables` reports the same probes
per application. HR support is this generic path plus the explicit HR table;
employee self-service visibility remains the account's roles and ACLs, so an
administrator session is not evidence of an end-user view.

## Catalog item enrichment

`src/commands/catalog/enrich.js`. `enrichCatalogItem({ sdk, instanceUrl,
sysID, item?, apiItem? })` → an enriched catalog item: questions from the
requester catalog API (or the definition fallback), container nesting,
choice/default metadata, and flow/workflow/delivery-plan names from a definition
row. `resolveCatalogItemForShow` is the requester-first identifier resolver used
by `show`/`describe`/`inputs`; `catalog-order.js` reads the same catalog API
payload and `shapeVariables` output. Pure async data-shaping — no yargs, no
output formatting. `catalog.js` keeps wiring, create/submit, list.

## Knowledge search

`knowledge` (`kb`) searches and reads through the native Knowledge API, keeping
article access decisions on the instance. It never retries via the Table API.
Search text is passed as a query parameter, not interpolated into an encoded
table query. Article HTML stays intact in JSON and renders as Markdown for
humans. Read commands omit parameters that explicitly increment view counts.

## Docs data layer

`src/commands/docs/{db,client,index,ingest,refresh,sync,snapshot,service-snapshot}.js`.
SQLite/FTS5 schema knowledge lives in `db.js`; `index.js` is the shared
hosted/local search engine, and the local indexing helpers serve the site
worker and local docs service. `docs.js` command handlers stay thin: argv →
options → `app.ok`; hosted and local-service search and reading call `client.js`
(`searchHostedDocs`, `getHostedDoc`, `getHostedDocsStatus`) over HTTP rather
than running SQL directly.

## Table behavior inventory

`src/table-behavior.js` is the read-only discovery layer behind
`jsn tables behavior <table>`. It inventories accessible configuration for a
table and its ancestors: business rules, client scripts, UI actions, UI policies,
server data policies, dictionary entries, dictionary overrides, notifications,
access controls, styles, view rules and flow record triggers. It never executes
scripts, flows or notifications, evaluates conditions, or claims to predict which
artifact runs for a record.

A **behavior category** is one artifact family with a fixed layer. Client
requirements (`client_scripts`, `ui_actions`, `ui_policies`) stay distinct from
server enforcement (`business_rules`, `data_policies`); a client mandatory field
is not server-enforced. Each item carries a stable **behavior reference**
(`{ kind, source_table, sys_id }`) for later direct retrieval.

An **association** is `direct` when the artifact's table field equals the
requested table, or `inherited` otherwise. **Association detail** records the
basis: `exact_table`, `ancestor_table` (platform inheritance, business rules and
UI actions), `ancestor_applies_extended` (`sys_script_client.applies_extended`),
`ancestor_inherit_flag` (`sys_ui_policy.inherit`, `sys_data_policy2.inherit`), or
`global_actions` (`global` business rules and UI actions). Access controls carry
the clause that matched instead of a table field: `direct_table`, `direct_field`,
`direct_table_wildcard`, `ancestor_table`, `ancestor_field`,
`ancestor_table_wildcard`, `global_all` and `global_field`. Dictionary rows with
no element are **table-level rows** (`level: table`) rather than columns.
`sys_overrides` links are preserved as **override evidence**; effective override
resolution is not simulated.

Results are **ordered by the instance query**, never by sorting a returned page,
so continuation stays stable: business rules by `when` (platform phase order,
missing last) then `order` then `name`; UI actions by `order` then `name`;
client scripts, notifications, styles, view rules and flows by `name`; access
controls by `name` then `operation`; dictionary categories by `element`; policies
by `order` then `name`. Rows missing a primary sort key are fetched in a second
`ISEMPTY` phase so they sort last.

A **category status** is `complete`, `partial`, `unavailable` or `unsupported`.
`unavailable` (permission, missing table, malformed response) and `unsupported`
(missing required field/layout) are never empty results. `partial` covers
continuation, response-budget truncation, child-read failures and
ACL-restricted fields. Results describe **accessible configuration** only.

Discovery defaults to active configuration, applies per-category bounds
(`--limit`, default 200, max 500) and a response-byte budget (`--max-bytes`,
default 524288, max 1048576).
Oversized items are omitted whole with explicit truncation metadata; script,
message and notification bodies are never requested or cut. A **behavior
cursor** is a stateless per-category phase+offset token tied to the table and
filter signature; it provides continuation, not snapshot isolation. Reading
fields from `sys_dictionary` before filtering means a missing plugin/layout
produces an `unsupported` status instead of an unfiltered query.

**Flow coverage is record triggers only** (`sys_flow_record_trigger`). Flow
templates and other trigger families (timer, catalog, REST, SLA) are reported as
`unsupported` with the trigger type named, because the platform exposes no
table-scoped join for them; no text match over flow definitions is guessed.

## Table audit status

`src/table-audit.js` is the layer behind
`jsn tables audit <table> [--field <name,name>]`. It reports what the platform writes
to `sys_audit` and `sys_audit_delete` for one table, from bounded GET reads: the
`sys_db_object` chain, the `sys_schema_attribute` ids of `no_audit`, `audit`,
`audit_type` and `no_audit_delete`, their `sys_schema_attribute_m2m` rows for the
chain, every `sys_dictionary` row of the table and its ancestors, the
`sys_dictionary_override` rows of the chain that override attributes (no read for a
table that extends nothing), and three `sys_properties`. A read returning more than 2000 rows is refused, not half used.
One field's verdict is `data.field`; several are `data.fields`. `jsn columns show`
reuses the layer for its `_audit` block, which carries an `error` instead of a
verdict when a read fails. It passes its own `sys_dictionary` read instead (the
chain's collection rows and that column's rows, also its record): the verdict is
whole, the lists over every column cover only those rows, and the 2000-row refusal
does not apply.

- **Table audit** is the Audit tick on the table's own collection row. It does
  not inherit; an audited ancestor is named so the gap is visible.
- **Mode** is `whitelist` when that row carries `audit_type=whitelist`; then
  only columns with `audit=true` are audited.
- **Column verdicts**, first match wins: table off; `sys_*` except
  `sys_class_name` and `sys_domain_id`; encrypted types (`password`,
  `password2`, `glide_encrypted`); whitelist; `no_audit` by presence, whatever
  its value. When a column has rows on the table and an ancestor, the nearest
  row wins.
- **Dictionary overrides** with Override attributes ticked replace the column's
  whole attribute list, on their own table and on the tables that extend it; the
  nearest one wins, also over a row an extending table holds itself. Both rules are from ServiceNow's
  [Define a dictionary override](https://www.servicenow.com/docs/r/platform-administration/table-administration-and-data-management/t_DefineADictionaryOverride.html).
  The verdict names the override and carries it as `override`. An override with no
  base table, or with no attributes, is not counted, and the verdict says so: an
  instance saved each without an error and it changed nothing, which the page does
  not cover. `audit include|exclude` never suggests an empty value for that reason;
  a non-empty one that carries neither attribute, or the opposite one, does the work.
- **Inserts** are audited only on an audited table with
  `glide.sys.audit_inserts=true`. **Updates** follow the table tick.
- **Deletes** go to `sys_audit_delete` whether or not the table is audited,
  unless its collection row carries `no_audit_delete`, it is listed in
  `glide.db.audit.ignore.delete` (a set property replaces the documented
  default list), or it is a `sys_` table missing from
  `glide.ui.audit_deleted_tables` (its documented default list while unset).
- **Reads** are never audited.
- **Properties**: an empty `sys_properties` read is refused, never taken as
  "unset, defaults apply"; the Table API filters rows a non-admin cannot read.
- **Attribute sources**: verdicts follow the `attributes` string. Attribute
  rows exist only for `no_audit` and `no_audit_delete` (`audit` and
  `audit_type` have no `sys_schema_attribute` record on dev485581, so they are
  reported as string only). Rows join on the raw dictionary sys_id, and every
  disagreement between the two sources is listed.

Not modelled: the undocumented `glide.db.audit.enable_audit_inserts`, and an
ancestor's `no_audit_delete` or whitelist mode.

### Audit switches

The read is `jsn tables audit <table> [--field <name,name>]`. Each change is its own
verb under it, so the read stays a read and the mutation guard sees a real path:
`audit enable|disable <table>` set the collection row's `audit`, `audit deletes
<table> on|off` adds or removes `no_audit_delete`, and `audit exclude|include
<table> <field>` add or remove the column's `no_audit` or, in whitelist mode,
remove or add its `audit=true`. One verb per run; a bad field name or state is
refused before the first request, and an unknown or inherited field is refused
after the status read and before the first write. `audit deletes` changes only
`no_audit_delete`; when the ignore list or the `sys_` rule still decides, the
summary says so.

- **Own rows only**: a column whose nearest row is on an ancestor is refused,
  naming the ancestor, because changing it there changes every table that
  extends it. So is a column a dictionary override governs on this table, naming
  the override, because the column's own row decides nothing there.
- **Order**: the attributes string is written first (other attributes are kept
  as they were), then the matching `sys_schema_attribute_m2m` row is re-read by
  the dictionary row's raw sys_id and attribute id, and created or deleted only
  if the platform has not already brought it in line. `audit` has no attribute
  row, so it is written to the string only.
- **Guards**: preview without `--yes`; a state already in place writes nothing;
  the dictionary row's scope is checked against the verified intended scope
  before the first write.
- **Verify**: the status is read again; the change holds only when that read
  shows it and the string and attribute rows agree for that attribute. A
  failed write or a disagreeing re-read lists the writes made and exits 1.

## Related rows on show

`src/commands/_show-children.js` reads up to 100 child rows for `restmessage
show` (`_methods`), `soapmessages show` (`_functions`) and `aliases show`
(`_connections`). The rows are data in every format, with `has_more` and the
row ACL caveat, in the form `--display-values` asks for; a row whose parent
reference is another record is an error. `import show` puts its row count in
`_import_rows`. Import sets have no name, so `import show` reads a value that is
not an import set number or sys_id as a data source name (its newest set) or a
transform map name (the newest set in its staging table, whoever loaded it), and
records which in `_resolved_from`. These hooks never write to stdout:
`buildDevCmd` passes the lines an `onShow` hook returns to the styled view.
Ticket commands and profiles with essential relationships ignore them.

## Certificates, OIDC providers and JWT providers

`src/certificates.js`, `src/oidc.js` and `src/jwt.js` read `sys_certificate`,
`oidc_provider_configuration` and `jwt_provider` with `jwt_keystore_aliases`,
and never write. Days left are counted from the local clock against the raw UTC
`expires`; the stored `expires_in_days` is refreshed by a job and goes stale.
A certificate's uses are the reference fields that hold one, listed in
`CERT_USES`, plus what names a protocol profile that holds one
(`PROFILE_USES`: connections, REST messages and methods, SOAP messages and
functions, OAuth registries); a use table that is denied or missing is
unknown, never unused. OIDC registries are `oauth_oidc_entity` rows joined on
`oidc_provider_configuration`; claim validations are `jwt_claim_validation`
rows joined on `oidc_provider` or `jwt_provider`. Reads name their fields, so
`client_secret`, `signing_key_password` and `key_store_password` are never
fetched. A child row that names another parent is an error, not data.

`src/oidc-discovery.js` fetches only the metadata URL a provider names and the
`jwks_uri` its document gives, with plain `fetch`, no credentials and no
instance headers, HTTPS only, ten seconds and 1 MB at most, and each redirect
checked as the first URL was; a loopback host is fetched only for a URL typed on
the command line, never one read from the instance;
a URL holding a `{placeholder}` is not fetched. The expected issuer is the
provider's `issuer_uri`, or else the metadata URL less
`/.well-known/openid-configuration`. `src/certs-audit.js` reads up to 1,000 rows
of each table and looks a JWT key's keystore up by sys_id before calling it
missing. `src/jwt-token.js` decodes locally: the token comes from `--file` or
stdin, is never sent or printed, and parse errors do not quote it. HS tokens are
not checked, as jsn takes no shared secret.

`src/oidc-jwt-write.js` creates and updates `oidc_provider_configuration`,
`jwt_provider` and `jwt_claim_validation` rows, and updates
`jwt_keystore_aliases` rows, with the Table API. Inputs are checked before any request; a name is refused when another
row has it; an update sends only the fields that differ after the record's scope
is checked; each write is read back by sys_id and a field that did not hold
exits 1; every read names its fields, so a password column is never requested.
The platform's business rules on `jwt_keystore_aliases` open an RSA key's
keystore with its Signing Key Password on insert and update, accept only an
active `key_store` or `bcfks_key_store`, and sign EC keys only from KMF, so jsn
creates no key, refuses HMAC and KMF keys, EC algorithms and other keystore
types before writing, and never writes a password field or an `oauth_entity`
row.

## REST message call log

`src/restmessage-logs.js` is the layer behind
`jsn restmessage logs <message> [--status 404|4xx] [--endpoint <text>]`. It
resolves the message as `restmessage show` does, reads up to 100 of its
`sys_rest_message_fn` rows (more is refused, and a row whose `rest_message` is
not the message's raw sys_id is an error), then one bounded, newest-first page
of `sys_outbound_http_log`.

- **Matching is by URL.** A log row links only to the script that made the call
  (`source_table`, `source_record`), never to the REST message. Each method's
  endpoint, and the message's own while a method has none, cut at its first
  `${variable}`, `?` or `#`, gives a host and a directory (the path up to its
  last `/`, or the whole path when it has one segment, such as `/v1.0`). A
  method copies the message's endpoint when it is created and keeps it after
  the message's changes, so the message's is left out once every method has
  its own. A call matches when its
  `url` starts with one of the hosts and contains one of the directories
  (`urlSTARTSWITH` ORed, then `urlLIKE` ORed); a directory of `/` drops the
  directory condition. The directory, not the whole endpoint, is what a
  `setEndpoint()` to a sibling resource still shares, and it keeps a near-named
  `/payroll-legacy/` apart from `/payroll/`. A call sent to another host or
  directory is not found. An endpoint whose host is a variable, that is not
  http or https, or whose directory holds `^` is reported in
  `unmatched_endpoints`; with no host left, the log is not read.
- **Credentials never leave the layer.** `request_headers`, `response_headers`,
  `request_query` and the query part of `url` have the value of any credential-named pair (authorization,
  cookie, token, secret, password, a name ending in key, signature, session)
  replaced with `[redacted]`, in line, Java map, JSON and query-string form, and
  a `user:password@` in a URL becomes `[redacted]@`. Bodies are not in
  `sysparm_fields`. There is no opt-out; `records list` reads the raw row.
- **What a row holds depends on the method's HTTP log level.** Basic, the
  default, writes no headers. Calls through a MID server name it in
  `mid_server`; its `ecc_queue` rows are a breadcrumb, not read.
## Scheduler health

`src/scheduled-job-health.js` is the layer behind `jsn scheduledjobs health`
and `jsn scheduledjobs why <job>`. Both make bounded GET reads only. Health reads
`sys_cluster_state`, then five lists, each `--limit` rows with a lookahead row
that marks it truncated:

- **Overdue**: `sys_trigger` rows Ready or Queued whose next action is more
  than 60 minutes past, leaving out Disabled and startup triggers and the
  `ALL NODES`, `ACTIVE NODES` and `PRIMARY NODES` template rows.
- **Erroring**: state Error or Permanent Error, or `error_count` above zero.
- **Dead node**: a parent trigger (`parent` empty, not a startup trigger)
  whose `system_id` names a node that `sys_cluster_state` does not show
  online. Rows the server returns for a node group or a live node are dropped.
- **Inactive Run as**: active `sysauto_script` rows whose `run_as` user is
  inactive.
- **Long runs**: `syslog_transaction` scheduler rows over 3,600,000 ms in the
  last 7 days.

The long-run scan is the slow one: on dev485581 `syslog_transaction` held
277,989 rows for 7 days and the scan took 10 to 19 s of a 12 to 23 s run. It
waits 20 s by default, the limit `records references` gives a wide count, or
the `--timeout` budget when one is given. When it passes, jsn sends
`cancel_my_transaction.do` in its UI session and still reports the five
lists that finished; the long-run list has `items: null` and a `not_read`
reason, never an empty list, that says `--timeout` waits longer; the result is
marked `partial` and exits 1.

`why` reads the same table for one job, within the ordinary request budget. A
timeout there is handled the same way: the trigger, node, Run as and history
findings stay, `long_runs` is `null`, a `long_runs_not_read` finding gives the
reason, and the result is `partial` and exits 1, so "no cause found" never
stands for a check that did not finish. Both commands also report the read as
not read when the instance ends it first, as its 60 s quota for Table API
requests does by default; any other error still fails the command.

An empty `sys_cluster_state` read is refused before any trigger is read: it is
an ACL-filtered read, and judging nodes from it would call every pinned job dead.

`why` takes a job name or sys_id. It finds the `sysauto_script` row (its child
classes share the table), then its triggers by `document_key`, the job's raw
sys_id, because a child class's trigger names the child table in `document`.
With no job definition it falls back to a `sys_trigger` row by name or sys_id,
which covers triggers with no document, such as PA Forecast Job Schedule on
dev485581. It then reads the Run as `sys_user` by raw sys_id, the nodes, the
newest windows of `sys_scheduler_job_history` by the trigger's
`job_classification` (checked in `sys_db_object` first; the table keeps 7 days
in 15-minute windows, times in ms), and scheduler rows over an hour in
`syslog_transaction`. Every joined row is checked against the key it was read
by.

- **Findings**, by job: `job_inactive`; with no trigger, `on_demand`,
  `ran_once` (the platform removes a run-once trigger after it runs) or
  `no_trigger`. By trigger: `trigger_disabled`, `paused`, `error_state` or
  `errors_recorded`, then `overdue` and `dead_node` with the same rules as
  health. Then `inactive_run_as` or `run_as_missing`, `conditional` (the
  condition script is not evaluated) and `long_run`.

Not modelled: whether a conditional job's condition returns true, worker
thread starvation, and jobs on `sysauto` classes outside `sysauto_script`
(scheduled reports, PA jobs), which `why` reaches only through the trigger
fallback.

## Flow inspection

`src/flow-inspection.js` is the single deep module for `flows show` and the
interactive flow picker. `inspectFlow({ adapter, identifier, instanceURL,
depth })` delegates remote flow/custom-action inspection through the narrow
adapter, then owns depth normalization, recursive subflow traversal, custom
action expansion, caches, cycle handling, nested failures, and `_formatted`
rendering. `src/commands/flows.js` only adapts yargs/App output to this seam.

## Legacy Workflow Editor inspection

`src/workflow-inspection.js` is the read-only reader for the legacy Workflow
Editor (`wf_workflow`, `wf_workflow_version`, `wf_activity`, `wf_transition`,
`wf_condition`, `wf_stage`, activity configuration in `sys_variable_value`).
`jsn workflows` exposes it; `jsn flows` remains Flow Designer and the two are
never conflated. It resolves a workflow by name, workflow sys_id or version
sys_id, selects the requested or published or newest version explicitly, and
keeps every activity, condition, transition and definition sys_id. A version's
definition is **design-time configuration**, not evidence of what executed.
Missing definitions, dangling links and ACL-blocked components are reported in
`integrity`/`coverage` and never rendered as empty data. The reader issues only
Table API GETs and requires no checkout. `listPublishedWorkflowVersionsForTable`
is the reuse seam for table-behavior discovery; it reports the named table
association only and does not discover script-started workflows.

The flat `transitions` JSON remains compatible; `transitions_by_activity` adds
name/sys_id-ordered source groups (including terminal activities) with outgoing
edges ordered by destination name then transition sys_id. `loops` reports cyclic
strongly connected components (including self-loops), every participating edge,
and members entered from outside the component. Analysis is in-memory only.
`coverage.loops_found` counts observed components, not every simple cycle;
`coverage.loop_detection_complete` requires complete activity/transition reads
and known endpoints. Incomplete detection must never claim no loops. Graph
completeness is independent of missing conditions or activity definitions;
existing integrity findings remain visible. Reaching a transition query bound
sets `coverage.transitions_truncated` and makes overall coverage incomplete.

`src/workflow-steps.js` numbers already-loaded activities by iterative depth-first
preorder from the selected version's `start_activity_id`. Outgoing edges prefer
unconditional or `Always`, then destination name/ID, condition name/ID and edge
ID (locale-independent). Already-numbered activities are never revisited.
Unreached activities append by name/ID and are labelled as not reached from start.
`steps` exposes `{ number, sys_id, name, reached_from_start }`; `step_order` names
`start_traversal` or `stable_fallback` and supplies a fallback reason when the start
is missing/unreadable or topology cannot be read. Fallback numbers do not claim
flow order. Partial topology is explicitly described as observed only.

Every transition adds `is_sequential`: only one preferred edge to the next
reached step can be implicit, so parallel conditions remain visible. Fallback
and unreached steps hide no edges. Human `STEPS` prints numbered activities,
terminal markers (only with complete topology), and non-sequential exceptions;
`LOOPS` uses those same numbers. Only edges within a detected cyclic component
that return to an earlier/equal step get the closing `↺` marker. This changes no
SCC membership or completeness semantics. Record IDs, including IDs embedded in
scripts/free text, are not redacted. Opt-in `--config` renders nonempty fields
under each step; `--step` retains full values rather than bounded previews.

Configuration variable definitions supply `internal_type` and `reference`, not
an element-name-to-table map. Typed values retain their raw strings in
`configuration`; `configuration_values` adds `raw_value`, `display_value`, `type`,
`reference_table`, and (for references) `resolution`. Platform display values
are preferred; unresolved reference/list values follow their declared table's
display dictionary (including inheritance and conventional name/number columns).
Metadata is cached per table and target IDs are deduplicated into bounded GET
batches for the whole inspection. Missing/unreadable targets retain the ID with
an `unresolved reference` marker. Only `glide_duration` epoch offsets become
human durations; real date fields and already-formatted durations stay intact.

## Flow Designer action definition

`src/processflow-actions.js` owns the resource-specific action lifecycle.
A complete **action definition** is Process Flow metadata plus executable
`steps` from `/step_instances`, including inputs, outputs, scripts and mappings.
The `sys_hub_action_type_definition` row alone is only the **parent**, not proof
of an executable action. Create combines a source document's executable fields
with the new parent's own defaults and binds new steps to that parent. Create
rejects persisted step IDs and parent bindings before allocating a parent.
Update requires a full target document, preserving state and reserved output IDs.
A **verified save** compares persisted executable fields after the PUT in both
directions. Only known empty defaults and server UI metadata are normalized. A
**test dispatch** only returns a context ID; a **completed action test** also
requires `COMPLETE`, blank error fields and actual declared runtime outputs.
Neither operation implies publication.

## Flow Designer terminal orchestration

`src/flow-designer-interactive.js` owns guided prompts and target selection,
not provider persistence. A guided action produces a complete executable
source definition from discovered step schemas; a guided flow produces the
existing create/update manifest. Both reuse the SDK/domain lifecycle and its
readback. Editors clone saved definitions and change only selected fields.

A **prompt-capable invocation** requires `canPrompt()` and `FormatAuto`, with
no explicit definition data, output-map or `--get`. Optional parser identifiers
are validated by handlers outside that mode. Cancellation and refused wizard
save confirmations never allocate a parent or dispatch a mutation. Flow Designer
usage errors opt into the shared renderer's JSON envelope with
`error.jsonEnvelope = true`; other command families retain legacy stderr usage
errors and all usage errors keep exit status 2.

## Flow error-handling reconciliation

`src/flow-create.js` uses the provider's Flow Logic insert shape for top-level
Try/Catch and parents main and error actions to their generated UI identities.
A verified draft compares insert acknowledgements with persisted identities,
definitions, typed input values, order, parents and connections before Autosave.
Error actions reconcile by the ordered existing Catch children and require the
same action type. Listed children receive partial input updates; omitted children
remain unchanged. New children append after every existing step. Duplicate step
identities/orders, incomplete pairs and ambiguous children stop before writing.
Only explicitly requested reparenting is masked during preservation checks, and
its exact target is verified separately. Neither creation nor editing publishes,
activates or executes the flow.

## Flow manifest step references

Flow create and update allocate existing/new action and logic identities before
resolving values. Step orders are manifest aliases, not provider parent or Catch
connection identities. Parent targets must be child-capable logic; Catch targets
must be Try blocks. Missing, ambiguous, conflicting or cyclic links are refused
before writes. Forward references use the same allocation pass as earlier steps,
and a new step's outputs come from its action type or subflow definition.
Flow Designer resolves a step only by its UI identity, so `{{step_2.record}}` and
`{{Create Record_1.record}}` (when one step has that name) are translated to it; the
trigger keeps its own `{{<name>_1.<output>}}` form. A pill with no producing step or
field is refused with the pills that resolve, and an If, Else If or Do until
condition is refused unless each part is a pill followed directly by an operator.
The final surviving existing-plus-new plan is checked across both step sources,
excluding deletions. Each Catch pairs uniquely with a compatible sibling Try;
parent ancestry and connection contradictions reject before acquiring a lease.
Explicit top-level Try/Catch declarations cannot be combined with errorHandling.
Condition fields belong only to If/Else If and assignment values only to Set Flow
Variables. Assignment values use the existing string/pill wire contract (not
arbitrary object coercion), resolve allocated identities and register their pill
bindings. Insert readback verifies supplied schema, metadata, wrapper mode/payload
and assignment content before Autosave; partial updates retain their narrow shape.

## Flow export round trip

`src/flow-round-trip.js` lets `flows update` take what `flows export` prints. It
exports the saved definition with the same code, compares the manifest with that,
and hands the planner only the differences, so a part the update dialect cannot
express (nested steps that share an order, say) still passes when it is unchanged. The
manifest is validated twice: for shape before any read, and strictly once reduced.
Values compare in export form, where a step pill names the step's order. A saved
step is found by order, or by exported name when one step has it. What a
whole-flow manifest omits is kept and reported, never deleted. A value or parent that
uses a step in `deleteSteps` never counts as unchanged, so it moves to the replacement
or is refused. No difference means no lease, no patch and no Autosave.

## Flow safe-edit session

`src/flow-safe-edit.js` owns the provider's `safeEdit` acquisition/read/release
contract around existing-flow patch, preservation verification and Autosave.
The session is a user-level edit lock, not a published snapshot, execution or
artifact deletion. Preview never changes it. Refuse pre-existing same-user and
other-user sessions; release only a newly acknowledged acquisition and verify
its absence. Creation does not acquire a session, but its patch leaves the creator
holding one on the new flow, so creation releases it at the end. It leaves a session
that names another editor, and reports a release it could not confirm. Stale or
unreadable freshness stops content writes. Ambiguous acquisition is
reported without guessing ownership; failed cleanup cannot return save success or
hide an earlier partial-write error.

## Table cleanup rules

`src/cleanup.js` reads `sys_auto_flush`. The stored `age` is seconds, so every
view gives it in plain units too, and `update` refuses an age with no unit.
`will_run` is false for an inactive rule, a rule with a match field but no age, or
a table whose `sys_dm_policy` is off, and null when the policy is unreadable. A
table with no policy row the caller can read is taken as having none, and its
rules still run. A rule row missing a field is refused, or listed as unknown. `show` adds the rule's newest
`sys_dm_run` row, and tells no run apart from an unreadable log.

The effect of a rule is its conditions plus `match field < now - age`, with now
taken from the instance's response `Date`. The cutoff joins every `^NQ` branch,
as the cleaner's does. A rule with no age and no match field runs on its
conditions alone, so it has no cutoff.
An unreadable count is an error, not zero. `update` previews by default, writes
only the fields that differ and reads them back. Creating, deleting and
switching rules on are outside this command.

## Performance Analytics operations

`src/pa-health.js` reads Performance Analytics collection state and never runs,
stops or changes a job. A run is one `pa_job_logs` row (state and run time) and
one `pa_job_run_stats` row (error and warning codes, through `pa_job_config`,
which names the job); each indicator source it collected is a
`pa_indicator_source_run_stats` row, joined by raw `job_config`. A job is
flagged on its latest log in the window: `collected_error`,
`collected_warning`, or `collecting` for an hour or more, the rule
`AnalyticsOverviewUtils` applies on Analytics Center's overview. A collecting
log's age counts from its creation on the instance's clock, from the reply's
`Date` header. `pa_scores_l1.indicator` holds the indicator's integer `id`,
not its sys_id, so the latest score per indicator is a Stats API maximum of
`start_at` grouped by that column and joined on `pa_indicators.id`. Only
automated indicators (type 1) collected by a scheduled job are judged: stale
after two periods of their frequency, never scored when they have no row.
A `pa_job_indicators` row whose indicator has no `id` points at a deleted or
unreadable indicator. Rows that name another job or run than the one asked
for are an error, not data.

`src/pa-diagnostics.js` reads `pa_diagnostic`, `pa_diagnostic_result` (the
current findings), `pa_diagnostic_execution` (runs) and `pa_diagnostic_log`
(each run's messages). `run` calls `sn_pa_diagnostics.PADiagnosticsAjax.start`
through `xmlhttp.do` with the parameters the Execute Diagnostics, Execute All and
Run Diagnostics actions pass, then follows the execution tracker. The tracker's
result names the execution, which is read back with its messages. The processor
checks `sn_pa_diagnostics.pa_diagnostic` itself and answers with a sentence
instead of a progress id when the role is missing; that answer is a refusal.
With a table, `PADiagnostics` runs only the diagnostics on that table
(`_getDiagnostic` filters on it whether or not a record is given); with a record
it also evaluates and drops stale findings for that record alone. `pa_diagnostic_result` rows cannot
be deleted by an admin through the Table API (its delete ACL has admin overrides
off), so a run is the only way a finding goes away. `mark` writes only
`pa_diagnostic_log.state`, the field with its own write ACL.

`src/pa-usage.js` reads `pa_indicator_aggregated_metrics` whole (up to 5,000
rows) and ranks it in JavaScript: a filter on `views` or
`average_load_time_in_seconds` is refused by those fields' read ACLs, and an
unreadable load time comes back empty, which jsn reports instead of ranking as
zero. Collection is on when `is_data_collection_enabled` is `1`. The cache
reader splits `pa_cached_scores.uuid` on `:` into indicator, breakdown and
element (and a second level when present); `from` and `to` are integer dates.
An entry is older than its indicator's scores when its `scores_modified_at`
is before `pa_indicators.scores_modified_at`.

## Performance Analytics snapshots

`src/pa-snapshots.js` reads `pa_snapshots`: one row per indicator, date
(`start_at`, yyyymmdd), and optionally one breakdown element (raw sys_ids in
`breakdown` and `element`), whose compressed `sys_ids` column holds the
comma-separated records behind the score. jsn reads exactly one row per
indicator, element and date; two are an error, never a pick. Records are read
from the indicator source's `facts_table` by `sys_idIN`, 100 ids per request,
and ids that do not read back are reported as unreadable. Compare uses the
`PASnapshot.getCompareIDs` sets: moved out (first date only), shared, moved in
(second date only). Retention is the indicator's `snapshot_periods` when
`override_periods` is set, else the entry of
`com.snc.pa.dc.keep_snapshots_for.frequency` for its frequency. `clean`
deletes `pa_snapshots` rows only, refuses over `--limit` before any delete, and
recounts afterwards.

## KPI Signals

`src/pa-signals.js` reads KPI Signals through the Table API and changes it only
through the platform's KPI Signals REST API, `/api/now/pa/predictive/<kpi>`,
which KPI Details calls: `GET` and `PATCH .../process` read and save a
configuration, `GET .../signals` runs detection and saves what it finds, and
`POST .../signals/<signal>/actions` dismisses a signal (`dismiss`) or resets the
baseline at it (`ACCEPT`). The KPI is the indicator sys_id, or
`indicator:breakdown:element` for one first-level element; jsn checks the
element exists in its breakdown source's table before any write. A configuration
is a `pa_xmr_processes` row whose `indicator` and `breakdown` hold the
records' integer `id`, so every read and join goes through `indicator.sys_id`
and `breakdown.sys_id`. Signals (`pa_xmr_signals`), baselines
(`pa_xmr_baselines`) and actions (`pa_xmr_signal_actions`) hang off the
configuration's sys_id. Configurations with a second-level breakdown or a time
series are listed but not changed. A `GET .../process` for a KPI with no row
returns the defaults and saves nothing. Every write reads back and exits 1 on a
mismatch; the writes are data, outside the capture context.

## AI agents and MCP servers

`src/aiagents.js` and `src/mcp-servers.js` read AI Agent Studio and MCP
configuration and never run an agent. Agent, tool, workflow and trigger columns
are the ones the ServiceNow SDK's `AiAgent` and `AiAgenticWorkflow` writers set:
`sn_aia_agent_tool_m2m` (agent, tool), `sn_aia_team_member` (agent, team),
`sn_aia_trigger_configuration.usecase`, and `sn_aia_trigger_agent_usecase_m2m`
(`related_resource_table`, `related_resource_record`). A workflow's agents are
the members of the team its `sn_aia_usecase.team` names. Releases differ on the
active flag: on AI Agent Studio 9.1 `sn_aia_agent`, `sn_aia_usecase` and
`sn_aia_team` have no `active` column and the flag is on `sn_aia_agent_config`
and `sn_aia_usecase_config_override`, and a team member has no `usecase`. A
query on a missing column returns nothing and a write to one is dropped, so
`shape()` asks the dictionary which columns exist, and a record is active when
its own flag (where it has one) and its config are on. A run's agent is on the
execution task on some releases and only on the plan on others. The docs name the
execution tables and the MCP Server Console and MCP Client tables but not their
columns, so those are found in `sys_dictionary`: by the table a reference points
at, and by the labels the docs give. A missing `sn_aia_*` table means AI Agent
Studio (`com.snc.sn_aia`) is not installed, and the command says so. An auth
scope's `mcp_server` must be an `auth_server_connection.resource` (the platform's
`validateMCPServerForMcpAuthScopes` rule refuses anything else), so scopes are
matched to connections on that value. `mcp_known_client_pattern` reads take
`security_admin` with admin overrides off; rows the count shows but the read
hides are reported as hidden, never as none.

`src/aiagents-write.js` writes, through the Table API, the core records the
SDK's writers write: an agent is `sn_aia_agent` (ReAct strategy, channel
`nap_and_va`, `record_type` template, `internal_name` domain.scope.name), its
`sn_aia_agent_config` and a `sn_aia_version` V1, published when it has
instructions; a workflow is `sn_aia_team`, `sn_aia_usecase` (its instructions
in `base_plan`), its `sn_aia_usecase_config_override`, one
`sn_aia_team_member` per agent and a version. A trigger is a record trigger
(`trigger_flow_definition_type` record_create, record_update or
record_create_or_update) on the Now Assist Panel channel unless named, inactive
unless `--active`, with its `sn_aia_trigger_agent_usecase_m2m` mapping. A tool's
`target_document_table` follows the SDK's map from tool type. Switching an
agent or workflow off switches its config off, and creates one when it has
none; a write that fails or does not read back stops the rest and names what
was written; new instructions go to its published
version, or publish its newest version when none is published. The SDK's
default context processing script, which is a comment, is not written. Every input is checked before the first write; a failed step stops
the rest and the result lists what was written. The access ACL AI Agent Studio
adds is not made. `src/mcp-servers-write.js` checks an auth scope's server
against `auth_server_connection.resource` before writing, and refuses a
known-client write while the count shows patterns the read hides, since a
duplicate could not be ruled out.

## AI Search configuration

`src/aisearch.js` reads AI Search's configuration tables and never indexes,
publishes or searches. The state follows the AI Search Status page:
`glide.ais.enabled`, `glide.ais.initialized`, and a `sys_service` row named
`AISearch` for "requested"; an unreadable property makes it unknown, never off.
Indexed sources are keyed by table: `ais_search_source.datasource` and
`ais_ingest_datasource_stats.datasource` are references whose stored key is
`ais_datasource.source`, so joins use that value. A source with no ingestion row
in a history read that was not cut is never indexed; one whose last ingestion
started before the source was last updated needs reindexing, as the admin
console says. A profile in `DRAFT` has unpublished changes and one in `NEW` was
never published. `ais_publish_history` is not read: its read ACL takes the
`maint` role with admin overrides off, so the Table API refuses it to an admin.
Linked rows that name another parent are an error, not data.

## AI logs

`src/ai-logs.js` reads Virtual Agent and generative AI logs and changes nothing.
A conversation's messages (`sys_cs_message`) and topic runs
(`sys_cs_conversation_task`, `topic_type` to `sys_cs_topic`) point at it; a
message's `task` names the topic it ran under. NLU predictions are
`open_nlu_predict_intent_feedback` rows whose `app_document` is the
conversation's sys_id; `open_nlu_predict_log` extends `syslog` and rotates, so
it is not read. A generative AI call points at its usage row
(`gen_ai_usage_log`, which carries assists), its skill and any conversation,
and `sys_gen_ai_log_detail` and `sys_gen_ai_log_metadata` point back at it. A
usage row has no model of its own and takes the model of the call that points
at it. Message text, utterances, prompts and responses are personal data: lists
and summaries never ask for them, and one call's content is read only with
`--content`. Several read ACLs turn admin overrides off: the generative AI log
has a deny-unless ACL for admin and maint, and the entitlement tables ask for
`sn_sub_man.admin`, so a refused read names the role. Child rows that name
another parent are an error, not data. Model configs with logging off or a
sampling percentage under 100 are named as a gap in the log; they are not
changed here.
## Virtual Agent assistants

`src/va-assistants.js` treats a Custom Greetings and Setup record
(`sys_cs_context_profile`) as the assistant and reads its child tables by the
assistant's raw sys_id. A conversation gets the lowest-ordered active assistant
whose condition (an encoded query on `v_interaction_context`) matches, else the
unconditional one, normally the Default chat experience at order 1000; Now
Assist panel assistants (`model_type=nowassistpanel`) serve the panel and are
left out of that choice. A custom assistant uses the default's setup topic for
any type it does not set. Writes check what the platform checks: the setup and
promoted topic pickers' reference qualifiers (`CsContextProfile`), and the
business rules for order under 1000, one setup topic per type, the default's
four required types, six promoted topics, one search mapping, one message per
type and an AI Search fallback only while `glide.ais.enabled` is true. Types are
read from `sys_choice`, never hard-coded. Each change is read back, and the first
that does not hold stops the rest and exits 1. Channel credentials
(`sys_cs_provider_application.message_auth`) are named as set or not, never read.

## Virtual Agent topics

`src/va-topics.js` reads topics, and `update` changes only the compiled topic's
Active, Discoverable and Visible flags; it never creates, copies, publishes or runs
a topic.
A topic is two records: the design (`sys_cb_topic`, whose `graph` JSON holds
goals, nodes, edges and variables) and the compiled topic (`sys_cs_topic`, whose
`cb_topic_id` holds the design's raw sys_id). Publishing also keeps the published
design in `sys_cb_design_topic.compiled_topic`. Status follows Assistant
Designer: a compiled topic not published is a draft, and a design saved after the
compiled topic's `last_published_on` has unpublished changes; a design with no
compiled topic was never published. The read ACL on `sys_cb_topic` hides
system-category designs from admin, so those flows come from the published
design and their unpublished changes are unknown. Discovery is LLM when
`model_type` is `llm`, NLU when the topic has an intent or model, keyword when it
has key phrases; blocks (`library`) are never discovered. Nodes call a block by
its compiled topic's sys_id, a subflow by `sys_hub_flow_base` and an action by
`sys_hub_action_type_base` (definitions or snapshots). Script includes are the
class names a script calls (`new X(` and `X.y(`), less comments, the script's own
declarations and known platform API namespaces; a name built at run time is not
seen. Rows returned outside the ids asked for are an error, not data.

`update` writes `active`, `discoverable` and `visible` on `sys_cs_topic`, which
the Asset library's toggles set and conversations read at once; admin may write
them through the Table API (the write ACL overrides for admin and leaves out
system-category designs). The design (`sys_cb_topic`) takes create, write and
delete only from `maint`, so its description, name and settings are Assistant
Designer's alone. `sys_cs_topic` is an application file, so the write is held to
the intended scope and update set.


## Now Assist skills

`src/nowassist.js` reads Now Assist's skill tables and never runs a skill or
calls an LLM. A skill is a `sn_nowassist_skill_config` row whose `state` is
the choice 0 Draft, 1 Published, 2 Archive, 3 Deprecated, 4 Draft archive.
Whether it is on is its one `sn_nowassist_skill_config_status` row's `active`,
or the skill's own `active` when it has no status row, as AI Admin Hub's
`NAASkilConfigActivateToggler` reads and writes it. The status row also holds
`in_product_active`, `in_mobile_active` and their roles; ServiceNow's docs say a
skill that is on but not In Product Active does not appear. A
`sn_ns_skill_config_ui` row overrides how AI Admin Hub shows a skill by a
script, often to hide it, so the audit leaves those skills out unless `--all`. Families nest workflow > product >
feature through `parent`. `skill_table` and `skill_id` name what runs, normally
a `sys_one_extend_capability`; its providers are
`sys_one_extend_capability_definition` rows, made active and default by
`sys_one_extend_definition_config`, and its prompts are
`sys_generative_ai_config` rows on a definition, with `version`, `parent` for
the previous version and `state` (draft, finalized, published, archived).
Inputs and outputs are `sys_one_extend_definition_attribute` rows. Settings
are var sets whose variables come from the set's config type and whose values
are `sys_variable_value` rows keyed by the set's sys_id. Children are joined on
raw sys_ids, and a row naming another parent is an error. A side table that
cannot be read is unknown, never empty, and the audit draws no finding from it.

The writes (`src/nowassist-write.js`) go through AI Admin Hub's scripted REST
operation `now_assist_admin_console_api/util` (ACTIVATE_SKILL_CONFIG,
DEACTIVATE_SKILL_CONFIG, UPDATE_SKILL_CONFIG_VAR_SET), the call its pages make.
The script includes behind it are private to `sn_nowassist_admin`, and a
background script is refused in that scope, so there is no other way to run
them. Deactivating records a guided setup step in `sn_nowassist_gs_status`, as
the platform's own Deactivate does; that row is data and no update set captures
it. A skill with no status row gets one in global, so its write needs a global
selection. `set` reads every stored value of the var set before and after, and
a variable it did not name that changed fails the write. In Product Active is a Table API update of
the status row. The status row is a global application file and a var set is
one in its app's scope, so every write needs the verified scope and update set,
and is refused when the selection is another scope. A boolean variable is
stored as 1 or 0 and compared as a boolean.

## Skipped update review and impact analysis

`src/skipped-updates.js` owns instance-wide unresolved skipped-finding discovery,
read-only reviews, exact selected batch previews and per-finding verified outcomes.
A finding is a `sys_upgrade_history_log` row, not the customized artifact itself.
A **confirmed batch** binds the effective instance, selected IDs, explicit action,
evidence and snapshots to a SHA-256 token, or receives one interactive confirmation
only after the exact preview. Recommendations never choose or dispatch actions.

`src/impact-analysis.js` is a reusable pure module for current/base field comparison,
known dependency evidence and explicit unknown deeper effects. Provider adaptation
lives in `src/skipped-update-provider.js`, exposed through the SDK. A **revert** uses
the observed provider version lifecycle, never a generic resolution-field update.
Dispatch is not success; log and artifact readback are required.

## Core UI to Platform Analytics migration

`src/pa-migration.js` reports the migration and never changes it. Its summary
matches `global.MigrationStats.getSummary` with no dashboards named: a fully
migrated dashboard is a `par_coreui_migration_bridge_dashboard` row with
`is_last` true, `par_dashboard` set and no `compatibility_mode`; a partially
migrated one has a `compatibility_mode`, and the per-kind partial counts are
rows whose mode contains `widget`, `report`, `content_block` or `other`;
components are the latest `par_coreui_migration_bridge_component` rows naming
a component that is not `unknown`, grouped by `type`. Every count comes from
the Stats API, read strictly: a count that is not a number, or a grouped answer
that is not an array, is an error. Not migrated yet counts `pa_dashboards` and
`pa_widgets` rows with an `RLQUERY` that no bridge row names them, and counts
those a bridge row does name too: the two must add up to the table's total,
since an `RLQUERY` the instance cannot apply is dropped and both would equal
it. The properties are read with `glide.war`, which every instance has; when it
does not come back the profile cannot read properties, and no property is
reported absent.

## Flow execution

`src/flow-context.js` owns the `sys_flow_context` measurement shape. `normalizeFlowContext` resolves instance-specific runtime fields and reports `field_mapping` plus `missing_fields`; `sys_created_on` may describe context age, but it is not used as execution age or for derived runtime duration when the real start field is absent. `summarizeFlowContexts` provides local sample metrics, while summary commands may combine them with server-side Stats API counts. Dates and ages come from the raw UTC values, never the display values, which are in the user's zone; `run_time` is an Integer of milliseconds (its display value carries thousands separators), so `duration_seconds` keeps millisecond precision. `flows test`, `flows why` and `flows executions show` print the stored `run_time` and, beside it, `run_time_seconds`. `age_seconds` is the context's age from its start (`sys_created_on` when no start field is set) in every state. `flows executions` measures ages to the instance's clock, read from the `Date` header of the same Table API response (`responseClock` on `sdk.list`), so it costs no request and no script; `context.as_of` reports that time in UTC, and `context.clock` is `local` when the instance sent no `Date` header and this machine's clock stood in.

`src/flow-execution.js` owns one run's detail for `flows executions show`. It reads the context, its definition, the context's Error rows in `sys_flow_log` and the action and step instances named in each row's `action` path, all by raw sys_id. `step_data.recorded` is false when the run's reporting level was Off, and `step_data.values_recorded` is true only for Full and Trace (null when the run does not say which level), because the flow log survives at any level and step inputs and outputs do not.

`src/flow-settings.js` owns `flows settings`. It reads the definition's `sys_flow_execution_setting` row by raw `source` and `source_type` with a two-row lookahead, refuses duplicates and foreign rows, and writes only the fields whose value changes. A failed read-back after a write is reported as unverified, never thrown away, because the write already happened. `--run-as` writes the flow's own `sys_hub_flow.run_as` and reads back that field and the master snapshot's, because a published flow runs its snapshot, and the platform rewrites the snapshot's run_as only when a publish follows a content save (a publish alone, or an Autosave version alone, keeps it); it is the one flag that brings `settings` under the capture-context guard (`mutationContextFlags`). `src/flow-run-notes.js` says who a flow runs as and counts the tables a record trigger with `run_on_extended` off leaves out, with one `sys_db_object` count over ten levels of `super_class`.

## Legacy Core UI dashboards

`src/coreui-dashboards.js` reads Core UI dashboards (`pa_dashboards`) and never
changes them. A dashboard's tabs are `pa_m2m_dashboard_tabs` rows naming
`pa_tabs`, whose `page` is a `sys_portal_page` and `canvas_page` a
`sys_grid_canvas`; permissions, breakdown sources and the migration bridge row
are read by the dashboard's raw sys_id, and a row naming another dashboard is a
malformed response. A link to a dashboard, tab, page or canvas that is not on
the instance is kept and marked missing, never dropped; the audit looks up by
sys_id anything its own bounded reads did not return before calling it
missing. A link row may name a homepage instead of a tab; only a tab sys_id
that does not resolve is a missing tab. A tab is held only when a link row
names a dashboard on the instance, and when the tab link read is cut no tab is
called unheld. The audit's reads page by offset until an empty page, because a
page thinned by row ACLs is shorter than asked for without being the end.

---

## ATF results

`src/atf-results.js` owns the step detail behind `atf results`. A `sys_atf_test_result` shows every `sys_atf_test_result_step` row joined on the raw `test_result`, ordered by `order`. A `sys_atf_test_suite_result` shows its direct child test results in `failure` or `error`, joined on the raw `parent`, and only their failed or errored steps. Child suite results in `failure` or `error` are listed by sys_id, read the same way and checked on the raw `parent`, but not followed; each is shown by its own `atf results` call. `--logs` reads `sys_atf_test_result_item` rows whose own class is that base table, because the step table extends it and its own rows are the run's log lines, ordered by `recorded_at`. A fetched result must carry the sys_id asked for and every child row must point at a result this read asked for, or the read fails. A failed step keeps its whole output because the failing assertion is often the last line; other text is cut at 16 KB. A progress tracker whose run has no result yet, or a profile denied (403) one of these tables, returns the result as read before with a warning and no steps; a malformed or mismatched read still fails.

`src/atf-steps.js` owns `atf steps`. It resolves the test by sys_id, or by name (compared without case, as `atf run` matches it) with a two-row read that refuses a shared name, then reads its `sys_atf_step` rows by raw `test` ordered by `order`, and the `sys_variable_value` rows whose `document` is `sys_atf_step` and whose raw `document_key` is one of those steps. Each value is named by `variable.element`, the name a step configuration gives its input. Only values stored on the step appear; an input left at its configuration's default has no row, so steps with no values at all print a note that ACLs may be hiding them. A script input keeps its first 20 lines unless `--full` is given; any other value is cut at 16 KB.

`src/atf-create.js` owns `atf create`, the inverse of `atf steps`. It plans with reads only: no `sys_atf_test` of the name (compared without case), one `sys_atf_step_config` per step config ref, and the active `atf_input_variable` rows of those configs, against which every input name and every mandatory input with no default is checked; a suite resolves to one `sys_atf_test_suite`. The write is one background script in the verified mutation scope. It builds each step as the platform's `AddTestTemplateAjax` does, setting `step.inputs[name]` before `insert()`, so the step's before-insert rules (description generation, dependent-field checks) see its inputs as they do when the form saves it; the platform then stores them as `sys_variable_value` rows. Steps are ordered 1 to n. A step that came from `atf steps` keeps its old sys_id, and each later input value has that id replaced by the new step's, since scripts (`steps('<sys_id>')`) and data pills reach earlier steps by sys_id; the readback expects the rewritten values. The script catches an exception so it always prints what it made, and stops at the first insert that returns no sys_id and prints what it made. The command reads the test back with `readAtfSteps` (`full`) and compares each step's raw `step_config`, notes and each given input value, line endings aside, and the `sys_atf_test_suite_test` row; any difference, or a partial failure, exits 1 with the test sys_id. A step config's description generation script can replace the description given, so a description that reads back different is listed in `replaced_descriptions` and named in the summary, and fails nothing. `create` is a customization captured in the update set; `run` and `run-suite` stay exempt from capture context.

`atf suites create` lives in the same module. It plans with reads only: no `sys_atf_test_suite` of the name (compared without case), and each `--test` resolved to one `sys_atf_test`, refusing one given twice. It writes through the Table API, unlike `atf create`, since a suite and its `sys_atf_test_suite_test` rows have no before-insert rule that needs anything set first: the suite, then one member row per test with `order` 100, 200 and so on, stopping at the first insert that fails or returns no sys_id. It reads the suite back by sys_id, expecting its name and `active` true, and its members by `test_suite` in `order`, comparing each member's raw `test` and `order` with the plan; any difference, or a partial failure, exits 1 with the suite sys_id. A suite insert that answers without a sys_id reports `writes_performed: null`, since the suite may exist. `suites create` is a nested path, so `isLocalPreview` matches `localPreviewSubcommands` entries word by word, as the capture-context exemptions already do. The list options of `atf suites` are `global: false`, so `create` refuses them.

## Legacy Performance Analytics widgets

`src/pa-widgets.js` reads Core UI widgets (`pa_widgets`) and never changes
them. A widget's placement is a `sys_portal_preferences` row named `sys_id`
whose value is the widget's sys_id; its section's page is a dashboard tab's
page when a `pa_tabs` row names it, else a homepage. Dashboards come from
`pa_m2m_dashboard_tabs`, and a link to a `pa_dashboards` row that is not on the
instance is reported as missing, not dropped. The stored `related_dashboards`
count is shown beside the placements, never used for them. Whether the platform
would migrate a widget follows `MigrateDashboardAjax.paWidgetMigrationCondition`.
A read cut at its bound marks the widgets it covers as incomplete, and the
audit claims nothing about them.

`src/pa-widgets-write.js` creates and changes score, time series and breakdown
widgets, checking the visualization against the form's `sys_choice` rows for
the type, resolving the indicator, and finding the breakdown through the
indicator's `pa_indicator_breakdowns` rows (breakdown names repeat), all before
the first write.

`src/pa-widgets-migrate.js` runs the platform's own widget migration in a
background script and trusts it only when the `par_visualization` it reports
and a `par_coreui_migration_bridge_component` row naming it both read back. A
platform failure is reported as not migrated; any other error after the script
ran is reported as an unknown outcome or a partial one, never as nothing done.

## Release channel

The installed package version determines the npm update channel: versions with
`-dev.` use the `dev` dist-tag; stable versions use `latest`. Both the daily
notification and `version --check` query that channel and offer its install
command. Daily checks are throttled separately per channel. Updates require an
explicit npm install; JSN does not replace itself.

Each channel supports its current release plus its two previous releases, ordered
by version. Stable and dev windows are independent. Publishing advances the
channel's dist-tag through OIDC without deprecating older versions or requiring
an npm access-token secret. Older versions remain available outside the support
window. Deprecation is an optional, separately authenticated maintenance action;
existing deprecations are preserved and no package versions are unpublished.

## Store application lifecycle

`src/store.js` owns ServiceNow Store discovery, inspection and the explicit
install/update lifecycle; `src/commands/store.js` keeps only argv and output
adaptation. Discovery (`list`, `search`) and inspection (`show`, `status`) are
read-only; `install` and `update` are declared mutations. The App Client search
endpoint is POST-shaped but performs no mutation.

A Store application is identified by a `sys_store_app` sys_id, an exact scope or
an exact name. Company application-repository applications (`sys_app`) are a
different source and are refused, never treated as Store apps. Version lists,
entitlement/licensing flags, dependencies and compatibility data are reported as
the platform supplies them; jsn never infers purchase authorization or accepts
commercial terms.

The App Client's **list** payload is not its **detail** payload. A list row
carries `version` (only for installed applications), `update_available` and a
JSON-encoded `indicators` array — not `isInstalled`, `can_install_or_upgrade`,
`price_type` or `isAppstorePlugin`. Reading detail spellings off a list row
reports every installed application as not installed. A **blocked** application
is one the platform refuses on this instance (`block_install`, or an `indicators`
entry of type `error` such as `not_available_for_instance_type`); it can still
report `can_install_or_upgrade=true`, so the block flags are checked before any
lifecycle request.

A submitted lifecycle request returns an asynchronous tracker id, and submission
is not a completed installation. A tracker's terminal success is still verified
by reading the installed version back from `sys_store_app`: a mismatch is a
failure, and an unreadable record is reported as unverified rather than
successful. An expired wait keeps the tracker id without cancelling or
resubmitting, and a submission without a tracker id is an error that is never
retried. Discovery and inspection are verified against a live instance. The lifecycle
requests were dispatched there too — every one accepted, every one killed by the
instance's own 403 on the App Repository download — so the request shape is
proven and completion is not. They ship because that contract is the one the
published OpenAPI and the reference implementation both use.

The list endpoint is `POST /api/sn_appclient/appmanager/apps` — `GET` returns
405 — and `store`'s positional is named `application`, never `app`, because
`cli.js` attaches the command's App context as `argv.app` on every command and
would overwrite it.

## Invariants (things that must stay true)

- **Mutations are declared, not listed.** Adding a mutating subcommand means
  declaring `mutationSubcommands` on its Command — the guard derives from it.
  If you hand-maintain a parallel list, you've reintroduced the bug farm.
- **The interface is the test surface.** Commands and tests cross the same
  seam. Don't test past a module's interface — reshape the module instead.
- **Domain rendering lives with the domain.** `output.js` stays generic; a
  Command that needs a bespoke styled view ships `_formatted`.
- **One canonical map per domain concept.** e.g. `item_option_new` types live
  in `ITEM_OPTION_TYPE_NAMES` / `resolveItemOptionType` (helpers.js). A second
  inline copy is a bug.
- **One owner per command token.** Registration (`CommandNode.register`) leaves
  exactly one command answering to any name or alias: a re-registration replaces
  the slot, a shared alias goes to the later registration, a canonical name that
  was another command's alias replaces it, and a self-alias is dropped at the
  node. Anything else makes dispatch order, help, discovery and the registry
  disagree about which command a token runs.
- **Every handler and the parent-discovery callback go through `wrap()`.** The
  discovery fallback runs outside any command, but its `app.ok` can still throw
  (a missing `--get` path does), and an unwrapped rejection exits through a Node
  stack instead of the structured error contract.

## Website account and feature recording

A website account is a SQLite-backed identity for the Rails documentation site,
independent of CLI profiles and ServiceNow credentials. Site administrators are provisioned from a terminal; public signup is disabled. Browser sessions expire and can be revoked on logout.
A feature recording is an administrator-published HTTPS video/watch URL associated
with an existing feature slug. Documentation and feature pages remain public.

## Hosted documentation index

A server-owned SQLite FTS5 database, built from the public documentation Git
mirror using JSN's existing ingestion/refresh functions. Public browser and REST
readers share the published file. Daily sync stages changes and atomically swaps
in a validated index; a failed sync never replaces the live file. Its Git source
revision scopes numeric document IDs; paths provide stable references. Site
administrators are provisioned locally; there is no public account registration.

## Documentation source and shared service

`jsn docs "query"` searches and `jsn docs --path <path>` reads through the public
HTTP API, independently of ServiceNow profiles and credentials. Hosted mode is
the default and creates no local database. Installation-wide setup preferences
can instead select a JSN-managed local service or a custom service base URL.
`JSN_DOCS_URL` overrides that selection. Local and hosted readers reuse the same
Node SQLite query and summary implementation; the Rails website is an adapter.
The server owns Git synchronization, daily refresh and atomic publication.
IDs may be pinned with `--revision`; exact paths identify documents across revisions.
Legacy search/show/status spellings remain callable but hidden from normal help.

A **documentation section** is a source-faithful CommonMark heading subtree,
identified by a document/release/revision/body-bound opaque ID, not a browser slug.
`--outline` lists boundaries; `--section` includes the selected complete subtree,
preamble and ancestor introductions. Syntactic completeness never establishes
semantic answer completeness. Older services can return full text for client-side
selection, explicitly reported as a full-document transfer. See
`site/docs/guides/output.md`. Document-reader presentation is non-enumerable so machine
output carries the body once; general output formatting is unchanged.

## Defaults for future connections

Installation-wide `connection_defaults` contain read-only, delete confirmation
and result-total preferences. New connections copy these values after one
confirmation or customization step. Existing profiles preserve their explicit
settings and historical defaults for omitted fields. Editing global preferences
does not rewrite existing profiles. Documentation source is also installation-wide,
not a per-instance setting; project-local configuration cannot override either.
## Auth implementation modules

`src/auth.js` preserves the public auth API and identity-aware `AuthManager`.
Credential storage, OAuth/PKCE helpers, browser-session input parsing and pure
credential-state classification live under `src/auth/`. This separation does
not change credential keys, environment precedence or probe side effects.

## Customization interpretation

`interpretation` is derived guidance shared by customization help, JSON/text
review and comparison, and offline HTML reports. It explains evidence meaning,
coverage limits and safe next steps without changing captured evidence or the
stored capture schema. Older captures receive the same guidance when viewed;
no report migration is required. Per-artifact `triage` remains the classification
and confidence assessment, separate from unverified runtime/reversion risk.

### Supplementary related-list observations

A **related-list count** is an opt-in aggregate observation attached as `_related`
to a specialized show result. It is distinct from eager essential-child data.
Safe reference metadata and AND-only literal filters bind each aggregate query
to the resolved parent record. Only actual aggregate zero means zero; denied,
unserviced, malformed, unknown and capped descriptors retain unavailable counts
and partial coverage. Counts are scoped to Aggregate API permissions. Nonempty
lists suggest exact, connection-pinned commands rather than fetching related
records. Descriptor fanout defaults to 50, individual reads use at most four
concurrent calls, and caches are SDK/invocation-bound. Generic get is unchanged.

### Optional batch reads

A **batch read** is an explicit `SDKClient.batch` operation over independent,
same-instance GET subrequests. The native Batch API envelope is correlated by ID;
per-item failures, unserviced IDs, and missing responses stay distinct. Only an
explicitly unsupported outer endpoint permits sequential read fallback. Normal
SDK methods stay unbatched, writes are rejected before dispatch, and authentication
or ACL errors never silently trigger fallback. See `site/docs/guides/records.md`.

## Mutation safeguards

The CLI does not keep a local mutation-history database. The retired `history`
command and logging-only global `--reason` flag are not supported. Existing user
history files are left untouched. Provider audit/history and command-specific
reason metadata remain independent of this retirement.

### Mutation capture-context approval

A capture-context guard checks independently intended scope/update set against
fresh preferences and effective session pickers before customization writes.
Bots require explicit `--expect-scope` and `--expect-update-set` or task-local,
profile-and-origin-bound `write_context`. CLI values override saved fields; current
preferences never supply intended values. A refusal for missing intent names the
current selection from one bounded read, in its hint only, with the flags matching it
when no intent was given and the set is neither closed nor Global + Default; the
write still refuses. Unknown, incomplete and ambiguous intent or context refuses, and
so does a selection jsn cannot read. When both intents resolve to one readable record
each and the selection was read and differs, the guard selects the named pair through
the pickers (scope first, as `updatesets set` does), verifies again from fresh reads, and
leaves the pair selected with a `selection_switched` diagnostic naming the set the session
captured into before. A pair whose set belongs to another application, is not in
progress, is Global + Default, or differs from the command's transaction scope refuses
before anything is switched. The switch runs before the command's own checks, so a
preview or a later refusal can leave the pair selected. Global + Default retains
separate exact-operation approval. `--force` cannot override failed verification.
Machine writes carry `context.mutation` (its checks' sources and constants only with `--full`); human writes reuse it for one compact line.
Ordinary data writes do not require capture context. Capability metadata declares
operational exemptions; table-backed commands use provider table ancestry.
`eval rollback` declares `mutationWriteFlags`, so its preview is a read: it needs no
intent and selects no pair, and `--yes` or `--force` needs both.
`updatesets complete <name>` writes the named set's own record, which no set captures,
so its intent is judged against that set and its application rather than the current
selection; the intent rule and the domain refusal still apply, and the command refuses
Default sets. Without a name it completes the current set, checked as any write.
`--expect-domain` or configured domain customization refuses because header
propagation is not proof of effective domain. See the update-set guide for limits.
Reads never automatically print or probe context. `auth status --context` explicitly
reports the selected profile; `--local` makes no requests and verifies nothing live.
`updatesets current` (and `scopes current`) reads the same selection and the session
pickers, and lists what the guard would refuse from the guard's own selection checks; it
names no `--expect-*` values.


## Documentation snapshot

A documentation snapshot is an immutable compressed SQLite FTS5 index, built once
from a recorded source revision with the existing ingestion code. Its manifest
identifies format/schema compatibility, source revision, sizes, checksum and an
artifact-storage URL. A lightweight Rails service records build/publication state
and exposes the last good manifest; the CLI downloads artifact bytes directly
from storage. Documentation remains optional, independently installed from local
other local storage. Snapshot installation uses cooperative local reader and
installer leases and validates the staged database before replacing the index.
Local search remains available offline; freshness work cannot delay it.

### Capture context

A capture context is the update set a provider write actually lands in, and it is
not the same thing as the persisted `sys_user_preference` row (`name=sys_update_set`)
that `jsn` reports. The provider captures into the authenticated session's effective
picker selection (`/api/now/ui/concoursepicker/updateset`), which a fresh CLI
invocation has to re-establish. Flow create/update therefore return
`capture_context` (`intended`, `effective`, `aligned`, `action`) after reconciling
the two before any content write, and refuse the write when a readable mismatch
cannot be aligned. `update_set_capture.status: "missing"` additionally carries
`elsewhere.update_sets` and a `diagnosis` when matching `sys_update_xml` rows exist
in a different set; nothing is moved automatically.

### Retrieved update-set XML

A retrieved update set (`sys_remote_update_set`) is an inert promotion artifact,
separate from the current local capture set (`sys_update_set`). `updatesets import`
loads a validated XML export through the native upload processor, verifies its
member identities/actions, and leaves it loaded and uncommitted. It never changes
the current capture context or completes a set. Its declared `--dry-run` preview
is local only, including on read-only profiles. XML member summaries and the
separate payload-operation summary distinguish captured updates from subsidiary
operations that would run on a later platform commit. `platform_default` means
that a payload record omitted an explicit action; inspection does not infer it.
Reopening is an explicit local state change, independent of selection or export.

## Managed agent skill copies

The packaged ServiceNow skill is the source for `skill show`, `fetch`, `check`
and `install`. Installation records all selected file locations; the legacy
`skillLocation` points to the first. A plain reinstall replaces that recorded set.
Explicit destinations select a new managed set. Freshness means identical file
contents, including edits that leave the frontmatter version unchanged.
## Instance Scan

`jsn scan` separates check definitions (`checks`), groups of checks (`suites`),
explicit targets (`run`), execution progress (`status`), and findings/coverage
(`results`). Activation changes eligibility without starting an execution.
Provider execution success is separate from findings and recorded check counts;
unreadable or truncated coverage must never become a clean zero. Scan dispatch
is not automatically retried, and an expired local wait does not cancel the
provider's execution. Instance-wide runs require explicit `--full`, including
when reusing a previous instance-wide target.

## Retrieved update set promotion

`import` loads an exported XML file as a retrieved update set
(`sys_remote_update_set`) and stops there. `preview`, `problems`, and `commit`
are the platform's own later steps, driven through the CICD Update Set API with
its progress tracker; retrieval never converts the set to a local set or changes
its state. Preview problems (`sys_update_preview_problem`, keyed by
`remote_update_set`) are decisions for a human: jsn reports them read-only, records
one only through `resolve` with a named problem, an explicit `--skip` or `--accept`
and `--yes` or `--force`, and refuses to commit while any is unresolved or reads
skipped without its update being left out of the preview. Skip leaves
the update out of the commit; accept commits it despite the problem. Preview and
commit verify `previewed`/`committed` by readback and report an unverified result
as an error. Neither selects an update set or changes scope, and the proposed
`--name`/`--local`/`--state` import modifiers are refused rather than silently
approximated.

## Configured domain and browser-session domain

`session.domain` is the selected profile's configured `X-Now-Domain` header;
it is not a snapshot of the platform's actual session domain. `domains current`
reports configuration. Explicit `domains session-*` commands read or change the
server-side domain using saved browser-session credentials. These requests omit
the configured header without mutating SDK or profile state. Picker results are
paged and limited by the actual session domain. Resetting to global is an
explicit mutation, never an implicit prerequisite to listing or selecting.
Session changes require readback verification and may affect a shared browser.
