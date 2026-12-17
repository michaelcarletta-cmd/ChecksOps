# Production SQL 198 (a Standard send has its own $0.50 fee)

| key | file | what it does |
|---|---|---|
| `sql198` | `aws/workflows/sql/198_standard_send_fee.sql` (sha256 `ea96b4a958d05f46a720362bfa11e32aca5c0db6e8fbeb88f3004e34da5990d1`) | Refuses without a table or column it reads or SQL 120's three send fee functions (`55000 sql198_prerequisite_missing`). Then admits `moov_standard` in a live CHECK on `check_billing_events.event_type` if one exists (as SQL 153; none in the repository), replaces SQL 120's `aws_send_speed_fee_type(text)`, `aws_send_speed_fee_cents(uuid, text)` and `aws_record_send_speed_fee()` in place and adds `tenant_maintenance_payments.standard_count` / `standard_usage_cents`. |

**Why.** Owner 2026-12-17: "If the system sees that the wallet has enough money can it show same day and next day
disbursements but if it sees there is not enough money in wallet it shows standard disbursement?"; asked what each should
cost, "$1.00 / $0.75 / $0.50" (Same Day, Next Day, Standard, per recipient as today's single $0.75 Disbursement fee);
asked how the $0.50 should be charged (the fee is recorded by SQL 120's trigger, which bills every non-Same-Day send at
the next-day rate), "Add the database change (Recommended)".

**What it changes.**
- `public.aws_send_speed_fee_type(text)`: SQL 120's, replaced in place (sql, IMMUTABLE, `search_path = public`, EXECUTE
  for the owner only). `same_day` / `moov_same_day` -> `moov_same_day`; `next_day` / `moov_next_day` / `ach` / no
  speed -> `moov_next_day`; `standard` / `moov_standard` -> `moov_standard` (new); anything else -> NULL (no fee).
- `public.aws_send_speed_fee_cents(uuid, text)`: SQL 120's, replaced in place (sql, STABLE, SECURITY DEFINER,
  `search_path = public`, `row_security = off`, EXECUTE for the owner only). `moov_standard` a flat 50 cents;
  `moov_same_day` the tenant's `same_day_rate_cents`, else 100; `moov_next_day` the tenant's `next_day_rate_cents`,
  else 75 (both unchanged).
- `public.aws_record_send_speed_fee()`: SQL 120's trigger function, replaced in place (plpgsql, SECURITY DEFINER,
  `search_path = public`, `row_security = off`, EXECUTE for the owner only) with SQL 120's body and one change: the
  recipient's existing fee is found whatever its send fee type (`moov_same_day`, `moov_next_day`, `moov_standard`).
  Without it, a recipient whose first leg was billed `moov_next_day` before the apply (written `'standard'`) would be
  billed again as `moov_standard` when a later leg is posted, and its fee would not be voided when every leg failed.
- `tenant_maintenance_payments.standard_count` and `standard_usage_cents` (integer NOT NULL DEFAULT 0, no grant): the
  monthly invoice's Standard line, beside `next_day_count` / `next_day_usage_cents`.
- `check_billing_events.event_type`: if the live table carries a single-column CHECK listing event types, `moov_standard`
  is appended to the live list (same name, same validity); any other shape is refused
  (`sql198_event_type_check_unrecognized`). The tooling requires no such CHECK (`no_event_type_check`), so this step is
  a no-op wherever the tools apply it.

Not changed: SQL 120's two triggers and its one-fee-per-leg index (one fee per recipient of a send, written on its first
posted leg; voided, uninvoiced, when every leg of the recipient failed or was canceled); SQL 120's other two functions;
every recorded fee (no backfill, no re-pricing); every tenant rate; no row written by the apply.

**Order (both environments).** The API change that writes `'next_day'` for a Next Day send and `'standard'` only for a
Standard send (wallet short, the shortfall pulled from the linked bank) must be deployed in an environment BEFORE this
file is applied there. Until then the API writes `'standard'` for its one $0.75 Disbursement, and this file would bill
it $0.50. The reverse order is safe: with that API live and this file not yet applied, a Standard send is billed $0.75
(as today) until the apply.

**Predecessor.** SQL 120 (applied in staging and production); SQL 198 supersedes it. After SQL 198, SQL 120 counts as
applied only while its other two functions, its triggers and its index still match (staging pin
`superseded_intended_sha256.sql120` `4c3991b8794004e3b1ec55c7f2453d74f358dac6f11ff41f5e4d3896208a8e90`).

**Status:** applied in staging (wave 90, 2026-12-17, apply run 50095621430); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `25c4bf44-13bb-469d-a0b6-1aa785986c19`, 2026-12-17) by the owner-approved pin change; applied to production (2026-12-17), after the production API rebuild carrying moov-send.mjs (PR #2528, Next Day legs write `'next_day'`) was live there (step 0); the production pin is retired (`execute: false`).

**Staging read-live (2026-12-17).** Run 50088234150 (main `04270463`, after executor inspect run 50086188708, which read
the live executor `phwGwqKVpy8Ocyw5iYzl861M3doLhPv0sEZC93rPVo8=` without main's package (it adds only
`sql/198_standard_send_fee.sql` and supersedes the three release-engine modules, no collisions), and executor deploy run
50087074874, which left it at `tjIFtZtv3nVLXTu6tkKTPoMW0su/13mvxi+wxuG3PZM=`, under the owner's "Merge both when green
and deploy to staging" and "Yes" to merging this PR (#2525) when green and putting it on staging after the buttons are
live there (staging rebuild run 50078838519 VERIFIED)): `already_applied` false, `precondition_failures` `[]`,
`prerequisites_missing` `[]`, `predecessors` `{"sql120": true}`, `counts` `{"event_type_checks": 0}` (no CHECK on
`check_billing_events.event_type`, so that step is a no-op in staging), SQL 120's three send fee functions in place
(state `different` from SQL 198's), the two columns `absent`. Live
`98be0dcc5c329964c575887f46071744c578514e45b8a3991d580ea48b3334ae`, equal to the derived pre-state (below); intended
`69b1d4c05efb261338e2ae5d745b171567d173552e25c2893a592ae4f851702b`. Recorded in the staging pin
(`expected_live_definition_sha256`, `execute: true`, wave 90) under those words (recorded with wave 90 in
`aws/tests/helpers/staging-sql-wave1.mjs`). The staging apply is a separate run after this pin is merged and the
executor is redeployed carrying it. The production pin stays pending; production has not been read for SQL 198.

**Staging apply (2026-12-17).** After the staging pin change (#2534, merged to main as `3dbc90b1`), executor inspect run
50093554047 read the live executor `tjIFtZtv3nVLXTu6tkKTPoMW0su/13mvxi+wxuG3PZM=` without the new pin and deploy run
50094372482 deployed main `3dbc90b1` (CodeSha256 `9sPTehax4EKy/GDsAaQOhAW4I82feH0JZ5AF8yXySnM=`). Apply run 50095621430
applied SQL 198 in staging (wave 90, pin commit `21afc67e`), after the API of PR #2528 was on staging (staging rebuild run
50078838519): receipt result `applied`, before `98be0dcc…`, after `69b1d4c0…` (the pin's intended). Read-live run
50096211104 (main `3dbc90b1`) then read the intended `69b1d4c0…` (`already_applied` true, `precondition_failures` `[]`,
`event_type_checks` 0). This is the production pin's staging acceptance; production's pre-state is read by the
production inspect.

**Production inspect (2026-12-17).** Read-only `--inspect`
(`node scripts/deployment-guard/sql198-standard-send-fee-production-apply.mjs --inspect`) through SSM
`25c4bf44-13bb-469d-a0b6-1aa785986c19` (AWS-RunShellScript, 17:02:17Z-17:02:24Z, the same command as SQL 197's read-only
inspect) on `i-0c35557c4e5385406` (under the owner's "Start the production steps"; the runner was started from stopped for
it at about 17:01:10Z, stopped again at 17:02:32Z and read as stopped at 17:02:54Z), main `5b368c4c` (tarball sha256
`e30e9aa127057fcbb477c6bfde4b81a87f0ba5d44d428671f298469e183cf889`, checked by `sha256sum -c` on the runner,
`SOURCE_COMMIT` matched, staged by transfer run 50107908599): `ok` true, `read_only` true, `source_ok` true, `pin_execute`
false, connected as `checksops_admin`, `already_applied` false, `missing_dependencies` `[]`, `prerequisites_missing` `[]`,
predecessors `{"sql120": true}`, `counts` `{"event_type_checks": 0}`, `precondition_failures` `[]`; SQL 120's three send
fee functions in place (state `different` from SQL 198's), the two columns absent, `tenants` and `check_billing_events`
writable by the definer. Live `98be0dcc5c329964c575887f46071744c578514e45b8a3991d580ea48b3334ae`, the derived pre-state
and staging's pre-state. The one-shot's `--phase inspect` reads only an execute-authorized pin, so the pre-pin read is the
tool's own `--inspect` (step 2 below), as for SQL 193 to SQL 196. Recorded in the production pin (`production_inspect`,
`expected_live_definition_sha256`, `staging_acceptance`, `execute: true`) by the owner-approved pin change ("Start the
production steps"). The production apply (step 3) still waits for step 0 in production: the production API rebuild
carrying moov-send.mjs (PR #2528) is not live yet.

**Production apply (2026-12-17).** Step 0 first: the production API rebuild carrying moov-send.mjs (PR #2528) was live in
production before the apply (production rebuild apply run 50125628887, VERIFIED at 18:24:59Z). After the pin change (#2540,
merged to main as `54d5b71d`), transfer run 50127587586 (`sql53-temporary-transfer.yml`) staged main `54d5b71d` (tarball
sha256 `def961fcafd815f2a6e6a18878911fd17675a167520b3d82af07836c1cd70b89`, checked by `sha256sum -c` on the runner;
`SOURCE_COMMIT` matched). The owner's words for the run: "Apply SQL 197 and SQL 198 to production" (passed verbatim as the
approval statement, `--approval-scope sql198`, workstream `prod-sql198-standard-send-fee-20261217`). Runner: started for
the SQL 197 and SQL 198 commands (StartInstances 18:35:27Z, SSM Online 18:36:14Z) and stopped afterwards (StopInstances
18:53:13Z, read as stopped at 18:53:35Z).

First attempt: SSM `e5c9bb8e-56b3-408d-b607-a8d4835cf50f` (18:36:30Z to 18:37:02Z) ran SQL 197's inspect and apply, then
SQL 198's one-shot `--phase inspect` (exit 0; its output is lost, because the command's stdout was cut at 24,000
characters inside SQL 197's output) and SQL 198's `--phase apply`, run `785e4957-9cf8-49b5-9e6e-80a1b4971d6e`. That run
stopped at preflight with `LEASE_HELD`: SQL 197's lease (`prod-sql197-auto-payout-fallback-20261217`, acquired
18:36:48.755Z, expiry 18:51:48.755Z) was still held. Its inspect read live `98be0dcc…` (`live_matches_expected` true,
`precondition_failures` `[]`); no receipt was issued, nothing was written, its manifest was deleted and its one_use_id
`sql198-prod-6a1dfa63-04d4-48fd-8232-295627207b0b` was not used. The command's status was Failed for that reason only.

One-shot `--phase apply`, after the lease expired (SSM `f51504b5-fc59-47f8-aedb-1d94a811c8a0`, 2026-12-17T18:52:53Z to
18:53:05Z, Success, EXIT=0, run `a388ebfc-7d2e-4a26-a8f8-4ef7e201d603`, one_use_id
`sql198-prod-ec41f767-3f0c-49cf-b1ac-82ace0343194`): all 11 steps ok; its inspect step read live `98be0dcc…`
(`live_matches_expected` true, `precondition_failures` `[]`, predecessor `sql120` applied); contracts claim-ledger (4/4),
tenant-isolation (6/6) and financial-write-protections (45/45) ok; receipt `98be0dcc…` →
`69b1d4c05efb261338e2ae5d745b171567d173552e25c2893a592ae4f851702b` (intended), result `applied`; post-apply inspect
`already_applied` true, `precondition_failures` `[]`, the three send fee functions intended (EXECUTE the owner only) and
`tenant_maintenance_payments.standard_count` and `standard_usage_cents` intended; unrelated catalog `a3092f47…`;
`manifest_sha256` `968665f7…`, `manifest_deleted` true. No separate read-only `--inspect` was run afterwards.

The command printed `sha256sum -c` OK, `SOURCE_COMMIT` and `EXIT=0`, then the one-shot's whole output gzip-compressed and
base64-encoded, so the SSM output's 24,000-character limit could not cut it. Decoded, it is 24608 bytes of JSON, sha256
`4df981d50fd78bdbf9d680d6ea42b233f608b42218e74e663485e11cf628645f` (top-level `ok` true, `errors` `[]`). The pin's `applied`
is `details.applied` unchanged (sha256 `b1adad4c3310ba37f320ebac58a0144bc02e973bb17e5d33c8061ed843a804d9` of its compact
JSON), with `source_staged_by`, the SSM command ids (inspect and first attempt `e5c9bb8e`, apply `f51504b5`), `steps`,
`manifest_sha256`, `manifest_deleted`, `migration_source_sha256` and an `operator_note` added. `execute` is false again.
The apply wrote no row. Not verified: the owner had not reported a production acceptance when this was recorded, and this
record does not check any send or invoice billed since the apply. This record does not change the overlay plan's
`sql_prerequisites`.

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql198` in
`release-sql-specs.mjs`). Intended `69b1d4c05efb261338e2ae5d745b171567d173552e25c2893a592ae4f851702b`:

```
release sql198 v1
function public.aws_send_speed_fee_type(text): lang=sql vol=i parallel=u secdef=false result=text config=search_path=public prosrc=7b4aa219fc577fd1b967ac30cfc390b47b25a46f036b7011a21cb0a7cc8b2a2d acl=owner EXECUTE
function public.aws_send_speed_fee_cents(uuid, text): lang=sql vol=s parallel=u secdef=true result=integer config=row_security=off;search_path=public prosrc=9fa424e1f0182d3b8dc0d81630c333a3c513f21383a9be4b4b2af4e38708f1ef acl=owner EXECUTE
function public.aws_record_send_speed_fee(): lang=plpgsql vol=v parallel=u secdef=true result=trigger config=row_security=off;search_path=public prosrc=86b8a669674313715de7eea0a87ac0fc44e1db6511d74f58136881f68639d369 acl=owner EXECUTE
column public.tenant_maintenance_payments.standard_count: integer notnull=true default=5feceb66ffc86f38d952786c6d696c79c2dbc239dd4e91b46729d73a27fb57e9 acl=
column public.tenant_maintenance_payments.standard_usage_cents: integer notnull=true default=5feceb66ffc86f38d952786c6d696c79c2dbc239dd4e91b46729d73a27fb57e9 acl=
```

**Expected pre-state (both environments), to be confirmed by each environment's own read.** SQL 120's three send fee
functions in place, the two columns absent:

```
release sql198 v1
function public.aws_send_speed_fee_type(text): lang=sql vol=i parallel=u secdef=false result=text config=search_path=public prosrc=7218a7baf0a6af67e9e664e3d515d12f937d8600f4522df91a2f2edcc51b0435 acl=owner EXECUTE
function public.aws_send_speed_fee_cents(uuid, text): lang=sql vol=s parallel=u secdef=true result=integer config=row_security=off;search_path=public prosrc=fec4b41771273667410340544368c826efea22da39b9f4a845551b4fa7b20d54 acl=owner EXECUTE
function public.aws_record_send_speed_fee(): lang=plpgsql vol=v parallel=u secdef=true result=trigger config=row_security=off;search_path=public prosrc=900e7548e7aa5a6d1103c585ce025fc3552ee63e5abc80690f9acbff7ddb57fb acl=owner EXECUTE
column public.tenant_maintenance_payments.standard_count: absent
column public.tenant_maintenance_payments.standard_usage_cents: absent
```

That is `98be0dcc5c329964c575887f46071744c578514e45b8a3991d580ea48b3334ae` (`releaseStateHash('sql198', { functions:
SQL 120's three send fee functions })`), read back on PostgreSQL 16 by `aws/tests/release-sql198-executor.test.mjs`. Each pin
records its own environment's read; neither value is written into a pin before a run reads it. A pre-state other than
this one is a stop.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present` (the tables, columns and SQL 120's three send fee functions); `predecessors_applied` (SQL 120);
`altered_relations_owned_by_login` (`check_billing_events`, `tenant_maintenance_payments`); `functions_owned_by_login`,
`function_results_match` and `function_acl_replaceable`; `added_columns_absent_or_intended`; `no_event_type_check`
(the catalog count `event_type_checks` is 0); `definer_can_write_relations` on `tenants` and `check_billing_events`.

Post-conditions: the intended fingerprint; the three functions owned by the login; everything else in schema `public`
unchanged. The tools roll back otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

0. The API change (wallet-aware send speeds: Next Day legs write `'next_day'`) deployed to the environment first, through
   its own reviewed Lambda step.
1. Staging: the staging executor must carry SQL 198 (executor package refresh through the guarded staging executor
   `deploy` mode, its own reviewed run). Then `read-live` for `sql198-standard-send-fee`. Expected `already_applied`
   false, `precondition_failures` `[]`, `prerequisites_missing` `[]`, live `98be0dcc…`. Otherwise stop. Record
   `LIVE_DEFINITION_SHA256` in the staging pin (`expected_live_definition_sha256`, owner-approved `authorization`,
   `execute: true`) in a reviewed change, `apply`, then `read-live` again.
2. Production: with the owner's OK for that read, the read-only inspect on the runner
   (`node scripts/deployment-guard/sql198-standard-send-fee-production-apply.mjs --inspect`, or the one-shot
   `--phase inspect` once the pin is execute-authorized). Expected `precondition_failures` `[]`, live `98be0dcc…`;
   otherwise stop. Record `production_inspect`, copy `live_definition_sha256` into `expected_live_definition_sha256`,
   record the staging runs in `staging_acceptance`, set an owner-approved `authorization` and `execute: true`, in one
   reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql198
   --approval-scope sql198 … --phase apply` with the owner's words (authorization phrase `APPLY_STANDARD_SEND_FEE`).
   Not before step 0 is done in production (the production API rebuild carrying moov-send.mjs, PR #2528).
4. Record the apply and retire the pin (`execute: false`).

Rollback (not part of this pin; a reviewed step of its own if ever needed): a new numbered migration that puts SQL 120's
three send fee functions back and drops the two columns once nothing uses them.
