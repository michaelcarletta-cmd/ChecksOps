# Production SQL 199 (the wallet top-up robots, the database side)

| key | file | what it does |
|---|---|---|
| `sql199` | `aws/workflows/sql/199_wallet_topup.sql` (sha256 `b0f3e1a90e98df3d67ef12e2031d22e00a470435929a0766b109563fba224a37`) | Refuses without a relation, column, function, trigger or role it uses, SQL 196's table and SQL 197's claim included (`55000 sql199_prerequisite_missing`), or when the applying login cannot read the relations its functions read past row security (`55000 sql199_definer_cannot_read`). Then creates `tenant_wallet_topup` and `wallet_topup_pulls` (RLS on, one SELECT policy each, SELECT only for `checksops` and `authenticated`), four functions, and replaces SQL 197's `aws_auto_payouts_claim(timestamptz, integer, uuid[])` in place. |

**Why.** Owner 2026-12-17: "there should be a way to keep money in your wallet but also send an overage to your bank if
you want ... or be able to leave that additional amount in my wallet"; "If a $10,000 check gets deposited, we would want
that $10,000 to be in the wallet by the time the check gets deposited into their account"; "add pull early to part 2";
"Build Part 2". The plan the owner approved: each company turns either robot on itself, once, with a member's
authenticator code; every pull is capped by the company's maximum per transfer and per day
(`tenant_wallet_funding_settings.maximum_single_pull_cents` / `maximum_daily_pull_cents`); the automatic payout of a
check waits while that check's early pull has not landed; a pull the bank refuses or returns turns both robots off for
the company and says why.

**What it changes.**
- `public.tenant_wallet_topup` (new): at most one row per company. `daily_enabled` ("keep the extra in my wallet", the
  daily top-up to the target) and `early_enabled` ("pull early when a check is deposited"), each with who turned it on,
  when and the `financial_stepup_log` row of that turn-on (CHECKs: an enabled robot names all three); `stopped_at` /
  `stopped_reason` when a pull turned both off.
- `public.wallet_topup_pulls` (new): one row per bank-to-wallet pull the job started. `kind` `daily` or `early`, the
  check of an early pull (`ON DELETE SET NULL`), the UTC `business_date` of the run, `amount_cents` (> 0, after the
  company's limits), `status` (`claimed`, `submitted`, `completed`, `failed`, `returned`, `unknown`), the member
  (`acted_as`) and step-up row whose turn-on authorizes it, the Moov transfer id, the last error. One daily pull per
  company and date and one early pull per check, ever (unique partial indexes); an index on `(tenant_id, status)`.
- Both tables: RLS on (not forced), one SELECT policy TO `authenticated`
  (`aws_is_cross_tenant_reader() OR aws_can_access_tenant(tenant_id)`, as SQL 196), every non-owner grant revoked
  (default privileges included), then SELECT only for `checksops` and `authenticated`. No write policy: every write goes
  through the functions below.
- `public.aws_set_wallet_topup(uuid, text, boolean, uuid)` RETURNS jsonb (new; plpgsql, SECURITY DEFINER,
  `search_path = public`, `row_security = off`; EXECUTE `checksops`, `authenticated` and the owner): any member of the
  company (the role ignored, as SQL 196) turns the `daily` or `early` robot on with their own `wallet.topup_authorize`
  step-up of the last 900 seconds (factor `totp`, succeeded, source `app_financial_totp`, a login session recorded, for
  this company: the rules SQL 196 applies to `payout.auto_arm`; a `wallet.fund` or `payout.auto_arm` row does not turn
  this on), or off with none. Turning on clears `stopped_at` / `stopped_reason`. The platform owner can only turn off.
- `public.aws_wallet_topup_claim(uuid, text, uuid, bigint, timestamptz)` RETURNS jsonb (new; EXECUTE `checksops` and
  the owner): the job's take of one pull. Writes nothing and answers `robot_off`, `member_gone` (the member who turned
  the robot on left the company), `no_funding_bank`, `early_check_invalid`, `early_already_pulled`,
  `daily_already_pulled`, `limit_reached` or `nothing_to_pull`; otherwise the amount is capped at
  `maximum_single_pull_cents` and at `maximum_daily_pull_cents` less the company's pulls of the same UTC date that did not
  fail, the row is inserted `claimed` (an early pull also writes a `check_audit_log` row) and the pull id, amount,
  member, step-up row and funding bank account are returned.
- `public.aws_wallet_topup_finish(uuid, text, text, text)` RETURNS jsonb (new; EXECUTE `checksops` and the owner): the
  outcome. `claimed` -> `submitted`, `failed` or `unknown`; `submitted` -> `submitted`, `completed`, `failed` or
  `returned`; `unknown` -> any of those or `unknown`; `completed`, `failed` and `returned` are final. A returned pull,
  and a failed pull that reached Moov (it has a transfer id), turn both robots of the company off with `stopped_reason`
  `pull_returned` or `pull_failed`; a pull that failed before Moov gave it a transfer id was never sent and stops
  nothing.
- `public.aws_wallet_topup_open_pulls(uuid[])` RETURNS TABLE (new; EXECUTE `checksops` and the owner): the claimed,
  submitted or unknown pulls of the listed companies, oldest first.
- `public.aws_auto_payouts_claim(timestamptz, integer, uuid[])`: SQL 197's, replaced in place (same signature, RETURNS
  TABLE result, attributes and ACL: EXECUTE `checksops` and the owner) with one more condition on the rows it takes:
  no early pull of the check is `claimed`, `submitted` or `unknown`. Such a check stays armed and a later run takes it
  once the pull completed, failed or was returned. Everything else is SQL 197's, unchanged.

Not changed: no existing table, column, constraint, policy, grant, trigger or row; SQL 196's other four functions; no row
written by the apply. No Lambda change is part of this step: the top-up job and the API calls are a separate step, and
no robot runs until a member turns one on with a fresh authenticator code.

**Order (both environments).** SQL 197 must be applied in the environment first (this file replaces SQL 197's claim;
the engine refuses SQL 199 unless SQL 197 reads applied). SQL 197 is applied in staging; its production pin is a
separate workstream.

**Predecessors.** SQL 97 and SQL 106 (the step-up log: only the server writes an `app_financial_totp` row, nobody
rewrites one; applied in staging and production) and SQL 197. SQL 199 supersedes SQL 197 and SQL 196 (both define the
claim). After SQL 199, each counts as applied only while every other object of its own still matches (staging pin
`superseded_intended_sha256.sql197` `cea704dcdb0721b02ccfacae30e96df573786e8ce19f00f3aa4f3d1bb9ba57bd` and `superseded_intended_sha256.sql196`
`96ea5a60e0bf73aba5f717db5cf979a75a638fcefce8b581157f15c7cf938928`).

**Status:** applied in staging (wave 91, 2026-12-17, apply run 50149355942); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `dd94f37b-a5bd-46ab-9d4f-37455fb94768`, 2026-12-18) by the owner-approved pin change; applied to production (2026-12-18); the production pin is retired (`execute: false`).

**Staging read-live (2026-12-17).** Run 50132009682 (main `45c99315`, after executor inspect run 50130056442, which read
the live executor `9sPTehax4EKy/GDsAaQOhAW4I82feH0JZ5AF8yXySnM=` without main's package (it adds only
`sql/199_wallet_topup.sql` and supersedes the three release-engine modules, no collisions), and executor deploy run
50130933876, which left it at `Z5lLptpuOXbnegiRdDCz6GkWUQw1h8URonqkSS7QrhM=`, under the owner's "Start SQL 199 staging
read-live" and "Merge 2545 and read-live"): `already_applied` false, `precondition_failures` `[]`,
`prerequisites_missing` `[]`, `predecessors` `{"sql97": true, "sql106": true, "sql197": true}`, `successors_applied`
`[]`, SQL 197's `aws_auto_payouts_claim` in place (state `different` from SQL 199's), the two tables, two policies and
four new functions `absent`. Live `0b2d6b74cce0c400f7c361aa8b0496ce8d5c0839c242618b3f65bae6f3e45094`, equal to the
derived pre-state (below); intended `79cbcb01f1d4d0e16ec3eaec49eaafb9bd6a5c4b76b481876aa43bc4ac3471c3`. Recorded in the
staging pin (`expected_live_definition_sha256`, `execute: true`, wave 91) under the owner's "Yes" to this pin PR
(recorded with wave 91 in `aws/tests/helpers/staging-sql-wave1.mjs`). The staging apply is a separate run after this
pin is merged and the executor is redeployed carrying it. The production pin stays pending; production has not been
read for SQL 199.

**Staging apply (2026-12-17).** After the staging pin change (#2554, merged to main as `4d8f28a6`), read-live run
50146281541 (main `3323bcc8`) read `0b2d6b74…` again (`already_applied` false, `precondition_failures` `[]`), executor
inspect run 50147809661 read the live executor and deploy run 50148667202 deployed main `4d8f28a6` (CodeSha256
`Xsxz2uMMuah/7UplsfljUk1fSgeU83r8KipGY1l4cb8=`). Apply run 50149355942 applied SQL 199 in staging (wave 91, pin commit
`6b4b57ee`) under the owner's "Merge 2554 and apply": receipt result `applied`, before `0b2d6b74…`, after `79cbcb01…`
(the pin's intended). Read-live run 50150158324 (main `4d8f28a6`) then read the intended `79cbcb01…` (`already_applied`
true, `precondition_failures` `[]`). This is the production pin's staging acceptance; production's pre-state is read by
the production inspect. The staging wallet top-up practice run (`ops/wallet-topup-dry-run-schedule.md`) has since read
these tables, and the owner accepted it for the daily robot on 2026-12-18.

**Production inspect (2026-12-18).** Read-only `--inspect`
(`node scripts/deployment-guard/sql199-wallet-topup-production-apply.mjs --inspect`) through SSM
`dd94f37b-a5bd-46ab-9d4f-37455fb94768` (AWS-RunShellScript, 13:53:30Z-13:53:35Z) on `i-0c35557c4e5385406` (under the
owner's "Skip pull early, start production steps"; the runner was started from stopped for it, SSM Online at about
13:53:09Z, and read as stopped again at 13:54:06Z), main `3e253ce8` (tarball sha256
`b67a769897a427115dcbb05eddcc8be7dbba6cec367b548c318515263f753867`, checked by `sha256sum -c` on the runner,
`SOURCE_COMMIT` matched, staged by transfer run 50308970895): exit 0, `ok` true, `read_only` true, `source_ok` true,
`pin_execute` false, connected as `checksops_admin`, `already_applied` false, `missing_dependencies` `[]`,
`prerequisites_missing` `[]`, `predecessors` `{"sql97": true, "sql106": true, "sql197": true}`, `precondition_failures`
`[]`; the two tables, their policies and the four new functions absent, SQL 197's claim in place (`different` from SQL
199's), every relation the definer reads reachable. Live `0b2d6b74cce0c400f7c361aa8b0496ce8d5c0839c242618b3f65bae6f3e45094`,
the derived pre-state and staging's pre-state. The one-shot's `--phase inspect` reads only an execute-authorized pin, so
the pre-pin read is the tool's own `--inspect`, as for SQL 193 to SQL 200. Recorded in the production pin
(`production_inspect`, `expected_live_definition_sha256`, `staging_acceptance`, `execute: true`) by the owner-approved pin
change.

**Production apply (2026-12-18).** After the pin change (#2568, merged to main as `dedcf966` on the owner's "Merge 2568
when green"), transfer run 50312591894 (`sql53-temporary-transfer.yml`) staged main `dedcf966` (tarball sha256
`e4d8c882e769dd55aeb7b0e3652cb5400548087e20692329a51fb072e5a88dd9`, checked by `sha256sum -c` on the runner;
`SOURCE_COMMIT` matched). The owner's words for the run: "Yes", answering "Do you approve the SQL 199 change on the
production database?" (passed verbatim as the approval statement, `--approval-scope sql199`, workstream
`prod-sql199-wallet-topup-20261218`). Runner: started from stopped for the two commands (running and SSM Online at about
14:13:55Z) and stopped afterwards (read as stopped at 14:15:49Z).

One-shot `--phase inspect` (SSM `b0783449-d103-40c8-8ea8-826a177b8168`, 14:14:17Z to 14:14:31Z, Success, EXIT=0, run
`24910de3-f96b-4727-bc38-e35b6d6c9b89`): live `0b2d6b74…` (`live_matches_expected` true, `already_applied` false,
`precondition_failures` `[]`), contracts ok.

One-shot `--phase apply` (SSM `2cc5e984-42d1-4ae0-8a47-0aa19875c9bc`, 2026-12-18T14:14:55Z to 14:15:16Z, Success, EXIT=0, run
`a405d0ac-8ea2-4cc6-82f2-6f11f7cfff42`, one_use_id `sql199-prod-244eabc8-2d65-4ae9-80df-335b51b60215`): all 11 steps ok; its
inspect step read live `0b2d6b74…` (`live_matches_expected` true, `precondition_failures` `[]`); contracts claim-ledger
(4/4), tenant-isolation (6/6) and financial-write-protections (45/45) ok; receipt `0b2d6b74…` →
`79cbcb01f1d4d0e16ec3eaec49eaafb9bd6a5c4b76b481876aa43bc4ac3471c3` (intended), result `applied`; post-apply inspect
`already_applied` true, `precondition_failures` `[]`, `tenant_wallet_topup` (RLS on, 13 columns, one policy) and
`wallet_topup_pulls` (RLS on, 14 columns, one policy), their policies, the four new functions and the replaced claim
intended; unrelated catalog `25068bc9…`; `manifest_sha256` `6c4e4a19…`, `manifest_deleted` true.

Each command printed `sha256sum -c` OK, `SOURCE_COMMIT_OK` and `EXIT=0`, then the one-shot's output gzip-compressed and
base64-encoded, so the SSM output's 24,000-character limit could not cut it. The apply's, decoded, is 36696 bytes of JSON,
sha256 `9959db7a7d7bbebe70110fd1b5ee11407961ccf135271d777f63bf9cae3b53bb` (top-level `ok` true, `errors` `[]`). The pin's
`applied` is `details.applied` unchanged (sha256 `141a6b977901f8612e9416cff2ee7dce07db827d405eea9e63aa25a1a7099e74` of its
compact JSON), with `source_staged_by`, the SSM command ids (inspect `b0783449`, apply `2cc5e984`), `steps`,
`manifest_sha256`, `manifest_deleted`, `migration_source_sha256` and an `operator_note` added. `execute` is false again.
The apply wrote no row. The replaced `aws_auto_payouts_claim` is live; with no `wallet_topup_pulls` row its added
condition holds for every check. Not verified: the owner had not reported a production acceptance when this was recorded.
Nothing in production calls the new functions yet: the wallet top-up job and its API calls (production overlay plan,
planning only) and the Automatic Funding screen are separate changes.

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql199` in
`release-sql-specs.mjs`). Intended `79cbcb01f1d4d0e16ec3eaec49eaafb9bd6a5c4b76b481876aa43bc4ac3471c3`:

```
release sql199 v1
function public.aws_set_wallet_topup(uuid, text, boolean, uuid): lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=row_security=off;search_path=public prosrc=708c7290b4e070c9977435d8d24b3611c41f71fde6c21efbcaef4ed8a60eda66 acl=authenticated EXECUTE;checksops EXECUTE;owner EXECUTE
function public.aws_wallet_topup_claim(uuid, text, uuid, bigint, timestamp with time zone): lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=row_security=off;search_path=public prosrc=98c249b9cceacca054cc963f7b39c0f1266952f80164b72c7ca30473d5df3294 acl=checksops EXECUTE;owner EXECUTE
function public.aws_wallet_topup_finish(uuid, text, text, text): lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=row_security=off;search_path=public prosrc=b9254edfc8e392e288c2761a141c132d0a0172471ca7dee14b28d62fe1f0f6e5 acl=checksops EXECUTE;owner EXECUTE
function public.aws_wallet_topup_open_pulls(uuid[]): lang=sql vol=s parallel=u secdef=true result=TABLE(pull_id uuid, tenant_id uuid, kind text, check_id uuid, amount_cents bigint, status text, moov_transfer_id text, acted_as uuid, created_at timestamp with time zone) config=row_security=off;search_path=public prosrc=2246fcc199aa112ec59998617190bef1b732f6e98ffee6566fce544976f54e5c acl=checksops EXECUTE;owner EXECUTE
function public.aws_auto_payouts_claim(timestamp with time zone, integer, uuid[]): lang=plpgsql vol=v parallel=u secdef=true result=TABLE(check_id uuid, tenant_id uuid, send_key uuid, snapshot jsonb, enabled_by uuid, stepup_log_id uuid, claimed_at timestamp with time zone) config=row_security=off;search_path=public prosrc=86fee6d4e389ff12ff3caa6952051984a045544d511b99d320ac5ce8e6ad79dc acl=checksops EXECUTE;owner EXECUTE
policy public.tenant_wallet_topup aws_select_tenant_wallet_topup: cmd=SELECT permissive=true roles=authenticated qual=c59d102e8d4c01d657b473808a93f48932923975af10092a79d92ee85e88565c with_check=-
policy public.wallet_topup_pulls aws_select_wallet_topup_pulls: cmd=SELECT permissive=true roles=authenticated qual=c59d102e8d4c01d657b473808a93f48932923975af10092a79d92ee85e88565c with_check=-
table public.tenant_wallet_topup: kind=r rls=true forced=false
table public.tenant_wallet_topup column tenant_id: uuid notnull=true default=- acl=
table public.tenant_wallet_topup column daily_enabled: boolean notnull=true default=fcbcf165908dd18a9e49f7ff27810176db8e9f63b4352213741664245224f8aa acl=
table public.tenant_wallet_topup column daily_enabled_by: uuid notnull=false default=- acl=
table public.tenant_wallet_topup column daily_enabled_at: timestamp with time zone notnull=false default=- acl=
table public.tenant_wallet_topup column daily_stepup_log_id: uuid notnull=false default=- acl=
table public.tenant_wallet_topup column early_enabled: boolean notnull=true default=fcbcf165908dd18a9e49f7ff27810176db8e9f63b4352213741664245224f8aa acl=
table public.tenant_wallet_topup column early_enabled_by: uuid notnull=false default=- acl=
table public.tenant_wallet_topup column early_enabled_at: timestamp with time zone notnull=false default=- acl=
table public.tenant_wallet_topup column early_stepup_log_id: uuid notnull=false default=- acl=
table public.tenant_wallet_topup column stopped_at: timestamp with time zone notnull=false default=- acl=
table public.tenant_wallet_topup column stopped_reason: text notnull=false default=- acl=
table public.tenant_wallet_topup column created_at: timestamp with time zone notnull=true default=28a4dae0461e17af56e979c2095abfbe0bfc45fe9ca8abf3144338a518a1bb8f acl=
table public.tenant_wallet_topup column updated_at: timestamp with time zone notnull=true default=28a4dae0461e17af56e979c2095abfbe0bfc45fe9ca8abf3144338a518a1bb8f acl=
table public.tenant_wallet_topup constraint tenant_wallet_topup_daily_authorized: 728d8055a93d8f32bb2f7c2b274222a8af043544d0ee3ddbc599b2a5092832ad validated=true
table public.tenant_wallet_topup constraint tenant_wallet_topup_daily_stepup_log_id_fkey: c6031ce91c4782ef9eaa3426683da1dcbaab66494942a1c0f3b5bc58de96753e validated=true
table public.tenant_wallet_topup constraint tenant_wallet_topup_early_authorized: 897c184deaf3a367b467c3706c44d914e2bc1ab762fee177361928efcdaa8d8e validated=true
table public.tenant_wallet_topup constraint tenant_wallet_topup_early_stepup_log_id_fkey: d055ee322851515e39653ef19b0865bf7309372c2f98d52fa94c38d4b4f15002 validated=true
table public.tenant_wallet_topup constraint tenant_wallet_topup_pkey: 6389a079a1ff3a19fa1944eccdebcfd80d48ea07383c213998d2da88023a52b7 validated=true
table public.tenant_wallet_topup constraint tenant_wallet_topup_tenant_id_fkey: 7f42781354ada4cba94285eec06e82bfbb8e0b7621579554d57f76324d9a067b validated=true
table public.tenant_wallet_topup index tenant_wallet_topup_pkey: c5245625ad7deceecd19fc9f8e28ba81062a3d92b3320162c7edd06c0dbca2a3
table public.tenant_wallet_topup policies: aws_select_tenant_wallet_topup
table public.tenant_wallet_topup triggers: 
table public.tenant_wallet_topup acl: authenticated SELECT;checksops SELECT
table public.wallet_topup_pulls: kind=r rls=true forced=false
table public.wallet_topup_pulls column id: uuid notnull=true default=eea9a3e7c2abe43835e2a6fdf92a7d1e6f145ad6dfbfd243fc5d395e5b390a33 acl=
table public.wallet_topup_pulls column tenant_id: uuid notnull=true default=- acl=
table public.wallet_topup_pulls column kind: text notnull=true default=- acl=
table public.wallet_topup_pulls column check_id: uuid notnull=false default=- acl=
table public.wallet_topup_pulls column business_date: date notnull=true default=- acl=
table public.wallet_topup_pulls column amount_cents: bigint notnull=true default=- acl=
table public.wallet_topup_pulls column status: text notnull=true default=178384e02e2e1c5372457d6f2525f51b172d4f6a9b5888bbe85fa278d7872b13 acl=
table public.wallet_topup_pulls column acted_as: uuid notnull=true default=- acl=
table public.wallet_topup_pulls column stepup_log_id: uuid notnull=true default=- acl=
table public.wallet_topup_pulls column moov_transfer_id: text notnull=false default=- acl=
table public.wallet_topup_pulls column last_error: text notnull=false default=- acl=
table public.wallet_topup_pulls column created_at: timestamp with time zone notnull=true default=28a4dae0461e17af56e979c2095abfbe0bfc45fe9ca8abf3144338a518a1bb8f acl=
table public.wallet_topup_pulls column updated_at: timestamp with time zone notnull=true default=28a4dae0461e17af56e979c2095abfbe0bfc45fe9ca8abf3144338a518a1bb8f acl=
table public.wallet_topup_pulls column finished_at: timestamp with time zone notnull=false default=- acl=
table public.wallet_topup_pulls constraint wallet_topup_pulls_amount_check: d36d7b529d8b2d4d2cd2a3bd820c3649eb670713bee9e33e329b7646fcdf88a2 validated=true
table public.wallet_topup_pulls constraint wallet_topup_pulls_check_id_fkey: 9b45d7ceeddebdb9b190b6d65f25eecd7f733512e119ed619c53c89fadb4a058 validated=true
table public.wallet_topup_pulls constraint wallet_topup_pulls_daily_no_check: be9d46140d908de02f01754fee1e26ecbf9ec19ec92e7806931e584eb4b5402f validated=true
table public.wallet_topup_pulls constraint wallet_topup_pulls_kind_check: f5ad35dcfbb54fbe12f0d7684f5de03314501db33f63089dad93b82c6cbd9b84 validated=true
table public.wallet_topup_pulls constraint wallet_topup_pulls_pkey: 8c8464f42472e42ee190fc91ca8db79b5351d3a4609040516578d229c56f6fa5 validated=true
table public.wallet_topup_pulls constraint wallet_topup_pulls_status_check: c09c1015461c36e1e272eea08aff51250595ed0504d6d9c4041133d9b81d16f1 validated=true
table public.wallet_topup_pulls constraint wallet_topup_pulls_stepup_log_id_fkey: 4f8b28ca091c117daa50179658b7d78efb56c06993338dd650b365b5d29efb24 validated=true
table public.wallet_topup_pulls constraint wallet_topup_pulls_tenant_id_fkey: 7f42781354ada4cba94285eec06e82bfbb8e0b7621579554d57f76324d9a067b validated=true
table public.wallet_topup_pulls index wallet_topup_pulls_daily_once_idx: b625a6afd446a958baae73c30667823511de36b89be072c9788d8eac87ca9298
table public.wallet_topup_pulls index wallet_topup_pulls_early_once_idx: 08ce3ebdb856a872d6d1a0751d4e5cdcc2cf9fc07bc7d2759852f2c766c4a16a
table public.wallet_topup_pulls index wallet_topup_pulls_pkey: e2c47a4047afb707bde1dcd041541b06a7a15ff00d00b8480196a85834194a34
table public.wallet_topup_pulls index wallet_topup_pulls_tenant_status_idx: 8ae6f82fbe64c46e6610590948d98f4eb137fc47127781f1735ab0bf4383b0fd
table public.wallet_topup_pulls policies: aws_select_wallet_topup_pulls
table public.wallet_topup_pulls triggers: 
table public.wallet_topup_pulls acl: authenticated SELECT;checksops SELECT
```

**Expected pre-state (both environments), to be confirmed by each environment's own read.** SQL 197's claim in place,
everything else of the file absent:

```
release sql199 v1
function public.aws_set_wallet_topup(uuid, text, boolean, uuid): absent
function public.aws_wallet_topup_claim(uuid, text, uuid, bigint, timestamp with time zone): absent
function public.aws_wallet_topup_finish(uuid, text, text, text): absent
function public.aws_wallet_topup_open_pulls(uuid[]): absent
function public.aws_auto_payouts_claim(timestamp with time zone, integer, uuid[]): lang=plpgsql vol=v parallel=u secdef=true result=TABLE(check_id uuid, tenant_id uuid, send_key uuid, snapshot jsonb, enabled_by uuid, stepup_log_id uuid, claimed_at timestamp with time zone) config=row_security=off;search_path=public prosrc=9d29a2f923f0ebdd1ff4cec505bc86bbbf0d9b70cc86192c26da42986e1ecc93 acl=checksops EXECUTE;owner EXECUTE
policy public.tenant_wallet_topup aws_select_tenant_wallet_topup: absent
policy public.wallet_topup_pulls aws_select_wallet_topup_pulls: absent
table public.tenant_wallet_topup: absent
table public.wallet_topup_pulls: absent
```

That is `0b2d6b74cce0c400f7c361aa8b0496ce8d5c0839c242618b3f65bae6f3e45094` (`releaseStateHash('sql199', { functions: { claim: SQL 197's claim } })`), read back on
PostgreSQL 16 by `aws/tests/release-sql199-executor.test.mjs`. Each pin records its own environment's read; neither
value is written into a pin before a run reads it. A pre-state other than this one is a stop.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present` (the file's own list); `predecessors_applied` (SQL 97, SQL 106, SQL 197);
`functions_owned_by_login` (the claim), `function_results_match` and `function_acl_replaceable`; the two tables and
policies absent or as intended; `definer_can_write_relations` on `tenants`, `tenant_users`, `financial_stepup_log`,
`tenant_wallet_funding_settings`, `check_auto_payouts`, `check_intake_items`, `checkalt_deposits`,
`check_stakeholders`, `check_audit_log` and `payment_transfers`.

Post-conditions: the intended fingerprint; the tables and functions owned by the login; everything else in schema
`public` unchanged. The tools roll back otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: the staging executor must carry SQL 199 (executor package refresh through the guarded staging executor
   `deploy` mode, its own reviewed run). Then `read-live` for `sql199-wallet-topup`. Expected `already_applied`
   false, `precondition_failures` `[]`, `prerequisites_missing` `[]`, predecessors `{ sql97: true, sql106: true,
   sql197: true }`, live `0b2d6b74…`. Otherwise stop. Record `LIVE_DEFINITION_SHA256` in the staging pin
   (`expected_live_definition_sha256`, owner-approved `authorization`, `execute: true`) in a reviewed change, `apply`,
   then `read-live` again.
2. Production, once SQL 197 is applied there: with the owner's OK for that read, the read-only inspect on the runner
   (`node scripts/deployment-guard/sql199-wallet-topup-production-apply.mjs --inspect`, or the one-shot
   `--phase inspect` once the pin is execute-authorized). Expected `precondition_failures` `[]`, live `0b2d6b74…`;
   otherwise stop. Record `production_inspect`, copy `live_definition_sha256` into `expected_live_definition_sha256`,
   record the staging runs in `staging_acceptance`, set an owner-approved `authorization` and `execute: true`, in one
   reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql199
   --approval-scope sql199 … --phase apply` with the owner's words (authorization phrase `APPLY_WALLET_TOPUP`).
4. Record the apply and retire the pin (`execute: false`).

Rollback (not part of this pin; a reviewed step of its own if ever needed): a new numbered migration that puts SQL 197's
claim back and drops the four functions and the two tables once nothing uses them.
