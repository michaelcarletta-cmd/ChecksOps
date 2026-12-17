# Production SQL 197 (automatic payout 4 business days after Check Alt accepts the deposit)

| key | file | what it does |
|---|---|---|
| `sql197` | `aws/workflows/sql/197_auto_payout_deposit_age_fallback.sql` (sha256 `90bf6a99ba3983615a59d6096a6fa9cd01e7e3278510c8a5000d491234735e45`) | Refuses without a table, column or function it reads (SQL 196's table, its shares function and the claim itself included) or role `checksops` (`55000 sql197_prerequisite_missing`), and unless the applying login reaches the six relations the claim reads past row security (`55000 sql197_definer_cannot_read`). Then replaces SQL 196's `aws_auto_payouts_claim(timestamptz, integer, uuid[])` in place. |

**Why.** SQL 196's automatic payout job pays an armed check only once a Check Alt deposit of the check's own company
reads `cleared`, and the API writes `cleared` only when Check Alt returns a `depositDate` with it
(`aws/functions/api/providers/amounts.mjs` `applyCheckAltSettlementInvariant`). When that never shows, an armed check
would wait for ever. Asked what the backup should be (2026-12-17), the owner chose "Automatic after X days", with X
"4 business days": if Check Alt accepted the deposit and it has not come back returned or rejected after 4 business days,
the job pays on its own even without `cleared`.

**What it changes.** `public.aws_auto_payouts_claim(timestamp with time zone, integer, uuid[])`: SQL 196's, replaced in
place (same signature, `RETURNS TABLE` result, attributes and grant: EXECUTE `checksops` and the owner). Two changes in
its body:
- The deposit condition of the rows it takes: SQL 196's cleared deposit (unchanged), **or** a `checkalt_deposits` row of
  the check's own company accepted by Check Alt at least 4 business days before the run, with no deposit row of the
  check (of any company) reading `returned` or `rejected`.
  - Accepted: `lower(status) = 'submitted'` with `checkalt_reference` and `submitted_at` set. `submitted` is what the
    submit path writes when Check Alt's process call answers OK and the item is neither rejected (120) nor waiting for
    approval (40) (`checkalt-submit.mjs`), what a confirmed auto-approval writes from `pending_approval`
    (`checkalt-idempotency.mjs` `persistAutoApproveOutcome`), what a confirmed manager approval writes
    (`checkalt-approve.mjs`), and what Check Alt's 127 / Approved maps to (`amounts.mjs`). `pending_approval`,
    `error`, `rejected`, `returned`, `duplicate`, `pending`, `queued` and `submitting` are not accepted.
  - Accepted at: `GREATEST(submitted_at, approved_at)` of the latest accepted row. A deposit approved by a manager or in
    Check Alt's own portal gets no `approved_at` today, so for it the count starts at `submitted_at` (when Check Alt
    received it), which can be earlier than the approval.
  - Business days: Monday to Friday on UTC calendar dates after the acceptance date, up to and including the run's date
    (`p_now`, else `now()`, in UTC). **No holiday calendar**: a bank holiday counts as a business day. Accepted on a
    Monday: paid from Friday (UTC). Accepted on a Friday, Saturday or Sunday: paid from the next Thursday (UTC).
- The `check_audit_log` row of a check claimed on the fallback says so: `Automatic payout started: 4 business days
  passed since Check Alt accepted the deposit`, `event_data.reason` `deposit_age_fallback` with `accepted_at` and
  `business_days`, `source` `sql197`. A check claimed because its deposit cleared writes SQL 196's row unchanged.

Every other rule of the claim is SQL 196's, unchanged: the Deposited stage and not `returned` (else stale
`check_not_payable`), no `payment_transfers` row of the check that is not failed or canceled (else stale
`prior_payout`), shares above the check `over_allocated`, shares changed since the turn-on stale, the rest claimed with a
`send_key` set once; a check is never returned twice.

**Risk.** A check paid on the fallback that the bank returns after day 4 has already been paid out to the stakeholders;
nothing here takes the money back.

Not changed: any table, column, constraint, policy, RLS setting, table grant or trigger; SQL 196's other four functions;
no row written by the apply. The job (`aws/functions/api/auto-payout.mjs`) calls the claim as before; no Lambda change is
part of this pin. The website's wording of when stakeholders are paid (`src/lib/checkAutoPayout.ts`) is an SPA deploy
step of its own, after this apply.

**Predecessor.** SQL 196 (applied in staging 2026-12-15 and production 2026-12-16); SQL 197 supersedes it. After SQL 197,
SQL 196 counts as applied only while its table, policy and other four functions still match (staging pin
`superseded_intended_sha256.sql196` `5c61ee6e1d54629d11fff8ed46a7115dec68a370b057a6ed8e05104ae306b419`).

**Status:** applied in staging (wave 89, 2026-12-17, apply run 50075611160); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `25c4bf44-13bb-469d-a0b6-1aa785986c19`, 2026-12-17) by the owner-approved pin change; applied to production (2026-12-17); the production pin is retired (`execute: false`).

**Staging read-live (2026-12-17).** Run 50065737773 (main `f1571e4f`, after executor inspect run 50064232149, which read
the live executor `NRWADmmGAclLNLu+95xyKFSum6ew+McnWHvgpsUZXj0=` without main's package (it adds only
`sql/197_auto_payout_deposit_age_fallback.sql` and supersedes the three release-engine modules, no collisions), and
executor deploy run 50064872613, which left it at `EUf31SYnFR5SPwTU5LrEHpqcq5HKQn/PaF8ouyPG4fs=`, under the owner's
"Merge both when green and deploy to staging"): `already_applied` false, `precondition_failures` `[]`,
`prerequisites_missing` `[]`, `predecessors` `{"sql196": true}`, SQL 196's `aws_auto_payouts_claim` in place (state
`different` from SQL 197's). Live `115dea5ad8d62aa21d55f6895049e50960eb7fba167fe6c1132119fabdc03dfa`, equal to the
derived pre-state (below); intended `03235521a18fa8820c929369d11c9a7747fe364ea38824b6350367fdf15a898b`. Recorded in the
staging pin (`expected_live_definition_sha256`, `execute: true`, wave 89) under the owner's "Merge both when green and
deploy to staging" (recorded with wave 89 in `aws/tests/helpers/staging-sql-wave1.mjs`). The staging apply is a separate
run after this pin is merged and the executor is redeployed carrying it. The production pin stays pending; production
has not been read for SQL 197.

**Staging apply (2026-12-17).** After the staging pin change (#2531, merged to main as `7134ece4`), executor inspect run
50073585900 read the live executor `EUf31SYnFR5SPwTU5LrEHpqcq5HKQn/PaF8ouyPG4fs=` without the new pin (it supersedes only
`lib/sql-executor-auth.mjs`, no collisions) and deploy run 50074438234 deployed main `7134ece4` (CodeSha256
`phwGwqKVpy8Ocyw5iYzl861M3doLhPv0sEZC93rPVo8=`). Apply run 50075611160 applied SQL 197 in staging (wave 89), under the
owner's "Merge both when green and deploy to staging": receipt result `applied`, before `115dea5a…`, after `03235521…`
(the pin's intended). Read-live run 50076509644 (main `7134ece4`) then read the intended `03235521…` (`already_applied`
true, `precondition_failures` `[]`, predecessors `{"sql196": true}`). This is the production pin's staging acceptance;
production's pre-state is read by the production inspect.

**Production inspect (2026-12-17).** Read-only `--inspect`
(`node scripts/deployment-guard/sql197-auto-payout-deposit-age-fallback-production-apply.mjs --inspect`) through SSM
`25c4bf44-13bb-469d-a0b6-1aa785986c19` (AWS-RunShellScript, 17:02:17Z-17:02:24Z) on `i-0c35557c4e5385406` (under the owner's
"Start the production steps"; the runner was started from stopped for it at about 17:01:10Z, stopped again at 17:02:32Z
and read as stopped at 17:02:54Z), main `5b368c4c` (tarball sha256
`e30e9aa127057fcbb477c6bfde4b81a87f0ba5d44d428671f298469e183cf889`, checked by `sha256sum -c` on the runner,
`SOURCE_COMMIT` matched, staged by transfer run 50107908599): `ok` true, `read_only` true, `source_ok` true, `pin_execute`
false, connected as `checksops_admin`, `already_applied` false, `missing_dependencies` `[]`, `prerequisites_missing` `[]`,
predecessors `{"sql196": true}`, `precondition_failures` `[]`; SQL 196's claim in place (state `different`, ACL
`checksops EXECUTE`, `owner EXECUTE`), the six definer relations writable. Live
`115dea5ad8d62aa21d55f6895049e50960eb7fba167fe6c1132119fabdc03dfa`, the derived pre-state and staging's pre-state. The
one-shot's `--phase inspect` reads only an execute-authorized pin, so the pre-pin read is the tool's own `--inspect` (step 2
below), as for SQL 194, SQL 195 and SQL 196. Recorded in the production pin (`production_inspect`,
`expected_live_definition_sha256`, `staging_acceptance`, `execute: true`) by the owner-approved pin change ("Start the
production steps").

**Production apply (2026-12-17).** After the pin change (#2539, merged to main as `b69e611a`), transfer run 50127587586
(`sql53-temporary-transfer.yml`) staged main `54d5b71d` (the merge of the SQL 198 pin change #2540, which contains #2539;
tarball sha256 `def961fcafd815f2a6e6a18878911fd17675a167520b3d82af07836c1cd70b89`, checked by `sha256sum -c` on the runner;
`SOURCE_COMMIT` matched). The owner's words for the run: "Apply SQL 197 and SQL 198 to production" (passed verbatim as the
approval statement, `--approval-scope sql197`, workstream `prod-sql197-auto-payout-fallback-20261217`). Runner: started
for the run (StartInstances 18:35:27Z, SSM Online 18:36:14Z) and stopped after the SQL 198 apply (StopInstances
18:53:13Z, read as stopped at 18:53:35Z).

One SSM command (`e5c9bb8e-56b3-408d-b607-a8d4835cf50f`, 2026-12-17T18:36:30Z to 18:37:02Z, `set -euo pipefail`) ran
SQL 197's `--phase inspect`, SQL 197's `--phase apply`, SQL 198's `--phase inspect` and SQL 198's `--phase apply`, in that
order. One-shot `--phase inspect` (run `43eadd90-f488-46a6-bdca-bde9814e17f6`, the same commit and tarball): live
`115dea5a…` matching the expected pre-state, `already_applied` false, `precondition_failures` `[]`, contracts 4/4, 6/6 and
45/45; nothing written. One-shot `--phase apply` (run `fe6bcc43-818d-4140-bfab-2d4456f2a3b0`, one_use_id
`sql197-prod-90469c9b-d231-43f5-940a-62adecbb4b70`, exit 0): all 11 steps ok; its inspect step read live `115dea5a…`
(`live_matches_expected` true, `precondition_failures` `[]`, predecessor `sql196` applied); contracts claim-ledger (4/4),
tenant-isolation (6/6) and financial-write-protections (45/45) ok; receipt `115dea5a…` →
`03235521a18fa8820c929369d11c9a7747fe364ea38824b6350367fdf15a898b` (intended), result `applied`; post-apply inspect
`already_applied` true, `precondition_failures` `[]`, `aws_auto_payouts_claim(timestamp with time zone, integer, uuid[])`
intended (EXECUTE `checksops` and the owner); unrelated catalog `f8e8c0f1…`; `manifest_sha256` `afb55aa6…`. The command's
overall status is Failed only because SQL 198's apply after it stopped at preflight with `LEASE_HELD` (SQL 197's own lease,
held until 18:51:48.755Z); that SQL 198 run wrote nothing. SQL 198 was applied afterwards by its own command (see
`ops/production-sql-198-apply.md`).

**Not captured.** The SSM output is cut at 24,000 characters, and the cut fell inside `details.applied.receipt` of the
apply's output. No read-back of the runner's own copy of the stdout was made. So the pin's `applied` holds `details.applied`
as captured (`date` to `one_shot_note`), with `receipt` and `post_apply_inspect` taken from `details.apply_result` and
`details.post_apply_inspect` of the same output (printed in full before `details.applied`; the captured part of
`details.applied.receipt` is a prefix of `details.apply_result`, and in SQL 198's whole output the two are equal); see
`applied.not_captured` and `applied.receipt_source_note`. Not recorded: `manifest_deleted`, the rest of `details.applied` as
printed, and a sha256 of the whole output or of `details.applied`. `source_staged_by`, `migration_source_sha256`, the SSM
command ids, `manifest_sha256`, `steps` and an `operator_note` are added. `execute` is false again. The apply replaced one
function and wrote no row. Not verified: the owner had not reported a production acceptance when this was recorded, and
this record does not check whether the automatic payout job runs in production. This record does not change the overlay
plan's `sql_prerequisites`.

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql197` in
`release-sql-specs.mjs`). Intended `03235521a18fa8820c929369d11c9a7747fe364ea38824b6350367fdf15a898b`:

```
release sql197 v1
function public.aws_auto_payouts_claim(timestamp with time zone, integer, uuid[]): lang=plpgsql vol=v parallel=u secdef=true result=TABLE(check_id uuid, tenant_id uuid, send_key uuid, snapshot jsonb, enabled_by uuid, stepup_log_id uuid, claimed_at timestamp with time zone) config=row_security=off;search_path=public prosrc=9d29a2f923f0ebdd1ff4cec505bc86bbbf0d9b70cc86192c26da42986e1ecc93 acl=checksops EXECUTE;owner EXECUTE
```

**Expected pre-state (both environments), to be confirmed by each environment's own read.** SQL 196's claim in place:

```
release sql197 v1
function public.aws_auto_payouts_claim(timestamp with time zone, integer, uuid[]): lang=plpgsql vol=v parallel=u secdef=true result=TABLE(check_id uuid, tenant_id uuid, send_key uuid, snapshot jsonb, enabled_by uuid, stepup_log_id uuid, claimed_at timestamp with time zone) config=row_security=off;search_path=public prosrc=6e933f021e7e78c057d64301b1aa8c8f90123be8f149a60d505e558ce0852cba acl=checksops EXECUTE;owner EXECUTE
```

That is `115dea5ad8d62aa21d55f6895049e50960eb7fba167fe6c1132119fabdc03dfa` (`releaseStateHash('sql197', { functions:
SQL 196's claim })`), read back on PostgreSQL 16 by `aws/tests/release-sql197-executor.test.mjs`. Each pin records its own
environment's read; neither value is written into a pin before a run reads it. A pre-state other than this one is a stop.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present` (the tables, columns, functions and role of the prerequisite list, SQL 196's claim included);
`predecessors_applied` (SQL 196); `functions_owned_by_login`, `function_results_match` and `function_acl_replaceable`;
`definer_can_write_relations` on `check_auto_payouts`, `check_intake_items`, `checkalt_deposits`,
`check_stakeholders`, `check_audit_log` and `payment_transfers`.

Post-conditions: the intended fingerprint; the claim owned by the login; everything else in schema `public` unchanged.
The tools roll back otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: the staging executor must carry SQL 197 (executor package refresh through the guarded staging executor
   `deploy` mode, its own reviewed run). Then `read-live` for `sql197-auto-payout-deposit-age-fallback`. Expected
   `already_applied` false, `precondition_failures` `[]`, `prerequisites_missing` `[]`, live `115dea5a…`. Otherwise
   stop. Record `LIVE_DEFINITION_SHA256` in the staging pin (`expected_live_definition_sha256`, owner-approved
   `authorization`, `execute: true`) in a reviewed change, `apply`, then `read-live` again.
2. Production: with the owner's OK for that read, the read-only inspect on the runner
   (`node scripts/deployment-guard/sql197-auto-payout-deposit-age-fallback-production-apply.mjs --inspect`). Expected
   `precondition_failures` `[]`, live `115dea5a…`; otherwise stop. Record `production_inspect`, copy
   `live_definition_sha256` into `expected_live_definition_sha256`, record the staging runs in `staging_acceptance`,
   set an owner-approved `authorization` and `execute: true`, in one reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql197
   --approval-scope sql197 … --phase apply` with the owner's words (authorization phrase
   `APPLY_AUTO_PAYOUT_DEPOSIT_AGE_FALLBACK`).
4. Record the apply and retire the pin (`execute: false`).
5. Then, its own step: deploy the SPA wording (`src/lib/checkAutoPayout.ts`) through the guarded SPA path.

Rollback (not part of this pin; a reviewed step of its own if ever needed): a new numbered migration that puts SQL 196's
claim back (cleared only).
