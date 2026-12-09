# Production SQL 190 (the check read rule without the shared-check partner branch)

| key | file | what it does |
|---|---|---|
| `sql190` | `aws/workflows/sql/190_check_access_non_partner.sql` (sha256 `8140d23c8017eed04d5dc5e3c4ec9835c05b568e4d8debb0040f152f3dc7a415`) | Refuses (`55000`) without the table, columns, functions and roles it uses (`sql190_prerequisite_missing`), when the applying login does not reach `check_intake_items` past RLS (`sql190_definer_cannot_reach`), and when the live `public.aws_can_access_check(uuid)` is not aws/rls 34's function or a function of its own name exists in another shape (`sql190_unexpected_function`). Then creates `public.aws_can_access_check_non_partner(uuid)`. |

**Why.** SQL 189 (`ops/production-sql-189-apply.md`) moves the read rules of a check's internal messages from
`public.aws_can_access_check` to `public.aws_can_access_check_non_partner` and lists that function as a prerequisite.
Both the staging read-live (run 48198708672) and the read-only production inspect (SSM
`acf60926-21c9-4f13-92db-af90b56a2850`) of SQL 189 on 2026-12-09 reported exactly that prerequisite missing: the
function is defined in the repository's `aws/rls/sql/11_access_helpers.sql` but exists in neither database. Owner
2026-12-09: "Start SQL 190 (a new migration PR that adds public.aws_can_access_check_non_partner(uuid); nothing
applied". The file was reviewed and merged in #2292 (`d9ca11d4`).

**Order.** No predecessor. **SQL 190 goes before SQL 189** in each environment: SQL 189 refuses
(`sql189_prerequisite_missing`, the engine's `prerequisites_present`) until the function exists. SQL 189's spec and
pins are not changed by this tooling. No earlier release file is replaced, so SQL 190 supersedes and refuses after
nothing.

**What it changes.**
- `public.aws_can_access_check_non_partner(_check_id uuid) RETURNS boolean` (sql, STABLE, SECURITY DEFINER,
  `search_path = public`, `row_security = off`), with its `COMMENT`: true for the platform's cross-tenant reader
  (`public.aws_is_cross_tenant_reader()`) or a caller who can access the check's tenant
  (`public.aws_can_access_tenant(check_intake_items.tenant_id)`). A company that only has the check through a share is
  not admitted. `EXECUTE` for `checksops`, `authenticated` and the owner; `PUBLIC` revoked, `anon` and
  `service_role` revoked where they exist.

**The function is the ELSE branch of aws/rls 34's live rule.** The live `public.aws_can_access_check(uuid)` is expected
to be the one of `aws/rls/sql/34_c1c_partner_visibility.sql`: it calls `public.aws_can_access_check_non_partner` when
that function exists, and otherwise its own ELSE branch (the cross-tenant reader, or access to the check's tenant), and
then adds the active shared-check target (the partner branch). SQL 190's function is that ELSE branch, word for word.
So `public.aws_can_access_check` answers the same for every caller and check before and after SQL 190, and no one
gains or loses any read of a check or of a check's children through it.

**It is deliberately not aws/rls 11's wider text.** `aws/rls/sql/11_access_helpers.sql` defines a function of the same
name that also admits the funds recipient company and the mortgage agent working the check. The live rule does not
admit them today; creating the function with that text would hand them every read `public.aws_can_access_check`
guards. Widening is a separate, reviewed decision.

**The live body of `public.aws_can_access_check` has NOT been read.** No run has read it in staging or in production
(SQL 189's read-live and inspect report only that the non-partner function is missing). That it is aws/rls 34's is an
expectation; the precondition `check_access_rule_is_rls34` is what checks it, in each environment, by the sha256 of the
stored body (`7de00253afe325a3e849132128edd106be642542bc5cd79733d0d552d8dbe2a1`, the body of `public.aws_can_access_check` in aws/rls 34's
bytes, re-derived by the tests). If it is `0`, stop: the claim that nothing changes for `public.aws_can_access_check`
would not hold, and that needs its own reviewed change.

Not changed: `public.aws_can_access_check` and every other function; every policy, table, column, constraint, index,
trigger, RLS setting and table grant; no row written or removed by the apply. No API, Lambda or SPA change is part of
this pin.

**Status:** applied in staging (wave 81, 2026-12-09, apply run 48211686473); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `6a26d2bb-44b4-4245-919a-338220a51729`, 2026-12-09) by the owner-reviewed pin change; applied to production (2026-12-09); the production pin is retired (`execute: false`).

**Staging read-live (2026-12-09).** Run 48207281539 (main `c98b80da`, after executor inspect run 48206073541, which read
the live executor `54KWQ71rp14iXFZNlzs6W74gZC2fcywN3R5dVAOMTOs=` without main's package, and executor deploy run
48206814286, which left it at `SLvpKBBaOBKDc+tARmeXPto+HFI8P/d8mPaFEuXC3+8=`), under the owner's "Run the staging
executor deploy of main commit c98b80d (expected live code 54KWQ71rp14iXFZNlzs6W74gZC2fcywN3R5dVAOMTOs=), then the
staging read-live for SQL 190": `already_applied` false, `precondition_failures` `[]`, `prerequisites_missing` `[]`, the
function absent, `check_access_rule_is_rls34` 1 (staging's `public.aws_can_access_check` is `aws/rls 34`'s, by its body
hash), `check_access_non_partner_absent_or_replaceable` 1, `check_intake_items` reachable. Live
`9b4e0b87a0e8c7b2d6af01135759ede81110b25c0c3275a03ed056276567fb7a`, equal to the derived absent state; intended
`f23842df6d5b4ccd72fb25ff8afbf307899e9f16de41e3390fa1b677a1229798`. Recorded in the staging pin
(`expected_live_definition_sha256`, `execute: true`, wave 81) under the owner's "Open the SQL 190 staging pin PR (branch
claude/sql190-staging-pin, records live 9b4e0b87a0e8c7b2d6af01135759ede81110b25c0c3275a03ed056276567fb7a, sets staging execute:
true" (recorded with wave 81 in `aws/tests/helpers/staging-sql-wave1.mjs`). The staging apply is a separate run after
this pin is merged and the executor is redeployed carrying it. The production pin stays pending; production's own
`public.aws_can_access_check` has not been read for SQL 190. The staging pin's `commit` and the production pin's
`staging_pin_commit` name the commit that added the file (`d9ca11d4`).

**Staging apply (2026-12-09).** After the staging pin change (#2295, merged to main as `4d9b4e0a`, "Mark PR 2295 ready
and merge it into main when green"), executor inspect run 48209850670 read the live executor
`SLvpKBBaOBKDc+tARmeXPto+HFI8P/d8mPaFEuXC3+8=` without the new pin and deploy run 48210618827 deployed main `4d9b4e0a`
(CodeSha256 `1rfA/3snTFnVGbOqbdCcxBizTRBKuNipGHq+6YR2gt8=`). Read-live run 48211269787 read the pre-state again
(`9b4e0b87…`, `already_applied` false, `precondition_failures` `[]`, `pin_executable` true, `apply_preconditions_met`
true, both counts 1). Apply run 48211686473 applied SQL 190 in staging (wave 81): receipt result `applied`, before
`9b4e0b87…`, after `f23842df…` (the pin's intended). All three under the owner's "Run the staging executor deploy of
main commit 4d9b4e0 (expected live code SLvpKBBaOBKDc+tARmeXPto+HFI8P/d8mPaFEuXC3+8=), then the staging read-live for
SQL 190, then the staging apply of SQL 190 if that read shows
9b4e0b87a0e8c7b2d6af01135759ede81110b25c0c3275a03ed056276567fb7a with no precondition failures". Read-live run
48212210005 (main `4d9b4e0a`, "Run the staging read-live for SQL 190 again to confirm it now shows already applied")
then read the intended `f23842df6d5b…` (`already_applied` true, `precondition_failures` `[]`). This is the production
pin's staging acceptance; production's pre-state is read by the production inspect.

**Production inspect (2026-12-09).** Read-only `--inspect`
(`node scripts/deployment-guard/sql190-check-access-non-partner-production-apply.mjs --inspect`) through SSM
`6a26d2bb-44b4-4245-919a-338220a51729` (AWS-RunShellScript, 02:27:24Z-02:27:29Z) on `i-0c35557c4e5385406` (under the
owner's "Run the read-only production inspect for SQL 190"; the runner was started from stopped for it at 02:27:01Z and
read as stopped again at 02:27:58Z), main `4d9b4e0a` (tarball sha256
`7e15b8a2977c8e0cb4ce03a491ac93287451ba712400a65a8e959e8fbb5cd8e7`, checked by `sha256sum -c` on the runner,
`SOURCE_COMMIT` matched, staged by transfer run 48212899134): `ok` true, `read_only` true, `source_ok` true,
`pin_execute` false, connected as `checksops_admin`, `already_applied` false, `missing_dependencies` `[]`,
`prerequisites_missing` `[]`, predecessors `{}`, `precondition_failures` `[]`, `check_access_rule_is_rls34` 1
(production's `public.aws_can_access_check` is `aws/rls 34`'s, by its body hash: production's first read of it),
`check_access_non_partner_absent_or_replaceable` 1; the function absent, `check_intake_items` reachable. Live
`9b4e0b87a0e8c7b2d6af01135759ede81110b25c0c3275a03ed056276567fb7a`, the derived absent state and staging's pre-state.
Recorded in the production pin (`production_inspect`, `expected_live_definition_sha256`, `staging_acceptance`,
owner-approved `authorization`, `execute: true`) in the reviewed change the owner asked for with "Open the SQL 190
production pin PR". The apply is a separate run after that change is merged, with the owner's words for that run
(authorization phrase `ADD_CHECK_ACCESS_NON_PARTNER`).

**Production apply (2026-12-09).** After the pin change (#2296, merged to main as `8b30d8f7` on the owner's "Mark PR 2296
ready and merge it into main when green"), transfer run 48215473311 (`sql53-temporary-transfer.yml`) staged main
`8b30d8f7` (tarball sha256 `9201002a8d94ac11405ef97040053ae132cc7e6c0dbb86d2b72596cd407ef151`, checked by `sha256sum -c`
on the runner before each command; `SOURCE_COMMIT` matched). The owner's words for the run: "Run the SQL 190 production
apply" (passed verbatim as the approval statement, `--approval-scope sql190`, workstream
`prod-sql190-check-access-non-partner-20261209`). Runner: found stopped with no command pending or in progress, started
at 02:45:50Z for the commands, then stopped (read as stopped at 02:47:30Z).

One-shot `--phase inspect` (SSM `0c595625-e7e0-495b-85a0-65e53f9b7a20`, Success, 02:46:13Z to 02:46:26Z, run
`484c0185-db10-4016-b09e-4a6f81325558`): steps pin, source, inspect and contracts ok, live `9b4e0b87…`
(`live_matches_expected` true, `already_applied` false, `apply_preconditions_met` true, `precondition_failures` `[]`);
nothing written. One-shot `--phase apply` (SSM `2fd113da-58f1-455e-a178-db755a0ff031`, AWS-RunShellScript,
2026-12-09T02:46:47Z to 02:47:00Z, Success, run `ef0d4d7c-f688-4170-85b9-983b80117fd4`, one_use_id
`sql190-prod-1b1f9234-33a6-48f4-80af-881ebba91170`): all 11 steps ok; its inspect step read live `9b4e0b87…`; contracts
claim-ledger (4/4), tenant-isolation (6/6) and financial-write-protections (43/43) ok; receipt `9b4e0b87…` →
`f23842df6d5b4ccd72fb25ff8afbf307899e9f16de41e3390fa1b677a1229798` (intended), result `applied`; post-apply inspect
`already_applied` true, `precondition_failures` `[]`, `aws_can_access_check_non_partner(uuid)` intended with EXECUTE
`authenticated`, `checksops` and the owner, both counts 1. A separate read-only `--inspect` of the tool afterwards (SSM
`9761717b-56bd-47b3-8f43-70e2ed46079a`, 02:47:05Z to 02:47:09Z) read the same.

SSM returned the apply command's whole output (20067 characters, under the 24000-character limit; sha256
`3370ae6caa19d2bcd8d4f18d45cc632109ae24c5411ffa1df8b0abac2246aa0d`). The pin's `applied` is `details.applied`
unchanged, with `source_staged_by`, the two SSM command ids, `steps`, `manifest_sha256`, `migration_source_sha256` and
an `operator_note` added. `execute` is false again. Not verified: no query was run through the function after the
apply; the owner had not reported a production acceptance when this was recorded. SQL 189, which uses the function, is
not applied: it restarts from its own staging read-live.

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql190` in
`release-sql-specs.mjs`). Intended `f23842df6d5b4ccd72fb25ff8afbf307899e9f16de41e3390fa1b677a1229798`
(`releaseIntendedHash('sql190', file bytes)`):

```
release sql190 v1
function public.aws_can_access_check_non_partner(uuid): lang=sql vol=s parallel=u secdef=true result=boolean config=row_security=off;search_path=public prosrc=a1e770587107788e2f404e27ca6279ad2a76760f2f6d7cf5822ec555e4f6a263 acl=authenticated EXECUTE;checksops EXECUTE;owner EXECUTE
```

The function's comment is not part of the fingerprint.

**Expected pre-state (both environments), to be confirmed by each environment's own read.** The function absent:

```
release sql190 v1
function public.aws_can_access_check_non_partner(uuid): absent
```

That is `9b4e0b87a0e8c7b2d6af01135759ede81110b25c0c3275a03ed056276567fb7a` (`releaseStateHash('sql190', {})`), read back
on PostgreSQL 16 by `aws/tests/release-sql190-executor.test.mjs`. Each pin records its own environment's read; neither
value is written into a pin before a run reads it. Any other pre-state is a stop.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present` (the file's own `sql190_prerequisite_missing` list); `functions_owned_by_login`,
`function_results_match` and `function_acl_replaceable` (the function absent, or owned by the login, returning
boolean, with only the grants the file keeps or revokes); `definer_can_write_relations` (`check_intake_items`: the
login is a superuser or BYPASSRLS, or owns it without FORCE ROW LEVEL SECURITY; the file's
`sql190_definer_cannot_reach`. The function only reads the table: the engine's check is a reach check). Two read-only
catalog counts mirror the file's `sql190_unexpected_function` refusals; each must be `1`, and an unreadable one
refuses:

| precondition | the file's refusal |
|---|---|
| `check_access_rule_is_rls34` | the live `public.aws_can_access_check(uuid)` is plpgsql, SECURITY DEFINER, with aws/rls 34's body (sha256 `7de00253afe325a3e849132128edd106be642542bc5cd79733d0d552d8dbe2a1`) (`sql190_unexpected_function`) |
| `check_access_non_partner_absent_or_replaceable` | `public.aws_can_access_check_non_partner(uuid)` is absent, or sql, SECURITY DEFINER, returning boolean and owned by the applying login (`sql190_unexpected_function`) |

Post-conditions: the intended fingerprint; the function owned by the login; everything else in schema `public`
unchanged (`public.aws_can_access_check`, every policy and grant). The tools roll back otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: the staging executor must carry SQL 190 first (executor package refresh through the guarded staging
   executor `deploy` mode, its own reviewed run; the package carries the file, the spec and the engine's two
   preconditions; until then the executor does not know the choice). Then `read-live` for
   `sql190-check-access-non-partner`. Expected `already_applied` false, `precondition_failures` `[]`,
   `prerequisites_missing` `[]`, the two counts `1`, live `9b4e0b87…`. Otherwise stop. Record
   `LIVE_DEFINITION_SHA256` in the staging pin (`expected_live_definition_sha256`, owner-approved `authorization`,
   `execute: true`, next free wave) in a reviewed change, `apply`, then `read-live` again.
2. Production: with the owner's OK for that read, the read-only inspect on the runner
   (`node scripts/deployment-guard/sql190-check-access-non-partner-production-apply.mjs --inspect`; the one-shot's
   `--phase inspect` refuses at its pin step while the pin is `execute: false`). Expected `precondition_failures` `[]`,
   the two counts `1`, live `9b4e0b87…`; otherwise stop. Record `production_inspect`, copy
   `live_definition_sha256` into `expected_live_definition_sha256`, record the staging runs in `staging_acceptance`,
   set an owner-approved `authorization` and `execute: true`, in one reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql190
   --approval-scope sql190 … --phase apply` with the owner's words (authorization phrase
   `ADD_CHECK_ACCESS_NON_PARTNER`).
4. Record the apply and retire the pin (`execute: false`). Then SQL 189, from its own step 1 (a new read-live and a new
   read-only inspect: its recorded reads predate the function).

Rollback (not part of this pin; a reviewed step of its own if ever needed): a new numbered migration that drops the
function, only while nothing but aws/rls 34's rule calls it (after SQL 189 its policies and
`get_check_unread_counts()` do). aws/rls 34's rule then runs its own ELSE branch again, the same rule.
