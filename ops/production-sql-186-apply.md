# Production SQL 186 (a check's 2nd mortgage company gets its own loss draft)

| key | file | what it does |
|---|---|---|
| `sql186` | `aws/workflows/sql/186_second_loss_draft.sql` (sha256 `ac0508c0801da10aedf482bd93270b82b0b41a35abb83457cb035841289c1c91`) | Refuses (`55000`) without the relations, columns, functions and roles it uses (`sql186_prerequisite_missing`), when the applying login does not reach the tables the functions write past RLS (`sql186_definer_cannot_reach`), when `idx_loss_draft_check_id` is neither the Supabase definition nor its own (`sql186_unexpected_index`) and when another unique index keys `loss_draft_tracking` on the check alone (`sql186_other_per_check_unique`). Then redefines the index, creates `public.aws_add_second_loss_draft(uuid, text, text)` and replaces SQL 166's `public.aws_mortgage_desk_set_monitoring(uuid, text)`. |

**Why.** Owner 2026-12-07: "Users need to be able to add another mortgage to be handled by the mortgage agent. I
uploaded a check for Rossi and checked off that there are two mortgage companies, but only one is showing up for the
mortgage agent to contact. There needs to be an additional area for monitored or not monitored button to be clicked and
to add the mortgage information so the mortgage agent can see it and contact that mortgage department". Today
`idx_loss_draft_check_id` allows one loss draft per check, the API cannot write the 2nd of a pair, and SQL 166's
Monitored / Not Monitored takes the first loss draft of the request's check. The file was reviewed and merged in #2243
(`2b9c1b45`).

**Order.** Predecessor and supersedes SQL 166 (as SQL 150 for SQL 147): SQL 166 is applied in staging (wave 58) and in
production (2026-11-14), and SQL 186 replaces its one function. The engine refuses SQL 186 (`predecessors_applied`)
unless SQL 166 reads applied; after SQL 186, SQL 166 counts as applied through SQL 186. No
`superseded_intended_sha256` is pinned: SQL 166 has no other object.

**What it changes.**
- `public.idx_loss_draft_check_id` is redefined in place, same name: `UNIQUE (check_intake_item_id,
  COALESCE(endorsement_order, 1)) WHERE check_intake_item_id IS NOT NULL`, replacing the Supabase definition
  (`supabase_20260309012836`: `UNIQUE (check_intake_item_id) WHERE check_intake_item_id IS NOT NULL`). A check keeps at
  most one loss draft for its 1st mortgage company (an unordered one counts as the 1st) and gains one for its 2nd. No
  existing row can violate the new key while the old one holds.
- `public.aws_add_second_loss_draft(_first_loss_draft_id uuid, _mortgage_servicer text, _loan_number text) RETURNS
  jsonb` (plpgsql, VOLATILE, SECURITY DEFINER, `search_path = public, pg_temp`). The caller (`auth.uid()`) must be a
  member of the tenant of the 1st loss draft's check. In one transaction it locks the 1st and the check's loss drafts,
  marks the 1st `endorsement_order 1` where it is NULL, inserts the 2nd (same claim and check, `pending_send`,
  `monitored`, nothing escrowed, `endorsement_order 2`, predecessor the 1st) and writes one `loss_draft_audit_log` row
  (`created`) and one `check_audit_log` row (`second_loss_draft_added`). Refusals: `not_authorized` (42501),
  `loss_draft_not_found` (P0002, also another tenant's), `invalid_mortgage_servicer`, `invalid_loan_number`,
  `second_loss_draft_invalid` (22023) and `second_loss_draft_exists` (23505). `EXECUTE` for `checksops` and the
  owner; `PUBLIC`, `anon`, `authenticated` and `service_role` revoked.
- SQL 166's `public.aws_mortgage_desk_set_monitoring(uuid, text)`: the same attributes, result and ACL, and SQL 166's
  body with one change: the loss draft lookup also matches `COALESCE(ld.endorsement_order, 1) =
  COALESCE(v_req.endorsement_order, 1)`, so each Mortgage Desk request works its own mortgage company's loss draft. A
  2nd request with no 2nd loss draft reads `request_has_no_loss_draft`, as a check with none does today.

Not changed: no table, column, constraint, trigger, other function, policy, RLS setting or grant; no row written by the
apply (the index is rebuilt). The API route that calls the new function, the check screen's 2nd mortgage company area,
the check screens listing both and the upload form saving the 2nd name are later changes; no API, Lambda or SPA change
is part of this pin.

**Status:** applied in staging (wave 78, 2026-12-08, apply run 47957183511); staging acceptance: the staging apply under the owner's run approval ("open the SQL 184 record PR, and run the SQL 186 staging steps and the read-only production check"); production pin execute-authorized on production's own pre-state (read-only inspect SSM `bb97f4be-ab96-418e-8b41-140262fa9b2c`, 2026-12-08) by the owner-reviewed pin change; applied to production (2026-12-08); the production pin is retired (`execute: false`).

**Staging read-live (2026-12-07).** Run 47860135138 (main `a0ce6be5`, after executor inspect run 47853520551 and executor
deploy run 47854217614, which added `sql/186_second_loss_draft.sql` and superseded the three release libraries, no
collision), under the owner's words "SQL 186 staging executor deploy" and "Run the SQL 186 staging read-live":
`already_applied` false, `precondition_failures` `[]`, `prerequisites_missing` `[]`, predecessors `{"sql166": true}`,
`index_definitions` `supabase_20260309012836`, `other_per_check_unique_indexes` 0, every `definer_writes` relation ok.
Live `083a1ff78616a0c521393d80828a8a20da1b62259e9bd1d93e20d83490bb62cd`, equal to the derived pre-state; intended `29e941b9…`.
Recorded in the staging pin (`expected_live_definition_sha256`, `execute: true`, wave 78) under the owner's "Open the pin
PR" (recorded with wave 78 in `aws/tests/helpers/staging-sql-wave1.mjs`). The staging apply is a separate run after this
pin is merged and the executor is redeployed carrying it. The production pin stays pending. The staging pin's `commit`
and the production pin's `staging_pin_commit` name the commit that added the file (`2b9c1b45`).

**Staging apply (2026-12-08).** After the staging pin change (#2246, merged to main as `44f0f459`), executor inspect run
47956162102 read the executor current at main `c43bb0ab` (CodeSha256 `tGsR1LhO…`, RevisionId `5854f6b8…`; no deploy
needed). Read-live run 47956725152 read the pre-state again (`083a1ff7…`, `already_applied` false,
`precondition_failures` `[]`; an earlier dispatch, run 47956623717, stopped at its input check without
`approved_commit`, nothing ran). Apply run 47957183511 applied SQL 186 in staging (wave 78): receipt before `083a1ff7…`,
after `29e941b9…` (the pin's intended). Read-live run 47957653446 then read the intended `29e941b9…` (`already_applied`
true, `precondition_failures` `[]`). Under the owner's words "open the SQL 184 record PR, and run the SQL 186 staging
steps and the read-only production check". This is the production pin's staging acceptance; production's pre-state is
read by the production inspect.

**Production inspect (2026-12-08).** Read-only `--inspect`
(`node scripts/deployment-guard/sql186-second-loss-draft-production-apply.mjs --inspect`) through SSM
`bb97f4be-ab96-418e-8b41-140262fa9b2c` (AWS-RunShellScript, 00:56:14Z-00:56:19Z) on `i-0c35557c4e5385406` (under the same
words; the runner was started from stopped for it and stopped again afterwards), main `c43bb0ab` (tarball sha256
`89190c2113ffef04da7d6a56f7a062ba92f86f9e6405b47dfe36813e320069db`, checked by `sha256sum -c` on the runner,
`SOURCE_COMMIT` matched, staged by transfer run 47946417798): `ok` true, `read_only` true, `source_ok` true,
`pin_execute` false, connected as `checksops_admin`, `already_applied` false, `prerequisites_missing` `[]`, predecessors
`{"sql166": true}`, `precondition_failures` `[]`; the new function absent, SQL 166's function `different` (as SQL 166
left it), `idx_loss_draft_check_id` at `supabase_20260309012836`, every `definer_writes` relation ok,
`other_per_check_unique_indexes` 0. Live `083a1ff78616a0c521393d80828a8a20da1b62259e9bd1d93e20d83490bb62cd`, the derived
pre-state and staging's. Recorded in the production pin (`production_inspect`, `expected_live_definition_sha256`,
`staging_acceptance`, owner-approved `authorization`, `execute: true`) in the reviewed change the owner asked for with
"open the SQL 186 production pin PR". The apply is a separate run after that change is merged, with the owner's words
for that run (authorization phrase `ADD_SECOND_LOSS_DRAFT`).

**Production apply (2026-12-08).** After the pin change (#2261, merged to main as `41003da7` on the owner's "Merge 2261
after the main merge is green"), transfer run 47965032909 (`sql53-temporary-transfer.yml`) staged main `41003da7` (tarball
sha256 `eaf0eeceb850de45565d89259a731f19b66fca734eeef94f21bd0dae2c969c75`, checked by `sha256sum -c` on the runner before each
command; `SOURCE_COMMIT` matched). The owner's words for the run: "ADD_SECOND_LOSS_DRAFT" (passed verbatim as the approval
statement, `--approval-scope sql186`, workstream `prod-sql186-second-loss-draft-20261208`). Runner: found stopped, started for
the commands with no other command pending, then stopped.

One-shot `--phase inspect` (SSM `89fb99a5-cf4b-41c2-a3c9-a16a9471e4ca`, Success, 01:45:51Z to 01:46:03Z, run
`f228acb3-2cc1-4648-88fc-47e15bf3cfd4`): steps pin, source, inspect and contracts ok, live `083a1ff7…` (`live_matches_expected`
true, `already_applied` false, `apply_preconditions_met` true, `precondition_failures` `[]`, `other_per_check_unique_indexes` 0);
nothing written. One-shot `--phase apply` (SSM `0b8a6b39-e2cb-498c-a67d-44ba4e7891c6`, AWS-RunShellScript, 2026-12-08T01:46:17Z
to 01:46:30Z, Success, run `5338c731-6172-4009-b8b5-01ac54b8c4f2`, one_use_id `sql186-prod-6df95580-59be-41b3-8dc4-60e7b95aa433`):
all 11 steps ok; its inspect step read live `083a1ff7…`; contracts claim-ledger (4/4), tenant-isolation (6/6) and
financial-write-protections (43/43) ok; receipt `083a1ff7…` →
`29e941b90b25c22afca657702ca158d748587f6b6f88930edf8f797113138f48` (intended), result `applied`; post-apply inspect
`already_applied` true, `precondition_failures` `[]`, both functions intended (EXECUTE `checksops` and the owner),
`idx_loss_draft_check_id` intended; the unrelated catalog counts show 198 triggers, as before.

SSM returned the apply command's output truncated at 24000 characters; the rest of the one-shot's output file on the runner
(26312 bytes, sha256 `8f22bfba3aeb97f929b7157b3f9907fd512da2557d01b3b3d9dcb3bf7aeec728`) was read back by SSM
`924ca057-ce76-427b-bf30-a6ad0ddc8979`, and the joined output matches that size and sha256. The pin's `applied` is
`details.applied` unchanged, with `source_staged_by`, the two SSM command ids, `steps`, `manifest_sha256` and
`migration_source_sha256` added from the same output. `execute` is false again. Not verified: no `loss_draft_tracking` row
was read after the apply, and nothing calls the new function yet; the owner had not reported a production acceptance when
this was recorded. Next: the API route, the check screen's 2nd mortgage company area, the check screens listing both and
the upload form saving the 2nd name.

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql186` in
`release-sql-specs.mjs`). Intended `29e941b90b25c22afca657702ca158d748587f6b6f88930edf8f797113138f48`
(`releaseIntendedHash('sql186', file bytes)`):

```
release sql186 v1
function public.aws_add_second_loss_draft(uuid, text, text): lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=search_path=public, pg_temp prosrc=394452d6c3cf7c17c954387cda86cf71e13cf3c0955145c60af21482cc170782 acl=checksops EXECUTE;owner EXECUTE
function public.aws_mortgage_desk_set_monitoring(uuid, text): lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=search_path=public, pg_temp prosrc=1214489b99a4f906f88976e899a9e69e29ad90e57648a73c576adc2fbf7cfb4c acl=checksops EXECUTE;owner EXECUTE
index public.loss_draft_tracking idx_loss_draft_check_id: 846890f1570d48a2dc30fc685ef9209680f80ecf31a3acd232592d8f8b0637ab
```

**Expected pre-state (both environments).** SQL 166's function as SQL 166 left it, the new function absent, the index at
the Supabase definition:

```
release sql186 v1
function public.aws_add_second_loss_draft(uuid, text, text): absent
function public.aws_mortgage_desk_set_monitoring(uuid, text): lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=search_path=public, pg_temp prosrc=d30abdb6fc8b72300e57ec227d976ab6127ab3632f68a57402b8575ca05fa52b acl=checksops EXECUTE;owner EXECUTE
index public.loss_draft_tracking idx_loss_draft_check_id: dad94b5eea355774b600be653c52ef932d0c8401a54a4b735c8009144cfe7782
```

That is `083a1ff78616a0c521393d80828a8a20da1b62259e9bd1d93e20d83490bb62cd`, derived from SQL 166's bytes and the spec (`releaseReplacedPreState('sql186')` with SQL 166's
function) and read back on PostgreSQL 16 by `aws/tests/release-sql186-executor.test.mjs`. Each pin records its own
environment's read; neither value is written into a pin before a run reads it. Any other pre-state is a stop.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present`; `predecessors_applied` (SQL 166); `functions_owned_by_login` and `function_acl_replaceable`
(each function absent, or owned by the login with only the grants the file keeps or revokes); `function_results_match`;
`replaced_indexes_replaceable` (`idx_loss_draft_check_id` live as the Supabase definition or the file's own; absent or
any other definition refuses); `no_other_per_check_unique_index` (`counts.other_per_check_unique_indexes` `0`);
`definer_can_write_relations` (`check_audit_log`, `check_intake_items`, `check_messages`, `loss_draft_audit_log`,
`loss_draft_tracking`, `mortgage_handling_requests`: the login is a superuser or BYPASSRLS, or owns them without FORCE
ROW LEVEL SECURITY).

Post-conditions: the intended fingerprint; both functions owned by the login; everything else in schema `public`
unchanged. The tools roll back otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: the staging executor must carry SQL 186 first (executor package refresh through the guarded staging
   executor `deploy` mode, its own reviewed run; the package carries the file and the spec). Then `read-live` for
   `sql186-second-loss-draft`. Expected `already_applied` false, `precondition_failures` `[]`,
   `prerequisites_missing` `[]`, `predecessors` `{"sql166": true}`, `counts.other_per_check_unique_indexes` `0`,
   live `083a1ff7…`. Otherwise stop. Record `LIVE_DEFINITION_SHA256` in the staging pin
   (`expected_live_definition_sha256`, owner-approved `authorization`, `execute: true`, next free wave) in a reviewed
   change, `apply`, then `read-live` again.
2. Production: with the owner's OK for that read, the read-only inspect on the runner
   (`node scripts/deployment-guard/sql186-second-loss-draft-production-apply.mjs --inspect`; the one-shot's
   `--phase inspect` refuses at its pin step while the pin is `execute: false`). Expected `precondition_failures` `[]`,
   the count `0`, live `083a1ff7…`; otherwise stop. Record `production_inspect`, copy
   `live_definition_sha256` into `expected_live_definition_sha256`, record the staging runs in `staging_acceptance`,
   set an owner-approved `authorization` and `execute: true`, in one reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql186
   --approval-scope sql186 … --phase apply` with the owner's words (authorization phrase `ADD_SECOND_LOSS_DRAFT`).
4. Record the apply and retire the pin (`execute: false`). Then the API route, the check screen's 2nd mortgage company
   area, the check screens listing both and the upload form saving the 2nd name.

Rollback (not part of this pin; a reviewed step of its own if ever needed): a new numbered migration that puts back the
one-per-check index (after any check's 2nd loss draft is removed) and SQL 166's function body, and drops the new
function after the API stops calling it.
