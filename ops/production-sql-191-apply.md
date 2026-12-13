# Production SQL 191 (outstanding-funds reminders count 30 days from the deposit)

| key | file | what it does |
|---|---|---|
| `sql191` | `aws/workflows/sql/191_push_outstanding_from_deposit.sql` (sha256 `4ee3d7bf52097eb2ad4af7502518edbfbfaa00d752e6881f42d076aa9344a937`) | Refuses without SQL 181 (`push_outstanding_runs`, `aws_push_outstanding_scan(timestamptz)`, `aws_push_outstanding_daily()`, `aws_push_claim_customer(uuid, uuid)`), SQL 176's `push_outbox`, `aws_push_enqueue(...)` and `aws_push_money_text(bigint)`, or any table or column it reads (`55000 sql191_prerequisite_missing`). Then replaces SQL 181's `aws_push_outstanding_scan(timestamptz)` in place. |

**Why.** Owner 2026-12-13: "For the outstanding checks notifications for that 30 days of an outstanding check should
not begin until after a check is deposited. that is when the 30 days starts, not the date of issuance". SQL 181's
scan counted from the claim's newest check upload (`check_intake_items.created_at`).

**What it changes.** One function, `public.aws_push_outstanding_scan(timestamp with time zone)`, replaced in place
with SQL 181's signature, result (`integer`), attributes (plpgsql, VOLATILE, SECURITY DEFINER, `search_path`
public, `row_security` off), owner and grant (owner EXECUTE only; the file repeats the REVOKE from PUBLIC):
- the clock is the claim's newest deposit: for each of the owning company's checks on the claim,
  `check_intake_items.deposited_at` (the Check Alt approval, SQL 123), else `deposit_items.cleared_at` (a manual
  branch deposit); a claim with no deposited check is not reminded, and a newer check not deposited yet does not
  restart the count until it is deposited;
- at most one outstanding reminder per claim, owning company and company told in any 29 days (`push_outbox` rows
  with `source_table` `claims` and `source_event` `outstanding:<owning company>:...`), so the first daily scan
  after the apply does not repeat a reminder SQL 181 sent from the upload date.

What is outstanding (expected less received, the deductible for contractors only), the periods, audience, title, body
and source key are SQL 181's. Not changed: `push_outstanding_runs`, `aws_push_claim_customer`,
`aws_push_outstanding_daily`, `aws_push_outbox_claim`, the push sender, any table, column, constraint, policy, RLS
setting or grant; no row written by the apply. No Lambda or SPA change is part of this pin.

**Predecessor.** SQL 181 (it creates the function this file replaces). SQL 191 supersedes SQL 181, so after SQL 191,
SQL 181 counts as applied only while every other object of its own still matches: `push_outstanding_runs`,
`aws_push_claim_customer`, `aws_push_outstanding_daily` and `aws_push_outbox_claim` as SQL 181 renders them and
the scan as SQL 191 renders it (staging pin `superseded_intended_sha256.sql181` `55248ff193df53776920fd6fb0341a2ba4304ec7b0cafa7fbbfda5b1b1ce7057`). SQL 181's own intended
value (`8878de7d0425ccbee9ba0361eec79dd41d6cdaf7660100401bd5108a468d7a19`) names SQL 181's scan and stops matching
once SQL 191 is applied, by design; it is not changed. SQL 176 still reads applied through SQL 181's own superseded
value (`2cb3c799d8427c816b8f549f6d7baadd7d664ff52d761650927652c2057f34c0`), which SQL 191 does not change. No
refuse-after marker is added to SQL 181: re-running SQL 181 after SQL 191 only puts back the upload clock until SQL 191
is re-run.

**Status:** applied in staging (wave 83, 2026-12-13, apply run 49135880412); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `05ce9155-2b82-4875-af8b-ef18503740a7`, 2026-12-13) by the owner-reviewed pin change; applied to production (2026-12-13); the production pin is retired (`execute: false`).

**Staging read-live (2026-12-13).** Run 49130866005 (main `df09b444`, after executor inspect run 49129987464, which read
the live executor `y93eeZdlCZVTE/Wotb5slPoUfwUmCPSyKPaG07dF3xg=` without main's package (it adds only
`sql/191_push_outstanding_from_deposit.sql`, no collisions), and executor deploy run 49130511858, which left it at
`jtFyYS6BY669lfxISd3+MkBnk6Pt+RCD5rvlbFtTFK4=`), under the owner's "Yes" to "Should I start the staging steps for SQL 191
(refresh, then a read-only check)?": `already_applied` false, `precondition_failures` `[]`, SQL 181's
`aws_push_outstanding_scan` in place. Live `96e7c980ff255c508ba5e74c448ca392985510ec1abef0cdfaac4739b328bcc4`, equal to the derived pre-state (below); intended
`2920924f7aba57c384705b5f91fbd401e80c42f2c2431d11f3510c1cd0ac9524`. Recorded in the staging pin
(`expected_live_definition_sha256`, `execute: true`, wave 83) under the owner's "Yes" to "Should I open the staging pin PR
(execute: true) for SQL 191?" (recorded with wave 83 in `aws/tests/helpers/staging-sql-wave1.mjs`). The staging apply is
a separate run after this pin is merged and the executor is redeployed carrying it. The production pin stays pending;
production's own `aws_push_outstanding_scan` has not been read for SQL 191.

**Staging apply (2026-12-13).** After the staging pin change (#2370, merged to main as `ce5f8d6e`), executor inspect run
49134812646 read the live executor `jtFyYS6BY669lfxISd3+MkBnk6Pt+RCD5rvlbFtTFK4=` without the new pin and deploy run
49135142697 deployed main `ce5f8d6e` (CodeSha256 `Drox6hZC2BrTzH1dJUiEaBqu8anZFVJGLYm7DUGzeiU=`). Read-live run 49135489630
read the pre-state again (`96e7c980…`, `already_applied` false, `precondition_failures` `[]`, `pin_executable` true,
`apply_preconditions_met` true). Apply run 49135880412 applied SQL 191 in staging (wave 83): receipt result `applied`,
before `96e7c980…`, after `2920924f…` (the pin's intended). Read-live run 49136201223 (main `ce5f8d6e`) then read the
intended `2920924f…` (`already_applied` true, `precondition_failures` `[]`). The owner's words for these staging runs are
not recorded in the repository or the run logs. This is the production pin's staging acceptance; production's pre-state
is read by the production inspect.

**Production inspect (2026-12-13).** Read-only `--inspect`
(`node scripts/deployment-guard/sql191-push-outstanding-from-deposit-production-apply.mjs --inspect`) through SSM
`05ce9155-2b82-4875-af8b-ef18503740a7` (AWS-RunShellScript, 18:44:38Z-18:44:43Z) on `i-0c35557c4e5385406` (under the
owner's "Yes" to that read; the runner was started from stopped for it at 18:44:07Z and read as stopped again at
18:45:22Z), main `ce5f8d6e` (tarball sha256 `13c23d7f407b5567e8fcab1aab5dd47ffaa067c15ce13cbf166d22677da7d4ad`, checked by
`sha256sum -c` on the runner, `SOURCE_COMMIT` matched, staged by transfer run 49138503420): `ok` true, `read_only` true,
`source_ok` true, `pin_execute` false, connected as `checksops_admin`, `already_applied` false, `missing_dependencies`
`[]`, `prerequisites_missing` `[]`, predecessors `{ sql181: true }`, `precondition_failures` `[]`; the scan as SQL 181
left it (owner EXECUTE only), the nine definer relations reachable. Live
`96e7c980ff255c508ba5e74c448ca392985510ec1abef0cdfaac4739b328bcc4`, the derived pre-state and staging's pre-state.
Recorded in the production pin (`production_inspect`, `expected_live_definition_sha256`, `staging_acceptance`,
owner-approved `authorization`, `execute: true`) in the reviewed change the owner asked for with "Yes" to "Should I open
the SQL 191 production pin PR (execute: true, phrase REMIND_FROM_DEPOSIT)?". The apply is a separate run after that change
is merged, with the owner's words for that run (authorization phrase `REMIND_FROM_DEPOSIT`).

**Production apply (2026-12-13).** After the pin change (#2371, merged to main as `12cf6f43` on the owner's "Merge 2371"),
transfer run 49163313523 (`sql53-temporary-transfer.yml`) staged main `12cf6f43` (tarball sha256
`356d1fbbd276ed4ed43d24fcf9eac7015538a80cc0a823368ea1fe047a4f2854`, checked by `sha256sum -c` on the runner before each
command; `SOURCE_COMMIT` matched). One-shot `--phase inspect` (SSM `71d282ed-6193-4b87-8325-2534e04125b9`, Success,
21:03:16Z to 21:03:27Z, run `13767e53-1d36-46e8-b189-d53586b66390`, under the owner's "start the transfer run for main
12cf6f43 and then the read-only check for SQL 191"): steps pin, source, inspect and contracts ok, live `96e7c980…`
(`live_matches_expected` true, `already_applied` false, `apply_preconditions_met` true, `precondition_failures` `[]`);
nothing written. The runner was started from stopped for it at 21:02:45Z and stopped again (21:03:57Z). An Amazon
Inspector setup command (`AmazonInspector2-ConfigureInspectorSsmPluginLinux`, `eabe28c9…`) was then found queued for the
stopped runner; on the owner's "Wait" the apply waited until it had timed out (read at 22:15:51Z).

The owner's words for the run: "Run the SQL 191 production apply" (passed verbatim as the approval statement,
`--approval-scope sql191`, workstream `prod-sql191-push-outstanding-from-deposit-20261213`). Runner: found stopped with no
command pending or in progress, started at 22:16:04Z, stopped afterwards with no command queued (read as stopped at
22:17:25Z). One-shot `--phase apply` (SSM `2ccc00c9-73a8-42ef-8be1-877640a3c061`, AWS-RunShellScript,
2026-12-13T22:16:41Z to 22:16:56Z, Success, run `74dd395e-27f6-4356-83c5-f818c23b5128`, one_use_id
`sql191-prod-c9e21eaa-8b5b-4fc0-88da-cf1ce1ed17a9`): all 11 steps ok; its inspect step read live `96e7c980…`; contracts
claim-ledger (4/4), tenant-isolation (6/6) and financial-write-protections (43/43) ok; receipt `96e7c980…` →
`2920924f7aba57c384705b5f91fbd401e80c42f2c2431d11f3510c1cd0ac9524` (intended), result `applied`; post-apply inspect
`already_applied` true, `precondition_failures` `[]`, `aws_push_outstanding_scan(timestamp with time zone)` intended
(owner EXECUTE only). No separate read-only `--inspect` was run afterwards.

SSM returned the apply command's whole output (23911 characters, under the 24000-character limit; sha256
`86a155c26c849de2642474ea6321b5b34f4b3ae0af53a2e70c3ba58db1ed8bd9`). The pin's `applied` is `details.applied`
unchanged, with `source_staged_by`, the two SSM command ids, `steps`, `manifest_sha256`, `migration_source_sha256` and
an `operator_note` added. `execute` is false again. Not verified: no outstanding-funds scan or reminder was run or
observed in production after the apply; the owner had not reported a production acceptance when this was recorded.

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql191` in
`release-sql-specs.mjs`). Intended `2920924f7aba57c384705b5f91fbd401e80c42f2c2431d11f3510c1cd0ac9524`:

```
release sql191 v1
function public.aws_push_outstanding_scan(timestamp with time zone): lang=plpgsql vol=v parallel=u secdef=true result=integer config=row_security=off;search_path=public prosrc=c9623f594a1a18590e00e4f75f279577443da56f9b341dabce01eb9ab0388385 acl=owner EXECUTE
```

**Expected pre-state (both environments).** `aws_push_outstanding_scan(timestamp with time zone)` as SQL 181 left it
(SQL 181 applied):

```
release sql191 v1
function public.aws_push_outstanding_scan(timestamp with time zone): lang=plpgsql vol=v parallel=u secdef=true result=integer config=row_security=off;search_path=public prosrc=9064907993b3dc62dfb01dfbd64c3f39154f2af940499bd1b25f09375fd1baea acl=owner EXECUTE
```

That is `96e7c980ff255c508ba5e74c448ca392985510ec1abef0cdfaac4739b328bcc4` (`releaseStateHash('sql191', { functions: SQL 181's scan })`, derived from SQL 181's
bytes), read back on PostgreSQL 16 by `aws/tests/release-sql191-executor.test.mjs`. Each pin records its own
environment's read; neither value is written into a pin before a run reads it. A pre-state other than this one is a
stop.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present`; `predecessors_applied` (SQL 181); `functions_owned_by_login`,
`function_results_match` and `function_acl_replaceable` (the scan); `definer_can_write_relations` on
`device_push_tokens`, `tenant_users`, `tenants`, `claims`, `check_intake_items`, `check_payees`,
`shared_checks`, `claim_settlements` and `deposit_items`.

Post-conditions: the intended fingerprint; everything else in schema `public` unchanged. The tools roll back
otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: the staging executor must carry SQL 191 (executor package refresh through the guarded staging executor
   `deploy` mode, its own reviewed run; the package carries the file and the spec). Then `read-live` for
   `sql191-push-outstanding-from-deposit`. Expected `already_applied` false, `precondition_failures` `[]`,
   `prerequisites_missing` `[]`, `predecessors` `{ sql181: true }`, live `96e7c980…`. Otherwise stop.
   Record `LIVE_DEFINITION_SHA256` in the staging pin (`expected_live_definition_sha256`, owner-approved
   `authorization`, `execute: true`) in a reviewed change, `apply`, then `read-live` again.
2. Production: with the owner's OK for that read, the read-only inspect on the runner
   (`node scripts/deployment-guard/production-sql-one-shot.mjs --migration sql191 … --phase inspect`). Expected
   `precondition_failures` `[]`, live `96e7c980…`; otherwise stop. Record `production_inspect`, copy
   `live_definition_sha256` into `expected_live_definition_sha256`, record the staging runs in
   `staging_acceptance`, set an owner-approved `authorization` and `execute: true`, in one reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql191
   --approval-scope sql191 … --phase apply` with the owner's words (authorization phrase `REMIND_FROM_DEPOSIT`).
4. Record the apply and retire the pin (`execute: false`).

Rollback (not part of this pin; a reviewed step of its own if ever needed): a new numbered migration that puts back SQL
181's `aws_push_outstanding_scan` body.
