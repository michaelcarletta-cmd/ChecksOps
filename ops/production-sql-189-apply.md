# Production SQL 189 (a check's internal messages are read by the check's own company only)

| key | file | what it does |
|---|---|---|
| `sql189` | `aws/workflows/sql/189_internal_check_messages_owner_only.sql` (sha256 `d38e57ecc251436660ef1e1f69977a29a22aa0f18cda725c1da119ff46c87b15`) | Refuses (`55000`) without the tables, columns, functions and role it uses or with row level security off on either table (`sql189_prerequisite_missing`), when one of its two SELECT policies exists in another shape or another permissive policy on either table would keep letting a SELECT through (`sql189_unexpected_policy`), and when `get_check_unread_counts()` is not the SECURITY DEFINER function returning its table (`sql189_unexpected_function`). Then drops and creates again `aws_select_check_messages` and `aws_select_check_message_reads` and replaces `public.get_check_unread_counts()`. |

**Why.** Owner 2026-12-08: "property pros consulting should [not] see any other tenants messages. right now they can see
Freedom Adjustments. Fix ASAP". `public.check_messages` is a check's internal thread (the Messages tab and the Messages
list). Its read rule, the read rule of `public.check_message_reads` and SQL 126's `public.get_check_unread_counts()`
were `public.aws_can_access_check(check_id)`, which is true for the check's company and for a company the check is
shared with on an unrevoked share. So a partner read the owning company's internal messages on a shared check, and the
check appeared in the partner's Messages list with its message count. The partner discussion has its own table,
`public.shared_check_messages` (SQL 178). The file was reviewed and merged in #2282 (`dd659aaf`).

**What it changes.** Three read rules, one change each: `public.aws_can_access_check` becomes
`public.aws_can_access_check_non_partner`, the same rule without the shared-check partner branch.
- Policy `aws_select_check_messages` on `public.check_messages`: `DROP POLICY IF EXISTS`, then `CREATE POLICY ... FOR
  SELECT TO authenticated USING (public.aws_can_access_check_non_partner(check_id))`, with its `COMMENT ON POLICY`.
- Policy `aws_select_check_message_reads` on `public.check_message_reads`: the same, with its comment.
- `public.get_check_unread_counts()`: `CREATE OR REPLACE` with SQL 126's attributes (sql, STABLE, SECURITY DEFINER,
  `search_path` public, `RETURNS TABLE(check_id uuid, unread_count bigint, last_message_at timestamptz)`) and SQL 126's
  body with the one `HAVING` call changed. The file grants and revokes nothing: the function keeps its owner and
  `EXECUTE` for `checksops` and the owner, as SQL 126 left it.

Afterwards everyone `public.aws_can_access_check_non_partner` admits reads as before (members of the check's own
company, the platform's cross-tenant reader, the funds recipient company, the mortgage agent working the check). A
company that only has the check through a share reads no internal message, no read receipt and gets no unread row for
it.

Not changed: the write policies `aws_write_check_messages` and `aws_write_check_message_reads`
(`public.aws_can_write_check`: the check's own company only since SQL 90, so a partner never could post to the internal
thread); `public.aws_can_access_check` and so the partner's access to the shared check, its children, the partner thread
(`public.shared_check_messages`) and `public.shared_checks`; `public.get_total_unread_check_messages()` (it sums the
function); no table, column, constraint, index, trigger, RLS setting or grant; no row written or removed by the apply.
No API, Lambda or SPA change is part of this pin.

**Predecessor.** SQL 126, one of whose thirteen functions SQL 189 replaces in place (the two policies are from the AWS
RLS set, `aws/rls/sql/12_final_select_policies.sql`, and are fingerprinted by no release migration). SQL 189 supersedes
SQL 126 too, so after SQL 189, SQL 126 counts as applied only while every other object of its own still matches: its
other twelve functions as SQL 126 renders them and `get_check_unread_counts()` as SQL 189 renders it (staging pin
`superseded_intended_sha256.sql126`
`ae7d032916a8f1c5c65615da52ef092de801b662f1d54c0301906e3eeee75b86`: SQL 126's intended state with the one
replacement, `releaseSupersededIntendedHash`). SQL 126's own intended value
(`3aebf853a375d7a668acf62c8877a7b6a0d5f791b73121b591acd9046b0510b2`) names SQL 126's text and stops matching by design.
SQL 126's pins and its applied record are not changed. No refuse-after marker is added to SQL 126: re-running SQL 126
after SQL 189 puts back the partner's unread rows (not its reads: the policies stay) until SQL 189 is re-run.

**Status:** withdrawn by the owner on 2026-12-09, never applied anywhere. The staging pin is back to `execute: false`
with a retirement `authorization`; the production pin stays pending. Nothing replaces it: a partner keeps reading the
internal messages of a check shared with it (`public.aws_can_access_check`, unchanged).

**Withdrawn (2026-12-09).** After the staging pin was merged (#2298, main `5dcf83d1`), staging executor deploy run
48221700600 put the package carrying it live (`OlKV+AtvRi9BwBFNF/RL9wxmTLahvtTDeUxQ4CKmc6o=`) and staging read-live run
48222266564 read `pin_executable` true on the same live value. Before the apply run was started the owner said: "If the
check is shared the partner company should be able to view those messages", and then: "Option b . The only thing we were
changing earlier was platform tenant was showing freedom adjustment messages on property pros consulting and now that is
fixed". No apply run was started, in staging or in production; both databases still hold SQL 126's function and the two
`aws/rls 12` policies. The staging pin is retired under the owner's "Open the SQL 189 withdraw PR" (`retired` on wave
82 in `aws/tests/helpers/staging-sql-wave1.mjs`). The file stays in the repository unchanged and must not be applied.
SQL 190's function stays in both databases and is not touched by this change (`ops/production-sql-190-apply.md`). The
staging executor still carries the execute-true pin until a guarded deploy of a main
commit with this change replaces it.

**Earlier reads (2026-12-09), before SQL 190.** Staging read-live run 48198708672 and the read-only production inspect
SSM `acf60926-21c9-4f13-92db-af90b56a2850` both read live
`39af818323f7231f979d3e8e9af6cd92efe75ca903cef54898052af46ffe7e2b` with one failure, `prerequisites_present`:
`public.aws_can_access_check_non_partner(uuid)` existed in neither database. SQL 190 adds it
(`ops/production-sql-190-apply.md`): applied in staging by run 48211686473 and in production on 2026-12-09.

**Staging read-live (2026-12-09).** Run 48218268874 (main `a551f1d9`, after executor inspect run 48217784817, which read
the live executor `1rfA/3snTFnVGbOqbdCcxBizTRBKuNipGHq+6YR2gt8=` already carrying main's package, so no deploy was
needed), under the owner's "Start the staging read-live for SQL 189": `already_applied` false, `precondition_failures`
`[]`, `prerequisites_missing` `[]`, predecessors `sql126` true, the five counts 1. Live
`39af818323f7231f979d3e8e9af6cd92efe75ca903cef54898052af46ffe7e2b`, equal to the derived pre-state (SQL 126's
`get_check_unread_counts()` and the two `aws/rls 12` policies) and to the earlier read; intended
`24ffe1b03177bdfcda08a146f0b1394ebbc7ef94b7115a4f5cf9e7f0a0323c90`. Recorded in the staging pin
(`expected_live_definition_sha256`, `execute: true`, wave 82) under the owner's "Open the SQL 189 staging pin PR"
(recorded with wave 82 in `aws/tests/helpers/staging-sql-wave1.mjs`). The staging apply is a separate run after this
pin is merged and the executor is redeployed carrying it. The production pin stays pending; production has not been
read for SQL 189 since SQL 190 was applied there. The staging pin's `commit` and the production pin's
`staging_pin_commit` name the commit that added the file (`dd659aaf`).

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql189` in
`release-sql-specs.mjs`). Intended `24ffe1b03177bdfcda08a146f0b1394ebbc7ef94b7115a4f5cf9e7f0a0323c90`
(`releaseIntendedHash('sql189', file bytes)`):

```
release sql189 v1
function public.get_check_unread_counts(): lang=sql vol=s parallel=u secdef=true result=TABLE(check_id uuid, unread_count bigint, last_message_at timestamp with time zone) config=search_path=public prosrc=abcfe3859466696577642806e3c168a3bfac4dc45ef6e5c517231e9e4b8ed6c4 acl=checksops EXECUTE;owner EXECUTE
policy public.check_messages aws_select_check_messages: cmd=SELECT permissive=true roles=authenticated qual=3173bee822424b84188fcb04b577af056e175566ef31f9d379d386fc55f02a59 with_check=- comment=1fd2628db15bd62468eaec1cb4a5abf92de5b8793e85cfae62ec858f1d0275a8
policy public.check_message_reads aws_select_check_message_reads: cmd=SELECT permissive=true roles=authenticated qual=3173bee822424b84188fcb04b577af056e175566ef31f9d379d386fc55f02a59 with_check=- comment=807d6a05b2955c2ffe04da6b6cdf250dcbb206ba6b086e6fed22dfde16609895
```

The policy rule is hashed as PostgreSQL prints it under `search_path = pg_catalog`
(`public.aws_can_access_check_non_partner(check_id)`); each comment is hashed, never printed.

**Expected pre-state (both environments), to be confirmed by each environment's own read.** The two policies as
`aws/rls/sql/12_final_select_policies.sql` created them (`public.aws_can_access_check(check_id)`, no comment) and the
function as SQL 126 left it (SQL 126 applied):

```
release sql189 v1
function public.get_check_unread_counts(): lang=sql vol=s parallel=u secdef=true result=TABLE(check_id uuid, unread_count bigint, last_message_at timestamp with time zone) config=search_path=public prosrc=f2349ce1739ef0eabde01ba7cd0ea406ab034b96d63aaa1b11baf2be9a21e698 acl=checksops EXECUTE;owner EXECUTE
policy public.check_messages aws_select_check_messages: cmd=SELECT permissive=true roles=authenticated qual=44bc8c9c39742f8e28e32c1aeb376a95d196c00be119cc69e0753e6c769c96f9 with_check=- comment=-
policy public.check_message_reads aws_select_check_message_reads: cmd=SELECT permissive=true roles=authenticated qual=44bc8c9c39742f8e28e32c1aeb376a95d196c00be119cc69e0753e6c769c96f9 with_check=- comment=-
```

That is `39af818323f7231f979d3e8e9af6cd92efe75ca903cef54898052af46ffe7e2b` (`releaseStateHash('sql189', ...)` of SQL
126's function, derived from SQL 126's bytes, and the two policies on `public.aws_can_access_check(check_id)`), read
back on PostgreSQL 16 by `aws/tests/release-sql189-executor.test.mjs`. Unlike a new function's absent state, this one
depends on what each database carries (the policy text, a policy comment, the function's grants): each pin records its
own environment's read, and neither value is written into a pin before a run reads it. A pre-state other than this one
is a stop.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present` (the file's own `sql189_prerequisite_missing` list); `predecessors_applied` (SQL 126);
`altered_relations_owned_by_login` (`check_messages` and `check_message_reads`: `DROP POLICY` and `CREATE POLICY` need
the owner); `functions_owned_by_login`, `function_results_match` and `function_acl_replaceable` (the function owned by
the login, returning its table, with no grant beyond `checksops` and the owner: the file revokes nothing, so any other
grant would survive). Five read-only catalog counts mirror the file's other refusals; each must be `1`, and an
unreadable one refuses:

| precondition | the file's refusal |
|---|---|
| `check_messages_rls_enabled` | row level security on both tables (`sql189_prerequisite_missing`) |
| `check_messages_check_id_uuid` | `check_id` is `uuid` on both tables (`sql189_prerequisite_missing`) |
| `check_messages_select_policies_replaceable` | each of the two SELECT policies is absent or PERMISSIVE `FOR SELECT TO authenticated` only (`sql189_unexpected_policy`) |
| `check_messages_no_other_select_policy` | no other permissive `SELECT` or `ALL` policy on either table whose rule is not `aws_can_write_check(check_id)` (`sql189_unexpected_policy`) |
| `check_unread_counts_definer_table` | `get_check_unread_counts()` is SECURITY DEFINER and returns its table (`sql189_unexpected_function`) |

Post-conditions: the intended fingerprint; the function owned by the login; the two tables' owner unchanged; everything
else in schema `public` unchanged (the write policies, every grant, `aws_can_access_check`). The tools roll back
otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: the staging executor must carry SQL 189 first (executor package refresh through the guarded staging
   executor `deploy` mode, its own reviewed run; the package carries the file, the spec and the engine's five
   preconditions). Then `read-live` for `sql189-internal-check-messages-owner-only`. Expected `already_applied` false,
   `precondition_failures` `[]`, `prerequisites_missing` `[]`, `predecessors` `{ sql126: true }`, the five counts `1`,
   live `39af8183…`. Otherwise stop. Record `LIVE_DEFINITION_SHA256` in the staging pin
   (`expected_live_definition_sha256`, owner-approved `authorization`, `execute: true`, next free wave) in a reviewed
   change, `apply`, then `read-live` again.
2. Production: with the owner's OK for that read, the read-only inspect on the runner
   (`node scripts/deployment-guard/sql189-internal-check-messages-owner-only-production-apply.mjs --inspect`; the
   one-shot's `--phase inspect` refuses at its pin step while the pin is `execute: false`). Expected
   `precondition_failures` `[]`, `predecessors` `{ sql126: true }`, the five counts `1`, live `39af8183…`; otherwise
   stop. Record `production_inspect`, copy `live_definition_sha256` into `expected_live_definition_sha256`, record the
   staging runs in `staging_acceptance`, set an owner-approved `authorization` and `execute: true`, in one reviewed
   change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql189
   --approval-scope sql189 … --phase apply` with the owner's words (authorization phrase
   `INTERNAL_CHECK_MESSAGES_OWNER_ONLY`).
4. Record the apply and retire the pin (`execute: false`).

Rollback (not part of this pin; a reviewed step of its own if ever needed): a new numbered migration that puts the two
policies and the function back on `public.aws_can_access_check`. That would let a shared-check partner read the internal
thread again.
