# Production SQL 178 (partners on an active share post to the shared check thread)

| key | file | what it does |
|---|---|---|
| `sql178` | `aws/workflows/sql/178_partner_shared_check_messages.sql` (sha256 `3e7137747504cdbe4278346fb16ff52d84e7ca29704abd14d4fac9884b9274c5`) | Refuses without `public.shared_check_messages` (with `check_id`, `sender_user_id`, `sender_tenant_id` as uuid, RLS on), `public.shared_checks` (with `check_id`, `source_tenant_id`, `target_tenant_id`, `revoked_at`), `auth.uid()`, `public.aws_can_write_tenant(uuid)` or the role `authenticated` (`55000 sql178_prerequisite_missing`), and when a policy named `aws_partner_insert_shared_check_messages` exists that is not a permissive `FOR INSERT TO authenticated` policy (`55000 sql178_unexpected_policy`). Then (re)creates that policy with its comment. |

**Why.** Owner 2026-12-04: "partners shared on a check cannot send a message . it says new row violates row-level
security policy for table "shared_check_messages"". The API (`aws/functions/api/write-app-metadata.mjs`,
`executeSharedCheckMessages`) already admits a member of the check's company or of a company on an unrevoked share, and
derives `sender_user_id` and `sender_tenant_id` itself. But the only write policy on the table,
`aws_write_shared_check_messages` (`aws/rls/sql/24_complete_write_policies.sql`: `FOR ALL` on
`aws_can_write_check(check_id)`), admits only the check's own company since SQL 90, so the partner's row was refused.
The Supabase-era policy that allowed partner posts was dropped with every dump policy (`aws/rls/sql/13`).

**What it changes.**
- `aws_partner_insert_shared_check_messages` on `public.shared_check_messages`: PERMISSIVE, `FOR INSERT TO
  authenticated`, WITH CHECK `sender_user_id = auth.uid()` AND `aws_can_write_tenant(sender_tenant_id)` (the caller is a
  member of that company; SQL 90's membership-only form) AND an unrevoked `shared_checks` row for the check names
  `sender_tenant_id` as its source or target. The comment the file sets is part of the fingerprint.

Not changed: `aws_write_shared_check_messages` (UPDATE and DELETE stay owner-only), `aws_select_shared_check_messages`,
`aws_can_write_check`; no function, table, column, constraint, index, trigger, RLS setting or grant; no row written by
the apply. No API, Lambda or SPA change is part of this pin. SQL 176's push trigger on the table then queues
notifications for partner messages too.

**Predecessor.** None. `aws_can_write_tenant(uuid)` is a prerequisite (SQL 90's membership-only form, applied to
production; SQL 101 supersedes SQL 90's fingerprint). SQL 178 supersedes, replaces and refuses after nothing; nothing
names it.

**Status:** applied in staging (wave 70, 2026-12-04, apply run 47348466917); staging acceptance: the staging apply under the owner's run approval ("SQL 178 staging apply"); applied to production (2026-12-04); the production pin is retired (`execute: false`).

**Staging read-live (2026-12-04).** Run 47343411748 (main `89ea3fc85`, after executor inspect run 47342178677 and executor
deploy run 47342720785 (executor CodeSha256 `ICPbbOLF…` -> `Zb0LyoT7…`, RevisionId `6da2ac8e…`)), under the owner's words
"SQL 178 staging work": `already_applied` false, `precondition_failures` `[]`, `prerequisites_missing` `[]`, predecessors
`{}`, counts `shared_check_messages_rls_enabled` 1 and `shared_check_messages_sender_columns_uuid` 1; the policy absent.
Live `2b528319daa5001c6cd56f179bcce73590d72ef074f9f5c7510951d649c737bd`, equal to the derived pre-state; intended `5e8c5a26…`.
Recorded in the staging pin (`expected_live_definition_sha256`, `execute: true`, wave 70; wave 65 stays SQL 173's, still
pending; recorded with wave 70 in `aws/tests/helpers/staging-sql-wave1.mjs`). The staging pin's `commit` and the
production pin's `staging_pin_commit` name the commit that last authored the file (`fe13b896`). The staging apply is a
separate run after this pin is merged and the executor is redeployed carrying it, on the owner's words for that run. The
production pin stays pending.

**Staging executor refreshed and staging apply (2026-12-04).** The staging pin for SQL 178 (wave 70, PR #2178) merged as
`a9aabd207`. Executor inspect run 47347334706, then deploy run 47347903877 updated the staging guarded SQL executor
(CodeSha256 `Zb0LyoT7…` -> `nkfQTYpL2ouf4gcwf/392n0aqTwVumJ5Hzew0b2hdNs=`, RevisionId `ce9fbc67-02f9-493a-9907-040268967841`).
Apply run 47348466917 (job 145094301382, main `a9aabd207`) under the owner's words "SQL 178 staging apply": `result` applied,
`before_hash` `2b528319daa5001c6cd56f179bcce73590d72ef074f9f5c7510951d649c737bd` (equal to the pinned expected; no separate
read-live ran between the deploy and the apply), `after_hash` `5e8c5a267b0d6291a5efd38d47cb17803289f55dd6426425b59d39c3ffabe17f`
(the intended hash). Read-live run 47349082491: `already_applied` true, live `5e8c5a26…`, `precondition_failures` `[]`, the
policy intended and its comment present, predecessors `{}`. There is no separate staging record PR for SQL 178: these staging
runs are recorded here and in the production pin's `staging_acceptance` by the production pin PR.

**Production inspect (2026-12-04).** Read-only `--inspect`
(`node scripts/deployment-guard/sql178-partner-shared-check-messages-production-apply.mjs --inspect`) through SSM
`0e4f5679-e0fa-46ac-b462-85e75ea25c2f` (AWS-RunShellScript) on `i-0c35557c4e5385406` (under the owner's words "run the SQL 178 production
inspect"; runner started from stopped with no command in progress at 14:04:33Z and stopped again at 14:05:30Z), main `a9aabd207` (tarball sha256
`661e1eeaf30ad80d06f21c4c1ccfd44c0d6b7ea5e1dc14fae4826f3449c1b275`, checked by `sha256sum -c` on the runner, `SOURCE_COMMIT` matched, the
migration file's sha256 equal to `source_sha256`, staged by `sql53-temporary-transfer.yml` run 47349809914): `ok` true, `read_only` true,
`source_ok` true, `current_user` `checksops_admin`, `predecessors_applied` true: live
`2b528319daa5001c6cd56f179bcce73590d72ef074f9f5c7510951d649c737bd` (the policy absent: the derived pre-state, equal to staging's before its
apply), predecessors `{}`, counts `shared_check_messages_rls_enabled` 1 and `shared_check_messages_sender_columns_uuid` 1,
`prerequisites_missing` `[]`, `successors_applied` `[]`, `already_applied` false, `precondition_failures` `[]`, `apply_preconditions_met`
false (no pre-state recorded yet). Production's pre-state equals staging's (read-live run 47343411748 and the staging apply's `before_hash`),
so the staging apply took the transition production will. Recorded in the production pin with the staging apply (run 47348466917) as its
staging acceptance and `execute: true` by the owner-reviewed pin change (the owner's words are quoted in the pin's `authorization`). The
owner merges the pin change; the apply runs only after that merge is on main and staged, under the owner's words for that run (phrase
`ALLOW_PARTNER_MESSAGES`). Nothing has been written in production.

**Production apply (2026-12-04).** After the pin change (#2179, approved in the owner's words "open the SQL 178 production pin PR" and
merged to main as `1b952b96f` on the owner's "Merge 2179 when green"), transfer run 47356661705 (`sql53-temporary-transfer.yml`; jobs package
145122907356, contracts 145123143458 and upload 145123271350, all success) staged main `1b952b96f` (the merge of #2179; tarball sha256
`5a60387760099d0fba3fb65a85890459e42704a6181d01c06a2ccc1a8a9b09bf`, checked by `sha256sum -c` on the runner before each command; `SOURCE_COMMIT`
matched). The owner's words for the run: "Run the SQL 178 production apply, ALLOW_PARTNER_MESSAGES" (passed verbatim as the approval
statement, `--approval-scope sql178`, workstream `prod-sql178-partner-shared-check-messages-20261204`).

Runner: found stopped with no command in progress; started (LaunchTime 14:43:17Z; SSM Online and a `df`, SSM `9ce2b8d1-32b1-4661-a3bb-184f6a314fc8`,
at 14:43:33Z). Root volume 39% used (16G, 6.2G used) before the SQL commands. The start script was run a second time by mistake while the
runner was already running: it again found no command in progress, its start request changed nothing, and it ran a second `df` (SSM
`25c26a85-efd5-4f6a-911f-5fc8d96e17ca`, 14:43:44Z). The runner stayed on for the one-shot inspect, the apply and the post-apply inspect, and
was stopped at 14:44:48Z (stopped 14:45:19Z).

One-shot `--phase inspect` (SSM `7007eb5d-8ca7-4b5e-858d-88dc8cf94485`, Success, response code 0, 14:43:59Z to 14:44:13Z, run
`14bf03af-388a-40a6-81e4-39ef07afc9d1`): steps pin, source, inspect and contracts ok, live `2b528319…` (`live_matches_expected` true, `already_applied`
false, `apply_preconditions_met` true, `precondition_failures` `[]`); nothing written. One-shot `--phase apply` (SSM
`5142dba7-8082-4d7c-9828-9dd0300b447f`, AWS-RunShellScript, 2026-12-04T14:44:22.078Z to 14:44:35.078Z, Success, response code 0, run
`28eca934-11e2-42f7-9a46-e270ddc3e7d6`, one_use_id `sql178-prod-e0b292b9-5b54-4a8d-b471-e86697f656f2`): all 11 steps ok; its inspect step read live
`2b528319…` (`live_matches_expected` true, `precondition_failures` `[]`); contracts claim-ledger (4/4), tenant-isolation (6/6) and
financial-write-protections (43/43) ok; manifest `56bd0295…`; receipt `2b528319…` → `5e8c5a267b0d6291a5efd38d47cb17803289f55dd6426425b59d39c3ffabe17f`
(intended), result `applied`; post-apply inspect `already_applied` true, `precondition_failures` `[]`, the policy `aws_partner_insert_shared_check_messages`
on `shared_check_messages` `intended` and its comment present, predecessors `{}`. A separate read-only `--inspect` afterwards (SSM
`a76f9f6c-cfb7-4520-8950-d946c675eb44`, Success, response code 0, 14:44:41Z to 14:44:45Z): `ok` true, `read_only` true, `source_ok` true,
`pin_execute` true, `already_applied` true, `precondition_failures` `[]`, live `5e8c5a26…` equal to the intended hash, the policy `intended`.

**The apply output is recorded whole.** The apply command's stdout came back whole from SSM (19890 characters, under the 24000-character
limit); the command also wrote the one-shot's whole output to `/var/tmp/sql178-prod-apply-1796395462.out` on the runner and printed its size
and sha256 (19328 bytes, `7eaf3aa960fc6446b21b46eabfdd8f15599593053f08c36147f4a245e98eca1f`), and the JSON part of the returned stdout has the
same sha256. Top-level `ok` true, `errors` `[]`, `manifest_deleted` true. The `details.applied` block is recorded in the pin's `applied` unchanged
(plus `source_staged_by`, the three SSM command ids, `steps`, `manifest_sha256` and `migration_source_sha256` from the same output, and the
operator's record appended to `one_shot_note`) and in `production_evidence`; `execute` is false again. Not verified: no row of
`shared_check_messages` was read or written after the apply and no partner post through the app was observed; the owner had not reported a
production acceptance when this was recorded.

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql178` in
`release-sql-specs.mjs`, `render.policy_comments`). Intended `5e8c5a267b0d6291a5efd38d47cb17803289f55dd6426425b59d39c3ffabe17f`:

```
release sql178 v1
policy public.shared_check_messages aws_partner_insert_shared_check_messages: cmd=INSERT permissive=true roles=authenticated qual=- with_check=1fac108a423ff5812e2e6612af97f019ddc726b0be1de9e0d335377d9f92ecb0 comment=fee32909a1df888dc27ca5f0a6e007390edf3d0febf0c1d2ba12b7f8ef46e541
```

**Expected pre-state (both environments).** The policy absent:

```
release sql178 v1
policy public.shared_check_messages aws_partner_insert_shared_check_messages: absent
```

That is `2b528319daa5001c6cd56f179bcce73590d72ef074f9f5c7510951d649c737bd` (`releaseStateHash('sql178', {})`), read back on PostgreSQL 16 by
`aws/tests/release-sql178-executor.test.mjs`. Each pin records its own environment's read; neither value is written
into a pin before a run reads it. A pre-state other than this one is a stop.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present`; the counts `shared_check_messages_rls_enabled` and `shared_check_messages_sender_columns_uuid`
(each exactly 1); `altered_relations_owned_by_login` (`shared_check_messages`: `CREATE POLICY` needs the owner). A
policy of the name with another definition is another pre-state than the recorded one, so the apply refuses it as drift.

Post-conditions: the intended fingerprint; the table still owned by the login; everything else in schema `public`
unchanged. The tools roll back otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: the staging executor must carry SQL 178 first (executor package refresh through the guarded staging
   executor `deploy` mode, its own reviewed run; the package carries the file and the spec). Then `read-live` for
   `sql178-partner-shared-check-messages`. Expected `already_applied` false, `precondition_failures` `[]`,
   `prerequisites_missing` `[]`, live `2b528319…`. Otherwise stop. Record `LIVE_DEFINITION_SHA256` in the staging pin
   (`expected_live_definition_sha256`, owner-approved `authorization`, `execute: true`, wave 70) in a reviewed change,
   `apply`, then `read-live` again.
2. Production: with the owner's OK for that read, the tool's own read-only inspect on the runner
   (`node scripts/deployment-guard/sql178-partner-shared-check-messages-production-apply.mjs --inspect`; the one-shot
   refuses while the pin is `execute: false`). Expected `precondition_failures` `[]`, live `2b528319…`; otherwise stop.
   Record `production_inspect`, copy `live_definition_sha256` into `expected_live_definition_sha256`, record the staging
   runs in `staging_acceptance`, set an owner-approved `authorization` and `execute: true`, in one reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql178
   --approval-scope sql178 … --phase apply` with the owner's words (authorization phrase `ALLOW_PARTNER_MESSAGES`).
4. Record the apply and retire the pin (`execute: false`).

Rollback (not part of this pin; a reviewed step of its own if ever needed): a new numbered migration that drops the
policy.
