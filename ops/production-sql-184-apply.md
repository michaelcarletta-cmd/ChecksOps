# Production SQL 184 (delete any cash job)

| key | file | what it does |
|---|---|---|
| `sql184` | `aws/workflows/sql/184_cash_job_delete.sql` (sha256 `aa2b282a367817e1921c24965194a0027cc9c3bc65c382d90393a6f81a8e4645`) | Refuses (`55000`) without the relations, columns, functions and roles it uses (`sql184_prerequisite_missing`), when the applying login does not reach the tables the function writes past RLS (`sql184_definer_cannot_reach`), and when a foreign key into the job's tables is one it does not handle (`sql184_unexpected_reference`). Then creates `public.aws_delete_cash_job(uuid)`. |

**Why.** Owner 2026-12-06: "Users should be able to delete any cash jobs." and "new database change (SQL 184), plus
the server change and a Delete button with a confirm step". Today's only delete (`/data/write`'s bare
`DELETE FROM public.cash_jobs`) fails for any job with a payment, a line item, an attachment or a linked check: those
reference the job with NO ACTION, and `checksops` holds no DELETE on `cash_job_payments`. The file was reviewed and
merged in #2228 (`55af5a59`).

**Order.** No predecessor. SQL 90's `aws_is_tenant_member(uuid)` is a prerequisite (applied in each environment); no
earlier release file is replaced, so SQL 184 supersedes and refuses after nothing. `public.job_expenses` (SQL 173) is
optional: production has none until SQL 173 is applied, and the function then reports 0 expenses. It can be applied at
any time.

**What it changes.**
- `public.aws_delete_cash_job(_cash_job_id uuid) RETURNS jsonb` (plpgsql, VOLATILE, SECURITY DEFINER,
  `search_path = public, pg_temp`). The caller (`auth.uid()`) must be a member of the job's tenant; any member may
  delete any of the tenant's cash jobs. In one transaction it:
  - unlinks the job's checks (`check_intake_items.cash_job_id` NULL; the check, its images, deposit and history stay),
    one `check_audit_log` row `cash_job_unlinked` each;
  - deletes the job's `cash_job_payments`, `cash_job_line_items` and `cash_job_attachments` rows;
    `job_expenses` rows (when that table exists) go with the job by their `ON DELETE CASCADE`;
  - writes one `audit_logs` row `cash_job_deleted` keeping the job row and every payment (amount, date, method,
    reference, payee, stakeholder account);
  - deletes the job and returns the counts and the attachments' and receipts' S3 keys for the API to remove.

  Refusals: `not_authorized` (42501, no caller) and `cash_job_not_found` (P0002: no such job, or another tenant's, so
  the answer never tells a non-member the job exists). Deleted payments leave the Tax & 1099 tab and the job totals.
  `EXECUTE` for `checksops` and the owner; `PUBLIC`, `anon`, `authenticated` and `service_role` revoked.

Not changed: no table, column, constraint, index, trigger, policy, RLS setting, grant or other function; no row written
by the apply. `/data/write`'s bare delete, the API route that calls the function, the S3 clean-up and the website's
Delete button with its confirm step are a later change; no API, Lambda or SPA change is part of this pin.

**Status:** applied in staging (wave 77, 2026-12-07, apply run 47835261974); staging acceptance: the staging apply under the owner's run approval ("Proceed with SQL 184 staging steps"); production pin execute-authorized on production's own pre-state (read-only inspect SSM `417867fa-6798-4afc-9042-c29dbe93a249`, 2026-12-07) by the owner-reviewed pin change; applied to production (2026-12-07); the production pin is retired (`execute: false`).

**Staging read-live (2026-12-07).** Run 47830492389 (main `328e3d77`, after executor inspect run 47829074332; executor deploy
run 47829654891 refused with `STALE_PACKAGE` because the live executor already carried main's package and runtime, so
nothing was deployed), under the owner's words "Proceed with SQL 184 staging steps": `already_applied` false,
`precondition_failures` `[]`, `prerequisites_missing` `[]`, predecessors `{}`, the function absent, every
`definer_writes` relation ok, `cash_jobs_unexpected_references` 0. Live `5703a0dee355f94224dbc1bac777124f0094466abda02940128da5026023a5bc`, equal to the derived pre-state; intended `df0c41cc…`.
Recorded in the staging pin (`expected_live_definition_sha256`, `execute: true`, wave 77) under the same words (recorded
with wave 77 in `aws/tests/helpers/staging-sql-wave1.mjs`). The staging apply is a separate run after this pin is merged
and the executor is redeployed carrying it. The production pin stays pending. The staging pin's `commit` and the
production pin's `staging_pin_commit` name the commit that added the file (`55af5a59`).

**Staging apply (2026-12-07).** After the staging pin change (#2241, merged to main as `0585f69b` on the owner's "Merge
2241") and an executor refresh carrying it (inspect run 47834037761; deploy run 47834618593, executor CodeSha256
`qK5WLl7A…` -> `SNGPgQ0e…`, RevisionId `a9cd48e2…`), apply run 47835261974 applied SQL 184 in staging (wave 77): receipt
before `5703a0de…`, after `df0c41cc…` (the pin's intended). Read-live run 47835956261 then read the intended `df0c41cc…`
(`already_applied` true, `precondition_failures` `[]`, the function `intended`). This is the production pin's staging
acceptance; production's pre-state is read by the production inspect.

**Production inspect (2026-12-07).** Read-only `--inspect`
(`node scripts/deployment-guard/sql184-cash-job-delete-production-apply.mjs --inspect`) through SSM
`417867fa-6798-4afc-9042-c29dbe93a249` (AWS-RunShellScript, 16:23:24Z-16:23:28Z) on `i-0c35557c4e5385406` (under the owner's
words "Proceed with the SQL 184 record PR and production inspect" and "Wait for the timeout"; the runner was started from
stopped at 16:22Z once the AWS-managed commands queued at its previous start had timed out, and stopped again at about
16:23:55Z), main `a0ce6be5` (tarball sha256 `8d620a9bb64900158bf93fd63b0567a393dc9a5270c4774206ee8efd18ebcb28`, checked by
`sha256sum -c` on the runner, `SOURCE_COMMIT` matched, staged by `sql53-temporary-transfer.yml` run 47858958457): `ok` true,
`read_only` true, `source_ok` true, connected as `checksops_admin`: live
`5703a0dee355f94224dbc1bac777124f0094466abda02940128da5026023a5bc` (the function absent, `function_acl` `[]`: the derived
pre-state, the same one staging read before its apply), predecessors `{}`, `definer_writes` ok for all 7,
`cash_jobs_unexpected_references` 0, `prerequisites_missing` `[]`, `already_applied` false, `precondition_failures` `[]`,
`apply_preconditions_met` false (no pre-state recorded yet). Recorded in the production pin with the staging apply (run
47835261974) as its staging acceptance and `execute: true` by the owner-reviewed pin change (the owner's words are quoted in
the pin's `authorization`). The owner merges the pin change; the apply runs only after that merge is on main and staged,
under the owner's words for that run (phrase `ADD_CASH_JOB_DELETE`). Nothing has been written in production.

**Production apply (2026-12-07).** After the pin change (#2248, merged to main on 2026-12-07), transfer run 47946417798
(`sql53-temporary-transfer.yml`) staged main `c43bb0ab` (the merge of #2259; tarball sha256
`89190c2113ffef04da7d6a56f7a062ba92f86f9e6405b47dfe36813e320069db`, checked by `sha256sum -c` on the runner before each command; `SOURCE_COMMIT`
matched). The owner's words for the run: "ADD_CASH_JOB_DELETE" (passed verbatim as the approval statement, `--approval-scope sql184`,
workstream `prod-sql184-cash-job-delete-20261207`). Runner: found stopped, started for the two commands with no command in progress, then stopped.

One-shot `--phase inspect` (SSM `11fe430c-37ec-4280-aafc-e8842a8f5919`, Success, response code 0, 23:41:36Z to 23:41:53Z, run
`3dcdb8ab-c9da-478b-9b12-942776f50287`): steps pin, source, inspect and contracts ok, live `5703a0de…` (`live_matches_expected` true, `already_applied`
false, `apply_preconditions_met` true, `precondition_failures` `[]`, `cash_jobs_unexpected_references` 0); nothing written. One-shot `--phase apply`
(SSM `d65875a4-73e9-403c-9a96-f69035effa50`, AWS-RunShellScript, 2026-12-07T23:42:08Z to 23:42:21Z, Success, response code 0, run
`8a981aca-6a6e-40d1-9977-2309c1008a98`, one_use_id `sql184-prod-6fc086f3-dd20-4156-bb23-1ebca2648c3d`): all 11 steps ok; its inspect step read live
`5703a0de…`; contracts claim-ledger (4/4), tenant-isolation (6/6) and financial-write-protections (43/43) ok; receipt `5703a0de…` →
`df0c41ccd31503d8f8e120eb59b3ec9f08dcb4a10e91082ef1b9714f45b3ba6a` (intended), result `applied`; post-apply inspect `already_applied` true,
`precondition_failures` `[]`, the function intended (EXECUTE `checksops` and the owner); the unrelated catalog counts show 198 triggers, as before.

The one-shot's output came back whole from SSM. The pin's `applied` is `details.applied` unchanged, with `source_staged_by`, the two SSM command ids,
`steps`, `manifest_sha256` and `migration_source_sha256` added from the same output. `execute` is false again. Not verified: no cash job was
deleted after the apply, and nothing calls the function yet; the owner had not reported a production acceptance when this was recorded. Next: the
API route, the S3 clean-up and the website Delete button with its confirm step.

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql184` in
`release-sql-specs.mjs`). Intended `df0c41ccd31503d8f8e120eb59b3ec9f08dcb4a10e91082ef1b9714f45b3ba6a`
(`releaseIntendedHash('sql184', file bytes)`):

```
release sql184 v1
function public.aws_delete_cash_job(uuid): lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=search_path=public, pg_temp prosrc=15d3944a76678de24e8012b23d9dbc6fa3ee18877b886ae262ff5a2a0b1718f7 acl=checksops EXECUTE;owner EXECUTE
```

**Expected pre-state (both environments).** The function absent:

```
release sql184 v1
function public.aws_delete_cash_job(uuid): absent
```

That is `5703a0dee355f94224dbc1bac777124f0094466abda02940128da5026023a5bc` (`releaseStateHash('sql184', {})`), read back
on PostgreSQL 16 by `aws/tests/release-sql184-executor.test.mjs`. Each pin records its own environment's read; neither
value is written into a pin before a run reads it. Any other pre-state is a stop.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present`; `functions_owned_by_login` and `function_acl_replaceable` (the function absent, or owned by the
login with only the grants the file keeps or revokes); `definer_can_write_relations` (`audit_logs`,
`cash_job_attachments`, `cash_job_line_items`, `cash_job_payments`, `cash_jobs`, `check_audit_log`,
`check_intake_items`: the login is a superuser or BYPASSRLS, or owns them without FORCE ROW LEVEL SECURITY; the file
also checks `job_expenses` when it exists). The inspect's `counts.cash_jobs_unexpected_references` must be `0` (the
file refuses otherwise).

Post-conditions: the intended fingerprint; the function owned by the login; everything else in schema `public`
unchanged. The tools roll back otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: the staging executor must carry SQL 184 first (executor package refresh through the guarded staging
   executor `deploy` mode, its own reviewed run; the package carries the file and the spec). Then `read-live` for
   `sql184-cash-job-delete`. Expected `already_applied` false, `precondition_failures` `[]`,
   `prerequisites_missing` `[]`, `counts.cash_jobs_unexpected_references` `0`, live `5703a0de…`. Otherwise stop.
   Record `LIVE_DEFINITION_SHA256` in the staging pin (`expected_live_definition_sha256`, owner-approved
   `authorization`, `execute: true`, next free wave) in a reviewed change, `apply`, then `read-live` again.
2. Production: with the owner's OK for that read, the read-only inspect on the runner
   (`node scripts/deployment-guard/sql184-cash-job-delete-production-apply.mjs --inspect`; the one-shot's
   `--phase inspect` refuses at its pin step while the pin is `execute: false`). Expected `precondition_failures` `[]`,
   the count `0`, live `5703a0de…`; otherwise stop. Record `production_inspect`, copy `live_definition_sha256` into
   `expected_live_definition_sha256`, record the staging runs in `staging_acceptance`, set an owner-approved
   `authorization` and `execute: true`, in one reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql184
   --approval-scope sql184 … --phase apply` with the owner's words (authorization phrase `ADD_CASH_JOB_DELETE`).
4. Record the apply and retire the pin (`execute: false`). Then the API route, S3 clean-up and website Delete button
   with its confirm step.

Rollback (not part of this pin; a reviewed step of its own if ever needed): a new numbered migration that drops the
function (after the API stops calling it).
