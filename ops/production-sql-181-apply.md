# Production SQL 181 (outstanding-funds reminders every 30 days after a claim's last check)

| key | file | what it does |
|---|---|---|
| `sql181` | `aws/workflows/sql/181_push_outstanding_reminders.sql` (sha256 `f7af3baa709e768be276f2dff25c7cb33b3e4df974ab89c58a3c00bd88ab88e8`) | Refuses without `push_outbox`, SQL 176's `aws_push_enqueue(...)`, `aws_push_money_text(bigint)` and `aws_push_outbox_claim(integer)`, SQL 180's `aws_push_short_name(text)` and `aws_push_insured_from_payee_line(text)`, `device_push_tokens` and every table and column it reads, `tenants.company_type` (SQL 175) among them (`55000 sql181_prerequisite_missing`), and with a `push_outstanding_runs` of other columns (`55000 sql181_unexpected_table`). Then creates `push_outstanding_runs`, three owner-only functions, and replaces SQL 176's `aws_push_outbox_claim(integer)` in place. |

**Why.** Owner 2026-12-05: "I also want notifications for claim check files that are in outstanding. If there is a
claim check file that has outstanding money for more than 30 days, a notification should be sent to all users and
partners with the customer name and the subject line, advising there is outstanding funds for that claim". Then: 30
days from the last check; again every 30 days until all funds are received; partners are the companies the claim's
checks are actively shared with; "Outstanding deductible is for contractors only to show".

**What it changes.**
- New `public.push_outstanding_runs` (`run_date date` primary key, `ran_at timestamptz NOT NULL DEFAULT now()`,
  `queued integer`): the days (America/New_York) the scan ran. RLS on, no policy, no grant to anyone but the owner
  (default privileges included), as SQL 176's `push_outbox`.
- New `aws_push_claim_customer(uuid, uuid)` (sql, STABLE, invoker, `search_path` public): the reminder's title.
- New `aws_push_outstanding_scan(timestamptz)` and `aws_push_outstanding_daily()` (plpgsql, VOLATILE, SECURITY
  DEFINER, `search_path` public, `row_security` off): the scan that queues the reminders due at a time, and the
  once-a-day gate (from 9:00 America/New_York). All three new functions: owner EXECUTE only.
- SQL 176's `aws_push_outbox_claim(integer)`: replaced in place with SQL 176's attributes, result and grant
  (checksops and owner EXECUTE; the file repeats the REVOKE from PUBLIC and the GRANT to checksops) and SQL 176's body
  after one call to `aws_push_outstanding_daily()` inside an exception handler (WARNING
  `sql181_outstanding_scan_failed`): a failing scan never fails the sender's claim.

Not changed: `push_outbox` (the reminders are ordinary rows of kind `money`), SQL 176's other functions and
triggers, SQL 180's functions and trigger, any other table, column, constraint, policy, RLS setting or grant; no row
written by the apply. The push sender (`aws/functions/api/push-sender.mjs`) calls `aws_push_outbox_claim` every
minute as before: no Lambda or SPA change is part of this pin.

**Time of day.** The fingerprint is the catalog only (function bodies, attributes and ACLs; the table's columns, RLS,
constraint, index and grants), never a row of `push_outstanding_runs` or `push_outbox`, so inspect, apply and
read-live do not depend on the time of day the daily gate reads. The engine runs no function the file defines.

**Predecessors.** SQL 176 (the outbox, its enqueue and money-text functions and the claim this file replaces) and SQL
180 (`aws_push_short_name`, `aws_push_insured_from_payee_line`). SQL 181 supersedes SQL 176 too, so after SQL
181, SQL 176 counts as applied only while every other object of its own still matches: its outbox, its other functions
and its five triggers as SQL 176 renders them, its five trigger functions as SQL 180 renders them and
`aws_push_outbox_claim` as SQL 181 renders it (staging pin `superseded_intended_sha256.sql176`
`2cb3c799d8427c816b8f549f6d7baadd7d664ff52d761650927652c2057f34c0`: SQL 176's intended state with both replacements
composed, as SQL 175's value for SQL 102 composes SQL 154's guard). SQL 180's own value for SQL 176
(`5749f338affeeeaf49d6d3779ed5b233e04861b2c6600f782d7fafa6a0dd0dfc`) names SQL 176's claim and stops matching once
SQL 181 is applied, by design; it is not changed. SQL 176's own intended value
(`79d2a4be31ee8afd23c99730dd612b2aa6d85966a037b46e4f760b970b67c75e`) names SQL 176's text. SQL 180 is not superseded:
SQL 181 replaces none of its objects. No refuse-after marker is added to SQL 176 or SQL 180: re-running SQL 176 after
SQL 181 only puts back SQL 176's claim (no reminders) until SQL 181 is re-run. `tenants.company_type` (SQL 175) is a
column prerequisite, not a predecessor.

**Status:** applied in staging (wave 73, 2026-12-05, apply run 47548632881); staging acceptance: the staging apply under the owner's run approval ("Proceed with the SQL 181 staging steps"); applied to production (2026-12-05); the production pin is retired (`execute: false`). Staging
wave 73 (wave 72 is SQL 180's, the predecessor, applied in staging first; wave 74 is SQL 182's, the column
prerequisite, also applied in staging first; wave 65 stays SQL 173's, still pending).

**SQL 182 first (2026-12-05).** SQL 181's first staging read-live (guarded staging SQL executor run 47529251184, main
`a0b7b0b6`, after executor inspect run 47528632298 and deploy run 47528928084) read the derived pre-state
(`576c19ee…`, predecessors `{ sql176: true, sql180: true }`) but stopped on `precondition_failures`
`["prerequisites_present"]`: `prerequisites_missing` `["column public.claim_settlements.supplement_expected"]`. The AWS
databases never had that column (only `supabase/migrations/20260607000000_claim_check_tracking.sql` added it). The
owner chose to add it (2026-12-05, "Option 1"): SQL 182 (`ops/production-sql-182-apply.md`) adds
`claim_settlements.supplement_expected` and is applied before SQL 181 in each environment. Nothing in SQL 181's file,
spec or pins changes; after SQL 182 is applied, SQL 181's staging read-live is run again.

**Staging read-live (2026-12-05).** Run 47546582009 (main `3858172d4`, after SQL 182's staging apply run 47545906639 and
read-live run 47546208304, on the executor deployed by run 47545603525 (CodeSha256 `1VBjheSw…` -> `ogg7EWaR…`, RevisionId
`1f0522d7…`)), under the owner's words "Proceed with the SQL 181 staging steps": `already_applied` false,
`precondition_failures` `[]`, `prerequisites_missing` `[]`, predecessors `{ sql176: true, sql180: true }`. Live
`576c19eeeb3f73fcbbd61da45c780d7250814c48392c40cab926e3aa0866d7ea`, equal to the derived pre-state; intended `8878de7d…`. Recorded in the staging
pin (`expected_live_definition_sha256`, `execute: true`, wave 73) under the same words (recorded with wave 73 in
`aws/tests/helpers/staging-sql-wave1.mjs`). The staging apply is a separate run after this pin is merged and the executor
is redeployed carrying it. The production pin stays pending.

**Staging executor refreshed and staging apply (2026-12-05).** The staging pin for SQL 181 (wave 73, PR #2212) merged as
`b0cb13df0`. Executor inspect run 47548057531, then deploy run 47548310726 updated the staging guarded SQL executor
(CodeSha256 `ogg7EWaR…` -> `p07pE99sKTNVXdSmYlfzGwMNZVSF1mWW8mZd1DLyolg=`, RevisionId `3ef477ad-5745-4a14-9657-255aa72c55e0`).
Apply run 47548632881 (job 145762938487, main `b0cb13df0`) under the owner's words "Proceed with the SQL 181 staging steps": `result`
applied, `before_hash` `576c19eeeb3f73fcbbd61da45c780d7250814c48392c40cab926e3aa0866d7ea` (equal to the pinned expected; no
separate read-live ran between the deploy and the apply), `after_hash` `8878de7d0425ccbee9ba0361eec79dd41d6cdaf7660100401bd5108a468d7a19`
(the intended hash). Read-live run 47548909306: `already_applied` true, live `8878de7d…`, `precondition_failures` `[]`,
`prerequisites_missing` `[]`, predecessors `{ sql176: true, sql180: true }`. There is no separate staging record PR for SQL 181: these
staging runs are recorded here and in the production pin's `staging_acceptance` by the production pin PR.

**Production inspect (2026-12-05).** Read-only `--inspect`
(`node scripts/deployment-guard/sql181-push-outstanding-reminders-production-apply.mjs --inspect`) through SSM
`e3b01e1a-87e2-4c10-a97b-9cb7a2d1ff5f` (AWS-RunShellScript) on `i-0c35557c4e5385406` (under the owner's words "Proceed with the SQL 181
production inspect"; runner started from stopped at 18:57:29Z and stopped again at 18:59:30Z; the only command listed in progress was the
AWS-queued Inspector document `38b98352-a60b-49e6-bede-dd47fd498307`, whose only invocation, on the runner, had ended Failed), main `0664cd620`
(after SQL 182's production apply and record; tarball sha256 `d0bfacd3627f062413fbb2af3106b816d99e91a9aa729624a7222e06cf72b025`, checked by `sha256sum -c` on the
runner, `SOURCE_COMMIT` matched, staged by `sql53-temporary-transfer.yml` run 47556607412): `ok` true, `read_only` true, `source_ok` true,
`current_user` `checksops_admin`, `predecessors_applied` true: live `576c19eeeb3f73fcbbd61da45c780d7250814c48392c40cab926e3aa0866d7ea` (`aws_push_outbox_claim(integer)`
as SQL 176 left it; the three new functions and `push_outstanding_runs` absent: the derived pre-state, equal to staging's before its apply),
predecessors `{ sql176: true, sql180: true }`, `definer_writes` `device_push_tokens`, `tenant_users`, `tenants`, `claims`, `check_intake_items`,
`check_payees`, `shared_checks` and `claim_settlements` ok, `prerequisites_missing` `[]` (SQL 182's column is present), `successors_applied` `[]`,
`already_applied` false, `precondition_failures` `[]`, `apply_preconditions_met` false (no pre-state recorded yet). Production's pre-state equals
staging's (read-live run 47546582009 and the staging apply's `before_hash`), so the staging apply took the transition production will. Recorded in
the production pin with the staging apply (run 47548632881) as its staging acceptance and `execute: true` by the owner-reviewed pin change (the
owner's words are quoted in the pin's `authorization`). The owner merges the pin change; the apply runs only after that merge is on main and
staged, under the owner's words for that run (phrase `REMIND_OUTSTANDING_FUNDS`). Nothing has been written in production.

**Production apply (2026-12-05).** After the pin change (#2216, approved in the owner's words "Proceed with the SQL 181 production pin"
and merged to main as `0fc9504f1` on the owner's "Merge 2216 when green"), transfer run 47558599511 (`sql53-temporary-transfer.yml`; jobs
package 145794428936, contracts 145794549072 and upload 145794622533, all success) staged main `0fc9504f1` (the merge of #2216; tarball sha256
`4d0347894802a0d4f5bbac34bde253530d42a8b7ea013f13fc48115a191df7b1`, checked by `sha256sum -c` on the runner before each command; `SOURCE_COMMIT`
matched). The owner's words for the run: "Run the SQL 181 production apply, REMIND_OUTSTANDING_FUNDS" (passed verbatim as the approval
statement, `--approval-scope sql181`, workstream `prod-sql181-push-outstanding-reminders-20261205`).

Runner: found stopped and started at 19:17:24Z (SSM Online 19:18:25Z). The only command listed in progress was the AWS-queued Inspector
document `38b98352-a60b-49e6-bede-dd47fd498307`, whose only invocation, on the runner, had ended Failed, so nothing was executing. Root volume
28% used (16G, 4.4G used) before each one-shot command. It stayed on for the one-shot inspect, the apply, three read-only reads of the
apply's output file and the separate post-apply inspect, and was stopped at 19:20:12Z (stopped 19:20:42Z).

One-shot `--phase inspect` (SSM `c8dbc5e2-5d92-4106-80ba-2cbc31e1a6ad`, Success, response code 0, 19:18:46Z to 19:19:00Z, run
`926f0ee8-98b2-4124-8ae0-e13de8a9b1fb`): steps pin, source, inspect and contracts ok, live `576c19ee…` (`live_matches_expected` true, `already_applied`
false, `apply_preconditions_met` true, `precondition_failures` `[]`); nothing written. One-shot `--phase apply` (SSM
`7b20fee6-1b9b-4dec-bc6f-e84c48299649`, AWS-RunShellScript, 2026-12-05T19:19:07.684Z to 19:19:20.684Z, Success, response code 0, run
`7f67d685-aa80-4c67-bb8c-ca1276460f87`, one_use_id `sql181-prod-ff74db29-f7cd-448d-a164-41e1f8e385c5`): all 11 steps ok; its inspect step read live
`576c19ee…` (`live_matches_expected` true, `precondition_failures` `[]`); contracts claim-ledger (4/4), tenant-isolation (6/6) and
financial-write-protections (43/43) ok; receipt `576c19ee…` → `8878de7d0425ccbee9ba0361eec79dd41d6cdaf7660100401bd5108a468d7a19` (intended), result
`applied`; post-apply inspect `already_applied` true, `precondition_failures` `[]`, predecessors `{ sql176: true, sql180: true }`, the four
functions and `push_outstanding_runs` intended. A separate read-only `--inspect` afterwards (SSM `2b9e6286-8b03-4c3a-b964-5e82d60818e7`, Success,
response code 0, 19:20:05Z to 19:20:09Z): `read_only` true, `source_ok` true, `pin_execute` true, `already_applied` true, `precondition_failures`
`[]`, live `8878de7d…` equal to the intended hash.

**The apply output was read back from the runner.** SSM returned only the first 24000 characters of the apply command's stdout. The
command also wrote the one-shot's whole output to `/var/tmp/os181-apply.out` on the runner, which was read back read-only: its size and
sha256 (SSM `ee4b586a-c29a-4683-afa2-ea57aa8686d8`: 29174 bytes, sha256 `c41a37b025658aa3c336f91523a8fa7854b21ce7b31b25b804a138f37c1212bc`), then the
first 15000 bytes (SSM `3eff4884-2c42-48e7-a617-7f664489df23`) and the rest (SSM `9a21d318-e5f3-4087-8602-24d737a5ecea`). The joined parts
have the same size and sha256, and the returned stdout is a prefix of them. Observed: top-level `ok` true, `errors` `[]`,
`details.manifest_deleted` true and `details.not_observed_by_this_run` naming only the SSM command id and `source_staged_by` (both added in
the pin). The pin's `applied` is `details.applied` with `source_staged_by`, the three SSM command ids, `steps`, `manifest_sha256` and
`migration_source_sha256` added from the same output, as for SQL 179 and SQL 182. `execute` is false again. Not verified:
`aws_push_outstanding_daily()` was not called and no `push_outbox` or `push_outstanding_runs` row was read after the apply; the owner had not
reported a production acceptance when this was recorded.

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql181` in
`release-sql-specs.mjs`). Intended `8878de7d0425ccbee9ba0361eec79dd41d6cdaf7660100401bd5108a468d7a19`:

```
release sql181 v1
function public.aws_push_claim_customer(uuid, uuid): lang=sql vol=s parallel=u secdef=false result=text config=search_path=public prosrc=f70d0ff574f537a39c44920cf19168cbc3c0916eec09a255c8ec27e179b7182b acl=owner EXECUTE
function public.aws_push_outstanding_scan(timestamp with time zone): lang=plpgsql vol=v parallel=u secdef=true result=integer config=row_security=off;search_path=public prosrc=9064907993b3dc62dfb01dfbd64c3f39154f2af940499bd1b25f09375fd1baea acl=owner EXECUTE
function public.aws_push_outstanding_daily(): lang=plpgsql vol=v parallel=u secdef=true result=void config=row_security=off;search_path=public prosrc=8a422bf5c8645041cbaf7baf7d572d25ea405d73749b8a8bc90904d450bb6707 acl=owner EXECUTE
function public.aws_push_outbox_claim(integer): lang=plpgsql vol=v parallel=u secdef=true result=TABLE(outbox_id uuid, kind text, title text, body text, data jsonb, devices jsonb) config=row_security=off;search_path=public prosrc=9173a3cba5dbe7136203c16997a5b319c83b1e6540d10922e5eb635114bc2a76 acl=checksops EXECUTE;owner EXECUTE
table public.push_outstanding_runs: kind=r rls=true forced=false
table public.push_outstanding_runs column run_date: date notnull=true default=- acl=
table public.push_outstanding_runs column ran_at: timestamp with time zone notnull=true default=28a4dae0461e17af56e979c2095abfbe0bfc45fe9ca8abf3144338a518a1bb8f acl=
table public.push_outstanding_runs column queued: integer notnull=false default=- acl=
table public.push_outstanding_runs constraint push_outstanding_runs_pkey: 777a63b1158682e0c390c212cda87004fe4bcda5527203e8f0e40a325cb5a975 validated=true
table public.push_outstanding_runs index push_outstanding_runs_pkey: cc1f1bb85e3ef1ed6d5da7d072ac5fd86f6c8f865cafba5bf326123d07b69af9
table public.push_outstanding_runs policies: 
table public.push_outstanding_runs triggers: 
table public.push_outstanding_runs acl: 
```

**Expected pre-state (both environments).** `aws_push_outbox_claim(integer)` as SQL 176 left it, the three new
functions and `push_outstanding_runs` absent (SQL 176 and SQL 180 applied):

```
release sql181 v1
function public.aws_push_claim_customer(uuid, uuid): absent
function public.aws_push_outstanding_scan(timestamp with time zone): absent
function public.aws_push_outstanding_daily(): absent
function public.aws_push_outbox_claim(integer): lang=plpgsql vol=v parallel=u secdef=true result=TABLE(outbox_id uuid, kind text, title text, body text, data jsonb, devices jsonb) config=row_security=off;search_path=public prosrc=b7f634d9a3a426d68e4a6f99f94fb5398b35d23ef4d0bd7d9f446287097e6ff6 acl=checksops EXECUTE;owner EXECUTE
table public.push_outstanding_runs: absent
```

That is `576c19eeeb3f73fcbbd61da45c780d7250814c48392c40cab926e3aa0866d7ea` (`releaseStateHash('sql181', { functions: SQL 176's claim })`,
derived from SQL 176's bytes), read back on PostgreSQL 16 by `aws/tests/release-sql181-executor.test.mjs`. Each pin
records its own environment's read; neither value is written into a pin before a run reads it. A pre-state other than
this one is a stop.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present`; `predecessors_applied` (SQL 176 and SQL 180); `functions_owned_by_login`,
`function_results_match` and `function_acl_replaceable` (the four functions, when present);
`created_tables_absent_or_intended` (`push_outstanding_runs`); `definer_can_write_relations` on `device_push_tokens`, `tenant_users`,
`tenants`, `claims`, `check_intake_items`, `check_payees`, `shared_checks` and `claim_settlements`.

Post-conditions: the intended fingerprint; everything else in schema `public` unchanged. The tools roll back
otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: SQL 180 applied in staging first (its own wave 72). The staging executor must carry SQL 181 (executor
   package refresh through the guarded staging executor `deploy` mode, its own reviewed run; the package carries the
   file and the spec). Then `read-live` for `sql181-push-outstanding-reminders`. Expected `already_applied` false,
   `precondition_failures` `[]`, `prerequisites_missing` `[]`, `predecessors` `{ sql176: true, sql180: true }`,
   live `576c19ee…`. Otherwise stop. Record `LIVE_DEFINITION_SHA256` in the staging pin
   (`expected_live_definition_sha256`, owner-approved `authorization`, `execute: true`, wave 73) in a reviewed
   change, `apply`, then `read-live` again.
2. Production: SQL 180 applied in production first. With the owner's OK for that read, the read-only inspect on the
   runner (`node scripts/deployment-guard/production-sql-one-shot.mjs --migration sql181 … --phase inspect`). Expected
   `precondition_failures` `[]`, live `576c19ee…`; otherwise stop. Record `production_inspect`, copy
   `live_definition_sha256` into `expected_live_definition_sha256`, record the staging runs in
   `staging_acceptance`, set an owner-approved `authorization` and `execute: true`, in one reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql181
   --approval-scope sql181 … --phase apply` with the owner's words (authorization phrase `REMIND_OUTSTANDING_FUNDS`).
4. Record the apply and retire the pin (`execute: false`).

Rollback (not part of this pin; a reviewed step of its own if ever needed): a new numbered migration that puts back SQL
176's `aws_push_outbox_claim` body and drops the three new functions and `push_outstanding_runs`.
