# Production SQL 202 (ClaimTitan connections and claim links)

| key | file | what it does |
|---|---|---|
| `sql202` | `aws/workflows/sql/202_claimtitan_connections.sql` (sha256 `b0e363325e51c05bcc498a07a3e91478527b66dd885aa77920830fa4a71e6e0a`, authored by `e0d515ca7`) | Refuses without its prerequisites (`55000 sql202_prerequisite_missing`), unless the applying login can read `claims` and `check_intake_items` past row security (`55000 sql202_definer_cannot_read`), or when a `claimtitan_connections` or `claimtitan_claim_links` table with other columns exists (`55000 sql202_unexpected_table`); then creates the two tables with one tenant SELECT policy each and five SECURITY DEFINER functions with EXECUTE for `checksops` only. |

**Why.** Owner 2026-12-18/19: "Can we start looking at claim titan integration and ChecksOps with what we have", the
design `docs/CLAIMTITAN_INTEGRATION_DESIGN.md` (PR 2589, decisions D1-D5 accepted), "Start the migration PR", and "Yes
if that makes the most sense" to keeping the ClaimTitan token in AWS Secrets Manager like Procore's. Step 2 of the
design's delivery plan: a company connects ChecksOps to its ClaimTitan team, and ChecksOps imports that team's claims.
The API needs to keep, per company, which ClaimTitan team it is connected to and how far the import has read, and
which ClaimTitan claim goes with which ChecksOps claim. Nothing records that today.

**What it does.**
- A new table `public.claimtitan_connections`, one row per company and ClaimTitan team (unique
  `claimtitan_connections_tenant_team`): `tenant_id`; ClaimTitan's `team_id` and `ct_user_id` (bigint > 0) and
  `team_name` (1-200 characters); `ct_user_email` (3-320 characters with an @, the ClaimTitan user the token acts as,
  shown as "connected as"); `status` `active`, `needs_reconnect` or `disconnected`; `refresh_cursor` (the highest
  ClaimTitan `updated_at` fully processed), `last_refresh_at`, `last_error_code` (`a-z`, `0-9`, `_`, at most 80),
  `last_error_at`; `notes_enabled` (false; the design's Phase B switch, set by nothing here); `connected_by`,
  `connected_at`, `disconnected_by`, `disconnected_at`, `created_at`, `updated_at`. A partial index of active
  connections for the refresh job. **No token, password or other credential column**: the API keeps each company's
  ClaimTitan token in AWS Secrets Manager (one secret per company, as Procore's), never in the database.
- A new table `public.claimtitan_claim_links`, one row per ClaimTitan claim a connection imported or linked:
  `tenant_id`; `connection_id` (foreign key to `claimtitan_connections(id)`; a connection is never deleted, only
  marked disconnected); `ct_claim_id` (bigint > 0); `claim_id` (foreign key to `claims(id)` ON DELETE CASCADE);
  `match_method` `created`, `matched_claim_number` or `manual`, `linked_by` set exactly for `manual`;
  `ct_updated_at`, `last_synced_at`, `stale`; `created_at`, `updated_at`. One-to-one within a connection: unique
  `(connection_id, ct_claim_id)` and `(connection_id, claim_id)`; an index on `(tenant_id, claim_id)`.
- Both tables: RLS on (not forced). One SELECT policy each TO `authenticated`, exactly the tenant-scoped form of
  `aws/rls/sql/12_final_select_policies.sql`: `aws_is_cross_tenant_reader() OR aws_can_access_tenant(tenant_id)`. No
  INSERT, UPDATE or DELETE policy. Every non-owner grant revoked (default privileges included, as SQL 200), then
  SELECT for `checksops` and `authenticated` only.
- Five functions (plpgsql, VOLATILE, SECURITY DEFINER, `search_path = public`, `row_security = off`, owned by the
  applying login; EXECUTE revoked from PUBLIC, `anon`, `authenticated` and `service_role`, granted to `checksops`).
  A member action requires `p_user_id` to be the signed-in user (`auth.uid()`) and a member of the company by SQL 90's
  `aws_can_write_tenant` (membership only), else `42501 claimtitan_forbidden`:
  - `aws_claimtitan_connection_save(p_tenant_id uuid, p_team_id bigint, p_team_name text, p_ct_user_id bigint,
    p_ct_user_email text, p_user_id uuid)` returns jsonb `{connection, reconnected}`: a member connected (or
    reconnected) the company, after the API saved the token. Inputs, else `22023 claimtitan_invalid: <what>`. A
    reconnect returns the team's row to `active` with the new user and clears its error and disconnect fields; it
    keeps `refresh_cursor` and the links.
  - `aws_claimtitan_connection_disconnect(p_tenant_id uuid, p_connection_id uuid, p_user_id uuid)` returns boolean: a
    member disconnected; links and imported claims are kept (design D5).
  - `aws_claimtitan_connection_refresh_result(p_connection_id uuid, p_outcome text, p_cursor timestamptz,
    p_error_code text)` returns the status: the refresh job records one run. `ok` moves the cursor forward only and
    clears the error; `error` records it; `unauthorized` (ClaimTitan answered 401) sets `needs_reconnect`. A
    disconnected connection is not changed.
  - `aws_claimtitan_claim_link_record(p_connection_id uuid, p_ct_claim_id bigint, p_claim_id uuid, p_match_method
    text, p_ct_updated_at timestamptz, p_user_id uuid)` returns jsonb `{link, created}`. `manual` is a member's
    action (caller check against the connection's company); `created` and `matched_claim_number` are the import's and
    take no user. The connection must be active (`55000 claimtitan_connection_not_active`); the claim must be the
    company's by SQL 173's rule (`org_id` the company, or `org_id` NULL and one of the company's checks carries it),
    else `P0002 claimtitan_claim_not_found`; the import never moves an existing link to another claim (`55000
    claimtitan_link_conflict`); a claim already linked to another ClaimTitan claim of the connection is refused
    (`23505 claimtitan_link_claim_taken`).
  - `aws_claimtitan_claim_link_mark_stale(p_connection_id uuid, p_ct_claim_id bigint)` returns boolean: the refresh
    job marks a link stale (ClaimTitan answered 404); the ChecksOps claim is kept.
- Idempotent: `CREATE TABLE` / `INDEX IF NOT EXISTS`, `DROP POLICY IF EXISTS` before `CREATE POLICY`, the ACL reset,
  `CREATE OR REPLACE FUNCTION`; when everything is already in place it notices `sql202_already_current`.

**Not changed:** no existing table, column, constraint, index, trigger, policy, grant, function or row. `claims` and
`check_intake_items` are only read; the `claim_id` foreign key adds only PostgreSQL's internal referential triggers on
`claims`. No claim is created or changed here: creating and updating claims from ClaimTitan is the API step's. Nothing
writes or reads the tables until the API calls the functions: its own later steps (the IAM permission for the
per-company secrets, the connect and settings routes, the refresh job), each after this pin is applied. No API, Lambda
or SPA change is part of this pin.

**Status:** applied in staging (wave 94, 2026-12-19, apply run 50435533670); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `657938f1-cc95-4aa7-b66b-fed663f64094`, 2026-12-19) by the owner-approved pin change; applied to production (2026-12-19); the production pin is retired (`execute: false`).

**Staging read-live (2026-12-19).** Run 50429472575 (main `198ab1d1`, after executor inspect run 50428520464, which read
the live executor `UP24bt8Rnabpc1qkVoFhtXbDrU3eEvLCsk2dsm8KZis=` without main's package (it adds only
`sql/202_claimtitan_connections.sql` and supersedes the three release-engine modules, no collisions), and executor
deploy run 50428962729, which left it at `JrpHxzvwuFXwUXJoXdqa9jb9WyQenEKFMVi1SYmeqvU=`, under the owner's "Merge 2600"
and "Yes" to the two staging runs): `already_applied` false, `precondition_failures` `[]`,
`claims_claim_number_unique` 1 (staging's `claims.claim_number` is unique across all companies: the design's V1 holds on
staging). Live `79bf0dd13ff307cd724cfb7addae348901d0ad9517fb5cbcc4ab17d82d548a7e`, equal to the derived absent pre-state
(below); intended `ddcd9d598594e8525329f8bdecbc6fd21649b8dcc5b7f1144e9c4a281683bed5`. Recorded in the staging pin
(`expected_live_definition_sha256`, `execute: true`, wave 94) on the owner's approval of this pin PR ("Yes" to opening
the staging pin PR; recorded with wave 94 in `aws/tests/helpers/staging-sql-wave1.mjs`). The staging apply is a separate
run after this pin is merged and the executor is redeployed carrying it. The production pin stays pending; production
has not been read for SQL 202.

**Staging apply (2026-12-19).** After the staging pin change (#2602, merged to main as `1c07993d`), inspect run 50434244624
and deploy run 50434682800 (main `1c07993d`) redeployed the executor carrying it (CodeSha256
`JrpHxzvwuFXwUXJoXdqa9jb9WyQenEKFMVi1SYmeqvU=` before, `o6KDub/EWrIlZDxFiicdOdPsay47H2Wka2mg7bDCu+0=` after), and read-live
run 50435087861 read `79bf0dd1…` again. Apply run 50435533670 applied SQL 202 in staging (wave 94, pin commit `07cf2039`,
expected `79bf0dd1…`, under the owner's "Yes" to "refresh the staging executor, apply SQL 202 to staging, then read the
state again"): result `applied`, `ok` true, before `79bf0dd1…`, after `ddcd9d59…` (the pin's intended; the two tables,
their policies and the five functions intended). The confirming read-live run 50435971946 was refused before reading
(main had moved to `f4d34801` past the approved commit); read-live run 50506516377 (main `7c12a5e1`, under the owner's
"Yes" to running it at whatever main is when it starts, with SQL 202's file and pin unchanged) then read the intended
`ddcd9d59…` (`already_applied` true, `precondition_failures` `[]`, `claims_claim_number_unique` 1). This is the
production pin's staging acceptance; production's pre-state is read by the production inspect.

**Production inspect (2026-12-19).** Read-only `--inspect`
(`node scripts/deployment-guard/sql202-claimtitan-connections-production-apply.mjs --inspect`) through SSM
`657938f1-cc95-4aa7-b66b-fed663f64094` (AWS-RunShellScript, 16:09:38Z-16:09:43Z, Success) on `i-0c35557c4e5385406`
(under the owner's "Yes" to "Should I run the read-only SQL 202 production inspect and then open the production pin
PR?"; the runner was started from stopped for it, running and SSM Online by 16:09:23Z, and read as stopped again at
16:10:05Z), main `7c12a5e1` (tarball sha256 `49df3058c9337ef9c1ce3d38f14fc92bc1588810ccfe0e033658db4517f22a2a`, checked by
`sha256sum -c` on the runner, `SOURCE_COMMIT` matched, staged by transfer run 50508999392): exit 0, `ok` true,
`read_only` true, `source_ok` true, `pin_execute` false, connected as `checksops_admin`, `already_applied` false,
`missing_dependencies` `[]`, `prerequisites_missing` `[]`, `predecessors` `{}`, `precondition_failures` `[]`; the two
tables, their policies and the five functions absent (`acl` `[]`), `claims` and `check_intake_items` readable by the
definer; `claims_claim_number_unique` 1 (the design's V1 holds in production). Live
`79bf0dd13ff307cd724cfb7addae348901d0ad9517fb5cbcc4ab17d82d548a7e`, the derived absent pre-state and staging's pre-state. The one-shot's `--phase
inspect` reads only an execute-authorized pin, so the pre-pin read is the tool's own `--inspect`, as for SQL 193 to SQL
203. Recorded in the production pin (`production_inspect`, `expected_live_definition_sha256`, `staging_acceptance`,
`execute: true`) by the owner-approved pin change.

**Production apply (2026-12-19).** After the pin change (#2620, merged to main as `781e433a`), transfer run 50511068997
(`sql53-temporary-transfer.yml`) staged main `781e433a` (tarball sha256
`232e2957caed229dda26c54f99c957ce44236919e0d85e4e89d53c7b4a5da3f6`, checked by `sha256sum -c` on the runner;
`SOURCE_COMMIT` matched). The owner's words for the run: "Run the SQL 202 production apply, CONNECT_CLAIMTITAN" (passed
verbatim as the approval statement, `--approval-scope sql202`, workstream `prod-sql202-claimtitan-connections-20261219`).
Runner `i-0c35557c4e5385406`: started from stopped for the run, stopped afterwards (read as stopped at 16:33:56Z). Two
AWS-managed SSM commands queued when the runner started (AWS-ConfigureAWSPackage, AmazonInspector2-ConfigureInspectorSsmPlugin)
were let finish before the SQL commands were sent; neither is a SQL command.

One-shot `--phase inspect` (SSM `f1d673f7-bcfe-4152-aa19-9d929258cb7a`, 16:32:16Z to 16:32:27Z, read-only, run
`8801c2a4-99c1-4f92-a884-2d13fea5a6fe`): live `79bf0dd1…`, `live_matches_expected` true, `apply_preconditions_met` true,
`precondition_failures` `[]`; its output, sha256 `073f3631937bc10f71267444cbd0a22ea082fa867285cffeefb2c67c10d8b7ec`, was
returned in the command's stdout.

One-shot `--phase apply` (SSM `0ceb23a7-beba-47d8-b267-d033a030d0d2`, 2026-12-19T16:33:06Z to 16:33:20Z, Success, EXIT=0,
run `8507ce68-59aa-4701-bf76-100cad981e8c`, one_use_id `sql202-prod-0273f1b2-df32-47e3-ace3-16edf3712f95`): all 11 steps
ok; its inspect step read live `79bf0dd1…` (`live_matches_expected` true, `precondition_failures` `[]`); contracts
claim-ledger (4/4), tenant-isolation (6/6) and financial-write-protections (45/45) ok; receipt `79bf0dd1…` →
`ddcd9d598594e8525329f8bdecbc6fd21649b8dcc5b7f1144e9c4a281683bed5` (intended), result `applied`; post-apply inspect
`already_applied` true, `precondition_failures` `[]`, `claimtitan_connections` and `claimtitan_claim_links` intended (RLS
on, one policy each), the five functions intended (`checksops` EXECUTE and the owner's), `claims_claim_number_unique` 1;
unrelated catalog `cbe5292b…`; `manifest_sha256` `a070f9d3…`, `manifest_deleted` true.

The apply printed `sha256sum -c` OK and `EXIT=0`, then the one-shot's output gzip-compressed and base64-encoded, so the
SSM output's 24,000-character limit could not cut it. Decoded, it is 32732 bytes of JSON, sha256
`e1609b18f7e17ecd347358af83dbafead4a34740977a3cba79afc7c919d58378` (top-level `ok` true, `errors` `[]`). The pin's
`applied` is `details.applied` unchanged (sha256 `4fc88d9bb1b7a2753e02a3d9aaf0fd61b6050375d9a0a9771d9d2585aacc149d` of its
compact JSON), with `source_staged_by`, the SSM command ids (inspect `f1d673f7`, apply `0ceb23a7`), `steps`,
`manifest_sha256`, `manifest_deleted`, `migration_source_sha256` and an `operator_note` added. `execute` is false again.
The apply wrote no row. Not verified: the owner had not reported a production acceptance when this was recorded. Nothing
calls the functions yet: the IAM permission for the per-company ClaimTitan secrets, the connect and settings routes and
the refresh job are later, separate changes.

## Order

No predecessor in the release engine. The file needs SQL 90's `aws_can_write_tenant(uuid)` (membership only; applied in
both environments since 2026-10-19) and the AWS RLS helpers `aws_can_access_tenant(uuid)` and
`aws_is_cross_tenant_reader()` as prerequisites, and refuses with `sql202_prerequisite_missing` without them.

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql202` in
`release-sql-specs.mjs`). Intended `ddcd9d598594e8525329f8bdecbc6fd21649b8dcc5b7f1144e9c4a281683bed5`:

```
release sql202 v1
function public.aws_claimtitan_connection_save(uuid, bigint, text, bigint, text, uuid): lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=row_security=off;search_path=public prosrc=d6fd6cade265e0bda0688ca06f08939370a2e8623ebddd3bff886af3114ca172 acl=checksops EXECUTE;owner EXECUTE
function public.aws_claimtitan_connection_disconnect(uuid, uuid, uuid): lang=plpgsql vol=v parallel=u secdef=true result=boolean config=row_security=off;search_path=public prosrc=983e6bc6b605f0e915565a81de803a1d6cc54b27b8597527fcb3ccaad8385151 acl=checksops EXECUTE;owner EXECUTE
function public.aws_claimtitan_connection_refresh_result(uuid, text, timestamp with time zone, text): lang=plpgsql vol=v parallel=u secdef=true result=text config=row_security=off;search_path=public prosrc=f8b992e4585ddfa99c01a15083a28089c6a3271edafaed31e9dca15143c10ac1 acl=checksops EXECUTE;owner EXECUTE
function public.aws_claimtitan_claim_link_record(uuid, bigint, uuid, text, timestamp with time zone, uuid): lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=row_security=off;search_path=public prosrc=d8913a753338c5e45e153ad6ef8e7259ab4782ad65c1c500ffdae42f715396de acl=checksops EXECUTE;owner EXECUTE
function public.aws_claimtitan_claim_link_mark_stale(uuid, bigint): lang=plpgsql vol=v parallel=u secdef=true result=boolean config=row_security=off;search_path=public prosrc=8dbebf13a870869b2984ac499a8fbb2e189b56d5272ce45e0ee105488389df5d acl=checksops EXECUTE;owner EXECUTE
policy public.claimtitan_connections aws_select_claimtitan_connections: cmd=SELECT permissive=true roles=authenticated qual=c59d102e8d4c01d657b473808a93f48932923975af10092a79d92ee85e88565c with_check=-
policy public.claimtitan_claim_links aws_select_claimtitan_claim_links: cmd=SELECT permissive=true roles=authenticated qual=c59d102e8d4c01d657b473808a93f48932923975af10092a79d92ee85e88565c with_check=-
table public.claimtitan_connections: kind=r rls=true forced=false
table public.claimtitan_connections column id: uuid notnull=true default=eea9a3e7c2abe43835e2a6fdf92a7d1e6f145ad6dfbfd243fc5d395e5b390a33 acl=
table public.claimtitan_connections column tenant_id: uuid notnull=true default=- acl=
table public.claimtitan_connections column team_id: bigint notnull=true default=- acl=
table public.claimtitan_connections column team_name: text notnull=true default=- acl=
table public.claimtitan_connections column ct_user_id: bigint notnull=true default=- acl=
table public.claimtitan_connections column ct_user_email: text notnull=true default=- acl=
table public.claimtitan_connections column status: text notnull=true default=bc587d16fe04f2dc435392330ab3f1d862259110e3f739541615410e35793930 acl=
table public.claimtitan_connections column refresh_cursor: timestamp with time zone notnull=false default=- acl=
table public.claimtitan_connections column last_refresh_at: timestamp with time zone notnull=false default=- acl=
table public.claimtitan_connections column last_error_code: text notnull=false default=- acl=
table public.claimtitan_connections column last_error_at: timestamp with time zone notnull=false default=- acl=
table public.claimtitan_connections column notes_enabled: boolean notnull=true default=fcbcf165908dd18a9e49f7ff27810176db8e9f63b4352213741664245224f8aa acl=
table public.claimtitan_connections column connected_by: uuid notnull=true default=- acl=
table public.claimtitan_connections column connected_at: timestamp with time zone notnull=true default=28a4dae0461e17af56e979c2095abfbe0bfc45fe9ca8abf3144338a518a1bb8f acl=
table public.claimtitan_connections column disconnected_by: uuid notnull=false default=- acl=
table public.claimtitan_connections column disconnected_at: timestamp with time zone notnull=false default=- acl=
table public.claimtitan_connections column created_at: timestamp with time zone notnull=true default=28a4dae0461e17af56e979c2095abfbe0bfc45fe9ca8abf3144338a518a1bb8f acl=
table public.claimtitan_connections column updated_at: timestamp with time zone notnull=true default=28a4dae0461e17af56e979c2095abfbe0bfc45fe9ca8abf3144338a518a1bb8f acl=
table public.claimtitan_connections constraint claimtitan_connections_email: 84f6fb1d198521c23a3cc9532d963c98c0cf67144bad07ad521067cb98148abc validated=true
table public.claimtitan_connections constraint claimtitan_connections_error_code: 671df1ab66f6bbb2e0a23d5a54b8f082350835f7a2ee0f6390b1966141a775a0 validated=true
table public.claimtitan_connections constraint claimtitan_connections_ids: a360de99978cb44344090d67c09cce56956957cfd5d16ffa07aec89b5fe89757 validated=true
table public.claimtitan_connections constraint claimtitan_connections_pkey: 8c8464f42472e42ee190fc91ca8db79b5351d3a4609040516578d229c56f6fa5 validated=true
table public.claimtitan_connections constraint claimtitan_connections_status: 6c6db126448d0f7726d930e3f0c1fbcbb6e38693711f03cc8ff023a0106cecbd validated=true
table public.claimtitan_connections constraint claimtitan_connections_team_name: 0f34114a5d0b2c4fdf9c32ad748743495675c0a634d238ea2198750abcd99530 validated=true
table public.claimtitan_connections index claimtitan_connections_active_idx: e23e3bf900ebbd840fd5d4e67ceedba03552b4b3cc589df0f7c7e6603d9412a0
table public.claimtitan_connections index claimtitan_connections_pkey: 13f15e3e2886e4afe2d081e60477803d3c8855bf36a715e8b9c5d433143ca96d
table public.claimtitan_connections index claimtitan_connections_tenant_team: e20268252145e41472309468c24ccd2d46d66bd17ad267b3064cca6dcecac8eb
table public.claimtitan_connections policies: aws_select_claimtitan_connections
table public.claimtitan_connections triggers: 
table public.claimtitan_connections acl: authenticated SELECT;checksops SELECT
table public.claimtitan_claim_links: kind=r rls=true forced=false
table public.claimtitan_claim_links column id: uuid notnull=true default=eea9a3e7c2abe43835e2a6fdf92a7d1e6f145ad6dfbfd243fc5d395e5b390a33 acl=
table public.claimtitan_claim_links column tenant_id: uuid notnull=true default=- acl=
table public.claimtitan_claim_links column connection_id: uuid notnull=true default=- acl=
table public.claimtitan_claim_links column ct_claim_id: bigint notnull=true default=- acl=
table public.claimtitan_claim_links column claim_id: uuid notnull=true default=- acl=
table public.claimtitan_claim_links column match_method: text notnull=true default=- acl=
table public.claimtitan_claim_links column ct_updated_at: timestamp with time zone notnull=false default=- acl=
table public.claimtitan_claim_links column last_synced_at: timestamp with time zone notnull=true default=28a4dae0461e17af56e979c2095abfbe0bfc45fe9ca8abf3144338a518a1bb8f acl=
table public.claimtitan_claim_links column stale: boolean notnull=true default=fcbcf165908dd18a9e49f7ff27810176db8e9f63b4352213741664245224f8aa acl=
table public.claimtitan_claim_links column linked_by: uuid notnull=false default=- acl=
table public.claimtitan_claim_links column created_at: timestamp with time zone notnull=true default=28a4dae0461e17af56e979c2095abfbe0bfc45fe9ca8abf3144338a518a1bb8f acl=
table public.claimtitan_claim_links column updated_at: timestamp with time zone notnull=true default=28a4dae0461e17af56e979c2095abfbe0bfc45fe9ca8abf3144338a518a1bb8f acl=
table public.claimtitan_claim_links constraint claimtitan_claim_links_claim_id_fkey: 8e6ceb3c09550af4b0df82a10bb271830654a3a3680515ae478a7d2f774e7102 validated=true
table public.claimtitan_claim_links constraint claimtitan_claim_links_connection_id_fkey: c54714b64f9931106cd48d71f3abb86ad4fb4a38c45ec0bcde4dc8041f757b9e validated=true
table public.claimtitan_claim_links constraint claimtitan_claim_links_ct_claim: ed5c432fef145bc385dcd65a63faf081aae7937d4235176f92b953fc83e00cd3 validated=true
table public.claimtitan_claim_links constraint claimtitan_claim_links_manual_by: 7b863c1ac2a88b679b6c499291a25804dd9feeccab977663d629a0568fbe174f validated=true
table public.claimtitan_claim_links constraint claimtitan_claim_links_method: 5378578ab96b04fa44be5bcfe328310254c82c3d53eeb6f324f2701b2d9a9760 validated=true
table public.claimtitan_claim_links constraint claimtitan_claim_links_pkey: 8c8464f42472e42ee190fc91ca8db79b5351d3a4609040516578d229c56f6fa5 validated=true
table public.claimtitan_claim_links index claimtitan_claim_links_connection_claim: aaf08e465495637617cb9e7c12ace1866eb876cc133bde7fd1bae6c3d52f3b0f
table public.claimtitan_claim_links index claimtitan_claim_links_connection_ct_claim: 53d1980a3060900e736ccf87bedfe1e5f4f65a0ed65cda910101ebce5c68bdbf
table public.claimtitan_claim_links index claimtitan_claim_links_pkey: 8ed177098c74e25c6a3b51fbf0660f488a5ab603e18d55038dc03bf759921e3a
table public.claimtitan_claim_links index claimtitan_claim_links_tenant_claim_idx: a20357526c1770607607bb29df0a9a2ae4b2b88b9a007b0ffbc6f41fa1a7994c
table public.claimtitan_claim_links policies: aws_select_claimtitan_claim_links
table public.claimtitan_claim_links triggers: 
table public.claimtitan_claim_links acl: authenticated SELECT;checksops SELECT
```

**Expected pre-state (both environments).** Everything absent:

```
release sql202 v1
function public.aws_claimtitan_connection_save(uuid, bigint, text, bigint, text, uuid): absent
function public.aws_claimtitan_connection_disconnect(uuid, uuid, uuid): absent
function public.aws_claimtitan_connection_refresh_result(uuid, text, timestamp with time zone, text): absent
function public.aws_claimtitan_claim_link_record(uuid, bigint, uuid, text, timestamp with time zone, uuid): absent
function public.aws_claimtitan_claim_link_mark_stale(uuid, bigint): absent
policy public.claimtitan_connections aws_select_claimtitan_connections: absent
policy public.claimtitan_claim_links aws_select_claimtitan_claim_links: absent
table public.claimtitan_connections: absent
table public.claimtitan_claim_links: absent
```

That is `79bf0dd13ff307cd724cfb7addae348901d0ad9517fb5cbcc4ab17d82d548a7e` (`releaseStateHash('sql202', {})`). Each pin
records its own environment's read; neither value is written into a pin before a run reads it. A pre-state other than
this one is a stop.

**Reported, not a precondition:** the count `claims_claim_number_unique`, the number of single-column UNIQUE indexes on
`claims.claim_number` (the design's V1: the import matches an existing ChecksOps claim by claim number, and today that
number is unique across all companies). Expected 1 in both environments; record it in the inspect. It does not change
the fingerprint or block the apply; a value other than 1 changes the API step's matching rule, not this file.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present` (`claims`, `check_intake_items`, `tenant_users` and the columns the functions read,
`aws_can_write_tenant(uuid)`, `aws_can_access_tenant(uuid)`, `aws_is_cross_tenant_reader()`, `auth.uid()`,
`gen_random_uuid()`, the roles `checksops` and `authenticated`); `definer_can_write_relations` on `claims` and
`check_intake_items` (the link function reads them past row security); `created_tables_absent_or_intended`;
`functions_owned_by_login`, `function_results_match` and `function_acl_replaceable` (each function absent, or owned by
the login with the same result type and only the ACL entries the file sets).

Post-conditions: the intended fingerprint; the new tables and functions owned by the login; everything else in schema
`public` unchanged. The tools roll back otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: the staging executor must carry SQL 202 first (executor package refresh through the guarded staging executor
   `deploy` mode, its own reviewed run). Then `read-live` for `sql202-claimtitan-connections`. Expected `already_applied`
   false, `precondition_failures` `[]`, `prerequisites_missing` `[]`, `predecessors` `{}`, live `79bf0dd1…`. Otherwise
   stop. Record `LIVE_DEFINITION_SHA256` in the staging pin (`expected_live_definition_sha256`, owner-approved
   `authorization`, `execute: true`) in a reviewed change, `apply`, then `read-live` again.
2. Production: with the owner's OK for that read, the read-only inspect on the runner
   (`node scripts/deployment-guard/sql202-claimtitan-connections-production-apply.mjs --inspect`); record
   `production_inspect` (with the count `claims_claim_number_unique`), copy `live_definition_sha256` into
   `expected_live_definition_sha256`, record the staging runs in `staging_acceptance`, set an owner-approved
   `authorization` and `execute: true`, in one reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql202
   --approval-scope sql202 … --phase apply` with the owner's words (authorization phrase `CONNECT_CLAIMTITAN`).
4. Record the apply and retire the pin (`execute: false`).
5. Then the IAM permission for the per-company ClaimTitan secrets (`checksops/<env>/claimtitan-tenant/<tenant_id>`,
   create, describe, get and put, no delete, as Procore's), the API (connect, status, disconnect, the refresh job) and
   the website (the settings screen), each its own PRs and runs with the owner's words.

Rollback (not part of this pin; a reviewed step of its own if ever needed): drop the five functions and the two tables.
The connection state and links are lost; the imported claims and the secrets are not touched.
