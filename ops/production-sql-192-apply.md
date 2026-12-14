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

**Status:** staging pin execute-authorized (wave 84); not applied anywhere. The production pin is pending.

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
