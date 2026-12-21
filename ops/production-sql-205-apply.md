# Production SQL 205 (ClaimTitan claim refresh reads)

| key | file | what it does |
|---|---|---|
| `sql205` | `aws/workflows/sql/205_claimtitan_refresh_reads.sql` (sha256 `6ba018edecbe0779141ad3bae945e24788c5c07783ed80295a1f6e27024d99b9`, authored by `db1ab058c`) | Refuses without its prerequisites (`55000 sql205_prerequisite_missing`), or unless the applying login can read `claims`, `check_intake_items`, `claimtitan_connections` and `claimtitan_claim_links` past row security (`55000 sql205_definer_cannot_read`); then creates two read-only SECURITY DEFINER functions with EXECUTE for `checksops` only. |

**Why.** Owner 2026-12-21: "Start claim refresh", the design `docs/CLAIMTITAN_CLAIM_REFRESH_DESIGN.md` (PR 2683,
"Accept R1-R6 and merge"), then "Add SQL 205 first". The claim refresh runs inside the scheduled `claimtitan-sync` job.
That job runs as `checksops` with no app identity, and `checksops` is neither BYPASSRLS nor the owner of `claims`,
`claimtitan_connections` or `claimtitan_claim_links`: their RLS policies (TO `authenticated`) hide every row from it. The
Import button reads the same rows as a signed-in member; the job cannot. These two functions give the job exactly the
rows it needs to link claims by claim number, and nothing else.

**What it does.** Two functions (STABLE, SECURITY DEFINER, `search_path = public`, `row_security = off`, owned by the
applying login; EXECUTE revoked from PUBLIC, `anon`, `authenticated` and `service_role`, granted to `checksops`):

- `aws_claimtitan_refresh_connections(p_limit integer)` returns `TABLE(connection_id uuid, tenant_id uuid, team_id
  bigint, refresh_cursor timestamptz, last_refresh_at timestamptz, catch_up boolean)`, LANGUAGE sql: up to `p_limit`
  (clamped to 1-50; NULL is 10) connections with status `active`, never refreshed first, then the least recently
  refreshed (then id). `catch_up` is true when the connection was never refreshed, or when its company has a claim with a
  non-empty normalized claim number, created at or after `last_refresh_at` minus 10 minutes, that no link of the
  connection holds (design §3 step 2, decision R3: a claim created by a check upload since the last refresh). The
  company's claims are SQL 173's rule: `claims.org_id` is the tenant, or `org_id` is NULL and one of the tenant's
  `check_intake_items` carries the claim.
- `aws_claimtitan_refresh_candidates(p_connection_id uuid, p_numbers text[])` returns jsonb, plpgsql: for an active
  connection `{"links": [{ct_claim_id, claim_id, match_method, stale}], "candidates": [{id, claim_number, normalized}]}`
  (every link of the connection; the company's claims, by the same rule, whose normalized claim number is one of
  `p_numbers`); NULL for a connection that does not exist or is not active. More than 500 numbers, or an entry NULL or
  outside 1-100 characters, is `22023 claimtitan_invalid: numbers`. The normalization is `claimtitan.mjs`'s
  `CLAIMTITAN_CANDIDATES_SQL`: lower case, spaces and dashes removed.
- Idempotent: `CREATE OR REPLACE FUNCTION`; a REVOKE or GRANT already in place is a no-op; when both functions are in place
  it notices `sql205_already_current`.

**Not changed:** no existing table, column, constraint, index, policy, grant, trigger, function or row. Linking stays SQL
202's `aws_claimtitan_claim_link_record`, the refresh outcome SQL 202's `aws_claimtitan_connection_refresh_result`. No
token or credential is read or stored, and nothing is sent to ClaimTitan. The job code that calls these functions, its
switch `AWS_CLAIMTITAN_REFRESH_ENABLED` and the field updates of slice 2 are later, separate changes, each after this pin
is applied. No API, Lambda or SPA change is part of this pin.

**Status:** applied in staging (wave 97, 2026-12-21, apply run 50885773000); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `85e03acb-d1b1-45e2-88c9-b0377a6752a9`, 2026-12-21) by the owner-approved pin change; applied to production (2026-12-21); the production pin is retired (`execute: false`).

**Staging read-live (2026-12-21).** Run 50877575769 (main `fb7b336f`, after executor inspect run 50874023808, which read
the live executor `DjnLpq9vLmNIyloBJlU6vHhYk8FtLUn8CBjtRvgY8dc=` without main's package (it adds only
`sql/205_claimtitan_refresh_reads.sql` and supersedes the three release-engine modules, no collisions), and executor
deploy run 50876686573 (main `fb7b336f`), which left it at `olQYUsg6uILcPym7S32IJT4K1O+iTIN5CsfhntyyC6s=`, under the
owner's "Deploy and read live"): `already_applied` false, `precondition_failures` `[]`, `prerequisites_missing` `[]`,
`predecessors` `{}`, both functions absent. Live `3580d0c47ae9a21f68ff655791d166968c93538dda08a17bf32159bb86eb470f`, equal to the derived absent pre-state (below); intended
`a2a394d06012a265db9d86cea078eebd03662c3ad32b9e3c7e217e4b1642a6d5`. Recorded in the staging pin
(`expected_live_definition_sha256`, `execute: true`, wave 97) on the owner's "Open staging pin PR" (recorded with wave 97
in `aws/tests/helpers/staging-sql-wave1.mjs`). The staging apply is a separate run after this pin is merged and the
executor is redeployed carrying it. The production pin stays pending; production has not been read for SQL 205.

**Staging apply (2026-12-21).** After the staging pin change (#2687, merged to main as `1d72606b`), deploy run
50884478430 (main `1d72606b`) redeployed the executor carrying it (CodeSha256
`olQYUsg6uILcPym7S32IJT4K1O+iTIN5CsfhntyyC6s=` before, `2v8+1xKHgv8UfCg3cMhwPvUlz9uLyp0RAS4VYXpyW7A=` after; only
`lib/sql-executor-auth.mjs` superseded), and read-live run 50885122139 (main `1d72606b`) read `3580d0c4…` again
(`apply_preconditions_met` true). Apply run 50885773000 applied SQL 205 in staging (wave 97, pin commit `0f71eb6f`,
expected `3580d0c4…`, under the owner's "Deploy read and apply"): result `applied`, before `3580d0c4…`, after `a2a394d0…`
(the pin's intended; the two functions intended). Read-live run 50886575477 was refused before reading (main had moved
to `0105d9eb` with an unrelated merge); under the owner's "Read live at 0105d9e", read-live run 50887475280 (main
`0105d9eb`) read the intended `a2a394d0…` (`already_applied` true, `precondition_failures` `[]`). This is the production
pin's staging acceptance; production's pre-state is read by the production inspect.

**Production inspect (2026-12-21).** Read-only `--inspect`
(`node scripts/deployment-guard/sql205-claimtitan-refresh-reads-production-apply.mjs --inspect`) through SSM
`85e03acb-d1b1-45e2-88c9-b0377a6752a9` (AWS-RunShellScript, 20:17:29Z-20:17:34Z, Success) on `i-0c35557c4e5385406`
(under the owner's "Run production inspect", then "Signed in run inspect" and "Retry inspect" while the AWS connector
was signed out; the runner read as stopped, was started for the command, SSM Online by 20:17:04Z, and read as stopped
again at 20:18:07Z), main `0105d9eb` (tarball sha256
`43c43daeeca62be211b7ea5d173695d1c7bd936f55ea624d4c0f5c1dc82d6093`, checked by `sha256sum -c` on the runner,
`SOURCE_COMMIT` matched, staged by transfer run 50888410690): exit 0, `ok` true, `read_only` true, `source_ok` true,
`pin_execute` false, connected as `checksops_admin`, `already_applied` false, `missing_dependencies` `[]`,
`prerequisites_missing` `[]`, `predecessors` `{}`, `precondition_failures` `[]`; the two functions absent (`acl` `[]`),
`claims`, `check_intake_items`, `claimtitan_connections` and `claimtitan_claim_links` readable by the definer. Live
`3580d0c47ae9a21f68ff655791d166968c93538dda08a17bf32159bb86eb470f`, the derived absent pre-state and staging's pre-state. The one-shot's
`--phase inspect` reads only an execute-authorized pin, so the pre-pin read is the tool's own `--inspect`, as for SQL 193
to SQL 204. Recorded in the production pin (`production_inspect`, `expected_live_definition_sha256`,
`staging_acceptance`, `execute: true`) by the owner-approved pin change.

**Production apply (2026-12-21).** After the pin change (#2691, merged to main as `7e42d595`), transfer run 50895449911
(`sql53-temporary-transfer.yml`) staged main `7e42d595` (tarball sha256
`2a23800011fe49b4e5bbf07ca8a665f3d61cce537b91cf8fbc44676e5950be47`, checked by `sha256sum -c` on the runner;
`SOURCE_COMMIT` matched). The owner's words for the run: "Apply SQL 205 now", the reply to "Do you approve the SQL 205
production apply (workstream `prod-sql205-claimtitan-refresh-reads-20261221`, main 7e42d595)?" (passed verbatim as the
approval statement, `--approval-scope sql205`); the read-only inspect before it ran on the owner's "Start SQL 205 apply".
Runner `i-0c35557c4e5385406`: started from stopped for each command (SSM Online 20:50:11Z and 20:53:29Z), stopped after
each (read as stopped at 20:51:44Z and 20:55:29Z).

One-shot `--phase inspect` (SSM `fb150592-96ac-485e-940f-f153cde3d87f`, 20:50:37Z to 20:50:52Z, read-only, EXIT=0): steps
pin, source, inspect and contracts ok; live `3580d0c4…` (`live_matches_expected` true, `already_applied` false,
`precondition_failures` `[]`); its output, 5163 bytes, sha256
`0ce6e94f4c440052930137a2cdb0407ddba9c292480636dd26047b885ddab5f3`, was returned in the command's stdout.

One-shot `--phase apply` (SSM `fc17e061-d5bc-4078-92c9-11d838dd917b`, 2026-12-21T20:53:56Z to 20:54:17Z, Success, EXIT=0,
run `9b147aa9-572e-4115-94be-9c25463edbc4`, one_use_id `sql205-prod-6a730334-a90c-4fab-b956-a5c53520020f`): all 11 steps ok;
its inspect step read live `3580d0c4…` (`live_matches_expected` true, `precondition_failures` `[]`); contracts
claim-ledger (4/4), tenant-isolation (6/6) and financial-write-protections (45/45) ok; receipt `3580d0c4…` →
`a2a394d06012a265db9d86cea078eebd03662c3ad32b9e3c7e217e4b1642a6d5` (intended), result `applied`; post-apply inspect
`already_applied` true, `precondition_failures` `[]`, `aws_claimtitan_refresh_connections(integer)` and
`aws_claimtitan_refresh_candidates(uuid, text[])` intended (EXECUTE `checksops` and the owner); `manifest_sha256`
`0c103def…`, `manifest_deleted` true.

The apply printed `sha256sum -c` OK and `EXIT=0`, then the one-shot's output gzip-compressed and base64-encoded, so the
SSM output's 24,000-character limit could not cut it. Decoded, it is 22264 bytes of JSON, sha256
`08b85a49094452d9cfe8850d297a060c883a74c7964ea06246355d3e97ed5216` (top-level `ok` true, `errors` `[]`). The pin's
`applied` is `details.applied` unchanged (sha256 `6f5a9cacfa57a388e1a1c37c1b3a2f1a17631fbc9b4b83fa109ab8f809ea3d64` of its
compact JSON), with `source_staged_by`, the SSM command ids (inspect `fb150592`, apply `fc17e061`), `steps`,
`manifest_sha256`, `manifest_deleted`, `migration_source_sha256` and an `operator_note` added. `execute` is false again.
The apply wrote no row. Nothing calls the functions yet: the `claimtitan-sync` job code that uses them (behind
`AWS_CLAIMTITAN_REFRESH_ENABLED`) is a later, separate change. Not verified: the owner had not reported a production
acceptance when this was recorded, and no call of the functions since the apply was read.

## Order

No predecessor in the release engine. The file needs SQL 202's `claimtitan_connections` and `claimtitan_claim_links`
(applied in both environments on 2026-12-19), `claims` with `claim_number` and `created_at`, and `check_intake_items` as
prerequisites, and refuses with `sql205_prerequisite_missing` without them.

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql205` in
`release-sql-specs.mjs`). Intended `a2a394d06012a265db9d86cea078eebd03662c3ad32b9e3c7e217e4b1642a6d5`:

```
release sql205 v1
function public.aws_claimtitan_refresh_connections(integer): lang=sql vol=s parallel=u secdef=true result=TABLE(connection_id uuid, tenant_id uuid, team_id bigint, refresh_cursor timestamp with time zone, last_refresh_at timestamp with time zone, catch_up boolean) config=row_security=off;search_path=public prosrc=39c97f6ba2231b9c18c911fd6b8b0560c9f89c2bea5c50a0008d7a75e9d11e3f acl=checksops EXECUTE;owner EXECUTE
function public.aws_claimtitan_refresh_candidates(uuid, text[]): lang=plpgsql vol=s parallel=u secdef=true result=jsonb config=row_security=off;search_path=public prosrc=bd382875e733cf618938edb31849bc5615ba1257cc81705cbe1e88255e6ce1bc acl=checksops EXECUTE;owner EXECUTE
```

**Expected pre-state (both environments).** Both functions absent:

```
release sql205 v1
function public.aws_claimtitan_refresh_connections(integer): absent
function public.aws_claimtitan_refresh_candidates(uuid, text[]): absent
```

That is `3580d0c47ae9a21f68ff655791d166968c93538dda08a17bf32159bb86eb470f` (`releaseStateHash('sql205', {})`). Each pin
records its own environment's read; neither value is written into a pin before a run reads it. A pre-state other than
this one is a stop.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present` (`claims`, `check_intake_items`, `claimtitan_connections`, `claimtitan_claim_links`, the columns
the functions read, the role `checksops`); `definer_can_write_relations` on `claims`, `check_intake_items`,
`claimtitan_connections` and `claimtitan_claim_links` (the functions read them past row security; the engine's check is
the same ownership/BYPASSRLS test the file makes); `functions_owned_by_login`, `function_results_match` and
`function_acl_replaceable` (each function absent, or owned by the login with the same result type and only the ACL
entries the file sets or revokes).

Post-conditions: the intended fingerprint; the new functions owned by the login; everything else in schema `public`
unchanged. The tools roll back otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: the staging executor must carry SQL 205 first (executor package refresh through the guarded staging executor
   `deploy` mode, its own reviewed run). Then `read-live` for `sql205-claimtitan-refresh-reads`. Expected
   `already_applied` false, `precondition_failures` `[]`, `prerequisites_missing` `[]`, `predecessors` `{}`, live
   `3580d0c4…`. Otherwise stop. Record `LIVE_DEFINITION_SHA256` in the staging pin
   (`expected_live_definition_sha256`, owner-approved `authorization`, `execute: true`) in a reviewed change, `apply`,
   then `read-live` again.
2. Production: with the owner's OK for that read, the read-only inspect on the runner
   (`node scripts/deployment-guard/sql205-claimtitan-refresh-reads-production-apply.mjs --inspect`); record
   `production_inspect`, copy `live_definition_sha256` into `expected_live_definition_sha256`, record the staging runs
   in `staging_acceptance`, set an owner-approved `authorization` and `execute: true`, in one reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql205
   --approval-scope sql205 … --phase apply` with the owner's words (authorization phrase `READ_CLAIMTITAN_REFRESH`).
4. Record the apply and retire the pin (`execute: false`).
5. Then slice 1 of the design: the refresh in the `claimtitan-sync` job behind `AWS_CLAIMTITAN_REFRESH_ENABLED`, each its
   own PRs and runs with the owner's words.

Rollback (not part of this pin; a reviewed step of its own if ever needed): drop the two functions. Nothing else depends
on them until the job code that calls them is deployed.
