# Production SQL 201 (Check Alt: the one deposit attempt answered not-ok because the account was not registered goes back to queued)

| key | file | what it does |
|---|---|---|
| `sql201` | `aws/workflows/sql/201_checkalt_reset_error_attempt.sql` (sha256 `9cdeb2069d11443a406b43bffa349e1fff414234310f6fb2970ea66fb5aa48a1`, authored by `bea02400d`) | Refuses without its prerequisites (`55000 sql201_prerequisite_missing`) or unless the applying login can read and write `checkalt_deposits` and `check_intake_items` past row security (`55000 sql201_definer_cannot_read`); then creates the owner-only SECURITY DEFINER `aws_checkalt_reset_error_attempt` and calls it once for the minute 2026-12-18 14:25 UTC: exactly one error attempt goes back to `queued`, none is a no-op, more than one raises `55000 sql201_ambiguous_error_attempts` and nothing changes. |

**Why.** Owner 2026-12-18: "I spoke with Chec Alt and they advise that the account wasn't registered and asked that we
re-register it and try the deposit again", then "I re-registered it, start SQL 201". Property Pros Consulting pressed
Deposit at 2026-12-18 14:25 UTC. `checkalt-submit.mjs` claimed the attempt (`markHttpAttempted`) and sent
`POST /fincapture/deposit/process`; Check Alt answered not-ok, so the API answered 502 (API Gateway access log, 14:25:13
UTC) and `persistProviderOutcome` (`aws/functions/api/providers/production/checkalt-idempotency.mjs`) saved the row as
`status 'error'`, `failure_class 'provider_error'`, `last_error` set, `checkalt_reference` NULL,
`provider_http_attempted_at` set, payload phase `provider_outcome` with `provider_http_attempted` true.
`rowHasProviderHttpAttempt` is true for it and `shouldReconcileInsteadOfPost` answers true for an attempted `error` row,
so every later press answers `reconciliation_required` and the check cannot be deposited again.

The read-only inspect `checkalt-deposit-state-inspect` (SSM `35eceb33-74dd-4870-9226-93643b974172`, source commit
`385aaa03`, recorded in PR 2571) found exactly one such row of 135: created, attempted and updated in the minute
2026-12-18 14:25 UTC, `status` `error`, `failure_class` `provider_error`, `last_error` set, phase `provider_outcome`,
`checkalt_reference` NULL; its check not deposited (`approved_for_deposit`, `ready_for_deposit`) and with no other
`checkalt_deposits` row. The tenant accounts inspect (PR 2575) showed Property Pros registered at Check Alt on
2026-12-04 under Freedom Adjustment's FI key; Check Alt told the owner the account was not registered, and the owner
re-registered it. SQL 174's function does not match this row (it requires `status 'submitting'`, `failure_class` NULL,
`last_error` NULL, phase `submitting`).

**What it does.**
- A new function `public.aws_checkalt_reset_error_attempt(p_window_start timestamptz, p_window_end timestamptz)`
  returns integer (plpgsql, VOLATILE, SECURITY DEFINER, `search_path = public, pg_temp`, `row_security = off`, owned by
  the applying login; EXECUTE revoked from PUBLIC, `anon`, `authenticated`, `service_role` and `checksops`: only the
  owner, the guarded admin path, can run it). It names no deposit, check, tenant, user or amount. In a window of at most
  one hour (else `22023 sql201_invalid_window`) it locks and counts the rows with ALL of: `checkalt_reference` NULL;
  `status = 'error'`; `failure_class = 'provider_error'`; `last_error` NOT NULL; `last_status_payload->>'phase' =
  'provider_outcome'`; `provider_http_attempted_at` and `created_at` in `[start, end)`; the check
  (`check_intake_items`) with `deposited_at` NULL; no other `checkalt_deposits` row for that check.
  - more than one: `55000 sql201_ambiguous_error_attempts`, the transaction rolls back, nothing changes;
  - none: returns 0, nothing changes (NOTICE `sql201_already_reset` when a row of the window is already reset by SQL
    201, else `sql201_no_error_attempt`);
  - exactly one: the row goes back to the state `insertQueuedDeposit` leaves: `status 'queued'`,
    `provider_http_attempted_at` NULL, `failure_class` NULL, `last_error` NULL, `last_status_payload` merged with
    `{"phase": "queued_before_http", "provider_http_attempted": false, "stranded_reset": {"reason":
    "provider_not_registered", "migration": "201", "at": now(), "previous_status": "error", "previous_failure_class":
    "provider_error"}}` (the other payload keys kept, the earlier outcome's `failure_class`, `response_keys` and
    `status_code` among them, as history the next outcome overwrites), `updated_at` now(); returns 1.
    `checkalt_reference` stays NULL; `amount`, `amount_cents`, `idempotency_key`, `tenant_id`, `check_intake_item_id`,
    `submitted_by` and every other column are untouched. The UPDATE re-checks the whole rule; anything but one row
    raises `sql201_ambiguous_error_attempts`.
- `failure_class` and `last_error` are cleared: `persistProviderOutcome` sets `failure_class = COALESCE($4,
  failure_class)` and `last_error = COALESCE($5, last_error)` and a successful outcome passes NULL for both, so values
  left on the row would survive the retry (a submitted deposit still reading `provider_error` and the 14:25 error text).
  `markHttpAttempted` does not read either column. The previous status and failure class are kept in
  `stranded_reset`; the `last_error` text is not copied anywhere.
- The file calls it once for `[2026-12-18 14:25:00+00, 2026-12-18 14:26:00+00)`.
- After the reset the API sees the row as a fresh attempt: `rowHasProviderHttpAttempt`, `shouldReconcileInsteadOfPost`
  and `shouldBlockNewProcessPost` are false, `pickBlockingDeposit` returns nothing, and `markHttpAttempted`'s WHERE
  (`provider_http_attempted_at IS NULL`, `checkalt_reference IS NULL`, status `queued`) claims it on the next Deposit
  press. The press must carry the same amount (the idempotency key includes `amount_cents`); a different amount inserts
  a new row and leaves this one queued. `aws/tests/release-sql201-executor.test.mjs` and
  `aws/tests/sql201-checkalt-reset-error-attempt-pg.test.mjs` check this against the API's own functions.
- Triggers: the four AFTER INSERT OR UPDATE OF status triggers on `checkalt_deposits` (SQL 120's billing event, SQL
  121's cash-job payment, SQL 123's check status, SQL 152's failed-deposit fee) act only when a deposit becomes
  `submitted` / `cleared` or `rejected` / `error` / `duplicate` / `returned`; for `error` -> `queued` each returns
  without a write (proven with the real files on PostgreSQL 16).
- Idempotent: `CREATE OR REPLACE FUNCTION`, the REVOKEs; a second call finds no error attempt and returns 0. The tools
  refuse a second apply anyway (the function is in place: `already_applied`).

**Not changed:** no table, column, constraint, index, trigger, policy or grant; `check_intake_items` is only read; no
other `checkalt_deposits` row; no `check_billing_events` row (a `failed_deposit` fee SQL 152 recorded for the 14:25
error, if any, stays; SQL 152 records at most one per deposit row, so another error on the retry adds none). No API,
Lambda or SPA change.

**Status:** applied in staging (wave 93, 2026-12-18, apply run 50369228292; the zero-row path, staging held no error attempt); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `f509c3d8-39f5-4e05-9cd7-7b112c0a1ea0`, 2026-12-18; `checkalt_error_attempts_in_window` 1) by the owner-approved pin change; applied to production (2026-12-18); the production pin is retired (`execute: false`).

**Staging read-live (2026-12-18).** Run 50361807566 (main `6be82dfd`, after executor inspect run 50359894910, which read
the live executor `IKRU7rKRI83n3NesXFk7IOTU/4tKka5V9R6EFUA2E2s=` without main's package (it adds only
`sql/201_checkalt_reset_error_attempt.sql` and supersedes the three release-engine modules, no collisions), and executor
deploy run 50360911034, which left it at `i1Bn0eEYlKCff5EJE4rmH8YkKV9cEZy0LuunODHbEH8=`, under the owner's "I re-registered
it, start SQL 201", "Yes" to merging PR 2582 and "yes, run the staging deploy then the read-live"): `already_applied` false,
`precondition_failures` `[]`, `prerequisites_missing` `[]`, `predecessors` `{}`, `checkalt_error_attempts_in_window` 0.
Live `4ca28f9f7efb87a8f501907fa3dee9f58a07446efd25b745e0ef79fbd0b1018f`, equal to the derived absent pre-state (below); intended
`3cab858b27c5098d3990cde3799062819acada543d16427f027cc59059ef3aa9`. Recorded in the staging pin
(`expected_live_definition_sha256`, `execute: true`, wave 93) on the owner's approval of this pin PR ("yes, open the
staging pin PR"; recorded with wave 93 in `aws/tests/helpers/staging-sql-wave1.mjs`). The staging apply is a separate run
after this pin is merged and the executor is redeployed carrying it. The production pin stays pending; production has
not been read for SQL 201.

**Staging apply (2026-12-18).** Under the owner's "merge 2586 when green, then run the staging deploy and apply", after the
staging pin change (#2586, merged to main as `04e67758`), executor inspect run 50367394045 (main `04e67758`) read the live
executor `i1Bn0eEYlKCff5EJE4rmH8YkKV9cEZy0LuunODHbEH8=` without the new pin (it supersedes only `lib/sql-executor-auth.mjs`,
no collisions) and deploy run 50367968427 deployed it (CodeSha256 `UP24bt8Rnabpc1qkVoFhtXbDrU3eEvLCsk2dsm8KZis=`).
Read-live run 50368586310 read `4ca28f9f…` again (`pin_executable` true, `apply_preconditions_met` true,
`precondition_failures` `[]`, `checkalt_error_attempts_in_window` 0). Apply run 50369228292 applied SQL 201 in staging
(wave 93, pin commit `c0f4f44f`): result `applied`, `ok` true, live after `3cab858b…` (the pin's intended). Read-live run
50369852464 then read the intended `3cab858b…` (`already_applied` true, `checkalt_error_attempts_in_window` 0,
`checkalt_error_reset_attempts_in_window` 0: staging held no error attempt, so the apply took the zero-row path and reset
nothing). This is the production pin's staging acceptance; production's pre-state is read by the production inspect.

**Production inspect (2026-12-18).** Read-only `--inspect`
(`node scripts/deployment-guard/sql201-checkalt-reset-error-attempt-production-apply.mjs --inspect`) through SSM
`f509c3d8-39f5-4e05-9cd7-7b112c0a1ea0` (AWS-RunShellScript, 19:24:33Z-19:24:37Z, Success) on `i-0c35557c4e5385406`
(under the owner's "yes, open the record PR then run the production check"; no separate staging record PR, the staging
apply is recorded in this pin change; the runner was started from stopped for it, SSM Online by about 19:24:21Z, and
read as stopped again at 19:25:08Z), main `04e67758` (tarball sha256
`b0a6eea4a1da2828dd85450ca08346217e777f8be6696dfbc133552b8f96802a`, checked by `sha256sum -c` on the runner,
`SOURCE_COMMIT` matched, staged by transfer run 50370584788): exit 0, `ok` true, `read_only` true, `source_ok` true,
`pin_execute` false, connected as `checksops_admin`, `already_applied` false, `missing_dependencies` `[]`,
`prerequisites_missing` `[]`, `predecessors` `{}`, `precondition_failures` `[]`; the function absent (`acl` `[]`),
`checkalt_deposits` and `check_intake_items` writable by the definer; counts `checkalt_error_attempts_in_window` **1**
and `checkalt_error_reset_attempts_in_window` 0. Live `4ca28f9f7efb87a8f501907fa3dee9f58a07446efd25b745e0ef79fbd0b1018f`,
the derived absent pre-state and staging's pre-state. The one-shot's `--phase inspect` reads only an execute-authorized
pin, so the pre-pin read is the tool's own `--inspect` (step 2 below), as for SQL 193 to SQL 200. Recorded in the
production pin (`production_inspect`, `expected_live_definition_sha256`, `staging_acceptance`, `execute: true`) by the
owner-approved pin change.

**Production apply (2026-12-18).** After the pin change (#2588, merged to main as `d039d603`), transfer run 50374363386
staged main `d039d603` (tarball sha256 `7f3a04fb7250e5fefcffb9253601029f20230b2b7055f39bbbca38498491d2a4`,
checked by `sha256sum -c` on the runner; `SOURCE_COMMIT` matched). The approval statement for the run:
"yes, start the runner and run the production apply" (as the run received it, `--approval-scope sql201`).
Runner `i-0c35557c4e5385406`: started (19:46:25Z) for the two commands and stop requested after them (19:47:54Z), both from
CloudTrail.

One-shot `--phase inspect` (SSM `51e82c7b-b692-40fa-a61f-6853c32b44d1`, 19:47:02Z to 19:47:16Z, read-only, EXIT=0,
run `df17f837-b9f6-4c7f-88ce-e55df8c68683`): live `4ca28f9f…` (`live_matches_expected` true, `already_applied` false,
`apply_preconditions_met` true, `precondition_failures` `[]`), counts 1 and 0.

One-shot `--phase apply` (SSM `cb9bd66f-fb6e-4d98-a5c4-0ca3911c510a`, 19:47:37Z to 19:47:50Z, Success, EXIT=0,
run `6c9efc95-ca22-4614-ac5a-ee00659d8c2d`, one_use_id `sql201-prod-d9702f42-f0ab-4e91-8d7e-ca8e30a458c2`): all 11 steps ok;
contracts claim-ledger (4/4), tenant-isolation (6/6) and financial-write-protections (45/45) ok; receipt `4ca28f9f…` →
`3cab858b…` (intended), result `applied`; post-apply inspect `already_applied` true, the function `intended` with
EXECUTE for the owner only, counts `checkalt_error_attempts_in_window` 0 and
`checkalt_error_reset_attempts_in_window` 1 (the one error attempt put back to `queued`). Its `precondition_failures`
`["checkalt_error_attempt_in_window"]` is the expected consequence of the reset, not a failure: the precondition
requires exactly one error attempt before the apply, and after it there is none.

Recorded on 2026-12-30 from the output SSM still held; `execute` is false again. After the apply the API Gateway access
log showed the next `checkalt-submit-deposit` request at 21:05:44Z, answered 200; the log names no company or check. Not
verified by this record: whose request that was, the `checkalt_deposits` row after the reset, the provider's answer, and
that exactly one deposit arrived in the Check Alt portal.

## Order

No predecessor in the release engine. The file reads the columns of `checkalt_deposits` that financial SQL 65 added
(`provider_http_attempted_at`, `failure_class`, `last_error`) and refuses with `sql201_prerequisite_missing` without
them. SQL 174 (applied 2026-11-24) is independent: its function matches only `submitting` rows.

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql201` in
`release-sql-specs.mjs`). The fingerprint is the function's; the row the file resets is data. Intended
`3cab858b27c5098d3990cde3799062819acada543d16427f027cc59059ef3aa9`:

```
release sql201 v1
function public.aws_checkalt_reset_error_attempt(timestamp with time zone, timestamp with time zone): lang=plpgsql vol=v parallel=u secdef=true result=integer config=row_security=off;search_path=public, pg_temp prosrc=10808865831f47742b779efd89b8fe253303c348face173cffc754e451b941c7 acl=owner EXECUTE
```

**Expected pre-state (both environments).** The function absent:

```
release sql201 v1
function public.aws_checkalt_reset_error_attempt(timestamp with time zone, timestamp with time zone): absent
```

That is `4ca28f9f7efb87a8f501907fa3dee9f58a07446efd25b745e0ef79fbd0b1018f` (`releaseStateHash('sql201', {})`). Each pin
records its own environment's read; neither value is written into a pin before a run reads it. A pre-state other than
this one is a stop.

## The data rule (differs by environment)

The inspect reports two declared aggregate counts (never ids, amounts, names or error text), with the function's own
rule for the minute 2026-12-18 14:25 UTC:

- `checkalt_error_attempts_in_window`: the attempts the function would reset;
- `checkalt_error_reset_attempts_in_window`: rows of that minute already reset by SQL 201 (`queued`, not attempted,
  `stranded_reset.migration` `201` in the payload), informational.

The precondition `checkalt_error_attempt_in_window` (release engine, as SQL 174's) requires
`checkalt_error_attempts_in_window` **exactly 1 on production** and **0 on staging**; any other value, or an unreadable
count, refuses before the file runs.

- **Staging**: the row exists only in production, so staging holds none; the staging apply proves the file's
  prerequisites, the owner-only function (body, ACL, fingerprint), a run as the executor login, the zero-row path
  (returns 0, nothing written) and that nothing else in the catalog changed. The one-row reset, every near miss, the
  abort on two matches, the re-run and the triggers are proven on PostgreSQL 16
  (`aws/tests/sql201-checkalt-reset-error-attempt-pg.test.mjs`).
- **Production**: the inspect must report `checkalt_error_attempts_in_window` 1 and
  `checkalt_error_reset_attempts_in_window` 0. After the apply: 0 and 1.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present` (`checkalt_deposits`, `check_intake_items` and the columns the function reads and writes);
`definer_can_write_relations` on `checkalt_deposits` and `check_intake_items` (the function updates and reads them past
row security); `checkalt_error_attempt_in_window` (above); `functions_owned_by_login`, `function_results_match` and
`function_acl_replaceable` (the function absent, or owned by the login with the same result type and only the ACL
entries the file sets).

Post-conditions: the intended fingerprint; the function owned by the login; everything else in schema `public`
unchanged. The tools roll back otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: the staging executor must carry SQL 201 first (executor package refresh through the guarded staging executor
   `deploy` mode, its own reviewed run; the package carries the file, the spec and the engine's new precondition). Then
   `read-live` for `sql201-checkalt-reset-error-attempt`. Expected `already_applied` false, `precondition_failures`
   `[]`, `prerequisites_missing` `[]`, `predecessors` `{}`, counts `checkalt_error_attempts_in_window` 0, live
   `4ca28f9f…`. Otherwise stop. Record `LIVE_DEFINITION_SHA256` in the staging pin (`expected_live_definition_sha256`,
   owner-approved `authorization`, `execute: true`) in a reviewed change, `apply`, then `read-live` again.
2. Production: with the owner's OK for that read, the tool's own read-only inspect on the runner
   (`node scripts/deployment-guard/sql201-checkalt-reset-error-attempt-production-apply.mjs --inspect`; the one-shot's
   `--phase inspect` refuses at its pin step while the pin is `execute: false`). Expected counts
   `checkalt_error_attempts_in_window` 1, `checkalt_error_reset_attempts_in_window` 0, `precondition_failures` `[]`, live
   `4ca28f9f…`; otherwise stop. Record `production_inspect`, copy `live_definition_sha256` into
   `expected_live_definition_sha256`, record the staging runs in `staging_acceptance`, set an owner-approved
   `authorization` and `execute: true`, in one reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql201
   --approval-scope sql201 … --phase apply` with the owner's words (authorization phrase
   `RESET_CHECKALT_ERROR_ATTEMPT`). The post-apply inspect must report counts 0 and 1.
4. Record the apply and retire the pin (`execute: false`).
5. Property Pros presses Deposit once for that check (same amount); the owner confirms in the Check Alt portal that
   exactly one deposit arrived. If Check Alt answers not-ok again, the row is `error` again and blocks again: stop and
   find out why with Check Alt before any further reset (a new reviewed change).

Rollback (not part of this pin; a reviewed step of its own if ever needed): drop the function. The reset row is not put
back to `error` (that state only blocks the check); a deposit sent since is the provider's record.
