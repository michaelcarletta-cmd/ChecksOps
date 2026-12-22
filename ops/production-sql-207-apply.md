# Production SQL 207 (ClaimTitan claim refresh field updates)

| key | file | what it does |
|---|---|---|
| `sql207` | `aws/workflows/sql/207_claimtitan_claim_refresh_fields.sql` (sha256 `08c0b4f77a41a248179ea601361aaf4dee2390fed6f49e4a891f9b7be5a0a3e3`) | Refuses without a table, column, function or role it uses (`55000 sql207_prerequisite_missing`), with `claims.loss_date` not `date` or `claims.is_closed` not `boolean` (`sql207_unexpected_column_type`), when the applying login could not write the four tables past row security (`sql207_definer_cannot_write`), or when a `claimtitan_claim_field_changes` with other columns exists (`sql207_unexpected_table`). Then creates the table `claimtitan_claim_field_changes` and the function `aws_claimtitan_claim_refresh_apply(uuid, bigint, timestamptz, jsonb)`. |

**Why.** Owner 2026-12-22: "Start SQL 206 PR". 206 was already taken on main (`206_endorsement_fewer_reminders.sql`), so
this is SQL 207, the next free number. It is slice 2 of `docs/CLAIMTITAN_CLAIM_REFRESH_DESIGN.md` (§5, decisions R4 and
R5): when ClaimTitan changes a linked claim, ChecksOps takes the new values. The claimtitan-sync job runs as `checksops`
with no app identity, and row security keeps it from updating `claims`; and the design's audit table, `claim_events`,
does not exist in the AWS database (it is not among the 166 tables copied from Supabase), so this file adds its own.

**What it changes.**

- Table `public.claimtitan_claim_field_changes`: one row per field a refresh changed (claim, connection, ClaimTitan claim
  id, field, old and new value, ClaimTitan's `updated_at`, time). RLS on; members of the company (and cross-tenant
  readers) can read their rows; `SELECT` only for `checksops` and `authenticated`; no one but the owner writes it.
- Function `aws_claimtitan_claim_refresh_apply(connection, ClaimTitan claim id, ClaimTitan updated_at, fields)`,
  SECURITY DEFINER, EXECUTE `checksops` and the owner only. For an active connection's link that is not stale and is
  older than ClaimTitan's `updated_at`, on a claim of that company, it sets only these columns:

  | field | rule |
  |---|---|
  | `policyholder_name` | trimmed, 1-200 characters |
  | `policyholder_address` | trimmed, 1-500 characters |
  | `state_code` | two capital letters |
  | `insurance_company` | trimmed, 1-200 characters |
  | `loss_date` | `YYYY-MM-DD`, a real date |
  | `loss_type` | trimmed, 1-100 characters |
  | `loss_description` | trimmed, 1-4000 characters |
  | `is_closed` | `true` only; ClaimTitan never reopens a claim |

  An empty or missing value never clears one. `claim_number`, `claim_amount`, contact details and `status` are never
  written, so the claims status triggers do not act. Answer: `updated`, `unchanged`, `not_newer`, `stale`,
  `not_found` or `not_owned`, with the fields changed. A malformed value is `22023 claimtitan_invalid`.

Not changed: any existing table, column, constraint, policy, RLS setting, grant, trigger, function or row. Nothing calls
the function until the slice 2 API change (its own PR, behind its own switch).

**Predecessors.** None. SQL 202's tables are prerequisites.

**Status:** applied in staging (wave 98, 2026-12-22, apply run 51062406408); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `275e9617-59ca-475b-97bd-07d04f49afb9`, 2026-12-22) by the owner-approved pin change; applied to production (2026-12-22); the production pin is retired (`execute: false`).

**Staging read-live (2026-12-22).** Run 51053452986 (main `2069f6ff`, after executor inspect run 51018991426, which read
the live executor `U7hXtQ9ZilBIzCk5Ldi5VKOKb61tJ8bkCwUMT0NFLMM=` without main's package (it adds only
`sql/207_claimtitan_claim_refresh_fields.sql` and supersedes the three release-engine modules, no collisions), and
executor deploy run 51023200981 (main `2965fc8c`), which left it at `99ZTVuSCCl0wxRA+BdGJF4zB1/HZhq+RWX6ERzk3nRw=`;
main's later commits touch no executor member): `already_applied` false, `precondition_failures` `[]`,
`prerequisites_missing` `[]`, `predecessors` `{}`, the table, policy and function absent, and the definer can write all
four tables. Live `e64f69a68c79871479e8c98798ed7950be6758a00a3eae951bfcfa8ee1a98c59`, equal to the derived absent pre-state (below); intended
`59fdb29379b84acbc0536e781edf8c89c3ebb78cd602543e9aff5b75dbd7d7c2`. An earlier read-live, run 51024110706, was refused
(`UNRELATED_MUTATION`) because it could not connect: the staging database was stopped from 06:07 to 12:03 UTC (RDS
events), and the request ran 10 s against the executor's 8 s connection timeout. Recorded in the staging pin
(`expected_live_definition_sha256`, `execute: true`, wave 98) on the owner's "Yes" to the staging pin PR (recorded with
wave 98 in `aws/tests/helpers/staging-sql-wave1.mjs`). The staging apply is a separate run after this pin is merged and the
executor is redeployed carrying it. The production pin stays pending; production has not been read for SQL 207.

**Staging apply (2026-12-22).** After the staging pin change (#2709, merged to main as `dd8d2e02`), executor inspect run
51059441833 read the live executor `99ZTVuSCCl0wxRA+BdGJF4zB1/HZhq+RWX6ERzk3nRw=` (only `lib/sql-executor-auth.mjs`
superseded, nothing added or dropped, no collisions), deploy run 51060408387 (main `dd8d2e02`) redeployed it carrying the
pin (`eJaoYd6uGpLjz3LD3GeMKm6R0B+su9WIfD5WIroT4Vc=` after), and read-live run 51061507806 (main `dd8d2e02`) read
`e64f69a6…` again (`apply_preconditions_met` true). Apply run 51062406408 applied SQL 207 in staging (wave 98, expected
`e64f69a6…`, under the owner's "Yes" to refreshing the staging executor and applying SQL 207 to staging): result
`applied`, before `e64f69a6…`, after `59fdb293…` (the pin's intended; the table, its policy and the function intended).
Read-live run 51063143970 (main `dd8d2e02`) read the intended `59fdb293…` (`already_applied` true,
`precondition_failures` `[]`). This is the production pin's staging acceptance; production's pre-state is read by the
production inspect.

**Production inspect (2026-12-22).** Read-only `--inspect`
(`node scripts/deployment-guard/sql207-claimtitan-refresh-fields-production-apply.mjs --inspect`) through SSM
`275e9617-59ca-475b-97bd-07d04f49afb9` (AWS-RunShellScript, 13:05:18Z-13:05:23Z, Success) on `i-0c35557c4e5385406`
(under the owner's "Yes" to running the read-only production inspect; the runner read as stopped, was started for the
command, SSM Online by 13:04:39Z, and read as stopped again at 13:15:38Z), main `dd8d2e02` (tarball sha256
`0ff12a1864b829dddb7e3cb350e819874bf8f81a500a2fa3c81af27c149225eb`, checked by `sha256sum -c` on the runner,
`SOURCE_COMMIT` matched, staged by transfer run 51064014118): exit 0, `ok` true, `read_only` true, `source_ok` true,
`pin_execute` false, connected as `checksops_admin`, `already_applied` false, `missing_dependencies` `[]`,
`prerequisites_missing` `[]`, `predecessors` `{}`, `precondition_failures` `[]`; the table, its policy and the function
absent (`acl` `[]`), `claims`, `check_intake_items`, `claimtitan_connections` and `claimtitan_claim_links` writable by
the definer. Live `e64f69a68c79871479e8c98798ed7950be6758a00a3eae951bfcfa8ee1a98c59`, the derived absent pre-state and staging's pre-state. The
one-shot's `--phase inspect` reads only an execute-authorized pin, so the pre-pin read is the tool's own `--inspect`, as
for SQL 193 to SQL 205. Recorded in the production pin (`production_inspect`, `expected_live_definition_sha256`,
`staging_acceptance`, `execute: true`) by the owner-approved pin change.

**Production apply (2026-12-22).** After the pin change (#2711, merged to main as `2b98d3ef`), transfer run 51071750535
(`sql53-temporary-transfer.yml`) staged main `2b98d3ef` (tarball sha256
`e1d6af2ec350c835ef0609173bec12243fec25c20d9e4b2b0ffff4ad5904c53e`, checked by `sha256sum -c` on the runner;
`SOURCE_COMMIT` matched). The owner's words for the run: "Apply SQL 207 now", the reply to "Do you approve the SQL 207
production apply, and what are your exact words for this run?" (passed verbatim as the approval statement,
`--approval-scope sql207`); the read-only inspect before it ran on the owner's "Start SQL 207 apply".
Runner `i-0c35557c4e5385406`: started from stopped for each command (SSM Online 13:41:04Z and 13:43:35Z), stopped after
each (read as stopped at 13:42:54Z and 13:45:57Z).

One-shot `--phase inspect` (SSM `d2a5b145-2f37-45d3-ac3e-8b1ef8ca805e`, 13:41:41Z to 13:41:56Z, read-only, EXIT=0): steps
pin, source, inspect and contracts ok; live `e64f69a6…` (`live_matches_expected` true, `already_applied` false,
`apply_preconditions_met` true, `precondition_failures` `[]`); its output, 5368 bytes, sha256
`10fa8f39c1dfbcfa862771b4ad764093d9ec1af12df53326baa4eb84f21e192d`, was returned in the command's stdout.

One-shot `--phase apply` (SSM `e15e89e3-2a25-43ef-bb3a-62e319f47b2d`, 2026-12-22T13:44:11Z to 13:44:33Z, Success, EXIT=0,
run `f6fc4e26-e63e-49b1-8b96-89ac555026db`, one_use_id `sql207-prod-b2f7dd60-41d1-49a1-a288-c9702690f71c`): all 11 steps ok;
its inspect step read live `e64f69a6…` (`live_matches_expected` true, `precondition_failures` `[]`); contracts
claim-ledger (4/4), tenant-isolation (6/6) and financial-write-protections (45/45) ok; receipt `e64f69a6…` →
`59fdb29379b84acbc0536e781edf8c89c3ebb78cd602543e9aff5b75dbd7d7c2` (intended), result `applied`; post-apply inspect
`already_applied` true, `precondition_failures` `[]`, the table `claimtitan_claim_field_changes` (RLS on, 10 columns), its
policy `aws_select_claimtitan_claim_field_changes` and `aws_claimtitan_claim_refresh_apply(uuid, bigint, timestamp with
time zone, jsonb)` intended (EXECUTE `checksops` and the owner); `manifest_sha256` `e9247083…`, `manifest_deleted` true.

The apply printed `sha256sum -c` OK and `EXIT=0`, then the one-shot's output gzip-compressed and base64-encoded, so the
SSM output's 24,000-character limit could not cut it. Decoded, it is 23180 bytes of JSON, sha256
`231fc030953b63cc925da5da8b14785772bb7a063cfa6af033e79d1d2a36a313` (top-level `ok` true, `errors` `[]`). The pin's
`applied` is `details.applied` unchanged (sha256 `80fd32554f31d236f08905f5ce54fa9c8cdaf44e27540174ac75abfd939a60d2` of its
compact JSON), with `source_staged_by`, the SSM command ids (inspect `d2a5b145`, apply `e15e89e3`), `steps`,
`manifest_sha256`, `manifest_deleted`, `migration_source_sha256` and an `operator_note` added. `execute` is false again.
The apply wrote no row. Nothing calls the function yet: the `claimtitan-sync` job code that uses it (slice 2, behind its
own switch) is a later, separate change. Not verified: the owner had not reported a production acceptance when this was
recorded, and no call of the function or row in the table since the apply was read.

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql207` in
`release-sql-specs.mjs`). Intended `59fdb29379b84acbc0536e781edf8c89c3ebb78cd602543e9aff5b75dbd7d7c2`:

```
release sql207 v1
function public.aws_claimtitan_claim_refresh_apply(uuid, bigint, timestamp with time zone, jsonb): lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=row_security=off;search_path=public prosrc=020b821b6f4475b350f2b291005356d32e40f267ef0594d7aa70c4a3af58516a acl=checksops EXECUTE;owner EXECUTE
policy public.claimtitan_claim_field_changes aws_select_claimtitan_claim_field_changes: cmd=SELECT permissive=true roles=authenticated qual=c59d102e8d4c01d657b473808a93f48932923975af10092a79d92ee85e88565c with_check=-
table public.claimtitan_claim_field_changes: kind=r rls=true forced=false
table public.claimtitan_claim_field_changes column id: uuid notnull=true default=eea9a3e7c2abe43835e2a6fdf92a7d1e6f145ad6dfbfd243fc5d395e5b390a33 acl=
table public.claimtitan_claim_field_changes column tenant_id: uuid notnull=true default=- acl=
table public.claimtitan_claim_field_changes column claim_id: uuid notnull=true default=- acl=
table public.claimtitan_claim_field_changes column connection_id: uuid notnull=true default=- acl=
table public.claimtitan_claim_field_changes column ct_claim_id: bigint notnull=true default=- acl=
table public.claimtitan_claim_field_changes column field: text notnull=true default=- acl=
table public.claimtitan_claim_field_changes column old_value: text notnull=false default=- acl=
table public.claimtitan_claim_field_changes column new_value: text notnull=false default=- acl=
table public.claimtitan_claim_field_changes column ct_updated_at: timestamp with time zone notnull=true default=- acl=
table public.claimtitan_claim_field_changes column changed_at: timestamp with time zone notnull=true default=28a4dae0461e17af56e979c2095abfbe0bfc45fe9ca8abf3144338a518a1bb8f acl=
table public.claimtitan_claim_field_changes constraint claimtitan_claim_field_changes_claim_id_fkey: 8e6ceb3c09550af4b0df82a10bb271830654a3a3680515ae478a7d2f774e7102 validated=true
table public.claimtitan_claim_field_changes constraint claimtitan_claim_field_changes_connection_id_fkey: c54714b64f9931106cd48d71f3abb86ad4fb4a38c45ec0bcde4dc8041f757b9e validated=true
table public.claimtitan_claim_field_changes constraint claimtitan_claim_field_changes_ct_claim: ed5c432fef145bc385dcd65a63faf081aae7937d4235176f92b953fc83e00cd3 validated=true
table public.claimtitan_claim_field_changes constraint claimtitan_claim_field_changes_field: 88c20a56bac085c82dbfe64adfac483e84925b94d1eeff4cab4112836dbc3f8d validated=true
table public.claimtitan_claim_field_changes constraint claimtitan_claim_field_changes_pkey: 8c8464f42472e42ee190fc91ca8db79b5351d3a4609040516578d229c56f6fa5 validated=true
table public.claimtitan_claim_field_changes index claimtitan_claim_field_changes_claim_idx: 98fbaecc67be9abfa1ba907b96a368b2a6bcc1e54a38b1b69e3ba360e837d3e6
table public.claimtitan_claim_field_changes index claimtitan_claim_field_changes_pkey: 071a2020e746857609ebebdd05fdf9480b5536f1ceac998fae2cb04e34ab857b
table public.claimtitan_claim_field_changes index claimtitan_claim_field_changes_tenant_idx: c161efc32ff494cbe160df55aa8157e188e12884f1816f9b8591083116420070
table public.claimtitan_claim_field_changes policies: aws_select_claimtitan_claim_field_changes
table public.claimtitan_claim_field_changes triggers: 
table public.claimtitan_claim_field_changes acl: authenticated SELECT;checksops SELECT
```

**Expected pre-state (both environments), to be confirmed by each environment's own read.** The table and the function
absent:

```
release sql207 v1
function public.aws_claimtitan_claim_refresh_apply(uuid, bigint, timestamp with time zone, jsonb): absent
policy public.claimtitan_claim_field_changes aws_select_claimtitan_claim_field_changes: absent
table public.claimtitan_claim_field_changes: absent
```

That is `e64f69a68c79871479e8c98798ed7950be6758a00a3eae951bfcfa8ee1a98c59` (`releaseStateHash('sql207', {})`). Each pin
records its own environment's read; neither value is written into a pin before a run reads it. A pre-state other than
this one is a stop.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present`; `definer_can_write_relations` on `claims`, `check_intake_items`, `claimtitan_connections` and
`claimtitan_claim_links`.

Post-conditions: the intended fingerprint; the table and function owned by the login; everything else in schema
`public` unchanged. The tools roll back otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: the staging executor must carry SQL 207 (executor package refresh through the guarded staging executor
   `deploy` mode, its own reviewed run). Then `read-live` for `sql207-claimtitan-refresh-fields`. Expected
   `already_applied` false, `precondition_failures` `[]`, `prerequisites_missing` `[]`, live `e64f69a6…`. Otherwise
   stop. Record `LIVE_DEFINITION_SHA256` in the staging pin (`expected_live_definition_sha256`, owner-approved
   `authorization`, `execute: true`) in a reviewed change, `apply`, then `read-live` again.
2. Production: the read-only inspect on the runner (`node
   scripts/deployment-guard/sql207-claimtitan-refresh-fields-production-apply.mjs --inspect`). Expected
   `precondition_failures` `[]`, live `e64f69a6…`; otherwise stop. Record `production_inspect`, copy
   `live_definition_sha256` into `expected_live_definition_sha256`, record the staging runs in `staging_acceptance`,
   set an owner-approved `authorization` and `execute: true`, in one reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql207
   --approval-scope sql207 … --phase apply` with the owner's words (authorization phrase
   `APPLY_CLAIMTITAN_REFRESH_FIELDS`).
4. Record the apply and retire the pin (`execute: false`).

Rollback (not part of this pin; a reviewed step of its own if ever needed): a new numbered migration that drops the
function (the job then reports the refresh as unavailable) and, if wanted, the table.
