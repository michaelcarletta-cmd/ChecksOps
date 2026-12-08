# Production SQL 188 (add a document to a loss draft)

| key | file | what it does |
|---|---|---|
| `sql188` | `aws/workflows/sql/188_loss_draft_add_document.sql` (sha256 `c0c2766bfc2a2647c26dbbf7e1cbe0012e9a9d656111526950f209f59d3073c3`) | Refuses (`55000`) without the relations, columns, functions and roles it uses (`sql188_prerequisite_missing`), when the applying login does not reach the tables the function reads and writes past RLS (`sql188_definer_cannot_reach`), and when `loss_draft_documents` has a required column the function does not fill (`sql188_unexpected_required_column`). Then creates `public.aws_add_loss_draft_document(uuid, text, text)`. |

**Why.** Owner 2026-12-08: "I need to be able to add documents in the loss draft. Right now, if I click the tab docs
and hit add document, I receive an error when clicking any document saying fail to add operation not allowed listed",
then "Start PR 1" and "Yes start the tooling PR". The Docs tab's Add document inserts into `loss_draft_documents`
through `/data/write`, which allows that table only update and delete (`operation_not_allowlisted`), and `checksops`
holds no INSERT on it (SQL 50, SQL 66). The file was reviewed and merged in #2275 (`fc4445f9`).

**Order.** No predecessor. SQL 90's `aws_is_tenant_member(uuid)` is a prerequisite (applied in each environment); no
earlier release file is replaced, so SQL 188 supersedes and refuses after nothing. It can be applied at any time.

**What it changes.**
- `public.aws_add_loss_draft_document(_loss_draft_id uuid, _document_type text, _document_label text) RETURNS jsonb`
  (plpgsql, VOLATILE, SECURITY DEFINER, `search_path = public, pg_temp`). The caller (`auth.uid()`) may add when, as
  the API decides for loss draft document update and delete today:
  - the loss draft's check has a tenant and the caller is a member of it, or
  - the caller holds `user_roles` `mortgage_agent` and a `mortgage_handling_requests` row on the check is open
    (`requested`, `in_progress`) or assigned to the caller.

  It inserts one `loss_draft_documents` row (`is_required` false, `is_submitted` false, no file yet; the website sets
  the file through the existing update), writes one `loss_draft_audit_log` row `document_added`, and returns the new
  row. Refusals: `not_authorized` (42501, no caller), `loss_draft_not_found` (P0002: no such loss draft, one with no
  check, or one the caller may not write, so the answer never tells them it exists), `invalid_document_type` (1 to 100
  characters) and `invalid_document_label` (1 to 200 characters) (22023). `EXECUTE` for `checksops` and the owner;
  `PUBLIC`, `anon`, `authenticated` and `service_role` revoked.

Not changed: no table, column, constraint, index, trigger, policy, RLS setting, grant or other function (`checksops`
keeps no INSERT on `loss_draft_documents`); no row written by the apply. The API route that calls the function and the
website's Docs tab switch to it are later changes; no API, Lambda or SPA change is part of this pin.

**Status:** applied in staging (wave 80, 2026-12-08, apply run 48148194716); staging acceptance: the staging apply under the owner's run approval ("Yes" to "Run the staging apply of SQL 188 at main dfc22d679?"); production pin execute-authorized on production's own pre-state (read-only inspect SSM `17e22f62-f0e0-4aaa-9154-b37eb206c80d`, 2026-12-08) by the owner-reviewed pin change; applied to production (2026-12-08); the production pin is retired (`execute: false`).

**Staging read-live (2026-12-08).** Run 48139192593 (main `baa29a31`, after executor inspect run 48137017878, which read
the live executor `tGsR1LhOCndJs//UrdKGYeOfwX0UHA6wskBc9dXm1J0=` without main's package, and executor deploy run
48138382444, which left it at `lLpq4GjCgf5ErCCCw1Gk413bHcz484yY+4hAy0IBNLs=`), under the owner's "Yes" to the inspect and
the deploy and "Run the staging read-live when it finishes": `already_applied` false, `precondition_failures` `[]`, the
function absent, every `definer_writes` relation ok. Live
`d1fb85338d014922ffcc8ea1def988f96bb704521ac5f6ac85138a17c5e37990`, equal to the derived absent state; intended
`871949105b12fa86924e5e6acad4dc6b243c246223c90a7d66d064c736a11826`. Recorded in the staging pin
(`expected_live_definition_sha256`, `execute: true`, wave 80) under the owner's "Yes" to opening the staging pin PR for
SQL 188 (recorded with wave 80 in `aws/tests/helpers/staging-sql-wave1.mjs`). The staging apply is a separate run after
this pin is merged and the executor is redeployed carrying it. The production pin stays pending. The staging pin's
`commit` and the production pin's `staging_pin_commit` name the commit that added the file (`fc4445f9`).

**Staging apply (2026-12-08).** After the staging pin change (#2278, merged to main as `dfc22d67`, "Merge 2278 when
green"), executor inspect run 48145814945 read the live executor `lLpq4GjC…` without the new pin and deploy run 48146595091
deployed main `dfc22d67` (CodeSha256 `VDRsgptJXNHcvxx4/4yokv62WBIZ3+/Z6VpbCdZpOpU=`), under the owner's "Yes" to the
inspect, deploy and fresh read-live at `dfc22d679`. Read-live run 48147428498 read the pre-state again (`d1fb8533…`,
`already_applied` false, `precondition_failures` `[]`, `pin_executable` true, `apply_preconditions_met` true). Apply run
48148194716 applied SQL 188 in staging (wave 80): receipt before `d1fb8533…`, after `87194910…` (the pin's intended).
Under the owner's "Yes" to "Run the staging apply of SQL 188 at main dfc22d679?". Read-live run 48148962838 (main
`dfc22d67`) then read the intended `871949105b12…` (`already_applied` true, `precondition_failures` `[]`). This is the
production pin's staging acceptance; production's pre-state is read by the production inspect.

**Production inspect (2026-12-08).** Read-only `--inspect`
(`node scripts/deployment-guard/sql188-loss-draft-add-document-production-apply.mjs --inspect`) through SSM
`17e22f62-f0e0-4aaa-9154-b37eb206c80d` (AWS-RunShellScript, 20:14:07Z-20:14:12Z) on `i-0c35557c4e5385406` (under the owner's
"Yes" to "Run the read-only production inspect for SQL 188?"; the runner was started from stopped for it and was stopped
again at 20:14:18Z), main `dfc22d67` (tarball sha256
`2b3644b176ca0abc59b0b9eea7e28530ec6efbf051a664f1a6fec3e79b541d87`, checked by `sha256sum -c` on the runner,
`SOURCE_COMMIT` matched, staged by transfer run 48150913272): `ok` true, `read_only` true, `source_ok` true,
`pin_execute` false, connected as `checksops_admin`, `already_applied` false, `missing_dependencies` `[]`,
`prerequisites_missing` `[]`, predecessors `{}`, `precondition_failures` `[]`,
`counts.loss_draft_documents_unexpected_required_columns` `0`; the function absent, every `definer_writes` relation ok.
Live `d1fb85338d014922ffcc8ea1def988f96bb704521ac5f6ac85138a17c5e37990`, the derived absent state and staging's pre-state.
Recorded in the production pin (`production_inspect`, `expected_live_definition_sha256`, `staging_acceptance`,
owner-approved `authorization`, `execute: true`) in the reviewed change the owner asked for with "Yes" to opening the
production pin PR for SQL 188. The apply is a separate run after that change is merged, with the owner's words for that
run (authorization phrase `ADD_LOSS_DRAFT_DOCUMENT`).

**Production apply (2026-12-08).** After the pin change (#2279, merged to main as `1ae3f92d` on the owner's "Merge 2279
with CodeQL red once migration guards pass"), transfer run 48157108173 (`sql53-temporary-transfer.yml`) staged main
`1ae3f92d` (tarball sha256 `30bfaa08b00b5b1ab9cb5569e86603f94c98807aaea4cfc8d109f37240167dcc`, checked by `sha256sum -c`
on the runner before each command; `SOURCE_COMMIT` matched). The owner's words for the run: "Run the SQL 188 production
apply" (passed verbatim as the approval statement, `--approval-scope sql188`, workstream
`prod-sql188-loss-draft-add-document-20261208`). Runner: found stopped with no ChecksOps command in progress (two
AWS-managed Inspector commands were queued for it), started at about 20:48Z for the commands, then stopped (confirmed
20:50:33Z).

One-shot `--phase inspect` (SSM `35725ed0-fb2a-4177-8529-76c283121aa4`, Success, 20:49:07Z to 20:49:19Z, run
`11fe749f-473e-49b8-9635-4323df3e7a34`): steps pin, source, inspect and contracts ok, live `d1fb8533…`
(`live_matches_expected` true, `already_applied` false, `apply_preconditions_met` true, `precondition_failures` `[]`);
nothing written. One-shot `--phase apply` (SSM `66baebb0-05dc-418e-876e-74933e274354`, AWS-RunShellScript,
2026-12-08T20:49:26Z to 20:49:39Z, Success, run `7092b477-5a3b-463f-aaf2-e30de76da908`, one_use_id
`sql188-prod-87a8fd47-6832-4950-af65-d0a719ac831a`): all 11 steps ok; its inspect step read live `d1fb8533…`; contracts
claim-ledger (4/4), tenant-isolation (6/6) and financial-write-protections (43/43) ok; receipt `d1fb8533…` →
`871949105b12fa86924e5e6acad4dc6b243c246223c90a7d66d064c736a11826` (intended), result `applied`; post-apply inspect
`already_applied` true, `precondition_failures` `[]`, `aws_add_loss_draft_document(uuid, text, text)` intended with
EXECUTE `checksops` and the owner, `counts.loss_draft_documents_unexpected_required_columns` `0`.

SSM returned the apply command's whole output (22783 characters, under the 24000-character limit; sha256
`57e8be8282c461efc2176ac1a06670db0471fa779e1981bbfefaba7d50a63693`); the command also kept a copy through `tee` on the
runner. The pin's `applied` is `details.applied` unchanged, with `source_staged_by`, the two SSM command ids, `steps`,
`manifest_sha256`, `migration_source_sha256` and an `operator_note` added. `execute` is false again. Not verified: no
document row was written through the function after the apply; the owner had not reported a production acceptance when
this was recorded. "Add document" on the loss draft Docs tab still fails until the API route and the Docs tab change that
call the function ship, each its own guarded step.

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql188` in
`release-sql-specs.mjs`). Intended `871949105b12fa86924e5e6acad4dc6b243c246223c90a7d66d064c736a11826`
(`releaseIntendedHash('sql188', file bytes)`):

```
release sql188 v1
function public.aws_add_loss_draft_document(uuid, text, text): lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=search_path=public, pg_temp prosrc=0e53f501bd395de343bf6c1f8fafc58bdf2e274388fff976de8b111a9083c397 acl=checksops EXECUTE;owner EXECUTE
```

**Expected pre-state (both environments).** The function absent:

```
release sql188 v1
function public.aws_add_loss_draft_document(uuid, text, text): absent
```

That is `d1fb85338d014922ffcc8ea1def988f96bb704521ac5f6ac85138a17c5e37990` (`releaseStateHash('sql188', {})`), read back
on PostgreSQL 16 by `aws/tests/release-sql188-executor.test.mjs`. Each pin records its own environment's read; neither
value is written into a pin before a run reads it. Any other pre-state is a stop.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present`; `functions_owned_by_login` and `function_acl_replaceable` (the function absent, or owned by the
login with only the grants the file keeps or revokes); `definer_can_write_relations` (`check_intake_items`,
`loss_draft_audit_log`, `loss_draft_documents`, `loss_draft_tracking`, `mortgage_handling_requests`, `user_roles`: the
login is a superuser or BYPASSRLS, or owns them without FORCE ROW LEVEL SECURITY). The inspect's
`counts.loss_draft_documents_unexpected_required_columns` must be `0` (the file refuses otherwise).

Post-conditions: the intended fingerprint; the function owned by the login; everything else in schema `public`
unchanged. The tools roll back otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: the staging executor must carry SQL 188 first (executor package refresh through the guarded staging
   executor `deploy` mode, its own reviewed run; the package carries the file and the spec). Then `read-live` for
   `sql188-loss-draft-add-document`. Expected `already_applied` false, `precondition_failures` `[]`,
   `prerequisites_missing` `[]`, `counts.loss_draft_documents_unexpected_required_columns` `0`, live `d1fb8533…`.
   Otherwise stop. Record `LIVE_DEFINITION_SHA256` in the staging pin (`expected_live_definition_sha256`,
   owner-approved `authorization`, `execute: true`, next free wave) in a reviewed change, `apply`, then `read-live`
   again.
2. Production: with the owner's OK for that read, the read-only inspect on the runner
   (`node scripts/deployment-guard/sql188-loss-draft-add-document-production-apply.mjs --inspect`; the one-shot's
   `--phase inspect` refuses at its pin step while the pin is `execute: false`). Expected `precondition_failures` `[]`,
   the count `0`, live `d1fb8533…`; otherwise stop. Record `production_inspect`, copy `live_definition_sha256` into
   `expected_live_definition_sha256`, record the staging runs in `staging_acceptance`, set an owner-approved
   `authorization` and `execute: true`, in one reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql188
   --approval-scope sql188 … --phase apply` with the owner's words (authorization phrase `ADD_LOSS_DRAFT_DOCUMENT`).
4. Record the apply and retire the pin (`execute: false`). Then the API route and the website's Docs tab.

Rollback (not part of this pin; a reviewed step of its own if ever needed): a new numbered migration that drops the
function (after the API stops calling it).
