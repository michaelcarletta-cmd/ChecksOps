# Production SQL 211 (Check Alt: the one deposit attempt answered not-ok on 2026-12-29 goes back to queued)

| key | file | what it does |
|---|---|---|
| `sql211` | `aws/workflows/sql/211_checkalt_reset_refused_attempt.sql` (sha256 `ca6f6ca3d0e468c50055f8ad4815cebdcc96a4d17d8a76cdd1df84bb9c060b97`, authored by `646e65ada`) | Refuses without its prerequisites (`55000 sql211_prerequisite_missing`) or unless the applying login can read and write `checkalt_deposits` and `check_intake_items` past row security (`55000 sql211_definer_cannot_read`); then creates the owner-only SECURITY DEFINER `aws_checkalt_reset_refused_attempt` and calls it once for the minute 2026-12-29 19:53 UTC: exactly one error attempt goes back to `queued`, none is a no-op, more than one raises `55000 sql211_ambiguous_refused_attempts` and nothing changes. |

**Why.** Owner 2026-12-29: "Condition one try to deposit a check, and it says resubmit deposit, and the bank did not
confirm this deposit", then "I just registered condition one", "The deposit still didn't go through", "There is nothing
in check alt portal" and "yes, write the unlock and open it for review". Deposit was pressed at 2026-12-29 19:53 UTC.
`checkalt-submit.mjs` claimed the attempt (`markHttpAttempted`) and sent `POST /fincapture/deposit/process`; Check Alt
answered not-ok, so the API answered 502 (API Gateway access log, 19:53:27 UTC) and `persistProviderOutcome`
(`aws/functions/api/providers/production/checkalt-idempotency.mjs`) saved the row as `status 'error'`, `failure_class
'provider_error'`, `last_error` set, `checkalt_reference` NULL, `provider_http_attempted_at` set, payload phase
`provider_outcome`. `shouldReconcileInsteadOfPost` answers true for an attempted `error` row, so every later press
answers `reconciliation_required` without asking Check Alt: the access log shows the presses at 19:54:48 and, after the
owner registered the account (19:59:59, 20:00:01), at 20:01:20 UTC answering 200 with the same 1146-byte body.

The read-only inspect `checkalt-deposit-state-inspect` (2026-12-29, SSM `0284694a-260f-452a-bdc7-c9e09f8df153`, main
`8ccac818`) found exactly one such row of 143: created, attempted and updated in the minute 2026-12-29 19:53 UTC; its
check not deposited (`approved_for_deposit`, `ready_for_deposit`) and with no other `checkalt_deposits` row.

**What is not known.**
- The inspect names no tenant. That the row is Condition One's rests on the time of the press.
- Check Alt's reason. The missing registration is the likely cause, not a confirmed one, so the reset records the
  neutral reason `provider_answered_not_ok`. The words are in the row's `last_error`, which no inspect prints and this
  file clears without a copy (the check screen reads `last_status_payload`). If they are wanted, read them in a reviewed
  read-only step before the production apply.

**Why not SQL 201's function.** It has the same rule, but its file is history and calls it only for 2026-12-18 14:25 UTC.
SQL 211 adds its own function, so SQL 201's fingerprint stays as it was applied.

**What it does.**
- A new function `public.aws_checkalt_reset_refused_attempt(p_window_start timestamptz, p_window_end timestamptz)`
  returns integer (plpgsql, VOLATILE, SECURITY DEFINER, `search_path = public, pg_temp`, `row_security = off`, owned by
  the applying login; EXECUTE revoked from PUBLIC, `anon`, `authenticated`, `service_role` and `checksops`: only the
  owner, the guarded admin path, can run it). It names no deposit, check, tenant, user or amount. In a window of at most
  one hour (else `22023 sql211_invalid_window`) it locks and counts the rows with ALL of: `checkalt_reference` NULL;
  `status = 'error'`; `failure_class = 'provider_error'`; `last_error` NOT NULL; `last_status_payload->>'phase' =
  'provider_outcome'`; `provider_http_attempted_at` and `created_at` in `[start, end)`; the check
  (`check_intake_items`) with `deposited_at` NULL; no other `checkalt_deposits` row for that check.
  - more than one: `55000 sql211_ambiguous_refused_attempts`, the transaction rolls back, nothing changes;
  - none: returns 0, nothing changes (NOTICE `sql211_already_reset` when a row of the window is already reset by SQL
    211, else `sql211_no_refused_attempt`);
  - exactly one: the row goes back to the state `insertQueuedDeposit` leaves: `status 'queued'`,
    `provider_http_attempted_at` NULL, `failure_class` NULL, `last_error` NULL, `last_status_payload` merged with
    `{"phase": "queued_before_http", "provider_http_attempted": false, "stranded_reset": {"reason":
    "provider_answered_not_ok", "migration": "211", "at": now(), "previous_status": "error", "previous_failure_class":
    "provider_error"}}` (the other payload keys kept, the earlier outcome's `failure_class`, `response_keys` and
    `status_code` among them, as history the next outcome overwrites), `updated_at` now(); returns 1.
    `checkalt_reference` stays NULL; `amount`, `amount_cents`, `idempotency_key`, `tenant_id`, `check_intake_item_id`,
    `submitted_by` and every other column are untouched. The UPDATE re-checks the whole rule; anything but one row
    raises `sql211_ambiguous_refused_attempts`.
- `failure_class` and `last_error` are cleared: `persistProviderOutcome` sets `failure_class = COALESCE($4,
  failure_class)` and `last_error = COALESCE($5, last_error)` and a successful outcome passes NULL for both, so values
  left on the row would survive the retry (a submitted deposit still reading `provider_error` and the 19:53 error text).
  `markHttpAttempted` does not read either column. The previous status and failure class are kept in
  `stranded_reset`; the `last_error` text is not copied anywhere.
- The file calls it once for `[2026-12-29 19:53:00+00, 2026-12-29 19:54:00+00)`.
- After the reset the API sees the row as a fresh attempt: `rowHasProviderHttpAttempt`, `shouldReconcileInsteadOfPost`
  and `shouldBlockNewProcessPost` are false, `pickBlockingDeposit` returns nothing, and `markHttpAttempted`'s WHERE
  (`provider_http_attempted_at IS NULL`, `checkalt_reference IS NULL`, status `queued`) claims it on the next Deposit
  press. The press must carry the same amount (the idempotency key includes `amount_cents`); a different amount inserts
  a new row and leaves this one queued. `aws/tests/release-sql211-executor.test.mjs` and
  `aws/tests/sql211-checkalt-reset-refused-attempt-pg.test.mjs` check this against the API's own functions.
- Triggers: the four AFTER INSERT OR UPDATE OF status triggers on `checkalt_deposits` (SQL 120's billing event, SQL
  121's cash-job payment, SQL 123's check status, SQL 152's failed-deposit fee) act only when a deposit becomes
  `submitted` / `cleared` or `rejected` / `error` / `duplicate` / `returned`; for `error` -> `queued` each returns
  without a write (proven with the real files on PostgreSQL 16).
- Idempotent: `CREATE OR REPLACE FUNCTION`, the REVOKEs; a second call finds no refused attempt and returns 0. The tools
  refuse a second apply anyway (the function is in place: `already_applied`).

**Not changed:** no table, column, constraint, index, trigger, policy or grant; `check_intake_items` is only read; no
other `checkalt_deposits` row; no `check_billing_events` row (a `failed_deposit` fee SQL 152 recorded for the 19:53
error, if any, stays; SQL 152 records at most one per deposit row, so another error on the retry adds none). No API,
Lambda or SPA change.

**Status:** applied in staging (wave 100, 2026-12-29, apply run 52634978920; the zero-row path, staging held no refused attempt); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `b37483b5-6f40-447e-8321-466baaa2286c`, 2026-12-29; `checkalt_refused_attempts_in_window` 1) by the owner-approved pin change; applied to production (2026-12-29); the production pin is retired (`execute: false`).

**Staging read-live (2026-12-29 22:26 UTC).** Run 52626573491, after executor inspect run 52624987534, which read the live
executor `ctPrKcd37VAWQuABiWQDJR6aa8H8hvcjv4DuUUWoVIw=` without main's package (it adds only
`sql/211_checkalt_reset_refused_attempt.sql` and supersedes the three release-engine modules), and executor deploy run
52625808129, which left it at `nkfeRpcU5fUKgnxzGd2kb7YYjzR9ngu7A3fBrRrYyeA=`; all three at main `97de947f`:
`already_applied` false, `precondition_failures` `[]`, `prerequisites_missing` `[]`, `predecessors` `{}`, the function
absent, the definer can reach both tables, and the counts `checkalt_refused_attempts_in_window` 0 and
`checkalt_refused_reset_attempts_in_window` 0. Live `2fca4730055b2bbc58e89fa072018ef43736e72c50eb7516dc2acabe07848c7b`, equal
to the derived absent pre-state (below). Recorded in the staging pin (`expected_live_definition_sha256`, `execute: true`,
wave 100, with the owner's words in `aws/tests/helpers/staging-sql-wave1.mjs`). Staging holds no such attempt, so the
staging apply proves the zero-row path only; the one-row reset is proven on PostgreSQL 16
(`aws/tests/sql211-checkalt-reset-refused-attempt-pg.test.mjs`). The staging apply is a separate run, after this pin is
merged and the executor is redeployed carrying it. The production pin stays pending; the release tool has not read
production for SQL 211.

**Staging apply (2026-12-29).** Under the owner's "yes, merge 2780 and run the unlock on practice", after the staging pin
change (#2780, merged to main as `0df97ab1`), executor deploy run 52633566609 (main `0df97ab1`) replaced the live
`nkfeRpcU5fUKgnxzGd2kb7YYjzR9ngu7A3fBrRrYyeA=` (superseding only `lib/sql-executor-auth.mjs`) with
`6WB2XGwa6QKa4EvVX1AXIZ2r+YFQbMoFklNBJv6HcR0=`. Read-live run 52634316320 read `2fca4730…` again (`pin_executable` true,
`apply_preconditions_met` true, `precondition_failures` `[]`, `checkalt_refused_attempts_in_window` 0). Apply run
52634978920 applied SQL 211 in staging (wave 100, pin commit `646e65ad`): result `applied`, `ok` true, live after
`3191cd90…` (the pin's intended). Read-live run 52635534377 then read `3191cd90…` (`already_applied` true, both counts 0:
staging held no refused attempt, so the apply took the zero-row path and reset nothing). This is the production pin's
staging acceptance.

**Production inspect (2026-12-29).** Read-only `--inspect`
(`node scripts/deployment-guard/sql211-checkalt-reset-refused-attempt-production-apply.mjs --inspect`) through SSM
`b37483b5-6f40-447e-8321-466baaa2286c` (AWS-RunShellScript, started 23:26:36Z, Success) on `i-0c35557c4e5385406` (under the
owner's "look at the live check once practice passes"; the runner was started from stopped for it and read as stopped
again afterwards), main `0df97ab1` (tarball sha256
`924b764e69e52ef32ced3891a0b7f86886b2d8c2858244775b48fc3f31c6d720`, checked by `sha256sum -c` on the runner,
`SOURCE_COMMIT` matched, staged by transfer run 52636249923): exit 0, `ok` true, `read_only` true, `source_ok` true,
`pin_execute` false, connected as `checksops_admin`, `already_applied` false, `missing_dependencies` `[]`,
`prerequisites_missing` `[]`, `predecessors` `{}`, `precondition_failures` `[]`; the function absent (`acl` `[]`),
`checkalt_deposits` and `check_intake_items` writable by the definer; counts `checkalt_refused_attempts_in_window` **1**
and `checkalt_refused_reset_attempts_in_window` 0. Live
`2fca4730055b2bbc58e89fa072018ef43736e72c50eb7516dc2acabe07848c7b`, the derived absent pre-state and staging's pre-state.
Recorded in the production pin (`production_inspect`, `expected_live_definition_sha256`, `staging_acceptance`,
`execute: true`) by the owner-approved pin change.

**Production apply (2026-12-29).** After the pin change (#2781, merged to main as `a10782ae`), transfer run 52639062064
staged main `a10782ae` (tarball sha256 `a433637b3b6df12fc5489772896d28f6942370696cbc0d0de122d379ebd88f32`,
checked by `sha256sum -c` on the runner; `SOURCE_COMMIT` matched). The owner's words for the run:
"yes, run the real unlock once it's merged" (passed verbatim as the approval statement, `--approval-scope sql211`).
Runner `i-0c35557c4e5385406`: started from stopped (23:44:03Z) for the two commands, stopped after them (stop requested
23:46:55Z, then read as stopped).

One-shot `--phase inspect` (SSM `fb9bf5b4-199e-438c-8b7c-ffa0e47ddf4a`, 23:44:45Z to 23:45:02Z, read-only, EXIT=0,
run `f1af01f9-7e26-4236-a9ac-49a6c85cf96f`): live `2fca4730…` (`live_matches_expected` true, `already_applied` false,
`apply_preconditions_met` true, `precondition_failures` `[]`), counts 1 and 0.

One-shot `--phase apply` (SSM `7b53f4e3-2024-400a-bc0d-e95c36f25319`, 23:46:18Z to 23:46:33Z, Success, EXIT=0,
run `0d21a76c-2509-4eb8-9bb8-17f5a9f31259`, one_use_id `sql211-prod-251fcffc-0a8e-4f20-a108-92f212786657`): all 11 steps ok;
contracts claim-ledger (4/4), tenant-isolation (6/6) and financial-write-protections (45/45) ok; receipt `2fca4730…` →
`3191cd90…` (intended), result `applied`; post-apply inspect `already_applied` true, the function `intended` with
EXECUTE for the owner only, counts `checkalt_refused_attempts_in_window` 0 and
`checkalt_refused_reset_attempts_in_window` 1 (the one refused attempt put back to `queued`). Its `precondition_failures`
`["checkalt_refused_attempt_in_window"]` is the expected consequence of the reset, not a failure: the precondition
requires exactly one refused attempt before the apply, and after it there is none.

`execute` is false again. After the apply the API Gateway access log showed one `checkalt-submit-deposit` request
(23:49:27Z, answered 200) up to 23:50:44Z, and the owner reported "Looks like the deposit went thru". Not verified by this
record: the `checkalt_deposits` row after that press, the provider's answer, and that exactly one deposit arrived in the
Check Alt portal (step 5 below).

## Order

No predecessor in the release engine. The file reads the columns of `checkalt_deposits` that financial SQL 65 added
(`provider_http_attempted_at`, `failure_class`, `last_error`) and refuses with `sql211_prerequisite_missing` without
them. SQL 174 and SQL 201 are independent: each has its own function and its own minute.

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql211` in
`release-sql-specs.mjs`). The fingerprint is the function's; the row the file resets is data. Intended
`3191cd90c0b47207676666194d70068603477c9fa6ee9e2d44018633304bf035`:

```
release sql211 v1
function public.aws_checkalt_reset_refused_attempt(timestamp with time zone, timestamp with time zone): lang=plpgsql vol=v parallel=u secdef=true result=integer config=row_security=off;search_path=public, pg_temp prosrc=9f06b93cdf7a0a88d9e2f3f5300d2a4d1606863f81680a4a49210fad0177a146 acl=owner EXECUTE
```

**Expected pre-state (both environments).** The function absent:

```
release sql211 v1
function public.aws_checkalt_reset_refused_attempt(timestamp with time zone, timestamp with time zone): absent
```

That is `2fca4730055b2bbc58e89fa072018ef43736e72c50eb7516dc2acabe07848c7b` (`releaseStateHash('sql211', {})`). Each pin
records its own environment's read; neither value is written into a pin before a run reads it. A pre-state other than
this one is a stop.

## The data rule (differs by environment)

The inspect reports two declared aggregate counts (never ids, amounts, names or error text), with the function's own
rule for the minute 2026-12-29 19:53 UTC:

- `checkalt_refused_attempts_in_window`: the attempts the function would reset;
- `checkalt_refused_reset_attempts_in_window`: rows of that minute already reset by SQL 211 (`queued`, not attempted,
  `stranded_reset.migration` `211` in the payload), informational.

The precondition `checkalt_refused_attempt_in_window` (release engine, as SQL 174's) requires
`checkalt_refused_attempts_in_window` **exactly 1 on production** and **0 on staging**; any other value, or an unreadable
count, refuses before the file runs.

- **Staging**: the row exists only in production, so staging holds none; the staging apply proves the file's
  prerequisites, the owner-only function (body, ACL, fingerprint), a run as the executor login, the zero-row path
  (returns 0, nothing written) and that nothing else in the catalog changed. The one-row reset, every near miss, the
  abort on two matches, the re-run and the triggers are proven on PostgreSQL 16
  (`aws/tests/sql211-checkalt-reset-refused-attempt-pg.test.mjs`).
- **Production**: the inspect must report `checkalt_refused_attempts_in_window` 1 and
  `checkalt_refused_reset_attempts_in_window` 0. After the apply: 0 and 1.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present` (`checkalt_deposits`, `check_intake_items` and the columns the function reads and writes);
`definer_can_write_relations` on `checkalt_deposits` and `check_intake_items` (the function updates and reads them past
row security); `checkalt_refused_attempt_in_window` (above); `functions_owned_by_login`, `function_results_match` and
`function_acl_replaceable` (the function absent, or owned by the login with the same result type and only the ACL
entries the file sets).

Post-conditions: the intended fingerprint; the function owned by the login; everything else in schema `public`
unchanged. The tools roll back otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: the staging executor must carry SQL 211 first (executor package refresh through the guarded staging executor
   `deploy` mode, its own reviewed run; the package carries the file, the spec and the engine's new precondition). Then
   `read-live` for `sql211-checkalt-reset-refused-attempt`. Expected `already_applied` false, `precondition_failures`
   `[]`, `prerequisites_missing` `[]`, `predecessors` `{}`, counts `checkalt_refused_attempts_in_window` 0, live
   `2fca4730…`. Otherwise stop. Record `LIVE_DEFINITION_SHA256` in the staging pin (`expected_live_definition_sha256`,
   owner-approved `authorization`, `execute: true`) in a reviewed change, `apply`, then `read-live` again.
2. Production: with the owner's OK for that read, the tool's own read-only inspect on the runner
   (`node scripts/deployment-guard/sql211-checkalt-reset-refused-attempt-production-apply.mjs --inspect`; the one-shot's
   `--phase inspect` refuses at its pin step while the pin is `execute: false`). Expected counts
   `checkalt_refused_attempts_in_window` 1, `checkalt_refused_reset_attempts_in_window` 0, `precondition_failures` `[]`, live
   `2fca4730…`; otherwise stop. Record `production_inspect`, copy `live_definition_sha256` into
   `expected_live_definition_sha256`, record the staging runs in `staging_acceptance`, set an owner-approved
   `authorization` and `execute: true`, in one reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql211
   --approval-scope sql211 … --phase apply` with the owner's words (authorization phrase
   `RESET_CHECKALT_REFUSED_ATTEMPT`). The post-apply inspect must report counts 0 and 1.
4. Record the apply and retire the pin (`execute: false`).
5. The company presses Deposit once for that check (same amount); the owner confirms in the Check Alt portal that exactly
   one deposit arrived. If Check Alt answers not-ok again, the row is `error` again and blocks again: stop and find out
   why with Check Alt before any further reset (a new reviewed change).

If the check is deposited another way first (for example with a mobile app) and marked deposited, stop: the rule no longer
matches, the production precondition refuses, and this change is not needed.

Rollback (not part of this pin; a reviewed step of its own if ever needed): drop the function. The reset row is not put
back to `error` (that state only blocks the check); a deposit sent since is the provider's record.
