# Production SQL 206 (fewer automatic endorsement reminders)

| key | file | what it does |
|---|---|---|
| `sql206` | `aws/workflows/sql/206_endorsement_fewer_reminders.sql` (sha256 `962e2c66b829d6da2a1dec965216548782d525fab981526c96681d4fdd030892`) | Refuses without a table or column the functions use, either function or role `checksops` (`55000 sql206_prerequisite_missing`). Then replaces `aws_endorsement_reminders_claim(timestamptz, integer)` (SQL 194's) and `aws_endorsement_reminder_finish(uuid, boolean, text)` (SQL 193's) in place. |

**Why.** Owner 2026-12-21: "Emails from checksops still appear to be going to spam", then "send fewer reminders", to an
offer of days 1, 3, 7 and 14. The reminder job emails every unsigned payee every day, up to 30 emails.

**What it changes.** Same signatures, results, attributes and grants (EXECUTE `checksops` and the owner).

- `aws_endorsement_reminders_claim`: only the due rule.

  | emails sent so far | wait since the last one | reminder goes out |
  |---|---|---|
  | 1 (the request itself) | 20 hours | day 1 |
  | 2 | 44 hours | day 3 |
  | 3 | 92 hours | day 7 |
  | 4 | 164 hours | day 14 |
  | 5 or more | | none |

  Each wait is 4 hours short of whole days, as SQL 193's 20 hours, so a run a little earlier than the last one does not
  lose a day. The job runs in the morning: a request sent in the afternoon is not yet 20 hours old the next morning, so
  its days count from the morning after.
- `aws_endorsement_reminder_finish`: `escalation_needed` after the 5th email instead of the 30th; the audit text says
  "Automatic reminder" instead of "Daily reminder".

A manual resend counts as an email and restarts the wait, as today, and still works after the automatic reminders stop.
A failed send also counts, as today.

**Payees already waiting.** One who already had 5 or more emails gets no further automatic reminder and **no
`escalation_needed` row**: that row is written with a reminder, and none is sent. Follow up by phone or resend.

Not changed: any table, column, constraint, policy, RLS setting, table grant, trigger or row; SQL 194's
`aws_endorsement_reminder_messages`; the job (`aws/functions/api/endorsement-reminder-sender.mjs`), its schedule
(`ops/endorsement-reminders-schedule.md`) and its on/off flag. Several payees sharing one email address still get one
email each, since each has its own signing link.

**Predecessors.** SQL 194 and SQL 193 (both applied in staging and production); SQL 206 supersedes both. After SQL 206,
SQL 194 counts as applied only while its columns, CHECKs, policy and messages function still match (staging pin
`superseded_intended_sha256.sql194` `a374a519935283b91548854c054806caeeefcf06436ac495803eaa60b51d4e96`), and SQL 193
while both functions are SQL 206's (`superseded_intended_sha256.sql193`
`31036854e4346998fcf5f90ca574b77232a0ef7977adb4a882728755660d8924`).

**Status:** not applied anywhere. Staging pin and production pin pending (`execute: false`).

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql206` in
`release-sql-specs.mjs`). Intended `c51739581e5b5af804adda1a94b6fedaca626257bc0d67499457cfc5d32271b4`:

```
release sql206 v1
function public.aws_endorsement_reminders_claim(timestamp with time zone, integer): lang=plpgsql vol=v parallel=u secdef=true result=TABLE(endorsement_id uuid, check_id uuid, tenant_id uuid, payee_name text, contact_email text, token text, reminder_number integer, check_number text, carrier_name text, amount numeric, branding jsonb) config=row_security=off;search_path=public prosrc=ceda65d91c5518f9cbf612ea06b248ffb0736182f11334840409d3b0216d9917 acl=checksops EXECUTE;owner EXECUTE
function public.aws_endorsement_reminder_finish(uuid, boolean, text): lang=plpgsql vol=v parallel=u secdef=true result=text config=row_security=off;search_path=public prosrc=048d1c86d66d3b4b1aaa34d5effab9cbf7a7f8f41c2480090f7a0413f61e0327 acl=checksops EXECUTE;owner EXECUTE
```

**Expected pre-state (both environments), to be confirmed by each environment's own read.** SQL 194's claim and SQL
193's finish function in place:

```
release sql206 v1
function public.aws_endorsement_reminders_claim(timestamp with time zone, integer): lang=plpgsql vol=v parallel=u secdef=true result=TABLE(endorsement_id uuid, check_id uuid, tenant_id uuid, payee_name text, contact_email text, token text, reminder_number integer, check_number text, carrier_name text, amount numeric, branding jsonb) config=row_security=off;search_path=public prosrc=9185587cf86eadb1dce71fd9d376494477cfc0eba00f0198cb26ed925cd7a740 acl=checksops EXECUTE;owner EXECUTE
function public.aws_endorsement_reminder_finish(uuid, boolean, text): lang=plpgsql vol=v parallel=u secdef=true result=text config=row_security=off;search_path=public prosrc=8674f8bac3d6228d5ec1cb9b59878fdb6c2919ae453a8a2129a59efbb1b01936 acl=checksops EXECUTE;owner EXECUTE
```

That is `785b1f72b536886ba42b15da290118c2d0825a34b46bfca43a890935e02ebfc7`, read back on PostgreSQL 16 by
`aws/tests/release-sql206-executor.test.mjs`. Each pin records its own environment's read; neither value is written into a
pin before a run reads it. A pre-state other than this one is a stop.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present`; `predecessors_applied` (SQL 194 and SQL 193); `functions_owned_by_login`,
`function_results_match` and `function_acl_replaceable`; `definer_can_write_relations` on `check_endorsements`,
`check_intake_items`, `endorsement_audit_log`, `check_audit_log`, `tenants` and `tenant_email_settings`.

Post-conditions: the intended fingerprint; the functions owned by the login; everything else in schema `public`
unchanged. The tools roll back otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: the staging executor must carry SQL 206 (executor package refresh through the guarded staging executor
   `deploy` mode, its own reviewed run). Then `read-live` for `sql206-endorsement-fewer-reminders`. Expected
   `already_applied` false, `precondition_failures` `[]`, `prerequisites_missing` `[]`, live `785b1f72…`. Otherwise
   stop. Record `LIVE_DEFINITION_SHA256` in the staging pin (`expected_live_definition_sha256`, owner-approved
   `authorization`, `execute: true`) in a reviewed change, `apply`, then `read-live` again.
2. Production: the read-only inspect on the runner (`node
   scripts/deployment-guard/sql206-endorsement-fewer-reminders-production-apply.mjs --inspect`). Expected
   `precondition_failures` `[]`, live `785b1f72…`; otherwise stop. Record `production_inspect`, copy
   `live_definition_sha256` into `expected_live_definition_sha256`, record the staging runs in `staging_acceptance`,
   set an owner-approved `authorization` and `execute: true`, in one reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql206
   --approval-scope sql206 … --phase apply` with the owner's words (authorization phrase
   `APPLY_ENDORSEMENT_FEWER_REMINDERS`).
4. Record the apply and retire the pin (`execute: false`).

Rollback (not part of this pin; a reviewed step of its own if ever needed): a new numbered migration that puts SQL 194's
claim and SQL 193's finish function back (daily, up to 30 emails).
