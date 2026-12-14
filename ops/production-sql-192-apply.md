# Production SQL 192 (an outside payment can be recorded past the check amount)

| key | file | what it does |
|---|---|---|
| `sql192` | `aws/workflows/sql/192_external_disbursement_past_check_amount.sql` (sha256 `a86b43fb772b20e97e2d35d1efb46aaaf0be04da4b91df9be4982110ab4e69fb`) | Refuses without the disbursement, check, transfer and stakeholder schema (the columns the function reads and writes), SQL 90's `aws_can_write_tenant(uuid)`, `auth.uid()` and role `checksops` (`55000 sql192_prerequisite_missing`), or when the applying login could not read and write `disbursement_batches`, `disbursement_splits`, `check_intake_items`, `payment_transfers`, `stakeholder_accounts` and `check_stakeholders` as a DEFINER owner past RLS (`55000 sql192_definer_cannot_write`). Then replaces SQL 150's `aws_record_external_disbursement(uuid, uuid, jsonb, text)` in place. |

**Why.** Owner 2026-12-14: "we will need to be able to disburse payments that exceed the check amount to keep track of
the claim check file. Just allow tenants to disburse more than that check amount for every check", then, asked which
paths: "Everything, including moov", and for the screen: "Allow silently". The Funds tab and the Disbursement console
stopped refusing in PR #2377. SQL 150 still refuses an outside payment whose total is above what is left on the check
(`P0001 external_disbursement_exceeds_available`).

**What it changes.** One function, `public.aws_record_external_disbursement(uuid, uuid, jsonb, text)`, replaced in place
with SQL 150's signature, result (`jsonb`), attributes (plpgsql, VOLATILE, SECURITY DEFINER, `search_path` public,
pg_temp), owner and grant (EXECUTE for `checksops` and the owner; PUBLIC, `anon`, `authenticated` and `service_role`
revoked), with two changes in its body:
- a total above what is left on the check (the check amount less this tenant's live splits and Moov send legs on it,
  never below 0) is recorded; the function no longer raises `external_disbursement_exceeds_available`;
- `remaining_cents` in the result is `GREATEST(0, available - total)` and `fully_disbursed` is `total >= available`, so
  a check paid past its amount reads as fully disbursed and never shows a negative remainder.

Everything else is SQL 150's: the member gate (`42501 external_disbursement_forbidden`), the input checks
(`22023 external_disbursement_invalid`), the check locked `FOR UPDATE` and owned by the tenant
(`P0002 external_disbursement_check_not_found`), the idempotency key (`23505 external_disbursement_key_reused` on
reuse), one completed batch and one settled `external_check` split per payment. Not changed: any table, column,
constraint, policy, RLS setting, grant or trigger; no row written by the apply. No API, Lambda or SPA change is part
of this pin. Moov sends do not go through this function and have no check-amount cap.

**Predecessor.** SQL 150 (it is the function's current body; SQL 150 itself superseded SQL 147). SQL 192 supersedes SQL
150, so after SQL 192, SQL 150 (and through it SQL 147) counts as applied while SQL 192 is. No
`superseded_intended_sha256` is pinned (as SQL 150 for SQL 147): SQL 150's only object is the function SQL 192
replaces.

**Status:** applied in staging (wave 84, 2026-12-14, apply run 49307922747); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `57972fbd-0c01-487e-b2cf-2494c7cba674`, 2026-12-14) by the owner-approved pin change; applied to production (2026-12-14); the production pin is retired (`execute: false`).

**Staging read-live (2026-12-14).** Run 49301973594 (main `e16d05e0`, after executor inspect run 49300140431, which read
the live executor `Drox6hZC2BrTzH1dJUiEaBqu8anZFVJGLYm7DUGzeiU=` without main's package (it adds only
`sql/192_external_disbursement_past_check_amount.sql` and supersedes the three release-engine modules, no collisions), and
executor deploy run 49301006274, which left it at `FUkwGjNmyDFTn3G83a1H0ZI+57g4xH/mTPsKvldG+h8=`), under the owner's "Yes"
to "Do you want me to start the read-only staging check of SQL 192?" and "Yes, run the deploy then the read-live":
`already_applied` false, `precondition_failures` `[]`, `prerequisites_missing` `[]`, `predecessors` `{ sql150: true }`, SQL
150's `aws_record_external_disbursement` in place, the six definer relations writable. Live
`f0bb6cef232bc6ef87999950b58e2533ec78b42079200ef5b118f7d49a4aac33`, equal to the derived pre-state (below); intended
`ecf280c33748e2e3fa14fd4b8fb1839c525749616aa5d33a7c2801d0e4fb672d`. Recorded in the staging pin
(`expected_live_definition_sha256`, `execute: true`, wave 84) under the owner's "Yes open the staging pin PR" (recorded
with wave 84 in `aws/tests/helpers/staging-sql-wave1.mjs`). The staging apply is a separate run after this pin is merged
and the executor is redeployed carrying it. The production pin stays pending; production's own
`aws_record_external_disbursement` has not been read for SQL 192.

**Staging apply (2026-12-14).** After the staging pin change (#2380, merged to main as `ee0cab44`), executor inspect run
49305553598 read the live executor `FUkwGjNmyDFTn3G83a1H0ZI+57g4xH/mTPsKvldG+h8=` without the new pin and deploy run
49306409266 deployed main `ee0cab44` (CodeSha256 `Ka7vwHQwCBiInbSKX4pmKqNfrmvFsEbgwX+2yIpynzI=`). Read-live run 49307272492
read the pre-state again (`f0bb6cef…`, `already_applied` false, `precondition_failures` `[]`, `pin_executable` true,
`apply_preconditions_met` true). Apply run 49307922747 applied SQL 192 in staging (wave 84), under the owner's "Then run the
staging deploy and apply for SQL 192": receipt result `applied`, before `f0bb6cef…`, after `ecf280c3…` (the pin's
intended). Read-live run 49308565941 (main `ee0cab44`) then read the intended `ecf280c3…` (`already_applied` true,
`precondition_failures` `[]`). This is the production pin's staging acceptance; production's pre-state is read by the
production inspect.

**Production inspect (2026-12-14).** Read-only `--inspect`
(`node scripts/deployment-guard/sql192-external-disbursement-past-check-amount-production-apply.mjs --inspect`) through SSM
`57972fbd-0c01-487e-b2cf-2494c7cba674` (AWS-RunShellScript, 14:30:57Z-14:31:03Z) on `i-0c35557c4e5385406` (under the
owner's "Then start the production inspect for SQL 192"; the runner was started from stopped for it, launched 14:30:24Z,
and read as stopped again at 14:31:52Z), main `ee0cab44` (tarball sha256
`06612d84d669291e0f1589fc9101920c8e5df909540b8ed8bafc86591f763f3c`, checked by `sha256sum -c` on the runner, `SOURCE_COMMIT` matched, staged by transfer run 49309330899): `ok` true,
`read_only` true, `source_ok` true, `pin_execute` false, connected as `checksops_admin`, `already_applied` false,
`missing_dependencies` `[]`, `prerequisites_missing` `[]`, predecessors `{ sql150: true }`, `precondition_failures` `[]`;
the function as SQL 150 left it (EXECUTE `checksops` and the owner), the six definer relations reachable. Live
`f0bb6cef232bc6ef87999950b58e2533ec78b42079200ef5b118f7d49a4aac33`, the derived pre-state and staging's pre-state.
Recorded in the production pin (`production_inspect`, `expected_live_definition_sha256`, `staging_acceptance`,
owner-approved `authorization`, `execute: true`) in the reviewed change the owner asked for with "Then open the SQL 192
production pin PR" and "Then merge the production pin PR when green". The apply is a separate run after that change is
merged, with the owner's words for that run (authorization phrase `APPLY_EXTERNAL_DISBURSEMENT_PAST_CHECK_AMOUNT`).

**Production apply (2026-12-14).** After the pin change (#2381, merged to main as `c83a124a` on the owner's "Then merge the
production pin PR when green"), transfer run 49313420888 (`sql53-temporary-transfer.yml`) staged main `c83a124a` (tarball
sha256 `78c54d28ffd380758b6b259e0826433af08a58ba8787ac346040e605477c083a`, checked by `sha256sum -c` on the runner before
each command; `SOURCE_COMMIT` matched). The owner's words for the run: "Yes", the reply to "Do you want me to run the SQL
192 production apply?" (passed verbatim as the approval statement, `--approval-scope sql192`, workstream
`prod-sql192-external-disbursement-past-check-amount-20261214`). Runner: stopped since 14:31:52Z, started for the run (launched
14:49:54Z), stopped afterwards (stop initiated 14:51:55Z, read as stopped at 14:52:14Z).

One-shot `--phase inspect` (SSM `f2b6e664-64b9-4793-8f9d-e1e6a87d1ab6`, Success, 14:50:16Z to 14:50:42Z, run
`dfa49f85-2047-4ad8-b0d2-abfbc97e1698`): steps pin, source, inspect and contracts ok, live `f0bb6cef…`
(`live_matches_expected` true, `already_applied` false, `apply_preconditions_met` true, `precondition_failures` `[]`);
nothing written. One-shot `--phase apply` (SSM `69b1b7cb-c24a-45bf-8069-8ca8b93faeb2`, AWS-RunShellScript, 2026-12-14T14:51:20Z to
14:51:33Z, Success, run `74ada83f-5433-4fb4-b4a1-bcbded5600bf`, one_use_id `sql192-prod-8009622e-1f27-47ec-b560-c48e12c2a384`): all 11 steps ok; its inspect step read
live `f0bb6cef…`; contracts claim-ledger (4/4), tenant-isolation (6/6) and financial-write-protections (43/43) ok; receipt
`f0bb6cef…` → `ecf280c33748e2e3fa14fd4b8fb1839c525749616aa5d33a7c2801d0e4fb672d` (intended), result `applied`; post-apply
inspect `already_applied` true, `precondition_failures` `[]`, `aws_record_external_disbursement(uuid, uuid, jsonb, text)`
intended (EXECUTE `checksops` and the owner). No separate read-only `--inspect` was run afterwards.

SSM returned the apply command's whole output (22943 characters, under the 24000-character limit; sha256
`ba51f9982f3acefaa50d26c76e85afc906798139c8428b7ed525eaa353faece1`). The pin's `applied` is `details.applied`
unchanged, with `source_staged_by`, the two SSM command ids, `steps`, `manifest_sha256`, `migration_source_sha256` and
an `operator_note` added. `execute` is false again. Not verified: no outside payment was recorded in production after
the apply; the owner had not reported a production acceptance when this was recorded.

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql192` in
`release-sql-specs.mjs`). Intended `ecf280c33748e2e3fa14fd4b8fb1839c525749616aa5d33a7c2801d0e4fb672d`:

```
release sql192 v1
function public.aws_record_external_disbursement(uuid, uuid, jsonb, text): lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=search_path=public, pg_temp prosrc=8d073c138c4f1ab13f2e3d9714adf59415ce06d589a80e247bba16a3a9c109b7 acl=checksops EXECUTE;owner EXECUTE
```

**Expected pre-state (both environments).** `aws_record_external_disbursement(uuid, uuid, jsonb, text)` as SQL 150 left
it (SQL 150 applied):

```
release sql192 v1
function public.aws_record_external_disbursement(uuid, uuid, jsonb, text): lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=search_path=public, pg_temp prosrc=80b78a71d72562ea1de44c1dd536f9ef35e2bdf611c2ce168bb530bb597cb8cd acl=checksops EXECUTE;owner EXECUTE
```

That is `f0bb6cef232bc6ef87999950b58e2533ec78b42079200ef5b118f7d49a4aac33` (`releaseStateHash('sql192', { functions: SQL 150's function })`, derived
from SQL 150's bytes), read back on PostgreSQL 16 by `aws/tests/release-sql192-executor.test.mjs`. The same derivation
from SQL 147's bytes gives SQL 150's recorded pre-state (`650ad0d486b5eebdf647e4c25a56c8776ed7a412d8735cfc83aad1d449b959fa`). Each pin records its own environment's read;
neither value is written into a pin before a run reads it. A pre-state other than this one is a stop.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present`; `predecessors_applied` (SQL 150); `functions_owned_by_login`, `function_results_match` and
`function_acl_replaceable` (the function); `definer_can_write_relations` on `disbursement_batches`,
`disbursement_splits`, `check_intake_items`, `payment_transfers`, `stakeholder_accounts` and `check_stakeholders`.

Post-conditions: the intended fingerprint; everything else in schema `public` unchanged. The tools roll back
otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: the staging executor must carry SQL 192 (executor package refresh through the guarded staging executor
   `deploy` mode, its own reviewed run; the package carries the file and the spec). Then `read-live` for
   `sql192-external-disbursement-past-check-amount`. Expected `already_applied` false, `precondition_failures` `[]`,
   `prerequisites_missing` `[]`, `predecessors` `{ sql150: true }`, live `f0bb6cef…`. Otherwise stop.
   Record `LIVE_DEFINITION_SHA256` in the staging pin (`expected_live_definition_sha256`, owner-approved
   `authorization`, `execute: true`) in a reviewed change, `apply`, then `read-live` again.
2. Production: with the owner's OK for that read, the read-only inspect on the runner
   (`node scripts/deployment-guard/production-sql-one-shot.mjs --migration sql192 … --phase inspect`). Expected
   `precondition_failures` `[]`, live `f0bb6cef…`; otherwise stop. Record `production_inspect`, copy
   `live_definition_sha256` into `expected_live_definition_sha256`, record the staging runs in
   `staging_acceptance`, set an owner-approved `authorization` and `execute: true`, in one reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql192
   --approval-scope sql192 … --phase apply` with the owner's words (authorization phrase
   `APPLY_EXTERNAL_DISBURSEMENT_PAST_CHECK_AMOUNT`).
4. Record the apply and retire the pin (`execute: false`).

Rollback (not part of this pin; a reviewed step of its own if ever needed): a new numbered migration that puts back SQL
150's `aws_record_external_disbursement` body.
