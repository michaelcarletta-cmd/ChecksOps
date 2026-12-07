# Production SQL 183 (Monitored Claims: inspection date, % work complete, return to the same agent)

| key | file | what it does |
|---|---|---|
| `sql183` | `aws/workflows/sql/183_loss_draft_inspection_progress.sql` (sha256 `ddc92e23b767c67412da967302ef1e2073fe8a653fb983f2098d45697ad627c4`) | Refuses (`55000`) without the relations, columns, functions and roles it uses (`sql183_prerequisite_missing`), when the applying login does not reach the five tables the function writes or reads past RLS (`sql183_definer_cannot_reach`), when `checksops` or `authenticated` does not have the grant shape SQL 50 and SQL 134 leave on `loss_draft_tracking` (`sql183_unexpected_grants`), and when a new column or the CHECK exists in another shape (`sql183_unexpected_column`, `sql183_unexpected_constraint`). Then adds four columns and a CHECK to `public.loss_draft_tracking`, grants their column `UPDATE`, and creates `public.aws_loss_draft_return_to_mortgage_agent(uuid, text)`. |

**Why.** Owner 2026-12-06, on Monitored Claims: "Inspection set (date), % work complete to be entered by contractor or
tenant, a button to send back to mortgage agent to call mortgage company to set inspection", then "The tenant well
enter the % complete" and "It should go back to the same agent who handled the original request." The file was
reviewed and merged in #2226 (`4be14216`).

**Order.** No predecessor. SQL 90's `aws_is_tenant_member(uuid)` and `has_role(uuid, app_role)` are prerequisites (both
applied in each environment); no earlier release file is replaced, so SQL 183 supersedes and refuses after nothing. It
can be applied at any time.

**What it changes.**
- `public.loss_draft_tracking` gains `inspection_date date`, `work_complete_pct smallint`,
  `work_complete_updated_at timestamptz` and `work_complete_updated_by uuid`: nullable, no default, no foreign key.
  Every existing row reads `NULL` ("not set"), so no screen changes until the API writes them.
- `CHECK loss_draft_tracking_work_complete_pct_range` (`work_complete_pct` 0 to 100).
- Column `UPDATE` on the four columns for `checksops` and `authenticated` (the roles SQL 50 and SQL 134 grant the
  table's column `UPDATE` to; the table-level `SELECT` and `INSERT` they hold already cover a new column). RLS stays the
  boundary.
- `public.aws_loss_draft_return_to_mortgage_agent(_loss_draft_id uuid, _note text) RETURNS jsonb` (plpgsql, VOLATILE,
  SECURITY DEFINER, `search_path = public, pg_temp`). The caller (`auth.uid()`) must be a member of the loss draft's
  tenant; the function reopens the check's most recent completed Mortgage Desk request for the same agent
  (`in_progress`, `completed_at` NULL, one `work_notes` line) and writes one `mortgage_ops_request_audit` row
  (`tenant_return_to_agent`). Refusals: `not_authorized`, `invalid_note`, `loss_draft_has_no_check`,
  `loss_draft_closed`, `no_completed_request`, `request_already_open`, `agent_not_active`. `return_emailed_at` is not
  touched, so the "work returned" email is not sent again. `EXECUTE` for `checksops` and the owner; `PUBLIC`, `anon`,
  `authenticated` and `service_role` revoked.

Not changed: no other table, column, constraint, index, trigger, policy, RLS setting, grant or function; no row written
by the apply. The API's allowlist, writer and route for the new columns and the function are a later change; no API,
Lambda or SPA change is part of this pin.

**Status:** retired, never applied to production. Applied in staging (wave 75, 2026-12-06, apply run 47704001466). The production pin stays `execute: false` with `authorization` `pending` and is not to be execute-authorized; SQL 185 (`ops/production-sql-185-apply.md`) made the same change in production (2026-12-07).

**Staging read-live (2026-12-06).** Run 47701295399 (main `ddf7ce204`, after executor inspect run 47700689226 and executor
deploy run 47700965505 (executor CodeSha256 `p07pE99s…` -> `2htMs1xf…`, RevisionId `339fc207…`)), under the owner's words
"Proceed with the SQL 183 staging steps": `already_applied` false, `precondition_failures` `[]`, `prerequisites_missing`
`[]`, predecessors `{}`, the four `loss_draft_tracking` columns, the constraint and the function absent,
`loss_draft_tracking_unexpected_grant_roles` 0. Live `63cb6547e6d4b4bca155e9031c5c9bfcf8f1dc45d5e5ac492638ed46fbef93db`,
equal to the derived pre-state; intended `d18e942f…`. Recorded in the staging pin (`expected_live_definition_sha256`,
`execute: true`, wave 75) under the same words (recorded with wave 75 in `aws/tests/helpers/staging-sql-wave1.mjs`). The
staging apply is a separate run after this pin is merged and the executor is redeployed carrying it. The production pin
stays pending. The staging pin's `commit` and the production pin's `staging_pin_commit` name the commit that added the
file (`4be14216`).

**Staging apply (2026-12-06).** After the staging pin change (#2232, merged to main as `e1713b73` on the owner's "Merge 2232
when green") and an executor refresh carrying it (inspect run 47703346995, deploy run 47703683847), apply run 47704001466
applied SQL 183 in staging (wave 75); read-live run 47704393893 then read the intended `d18e942f…` (`already_applied` true).
SQL 185 later replaced the function in staging (wave 76, apply run 47733993178); the columns, the CHECK and their grants
are SQL 183's there.

**Production inspect (2026-12-06), not applied.** Read-only `--inspect`
(`node scripts/deployment-guard/sql183-loss-draft-inspection-progress-production-apply.mjs --inspect`) through SSM
`2c498ddb-ba28-4a8c-bc7d-3359939501ed` (AWS-RunShellScript, Success, 23:51:02Z to 23:51:08Z) on `i-0c35557c4e5385406`
(under the owner's words "Run it"; stopped again at 23:51:22Z with no command in progress), main `e1713b73` (tarball sha256
`4a01ee7f4b3ec1db78463ed694d5c0577bbfa6e452986d170eee0c94960d21e4`, checked by `sha256sum -c` on the runner, `SOURCE_COMMIT`
matched, staged by `sql53-temporary-transfer.yml` run 47717283057): `ok` true, `read_only` true, `source_ok` true, live
`63cb6547e6d4b4bca155e9031c5c9bfcf8f1dc45d5e5ac492638ed46fbef93db` (every object absent, the expected pre-state),
`prerequisites_missing` `[]`, predecessors `{}`, `definer_writes` ok for all 5, `already_applied` false,
`precondition_failures` `[]`, but `loss_draft_tracking_unexpected_grant_roles` **2**: production's grants on
`public.loss_draft_tracking` are not the shape this file checks for (`checksops` holds a table-level SELECT, INSERT, DELETE
and UPDATE, `authenticated` no table-level privilege; read-only Mortgage Desk access inspect SSM
`ada6cbd9-340b-4303-8d2b-7ecc6d95e927`), so the apply would refuse with `sql183_unexpected_grants`. Narrowing those grants would
take away the table-level UPDATE the API uses, so on the owner's "Option 1" (2026-12-07) SQL 185, the same objects with a
grant check that accepts production's grants, was taken through the guarded path and applied to production on 2026-12-07
(`b3b4079b…` -> `70cfeaac…`; `ops/production-sql-185-apply.md`).

**Retired.** The inspect is recorded in the production pin's `production_inspect`; no pre-state is recorded
(`expected_live_definition_sha256` null), `authorization` stays `pending` and `execute` false. The pin is not to be
execute-authorized: with SQL 185's objects in production, SQL 183's inspect no longer reads its absent pre-state or its
intended fingerprint (the function's audit payload differs), so any apply stops. The migration file is unchanged.

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql183` in
`release-sql-specs.mjs`). Intended `d18e942fc9d44634a1f88f333ea7c7443fad7f1016485e185a167b6165b4e5de`
(`releaseIntendedHash('sql183', file bytes)`):

```
release sql183 v1
function public.aws_loss_draft_return_to_mortgage_agent(uuid, text): lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=search_path=public, pg_temp prosrc=b092de65e2f93c63a98821a5292792b02cbec6391a9c7de9ac2801a26ec547f9 acl=checksops EXECUTE;owner EXECUTE
column public.loss_draft_tracking.inspection_date: date notnull=false default=- acl=authenticated UPDATE;checksops UPDATE
column public.loss_draft_tracking.work_complete_pct: smallint notnull=false default=- acl=authenticated UPDATE;checksops UPDATE
column public.loss_draft_tracking.work_complete_updated_at: timestamp with time zone notnull=false default=- acl=authenticated UPDATE;checksops UPDATE
column public.loss_draft_tracking.work_complete_updated_by: uuid notnull=false default=- acl=authenticated UPDATE;checksops UPDATE
constraint public.loss_draft_tracking loss_draft_tracking_work_complete_pct_range: 32d8f85cafe7cac6232a9ea8be913dcbf7cbae24391b582ff79be6a9211c84f2 validated=true
```

**Expected pre-state (both environments).** Every object absent:

```
release sql183 v1
function public.aws_loss_draft_return_to_mortgage_agent(uuid, text): absent
column public.loss_draft_tracking.inspection_date: absent
column public.loss_draft_tracking.work_complete_pct: absent
column public.loss_draft_tracking.work_complete_updated_at: absent
column public.loss_draft_tracking.work_complete_updated_by: absent
constraint public.loss_draft_tracking loss_draft_tracking_work_complete_pct_range: absent
```

That is `63cb6547e6d4b4bca155e9031c5c9bfcf8f1dc45d5e5ac492638ed46fbef93db` (`releaseStateHash('sql183', {})`), read back
on PostgreSQL 16 by `aws/tests/release-sql183-executor.test.mjs`. Each pin records its own environment's read; neither
value is written into a pin before a run reads it. Any other pre-state is a stop.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present`; `functions_owned_by_login` and `function_acl_replaceable` (the function absent, or owned by the
login with only the grants the file keeps or revokes); `added_columns_absent_or_intended` (each column absent, or as
the file creates it with its column `UPDATE` grants); `altered_relations_owned_by_login` (`loss_draft_tracking`:
`ALTER TABLE` needs the owner); `definer_can_write_relations` (`check_intake_items`, `loss_draft_tracking`,
`mortgage_agent_accounts`, `mortgage_handling_requests`, `mortgage_ops_request_audit`: the login is a superuser or
BYPASSRLS, or owns them without FORCE ROW LEVEL SECURITY). The inspect's
`counts.loss_draft_tracking_unexpected_grant_roles` must be `0` (the file refuses otherwise).

Post-conditions: the intended fingerprint; the table and the function owned by the login; everything else in schema
`public` unchanged. The tools roll back otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: the staging executor must carry SQL 183 first (executor package refresh through the guarded staging
   executor `deploy` mode, its own reviewed run; the package carries the file and the spec). Then `read-live` for
   `sql183-loss-draft-inspection-progress`. Expected `already_applied` false, `precondition_failures` `[]`,
   `prerequisites_missing` `[]`, `counts.loss_draft_tracking_unexpected_grant_roles` `0`, live `63cb6547…`.
   Otherwise stop. Record `LIVE_DEFINITION_SHA256` in the staging pin (`expected_live_definition_sha256`,
   owner-approved `authorization`, `execute: true`, next free wave) in a reviewed change, `apply`, then `read-live`
   again.
2. Production: with the owner's OK for that read, the read-only inspect on the runner
   (`node scripts/deployment-guard/sql183-loss-draft-inspection-progress-production-apply.mjs --inspect`; the
   one-shot's `--phase inspect` refuses at its pin step while the pin is `execute: false`). Expected
   `precondition_failures` `[]`, the count `0`, live `63cb6547…`; otherwise stop. Record `production_inspect`, copy
   `live_definition_sha256` into `expected_live_definition_sha256`, record the staging runs in `staging_acceptance`,
   set an owner-approved `authorization` and `execute: true`, in one reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql183
   --approval-scope sql183 … --phase apply` with the owner's words (authorization phrase
   `ADD_LOSS_DRAFT_INSPECTION_PROGRESS`).
4. Record the apply and retire the pin (`execute: false`). Then the API and website change that writes the columns and
   calls the function.

Rollback (not part of this pin; a reviewed step of its own if ever needed): a new numbered migration that drops the
function, the CHECK and the four columns (after the API stops naming them).
