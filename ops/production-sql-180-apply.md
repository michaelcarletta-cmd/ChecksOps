# Production SQL 180 (phone notifications lead with the name; an invoice-paid notification)

| key | file | what it does |
|---|---|---|
| `sql180` | `aws/workflows/sql/180_push_notification_names.sql` (sha256 `4de746802479c1f868ab329f8f11aeaad999f3d261cd29eabd5eec6065ec4d11`) | Refuses without `push_outbox`, SQL 176's `aws_push_enqueue(...)`, `aws_push_money_text(bigint)`, `aws_push_actor()` and the five trigger functions it replaces, and every table and column it reads (`55000 sql180_prerequisite_missing`). Then replaces SQL 176's five push trigger functions in place, adds three invoker helpers and the trigger function `aws_push_on_invoice_paid()` with its trigger `aws_push_invoice_paid` on `moov_invoices`. |

**Why.** Owner 2026-12-05: "Can you just have the customer name, Jon Smith? I don't want that subject line or any line
to get dragged out longer than it needs to be. ... if money has been received to your wallet, the subject line should
show the partner's name who sent you money, if an invoice was paid, it should show the business name or customer name
who paid the invoice." Phone notification titles lead with the name (the customer, the partner, the signer or the
sender), kept short.

**What it changes.**
- The five SQL 176 trigger functions `aws_push_on_endorsement_signed()`, `aws_push_on_signer_signed()`,
  `aws_push_on_transfer_status()`, `aws_push_on_check_message()` and `aws_push_on_shared_check_message()`: replaced in
  place with SQL 176's attributes and ACL (plpgsql, VOLATILE, SECURITY DEFINER, `search_path` public, `row_security`
  off; owner EXECUTE only). Only the title, the body and the warning code change; who is notified and when does not.
  SQL 176's five triggers on them are not touched.
- New invoker helpers (`search_path` public, owner EXECUTE only): `aws_push_short_name(text)` (sql, IMMUTABLE),
  `aws_push_insured_from_payee_line(text)` (plpgsql, IMMUTABLE) and `aws_push_check_customer(uuid)` (sql, STABLE).
- New `aws_push_on_invoice_paid()` (plpgsql, VOLATILE, SECURITY DEFINER, `search_path` public, `row_security` off;
  owner EXECUTE only) and its trigger `aws_push_invoice_paid` AFTER INSERT OR UPDATE OF status ON `moov_invoices`.

Not changed: no table, column, constraint, index, policy, RLS setting or grant; SQL 176's outbox, its enqueue,
money-text and actor functions and its triggers; no row written by the apply. The push sender
(`aws/functions/api/push-sender.mjs`) sends whatever title and body the outbox row carries: no Lambda or SPA change is
part of this pin.

**Predecessor.** SQL 176, whose five trigger functions SQL 180 replaces in place. SQL 180 supersedes SQL 176 too, so
after SQL 180, SQL 176 counts as applied only while every other object of its own still matches: its outbox, its other
six functions and its five triggers as SQL 176 renders them and the five trigger functions as SQL 180 renders them
(staging pin `superseded_intended_sha256.sql176`
`5749f338affeeeaf49d6d3779ed5b233e04861b2c6600f782d7fafa6a0dd0dfc`: SQL 176's intended state with the five
replacements, `releaseSupersededIntendedHash`). SQL 176's own intended value
(`79d2a4be31ee8afd23c99730dd612b2aa6d85966a037b46e4f760b970b67c75e`) names SQL 176's text and stops matching by design.
No refuse-after marker is added to SQL 176: re-running SQL 176 after SQL 180 only puts back SQL 176's notification text
until SQL 180 is re-run.

**Status:** applied in staging (wave 72, 2026-12-05, apply run 47526366357); staging acceptance: the staging apply under the owner's run approval ("Proceed with the SQL 180 staging steps"); applied to production (2026-12-05); the production pin is retired (`execute: false`).

**Staging read-live (2026-12-05).** Run 47524338492 (main `34f3d843f`, after executor inspect run 47523765735 and executor
deploy run 47524061104 (executor CodeSha256 `c0L2Jgtz…` -> `Bzz+/atU…`, RevisionId `37483fec…`)), under the owner's words
"Proceed with the SQL 180 staging steps": `already_applied` false, `precondition_failures` `[]`, `prerequisites_missing`
`[]`, predecessors `{ sql176: true }`; SQL 176's five trigger functions as SQL 176 left them, the four new functions and
the trigger absent. Live `9436ee7a5e6ac38de064cc7bc5ee40767d197b2d22986c46be602ffe50af33aa`, equal to the derived pre-state; intended `99228e80…`.
Recorded in the staging pin (`expected_live_definition_sha256`, `execute: true`, wave 72; wave 65 stays SQL 173's, still
pending) under the same words (recorded with wave 72 in `aws/tests/helpers/staging-sql-wave1.mjs`). The staging apply is a
separate run after this pin is merged and the executor is redeployed carrying it. The production pin stays pending.

**Staging executor refreshed and staging apply (2026-12-05).** The staging pin for SQL 180 (wave 72, PR #2206) merged as
`94aaf0b89`. Executor inspect run 47525653004, then deploy run 47525993769 updated the staging guarded SQL executor
(CodeSha256 `Bzz+/atU…` -> `JbtGWi7ieQYjtEUQNW+rD0MLUKS/9XciskCl6oX2QBU=`, RevisionId `efd99f03-e451-4dfc-9b89-7fc461f6edfc`).
Apply run 47526366357 (job 145693693946, main `94aaf0b89`) under the owner's words "Proceed with the SQL 180 staging steps": `result`
applied, `before_hash` `9436ee7a5e6ac38de064cc7bc5ee40767d197b2d22986c46be602ffe50af33aa` (equal to the pinned expected; no
separate read-live ran between the deploy and the apply), `after_hash` `99228e805309ad1be0aed794d52d8b51f9847efe001cabcd60b248e948f1067e`
(the intended hash). Read-live run 47526625495: `already_applied` true, live `99228e80…`, `precondition_failures` `[]`,
`prerequisites_missing` `[]`. There is no separate staging record PR for SQL 180: these staging runs are recorded here and in the
production pin's `staging_acceptance` by the production pin PR.

**Production inspect (2026-12-05).** Read-only `--inspect`
(`node scripts/deployment-guard/sql180-push-notification-names-production-apply.mjs --inspect`) through SSM
`d17e9aed-23a3-432a-adcd-7e6ea3cc8a3d` (AWS-RunShellScript) on `i-0c35557c4e5385406` (under the owner's words "Proceed with the SQL 180
production inspect"; runner started from stopped with no command in progress at 13:55:14Z and stopped again at 13:56:25Z; an earlier send,
SSM `d7cb3b1c-85a8-4fb2-8128-8e7c0c24ab4a`, failed in the shell on its quoting before downloading anything or connecting; two AWS Inspector
SSM documents queued by AWS while the runner was on, `77b4b883-1261-4909-b54c-3ea6fd6d403b` and `4758ad60-0df8-47a4-8bc6-abf4a1d156e9`, were
still in progress when it was stopped), main `94aaf0b89` (tarball sha256 `2e5a05c75f6e1bcd038825b1155e66d623b7f52b9d356a541b2ea18ab45ece40`,
checked by `sha256sum -c` on the runner, `SOURCE_COMMIT` matched, staged by `sql53-temporary-transfer.yml` run 47527491634): `ok` true,
`read_only` true, `source_ok` true, `current_user` `checksops_admin`, `predecessors_applied` true: live
`9436ee7a5e6ac38de064cc7bc5ee40767d197b2d22986c46be602ffe50af33aa` (SQL 176's five trigger functions as SQL 176 left them, owner EXECUTE only;
the four new functions and the trigger absent: the derived pre-state, equal to staging's before its apply), predecessors `{ sql176: true }`,
`definer_writes` `check_intake_items`, `claims`, `check_payees`, `signature_requests`, `tenants` and `shared_checks` ok,
`prerequisites_missing` `[]`, `successors_applied` `[]`, `already_applied` false, `precondition_failures` `[]`, `apply_preconditions_met` false
(no pre-state recorded yet). Production's pre-state equals staging's (read-live run 47524338492 and the staging apply's `before_hash`), so the
staging apply took the transition production will. Recorded in the production pin with the staging apply (run 47526366357) as its staging
acceptance and `execute: true` by the owner-reviewed pin change (the owner's words are quoted in the pin's `authorization`). The owner merges
the pin change; the apply runs only after that merge is on main and staged, under the owner's words for that run (phrase
`NAME_PUSH_NOTIFICATIONS`). Nothing has been written in production.

**Production apply (2026-12-05).** After the pin change (#2208, approved in the owner's words "Proceed with the SQL 180 production pin"
and merged to main as `9108287ee` on the owner's "Merge 2208 when green"), transfer run 47531221582 (`sql53-temporary-transfer.yml`; jobs
package 145708631714, contracts 145708761562 and upload 145708823852, all success) staged main `9108287ee` (the merge of #2208; tarball sha256
`f68d60916b28a3e334705508e52f5b2aaa40a046a2694c296a0886c06d8e36d0`, checked by `sha256sum -c` on the runner before each command; `SOURCE_COMMIT`
matched). The owner's words for the run: "Run the SQL 180 production apply, NAME_PUSH_NOTIFICATIONS" (passed verbatim as the approval
statement, `--approval-scope sql180`, workstream `prod-sql180-push-notification-names-20261205`).

Runner: found stopped, with three AWS-queued SSM documents still listed in progress (`AWS-ConfigureAWSPackage`
`c818207b-399c-4479-860d-88f655635e63`, `AmazonInspector2-ConfigureInspectorSsmPlugin` `77b4b883-1261-4909-b54c-3ea6fd6d403b` and
`AmazonInspector2-ConfigureInspectorSsmPluginLinux` `4758ad60-0df8-47a4-8bc6-abf4a1d156e9`, queued while the runner was on for the production
inspect above and left when it was stopped). The operator stopped and asked; the owner chose "Let them finish first". The runner was started at
14:35:37Z (SSM Online 14:35:53Z); `c818207b` and `4758ad60` ended Success and `77b4b883` ended on the runner Failed (InvalidPlatform), though its
command-level status stayed InProgress (its only target is the runner); the SQL commands were sent from 15:06Z with nothing executing on the
runner. Root volume 28% used (16G, 4.4G used) before the one-shot inspect. It stayed on for the one-shot inspect, the apply and the separate
post-apply inspect, and was stopped at 15:08:05Z (stopped 15:08:37Z).

One-shot `--phase inspect` (SSM `0d67a0e3-7599-4a3c-aca7-2f7ca5477798`, Success, response code 0, 15:06:56Z to 15:07:10Z, run
`47cc1a98-63c5-4ec3-a022-57bca096413b`): steps pin, source, inspect and contracts ok, live `9436ee7a…` (`live_matches_expected` true, `already_applied`
false, `apply_preconditions_met` true, `precondition_failures` `[]`); nothing written. One-shot `--phase apply` (SSM
`e3ec5056-58fd-49a7-b085-6534de0e63ac`, AWS-RunShellScript, 2026-12-05T15:07:19.226Z to 15:07:32.226Z, Success, response code 0, run
`0ad783c7-381e-47f3-84bf-90a084db9c66`, one_use_id `sql180-prod-4127d33e-f895-40df-a652-07124cfc8bf0`): all 11 steps ok; its inspect step read live
`9436ee7a…` (`live_matches_expected` true, `precondition_failures` `[]`); contracts claim-ledger (4/4), tenant-isolation (6/6) and
financial-write-protections (43/43) ok; manifest `ffd8afc2…`; receipt `9436ee7a…` → `99228e805309ad1be0aed794d52d8b51f9847efe001cabcd60b248e948f1067e`
(intended), result `applied`; post-apply inspect `already_applied` true, `precondition_failures` `[]`, predecessors `{ sql176: true }`. A separate
read-only `--inspect` afterwards (SSM `569c5a0d-de52-4a96-92e3-7a684f0ed706`, Success, response code 0, 15:07:59Z to 15:08:03Z): `read_only` true,
`source_ok` true, `pin_execute` true, `already_applied` true, `precondition_failures` `[]`, live `99228e80…` equal to the intended hash, the nine
functions and the trigger `intended`.

**The apply output was not returned whole.** SSM returned only the first 24000 characters of the apply command's stdout, and, unlike SQL 176's
and SQL 179's applies, the command did not also write the one-shot's output to a file on the runner outside the extracted tree, so the tail is
not recoverable (the trap removed the tree when the command exited). Returned whole: top-level `ok` true; every `details` block before
`details.applied` (`run_id`, the 11 steps, `source`, `pre_apply_inspect`, `contract_results`, `manifest_sha256`, `post_apply_inspect` and
`apply_result`, the receipt); and `details.applied` from `date` through `pre_apply_inspect`, cut inside its `contract_results`. The pin's `applied`
takes those printed `details.applied` fields verbatim, and its `contract_results`, `receipt` and `post_apply_inspect` from the printed
`details.contract_results`, `details.apply_result` and `details.post_apply_inspect`, which the one-shot assigns to `applied` unchanged
(`scripts/deployment-guard/lib/production-sql-one-shot.mjs`); `source_staged_by`, the three SSM command ids, `steps`, `manifest_sha256` and
`migration_source_sha256` are added from the same output as for SQL 176 and SQL 179, and the operator's record is appended to `one_shot_note`.
Not observed: the top-level `errors` list, `details.manifest_deleted` and `details.not_observed_by_this_run`. `execute` is false again. Not
verified: no `push_outbox` row was read after the apply and no notification was triggered; the owner had not reported a production acceptance
when this was recorded.

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql180` in
`release-sql-specs.mjs`). Intended `99228e805309ad1be0aed794d52d8b51f9847efe001cabcd60b248e948f1067e`:

```
release sql180 v1
function public.aws_push_short_name(text): lang=sql vol=i parallel=u secdef=false result=text config=search_path=public prosrc=078cd7e7c7ad7ce205bddbbfbf935ba395afe54a2653e0bad0ed32d7c6ca4c65 acl=owner EXECUTE
function public.aws_push_insured_from_payee_line(text): lang=plpgsql vol=i parallel=u secdef=false result=text config=search_path=public prosrc=bffa459d704280cec0960e189937c2dcb1b040f808077a8957f9e72083a9036b acl=owner EXECUTE
function public.aws_push_check_customer(uuid): lang=sql vol=s parallel=u secdef=false result=text config=search_path=public prosrc=31f87e2c55e6c82a54c92e66d8fd8fe382bad2546e74213e12606fa3e77ee97f acl=owner EXECUTE
function public.aws_push_on_endorsement_signed(): lang=plpgsql vol=v parallel=u secdef=true result=trigger config=row_security=off;search_path=public prosrc=16cb02998310a08d40cfdd2ff3dad5953ed3e29567f42e225237a2ab417ec3d2 acl=owner EXECUTE
function public.aws_push_on_signer_signed(): lang=plpgsql vol=v parallel=u secdef=true result=trigger config=row_security=off;search_path=public prosrc=c4706622e638f6a7216ad11632f98f81c1c72741ec68f0829204e9fddb01741f acl=owner EXECUTE
function public.aws_push_on_transfer_status(): lang=plpgsql vol=v parallel=u secdef=true result=trigger config=row_security=off;search_path=public prosrc=576d8328c6c784fed74ecb312a0a858679b198f74cd8e371fb297c51b7da170f acl=owner EXECUTE
function public.aws_push_on_check_message(): lang=plpgsql vol=v parallel=u secdef=true result=trigger config=row_security=off;search_path=public prosrc=8026f87fc320b4f06c1c81d5c2584c0d24b073eb3b1108d97cdd25245eb740d0 acl=owner EXECUTE
function public.aws_push_on_shared_check_message(): lang=plpgsql vol=v parallel=u secdef=true result=trigger config=row_security=off;search_path=public prosrc=333d6acdab018e1abb55c2d0882364cb756bd0499258166aeb0e38c7d067bda0 acl=owner EXECUTE
function public.aws_push_on_invoice_paid(): lang=plpgsql vol=v parallel=u secdef=true result=trigger config=row_security=off;search_path=public prosrc=7e4acb77778fe87a89ae019b01d5ddf4821dde6d5ace3a333bcc1571e40ca4a0 acl=owner EXECUTE
trigger public.moov_invoices aws_push_invoice_paid: enabled=O def=a5e3b838a7b983ae0347c66a6b0f4cec13fe4b8a84613830a990b158fae8300f
```

**Expected pre-state (both environments).** The five trigger functions as SQL 176 left them, the four new functions
and the trigger absent (SQL 176 applied):

```
release sql180 v1
function public.aws_push_short_name(text): absent
function public.aws_push_insured_from_payee_line(text): absent
function public.aws_push_check_customer(uuid): absent
function public.aws_push_on_endorsement_signed(): lang=plpgsql vol=v parallel=u secdef=true result=trigger config=row_security=off;search_path=public prosrc=ea9259b85814b3a2ea6ae6de268e1faf51bcb38f99ed5357894c326547ecf28b acl=owner EXECUTE
function public.aws_push_on_signer_signed(): lang=plpgsql vol=v parallel=u secdef=true result=trigger config=row_security=off;search_path=public prosrc=12f589bd5c88bd83decaa8811afb04c7af9163623a94725b61ba3d10423e3134 acl=owner EXECUTE
function public.aws_push_on_transfer_status(): lang=plpgsql vol=v parallel=u secdef=true result=trigger config=row_security=off;search_path=public prosrc=6d34ac00dcff25e3e18cb114b0ec3166f3d1ad37b77a2f9cf8b9fe0e752536c8 acl=owner EXECUTE
function public.aws_push_on_check_message(): lang=plpgsql vol=v parallel=u secdef=true result=trigger config=row_security=off;search_path=public prosrc=e260a022d2a64e1d1cd0588d03316607a2bbfa8e89c2fa52a5bbd39521588f9d acl=owner EXECUTE
function public.aws_push_on_shared_check_message(): lang=plpgsql vol=v parallel=u secdef=true result=trigger config=row_security=off;search_path=public prosrc=ef3d2b2c233632a27527eec645a4da17ecbc66e117a38e74f2b6ca1e1c463c29 acl=owner EXECUTE
function public.aws_push_on_invoice_paid(): absent
trigger public.moov_invoices aws_push_invoice_paid: absent
```

That is `9436ee7a5e6ac38de064cc7bc5ee40767d197b2d22986c46be602ffe50af33aa` (`releaseStateHash('sql180', { functions: SQL 176's five })`,
derived from SQL 176's bytes), read back on PostgreSQL 16 by `aws/tests/release-sql180-executor.test.mjs`. Each pin
records its own environment's read; neither value is written into a pin before a run reads it. A pre-state other than
this one is a stop.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present`; `predecessors_applied` (SQL 176); `functions_owned_by_login`, `function_results_match` and
`function_acl_replaceable` (the nine functions, when present); `altered_relations_owned_by_login` (`moov_invoices`:
`DROP TRIGGER IF EXISTS` needs the owner); `definer_can_write_relations` on `check_intake_items`, `claims`,
`check_payees`, `signature_requests`, `tenants` and `shared_checks`.

Post-conditions: the intended fingerprint; everything else in schema `public` unchanged. The tools roll back
otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: the staging executor must carry SQL 180 first (executor package refresh through the guarded staging
   executor `deploy` mode, its own reviewed run; the package carries the file and the spec). Then `read-live` for
   `sql180-push-notification-names`. Expected `already_applied` false, `precondition_failures` `[]`,
   `prerequisites_missing` `[]`, `predecessors` `{ sql176: true }`, live `9436ee7a…`. Otherwise stop. Record
   `LIVE_DEFINITION_SHA256` in the staging pin (`expected_live_definition_sha256`, owner-approved `authorization`,
   `execute: true`, wave 72) in a reviewed change, `apply`, then `read-live` again.
2. Production: with the owner's OK for that read, the read-only inspect on the runner
   (`node scripts/deployment-guard/production-sql-one-shot.mjs --migration sql180 … --phase inspect`). Expected
   `precondition_failures` `[]`, live `9436ee7a…`; otherwise stop. Record `production_inspect`, copy
   `live_definition_sha256` into `expected_live_definition_sha256`, record the staging runs in `staging_acceptance`,
   set an owner-approved `authorization` and `execute: true`, in one reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql180
   --approval-scope sql180 … --phase apply` with the owner's words (authorization phrase `NAME_PUSH_NOTIFICATIONS`).
4. Record the apply and retire the pin (`execute: false`).

Rollback (not part of this pin; a reviewed step of its own if ever needed): a new numbered migration that puts back SQL
176's five trigger functions and drops the invoice trigger and the four new functions.
