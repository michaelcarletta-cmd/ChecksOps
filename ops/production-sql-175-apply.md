# Production SQL 175 (a company type on every tenant: contractor or public adjuster, platform owner only)

| key | file | what it does |
|---|---|---|
| `sql175` | `aws/workflows/sql/175_tenant_company_type.sql` (sha256 `8b1f99d79e191ed8b50d36baf8cf3660bd053f16248deac7313a0e977f1bd175`) | Refuses without `tenants`, `tenant_pricing_audit` (SQL 96), SQL 102's `aws_tenant_profile_columns()`, `aws_platform_owner_set_tenant_profile(uuid, jsonb)` and `aws_tenant_profile_audit_row()`, the guard `aws_tenants_member_column_guard()` (SQL 154) reading the profile list, `is_platform_owner()`, `auth.uid()`, the roles `checksops` and `authenticated`, and the enabled triggers `aws_tenants_member_column_guard` and `aws_tenant_profile_audit` on `tenants` (`55000 sql175_prerequisite_missing`). Then adds `tenants.company_type` with the CHECK `tenants_company_type_valid` and replaces SQL 102's `aws_tenant_profile_columns()` and `aws_platform_owner_set_tenant_profile(uuid, jsonb)` in place. |

**Why.** Owner 2026-12-01: "For deductible build option A company settings. Platform tenant sets it. There should be a
drop down to select the type of company. If a company does both we will leave it as contractor so they see the
deductible." Option A is a company-level setting that says whether the company collects the deductible: each company
(tenant) has a company type, contractor or public adjuster, and only the platform owner sets it; a company that does
both stays a contractor. Every existing company and every new one is a contractor until the platform owner says
otherwise: that default is the operator's stated default, not objected to by the owner (not the owner's words).

**What it changes.**
- `tenants.company_type` (text NOT NULL DEFAULT `'contractor'`: every existing and new tenant is a contractor) and
  `tenants_company_type_valid` (`company_type` is `contractor` or `public_adjuster`). No column grant.
- `aws_tenant_profile_columns()` (sql, IMMUTABLE, `search_path` public): SQL 102's eight fields plus `company_type`
  (SQL 102's body sha256 `4c95c296384f36956cb94f3c1fe2c7970c1abc33cd8ac5ed6affbdadf3cb4b80`, SQL 175's
  `d01ebd47e6e1d72d01f06691cc5e1d2a3ead1dfad1003fe8ccfd4e61d05db285`).
- `aws_platform_owner_set_tenant_profile(uuid, jsonb)` (plpgsql, SECURITY DEFINER, `search_path` public, pg_temp,
  `row_security` off): SQL 102's body byte for byte plus one branch, `company_type` must be a JSON string equal to
  `contractor` or `public_adjuster` (`22023 invalid_value`, DETAIL `company_type`, as the other branches; SQL 102's body
  sha256 `c22d38ee75600569491a1dd80003ee62d0b892f0989afb098d92b719c2f695c8`, SQL 175's
  `553436775aab70c4e4ca2ebfda1142e022f3c0035bb77745e9c0f6fa5c1c97a4`). It still refuses anyone but the platform owner
  (`42501 not_authorized`) and returns the saved profile, `company_type` now in it.
- Both keep SQL 102's attributes, owner and EXECUTE ACL (`checksops`, `authenticated` and the owner; the file repeats
  SQL 102's REVOKE from PUBLIC and GRANT).

**Who can change it.** Three live objects read `aws_tenant_profile_columns()` and are not changed:
- the tenants column guard `aws_tenants_member_column_guard()` (SQL 154's body; trigger
  `aws_tenants_member_column_guard` BEFORE UPDATE ON `tenants`, SQL 93) admits the listed columns for the platform
  owner only. A member's UPDATE of `company_type` is refused (`42501 tenant_column_not_member_writable: company_type`);
  the guard's member list is not touched. Only the platform owner inserts a tenant (`aws_insert_tenants`, SQL 90).
- SQL 102's audit trigger (`aws_tenant_profile_audit`, `aws_tenant_profile_audit_row()`) writes one
  `tenant_pricing_audit` row per changed listed column, by any path.
- Members read the column through the existing SELECT policy on `tenants`.

Not changed: no other table, column, constraint, index, trigger, policy, RLS setting or grant; no row written by the
apply. The API field that lets the platform owner set the company type and the website that shows it are later,
separate changes (a Lambda overlay and a website upload, after this pin is applied in production).

**Predecessor.** SQL 102, whose two functions SQL 175 replaces in place. SQL 102 reads applied through SQL 154 (which
replaced its guard). SQL 175 supersedes SQL 102 too, so after SQL 175, SQL 102 counts as applied only while every
other object of its own still matches: its guard as SQL 154 renders it and these two functions as SQL 175 renders them
(staging pin `superseded_intended_sha256.sql102`
`766c6013b82948f86db55d06194cb562343e154da28f10e001c786e49e07bff9`: SQL 102's intended state with both replacements,
`releaseStateHash`). SQL 154's own value for SQL 102
(`c7001f481b8a147ab4a623c9e724d34dd50eaaf11203a96da109b7e28c0fb529`) names SQL 102's list and setter and stops matching by
design. No refuse-after marker is added to SQL 102: re-running SQL 102 after SQL 175 puts back SQL 102's list and
setter, which fails closed (nobody signed in could change `company_type`) until SQL 175 is re-run.

**Status:** applied in staging (wave 67, 2026-12-02, apply run 46881135966); staging acceptance: the staging apply under the owner's run approval ("run the SQL 175 staging apply"); production pin execute-authorized on production's own pre-state (read-only inspect SSM `1766ba87-4a3a-4aba-aafc-c3e33a93fc6f`, 2026-12-02) by the owner-reviewed pin change; not applied in production.

**Staging read-live (2026-12-02).** Run 46794205691 (main `6b12827ef`, after executor inspect run 46793037370 and executor
deploy run 46793735290 (executor CodeSha256 `1DN3Mzgq…` -> `zCK4x2zr…`)), under the owner's words "update the staging
executor for SQL 175": `already_applied` false, `precondition_failures` `[]`, `prerequisites_missing` `[]`, predecessors
`{ sql102: true }`; SQL 102's two functions in place, the column and the CHECK absent. Live
`d62217e16aa227c910dbedff7870ba3e5c91bd3437e8dd36fe4153f657d26d5d`, equal to the derived pre-state; intended `d9ca9b37…`.
Recorded in the staging pin (`expected_live_definition_sha256`, `execute: true`, wave 67; wave 65 stays SQL 173's, still
pending) for the owner's approval of the staging apply authorization (recorded with wave 67 in
`aws/tests/helpers/staging-sql-wave1.mjs`). The staging apply is a separate run after this pin is merged and the executor
is redeployed carrying it, on the owner's words for that run. The production pin stays pending.

**Staging executor refreshed and staging apply (2026-12-02).** The staging pin for SQL 175 (wave 67, PR #2136) merged as
`c65bca613567cd3761e1e7889bf31ae36dc1a89b`. Executor inspect run 46804319379, then deploy run 46804932547 updated the staging guarded SQL
executor (CodeSha256 `zCK4x2zr…` -> `xKi2IQneo9oGgDk8vepiePlFuI+Yt915HfTB9I0feDw=`, RevisionId `c4133d47-35d4-4186-9afc-827a9aaf68d9`).
Read-live run 46805555114: `pin_executable` true, `apply_preconditions_met` true, `matches_pinned_expected` true, live
`d62217e16aa227c910dbedff7870ba3e5c91bd3437e8dd36fe4153f657d26d5d`.
Apply run 46881135966 (job 143460196530, main `c65bca613`) under the owner's words "run the SQL 175 staging apply": `result` applied,
`before_hash` `d62217e16aa227c910dbedff7870ba3e5c91bd3437e8dd36fe4153f657d26d5d`, `after_hash`
`d9ca9b37b4363ce5bc9a6820f45e4c59e799ed8b38c08cce8544ffe2b062ba01` (the intended hash); the two functions, the column and the CHECK
`intended`, `function_acl` `authenticated EXECUTE`, `checksops EXECUTE` and `owner EXECUTE` on both functions, `definer_writes` `tenants` ok and
`tenant_pricing_audit` ok, `prerequisites_missing` `[]`, predecessors `{ sql102: true }`. Read-live run 46882035713: `already_applied` true, live
`d9ca9b37…`, `precondition_failures` `[]`. There is no separate staging record PR for SQL 175: these staging runs are recorded here and in the
production pin's `staging_acceptance` by the production pin PR.

**Production inspect (2026-12-02).** Read-only `--inspect`
(`node scripts/deployment-guard/sql175-tenant-company-type-production-apply.mjs --inspect`) through SSM
`1766ba87-4a3a-4aba-aafc-c3e33a93fc6f` (AWS-RunShellScript) on `i-0c35557c4e5385406` (under the owner's words "run the SQL 175 production
inspect"; runner started from stopped with no command in progress and stopped again afterwards), main `a6d157ccb` (tarball sha256
`6a24a9f789306bdeb7cb465ad1afefd6534bfd85d4dc048c5924817d484a1b14`, checked by `sha256sum -c` on the runner, `SOURCE_COMMIT` matched,
staged by `sql53-temporary-transfer.yml` run 46885744239): `ok` true, `read_only` true, `source_ok` true, `current_user` `checksops_admin`,
`predecessors_applied` true: live `d62217e16aa227c910dbedff7870ba3e5c91bd3437e8dd36fe4153f657d26d5d` (SQL 102's two functions in place, the column
and the CHECK absent: the derived pre-state, equal to staging's before its apply), predecessors `{ sql102: true }`, `prerequisites_missing` `[]`,
`successors_applied` `[]`, `function_acl` `authenticated EXECUTE`, `checksops EXECUTE` and `owner EXECUTE` on both functions, `definer_writes`
`tenants` ok and `tenant_pricing_audit` ok, `already_applied` false, `precondition_failures` `[]`, `apply_preconditions_met` false (no pre-state
recorded yet). Production's pre-state equals staging's (read-live runs 46794205691 and 46805555114 and the staging apply's `before_hash`), so the
staging apply took the transition production will. Recorded in the production pin with the staging apply (run 46881135966) as its staging
acceptance and `execute: true` by the owner-reviewed pin change (the owner's words are quoted in the pin's `authorization`). The owner merges the
pin change; the apply runs only after that merge is on main and staged, under the owner's words for that run (phrase
`ADD_TENANT_COMPANY_TYPE`). Nothing has been written in production.

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql175` in
`release-sql-specs.mjs`). Intended `d9ca9b37b4363ce5bc9a6820f45e4c59e799ed8b38c08cce8544ffe2b062ba01`:

```
release sql175 v1
function public.aws_tenant_profile_columns(): lang=sql vol=i parallel=u secdef=false result=text[] config=search_path=public prosrc=d01ebd47e6e1d72d01f06691cc5e1d2a3ead1dfad1003fe8ccfd4e61d05db285 acl=authenticated EXECUTE;checksops EXECUTE;owner EXECUTE
function public.aws_platform_owner_set_tenant_profile(uuid, jsonb): lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=row_security=off;search_path=public, pg_temp prosrc=553436775aab70c4e4ca2ebfda1142e022f3c0035bb77745e9c0f6fa5c1c97a4 acl=authenticated EXECUTE;checksops EXECUTE;owner EXECUTE
column public.tenants.company_type: text notnull=true default=4f129f5c5b9e4b9d4cb437ba27e939c0995ecd64418d0970adfae3572d0b992b acl=
constraint public.tenants tenants_company_type_valid: 768d61f39e87c509e7e0afd0776911b18cbde6fd0b9285200ef03b0c6551ce44 validated=true
```

**Expected pre-state (both environments).** The two functions as SQL 102 left them, the column and the CHECK absent
(SQL 102 and SQL 154 applied):

```
release sql175 v1
function public.aws_tenant_profile_columns(): lang=sql vol=i parallel=u secdef=false result=text[] config=search_path=public prosrc=4c95c296384f36956cb94f3c1fe2c7970c1abc33cd8ac5ed6affbdadf3cb4b80 acl=authenticated EXECUTE;checksops EXECUTE;owner EXECUTE
function public.aws_platform_owner_set_tenant_profile(uuid, jsonb): lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=row_security=off;search_path=public, pg_temp prosrc=c22d38ee75600569491a1dd80003ee62d0b892f0989afb098d92b719c2f695c8 acl=authenticated EXECUTE;checksops EXECUTE;owner EXECUTE
column public.tenants.company_type: absent
constraint public.tenants tenants_company_type_valid: absent
```

That is `d62217e16aa227c910dbedff7870ba3e5c91bd3437e8dd36fe4153f657d26d5d` (`releaseStateHash('sql175', { functions: SQL 102's two })`,
derived from SQL 102's bytes), read back on PostgreSQL 16 by `aws/tests/release-sql175-executor.test.mjs`. Each pin
records its own environment's read; neither value is written into a pin before a run reads it. A pre-state other than
this one is a stop.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present`; `predecessors_applied` (SQL 102); `functions_owned_by_login`, `function_results_match` and
`function_acl_replaceable` (the two functions); `altered_relations_owned_by_login` (`tenants`);
`definer_can_write_relations` on `tenants` and `tenant_pricing_audit`; `added_columns_absent_or_intended`.

Post-conditions: the intended fingerprint; everything else in schema `public` unchanged. The tools roll back
otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: the staging executor must carry SQL 175 first (executor package refresh through the guarded staging
   executor `deploy` mode, its own reviewed run; the package carries the file and the spec). Then `read-live` for
   `sql175-tenant-company-type`. Expected `already_applied` false, `precondition_failures` `[]`,
   `prerequisites_missing` `[]`, `predecessors` `{ sql102: true }`, live `d62217e1…`. Otherwise stop. Record
   `LIVE_DEFINITION_SHA256` in the staging pin (`expected_live_definition_sha256`, owner-approved `authorization`,
   `execute: true`, wave 67) in a reviewed change, `apply`, then `read-live` again.
2. Production: with the owner's OK for that read, the tool's own read-only inspect on the runner
   (`node scripts/deployment-guard/sql175-tenant-company-type-production-apply.mjs --inspect`; the one-shot's
   `--phase inspect` refuses at its pin step while the pin is `execute: false`). Expected
   `precondition_failures` `[]`, live `d62217e1…`; otherwise stop. Record `production_inspect`, copy
   `live_definition_sha256` into `expected_live_definition_sha256`, record the staging runs in `staging_acceptance`,
   set an owner-approved `authorization` and `execute: true`, in one reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql175
   --approval-scope sql175 … --phase apply` with the owner's words (authorization phrase `ADD_TENANT_COMPANY_TYPE`).
4. Record the apply and retire the pin (`execute: false`).
5. Then the API field and the website, each through its own guarded path and approval.

Rollback (not part of this pin; a reviewed step of its own if ever needed): a new numbered migration that puts back SQL
102's list and setter and drops the CHECK and the column.
