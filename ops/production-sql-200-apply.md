# Production SQL 200 (Procore project links: which ChecksOps job a Procore project goes with)

| key | file | what it does |
|---|---|---|
| `sql200` | `aws/workflows/sql/200_procore_project_links.sql` (sha256 `aeeff444447fc282322be95093cdb76a66713ed22f273b2eac40ef991cfd8f19`, authored by `5a9be1373`) | Refuses without its prerequisites (`55000 sql200_prerequisite_missing`), unless the applying login can read `claims`, `cash_jobs` and `check_intake_items` past row security (`55000 sql200_definer_cannot_read`), or when a `procore_project_links` table with other columns exists (`55000 sql200_unexpected_table`); then creates the table `procore_project_links` with one tenant SELECT policy and two SECURITY DEFINER functions with EXECUTE for `checksops` only. |

**Why.** Owner 2026-12-17: ChecksOps "inside Procore", "side panel next to projects", a Procore project matches "a
job/claim", "yes start the database PR". Step 1 of the Procore side panel: a ChecksOps panel next to a Procore project
needs to know which ChecksOps job (an insurance claim, a `claims` row, or a cash job, a `cash_jobs` row) that project
goes with, so it can show that job's checks. Nothing records that today.

**What it does.**
- A new table `public.procore_project_links`: `id` uuid (default `gen_random_uuid()`), `tenant_id` uuid NOT NULL,
  `procore_company_id` and `procore_project_id` bigint NOT NULL, both > 0 (`procore_project_links_ids`); `claim_id`
  uuid (foreign key to `claims(id)`) and `cash_job_id` uuid (foreign key to `cash_jobs(id)`), exactly one of the two
  (`procore_project_links_one_job`, SQL 173's rule), both ON DELETE CASCADE (deleting a job removes its link);
  `linked_by` uuid NOT NULL; `created_at`, `updated_at` (NOT NULL DEFAULT `now()`). One link per tenant, Procore company
  and Procore project (`procore_project_links_tenant_project`, unique); two partial indexes for a job's links:
  `(tenant_id, claim_id)` and `(tenant_id, cash_job_id)`. Only the numeric Procore ids are stored: no Procore token,
  secret, name or address.
- RLS on (not forced). One SELECT policy, `aws_select_procore_project_links` TO `authenticated`, exactly the
  tenant-scoped form of `aws/rls/sql/12_final_select_policies.sql`: `aws_is_cross_tenant_reader() OR
  aws_can_access_tenant(tenant_id)`. No INSERT, UPDATE or DELETE policy. Every non-owner grant revoked (the database's
  default privileges for a new table included, as SQL 173), then SELECT for `checksops` and `authenticated` only.
- Two functions (plpgsql, VOLATILE, SECURITY DEFINER, `search_path = public`, `row_security = off`, owned by the
  applying login; EXECUTE revoked from PUBLIC, `anon`, `authenticated` and `service_role`, granted to `checksops`):
  - `aws_procore_project_link_set(p_tenant_id uuid, p_procore_company_id bigint, p_procore_project_id bigint,
    p_claim_id uuid, p_cash_job_id uuid, p_user_id uuid)` returns jsonb `{link, replaced}`. The caller: `p_user_id` is
    the signed-in user (`auth.uid()`) and a member of `p_tenant_id` by SQL 90's `aws_can_write_tenant`, else `42501
    procore_project_link_forbidden`. Inputs, else `22023 procore_project_link_invalid: <what>`: both Procore ids > 0 and
    exactly one job. The job: a cash job whose `tenant_id` is the tenant, or a claim of the tenant by the API's own rule
    (`claimBelongsToTenant`: `claims.org_id` is the tenant, or `org_id` is NULL and one of the tenant's checks carries
    the claim), else `P0002 procore_project_link_job_not_found` (the same answer for another tenant's job). A second
    call for the same Procore project moves the link to the new job (`replaced` true).
  - `aws_procore_project_link_clear(p_tenant_id uuid, p_procore_company_id bigint, p_procore_project_id bigint, p_user_id
    uuid)` returns boolean: the same caller check; removes the tenant's link for that Procore project; false when there
    is none.
- Idempotent: `CREATE TABLE` / `INDEX IF NOT EXISTS`, `DROP POLICY IF EXISTS` before `CREATE POLICY`, the ACL reset,
  `CREATE OR REPLACE FUNCTION`; when everything is already in place it notices `sql200_already_current`.

**Not changed:** no existing table, column, constraint, index, trigger, policy, grant, function or row. `claims`,
`cash_jobs` and `check_intake_items` are only read; the two foreign keys add only PostgreSQL's internal referential
triggers on `claims` and `cash_jobs` (as SQL 173's). Nothing writes or reads a link until the API calls the functions:
its own later steps (the panel's sign-in and link routes through a Lambda change, the panel page and its
`frame-ancestors` header through a website change), each after this pin is applied. No API, Lambda or SPA change is
part of this pin.

**Status:** applied in staging (wave 92, 2026-12-18, apply run 50197889133); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `1e0be375-2262-4aab-a267-f878b674b114`, 2026-12-18) by the owner-approved pin change; applied to production (2026-12-18); the production pin is retired (`execute: false`).

**Staging read-live (2026-12-17).** Run 50170581991 (main `4600d82f`, after executor inspect run 50168702706, which read
the live executor `Xsxz2uMMuah/7UplsfljUk1fSgeU83r8KipGY1l4cb8=` without main's package (it adds only
`sql/200_procore_project_links.sql` and supersedes the three release-engine modules, no collisions), and executor deploy
run 50169799650, which left it at `yInJzKSXjy6RqiwKOdF238vjmfLLfyLNNPU9iB13BJw=`, under the owner's "start SQL 200
staging", "Yes" to merging PR 2550 and "Yes approved" to the executor deploy): `already_applied` false,
`precondition_failures` `[]`, `prerequisites_missing` `[]`, `predecessors` `{}`, `successors_applied` `[]`. Live
`59c91b7a7e29a350f62064fc3269ae7fab23f69248bedb88fe1488ec50a9fea7`, equal to the derived absent pre-state (below); intended
`8b13d4e43ed8ec0b180cfbc0e9d01daa2ea68416db86fe3c30760eb926b4b857`. Recorded in the staging pin
(`expected_live_definition_sha256`, `execute: true`, wave 92) on the owner's approval of this pin PR (recorded with wave
92 in `aws/tests/helpers/staging-sql-wave1.mjs`). The staging apply is a separate run after this pin is merged and the
executor is redeployed carrying it. The production pin stays pending; production has not been read for SQL 200.

**Staging apply (2026-12-18).** After the staging pin change (#2560, merged to main as `0923fc2b`), executor inspect run
50174793750 read the live executor without the new pin (it supersedes only `lib/sql-executor-auth.mjs`, no collisions) and
deploy run 50182605087 deployed main `0923fc2b` (CodeSha256 `IKRU7rKRI83n3NesXFk7IOTU/4tKka5V9R6EFUA2E2s=`). Read-live run
50183180197 (main `0923fc2b`) read `59c91b7a…` again (`pin_executable` true, `apply_preconditions_met` true). Apply run
50197889133 applied SQL 200 in staging (wave 92, pin commit `380a5621`) under the owner's "Yes" to the staging apply:
receipt result `applied`, before `59c91b7a…`, after `8b13d4e4…` (the pin's intended). Read-live run 50198404135 (main
`0923fc2b`) then read the intended `8b13d4e4…` (`already_applied` true, `precondition_failures` `[]`). This is the
production pin's staging acceptance; production's pre-state is read by the production inspect.

**Production inspect (2026-12-18).** Read-only `--inspect`
(`node scripts/deployment-guard/sql200-procore-project-links-production-apply.mjs --inspect`) through SSM
`1e0be375-2262-4aab-a267-f878b674b114` (AWS-RunShellScript, 01:30:24Z-01:30:29Z) on `i-0c35557c4e5385406` (under the
owner's "Yes" to the read-only production check; the runner was started from stopped for it, SSM Online at about
01:30:09Z, and read as stopped again at 01:31:02Z), main `0923fc2b` (tarball sha256
`da23eb1dae617b2a1f5440ff57422ab6e490ee8d21c8b73ffb43072210ec862c`, checked by `sha256sum -c` on the runner,
`SOURCE_COMMIT` matched, staged by transfer run 50201298903): exit 0, `ok` true, `read_only` true, `source_ok` true,
`pin_execute` false, connected as `checksops_admin`, `already_applied` false, `missing_dependencies` `[]`,
`prerequisites_missing` `[]`, `predecessors` `{}`, `precondition_failures` `[]`; the table, its policy and both functions
absent, `claims`, `cash_jobs` and `check_intake_items` writable by the definer. Live
`59c91b7a7e29a350f62064fc3269ae7fab23f69248bedb88fe1488ec50a9fea7`, the derived absent pre-state and staging's pre-state.
The one-shot's `--phase inspect` reads only an execute-authorized pin, so the pre-pin read is the tool's own `--inspect`
(step 2 below), as for SQL 193 to SQL 198. Recorded in the production pin (`production_inspect`,
`expected_live_definition_sha256`, `staging_acceptance`, `execute: true`) by the owner-approved pin change.

**Production apply (2026-12-18).** After the pin change (#2562, merged to main as `977dcc66` on the owner's "Yes"),
transfer run 50289348296 (`sql53-temporary-transfer.yml`) staged main `977dcc66` (tarball sha256
`c3267211f1cbef95f840ea5624983aa88aaa1ed42d276cb677cccaf585f96203`, checked by `sha256sum -c` on the runner;
`SOURCE_COMMIT` matched). The owner's words for the run: "Yes", answering "Do you approve the SQL 200 change on the
production database?" (passed verbatim as the approval statement, `--approval-scope sql200`, workstream
`prod-sql200-procore-project-links-20261218`). Runner: started from stopped for the two commands (running and SSM Online at
11:52:57Z) and stopped afterwards (read as stopped at 11:54:53Z).

One-shot `--phase inspect` (SSM `07d73405-b866-4824-9f95-9a5d9bef1b4b`, 11:53:10Z to 11:53:25Z, Success, EXIT=0, run
`0fb8ebc3-7058-4b20-8b34-110638d00af4`): live `59c91b7a…` (`live_matches_expected` true, `already_applied` false,
`precondition_failures` `[]`), contracts ok.

One-shot `--phase apply` (SSM `5ce8bf15-dc38-4506-811e-b9f35b9b5a63`, 2026-12-18T11:54:10Z to 11:54:24Z, Success, EXIT=0, run
`27f7667f-4965-4ca3-bfe0-e17f88eb3879`, one_use_id `sql200-prod-54a5ecc8-9d54-41f5-bc62-58532a73a76c`): all 11 steps ok; its inspect step read
live `59c91b7a…` (`live_matches_expected` true, `precondition_failures` `[]`); contracts claim-ledger (4/4),
tenant-isolation (6/6) and financial-write-protections (45/45) ok; receipt `59c91b7a…` →
`8b13d4e43ed8ec0b180cfbc0e9d01daa2ea68416db86fe3c30760eb926b4b857` (intended), result `applied`; post-apply inspect
`already_applied` true, `precondition_failures` `[]`, `procore_project_links` (RLS on, 9 columns, one policy), its policy
and both functions intended; unrelated catalog `53478ae9…`; `manifest_sha256` `86b4ae24…`, `manifest_deleted` true.

Each command printed `sha256sum -c` OK, `SOURCE_COMMIT_OK` and `EXIT=0`, then the one-shot's output gzip-compressed and
base64-encoded, so the SSM output's 24,000-character limit could not cut it. The apply's, decoded, is 24090 bytes of JSON,
sha256 `85a8b9782e6aa1ae05b8710947ac809230952135bb9c1dc2d6ce787042ec9370` (top-level `ok` true, `errors` `[]`). The pin's
`applied` is `details.applied` unchanged (sha256 `a3088d742b4d207b5ffc09562646b1f1c2761e8eceb615d7db866ce91e06f349` of its
compact JSON), with `source_staged_by`, the SSM command ids (inspect `07d73405`, apply `5ce8bf15`), `steps`,
`manifest_sha256`, `manifest_deleted`, `migration_source_sha256` and an `operator_note` added. `execute` is false again.
The apply wrote no row. Not verified: the owner had not reported a production acceptance when this was recorded. Nothing
calls the functions yet: the API (PR #2552) and the side panel page (PR #2553) are separate changes.

## Order

No predecessor in the release engine. The file needs SQL 90's `aws_can_write_tenant(uuid)` (membership only; applied in
both environments since 2026-10-19) and the AWS RLS helpers `aws_can_access_tenant(uuid)` and
`aws_is_cross_tenant_reader()` as prerequisites, and refuses with `sql200_prerequisite_missing` without them.

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql200` in
`release-sql-specs.mjs`). Intended `8b13d4e43ed8ec0b180cfbc0e9d01daa2ea68416db86fe3c30760eb926b4b857`:

```
release sql200 v1
function public.aws_procore_project_link_set(uuid, bigint, bigint, uuid, uuid, uuid): lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=row_security=off;search_path=public prosrc=e534277bbddce12aba8a0a173a7dc8e9f3b3f699268c4def154ebcea8df8ab15 acl=checksops EXECUTE;owner EXECUTE
function public.aws_procore_project_link_clear(uuid, bigint, bigint, uuid): lang=plpgsql vol=v parallel=u secdef=true result=boolean config=row_security=off;search_path=public prosrc=48658cb8b011505ebd583e70269088485aa891f743140935f7f8c8f57c60f6d9 acl=checksops EXECUTE;owner EXECUTE
policy public.procore_project_links aws_select_procore_project_links: cmd=SELECT permissive=true roles=authenticated qual=c59d102e8d4c01d657b473808a93f48932923975af10092a79d92ee85e88565c with_check=-
table public.procore_project_links: kind=r rls=true forced=false
table public.procore_project_links column id: uuid notnull=true default=eea9a3e7c2abe43835e2a6fdf92a7d1e6f145ad6dfbfd243fc5d395e5b390a33 acl=
table public.procore_project_links column tenant_id: uuid notnull=true default=- acl=
table public.procore_project_links column procore_company_id: bigint notnull=true default=- acl=
table public.procore_project_links column procore_project_id: bigint notnull=true default=- acl=
table public.procore_project_links column claim_id: uuid notnull=false default=- acl=
table public.procore_project_links column cash_job_id: uuid notnull=false default=- acl=
table public.procore_project_links column linked_by: uuid notnull=true default=- acl=
table public.procore_project_links column created_at: timestamp with time zone notnull=true default=28a4dae0461e17af56e979c2095abfbe0bfc45fe9ca8abf3144338a518a1bb8f acl=
table public.procore_project_links column updated_at: timestamp with time zone notnull=true default=28a4dae0461e17af56e979c2095abfbe0bfc45fe9ca8abf3144338a518a1bb8f acl=
table public.procore_project_links constraint procore_project_links_cash_job_id_fkey: adcb213e7d4f65fea29c61cdbe1c610ffb64dad267c900064062f8ea463ce95f validated=true
table public.procore_project_links constraint procore_project_links_claim_id_fkey: 8e6ceb3c09550af4b0df82a10bb271830654a3a3680515ae478a7d2f774e7102 validated=true
table public.procore_project_links constraint procore_project_links_ids: 582d9834cdcf8fcc3e5b45fd16b7e4deeba0bbe7f4cfca30f8493fe3f411c5e0 validated=true
table public.procore_project_links constraint procore_project_links_one_job: a1f1299015c1f2f2f936b46122f5ff5ca0d474fd507589f6bc6210e196d36758 validated=true
table public.procore_project_links constraint procore_project_links_pkey: 8c8464f42472e42ee190fc91ca8db79b5351d3a4609040516578d229c56f6fa5 validated=true
table public.procore_project_links index procore_project_links_pkey: c21d60a41bc96ce02ced862b9604bff79ed907eedf4ab7a663cca096e8994aea
table public.procore_project_links index procore_project_links_tenant_cash_job_idx: 6189a4cb1344d64d59beec2666dbfcc94a2eeaddcf8266f46ab077b62bbe0183
table public.procore_project_links index procore_project_links_tenant_claim_idx: aa1a700bc902dc82881195c63297c21070fc4ce74580f2f69c9def6f3fb7501a
table public.procore_project_links index procore_project_links_tenant_project: 41fcf2b8c28c12196944255e928ec093c102d20619cc4a371524efd060fe85a8
table public.procore_project_links policies: aws_select_procore_project_links
table public.procore_project_links triggers: 
table public.procore_project_links acl: authenticated SELECT;checksops SELECT
```

**Expected pre-state (both environments).** Everything absent:

```
release sql200 v1
function public.aws_procore_project_link_set(uuid, bigint, bigint, uuid, uuid, uuid): absent
function public.aws_procore_project_link_clear(uuid, bigint, bigint, uuid): absent
policy public.procore_project_links aws_select_procore_project_links: absent
table public.procore_project_links: absent
```

That is `59c91b7a7e29a350f62064fc3269ae7fab23f69248bedb88fe1488ec50a9fea7` (`releaseStateHash('sql200', {})`). Each pin
records its own environment's read; neither value is written into a pin before a run reads it. A pre-state other than
this one is a stop.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present` (`claims`, `cash_jobs`, `check_intake_items`, `tenant_users` and the columns the functions
read, `aws_can_write_tenant(uuid)`, `aws_can_access_tenant(uuid)`, `aws_is_cross_tenant_reader()`, `auth.uid()`,
`gen_random_uuid()`, the roles `checksops` and `authenticated`); `definer_can_write_relations` on `claims`,
`cash_jobs` and `check_intake_items` (the set function reads them past row security); `created_tables_absent_or_intended`;
`functions_owned_by_login`, `function_results_match` and `function_acl_replaceable` (each function absent, or owned by
the login with the same result type and only the ACL entries the file sets).

Post-conditions: the intended fingerprint; the new table and functions owned by the login; everything else in schema
`public` unchanged. The tools roll back otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: the staging executor must carry SQL 200 first (executor package refresh through the guarded staging executor
   `deploy` mode, its own reviewed run). Then `read-live` for `sql200-procore-project-links`. Expected `already_applied`
   false, `precondition_failures` `[]`, `prerequisites_missing` `[]`, `predecessors` `{}`, live `59c91b7a…`. Otherwise
   stop. Record `LIVE_DEFINITION_SHA256` in the staging pin (`expected_live_definition_sha256`, owner-approved
   `authorization`, `execute: true`) in a reviewed change, `apply`, then `read-live` again.
2. Production: with the owner's OK for that read, the read-only inspect on the runner
   (`node scripts/deployment-guard/production-sql-one-shot.mjs --migration sql200 … --phase inspect`); record
   `production_inspect`, copy `live_definition_sha256` into `expected_live_definition_sha256`, record the staging runs in
   `staging_acceptance`, set an owner-approved `authorization` and `execute: true`, in one reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql200
   --approval-scope sql200 … --phase apply` with the owner's words (authorization phrase `LINK_PROCORE_PROJECTS`).
4. Record the apply and retire the pin (`execute: false`).
5. Then the API (the panel's sign-in, and routes that call `aws_procore_project_link_set` /
   `aws_procore_project_link_clear` with the signed-in user and read the linked job's checks) and the website (the
   panel page, allowed in a Procore frame only), each its own PRs and runs with the owner's words.

Rollback (not part of this pin; a reviewed step of its own if ever needed): drop the two functions and the table. The
recorded links are lost; nothing else depends on them.
