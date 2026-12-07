# Production SQL 185 (SQL 183's loss draft inspection change, for production's grants)

| key | file | what it does |
|---|---|---|
| `sql185` | `aws/workflows/sql/185_loss_draft_inspection_progress_grants.sql` (sha256 `c1dc34aae03f2472eaaf4b53d56ccf85f288a6c68e0c3008821344ffdadada56`) | Refuses (`55000`) without the relations, columns, functions and roles it uses (`sql185_prerequisite_missing`), when the applying login does not reach the tables the function writes past RLS (`sql185_definer_cannot_reach`), when `checksops` cannot read `loss_draft_tracking` or update `monitoring_type` (`sql185_unexpected_grants`), and when a new column or the CHECK exists in another shape (`sql185_unexpected_column`, `sql185_unexpected_constraint`). Then makes SQL 183's change: four columns, the CHECK, their column UPDATE and `public.aws_loss_draft_return_to_mortgage_agent(uuid, text)`. |

**Why.** Owner 2026-12-06, Monitored Claims: "Inspection set (date), % work complete", "The tenant well enter the %
complete" and "It should go back to the same agent who handled the original request." (SQL 183). The read-only
production inspect of SQL 183 (SSM `2c498ddb-ba28-4a8c-bc7d-3359939501ed`) found `loss_draft_tracking_unexpected_grant_roles`
`2`, so SQL 183 would refuse with `sql183_unexpected_grants`. The read-only Mortgage Desk access inspect (SSM
`ada6cbd9-340b-4303-8d2b-7ecc6d95e927`, main `1d207e27`) shows production's grants on `public.loss_draft_tracking`:
`checksops` holds a table-level SELECT, INSERT, DELETE and UPDATE, `authenticated` no table-level privilege, both only
SQL 134's column UPDATE. Narrowing that would take away the table-level UPDATE the API uses (`workflow.mjs` clears
`check_intake_item_id` when a check is deleted). Owner 2026-12-07, "Option 1": apply SQL 185 instead of SQL 183 in
production and leave production's grants as they are. The file was reviewed and merged in #2234 (`63b908f2`).

**Order.** No predecessor: production does not have SQL 183, and SQL 185 must not require it. SQL 90's
`aws_is_tenant_member(uuid)` is a prerequisite. SQL 185 supersedes nothing; SQL 183's production pin is retired
unapplied by a separate reviewed change.

**What it changes.** SQL 183's objects (`ops/production-sql-183-apply.md`), with the audit payload source `'sql185'`:
- `public.loss_draft_tracking` gains `inspection_date date`, `work_complete_pct smallint` (CHECK
  `loss_draft_tracking_work_complete_pct_range`, 0 to 100), `work_complete_updated_at timestamptz` and
  `work_complete_updated_by uuid`, nullable, no default; existing rows read NULL. Column UPDATE on the four for
  `checksops` and `authenticated`.
- `public.aws_loss_draft_return_to_mortgage_agent(_loss_draft_id uuid, _note text) RETURNS jsonb` (plpgsql, VOLATILE,
  SECURITY DEFINER, `search_path = public, pg_temp`): a member of the loss draft's tenant reopens its check's most recent
  completed Mortgage Desk request for the same agent and writes one `mortgage_ops_request_audit` row.
  `EXECUTE` for `checksops` and the owner; `PUBLIC`, `anon`, `authenticated` and `service_role` revoked.

Not changed: no existing grant (`checksops` keeps its table-level UPDATE), no other table, column, constraint, index,
trigger, policy, RLS setting or function; no row written by the apply. The API's allowlist, writer and route for the new
columns and the function are a later change; no API, Lambda or SPA change is part of this pin.

In staging, where SQL 183 is applied (wave 75), the columns, the CHECK and the grants are held: the apply replaces only
the function (payload source `'sql185'`) and rewrites the comments.

**Status:** applied in staging (wave 76, 2026-12-07, apply run 47733993178); staging acceptance: the staging apply under the owner's run approval ("Proceed with the SQL 185 staging steps"); production pin execute-authorized on production's own pre-state (read-only inspect SSM `5b9a734a-f122-47d4-aeda-814da6455e72`, 2026-12-07) by the owner-reviewed pin change; applied to production (2026-12-07); the production pin is retired (`execute: false`).

**Staging read-live (2026-12-07).** Run 47731238929 (main `ce27ac2a`, after executor inspect run 47730556802 and executor
deploy run 47730909174 (executor CodeSha256 `Q0140Yqq…` -> `UTRpdz7B…`, RevisionId `635390bf…`)), under the owner's words
"Proceed with the SQL 185 staging steps": `already_applied` false, `precondition_failures` `[]`, `prerequisites_missing`
`[]`, predecessors `{}`, SQL 183's four `loss_draft_tracking` columns, constraint and function in place (wave 75),
`loss_draft_tracking_checksops_missing_grants` 0. Live `01831225443d908ff4f894941976df80d437e060a1fa2b29d865d4864d848a5c`,
equal to the derived staging pre-state; intended `70cfeaac…`. Recorded in the staging pin (`expected_live_definition_sha256`,
`execute: true`, wave 76) under the same words (recorded with wave 76 in `aws/tests/helpers/staging-sql-wave1.mjs`). The
staging apply is a separate run after this pin is merged and the executor is redeployed carrying it; it replaces only the
function (payload source) and the comments. The production pin stays pending. The staging pin's `commit` and the
production pin's `staging_pin_commit` name the commit that added the file (`63b908f2`).

**Staging executor refreshed and staging apply (2026-12-07).** The staging pin for SQL 185 (wave 76, PR #2236) merged as
`7225c34d`. Executor inspect run 47733260668, then deploy run 47733571758 updated the staging guarded SQL executor
(CodeSha256 `UTRpdz7B…` -> `qK5WLl7AbqjS3Icq3lDo9HUHrH+GvExKO1bnX7/Eiqo=`, RevisionId `aaacb7a1-8256-44ec-b24b-f4984984005a`).
Apply run 47733993178 (job 146349642536, main `7225c34d`) under the owner's words "Proceed with the SQL 185 staging steps":
`result` applied, `before_hash` `01831225443d908ff4f894941976df80d437e060a1fa2b29d865d4864d848a5c` (equal to the pinned
expected), `after_hash` `70cfeaac00b5121203c271b538347f6dfda3fd75987017d53cedebc95198679f` (the intended hash). Read-live
run 47734344982: `already_applied` true, live `70cfeaac…`, `precondition_failures` `[]`, `prerequisites_missing` `[]`,
`loss_draft_tracking_checksops_missing_grants` 0. Staging already had SQL 183's columns, CHECK and column grants, so this
apply replaced only the function (payload source) and the comments. There is no separate staging record PR for SQL 185:
these staging runs are recorded here and in the production pin's `staging_acceptance` by the production pin PR.

**Production inspect (2026-12-07).** Read-only `--inspect`
(`node scripts/deployment-guard/sql185-loss-draft-inspection-progress-grants-production-apply.mjs --inspect`) through SSM
`5b9a734a-f122-47d4-aeda-814da6455e72` (AWS-RunShellScript) on `i-0c35557c4e5385406` (under the owner's words "Run the SQL 185
production inspect"; runner started from stopped with no command in progress at 02:20:56Z and stopped again at 02:21:33Z),
main `7225c34d` (tarball sha256 `13667a4b6e19f55d7f88e626b2178c634266b4ca57209bb2b3ca0a0a1d3dc0f9`, checked by `sha256sum -c`
on the runner, `SOURCE_COMMIT` matched, staged by `sql53-temporary-transfer.yml` run 47734820043): `ok` true, `read_only`
true, `source_ok` true, `current_user` `checksops_admin`, `predecessors_applied` true: live
`b3b4079b9e271165d7e5332104e9db5d54d83936ba67a9cdd5e79fb152885f0e` (the four columns, the CHECK and the function absent,
`function_acl` `[]`: the derived production pre-state), predecessors `{}`, `definer_writes` ok for all 5,
`loss_draft_tracking_checksops_missing_grants` 0, `prerequisites_missing` `[]`, `successors_applied` `[]`, `already_applied`
false, `precondition_failures` `[]`, `apply_preconditions_met` false (no pre-state recorded yet). Production's pre-state is
not staging's (staging had SQL 183's objects, `01831225…`), so the staging apply did not take production's transition; that
transition (every object absent -> `70cfeaac…`) is covered on PostgreSQL 16 by `aws/tests/release-sql185-executor.test.mjs`
and `aws/tests/sql185-loss-draft-inspection-progress-grants-pg.test.mjs`, and both environments end on the same intended
fingerprint from the same file bytes. Recorded in the production pin with the staging apply (run 47733993178) as its staging
acceptance and `execute: true` by the owner-reviewed pin change (the owner's words are quoted in the pin's `authorization`).
The owner merges the pin change; the apply runs only after that merge is on main and staged, under the owner's words for
that run (phrase `ADD_LOSS_DRAFT_INSPECTION_PROGRESS_GRANTS`). Nothing has been written in production.

**Production apply (2026-12-07).** After the pin change (#2237, approved in the owner's words "Open the SQL 185 production pin PR"
and merged to main as `9644accee` on the owner's "Merge 2237"), transfer run 47737874074 (`sql53-temporary-transfer.yml`; jobs
package 146362063841, contracts 146362185334 and upload 146362254018, all success) staged main `9644accee` (the merge of #2237; tarball sha256
`e9f793bcab2834e205f0c04c3110422dd9d522ad336353a12548f8150c1acb3d`, checked by `sha256sum -c` on the runner before each command; `SOURCE_COMMIT`
matched). The owner's words for the run: "Run the SQL 185 production apply, ADD_LOSS_DRAFT_INSPECTION_PROGRESS_GRANTS" (passed verbatim as the
approval statement, `--approval-scope sql185`, workstream `prod-sql185-loss-draft-inspection-progress-grants-20261207`).

Runner: found stopped with no command in progress and started at 02:47:58Z (root volume 28% used, 16G, 4.4G used) for the one-shot inspect and
the apply, then stopped; started again for the separate post-apply inspect and stopped at 02:54:49Z; started once more at 02:55:28Z by an
operator retry of a tool call that had timed out (no command was sent while it was up) and stopped at 02:55:44Z. It is stopped.

One-shot `--phase inspect` (SSM `c8ecc59d-915e-41ad-8a42-55e088522c2a`, Success, response code 0, 02:48:20Z to 02:48:32Z, run
`e51ce4ac-f292-4a7e-a1f1-bfc29f6edc0e`): steps pin, source, inspect and contracts ok, live `b3b4079b…` (`live_matches_expected` true, `already_applied`
false, `apply_preconditions_met` true, `precondition_failures` `[]`, `loss_draft_tracking_checksops_missing_grants` 0); nothing written. One-shot
`--phase apply` (SSM `d7f3484a-ecf6-4a94-92a8-2ea7ff7fa76e`, AWS-RunShellScript, 2026-12-07T02:49:38.486Z to 02:49:51.486Z, Success, response code 0, run
`6019afd4-ba51-4c98-8131-ad1039090667`, one_use_id `sql185-prod-0150ec53-b192-4dfb-994b-22137ccad550`): all 11 steps ok; its inspect step read live
`b3b4079b…` (`live_matches_expected` true, `precondition_failures` `[]`); contracts claim-ledger (4/4), tenant-isolation (6/6) and
financial-write-protections (43/43) ok; receipt `b3b4079b…` → `70cfeaac00b5121203c271b538347f6dfda3fd75987017d53cedebc95198679f` (intended), result
`applied`; post-apply inspect `already_applied` true, `precondition_failures` `[]`, the four columns, the CHECK and the function intended (EXECUTE
`checksops` and the owner). A separate read-only `--inspect` afterwards (SSM `640af954-2156-4c75-930f-ffb701c86a11`, Success, response code 0,
02:54:38Z to 02:54:42Z): `read_only` true, `source_ok` true, `pin_execute` true, `already_applied` true, `precondition_failures` `[]`, live
`70cfeaac…` equal to the intended hash.

The apply command printed a filtered view of the one-shot's output (top-level `ok` true, `code` null, `errors` `[]`; `details.steps`, `source`,
`pre_apply_inspect`, `applied`, `post_apply_inspect` and `contract_results`), which came back whole from SSM. `details.manifest_sha256`,
`manifest_deleted`, `receipt_file` and `not_observed_by_this_run` were not printed, and the command's exit trap removed the output file, so they
are not recorded. The pin's `applied` is `details.applied` with `source_staged_by`, the three SSM command ids, `steps` and `migration_source_sha256`
added from the same output. `execute` is false again. Not verified: no `loss_draft_tracking` row was read after the apply; the owner had not
reported a production acceptance when this was recorded. No API or SPA change is part of this pin. SQL 183's production pin is not applied and
is not changed by this record.

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql185` in
`release-sql-specs.mjs`). Intended `70cfeaac00b5121203c271b538347f6dfda3fd75987017d53cedebc95198679f`
(`releaseIntendedHash('sql185', file bytes)`):

```
release sql185 v1
function public.aws_loss_draft_return_to_mortgage_agent(uuid, text): lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=search_path=public, pg_temp prosrc=1f97ce4132353b3d0441ae5c72920a5398d33db24e9ab2d0564783fe547d14b3 acl=checksops EXECUTE;owner EXECUTE
column public.loss_draft_tracking.inspection_date: date notnull=false default=- acl=authenticated UPDATE;checksops UPDATE
column public.loss_draft_tracking.work_complete_pct: smallint notnull=false default=- acl=authenticated UPDATE;checksops UPDATE
column public.loss_draft_tracking.work_complete_updated_at: timestamp with time zone notnull=false default=- acl=authenticated UPDATE;checksops UPDATE
column public.loss_draft_tracking.work_complete_updated_by: uuid notnull=false default=- acl=authenticated UPDATE;checksops UPDATE
constraint public.loss_draft_tracking loss_draft_tracking_work_complete_pct_range: 32d8f85cafe7cac6232a9ea8be913dcbf7cbae24391b582ff79be6a9211c84f2 validated=true
```

**Expected pre-state, production.** Every object absent:

```
release sql185 v1
function public.aws_loss_draft_return_to_mortgage_agent(uuid, text): absent
column public.loss_draft_tracking.inspection_date: absent
column public.loss_draft_tracking.work_complete_pct: absent
column public.loss_draft_tracking.work_complete_updated_at: absent
column public.loss_draft_tracking.work_complete_updated_by: absent
constraint public.loss_draft_tracking loss_draft_tracking_work_complete_pct_range: absent
```

That is `b3b4079b9e271165d7e5332104e9db5d54d83936ba67a9cdd5e79fb152885f0e` (`releaseStateHash('sql185', {})`), read back
on PostgreSQL 16 by `aws/tests/release-sql185-executor.test.mjs`.

**Expected pre-state, staging.** SQL 183's objects read under `sql185`: the same lines as the intended state but the
function's `prosrc=b092de65e2f93c63a98821a5292792b02cbec6391a9c7de9ac2801a26ec547f9` (SQL 183's body, payload source
`'sql183'`). That is `01831225443d908ff4f894941976df80d437e060a1fa2b29d865d4864d848a5c`
(`releaseStateHash('sql185', releaseIntendedState('sql183', SQL 183's bytes))`), read back on PostgreSQL 16 by
`aws/tests/release-sql185-executor.test.mjs`.

Each pin records its own environment's read; neither value is written into a pin before a run reads it. Any other
pre-state is a stop.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present`; `altered_relations_owned_by_login` (`loss_draft_tracking`: ALTER TABLE needs the owner);
`functions_owned_by_login` and `function_acl_replaceable`; `added_columns_absent_or_intended`;
`definer_can_write_relations` (`check_intake_items`, `loss_draft_tracking`, `mortgage_agent_accounts`,
`mortgage_handling_requests`, `mortgage_ops_request_audit`). The inspect's
`counts.loss_draft_tracking_checksops_missing_grants` must be `0` (the file refuses otherwise).

Post-conditions: the intended fingerprint; the function owned by the login; everything else in schema `public`
unchanged. The tools roll back otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: the staging executor must carry SQL 185 first (executor package refresh through the guarded staging
   executor `deploy` mode, its own reviewed run). Then `read-live` for `sql185-loss-draft-inspection-progress-grants`.
   Expected `already_applied` false, `precondition_failures` `[]`, `prerequisites_missing` `[]`,
   `counts.loss_draft_tracking_checksops_missing_grants` `0`, live `01831225…`. Otherwise stop. Record
   `LIVE_DEFINITION_SHA256` in the staging pin (`expected_live_definition_sha256`, owner-approved `authorization`,
   `execute: true`, next free wave) in a reviewed change, `apply`, then `read-live` again.
2. Production: with the owner's OK for that read, the read-only inspect on the runner
   (`node scripts/deployment-guard/sql185-loss-draft-inspection-progress-grants-production-apply.mjs --inspect`; the
   one-shot's `--phase inspect` refuses at its pin step while the pin is `execute: false`). Expected
   `precondition_failures` `[]`, the count `0`, live `b3b4079b…`; otherwise stop. Record `production_inspect`, copy
   `live_definition_sha256` into `expected_live_definition_sha256`, record the staging runs in `staging_acceptance`, set
   an owner-approved `authorization` and `execute: true`, in one reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql185
   --approval-scope sql185 … --phase apply` with the owner's words (authorization phrase
   `ADD_LOSS_DRAFT_INSPECTION_PROGRESS_GRANTS`).
4. Record the apply and retire the pin (`execute: false`); retire SQL 183's production pin unapplied. Then the API and
   website change for the new columns and the return-to-agent button.

Rollback (not part of this pin; a reviewed step of its own if ever needed): a new numbered migration that drops the
function and the columns (after the API stops using them).
