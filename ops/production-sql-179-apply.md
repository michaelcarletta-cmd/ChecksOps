# Production SQL 179 (a Check Alt business unit on each tenant's Check Alt account)

| key | file | what it does |
|---|---|---|
| `sql179` | `aws/workflows/sql/179_checkalt_tenant_business_unit.sql` (sha256 `908ee77f6d6a151242a502ee39f2249f5c7106c4cfd0f143d91932b548cda641`) | Refuses without `public.checkalt_tenant_accounts` (with `tenant_id` uuid under a unique constraint or index, `updated_at`, RLS on), `public.is_platform_owner()` or the roles `checksops` and `authenticated` (`55000 sql179_prerequisite_missing`), when `bus_unit_id` or `bus_unit_name` exists and is not a nullable text column (`55000 sql179_unexpected_column`), and when a constraint of its names exists on another table or a function of its name has another signature or result (`55000 sql179_unexpected_constraint`). Then adds the two columns when absent, (re)creates their two CHECKs and (re)creates the setter. |

**Why.** Owner 2026-12-04: "when entering a new tenants CheckAlt for them to be able to deposit checks, we need to enter
their FI Key, busUnitID, and busUnitName. Check Alt is providing me with that information." and "Under each individual
tenant go to integrations and add areas for FI Key, busUnitID, busUnitName." Check Alt then told the owner to register
every tenant's deposit account with the owner's own ssoKey and FI key ("CheckAlt wants me to use my ssokey"), so the FI
key stays the single platform key (Secrets Manager) and only the business unit is per tenant. Owner: "start the
migration PR" (SQL 179's file, PR #2191). Which Check Alt requests carry busUnitId and busUnitName is not yet confirmed by
Check Alt; this migration only stores them.

**What it changes.**
- `public.checkalt_tenant_accounts` gains `bus_unit_id` and `bus_unit_name` (text, nullable, no default, no column
  grant; null on every existing row) with the CHECKs `checkalt_tenant_accounts_bus_unit_id_valid` (1 to 18 digits) and
  `checkalt_tenant_accounts_bus_unit_name_valid` (1 to 200 characters, trimmed, no control characters).
- New `public.aws_platform_owner_set_checkalt_business_unit(uuid, jsonb)` (plpgsql, VOLATILE, SECURITY DEFINER,
  `search_path = public, pg_temp`, `row_security = off`; EXECUTE `checksops` and `authenticated`, PUBLIC revoked): the
  platform owner (`is_platform_owner()`, SQL 137) sets or clears the two values on a tenant's existing Check Alt account.
  Anyone else: `42501 not_authorized`. Keys other than the two: `22023 invalid_field`. Bad values: `22023
  invalid_value`. No account: `P0002 not_found` (it never creates one). It changes only the two columns and
  `updated_at`, and returns ok, the tenant id, the two values and `updated_at`, never the deposit account number.

Not changed: SQL 81's registration writer (a re-registration leaves the business unit as it is), the table's policies
(members of the tenant read the two columns through `aws_select_checkalt_tenant_accounts`, like the rest of the row),
triggers, indexes, RLS setting and grants (there is still no table INSERT or UPDATE grant); no row written by the apply.
No API, Lambda or SPA change is part of this pin: the API field and the Integrations card fields are later steps.

**Predecessor.** None. No migration under `aws/workflows/sql` fingerprints the columns, constraints or functions of
this file: SQL 90 fingerprints only the table's write policy `aws_write_checkalt_tenant_accounts`, which this file leaves
as it is (the setter runs with `row_security = off`), and SQL 126 names the table as a prerequisite; SQL 81 only defines
its registration writer, which this file neither reads nor changes. The table,
its columns and `is_platform_owner()` (SQL 137, applied to production) are prerequisites. SQL 179 supersedes, replaces
and refuses after nothing; nothing names it.

**Status:** applied in staging (wave 71, 2026-12-04, apply run 47427754483); staging acceptance: the staging apply under the owner's run approval ("run the SQL 179 staging apply"); applied to production (2026-12-04); the production pin is retired (`execute: false`).

**Staging read-live (2026-12-04).** Run 47418747771 (main `4eca97fa5`, after executor inspect run 47417737940 and executor
deploy run 47418259000 (executor CodeSha256 `nkfQTYpL…` -> `4xkiD0pSJ+4v6C9m8BUz2eY2b2mtI4kopHaYAAdhrlg=`, RevisionId
`51faabb9-c176-44c3-b3a4-6c78a7be1633`)), under the owner's words "run the SQL 179 staging read-live" and "yes, refresh the
staging executor too": `already_applied` false, `precondition_failures` `[]`, `prerequisites_missing` `[]`, predecessors
`{}`, counts `checkalt_tenant_accounts_rls_enabled` 1 and `checkalt_tenant_accounts_tenant_id_unique` 1, `definer_writes`
`checkalt_tenant_accounts` ok; both columns, both CHECKs and the setter absent.
Live `fafb5cb112977b74c027ef33d33a97f36720c1d16b7892054fd8c40d5569f0dc`, equal to the derived pre-state; intended `9d094dc0…`.
Recorded in the staging pin (`expected_live_definition_sha256`, `execute: true`, wave 71, on the owner's words "open the
SQL 179 staging pin PR"; wave 65 stays SQL 173's, still pending; recorded with wave 71 in
`aws/tests/helpers/staging-sql-wave1.mjs`). The staging pin's `commit` and the production pin's `staging_pin_commit` name
the commit that last authored the file (`b0398657`). The staging apply is a separate run after this pin is merged and the
executor is redeployed carrying it, on the owner's words for that run. The production pin stays pending.

**Staging executor refreshed and staging apply (2026-12-04).** The staging pin for SQL 179 (wave 71, PR #2194) merged as
`9ebbc87f6`. Executor inspect run 47426742430, then deploy run 47427223333 updated the staging guarded SQL executor
(CodeSha256 `4xkiD0pS…` -> `c0L2JgtzYtglgfEeq0QShJ2ruDQ7hbfrm7xyRC0RZ2A=`, RevisionId `aeba5719-6c67-493f-92d6-0ba8eb02d2b2`).
Apply run 47427754483 (job 145372632677, main `9ebbc87f6`) under the owner's words "run the SQL 179 staging apply": `result`
applied, `before_hash` `fafb5cb112977b74c027ef33d33a97f36720c1d16b7892054fd8c40d5569f0dc` (equal to the pinned expected; no
separate read-live ran between the deploy and the apply), `after_hash` `9d094dc0c672369ad9c81045e51900b235b652d1344336f9558b53eb6a4dd0b9`
(the intended hash). Read-live run 47428402637: `already_applied` true, live `9d094dc0…`, `precondition_failures` `[]`, the
setter (EXECUTE `authenticated`, `checksops` and the owner), both columns and both CHECKs intended, predecessors `{}`. There is
no separate staging record PR for SQL 179: these staging runs are recorded here and in the production pin's
`staging_acceptance` by the production pin PR.

**Production inspect (2026-12-04).** Read-only `--inspect`
(`node scripts/deployment-guard/sql179-checkalt-tenant-business-unit-production-apply.mjs --inspect`) through SSM
`d2052322-2f91-44b6-af0f-3a1d1cb294d1` (AWS-RunShellScript) on `i-0c35557c4e5385406` (under the owner's words "run the SQL 179 production
inspect"; runner started from stopped with no command in progress at 22:15:56Z and stopped again at 22:16:44Z), main `ffead1199` (tarball sha256
`85fd4ea71098ab81f0147e6e310b6502b7880e8e6cf93132562cf33a69cb6c24`, checked by `sha256sum -c` on the runner, `SOURCE_COMMIT` matched, the
migration file's sha256 equal to `source_sha256`, staged by `sql53-temporary-transfer.yml` run 47436280783): `ok` true, `read_only` true,
`source_ok` true, `current_user` `checksops_admin`, `predecessors_applied` true: live
`fafb5cb112977b74c027ef33d33a97f36720c1d16b7892054fd8c40d5569f0dc` (the setter, both columns and both CHECKs absent: the derived pre-state,
equal to staging's before its apply), predecessors `{}`, counts `checkalt_tenant_accounts_rls_enabled` 1 and
`checkalt_tenant_accounts_tenant_id_unique` 1, `definer_writes` `checkalt_tenant_accounts` ok, `prerequisites_missing` `[]`,
`successors_applied` `[]`, `already_applied` false, `precondition_failures` `[]`, `apply_preconditions_met` false (no pre-state recorded
yet). Production's pre-state equals staging's (read-live run 47418747771 and the staging apply's `before_hash`), so the staging apply took
the transition production will. Recorded in the production pin with the staging apply (run 47427754483) as its staging acceptance and
`execute: true` by the owner-reviewed pin change (the owner's words are quoted in the pin's `authorization`). The owner merges the pin
change; the apply runs only after that merge is on main and staged, under the owner's words for that run (phrase
`SET_CHECKALT_BUSINESS_UNIT`). Nothing has been written in production.

**Production apply (2026-12-04).** After the pin change (#2196, approved in the owner's words "the SQL 179 production pin PR" and
merged to main as `6517fa9de` on the owner's "Merge 2196"), transfer run 47440348380 (`sql53-temporary-transfer.yml`; jobs package
145416162102, contracts 145416351483 and upload 145416459396, all success) staged main `6517fa9de` (the merge of #2196; tarball sha256
`79e2a320c0a4c8685ab01e9a80959c0897384411130e5b4e17fbaffd7854665d`, checked by `sha256sum -c` on the runner before each command; `SOURCE_COMMIT`
matched). The owner's words for the run: "SET_CHECKALT_BUSINESS_UNIT" (the owner's reply to the operator's request for the words for the
SQL 179 production apply run; passed verbatim as the approval statement, `--approval-scope sql179`, workstream
`prod-sql179-checkalt-tenant-business-unit-20261204`).

Runner: found stopped with no command in progress; started (LaunchTime 22:42:45Z, SSM Online). Root volume 39% used (16G, 6.2G used) before
each one-shot command. It stayed on for the one-shot inspect, the apply and a read-only tail of the output file (SSM
`4c7c5c60-6b66-424d-b664-32aa43683d58`), and was stopped with no command in progress. It was started again from stopped with no command in
progress (LaunchTime 22:56:24Z) for the read-only reads of the output file and the separate post-apply inspect, and was stopped at 22:57:44Z.

One-shot `--phase inspect` (SSM `b4e7ece6-a96f-4edb-95c8-bbbdf4e0b8d8`, Success, response code 0, 22:43:25Z to 22:43:35Z, run
`b7b49d5f-131b-40bc-be4a-b767f0b8f320`): steps pin, source, inspect and contracts ok, live `fafb5cb1…` (`live_matches_expected` true, `already_applied`
false, `apply_preconditions_met` true, `precondition_failures` `[]`); nothing written. One-shot `--phase apply` (SSM
`a58f40d0-bd6a-4929-8e27-2164a3006c59`, AWS-RunShellScript, 2026-12-04T22:43:53.065Z to 22:44:07.065Z, Success, response code 0, run
`de2ffb60-e2dd-4bb8-9647-0ee254cde442`, one_use_id `sql179-prod-bf0a44eb-4ea9-4b11-b352-c2204cb3f587`): all 11 steps ok; its inspect step read live
`fafb5cb1…` (`live_matches_expected` true, `precondition_failures` `[]`); contracts claim-ledger (4/4), tenant-isolation (6/6) and
financial-write-protections (43/43) ok; manifest `0b03aa2c…`; receipt `fafb5cb1…` → `9d094dc0c672369ad9c81045e51900b235b652d1344336f9558b53eb6a4dd0b9`
(intended), result `applied`; post-apply inspect `already_applied` true, `precondition_failures` `[]`, the setter
`aws_platform_owner_set_checkalt_business_unit(uuid, jsonb)` `intended` (EXECUTE `authenticated`, `checksops` and the owner), both columns and both
CHECKs `intended`, predecessors `{}`. A separate read-only `--inspect` afterwards (SSM `f562f71f-9b23-43af-9c62-4dec785c8871`, Success, response
code 0, 22:57:23Z to 22:57:28Z): `read_only` true, `source_ok` true, `pin_execute` true, `already_applied` true, `precondition_failures` `[]`, live
`9d094dc0…` equal to the intended hash.

**The apply output is recorded whole.** The apply command wrote the one-shot's whole output to `/var/tmp/sql179-prod-apply-1796424233.out` on
the runner and printed its size and sha256 (23754 bytes, `1a36bd2b04ef1e384738f43371dc96abe73f4de21b818d72f837f65a35ec9a98`); its stdout came back
from SSM cut at the 24000-character limit, so the file was read back afterwards, read-only, in two parts (SSM
`07faf962-807d-410e-874d-c88332aacf2c` and `c885896f-cc42-4ed3-8c0c-e46491429076`), and the joined parts have the same size and sha256. Top-level
`ok` true, `errors` `[]`, `manifest_deleted` true. The `details.applied` block is recorded in the pin's `applied` unchanged (plus
`source_staged_by`, the three SSM command ids, `steps`, `manifest_sha256` and `migration_source_sha256` from the same output, and the operator's
record appended to `one_shot_note`) and in `production_evidence`; `execute` is false again. Not verified: no row of `checkalt_tenant_accounts`
was read or written after the apply and the setter was not called; the API and the Integrations card are not live yet; the owner had not
reported a production acceptance when this was recorded.

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql179` in
`release-sql-specs.mjs`). Intended `9d094dc0c672369ad9c81045e51900b235b652d1344336f9558b53eb6a4dd0b9`:

```
release sql179 v1
function public.aws_platform_owner_set_checkalt_business_unit(uuid, jsonb): lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=row_security=off;search_path=public, pg_temp prosrc=348f955bd308a9fa544334a64a5590bd44139224207f0f113e9a7924b03e0dd1 acl=authenticated EXECUTE;checksops EXECUTE;owner EXECUTE
column public.checkalt_tenant_accounts.bus_unit_id: text notnull=false default=- acl=
column public.checkalt_tenant_accounts.bus_unit_name: text notnull=false default=- acl=
constraint public.checkalt_tenant_accounts checkalt_tenant_accounts_bus_unit_id_valid: bb99d50d72cc0779da6fbcc2de99217ada37fce2b848e36cb409bf706e6a4874 validated=true
constraint public.checkalt_tenant_accounts checkalt_tenant_accounts_bus_unit_name_valid: 58e83c3e7a312459630b462fdedf2e521132a636beb9f0cdaba816d0272aefaf validated=true
```

The column and function comments the file sets are not part of the fingerprint.

**Expected pre-state (both environments).** Everything absent:

```
release sql179 v1
function public.aws_platform_owner_set_checkalt_business_unit(uuid, jsonb): absent
column public.checkalt_tenant_accounts.bus_unit_id: absent
column public.checkalt_tenant_accounts.bus_unit_name: absent
constraint public.checkalt_tenant_accounts checkalt_tenant_accounts_bus_unit_id_valid: absent
constraint public.checkalt_tenant_accounts checkalt_tenant_accounts_bus_unit_name_valid: absent
```

That is `fafb5cb112977b74c027ef33d33a97f36720c1d16b7892054fd8c40d5569f0dc` (`releaseStateHash('sql179', {})`), read back on
PostgreSQL 16 by `aws/tests/release-sql179-executor.test.mjs`. Each pin records its own environment's read; neither value
is written into a pin before a run reads it. A pre-state other than this one is a stop.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present`; the counts `checkalt_tenant_accounts_rls_enabled` and
`checkalt_tenant_accounts_tenant_id_unique` (each exactly 1); `definer_can_write_relations` (the setter updates
`checkalt_tenant_accounts` past RLS as its owner); `altered_relations_owned_by_login` (`checkalt_tenant_accounts`:
`ALTER TABLE` needs the owner). A column or constraint of the file's names with another definition is another pre-state
than the recorded one, so the apply refuses it as drift.

Post-conditions: the intended fingerprint; the table still owned by the login; everything else in schema `public`
unchanged. The tools roll back otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: the staging executor must carry SQL 179 first (executor package refresh through the guarded staging
   executor `deploy` mode, its own reviewed run; the package carries the file and the spec). Then `read-live` for
   `sql179-checkalt-tenant-business-unit`. Expected `already_applied` false, `precondition_failures` `[]`,
   `prerequisites_missing` `[]`, live `fafb5cb1…`. Otherwise stop. Record `LIVE_DEFINITION_SHA256` in the staging pin
   (`expected_live_definition_sha256`, owner-approved `authorization`, `execute: true`, wave 71) in a reviewed change,
   `apply`, then `read-live` again.
2. Production: with the owner's OK for that read, the tool's own read-only inspect on the runner
   (`node scripts/deployment-guard/sql179-checkalt-tenant-business-unit-production-apply.mjs --inspect`; the one-shot
   refuses while the pin is `execute: false`). Expected `precondition_failures` `[]`, live `fafb5cb1…`; otherwise stop.
   Record `production_inspect`, copy `live_definition_sha256` into `expected_live_definition_sha256`, record the staging
   runs in `staging_acceptance`, set an owner-approved `authorization` and `execute: true`, in one reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql179
   --approval-scope sql179 … --phase apply` with the owner's words (authorization phrase `SET_CHECKALT_BUSINESS_UNIT`).
4. Record the apply and retire the pin (`execute: false`).

Rollback (not part of this pin; a reviewed step of its own if ever needed): a new numbered migration that drops the
function, the two CHECKs and the two columns.
