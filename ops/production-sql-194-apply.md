# Production SQL 194 (review fees, per-check link days and an edited endorsement email)

| key | file | what it does |
|---|---|---|
| `sql194` | `aws/workflows/sql/194_review_fees_link_days_email_message.sql` (sha256 `6feabd61d86921e21af407a1aeda2cbdbc237feb8fce957f12f4ba50a2051358`) | Refuses without a table or column it reads, SQL 193's claim, or role `checksops` or `authenticated` (`55000 sql194_prerequisite_missing`). Then adds the fee, link-days and message columns with their CHECKs and column grants, the member UPDATE policy on `check_stakeholders`, replaces SQL 193's claim in place and creates `aws_endorsement_reminder_messages(uuid[])`. |

**Why.** Owner 2026-12-14, for the review stage: "Add stakeholders in this stage. Add the % or flat fee that stakeholder
would received here", "Add email for payees", "Edit expiration days here"; for endorsing: "Emails automatically send every
24 hours. IF an email needs to be edited, the users can edit them and resend sooner than 24 hours"; then "I want all of
these built". The owner chose: a stakeholder's fee pre-fills its payout at disbursement (still editable there), and the
edited message is kept on the endorsement and used for manual resends and the daily reminders (SQL 193).

**What it changes.**
- Columns, nullable, no default (every existing row behaves as today), each with column UPDATE for `checksops` and
  `authenticated`:
  - `check_stakeholders.fee_type` (`percent` or `flat`), `fee_percent numeric(7,4)` (0-100), `fee_amount numeric(12,2)`
    (0 or more); `check_stakeholders_fee_consistent`: no fee, or exactly the value its type names.
  - `check_intake_items.endorsement_link_days integer` (1-365; null means 30 days).
  - `check_endorsements.email_message text` (at most 2000 characters; null means the standard email).
- Policy `aws_member_update_check_stakeholders` (UPDATE, `authenticated`, permissive): a member of the link's tenant, the
  rows SQL 79's member DELETE policy covers. Only the three fee columns are updatable (SQL 77 granted no UPDATE).
- `public.aws_endorsement_reminders_claim(timestamp with time zone, integer)`: SQL 193's, replaced in place (same
  signature, result, attributes and grant). Each reminder now keeps the link working for the check's
  `endorsement_link_days`, else 30 days.
- `public.aws_endorsement_reminder_messages(uuid[])` (new; sql, STABLE, SECURITY DEFINER, `search_path = public`,
  `row_security = off`, EXECUTE `checksops` and the owner): the message of each given endorsement that has one.

Not changed: any other table, column, constraint, policy, RLS setting, table grant or trigger; SQL 193's
`aws_endorsement_reminder_finish`; no row written by the apply. Nothing writes the new columns until the API and SPA
changes that use them are deployed, each through its own reviewed step.

**Predecessor.** SQL 193 (applied in staging and production 2026-12-14); SQL 194 supersedes it. After SQL 194, SQL 193
counts as applied only while its `aws_endorsement_reminder_finish` still matches (staging pin
`superseded_intended_sha256.sql193` `4b6275d56ec5afa115908405f8ca0508c25b52be3f96578b18027dba687c282b`).

**Status:** applied in staging (wave 86, 2026-12-14, apply run 49415249428); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `229a25e2-873b-458c-af1f-03f051ab0878`, 2026-12-14) by the owner-approved pin change; applied to production (2026-12-14); the production pin is retired (`execute: false`).

**Staging read-live (2026-12-14).** Run 49408982343 (main `a0a7227b`, after executor inspect run 49407427429, which read
the live executor `/hCO+lsbutGzLMgrym9/JninCSBXbPvYYZ3DmdDPgfQ=` without main's package (it adds only
`sql/194_review_fees_link_days_email_message.sql` and supersedes the three release-engine modules, no collisions), and
executor deploy run 49408208423, which left it at `LVV0EXwUvrr3JrMzpVVyzXlXZOYRmqK7FfV1MMXlbyI=`), under the owner's
"Start the SQL 194 staging read-live" and "Merge 2391 first, then run the staging deploy": `already_applied` false,
`precondition_failures` `[]`, `prerequisites_missing` `[]`, `predecessors` `{"sql193": true}`, SQL 193's claim in place,
every other object absent. Live `5195b0cd56a24f3f6ab81f13a3022fbe9234cd1fba5ea4590f154efadc8e5e38`, equal to the derived pre-state (below); intended
`116cf42a3d29e09c72d3eb6bd58a86b1e05122fdc7132fd2660812aaeeaa1e8f`. Recorded in the staging pin
(`expected_live_definition_sha256`, `execute: true`, wave 86) under the owner's "Yes" to opening this pin with the
staging apply after it merges (recorded with wave 86 in `aws/tests/helpers/staging-sql-wave1.mjs`). The staging apply is
a separate run after this pin is merged and the executor is redeployed carrying it. The production pin stays pending;
production has not been read for SQL 194.

**Staging apply (2026-12-14).** After the staging pin change (#2403, merged to main as `8d910a10`), executor inspect run
49413635251 read the live executor `LVV0EXwUvrr3JrMzpVVyzXlXZOYRmqK7FfV1MMXlbyI=` without the new pin (it supersedes only
`lib/sql-executor-auth.mjs`) and deploy run 49414372860 deployed main `8d910a10` (CodeSha256
`tOpwJieaiaTJxi9hV1uR4CqbzTupz5cTCu27J7dFSTw=`). Apply run 49415249428 applied SQL 194 in staging (wave 86), under the
owner's "Y yes" to merging the pin, redeploying the executor and running the staging apply: receipt result `applied`, before
`5195b0cd…`, after `116cf42a…` (the pin's intended). Read-live run 49415833574 (main `8d910a10`) then read the intended
`116cf42a…` (`already_applied` true, `precondition_failures` `[]`). This is the production pin's staging acceptance;
production's pre-state is read by the production inspect.

**Production inspect (2026-12-14).** Read-only `--inspect`
(`node scripts/deployment-guard/sql194-review-fees-link-days-email-message-production-apply.mjs --inspect`) through SSM
`229a25e2-873b-458c-af1f-03f051ab0878` (AWS-RunShellScript, 23:14:23Z-23:14:29Z) on `i-0c35557c4e5385406` (under the
owner's "Run the production inspect"; the runner was started from stopped for it at 23:14:01Z and read as stopped again at
23:14:56Z), main `8d910a10` (tarball sha256 `23e7220f03834afa37770f47e48d7e6fe942a667b0d6a2e925551df59aa69e46`, checked by
`sha256sum -c` on the runner, `SOURCE_COMMIT` matched, staged by transfer run 49416614084): `ok` true, `read_only` true,
`source_ok` true, `pin_execute` false, connected as `checksops_admin`, `already_applied` false, `missing_dependencies` `[]`,
`prerequisites_missing` `[]`, predecessors `{"sql193": true}`, `precondition_failures` `[]`; SQL 193's claim in place, the
new function, the policy, the five columns and the six CHECKs absent, the four definer relations writable. Live
`5195b0cd56a24f3f6ab81f13a3022fbe9234cd1fba5ea4590f154efadc8e5e38`, the derived pre-state and staging's pre-state.
An earlier attempt through `production-sql-one-shot.mjs --phase inspect` (SSM `5d241dca-ae10-4cff-b89e-693612cee25f`, runner
started 23:12:33Z and stopped 23:13:28Z) was refused at its pin step with `GUARD_APPLY_FORBIDDEN` (execute false) before
connecting: the one-shot reads only an execute-authorized pin, so the pre-pin read is the tool's own `--inspect` (step 2
below), as for SQL 193. Recorded in the production pin (`production_inspect`, `expected_live_definition_sha256`,
`staging_acceptance`, `execute: true`) by the owner-approved pin change ("Yes" to opening the production pin PR).

**Production apply (2026-12-14).** After the pin change (#2404, merged to main as `6fd8ef45` on the owner's "Merge 2404
when green"), transfer run 49420285671 (`sql53-temporary-transfer.yml`) staged main `6fd8ef45` (tarball sha256
`2543fb4eeb448d90092f46253206027e0f7b3b213378e8b4826792f7b9de3596`, checked by `sha256sum -c` on the runner before the
command; `SOURCE_COMMIT` matched). The owner's words for the run: "Yes", the reply to "Should I run the SQL 194 production
apply now?" (passed verbatim as the approval statement, `--approval-scope sql194`, workstream
`prod-sql194-review-fees-link-days-email-message-20261214`). Runner: stopped since 23:14:56Z, started for the run (start
23:33:58Z, SSM Online 23:34:11Z), stopped afterwards (stop initiated 23:34:48Z, read as stopped by 23:35:15Z).

One-shot `--phase apply` (SSM `87af0216-532c-4b8f-b899-6bbac557da0d`, AWS-RunShellScript, 2026-12-14T23:34:21Z to
23:34:37Z, Success, exit 0, run `4ca4e876-cab2-4755-8d15-c3efcf014402`, one_use_id
`sql194-prod-e407c134-188c-492b-bba9-374d84235fd4`): all 11 steps ok; its inspect step read live `5195b0cd…`
(`live_matches_expected` true, `precondition_failures` `[]`, predecessor `sql193` applied); contracts claim-ledger (4/4),
tenant-isolation (6/6) and financial-write-protections (43/43) ok; receipt `5195b0cd…` →
`116cf42a3d29e09c72d3eb6bd58a86b1e05122fdc7132fd2660812aaeeaa1e8f` (intended), result `applied`; post-apply inspect
`already_applied` true, `precondition_failures` `[]`, both functions, the five columns, the six CHECKs and the policy
intended (EXECUTE `checksops` and the owner). No separate `--phase inspect` command ran before it (the run's own inspect
step is read-only and runs before anything is written), and no separate read-only `--inspect` was run afterwards.

The command wrote the whole output to `/var/tmp/sql194-apply-20261214T233421Z.json` on the runner (32538 bytes, sha256
`ab3f1a9f5c1c9944a11e656957ece693573ccfc8d90cfc4fc084ae920986d3fd`) and printed a summary with `details.applied`. The
whole file was read back by the read-only SSM `22e2eb3a-81a3-4918-bab6-b7df0095e0bc` (stat, sha256sum and `gzip | base64`
only; the runner was started for it, SSM Online 23:40:07Z, and stopped again, read as stopped by 23:40:36Z), decoded to the
same size and sha256 (top-level `ok` true, `errors` `[]`, `manifest_deleted` true). The pin's `applied` is
`details.applied` unchanged, with `source_staged_by`, the two SSM command ids, `steps`, `manifest_sha256`,
`manifest_deleted`, `migration_source_sha256` and an `operator_note` added. `execute` is false again. Not verified: the
code that uses the new columns (#2401 and #2402) is not deployed; the owner had not reported a production acceptance when
this was recorded.

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql194` in
`release-sql-specs.mjs`). Intended `116cf42a3d29e09c72d3eb6bd58a86b1e05122fdc7132fd2660812aaeeaa1e8f`:

```
release sql194 v1
function public.aws_endorsement_reminders_claim(timestamp with time zone, integer): lang=plpgsql vol=v parallel=u secdef=true result=TABLE(endorsement_id uuid, check_id uuid, tenant_id uuid, payee_name text, contact_email text, token text, reminder_number integer, check_number text, carrier_name text, amount numeric, branding jsonb) config=row_security=off;search_path=public prosrc=9185587cf86eadb1dce71fd9d376494477cfc0eba00f0198cb26ed925cd7a740 acl=checksops EXECUTE;owner EXECUTE
function public.aws_endorsement_reminder_messages(uuid[]): lang=sql vol=s parallel=u secdef=true result=TABLE(endorsement_id uuid, email_message text) config=row_security=off;search_path=public prosrc=97b579eaa058632bcc58fb1d3fcc769eda33c21c230ec662e37409b58ededb64 acl=checksops EXECUTE;owner EXECUTE
policy public.check_stakeholders aws_member_update_check_stakeholders: cmd=UPDATE permissive=true roles=authenticated qual=1310788b76674320fe5eda27c8ec9ac804133fe1591e575c04ebf5bc4f854a3d with_check=1310788b76674320fe5eda27c8ec9ac804133fe1591e575c04ebf5bc4f854a3d
column public.check_stakeholders.fee_type: text notnull=false default=- acl=authenticated UPDATE;checksops UPDATE
column public.check_stakeholders.fee_percent: numeric(7,4) notnull=false default=- acl=authenticated UPDATE;checksops UPDATE
column public.check_stakeholders.fee_amount: numeric(12,2) notnull=false default=- acl=authenticated UPDATE;checksops UPDATE
column public.check_intake_items.endorsement_link_days: integer notnull=false default=- acl=authenticated UPDATE;checksops UPDATE
column public.check_endorsements.email_message: text notnull=false default=- acl=authenticated UPDATE;checksops UPDATE
constraint public.check_stakeholders check_stakeholders_fee_type_check: 3753a0ef6f001d4f3639ca95078ff215ea90e2d8fc48c8271350627a03c9b96e validated=true
constraint public.check_stakeholders check_stakeholders_fee_percent_check: 8a05d8c33ca69a7e9de301d72463d501d8cc1828d1c59674fb99f9277f25210b validated=true
constraint public.check_stakeholders check_stakeholders_fee_amount_check: e52620a3546865cffa422a253b492ca62026b9574c87bc676cbd6ba75cf552ef validated=true
constraint public.check_stakeholders check_stakeholders_fee_consistent: 9d227cbb9ad175b19369d5d82ce1243c3d2a5de9442197c5300f928726bbf70e validated=true
constraint public.check_intake_items check_intake_items_endorsement_link_days_check: b43189cec0e5448ae59e328e2591bfee31b9117283a0a2348bb030554a88d89e validated=true
constraint public.check_endorsements check_endorsements_email_message_check: 7b0e8dc66df863709a563f5d0729e350cc2857e0628f45f8c51239b32049234e validated=true
```

**Expected pre-state (both environments), to be confirmed by each environment's own read.** SQL 193's claim in place,
every other object absent:

```
release sql194 v1
function public.aws_endorsement_reminders_claim(timestamp with time zone, integer): lang=plpgsql vol=v parallel=u secdef=true result=TABLE(endorsement_id uuid, check_id uuid, tenant_id uuid, payee_name text, contact_email text, token text, reminder_number integer, check_number text, carrier_name text, amount numeric, branding jsonb) config=row_security=off;search_path=public prosrc=30d293c5278ab7815894259e46e877830dc12a8baf2d32f5db74bf6a938da8eb acl=checksops EXECUTE;owner EXECUTE
function public.aws_endorsement_reminder_messages(uuid[]): absent
policy public.check_stakeholders aws_member_update_check_stakeholders: absent
column public.check_stakeholders.fee_type: absent
column public.check_stakeholders.fee_percent: absent
column public.check_stakeholders.fee_amount: absent
column public.check_intake_items.endorsement_link_days: absent
column public.check_endorsements.email_message: absent
constraint public.check_stakeholders check_stakeholders_fee_type_check: absent
constraint public.check_stakeholders check_stakeholders_fee_percent_check: absent
constraint public.check_stakeholders check_stakeholders_fee_amount_check: absent
constraint public.check_stakeholders check_stakeholders_fee_consistent: absent
constraint public.check_intake_items check_intake_items_endorsement_link_days_check: absent
constraint public.check_endorsements check_endorsements_email_message_check: absent
```

That is `5195b0cd56a24f3f6ab81f13a3022fbe9234cd1fba5ea4590f154efadc8e5e38` (`releaseStateHash('sql194', { functions:
SQL 193's claim })`), read back on PostgreSQL 16 by `aws/tests/release-sql194-executor.test.mjs`. Each pin records its own
environment's read; neither value is written into a pin before a run reads it. A pre-state other than this one is a stop.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present` (the tables, columns, policy helpers and roles of the prerequisite list, and SQL 193's claim);
`predecessors_applied` (SQL 193); `altered_relations_owned_by_login` (`check_stakeholders`, `check_intake_items`,
`check_endorsements`); `functions_owned_by_login`, `function_results_match` and `function_acl_replaceable`;
`added_columns_absent_or_intended`; `definer_can_write_relations` on `check_endorsements`, `check_intake_items`,
`tenants` and `tenant_email_settings`.

Post-conditions: the intended fingerprint; both functions owned by the login; everything else in schema `public`
unchanged. The tools roll back otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: the staging executor must carry SQL 194 (executor package refresh through the guarded staging executor
   `deploy` mode, its own reviewed run). Then `read-live` for `sql194-review-fees-link-days-email-message`. Expected
   `already_applied` false, `precondition_failures` `[]`, `prerequisites_missing` `[]`, live `5195b0cd…`. Otherwise
   stop. Record `LIVE_DEFINITION_SHA256` in the staging pin (`expected_live_definition_sha256`, owner-approved
   `authorization`, `execute: true`) in a reviewed change, `apply`, then `read-live` again.
2. Production: with the owner's OK for that read, the read-only inspect on the runner
   (`node scripts/deployment-guard/sql194-review-fees-link-days-email-message-production-apply.mjs --inspect`; the
   one-shot's `--phase inspect` refuses a pin with `execute: false`). Expected
   `precondition_failures` `[]`, live `5195b0cd…`; otherwise stop. Record `production_inspect`, copy
   `live_definition_sha256` into `expected_live_definition_sha256`, record the staging runs in `staging_acceptance`,
   set an owner-approved `authorization` and `execute: true`, in one reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql194
   --approval-scope sql194 … --phase apply` with the owner's words (authorization phrase
   `APPLY_REVIEW_FEES_LINK_DAYS_EMAIL_MESSAGE`).
4. Record the apply and retire the pin (`execute: false`).

Rollback (not part of this pin; a reviewed step of its own if ever needed): a new numbered migration that drops the
policy and the new function, puts SQL 193's claim back, and drops the columns once nothing uses them.
