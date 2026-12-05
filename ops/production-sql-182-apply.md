# Production SQL 182 (the claim's expected supplement total; before SQL 181)

| key | file | what it does |
|---|---|---|
| `sql182` | `aws/workflows/sql/182_claim_settlements_supplement_expected.sql` (sha256 `c4b0ad97c3d39c1643b8cd4d1d57152b4334ea883cca9b15d0588e73899f4eab`) | Refuses without `public.claim_settlements` or its `claim_id` column (`55000 sql182_prerequisite_missing`), when `checksops` or `authenticated` reads the table through column grants only (`55000 sql182_column_level_select`), and when `supplement_expected` exists other than as `numeric(12,2) NOT NULL DEFAULT 0` (`55000 sql182_unexpected_column`). Then adds `supplement_expected` to `public.claim_settlements`. |

**Why.** SQL 181's staging read-live (guarded staging SQL executor run 47529251184, 2026-12-05) reported
`prerequisites_missing` `["column public.claim_settlements.supplement_expected"]`. The column was only ever added by
`supabase/migrations/20260607000000_claim_check_tracking.sql` (`DECIMAL(12,2) NOT NULL DEFAULT 0`); no AWS migration
created it, so the AWS staging database never had it. The website already reads it (`src/lib/claimLedgerTotals.ts`,
`ClaimLedgerCard`, `ClaimFundsSummary`, `ProjectPlanCard`: expected = RCV - non-recoverable depreciation + supplement
expected) and treats a missing value as 0. The owner chose to add it (2026-12-05, "Option 1") rather than leave the
supplement out of SQL 181's outstanding figure.

**Order: SQL 182 before SQL 181, in each environment.** SQL 181 requires this column: its file refuses with
`sql181_prerequisite_missing` and the release engine's `prerequisites_present` fails without it. SQL 182 has no
predecessor and names nothing of SQL 181's, so it can be applied at any time before SQL 181.

**What it changes.**
- `public.claim_settlements.supplement_expected`: `numeric(12,2) NOT NULL DEFAULT 0`, no column grant. Every existing
  row reads 0, which is what the website already assumes for the missing column, so no figure changes.

Who can write and read it: no grant or policy changes. Nothing writes the column today: the settlement writer
(`aws/functions/api/write-claim-settlement.mjs`, `SETTLEMENT_BREAKDOWN_COLUMNS`) and SQL 53's
`save_claim_settlement_breakdown` name only the category amounts, so no column `INSERT` or `UPDATE` grant is added. A
table-level `SELECT` covers a new column. A role reading the table through column-level `SELECT` grants only would not
see it (and its `SELECT *` would start failing), so the file refuses in that case rather than guess a grant; the
inspect reports it beforehand as `counts.claim_settlements_column_only_select_roles`, which must be `0`.

Not changed: no function, other column, constraint, index, trigger, policy, RLS setting or grant; no row written by the
apply. No API, Lambda or SPA change is part of this pin.

**Predecessor.** None. `claim_settlements` came from the restored database and no AWS migration fingerprints its
columns, so SQL 182 supersedes, replaces and refuses after nothing.

**Status:** applied in staging (wave 74, 2026-12-05, apply run 47545906639); staging acceptance: the staging apply under the owner's run approval ("Proceed with the SQL 182 staging steps"); production pin execute-authorized on production's own pre-state (read-only inspect SSM `365184d6-23c0-42b3-93ed-af0e1ef1331b`, 2026-12-05) by the owner-reviewed pin change; not applied in production.

**Staging read-live (2026-12-05).** Run 47540396057 (main `0e08d8ac1`, after executor inspect run 47539684479 and executor
deploy run 47540046913 (executor CodeSha256 `8wZ/h/al…` -> `1VBjheSw…`, RevisionId `292d3c18…`)), under the owner's words
"Proceed with the SQL 182 staging steps": `already_applied` false, `precondition_failures` `[]`, `prerequisites_missing`
`[]`, predecessors `{}`, `claim_settlements.supplement_expected` absent, `claim_settlements_column_only_select_roles` 0.
Live `d898ee1d7312938851a899e0b874ad99ff477727cff4321cf45eb5a49172a593`, equal to the derived pre-state; intended `a6be39ca…`.
Recorded in the staging pin (`expected_live_definition_sha256`, `execute: true`, wave 74; wave 73 stays SQL 181's, still
pending, and SQL 182 is applied before it) under the same words (recorded with wave 74 in
`aws/tests/helpers/staging-sql-wave1.mjs`). The staging apply is a separate run after this pin is merged and the executor
is redeployed carrying it. The production pin stays pending. The staging pin's `commit` and the production pin's
`staging_pin_commit` name the commit that added the file (`4ab5e9cd`).

**Staging executor refreshed and staging apply (2026-12-05).** The staging pin for SQL 182 (wave 74, PR #2211) merged as
`3858172d4`. Executor inspect run 47545233361, then deploy run 47545603525 updated the staging guarded SQL executor
(CodeSha256 `1VBjheSw…` -> `ogg7EWaRQXUzH5SZ7IROphbXyU/Py7Tl7m1uf1t2m9g=`, RevisionId `1f0522d7-cec2-437b-8921-0ff3c46596fb`).
Apply run 47545906639 (job 145754349329, main `3858172d4`) under the owner's words "Proceed with the SQL 182 staging steps": `result`
applied, `before_hash` `d898ee1d7312938851a899e0b874ad99ff477727cff4321cf45eb5a49172a593` (equal to the pinned expected; no
separate read-live ran between the deploy and the apply), `after_hash` `a6be39ca1a4bb39857c65ca9f3a05c53b2edefb7d861d83039021774a8fe22fa`
(the intended hash). Read-live run 47546208304: `already_applied` true, live `a6be39ca…`, `precondition_failures` `[]`,
`prerequisites_missing` `[]`. SQL 181's staging read-live run 47546582009 then found the column (`prerequisites_missing` `[]`).
There is no separate staging record PR for SQL 182: these staging runs are recorded here and in the production pin's
`staging_acceptance` by the production pin PR.

**Production inspect (2026-12-05).** Read-only `--inspect`
(`node scripts/deployment-guard/sql182-claim-settlements-supplement-expected-production-apply.mjs --inspect`) through SSM
`365184d6-23c0-42b3-93ed-af0e1ef1331b` (AWS-RunShellScript) on `i-0c35557c4e5385406` (under the owner's words "Proceed with the SQL 182
production inspect"; runner started from stopped with no command in progress at 17:42:54Z and stopped again at 17:53:58Z; an AWS Inspector
SSM document queued by AWS while the runner was on, `38b98352-a60b-49e6-bede-dd47fd498307`, had its invocation Failed on the runner but was still listed
in progress when it was stopped), main `b0cb13df0` (tarball sha256 `2a0d56ac3e2e5a25ce0c8c92cca9f34392be08256a41181357526be2aba7c1da`,
checked by `sha256sum -c` on the runner, `SOURCE_COMMIT` matched, staged by `sql53-temporary-transfer.yml` run 47549268915): `ok` true,
`read_only` true, `source_ok` true, `current_user` `checksops_admin`, `predecessors_applied` true: live
`d898ee1d7312938851a899e0b874ad99ff477727cff4321cf45eb5a49172a593` (`claim_settlements.supplement_expected` absent: the derived
pre-state, equal to staging's before its apply), predecessors `{}`, `claim_settlements_column_only_select_roles` 0,
`prerequisites_missing` `[]`, `successors_applied` `[]`, `already_applied` false, `precondition_failures` `[]`, `apply_preconditions_met` false
(no pre-state recorded yet). Production's pre-state equals staging's (read-live run 47540396057 and the staging apply's `before_hash`), so the
staging apply took the transition production will. Recorded in the production pin with the staging apply (run 47545906639) as its staging
acceptance and `execute: true` by the owner-reviewed pin change (the owner's words are quoted in the pin's `authorization`). The owner merges
the pin change; the apply runs only after that merge is on main and staged, under the owner's words for that run (phrase
`ADD_SUPPLEMENT_EXPECTED`). Nothing has been written in production.

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql182` in
`release-sql-specs.mjs`). Intended `a6be39ca1a4bb39857c65ca9f3a05c53b2edefb7d861d83039021774a8fe22fa`:

```
release sql182 v1
column public.claim_settlements.supplement_expected: numeric(12,2) notnull=true default=5feceb66ffc86f38d952786c6d696c79c2dbc239dd4e91b46729d73a27fb57e9 acl=
```

**Expected pre-state (both environments).** The column absent:

```
release sql182 v1
column public.claim_settlements.supplement_expected: absent
```

That is `d898ee1d7312938851a899e0b874ad99ff477727cff4321cf45eb5a49172a593` (`releaseStateHash('sql182', {})`), read back on PostgreSQL 16 by
`aws/tests/release-sql182-executor.test.mjs`. Each pin records its own environment's read; neither value is written
into a pin before a run reads it. If an environment already has the column exactly as the Supabase migration made it,
its read is the intended fingerprint with `already_applied` true: record that and retire the pin without an apply, in
its own reviewed change. Any other pre-state is a stop.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present`; `added_columns_absent_or_intended` (the column absent, or `numeric(12,2) NOT NULL DEFAULT 0`
with no column grant); `altered_relations_owned_by_login` (`claim_settlements`: `ALTER TABLE` needs the owner). The
inspect's `counts.claim_settlements_column_only_select_roles` must be `0` (the file refuses otherwise).

Post-conditions: the intended fingerprint; the table still owned by the login; everything else in schema `public`
unchanged. The tools roll back otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: the staging executor must carry SQL 182 first (executor package refresh through the guarded staging
   executor `deploy` mode, its own reviewed run; the package carries the file and the spec). Then `read-live` for
   `sql182-claim-settlements-supplement-expected`. Expected `already_applied` false, `precondition_failures` `[]`,
   `prerequisites_missing` `[]`, `counts.claim_settlements_column_only_select_roles` `0`, live `d898ee1d…`. Otherwise
   stop. Record `LIVE_DEFINITION_SHA256` in the staging pin (`expected_live_definition_sha256`, owner-approved
   `authorization`, `execute: true`, next free wave) in a reviewed change, `apply`, then `read-live` again. Then SQL
   181's staging read-live can be repeated (`ops/production-sql-181-apply.md`).
2. Production: with the owner's OK for that read, the read-only inspect on the runner
   (`node scripts/deployment-guard/sql182-claim-settlements-supplement-expected-production-apply.mjs --inspect`; the
   one-shot's `--phase inspect` refuses at its pin step while the pin is `execute: false`). Expected
   `precondition_failures` `[]`, the count `0`, live `d898ee1d…`; otherwise stop. Record `production_inspect`, copy
   `live_definition_sha256` into `expected_live_definition_sha256`, record the staging runs in `staging_acceptance`,
   set an owner-approved `authorization` and `execute: true`, in one reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql182
   --approval-scope sql182 … --phase apply` with the owner's words (authorization phrase `ADD_SUPPLEMENT_EXPECTED`).
4. Record the apply and retire the pin (`execute: false`). Then SQL 181's production steps.

Rollback (not part of this pin; a reviewed step of its own if ever needed): a new numbered migration that drops the
column (SQL 181 must be rolled back first, since it reads it).
