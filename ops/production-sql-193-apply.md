# Production SQL 193 (daily endorsement reminder emails, the database side)

| key | file | what it does |
|---|---|---|
| `sql193` | `aws/workflows/sql/193_endorsement_daily_reminders.sql` (sha256 `a2515cccb87c3d5660bcfc050d42fbeb09f5f4c003a840da022de017f106aeaa`) | Refuses without the endorsement, check, audit and tenant columns the two functions read and write (`55000 sql193_prerequisite_missing`). Then creates `aws_endorsement_reminders_claim(timestamptz, integer)` and `aws_endorsement_reminder_finish(uuid, boolean, text)`. |

**Why.** Owner 2026-12-14: "Once a check is reviewed and started for endorsing, emails automatically go out and resend
daily", then "yes start with daily reminder emails" and "start the SQL 193 tooling next". The Supabase job
`endorsement-reminders` (every 48 hours, at most 5) stopped when Supabase was shut down on 2026-11-06; since then a payee
is emailed only when someone presses Send. These two functions are what a scheduled Lambda job (`endorsement-reminders`,
once a day; `aws/functions/api/endorsement-reminder-sender.mjs`, its own PR) calls; the job sends the email itself.

**What it changes.** Two new functions, both plpgsql, VOLATILE, SECURITY DEFINER, `search_path = public`,
`row_security = off`, owned by the applying login, EXECUTE for `checksops` and the owner only (REVOKE ALL FROM PUBLIC):
- `public.aws_endorsement_reminders_claim(timestamp with time zone, integer)` takes up to the limit (1-200) of
  endorsements due a reminder (request sent and not signed, payee not a mortgage company, an email and a token, last
  email at least 20 hours old, fewer than 30 emails, the check not deposited and still waiting), oldest first with
  `FOR UPDATE SKIP LOCKED`; stamps each (`last_reminder_at`, `reminder_count + 1`) and keeps its link working
  (`token_expires_at` at least 30 days ahead); returns what the email needs with the company's branding (from
  `tenants` and, when present, `tenant_email_settings`).
- `public.aws_endorsement_reminder_finish(uuid, boolean, text)` records the outcome in `endorsement_audit_log` and
  `check_audit_log` (`auto_reminder_sent`, `auto_reminder_failed` with the error, `escalation_needed` after the 30th
  email).

Not changed: any table, column, constraint, policy, RLS setting, table grant or trigger; no row written by the apply.
Nothing calls the functions until the reminder job, its schedule and its switch
(`AWS_ENDORSEMENT_REMINDERS_ENABLED`) are deployed, each through its own reviewed step.

**Predecessor.** None: no release file defines either function.

**Status:** applied in staging (wave 85, 2026-12-14, apply run 49377779471); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `317429e4-c4c3-43ce-b148-57b48c6fc8f7`, 2026-12-14) by the owner-approved pin change; applied to production (2026-12-14); the production pin is retired (`execute: false`).

**Staging read-live (2026-12-14).** Run 49365082782 (main `90f8a644`, after executor inspect run 49363458031, which read
the live executor `Ka7vwHQwCBiInbSKX4pmKqNfrmvFsEbgwX+2yIpynzI=` without main's package (it adds only
`sql/193_endorsement_daily_reminders.sql` and supersedes the three release-engine modules, no collisions), and
executor deploy run 49364166357, which left it at `gkuvw/XYKE2UNyKs4BjmuHIYSWtIg6oe1lVyN17qTxk=`), under the owner's
"run the SQL 193 staging read-live after merging" and "run the staging deploy for SQL 193 too": `already_applied` false,
`precondition_failures` `[]`, `prerequisites_missing` `[]`, `predecessors` `{}`, both functions absent, the six definer
relations writable. Live `37e05245fc0b8ce448ef3c732b274eff2106735bd12a6e1bb6ed2847a5cca644`, equal to the derived pre-state (below); intended
`46aaf08f5e90371c385417a29601cad36386903522977252c5950789c84ddec0`. Recorded in the staging pin
(`expected_live_definition_sha256`, `execute: true`, wave 85) under the owner's "apply SQL 193 to staging after the
read-live" (recorded with wave 85 in `aws/tests/helpers/staging-sql-wave1.mjs`). The staging apply is a separate run after
this pin is merged and the executor is redeployed carrying it. The production pin stays pending; production has not been
read for SQL 193.

**Staging apply (2026-12-14).** After the staging pin change (#2393, merged to main as `faa4db6a`), executor inspect run
49375788069 read the live executor `gkuvw/XYKE2UNyKs4BjmuHIYSWtIg6oe1lVyN17qTxk=` without the new pin and deploy run
49376438789 deployed main `faa4db6a` (CodeSha256 `/hCO+lsbutGzLMgrym9/JninCSBXbPvYYZ3DmdDPgfQ=`). Read-live run 49377111183
read the pre-state again (`37e05245…`, `already_applied` false, `precondition_failures` `[]`, `pin_executable` true,
`apply_preconditions_met` true). Apply run 49377779471 applied SQL 193 in staging (wave 85), under the owner's "merge 2393
and run the staging apply": receipt result `applied`, before `37e05245…`, after `46aaf08f…` (the pin's intended). Read-live
run 49378576363 (main `faa4db6a`) then read the intended `46aaf08f…` (`already_applied` true, `precondition_failures`
`[]`). This is the production pin's staging acceptance; production's pre-state is read by the production inspect.

**Production inspect (2026-12-14).** Read-only `--inspect`
(`node scripts/deployment-guard/sql193-endorsement-daily-reminders-production-apply.mjs --inspect`) through SSM
`317429e4-c4c3-43ce-b148-57b48c6fc8f7` (AWS-RunShellScript, 20:13:14Z-20:13:20Z) on `i-0c35557c4e5385406` (under the
owner's "run the SQL 193 production inspect"; the runner was started from stopped for it, launched 20:12:41Z, and read as
stopped again at 20:13:52Z), main `faa4db6a` (tarball sha256
`e307613fcdd3468c3098de0e29df7905979edd676248b3adfc4566fc635123af`, checked by `sha256sum -c` on the runner, `SOURCE_COMMIT` matched, staged by transfer run 49381561902): `ok` true,
`read_only` true, `source_ok` true, `pin_execute` false, connected as `checksops_admin`, `already_applied` false,
`missing_dependencies` `[]`, `prerequisites_missing` `[]`, predecessors `{}`, `precondition_failures` `[]`; both functions
absent, the six definer relations writable. Live
`37e05245fc0b8ce448ef3c732b274eff2106735bd12a6e1bb6ed2847a5cca644`, the derived pre-state and staging's pre-state.
Recorded in the production pin (`production_inspect`, `expected_live_definition_sha256`, `staging_acceptance`,
owner-approved `authorization`, `execute: true`) in the reviewed change the owner asked for with "Open production pin PR", merged on the owner's "merge the production pin PR when green".
The apply is a separate run after that change is merged, with the owner's words for that run (authorization phrase
`APPLY_ENDORSEMENT_DAILY_REMINDERS`).

**Production apply (2026-12-14).** After the pin change (#2396, merged to main as `a06d0926` on the owner's "merge the
production pin PR when green"), transfer run 49386088893 (`sql53-temporary-transfer.yml`) staged main `a06d0926` (tarball
sha256 `2285c37730b3e6aedf8a6735296561f02439c79e3a7e719ee3a8714427fb2943`, checked by `sha256sum -c` on the runner before
each command; `SOURCE_COMMIT` matched). The owner's words for the run: "Run the SQL 193 production apply after merging"
(passed verbatim as the approval statement, `--approval-scope sql193`, workstream
`prod-sql193-endorsement-daily-reminders-20261214`). Runner: stopped since 20:13:52Z, started for the run (SSM Online
20:34:36Z), stopped afterwards (stop initiated 20:35:40Z).

One-shot `--phase inspect` (SSM `b15cc3c0-a22b-4022-b58a-db9e1a88c4c9`, Success, 20:34:37Z to 20:34:58Z, run
`d992540b-de56-4db9-b3b9-5762b71c53fb`): steps pin, source, inspect and contracts ok, live `37e05245…`
(`live_matches_expected` true, `already_applied` false, `apply_preconditions_met` true, `precondition_failures` `[]`);
nothing written. One-shot `--phase apply` (SSM `f5f987f6-e214-496a-85e4-51de12978f59`, AWS-RunShellScript, 2026-12-14T20:35:16Z to
20:35:29Z, Success, run `ec4d352a-a5aa-44d3-834b-9f11664ef901`, one_use_id `sql193-prod-13467aaa-1f61-4531-8d39-6366047d113e`): all 11 steps ok; its inspect step read
live `37e05245…`; contracts claim-ledger (4/4), tenant-isolation (6/6) and financial-write-protections (43/43) ok; receipt
`37e05245…` → `46aaf08f5e90371c385417a29601cad36386903522977252c5950789c84ddec0` (intended), result `applied`; post-apply
inspect `already_applied` true, `precondition_failures` `[]`, both functions intended (EXECUTE `checksops` and the owner).
No separate read-only `--inspect` was run afterwards.

SSM returned the apply command's output truncated at 24000 characters (23980 characters and the `--output truncated--`
marker). The whole output (24207 bytes, sha256 `f97824b2d74acb15e326ccf79c7de88976f1e25fc50f01f3182fb1cbaaa3e8d4`; top-level
`ok` true, `errors` `[]`, `manifest_deleted` true) was read back from the SSM agent's own copy on the runner by the
read-only SSM `a47f6384-e205-4099-81a3-21e8ee70462c` (stat, sha256sum and `gzip | base64` only; the runner was started for it,
launched 20:36:40Z, and stopped again, stop initiated 20:37:07Z), and its first 23980 bytes equal the returned part. The pin's
`applied` is `details.applied` unchanged, with `source_staged_by`, the two SSM command ids, `steps`, `manifest_sha256`,
`manifest_deleted`, `migration_source_sha256` and an `operator_note` added. `execute` is false again. Not verified: no
reminder has been claimed or sent in production (the sending job is not deployed and its schedule is not created); the
owner had not reported a production acceptance when this was recorded.

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql193` in
`release-sql-specs.mjs`). Intended `46aaf08f5e90371c385417a29601cad36386903522977252c5950789c84ddec0`:

```
release sql193 v1
function public.aws_endorsement_reminders_claim(timestamp with time zone, integer): lang=plpgsql vol=v parallel=u secdef=true result=TABLE(endorsement_id uuid, check_id uuid, tenant_id uuid, payee_name text, contact_email text, token text, reminder_number integer, check_number text, carrier_name text, amount numeric, branding jsonb) config=row_security=off;search_path=public prosrc=30d293c5278ab7815894259e46e877830dc12a8baf2d32f5db74bf6a938da8eb acl=checksops EXECUTE;owner EXECUTE
function public.aws_endorsement_reminder_finish(uuid, boolean, text): lang=plpgsql vol=v parallel=u secdef=true result=text config=row_security=off;search_path=public prosrc=8674f8bac3d6228d5ec1cb9b59878fdb6c2919ae453a8a2129a59efbb1b01936 acl=checksops EXECUTE;owner EXECUTE
```

**Expected pre-state (both environments), to be confirmed by each environment's own read.** Both functions absent:

```
release sql193 v1
function public.aws_endorsement_reminders_claim(timestamp with time zone, integer): absent
function public.aws_endorsement_reminder_finish(uuid, boolean, text): absent
```

That is `37e05245fc0b8ce448ef3c732b274eff2106735bd12a6e1bb6ed2847a5cca644` (`releaseStateHash('sql193', {})`), read back
on PostgreSQL 16 by `aws/tests/release-sql193-executor.test.mjs`. Each pin records its own environment's read; neither
value is written into a pin before a run reads it. A pre-state other than this one is a stop.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present` (the tables and columns of the file's prerequisite list and role `checksops`);
`predecessors_applied` (none); `functions_owned_by_login`, `function_results_match` and `function_acl_replaceable`
(each function absent, or owned by the login, with the same result and only the grants the file keeps or revokes);
`definer_can_write_relations` on `check_endorsements`, `check_intake_items`, `endorsement_audit_log`,
`check_audit_log`, `tenants` and `tenant_email_settings` (the login is a superuser or BYPASSRLS, or owns each without
FORCE ROW LEVEL SECURITY: with `row_security = off` the functions would otherwise fail).

Post-conditions: the intended fingerprint; both functions owned by the login; everything else in schema `public`
unchanged. The tools roll back otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: the staging executor must carry SQL 193 (executor package refresh through the guarded staging executor
   `deploy` mode, its own reviewed run; the package carries the file and the spec). Then `read-live` for
   `sql193-endorsement-daily-reminders`. Expected `already_applied` false, `precondition_failures` `[]`,
   `prerequisites_missing` `[]`, both functions absent, live `37e05245…`. Otherwise stop.
   Record `LIVE_DEFINITION_SHA256` in the staging pin (`expected_live_definition_sha256`, owner-approved
   `authorization`, `execute: true`) in a reviewed change, `apply`, then `read-live` again.
2. Production: with the owner's OK for that read, the read-only inspect on the runner
   (`node scripts/deployment-guard/production-sql-one-shot.mjs --migration sql193 … --phase inspect`). Expected
   `precondition_failures` `[]`, live `37e05245…`; otherwise stop. Record `production_inspect`, copy
   `live_definition_sha256` into `expected_live_definition_sha256`, record the staging runs in
   `staging_acceptance`, set an owner-approved `authorization` and `execute: true`, in one reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql193
   --approval-scope sql193 … --phase apply` with the owner's words (authorization phrase
   `APPLY_ENDORSEMENT_DAILY_REMINDERS`).
4. Record the apply and retire the pin (`execute: false`).

Rollback (not part of this pin; a reviewed step of its own if ever needed): turn the job's switch off; a new numbered
migration that drops the two functions.
