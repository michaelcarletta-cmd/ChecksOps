# Production SQL 195 (a company's one-time opt-in to automatic check deposits, the database side)

| key | file | what it does |
|---|---|---|
| `sql195` | `aws/workflows/sql/195_tenant_auto_deposit_optin.sql` (sha256 `b3176e35415cb2c9fb1aa339d9895291769a15eed61b4c1d73814e340e82f655`) | Refuses without the objects and columns it reads, SQL 97's step-up writer guard included (`55000 sql195_prerequisite_missing`), when the applying login could not read a relation with row security off (`sql195_definer_cannot_read`) or when a table of either name exists with other columns (`sql195_unexpected_table`). Then creates `tenant_auto_deposit_optins`, `tenant_auto_deposit_optin_audit`, the audit trigger and `aws_tenant_auto_deposit_optin_audit_row()`, `aws_set_tenant_auto_deposit_optin(uuid, boolean)` and `aws_tenant_auto_deposit_optin(uuid)`. |

**Why.** Owner 2026-12-15: a scheduled job with no signed-in user is to submit check deposits for the companies that
opted in; no dollar limit per check; a temporary rollout to two companies; every member of an opted-in company
benefits; a kill switch must exist. A company opts in once, by a person with a fresh authenticator-app step-up. This
file is only the database side of that opt-in: where it is stored, who may set it and how it is read.

**What it changes.**
- `public.tenant_auto_deposit_optins`: one row per company (`tenant_id` primary key, foreign key to `tenants`
  ON DELETE CASCADE; `enabled`; `enabled_by`, `enabled_at` and `stepup_log_id`, a foreign key to
  `financial_stepup_log`; `disabled_by`, `disabled_at`; `updated_at`). An enabled row must carry who, when and which
  step-up (CHECK `tenant_auto_deposit_optins_enabled_authorized`).
- `public.tenant_auto_deposit_optin_audit`: one row per insert, update or delete of the table above (actor, operation,
  old and new flag, step-up row), written only by the trigger `aws_tenant_auto_deposit_optin_audit`. It references
  nothing, so it outlives the company's row.
- Both tables: ROW LEVEL SECURITY on (not forced), one SELECT policy TO `authenticated`
  (`aws_is_cross_tenant_reader() OR aws_can_access_tenant(tenant_id)`), SELECT only for `checksops` and
  `authenticated`. No API role can INSERT, UPDATE, DELETE or TRUNCATE either table; the audit table is protected the
  way `tenant_pricing_audit` is (SQL 96 and SQL 98): no write grant, written by a SECURITY DEFINER trigger function.
- `public.aws_set_tenant_auto_deposit_optin(uuid, boolean)` RETURNS jsonb: the caller (`auth.uid()`) must be a member
  of the company (any `tenant_users` row; the role is ignored, as in SQL 90) or, for turning off only, the platform
  owner (`42501 auto_deposit_optin_forbidden`). The platform owner cannot turn an opt-in on: the consent comes from
  the company. Turning on needs the
  caller's own `financial_stepup_log` row for that company with `action_key` `deposit.auto_optin`, `factor_type`
  `totp`, `succeeded`, source `app_financial_totp`, from the last 900 seconds
  (`42501 auto_deposit_optin_stepup_required`), and records its id. Turning off needs no step-up: it is the kill switch,
  for every member of the company and for the platform owner.
- `public.aws_tenant_auto_deposit_optin(uuid)` RETURNS boolean, STABLE: the flag, false with no row.
- The three functions are SECURITY DEFINER, `search_path = public`, `row_security = off`, owned by the applying
  login, REVOKE ALL FROM PUBLIC; the setter and the reader are EXECUTE for `checksops`, `authenticated` and the owner,
  the trigger function for the owner only.

Not changed: any existing table, column, constraint, policy, RLS setting, grant, trigger or function; no row written
by the apply. `financial_stepup_log.action_key` has no CHECK constraint, so no constraint changes. The API's step-up
allow-list (`aws/functions/api/auth-financial-totp.mjs`) does not know `deposit.auto_optin` yet: nobody can turn an
opt-in on until a later, separate API change. The scheduled job, its schedule, its switch and the two-company rollout
list are separate reviewed steps.

**Predecessors.** SQL 97 (only the server writes an `app_financial_totp` step-up row) and SQL 106 (the step-up log is
append-only), both applied to production on 2026-10-21. The opt-in rests on both.

**Status:** applied in staging (wave 87, 2026-12-15, apply run 49550379507); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `95cb486e-5f44-4af2-acb3-ea2fc8671a78`, 2026-12-15) by the owner-approved pin change; not applied in production.

**Staging read-live (2026-12-15).** Run 49543936734 (main `9d601c6e`, after executor inspect run 49542482499, which read
the live executor `tOpwJieaiaTJxi9hV1uR4CqbzTupz5cTCu27J7dFSTw=` without main's package (it adds only
`sql/195_tenant_auto_deposit_optin.sql` and supersedes the three release-engine modules, no collisions), and executor
deploy run 49543066506, which left it at `u5YjaVvuzVFcd1L827Wzx1l5j+LBDDEMkLVOzrmhdec=`, under the owner's "Yes deploy
runner for SQL 195"): `already_applied` false, `precondition_failures` `[]`, `prerequisites_missing` `[]`,
`predecessors` `{"sql97": true, "sql106": true}`, every object of the file absent. Live
`6d0b0b309d8ac8dcbc9dafd2acad0488e44cad7fe0c62907a6ffc10ba37971ce`, equal to the derived pre-state (below); intended
`76c695535453494bf8136d8cf47ef475a415f064a5c4d62ededb0b2fa3fe237d`. Recorded in the staging pin
(`expected_live_definition_sha256`, `execute: true`, wave 87) under the owner's "I approve the SQL 195 staging pin and
staging apply" (recorded with wave 87 in `aws/tests/helpers/staging-sql-wave1.mjs`). The staging apply is a separate run
after this pin is merged and the executor is redeployed carrying it. The production pin stays pending; production has
not been read for SQL 195.

**Staging apply (2026-12-15).** After the staging pin change (#2428, merged to main as `c3346c43`), executor inspect run
49548784031 read the live executor `u5YjaVvuzVFcd1L827Wzx1l5j+LBDDEMkLVOzrmhdec=` without the new pin (it supersedes only
`lib/sql-executor-auth.mjs`) and deploy run 49549614746 deployed main `c3346c43` (CodeSha256
`Eduyi5tTvCgZ7sqYHgsloEJPrAWVlKVISx4QpAkyLkY=`). Apply run 49550379507 applied SQL 195 in staging (wave 87), under the
owner's "I approve the SQL 195 staging pin and staging apply" and "Merge 2428": receipt result `applied`, before
`6d0b0b30…`, after `76c69553…` (the pin's intended). Read-live run 49551191094 (main `c3346c43`) then read the intended
`76c69553…` (`already_applied` true, `precondition_failures` `[]`). This is the production pin's staging acceptance;
production's pre-state is read by the production inspect.

**Production inspect (2026-12-15).** Read-only `--inspect`
(`node scripts/deployment-guard/sql195-tenant-auto-deposit-optin-production-apply.mjs --inspect`) through SSM
`95cb486e-5f44-4af2-acb3-ea2fc8671a78` (AWS-RunShellScript, 13:40:56Z-13:41:03Z) on `i-0c35557c4e5385406` (under the owner's
"Run production inspect"; the runner was started from stopped for it at 13:40:30Z and read as stopped again at
13:41:32Z), main `c3346c43` (tarball sha256 `b31c254e4b24b55f1f88c591685154b783dcb4f04b6bd153d5a890d3c5cc70e8`, checked by
`sha256sum -c` on the runner, `SOURCE_COMMIT` matched, staged by transfer run 49552137588): `ok` true, `read_only` true,
`source_ok` true, `pin_execute` false, connected as `checksops_admin`, `already_applied` false, `missing_dependencies` `[]`,
`prerequisites_missing` `[]`, predecessors `{"sql97": true, "sql106": true}`, `precondition_failures` `[]`; the three
functions, both policies, both tables and the trigger absent, the three definer relations writable. Live
`6d0b0b309d8ac8dcbc9dafd2acad0488e44cad7fe0c62907a6ffc10ba37971ce`, the derived pre-state and staging's pre-state.
An earlier start of the runner the same day (13:34:47Z, stopped 13:35:18Z by the operator's own script when the runner
was not SSM Online in time) sent no command and connected to nothing. The one-shot's `--phase inspect` reads only an
execute-authorized pin, so the pre-pin read is the tool's own `--inspect` (step 2 below), as for SQL 193 and SQL 194.
Recorded in the production pin (`production_inspect`, `expected_live_definition_sha256`, `staging_acceptance`,
`execute: true`) by the owner-approved pin change ("Yes" to opening the production pin PR).

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql195` in
`release-sql-specs.mjs`). Intended `76c695535453494bf8136d8cf47ef475a415f064a5c4d62ededb0b2fa3fe237d`:

```
release sql195 v1
function public.aws_tenant_auto_deposit_optin_audit_row(): lang=plpgsql vol=v parallel=u secdef=true result=trigger config=row_security=off;search_path=public prosrc=66bb27adb6d04956c2a5d4e11373db8ef404ccb78d6e5e60ed0d334e9f861828 acl=owner EXECUTE
function public.aws_set_tenant_auto_deposit_optin(uuid, boolean): lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=row_security=off;search_path=public prosrc=fcebe3dae3d0222aa78580fce5e35213663b1770a283d8e1a6ba89f1cd50fd1d acl=authenticated EXECUTE;checksops EXECUTE;owner EXECUTE
function public.aws_tenant_auto_deposit_optin(uuid): lang=sql vol=s parallel=u secdef=true result=boolean config=row_security=off;search_path=public prosrc=e0a1369799e5a8d5871c8dfaa5705c7e94bcba78adbb1c47e9f62d234dab853d acl=authenticated EXECUTE;checksops EXECUTE;owner EXECUTE
policy public.tenant_auto_deposit_optins aws_select_tenant_auto_deposit_optins: cmd=SELECT permissive=true roles=authenticated qual=c59d102e8d4c01d657b473808a93f48932923975af10092a79d92ee85e88565c with_check=-
policy public.tenant_auto_deposit_optin_audit aws_select_tenant_auto_deposit_optin_audit: cmd=SELECT permissive=true roles=authenticated qual=c59d102e8d4c01d657b473808a93f48932923975af10092a79d92ee85e88565c with_check=-
table public.tenant_auto_deposit_optins: kind=r rls=true forced=false
table public.tenant_auto_deposit_optins column tenant_id: uuid notnull=true default=- acl=
table public.tenant_auto_deposit_optins column enabled: boolean notnull=true default=- acl=
table public.tenant_auto_deposit_optins column enabled_by: uuid notnull=false default=- acl=
table public.tenant_auto_deposit_optins column enabled_at: timestamp with time zone notnull=false default=- acl=
table public.tenant_auto_deposit_optins column stepup_log_id: uuid notnull=false default=- acl=
table public.tenant_auto_deposit_optins column disabled_by: uuid notnull=false default=- acl=
table public.tenant_auto_deposit_optins column disabled_at: timestamp with time zone notnull=false default=- acl=
table public.tenant_auto_deposit_optins column updated_at: timestamp with time zone notnull=true default=28a4dae0461e17af56e979c2095abfbe0bfc45fe9ca8abf3144338a518a1bb8f acl=
table public.tenant_auto_deposit_optins constraint tenant_auto_deposit_optins_enabled_authorized: 2aebb11fb76112b5ac02371ea9ea1ebd303a2ea3e69498484e835aee07b04cb4 validated=true
table public.tenant_auto_deposit_optins constraint tenant_auto_deposit_optins_pkey: 6389a079a1ff3a19fa1944eccdebcfd80d48ea07383c213998d2da88023a52b7 validated=true
table public.tenant_auto_deposit_optins constraint tenant_auto_deposit_optins_stepup_log_id_fkey: 4f8b28ca091c117daa50179658b7d78efb56c06993338dd650b365b5d29efb24 validated=true
table public.tenant_auto_deposit_optins constraint tenant_auto_deposit_optins_tenant_id_fkey: 7f42781354ada4cba94285eec06e82bfbb8e0b7621579554d57f76324d9a067b validated=true
table public.tenant_auto_deposit_optins index tenant_auto_deposit_optins_pkey: 016d462ef3d2d2a44b2fde5dee7740a11ca6c8747e0cb956512fd5a309b34aeb
table public.tenant_auto_deposit_optins policies: aws_select_tenant_auto_deposit_optins
table public.tenant_auto_deposit_optins triggers: aws_tenant_auto_deposit_optin_audit
table public.tenant_auto_deposit_optins acl: authenticated SELECT;checksops SELECT
table public.tenant_auto_deposit_optin_audit: kind=r rls=true forced=false
table public.tenant_auto_deposit_optin_audit column id: uuid notnull=true default=eea9a3e7c2abe43835e2a6fdf92a7d1e6f145ad6dfbfd243fc5d395e5b390a33 acl=
table public.tenant_auto_deposit_optin_audit column tenant_id: uuid notnull=true default=- acl=
table public.tenant_auto_deposit_optin_audit column actor_id: uuid notnull=false default=- acl=
table public.tenant_auto_deposit_optin_audit column operation: text notnull=true default=- acl=
table public.tenant_auto_deposit_optin_audit column old_enabled: boolean notnull=false default=- acl=
table public.tenant_auto_deposit_optin_audit column new_enabled: boolean notnull=false default=- acl=
table public.tenant_auto_deposit_optin_audit column stepup_log_id: uuid notnull=false default=- acl=
table public.tenant_auto_deposit_optin_audit column created_at: timestamp with time zone notnull=true default=28a4dae0461e17af56e979c2095abfbe0bfc45fe9ca8abf3144338a518a1bb8f acl=
table public.tenant_auto_deposit_optin_audit constraint tenant_auto_deposit_optin_audit_operation: 917d787bd186584ca46ac17dde097ecd35dcb4e90d75c3cd7306cc329383f4eb validated=true
table public.tenant_auto_deposit_optin_audit constraint tenant_auto_deposit_optin_audit_pkey: 8c8464f42472e42ee190fc91ca8db79b5351d3a4609040516578d229c56f6fa5 validated=true
table public.tenant_auto_deposit_optin_audit index tenant_auto_deposit_optin_audit_pkey: df35692ab7d9f4cb99df2f22b6a453d7235c6c491603d58fa5072f7412d6b1fc
table public.tenant_auto_deposit_optin_audit index tenant_auto_deposit_optin_audit_tenant_idx: 43591245388dbdc1e799187a5aa09aa80577ed0f9b7116fde2a5f3f0d58d8b8d
table public.tenant_auto_deposit_optin_audit policies: aws_select_tenant_auto_deposit_optin_audit
table public.tenant_auto_deposit_optin_audit triggers: 
table public.tenant_auto_deposit_optin_audit acl: authenticated SELECT;checksops SELECT
trigger public.tenant_auto_deposit_optins aws_tenant_auto_deposit_optin_audit: enabled=O def=eeaf01d9f30af653534296f6f9750c6b1fef225b43494259ff227189bb89bd05
```

**Expected pre-state (both environments), to be confirmed by each environment's own read.** Both tables, both
policies, the trigger and the three functions absent:

```
release sql195 v1
function public.aws_tenant_auto_deposit_optin_audit_row(): absent
function public.aws_set_tenant_auto_deposit_optin(uuid, boolean): absent
function public.aws_tenant_auto_deposit_optin(uuid): absent
policy public.tenant_auto_deposit_optins aws_select_tenant_auto_deposit_optins: absent
policy public.tenant_auto_deposit_optin_audit aws_select_tenant_auto_deposit_optin_audit: absent
table public.tenant_auto_deposit_optins: absent
table public.tenant_auto_deposit_optin_audit: absent
trigger public.tenant_auto_deposit_optins aws_tenant_auto_deposit_optin_audit: absent
```

That is `6d0b0b309d8ac8dcbc9dafd2acad0488e44cad7fe0c62907a6ffc10ba37971ce` (`releaseStateHash('sql195', {})`), read back
on PostgreSQL 16 by `aws/tests/release-sql195-executor.test.mjs`. Each pin records its own environment's read; neither
value is written into a pin before a run reads it. A pre-state other than this one is a stop.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present` (the objects and columns of the file's prerequisite list); `predecessors_applied` (SQL 97 and
SQL 106); `functions_owned_by_login`, `function_results_match` and `function_acl_replaceable` (each function absent,
or owned by the login, with the same result and only the grants the file keeps or revokes);
`created_tables_absent_or_intended` (each table absent or exactly as the file creates it);
`definer_can_write_relations` on `tenants`, `tenant_users` and `financial_stepup_log` (the login is a superuser or
BYPASSRLS, or owns each without FORCE ROW LEVEL SECURITY: with `row_security = off` the functions would otherwise
fail).

Post-conditions: the intended fingerprint; the three functions owned by the login; everything else in schema `public`
unchanged. The tools roll back otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: the staging executor must carry SQL 195 (executor package refresh through the guarded staging executor
   `deploy` mode, its own reviewed run; the package carries the file and the spec). Then `read-live` for
   `sql195-tenant-auto-deposit-optin`. Expected `already_applied` false, `precondition_failures` `[]`,
   `prerequisites_missing` `[]`, predecessors true, every object of the file absent, live `6d0b0b30…`. Otherwise stop.
   Record `LIVE_DEFINITION_SHA256` in the staging pin (`expected_live_definition_sha256`, owner-approved
   `authorization`, `execute: true`) in a reviewed change, `apply`, then `read-live` again.
2. Production: with the owner's OK for that read, the read-only inspect on the runner
   (`node scripts/deployment-guard/sql195-tenant-auto-deposit-optin-production-apply.mjs --inspect`; the
   one-shot's `--phase inspect` refuses a pin with `execute: false`). Expected
   `precondition_failures` `[]`, live `6d0b0b30…`; otherwise stop. Record `production_inspect`, copy
   `live_definition_sha256` into `expected_live_definition_sha256`, record the staging runs in
   `staging_acceptance`, set an owner-approved `authorization` and `execute: true`, in one reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql195
   --approval-scope sql195 … --phase apply` with the owner's words (authorization phrase
   `APPLY_TENANT_AUTO_DEPOSIT_OPTIN`).
4. Record the apply and retire the pin (`execute: false`).

Rollback (not part of this pin; a reviewed step of its own if ever needed): turn each company's opt-in off through
the setter; a new numbered migration that drops the three functions and the two tables.
