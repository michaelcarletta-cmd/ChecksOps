# Production SQL 196 (automatic stakeholder payouts for one check, the database side)

| key | file | what it does |
|---|---|---|
| `sql196` | `aws/workflows/sql/196_check_auto_payouts.sql` (sha256 `60307d0f8dbb9d56f989a418a55dc9423acfb276ffe3e3dfcf603da295f48224`) | Refuses without the objects and columns it reads, SQL 194's fee columns and SQL 97's step-up writer guard included (`55000 sql196_prerequisite_missing`), when the applying login could not read a relation with row security off (`sql196_definer_cannot_read`) or when the table exists with other columns (`sql196_unexpected_table`). Then creates `check_auto_payouts` and `aws_check_auto_payout_shares(uuid)`, `aws_set_check_auto_payout(uuid, boolean, uuid)`, `aws_check_auto_payout(uuid)`, `aws_auto_payouts_claim(timestamptz, integer, uuid[])` and `aws_auto_payout_finish(uuid, text, text)`. |

**Why.** 2026-12-15: once a check's deposit has cleared, a scheduled job with no signed-in user is to send each
stakeholder the share set on the check (SQL 194's fee on `check_stakeholders`), without anyone pressing Send. A member
turns automatic payout on for one check, once, with a fresh authenticator-app step-up; the shares as they stand at
that moment are recorded with it. The payout goes out as soon as the deposit is cleared (no waiting days); there is
no dollar limit; the companies the job runs for come from the job's input, never from the database; a check is paid
at most once; only a check in the Deposited stage is paid (never one that is returned, `funds_released` or
`disbursed_externally`), and only a check nothing has been sent from. This file is only the database side: where that is stored, who may set it, how it is read and how the
job takes and finishes a check.

**What it changes.**
- `public.check_auto_payouts`: one row per check (`check_id` primary key, foreign key to `check_intake_items`
  ON DELETE CASCADE; `tenant_id`, foreign key to `tenants` ON DELETE CASCADE; `enabled`; `enabled_by`, `enabled_at`
  and `stepup_log_id`, a foreign key to `financial_stepup_log`; `snapshot`; `status`; `send_key`; `claimed_at`,
  `finished_at`; `last_error`; `created_at`, `updated_at`). `status` is one of `off`, `armed`, `claimed`, `paid`,
  `partial`, `failed`, `over_allocated`, `stale` (CHECK `check_auto_payouts_status_check`). An enabled row must carry
  who, when, which step-up and the snapshot (CHECK `check_auto_payouts_enabled_authorized`); an armed row is enabled
  (CHECK `check_auto_payouts_armed_enabled`). One index on `(tenant_id, status)`.
- The table: ROW LEVEL SECURITY on (not forced), one SELECT policy TO `authenticated`
  (`aws_is_cross_tenant_reader() OR aws_can_access_tenant(tenant_id)`), SELECT only for `checksops` and
  `authenticated`. No API role can INSERT, UPDATE, DELETE or TRUNCATE it; every write goes through the functions.
- `public.aws_check_auto_payout_shares(uuid)` RETURNS jsonb, STABLE: the check's shares now, in cents
  (`check_amount_cents`, `total_cents`, and one entry per `check_stakeholders` row: a percent fee is
  `Math.round((percent / 100) * check amount * 100)`, a flat fee `Math.round(amount * 100)`, no fee 0), computed in
  float8 with the operations of `src/lib/payments/stakeholderFeeMath.ts` `feePayoutDollars` in the same order and a
  half rounded up as `Math.round` does (PostgreSQL's `round(float8)` rounds a half to even, so it is written out). The
  -pg test compares the two case by case. The snapshot is this value.
- `public.aws_set_check_auto_payout(uuid, boolean, uuid)` RETURNS jsonb: the caller (`auth.uid()`) must be a member
  of the check's company (any `tenant_users` row; the role is ignored, as in SQL 90) or, for turning off only, the
  platform owner (`42501 auto_payout_forbidden`). Turning on needs the caller's own `financial_stepup_log` row, named
  by its id, for that company with `action_key` `payout.auto_arm` (its own key, as SQL 195's `deposit.auto_optin`; a
  `wallet.fund` row does not turn it on), `factor_type` `totp`, `succeeded`, source `app_financial_totp`, a recorded
  `metadata.login_session`, from the last 900 seconds (`42501 auto_payout_stepup_required`), and records its id with
  the snapshot. SQL cannot compare the login session with the caller's (the API gives the database only the user id),
  so the API route must find the row for the caller's login as `loadSessionFundStepUp` does and pass its id. The
  server's allow-list of action keys does not know `payout.auto_arm` yet: until that API change nobody can turn it on.
  It is refused (`55000 auto_payout_check_not_payable`) unless the check's `check_stage` is NULL, `review`,
  `loss_draft`, `endorsing`, `ready_for_deposit` or `deposited` and its `status` is not `returned`, and
  (`55000 auto_payout_prior_payout`) when a `payment_transfers` row of the check has a status other than `failed`,
  `canceled` or `cancelled`. It is refused (`23514`) when the check has no amount
  (`auto_payout_check_amount_missing`), no stakeholder (`auto_payout_no_stakeholders`), no share above 0
  (`auto_payout_no_shares`) or shares that add up to more than the check (`auto_payout_over_allocated`), and
  (`55000 auto_payout_already_processed`) once the job has taken the check. Turning off needs no step-up, for every
  member of the company and for the platform owner; while the job holds the row as `claimed` it is refused
  (`55000 auto_payout_in_progress`: the payout is being sent and a turn-off would not stop it); a row that is paid,
  partial or failed keeps its status.
- `public.aws_check_auto_payout(uuid)` RETURNS jsonb, STABLE: for the company's members and the platform owner, the
  row, the shares now, `matches_snapshot` (whether they still equal the snapshot), `check_payable` and `prior_payout`.
- `public.aws_auto_payouts_claim(timestamptz, integer, uuid[])` RETURNS TABLE: the job's take. Enabled, armed rows of
  the given companies whose check has a `checkalt_deposits` row of the same company with `lower(status) = 'cleared'`
  (`checkalt_deposits.check_intake_item_id`, `tenant_id`), oldest turn-on first, at most 200, FOR UPDATE SKIP LOCKED.
  In this order: a check whose `check_stage` is not `deposited` or whose `status` is `returned`: `stale` with
  `last_error` `check_not_payable`, not returned. A `payment_transfers` row of the check that is not failed or
  canceled: `stale` with `last_error` `prior_payout`, not returned. Shares that add up to more than the check:
  `over_allocated`, not returned. Shares, stakeholders or check amount that differ from the snapshot: `stale` with
  `last_error` `shares_changed_since_enabled`, not returned. Otherwise `claimed`, `send_key` set once, returned. A row
  that is claimed, paid, partial or failed is never returned again.
- `claimed` and `failed` are final in this file, as are `paid` and `partial`: a row the job claimed and never finished
  stays `claimed`, and none of them can be turned on again. Releasing or retrying one would be a later migration.
- `public.aws_auto_payout_finish(uuid, text, text)` RETURNS text: the job records `paid`, `partial` or `failed` for a
  claimed row (`55000 auto_payout_not_claimed` from any other status).
- Each of these changes writes one `check_audit_log` row (`auto_payout_enabled`, `auto_payout_disabled`,
  `auto_payout_claimed`, `auto_payout_stale`, `auto_payout_over_allocated`, `auto_payout_paid`,
  `auto_payout_partial`, `auto_payout_failed`).
- The five functions are SECURITY DEFINER, `search_path = public`, `row_security = off`, owned by the applying
  login, REVOKE ALL FROM PUBLIC; the setter and the reader are EXECUTE for `checksops`, `authenticated` and the owner,
  the claim and the finish for `checksops` and the owner, the shares function for the owner only.

Not changed: any existing table, column, constraint, policy, RLS setting, grant, trigger or function; no row written
by the apply. Nothing calls the functions yet: the API route that turns a check's automatic payout on, the scheduled
job, its schedule, its switch and the list of companies it runs for are separate reviewed steps. This file sends no
money.

**Predecessors.** SQL 97 (only the server writes an `app_financial_totp` step-up row) and SQL 106 (the step-up log is
append-only), both applied to production on 2026-10-21. The turn-on rests on both. SQL 194's fee columns are
prerequisites of the file (columns), not an engine predecessor.

**Status:** applied in staging (wave 88, 2026-12-15, apply run 49583948109); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `f445cc3a-59ca-497b-a544-f646311c351d`, 2026-12-16) by the owner-approved pin change; applied to production (2026-12-16); the production pin is retired (`execute: false`).

**Staging read-live (2026-12-15).** Run 49578297310 (main `543d6742`, after executor inspect run 49576447649, which read
the live executor `Eduyi5tTvCgZ7sqYHgsloEJPrAWVlKVISx4QpAkyLkY=` without main's package (it adds only
`sql/196_check_auto_payouts.sql` and supersedes the three release-engine modules, no collisions), and executor deploy
run 49577387028, which left it at `BoK9FlitNrMJ35bYB5WXyorZOigMpiYvADTvWw8qxsw=`, under the owner's "Then apply SQL 196
to staging"): `already_applied` false, `precondition_failures` `[]`, `prerequisites_missing` `[]`, `predecessors`
`{"sql97": true, "sql106": true}`, every object of the file absent. Live
`3736eaae2e22f623129e228d89d53d311106a3b282ccca133ae8a8027ae0d9f3`, equal to the derived pre-state (below); intended
`7573f804a5d1e94e3544c593b0424ac57d7fc958febe559e41938cc7fef7abaa`. Recorded in the staging pin
(`expected_live_definition_sha256`, `execute: true`, wave 88) under the owner's "Then apply SQL 196 to staging"
(recorded with wave 88 in `aws/tests/helpers/staging-sql-wave1.mjs`). The staging apply is a separate run after this pin
is merged and the executor is redeployed carrying it. The production pin stays pending; production has not been read for
SQL 196.

**Staging apply (2026-12-15).** After the staging pin change (#2434, merged to main as `e621877d`), executor inspect run
49582381907 read the live executor `BoK9FlitNrMJ35bYB5WXyorZOigMpiYvADTvWw8qxsw=` without the new pin and deploy run
49583126862 deployed main `e621877d` (CodeSha256 `NRWADmmGAclLNLu+95xyKFSum6ew+McnWHvgpsUZXj0=`). Apply run 49583948109
applied SQL 196 in staging (wave 88), under the owner's "Then apply SQL 196 to staging" and "yes" to merging the staging
pin PR: receipt result `applied`, before `3736eaae…`, after `7573f804…` (the pin's intended). Read-live run 49584705754
(main `e621877d`) then read the intended `7573f804…` (`already_applied` true, `precondition_failures` `[]`). This is the
production pin's staging acceptance; production's pre-state is read by the production inspect.

**Production inspect (2026-12-16).** Read-only `--inspect`
(`node scripts/deployment-guard/sql196-check-auto-payouts-production-apply.mjs --inspect`) through SSM
`f445cc3a-59ca-497b-a544-f646311c351d` (AWS-RunShellScript, 02:05:21Z-02:05:26Z) on `i-0c35557c4e5385406` (under the owner's
"Then start SQL 196 in production"; the runner was started from stopped for it at about 02:05:00Z, SSM Online 02:05:13Z,
stopped again at 02:05:51Z and read as stopped at 02:06:07Z), main `88af2946` (tarball sha256
`3ddbf2a5e5022a2680d4f9040bc2bc019d63509eb122247eecfd810be924ad4b`, checked by `sha256sum -c` on the runner,
`SOURCE_COMMIT` matched, staged by transfer run 49698109534): `ok` true, `read_only` true, `source_ok` true, `pin_execute`
false, connected as `checksops_admin`, `already_applied` false, `missing_dependencies` `[]`, `prerequisites_missing` `[]`,
predecessors `{"sql97": true, "sql106": true}`, `precondition_failures` `[]`; the five functions, the policy and the table
absent, the eight definer relations writable. Live `3736eaae2e22f623129e228d89d53d311106a3b282ccca133ae8a8027ae0d9f3`,
the derived pre-state and staging's pre-state. The one-shot's `--phase inspect` reads only an execute-authorized pin, so
the pre-pin read is the tool's own `--inspect` (step 2 below), as for SQL 193, SQL 194 and SQL 195. Recorded in the
production pin (`production_inspect`, `expected_live_definition_sha256`, `staging_acceptance`, `execute: true`) by the
owner-approved pin change ("Then start SQL 196 in production").

**Production apply (2026-12-16).** After the pin change (#2470, merged to main as `0ad6c8ab`), transfer run 49702077088
(`sql53-temporary-transfer.yml`) staged main `0ad6c8ab` (tarball sha256
`9aa2b271ba84a15880550826fcdcf5fb59aa902847fed18914ca2eee92ff13ab`, checked by `sha256sum -c` on the runner;
`SOURCE_COMMIT` matched). The owner's words for the run: "Merge the SQL 196 pin and apply it" (passed verbatim as the
approval statement, `--approval-scope sql196`, workstream `prod-sql196-check-auto-payouts-20261216`). Runner: started for
the run (StartInstances about 02:33:10Z, SSM Online by 02:33:39Z) and stopped afterwards (StopInstances 02:35:55Z, read as
stopped at 02:36:11Z).

One-shot `--phase inspect` (SSM `7263c19b-c54d-4272-aef1-d3d47dc8acdf`, one-shot run
`e5e40193-f0fe-4f40-9106-87350b15a73e`, the same commit and tarball): live `3736eaae…` matching the expected pre-state,
`precondition_failures` `[]`, contracts 4/4, 6/6 and 45/45; nothing written. One-shot `--phase apply` (SSM
`2e6354f2-b760-40ab-bbc4-cc423dfb33a2`, 2026-12-16T02:34:38Z to 02:34:51Z, Success, run
`e6b2e0be-1d69-4c8b-a00f-40b394269e1c`, one_use_id `sql196-prod-fd0ad755-7ac1-4529-91fe-281d79c4f017`): all 11 steps ok;
its inspect step read live `3736eaae…` (`live_matches_expected` true, `precondition_failures` `[]`, predecessors `sql97`
and `sql106` applied); contracts claim-ledger (4/4), tenant-isolation (6/6) and financial-write-protections (45/45) ok;
receipt `3736eaae…` → `7573f804a5d1e94e3544c593b0424ac57d7fc958febe559e41938cc7fef7abaa` (intended), result `applied`;
post-apply inspect `already_applied` true, `precondition_failures` `[]`, the table `check_auto_payouts` (RLS on), its
policy and the five functions intended (`aws_set_check_auto_payout` and `aws_check_auto_payout` EXECUTE
`authenticated`, `checksops` and the owner; `aws_auto_payouts_claim` and `aws_auto_payout_finish` `checksops` and the
owner; `aws_check_auto_payout_shares` the owner only). No separate read-only `--inspect` was run afterwards.

The command printed three lines of its own (the two s3 downloads, `sha256sum -c` OK) and then the one-shot's whole JSON
output. The SSM agent's own copy of that stdout on the runner (32969 bytes, sha256
`ececef91749bce3a6cf26e95fbe1cd68d9c381c99ab09ce2f1db4ac2b0a219d7`; top-level `ok` true, `errors` `[]`,
`manifest_deleted` true) was read back by the read-only SSM `41d208c1-f888-481e-8dc5-dc9ad740a9f2` (the SSM output itself
is cut at 24,000 characters) and decoded to the same size and sha256. The pin's `applied` is `details.applied` unchanged
(sha256 `65406ac948651edcc62448d68ea4a7285c36e23d22db9dbb147b808611fcc095` of its compact JSON), with `source_staged_by`,
the three SSM command ids, `steps`, `manifest_sha256`, `manifest_deleted`, `migration_source_sha256` and an
`operator_note` added. `execute` is false again. No money moved: nothing calls the new functions yet. The check automatic
payout API route and the automatic payout job are not deployed to production, and the job's switches
(`AWS_AUTO_PAYOUT_ENABLED`, `AWS_AUTO_PAYOUT_DRY_RUN_ENABLED`) and its schedule stay off there; this apply changed the
database only. Not verified: the owner had not reported a production acceptance when this was recorded. This record does
not change the overlay plan's `sql_prerequisites`.

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql196` in
`release-sql-specs.mjs`). Intended `7573f804a5d1e94e3544c593b0424ac57d7fc958febe559e41938cc7fef7abaa`:

```
release sql196 v1
function public.aws_check_auto_payout_shares(uuid): lang=sql vol=s parallel=u secdef=true result=jsonb config=row_security=off;search_path=public prosrc=8b696455423e199b4403e3e871288eed53ad7a1d24cb18a0ee8562fb864acc79 acl=owner EXECUTE
function public.aws_set_check_auto_payout(uuid, boolean, uuid): lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=row_security=off;search_path=public prosrc=0abee2709a1d1c0b48e65a806a7d8d4e1921b502d913c8d8bffdbb992a19e6dc acl=authenticated EXECUTE;checksops EXECUTE;owner EXECUTE
function public.aws_check_auto_payout(uuid): lang=plpgsql vol=s parallel=u secdef=true result=jsonb config=row_security=off;search_path=public prosrc=eb95a89475596d61bb89b5ff1c8b52a2aaabeca6d49ce600c6b40e19c7e8a69e acl=authenticated EXECUTE;checksops EXECUTE;owner EXECUTE
function public.aws_auto_payouts_claim(timestamp with time zone, integer, uuid[]): lang=plpgsql vol=v parallel=u secdef=true result=TABLE(check_id uuid, tenant_id uuid, send_key uuid, snapshot jsonb, enabled_by uuid, stepup_log_id uuid, claimed_at timestamp with time zone) config=row_security=off;search_path=public prosrc=6e933f021e7e78c057d64301b1aa8c8f90123be8f149a60d505e558ce0852cba acl=checksops EXECUTE;owner EXECUTE
function public.aws_auto_payout_finish(uuid, text, text): lang=plpgsql vol=v parallel=u secdef=true result=text config=row_security=off;search_path=public prosrc=9c82b67b3ec8e1bbf2f1e93a166eb111b5c21030e1d06e74090a7b9a1d32f55a acl=checksops EXECUTE;owner EXECUTE
policy public.check_auto_payouts aws_select_check_auto_payouts: cmd=SELECT permissive=true roles=authenticated qual=c59d102e8d4c01d657b473808a93f48932923975af10092a79d92ee85e88565c with_check=-
table public.check_auto_payouts: kind=r rls=true forced=false
table public.check_auto_payouts column check_id: uuid notnull=true default=- acl=
table public.check_auto_payouts column tenant_id: uuid notnull=true default=- acl=
table public.check_auto_payouts column enabled: boolean notnull=true default=- acl=
table public.check_auto_payouts column enabled_by: uuid notnull=false default=- acl=
table public.check_auto_payouts column enabled_at: timestamp with time zone notnull=false default=- acl=
table public.check_auto_payouts column stepup_log_id: uuid notnull=false default=- acl=
table public.check_auto_payouts column snapshot: jsonb notnull=false default=- acl=
table public.check_auto_payouts column status: text notnull=true default=ff038d463109c70f0bd879b560684955f8928f3268dae008419e28701b95ca2c acl=
table public.check_auto_payouts column send_key: uuid notnull=false default=- acl=
table public.check_auto_payouts column claimed_at: timestamp with time zone notnull=false default=- acl=
table public.check_auto_payouts column finished_at: timestamp with time zone notnull=false default=- acl=
table public.check_auto_payouts column last_error: text notnull=false default=- acl=
table public.check_auto_payouts column created_at: timestamp with time zone notnull=true default=28a4dae0461e17af56e979c2095abfbe0bfc45fe9ca8abf3144338a518a1bb8f acl=
table public.check_auto_payouts column updated_at: timestamp with time zone notnull=true default=28a4dae0461e17af56e979c2095abfbe0bfc45fe9ca8abf3144338a518a1bb8f acl=
table public.check_auto_payouts constraint check_auto_payouts_armed_enabled: 482571915222d5bcc69685193fe3e8088010c44bf179a81575a92fccb6052d24 validated=true
table public.check_auto_payouts constraint check_auto_payouts_check_id_fkey: f303cf0a8a9f262c923beb16208f8c84f62c969d283f582f0e045ba82d6767ae validated=true
table public.check_auto_payouts constraint check_auto_payouts_enabled_authorized: eef94b498676ec84414bff06b686eeac3d851a4464847a9a8fcf0efc207e499d validated=true
table public.check_auto_payouts constraint check_auto_payouts_pkey: d6a00c521fceb5ae37d0245a5ed884eb1fef848b16d63cfebc5af3da67ddf1c3 validated=true
table public.check_auto_payouts constraint check_auto_payouts_status_check: c96acde5bd63f41b19972b9dd76f6d55e6f4cfc39b39c6ceb8fe15b6b7f0b93c validated=true
table public.check_auto_payouts constraint check_auto_payouts_stepup_log_id_fkey: 4f8b28ca091c117daa50179658b7d78efb56c06993338dd650b365b5d29efb24 validated=true
table public.check_auto_payouts constraint check_auto_payouts_tenant_id_fkey: 7f42781354ada4cba94285eec06e82bfbb8e0b7621579554d57f76324d9a067b validated=true
table public.check_auto_payouts index check_auto_payouts_pkey: d51df563b3a18c032587454944b08919cc7697fc6c7a65c7f4075b9851de4ed1
table public.check_auto_payouts index check_auto_payouts_tenant_status_idx: 0650144060181496e1c31211258a84a2a39c54c8d043c1c34e67d25261233b30
table public.check_auto_payouts policies: aws_select_check_auto_payouts
table public.check_auto_payouts triggers: 
table public.check_auto_payouts acl: authenticated SELECT;checksops SELECT
```

**Expected pre-state (both environments), to be confirmed by each environment's own read.** The table, the policy
and the five functions absent:

```
release sql196 v1
function public.aws_check_auto_payout_shares(uuid): absent
function public.aws_set_check_auto_payout(uuid, boolean, uuid): absent
function public.aws_check_auto_payout(uuid): absent
function public.aws_auto_payouts_claim(timestamp with time zone, integer, uuid[]): absent
function public.aws_auto_payout_finish(uuid, text, text): absent
policy public.check_auto_payouts aws_select_check_auto_payouts: absent
table public.check_auto_payouts: absent
```

That is `3736eaae2e22f623129e228d89d53d311106a3b282ccca133ae8a8027ae0d9f3` (`releaseStateHash('sql196', {})`), read back
on PostgreSQL 16 by `aws/tests/release-sql196-executor.test.mjs`. Each pin records its own environment's read; neither
value is written into a pin before a run reads it. A pre-state other than this one is a stop.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present` (the objects and columns of the file's prerequisite list); `predecessors_applied` (SQL 97 and
SQL 106); `functions_owned_by_login`, `function_results_match` and `function_acl_replaceable` (each function absent,
or owned by the login, with the same result and only the grants the file keeps or revokes);
`created_tables_absent_or_intended` (the table absent or exactly as the file creates it);
`definer_can_write_relations` on `tenants`, `tenant_users`, `financial_stepup_log`, `check_intake_items`,
`check_stakeholders`, `checkalt_deposits`, `check_audit_log` and `payment_transfers` (the login is a superuser or BYPASSRLS, or owns each
without FORCE ROW LEVEL SECURITY: with `row_security = off` the functions would otherwise fail).

Post-conditions: the intended fingerprint; the five functions owned by the login; everything else in schema `public`
unchanged. The tools roll back otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: the staging executor must carry SQL 196 (executor package refresh through the guarded staging executor
   `deploy` mode, its own reviewed run; the package carries the file and the spec). Then `read-live` for
   `sql196-check-auto-payouts`. Expected `already_applied` false, `precondition_failures` `[]`,
   `prerequisites_missing` `[]`, predecessors true, every object of the file absent, live `3736eaae…`. Otherwise stop.
   Record `LIVE_DEFINITION_SHA256` in the staging pin (`expected_live_definition_sha256`, owner-approved
   `authorization`, `execute: true`) in a reviewed change, `apply`, then `read-live` again.
2. Production: with the owner's OK for that read, the read-only inspect on the runner
   (`node scripts/deployment-guard/sql196-check-auto-payouts-production-apply.mjs --inspect`; the
   one-shot's `--phase inspect` refuses a pin with `execute: false`). Expected
   `precondition_failures` `[]`, live `3736eaae…`; otherwise stop. Record `production_inspect`, copy
   `live_definition_sha256` into `expected_live_definition_sha256`, record the staging runs in
   `staging_acceptance`, set an owner-approved `authorization` and `execute: true`, in one reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql196
   --approval-scope sql196 … --phase apply` with the owner's words (authorization phrase
   `APPLY_CHECK_AUTO_PAYOUTS`).
4. Record the apply and retire the pin (`execute: false`).

Rollback (not part of this pin; a reviewed step of its own if ever needed): turn each check's automatic payout off
through the setter; a new numbered migration that drops the five functions and the table.
