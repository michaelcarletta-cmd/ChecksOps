# Production SQL 176 (the queue of app push notifications and what fills it)

| key | file | what it does |
|---|---|---|
| `sql176` | `aws/workflows/sql/176_push_notification_outbox.sql` (sha256 `16425f80efb4bc023c97a74ce3c29ccca9e1d96005b0d65ab12a16cbf54ac21d`) | Refuses without SQL 171's `device_push_tokens`, the tables and columns the triggers read (`tenant_users`, `tenants`, `check_intake_items`, `check_endorsements`, `signature_requests`, `signature_signers`, `payment_transfers` with `leg_role` and `is_facilitator_fee`, `check_messages`, `shared_check_messages`, `shared_checks`), `auth.uid()`, `gen_random_uuid()` and the role `checksops` (`55000 sql176_prerequisite_missing`), and when a `push_outbox` table with other columns exists (`55000 sql176_unexpected_table`). Then creates `public.push_outbox`, eleven functions and five AFTER triggers. |

**Why.** Owner 2026-11-19: phone notifications when a signature is received, funds are disbursed or received, the
wallet changes, or a message arrives. SQL 171 keeps the phones (`device_push_tokens`). Owner decisions 2026-12-03:
who, everyone in the company that owns the check or transfer, except the person who did it; what, the text names the
amount and the person or company (shown on the lock screen); when, within about a minute (the sender's schedule), not
from the request itself. This file records each of those moments as one row in a queue, inside the same transaction
as the change itself. Nothing in it sends anything: the sender (a Lambda on a one-minute schedule that sends to Apple)
is a later, separate step through its own guarded path and approval.

**What it changes.**
- `public.push_outbox`: one row per notification and audience (a company, a user, or both): `kind` (`signature`,
  `money`, `wallet`, `message`), title (1 to 120 characters), body (1 to 400), a small `data` object (`check_id`,
  `transfer_id`, ...), the source row and event, and the delivery state (`pending`, `sending`, `sent`, `failed`,
  `no_devices`, `expired`; attempts and counts). Unique `push_outbox_source_key` (source table, source id, event,
  audience): a repeated update never queues the same notification twice. Partial index `push_outbox_due_idx`. ROW LEVEL
  SECURITY on, no policy, no grant to anyone but the owner, whatever the default privileges gave the new table (the
  revoke block is SQL 118's, as SQL 158's and SQL 171's).
- `aws_push_enqueue(text, text, uuid, uuid, uuid, text, text, jsonb, text, uuid, text)` (plpgsql, SECURITY DEFINER,
  `search_path` public, `row_security` off): the one internal insert (`ON CONFLICT ... DO NOTHING`). EXECUTE the owner
  only.
- `aws_push_money_text(bigint)` (sql, IMMUTABLE: `$1,234.56`) and `aws_push_actor()` (plpgsql, STABLE: `auth.uid()` or
  NULL): invoker helpers, EXECUTE the owner only.
- Five SECURITY DEFINER trigger functions (`search_path` public, `row_security` off; EXECUTE the owner only) and their
  AFTER ... FOR EACH ROW triggers. Each catches every error and reports it as a WARNING
  (`sql176_push_enqueue_failed`), so a notification can never fail the change it watches. The person who made the
  change (`auth.uid()`, or the message sender) is left out (`exclude_user_id`).
  - `aws_push_endorsement_signed` on `check_endorsements` (AFTER INSERT OR UPDATE OF status), status becomes `signed`:
    "Endorsement signed" to the check's company (or the uploader when the check has none).
  - `aws_push_signer_signed` on `signature_signers` (AFTER INSERT OR UPDATE OF status), status becomes `signed`:
    "Document signed" to the request's creator and the linked check's company.
  - `aws_push_transfer_status` on `payment_transfers` (AFTER INSERT OR UPDATE OF status), status becomes `completed`,
    `failed` or `returned` on `send_wallet`, `send_bank`, `wallet_funding` and `wallet_withdrawal` legs, never a
    facilitator-fee leg: "Payment sent" / "Payment failed" / "Payment returned" to the sending company, "Payment
    received" to a receiving ChecksOps company (completed only), "Wallet funded" / "Wallet withdrawal completed" (or the
    failed / returned text) for wallet legs.
  - `aws_push_check_message` on `check_messages` (AFTER INSERT), a message that is not deleted: "Message on check #N"
    to the check's company.
  - `aws_push_shared_check_message` on `shared_check_messages` (AFTER INSERT): the same, to every company the check is
    shared between (revoked shares left out).
- The sender's three, SECURITY DEFINER (`search_path` public, `row_security` off), EXECUTE `checksops` (the API login)
  and the owner only:
  - `aws_push_outbox_claim(integer)` returns `TABLE(outbox_id uuid, kind text, title text, body text, data jsonb, devices
    jsonb)`: takes up to `_limit` (1 to 100) due rows, marks them `sending` and returns each with the phones (platform,
    token) of the company's members (and the named user), the excluded user left out. A row with no phone is closed as
    `no_devices`; a row older than one day as `expired`. A row left `sending` for 5 minutes is taken again, at most 3
    attempts in all, then `failed` (`not_finished`).
  - `aws_push_outbox_finish(uuid, integer, integer, text)`: records the outcome (`sent` when any phone was reached; back
    to `pending` when none was, there is an error and attempts are left; otherwise `failed`).
  - `aws_push_remove_tokens(text[])`: removes phone tokens Apple reported as no longer valid (at most 500 per call).

Not changed: no existing function, column, constraint, index, policy, RLS setting or grant; no row written by the
apply. The definer functions read `device_push_tokens`, `tenant_users`, `tenants`, `check_intake_items`,
`signature_requests` and `shared_checks` and delete from `device_push_tokens` as their owner, past RLS. No API, Lambda
or SPA change is part of this pin.

**Predecessor.** SQL 171 (`device_push_tokens`; applied to production on 2026-11-19, pin retired), whose table the
claim reads and `aws_push_remove_tokens` deletes from. SQL 176 replaces, supersedes and refuses after nothing; nothing
names it.

**Status:** applied in staging (wave 68, 2026-12-03, apply run 47102815772); staging acceptance: the staging apply under the owner's run approval ("run the SQL 176 staging apply"); applied to production (2026-12-03); the production pin is retired (`execute: false`). The sender (the Lambda that delivers the queued notifications to Apple) is not built yet: a later, separate guarded step.

**Staging read-live (2026-12-03).** Run 47025002804 (main `51a76803e`, after executor inspect run 47024105088 and executor
deploy run 47024557448 (executor CodeSha256 `xKi2IQne…` -> `17aV2jcf…`, RevisionId `8d4ae879…`)), under the owner's words
"update the staging executor for SQL 176": `already_applied` false, `precondition_failures` `[]`, `prerequisites_missing`
`[]`, predecessors `{ sql171: true }`; the table, the eleven functions and the five triggers absent. Live
`dafeadedd32f6cf48d289aec3bc99a9b0455766fbe1c8fb206d3b9b60383756f`, equal to the derived pre-state; intended `79d2a4be…`.
Recorded in the staging pin (`expected_live_definition_sha256`, `execute: true`, wave 68; wave 65 stays SQL 173's, still
pending) under the owner's words "run the SQL 176 staging apply" (recorded with wave 68 in
`aws/tests/helpers/staging-sql-wave1.mjs`). The staging apply is a separate run after this pin is merged and the executor
is redeployed carrying it, on those words. The production pin stays pending.

**Staging executor refreshed and staging apply (2026-12-03).** The staging pin for SQL 176 (wave 68, PR #2148) merged as
`7cedf5183`. Executor inspect run 47097178740, then deploy run 47097764473 updated the staging guarded SQL executor
(CodeSha256 `17aV2jcf…` -> `zuGz6MqPIq7eTwC4xV69Cja4x1ShN1aoDA8wobdKh6s=`, RevisionId `19e9506a-1c0c-4c36-b52b-64c31c0de3f6`).
Read-live run 47098321252 failed `UNRELATED_MUTATION` only because the staging database was stopped by its night schedule
(`aws/staging/db-night-schedule.yaml`); once it was `available`, it was re-run once with the same inputs as read-live run
47102197981: `pin_executable` true, `apply_preconditions_met` true, `matches_pinned_expected` true, live
`dafeadedd32f6cf48d289aec3bc99a9b0455766fbe1c8fb206d3b9b60383756f`.
Apply run 47102815772 (job 144240703664, main `7cedf5183`) under the owner's words "run the SQL 176 staging apply": `result` applied,
`before_hash` `dafeadedd32f6cf48d289aec3bc99a9b0455766fbe1c8fb206d3b9b60383756f`, `after_hash`
`79d2a4be31ee8afd23c99730dd612b2aa6d85966a037b46e4f760b970b67c75e` (the intended hash). Read-live run 47103302786: `already_applied` true,
live `79d2a4be…`, `precondition_failures` `[]`. There is no separate staging record PR for SQL 176: these staging runs are recorded here and
in the production pin's `staging_acceptance` by the production pin PR.

**Production inspect (2026-12-03).** Read-only `--inspect`
(`node scripts/deployment-guard/sql176-push-notification-outbox-production-apply.mjs --inspect`) through SSM
`8b709132-d370-4138-bc6e-a95775766652` (AWS-RunShellScript) on `i-0c35557c4e5385406` (under the owner's words "the SQL 176 production
inspect"; runner started from stopped with no command in progress at 18:37:28Z and stopped again at 18:38:33Z), main `e0a870d1b` (tarball sha256
`145ea4060d1228192c1c50a11d935fe33e3cf467580a3a469042870f8dd254b9`, checked by `sha256sum -c` on the runner, `SOURCE_COMMIT` matched,
staged by `sql53-temporary-transfer.yml` run 47175608117): `ok` true, `read_only` true, `source_ok` true, `current_user` `checksops_admin`,
`predecessors_applied` true: live `dafeadedd32f6cf48d289aec3bc99a9b0455766fbe1c8fb206d3b9b60383756f` (the table, the eleven functions and
the five triggers absent: the derived pre-state, equal to staging's before its apply), predecessors `{ sql171: true }`, `prerequisites_missing`
`[]`, `successors_applied` `[]`, `definer_writes` `device_push_tokens`, `tenant_users`, `tenants`, `check_intake_items`, `signature_requests` and
`shared_checks` ok, `already_applied` false, `precondition_failures` `[]`, `apply_preconditions_met` false (no pre-state recorded yet).
Production's pre-state equals staging's (read-live runs 47025002804 and 47102197981 and the staging apply's `before_hash`), so the staging
apply took the transition production will. Recorded in the production pin with the staging apply (run 47102815772) as its staging acceptance
and `execute: true` by the owner-reviewed pin change (the owner's words are quoted in the pin's `authorization`). The owner merges the pin
change; the apply runs only after that merge is on main and staged, under the owner's words for that run (phrase
`QUEUE_PUSH_NOTIFICATIONS`). Nothing has been written in production.

**Production apply (2026-12-03).** After the pin change (#2159, approved in the owner's words "I approve the SQL 176 production apply" and
merged to main as `e6843607f` on the owner's "Merge 2159"), transfer run 47178865333 (`sql53-temporary-transfer.yml`; jobs package
144512206877, contracts 144512721632 and upload 144513186193, all success) staged main `e6843607f` (the merge of #2159; tarball sha256
`bbb34aed010943e41f050fac22610c568228aafa0a25f88157b00796453dc48f`, checked by `sha256sum -c` on the runner before each command; `SOURCE_COMMIT`
matched). The owner's words for the run: "Run the SQL 176 production apply, QUEUE_PUSH_NOTIFICATIONS" (passed verbatim as the approval
statement, `--approval-scope sql176`, workstream `prod-sql176-push-notification-outbox-20261203`).

Runner: found stopped, but two AWS Inspector SSM documents (`AmazonInspector2-ConfigureInspectorSsmPlugin` `03d6de14-0477-43d1-875c-60290eb28b43` and
`AmazonInspector2-ConfigureInspectorSsmPluginLinux` `835d665b-4817-469e-8561-0b305569dd34`), queued by AWS at 18:38Z while the runner was on for the
production inspect above, were still listed in progress. The operator stopped and asked; the owner chose to let them finish first. The runner was
started at 18:59:01Z; `835d665b` ended Failed on the runner and `03d6de14` ended on the runner with Failed (InvalidPlatform), though its
command-level status stayed InProgress until it expired; on the owner's "go ahead" the SQL commands were sent with no other command running on the
runner. The runner stayed on for the one-shot inspect, the apply, the post-apply inspect and the output reads, and was stopped at 19:12:13Z
(stopped 19:12:44Z). Root volume 39% used before each command, 41% after the last.

One-shot `--phase inspect` (SSM `a0d0321f-6626-4dd7-bab1-a2d1437bb109`, Success, response code 0, 19:10:57Z to 19:11:08Z, run
`85dc637e-5b06-4087-b696-9a78521573c1`): steps pin, source, inspect and contracts ok, live `dafeaded…` (`live_matches_expected` true, `already_applied`
false, `apply_preconditions_met` true, `precondition_failures` `[]`); nothing written. One-shot `--phase apply` (SSM
`d9476ad4-0f1e-4b83-afb0-b15ea99891b6`, AWS-RunShellScript, 2026-12-03T19:11:22.316Z to 19:11:35.316Z, Success, response code 0, run
`5820d57a-db06-4a72-9934-58afa470666f`, one_use_id `sql176-prod-48ffc7f9-ff40-48d4-8d67-82bb6fd9fa09`): all 11 steps ok; its inspect step read live
`dafeaded…` (`live_matches_expected` true, `precondition_failures` `[]`); contracts claim-ledger, tenant-isolation and financial-write-protections ok;
manifest `79f9948e…`; receipt `dafeaded…` → `79d2a4be31ee8afd23c99730dd612b2aa6d85966a037b46e4f760b970b67c75e` (intended), result `applied`; post-apply
inspect `already_applied` true, `precondition_failures` `[]`, `push_outbox`, the eleven functions and the five triggers `intended`, EXECUTE the owner only
on the helpers and trigger functions and `checksops` and the owner on the three sender functions, predecessors `{ sql171: true }`. A separate read-only
`--inspect` afterwards (SSM `3bdf343f-6ba0-4dec-b548-f4d455e38282`, Success, response code 0, 19:12:03Z to 19:12:07Z): `ok` true, `read_only` true,
`source_ok` true, `pin_execute` true, `already_applied` true, `precondition_failures` `[]`, live `79d2a4be…` equal to the intended hash, all 17 objects
`intended`.

**The apply output is recorded whole.** SSM returned only the first 24000 characters of the apply command's stdout, but the command wrote the
one-shot's whole output to `/var/tmp/sql176-prod-apply-1796325081.out` on the runner (outside the extracted tree) and printed its size and sha256
(42694 bytes, `20bd76654fab4388a4554c448811fac59c79e7ff85cebd770ddd00688ace94a0`); it was read back in three read-only SSM commands
(`76e0220a-8f81-4c6f-ae58-af8ffc0c7894`, `d314533b-9dd5-4fa0-b77a-80b822e55102`, `9af4edee-88b0-4753-8a3e-b40b099da403`), and the joined copy has the same size
and sha256. Top-level `ok` true, `errors` `[]`, `manifest_deleted` true. The `details.applied` block is recorded in the pin's `applied` unchanged (plus
`source_staged_by`, the three SSM command ids, `steps`, `manifest_sha256` and `migration_source_sha256` from the same output, and the operator's
record appended to `one_shot_note`) and in `production_evidence`; `execute` is false again. Not verified: no row of `push_outbox` was read and no
notification was queued or sent after the apply; the owner had not reported a production acceptance when this was recorded. Nothing reaches a phone
until the sender runs: queued rows wait, and expire after one day.

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql176` in
`release-sql-specs.mjs`). Intended `79d2a4be31ee8afd23c99730dd612b2aa6d85966a037b46e4f760b970b67c75e`:

```
release sql176 v1
function public.aws_push_enqueue(text, text, uuid, uuid, uuid, text, text, jsonb, text, uuid, text): lang=plpgsql vol=v parallel=u secdef=true result=void config=row_security=off;search_path=public prosrc=288eb4a695b95199a354c942e8d6fbc786801face3862b1cc79b83fe18a34895 acl=owner EXECUTE
function public.aws_push_money_text(bigint): lang=sql vol=i parallel=u secdef=false result=text config=search_path=public prosrc=e6fb9157fb7861debd9b36ffc946fcac70a5ca952e6d12b28f89c5a117417b47 acl=owner EXECUTE
function public.aws_push_actor(): lang=plpgsql vol=s parallel=u secdef=false result=uuid config=search_path=public prosrc=cb7b98ac179022be342be461cc459622523716faa668af886907d4a36aaece4f acl=owner EXECUTE
function public.aws_push_on_endorsement_signed(): lang=plpgsql vol=v parallel=u secdef=true result=trigger config=row_security=off;search_path=public prosrc=ea9259b85814b3a2ea6ae6de268e1faf51bcb38f99ed5357894c326547ecf28b acl=owner EXECUTE
function public.aws_push_on_signer_signed(): lang=plpgsql vol=v parallel=u secdef=true result=trigger config=row_security=off;search_path=public prosrc=12f589bd5c88bd83decaa8811afb04c7af9163623a94725b61ba3d10423e3134 acl=owner EXECUTE
function public.aws_push_on_transfer_status(): lang=plpgsql vol=v parallel=u secdef=true result=trigger config=row_security=off;search_path=public prosrc=6d34ac00dcff25e3e18cb114b0ec3166f3d1ad37b77a2f9cf8b9fe0e752536c8 acl=owner EXECUTE
function public.aws_push_on_check_message(): lang=plpgsql vol=v parallel=u secdef=true result=trigger config=row_security=off;search_path=public prosrc=e260a022d2a64e1d1cd0588d03316607a2bbfa8e89c2fa52a5bbd39521588f9d acl=owner EXECUTE
function public.aws_push_on_shared_check_message(): lang=plpgsql vol=v parallel=u secdef=true result=trigger config=row_security=off;search_path=public prosrc=ef3d2b2c233632a27527eec645a4da17ecbc66e117a38e74f2b6ca1e1c463c29 acl=owner EXECUTE
function public.aws_push_outbox_claim(integer): lang=plpgsql vol=v parallel=u secdef=true result=TABLE(outbox_id uuid, kind text, title text, body text, data jsonb, devices jsonb) config=row_security=off;search_path=public prosrc=b7f634d9a3a426d68e4a6f99f94fb5398b35d23ef4d0bd7d9f446287097e6ff6 acl=checksops EXECUTE;owner EXECUTE
function public.aws_push_outbox_finish(uuid, integer, integer, text): lang=plpgsql vol=v parallel=u secdef=true result=text config=row_security=off;search_path=public prosrc=7c8f0bb65629d0596a07199b979c641252f2b0dea5c1a9443c49bc28ca5fce1f acl=checksops EXECUTE;owner EXECUTE
function public.aws_push_remove_tokens(text[]): lang=plpgsql vol=v parallel=u secdef=true result=integer config=row_security=off;search_path=public prosrc=23ca475744067b2cb1da8f27d8065344dd9358606a1232cb47afaf3c81926bc0 acl=checksops EXECUTE;owner EXECUTE
table public.push_outbox: kind=r rls=true forced=false
table public.push_outbox column id: uuid notnull=true default=eea9a3e7c2abe43835e2a6fdf92a7d1e6f145ad6dfbfd243fc5d395e5b390a33 acl=
table public.push_outbox column kind: text notnull=true default=- acl=
table public.push_outbox column audience: text notnull=true default=- acl=
table public.push_outbox column tenant_id: uuid notnull=false default=- acl=
table public.push_outbox column user_id: uuid notnull=false default=- acl=
table public.push_outbox column exclude_user_id: uuid notnull=false default=- acl=
table public.push_outbox column title: text notnull=true default=- acl=
table public.push_outbox column body: text notnull=true default=- acl=
table public.push_outbox column data: jsonb notnull=true default=8001f2ba79d7ee0ed7c18f82705408c75c1e6f9ac6859477febdad7f5599c099 acl=
table public.push_outbox column source_table: text notnull=true default=- acl=
table public.push_outbox column source_id: uuid notnull=true default=- acl=
table public.push_outbox column source_event: text notnull=true default=- acl=
table public.push_outbox column status: text notnull=true default=a89df8d14a00b7bd2ead7e86414dcd5232bff306786856171b38584e153bb73f acl=
table public.push_outbox column attempts: integer notnull=true default=5feceb66ffc86f38d952786c6d696c79c2dbc239dd4e91b46729d73a27fb57e9 acl=
table public.push_outbox column sent_count: integer notnull=true default=5feceb66ffc86f38d952786c6d696c79c2dbc239dd4e91b46729d73a27fb57e9 acl=
table public.push_outbox column failed_count: integer notnull=true default=5feceb66ffc86f38d952786c6d696c79c2dbc239dd4e91b46729d73a27fb57e9 acl=
table public.push_outbox column last_error: text notnull=false default=- acl=
table public.push_outbox column created_at: timestamp with time zone notnull=true default=28a4dae0461e17af56e979c2095abfbe0bfc45fe9ca8abf3144338a518a1bb8f acl=
table public.push_outbox column claimed_at: timestamp with time zone notnull=false default=- acl=
table public.push_outbox column finished_at: timestamp with time zone notnull=false default=- acl=
table public.push_outbox constraint push_outbox_body_len: 796bb604660c81f7502e4ed9e27831ce8c57971b4bba1dee5da0c8511deee1a2 validated=true
table public.push_outbox constraint push_outbox_has_audience: a071e1786ee90f909929690f55282433965b5751d4bf2832ed028a3119d75e1e validated=true
table public.push_outbox constraint push_outbox_kind: ceb83761f9b5ef7ea67390247250229d93b683d0ae644a32e02097b3a69756ab validated=true
table public.push_outbox constraint push_outbox_pkey: 8c8464f42472e42ee190fc91ca8db79b5351d3a4609040516578d229c56f6fa5 validated=true
table public.push_outbox constraint push_outbox_source_key: 927e95fc676ea22557b5f2f018a36635dcd1090c5dc16e93efec2d6539e8a9a5 validated=true
table public.push_outbox constraint push_outbox_status: 8c9f96e7a5ab285ad767b1bad4c4302f6ddf52d0ec57a7e9658e89da723047f2 validated=true
table public.push_outbox constraint push_outbox_title_len: 07077409c005fcbe01c66005c656c508b755f2bd9632ddf43f065aecd1b813a4 validated=true
table public.push_outbox index push_outbox_due_idx: 38dde4492fa36d11298df19edc59483f2a964d66f7da54a0bb25cf652cadd591
table public.push_outbox index push_outbox_pkey: 0d3f9065f874e1daa90f8adef32d8bb756bdec906ec8fa97a15437eeb557e5e8
table public.push_outbox index push_outbox_source_key: 86032f070ab63d8fe5965c9cd67c2db9cae97bb47ae9f30d04a8d60d0816b125
table public.push_outbox policies: 
table public.push_outbox triggers: 
table public.push_outbox acl: 
trigger public.check_endorsements aws_push_endorsement_signed: enabled=O def=8218b31bef63806d2c033226039f7610734b129a0bd633f48d1d1d2415412425
trigger public.signature_signers aws_push_signer_signed: enabled=O def=5cacee929fdb02da23568b16cab1d3bc0dcc1c98ce805538c6fae9f99c634ab1
trigger public.payment_transfers aws_push_transfer_status: enabled=O def=49730d32cf6fe2cccc92264eaa691804faed9d22bca6c906eece91fb3c47ee7f
trigger public.check_messages aws_push_check_message: enabled=O def=7e61d93e9935dc9525db0f04af3a3a2f40891674779e6b4d9cbce8c4f68f1660
trigger public.shared_check_messages aws_push_shared_check_message: enabled=O def=3b11f169db0d217d56b2a48ecbb567ff9984637d891d6390a3352a773110f8b4
```

**Expected pre-state (both environments).** Everything SQL 176 creates absent (SQL 171 applied):

```
release sql176 v1
function public.aws_push_enqueue(text, text, uuid, uuid, uuid, text, text, jsonb, text, uuid, text): absent
function public.aws_push_money_text(bigint): absent
function public.aws_push_actor(): absent
function public.aws_push_on_endorsement_signed(): absent
function public.aws_push_on_signer_signed(): absent
function public.aws_push_on_transfer_status(): absent
function public.aws_push_on_check_message(): absent
function public.aws_push_on_shared_check_message(): absent
function public.aws_push_outbox_claim(integer): absent
function public.aws_push_outbox_finish(uuid, integer, integer, text): absent
function public.aws_push_remove_tokens(text[]): absent
table public.push_outbox: absent
trigger public.check_endorsements aws_push_endorsement_signed: absent
trigger public.signature_signers aws_push_signer_signed: absent
trigger public.payment_transfers aws_push_transfer_status: absent
trigger public.check_messages aws_push_check_message: absent
trigger public.shared_check_messages aws_push_shared_check_message: absent
```

That is `dafeadedd32f6cf48d289aec3bc99a9b0455766fbe1c8fb206d3b9b60383756f` (`releaseStateHash('sql176', {})`), read back on PostgreSQL 16 by
`aws/tests/release-sql176-executor.test.mjs`. Each pin records its own environment's read; neither value is written
into a pin before a run reads it. A pre-state other than this one is a stop.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present`; `predecessors_applied` (SQL 171); `functions_owned_by_login`, `function_results_match` and
`function_acl_replaceable` (the eleven functions, when present); `created_tables_absent_or_intended` (`push_outbox`);
`altered_relations_owned_by_login` (`check_endorsements`, `signature_signers`, `payment_transfers`, `check_messages`,
`shared_check_messages`: `DROP TRIGGER IF EXISTS` needs the owner); `definer_can_write_relations` on
`device_push_tokens`, `tenant_users`, `tenants`, `check_intake_items`, `signature_requests` and `shared_checks`.

Post-conditions: the intended fingerprint; the functions and the table owned by the login; everything else in schema
`public` unchanged. The tools roll back otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: the staging executor must carry SQL 176 first (executor package refresh through the guarded staging
   executor `deploy` mode, its own reviewed run; the package carries the file and the spec). Then `read-live` for
   `sql176-push-notification-outbox`. Expected `already_applied` false, `precondition_failures` `[]`,
   `prerequisites_missing` `[]`, `predecessors` `{ sql171: true }`, live `dafeaded…`. Otherwise stop. Record
   `LIVE_DEFINITION_SHA256` in the staging pin (`expected_live_definition_sha256`, owner-approved `authorization`,
   `execute: true`, wave 68) in a reviewed change, `apply`, then `read-live` again.
2. Production: with the owner's OK for that read, the tool's own read-only inspect on the runner
   (`node scripts/deployment-guard/sql176-push-notification-outbox-production-apply.mjs --inspect`; the one-shot's
   `--phase inspect` refuses at its pin step while the pin is `execute: false`). Expected
   `precondition_failures` `[]`, live `dafeaded…`; otherwise stop. Record `production_inspect`, copy
   `live_definition_sha256` into `expected_live_definition_sha256`, record the staging runs in `staging_acceptance`,
   set an owner-approved `authorization` and `execute: true`, in one reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql176
   --approval-scope sql176 … --phase apply` with the owner's words (authorization phrase `QUEUE_PUSH_NOTIFICATIONS`).
4. Record the apply and retire the pin (`execute: false`).
5. Then the sender (the Lambda that claims, sends to Apple and finishes), through its own guarded path and approval.
   Until it runs, rows only accumulate and expire after a day.

Rollback (not part of this pin; a reviewed step of its own if ever needed): a new numbered migration that drops the
five triggers, the eleven functions and the table.
