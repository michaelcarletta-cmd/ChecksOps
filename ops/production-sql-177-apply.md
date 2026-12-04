# Production SQL 177 (the full bank account and routing numbers, kept only as ciphertext)

| key | file | what it does |
|---|---|---|
| `sql177` | `aws/workflows/sql/177_bank_account_number_ciphertext.sql` (sha256 `3f32d5e96a5bb07ace28756c58fde0f30be3f5a8e8f6bf9a6de2e7f903a4cc8e`) | Refuses without `public.payment_provider_methods`, its `routing_last_four` column (SQL 91) or the roles `checksops` and `authenticated` (`55000 sql177_prerequisite_missing`), and when a column of either new name exists other than as a nullable text column with no default (`55000 sql177_unexpected_column`). Then adds `account_number_ciphertext` and `routing_number_ciphertext` to `public.payment_provider_methods` and a CHECK on each. |

**Why.** Owner 2026-12-03: "I send a form directly to check alt which is why i need to see the EIN, account and
routing number. I cant view it in Moov so i need to be able to see it from platform admin compliance and docs for the
tenant". Moov returns only the last four digits of an account number once a bank is added, and ChecksOps keeps only
`last_four` and `routing_last_four` (SQL 91). So the full numbers have to be kept when they are entered. They are
encrypted the way the EIN already is (`moov_onboarding_profiles.ein_ciphertext`, SQL 91): KMS with the onboarding PII
key, bound to the tenant and the field, stored as `kms:v1:...`. The database never holds a plaintext number.

**What it changes.**
- `public.payment_provider_methods.account_number_ciphertext` and `routing_number_ciphertext`: text, nullable, no
  default, no column grant. Every existing row reads NULL for both. SQL 105's table grants (`SELECT`, `INSERT`,
  `UPDATE` to `checksops` and `authenticated`) cover the new columns, and SQL 91's policies stay the write boundary.
- `payment_provider_methods_account_number_ciphertext_check` and `payment_provider_methods_routing_number_ciphertext_check`:
  each column is NULL or `LIKE 'kms:v1:%'`, the rule of `moov_onboarding_profiles_ein_ciphertext_check`, so a
  plaintext number is refused.

Not changed: no function, other column, constraint, index, trigger, policy, RLS setting or grant; no row written by the
apply. No API, Lambda or SPA change is part of this pin. Writing the ciphertext when a bank is added, the platform
owner's audited, code-protected reveal and the Compliance & Docs screen are later, separate steps. Banks added before
those steps have no ciphertext: the tenant re-enters the account to fill it.

**Predecessor.** SQL 91 (`payment_provider_methods.routing_last_four`; applied to production, pin retired). SQL 91
fingerprints only its own `routing_last_four` column and CHECK on this table, so its fingerprint is unchanged by SQL
177 and it keeps reading applied. SQL 177 supersedes, replaces and refuses after nothing; nothing names it.

**Status:** applied in staging (wave 69, 2026-12-04, apply run 47235838216); staging acceptance: the staging apply under the owner's run approval ("the SQL 177 staging apply"); applied to production (2026-12-04); the production pin is retired (`execute: false`). Nothing writes the new columns yet: the API step that encrypts the numbers when a bank is added, and the platform-owner reveal, is a later, separate change.

**Staging read-live (2026-12-03).** Run 47222044244 (main `7084b289c`, after executor inspect run 47220764416 and executor
deploy run 47221422395 (executor CodeSha256 `zuGz6MqP…` -> `rFsZgXzR…`, RevisionId `17cba988…`)), under the owner's words
"SQL 177 staging work": `already_applied` false, `precondition_failures` `[]`, `prerequisites_missing` `[]`, predecessors
`{ sql91: true }`; both columns and both CHECKs absent. Live
`963ebfe6b561b010bdfb5d6c1cf1b7ed988740094f2f9f057b7e2f3bb8a4499f`, equal to the derived pre-state; intended `2943d90e…`.
Recorded in the staging pin (`expected_live_definition_sha256`, `execute: true`, wave 69; wave 65 stays SQL 173's, still
pending; recorded with wave 69 in `aws/tests/helpers/staging-sql-wave1.mjs`). The staging pin's `commit` and the
production pin's `staging_pin_commit` name the commit that added the file (`50531bd3`). The staging apply is a separate
run after this pin is merged and the executor is redeployed carrying it, on the owner's words for that run. The
production pin stays pending.

**Staging executor refreshed and staging apply (2026-12-04).** The staging pin for SQL 177 (wave 69, PR #2168) merged as
`60eecede4`. Executor inspect run 47234294175 (main supersedes only `lib/sql-executor-auth.mjs`), then deploy run 47234787497
updated the staging guarded SQL executor (CodeSha256 `rFsZgXzR…` -> `ICPbbOLFNJ/oox88w/vlxsuS3WzAjOTN84UqBDvaNV0=`, RevisionId
`ed233596-70f4-4210-96ad-e7611ba6112b`). Read-live run 47235331409: `pin_executable` true, `apply_preconditions_met` true, live
`963ebfe6b561b010bdfb5d6c1cf1b7ed988740094f2f9f057b7e2f3bb8a4499f`, equal to the pinned expected.
Apply run 47235838216 (job 144714592745, main `60eecede4`) under the owner's words "the SQL 177 staging apply": `result` applied,
`before_hash` `963ebfe6b561b010bdfb5d6c1cf1b7ed988740094f2f9f057b7e2f3bb8a4499f`, `after_hash`
`2943d90eb1ace50d216b91946ffa82da66a6b7c9cbd6c924ed07c654fea8c5dc` (the intended hash). Read-live run 47236324956: `already_applied` true,
live `2943d90e…`, `precondition_failures` `[]`, both columns and both CHECKs intended, predecessors `{ sql91: true }`. There is no
separate staging record PR for SQL 177: these staging runs are recorded here and in the production pin's `staging_acceptance` by the
production pin PR.

**Production inspect (2026-12-04).** Read-only `--inspect`
(`node scripts/deployment-guard/sql177-bank-account-number-ciphertext-production-apply.mjs --inspect`) through SSM
`b53d9356-6815-4543-aa80-e2e0c5f56ddb` (AWS-RunShellScript) on `i-0c35557c4e5385406` (under the owner's words "run the SQL 177 production
inspect"; runner started from stopped with no command in progress at 00:52:00Z and stopped again at 00:53:10Z), main `60eecede4` (tarball sha256
`2b23c9d3293b91e80cf3d6346007349e83e3ce996a65211e8786ff589d9de23a`, checked by `sha256sum -c` on the runner, `SOURCE_COMMIT` matched, the
migration file's sha256 equal to `source_sha256`, staged by `sql53-temporary-transfer.yml` run 47238097545): `ok` true, `read_only` true,
`source_ok` true, `current_user` `checksops_admin`, `predecessors_applied` true: live
`963ebfe6b561b010bdfb5d6c1cf1b7ed988740094f2f9f057b7e2f3bb8a4499f` (both columns and both CHECKs absent: the derived pre-state, equal to
staging's before its apply), predecessors `{ sql91: true }`, `prerequisites_missing` `[]`, `successors_applied` `[]`, `already_applied`
false, `precondition_failures` `[]`, `apply_preconditions_met` false (no pre-state recorded yet). Production's pre-state equals staging's
(read-live runs 47222044244 and 47235331409 and the staging apply's `before_hash`), so the staging apply took the transition production will.
Recorded in the production pin with the staging apply (run 47235838216) as its staging acceptance and `execute: true` by the
owner-reviewed pin change (the owner's words are quoted in the pin's `authorization`). The owner merges the pin change; the apply runs only
after that merge is on main and staged, under the owner's words for that run (phrase `STORE_BANK_NUMBER_CIPHERTEXT`). Nothing has been
written in production.

**Production apply (2026-12-04).** After the pin change (#2171, approved in the owner's words "open the SQL 177 production pin PR" and
merged to main as `d0de9c8c5` on the owner's "Merge 2171"), transfer run 47251637272 (`sql53-temporary-transfer.yml`; jobs package
144768585622, contracts 144768721909 and upload 144768829387, all success) staged main `d0de9c8c5` (the merge of #2171; tarball sha256
`ee821add3fc365ebb02398638dffa8015b0aa6259abe064d33302d96637c041d`, checked by `sha256sum -c` on the runner before each command; `SOURCE_COMMIT`
matched). The owner's words for the run: "Run the SQL 177 production apply, STORE_BANK_NUMBER_CIPHERTEXT" (passed verbatim as the approval
statement, `--approval-scope sql177`, workstream `prod-sql177-bank-account-number-ciphertext-20261204`).

Runner: found stopped with no command in progress; started at 02:27:51Z (running and SSM Online 02:28:07Z). Root volume 39% used (16G, 6.2G
used) before the SQL commands. It stayed on for the one-shot inspect, the apply and the post-apply inspect, and was stopped at 02:29:27Z
(stopped 02:29:58Z).

One-shot `--phase inspect` (SSM `b0ce1db6-0086-415e-85b6-738f9c1d8901`, Success, response code 0, 02:28:26Z to 02:28:38Z, run
`e43d13a4-4e8d-4052-8211-82c3721f9caf`): steps pin, source, inspect and contracts ok, live `963ebfe6…` (`live_matches_expected` true, `already_applied`
false, `apply_preconditions_met` true, `precondition_failures` `[]`); nothing written. One-shot `--phase apply` (SSM
`fb29fa9d-1c75-4bc7-9ff8-eca82d17164d`, AWS-RunShellScript, 2026-12-04T02:28:54.179Z to 02:29:07.179Z, Success, response code 0, run
`bcd43ee5-189a-494a-8fa1-dc13388ac991`, one_use_id `sql177-prod-fba5189e-40c6-45eb-a25b-d190ca2c7ab3`): all 11 steps ok; its inspect step read live
`963ebfe6…` (`live_matches_expected` true, `precondition_failures` `[]`); contracts claim-ledger (4/4), tenant-isolation (6/6) and
financial-write-protections (43/43) ok; manifest `494e2bbe…`; receipt `963ebfe6…` → `2943d90eb1ace50d216b91946ffa82da66a6b7c9cbd6c924ed07c654fea8c5dc`
(intended), result `applied`; post-apply inspect `already_applied` true, `precondition_failures` `[]`, both columns and both CHECKs on
`payment_provider_methods` `intended`, predecessors `{ sql91: true }`. A separate read-only `--inspect` afterwards (SSM
`1cb9a47e-0d17-419f-addd-2e7c335092d1`, Success, response code 0, 02:29:21Z to 02:29:25Z): `ok` true, `read_only` true, `source_ok` true,
`pin_execute` true, `already_applied` true, `precondition_failures` `[]`, live `2943d90e…` equal to the intended hash, all 4 objects `intended`.

**The apply output is recorded whole.** The apply command's stdout came back whole from SSM (20968 characters, under the 24000-character
limit); the command also wrote the one-shot's whole output to `/var/tmp/sql177-prod-apply-1796351334.out` on the runner and printed its size
and sha256 (20406 bytes, `0a802d2a8c7ea4a81569f884b863a0ef20baabc77e8e969b181a5a83a1356512`), and the JSON part of the returned stdout has the
same sha256. Top-level `ok` true, `errors` `[]`, `manifest_deleted` true. The `details.applied` block is recorded in the pin's `applied` unchanged
(plus `source_staged_by`, the three SSM command ids, `steps`, `manifest_sha256` and `migration_source_sha256` from the same output, and the
operator's record appended to `one_shot_note`) and in `production_evidence`; `execute` is false again. Not verified: no row of
`payment_provider_methods` was read and no ciphertext was written after the apply; the owner had not reported a production acceptance when this
was recorded. Until the API step ships, both columns stay null.

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql177` in
`release-sql-specs.mjs`). Intended `2943d90eb1ace50d216b91946ffa82da66a6b7c9cbd6c924ed07c654fea8c5dc`:

```
release sql177 v1
column public.payment_provider_methods.account_number_ciphertext: text notnull=false default=- acl=
column public.payment_provider_methods.routing_number_ciphertext: text notnull=false default=- acl=
constraint public.payment_provider_methods payment_provider_methods_account_number_ciphertext_check: 10e5a02cd92acdb0757494c676db33ed3a87af9d1668d7342a0e3c84e016710c validated=true
constraint public.payment_provider_methods payment_provider_methods_routing_number_ciphertext_check: 66df0b83a6ef73eefcb7df373ef5467fe08f9ce4711f355ee7e711198489123e validated=true
```

**Expected pre-state (both environments).** Both columns and both CHECKs absent (SQL 91 applied):

```
release sql177 v1
column public.payment_provider_methods.account_number_ciphertext: absent
column public.payment_provider_methods.routing_number_ciphertext: absent
constraint public.payment_provider_methods payment_provider_methods_account_number_ciphertext_check: absent
constraint public.payment_provider_methods payment_provider_methods_routing_number_ciphertext_check: absent
```

That is `963ebfe6b561b010bdfb5d6c1cf1b7ed988740094f2f9f057b7e2f3bb8a4499f` (`releaseStateHash('sql177', {})`), read back on PostgreSQL 16 by
`aws/tests/release-sql177-executor.test.mjs`. Each pin records its own environment's read; neither value is written
into a pin before a run reads it. A pre-state other than this one is a stop.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present`; `predecessors_applied` (SQL 91); `added_columns_absent_or_intended` (both columns absent,
or nullable text with no default and no column grant); `altered_relations_owned_by_login` (`payment_provider_methods`:
`ALTER TABLE` needs the owner).

Post-conditions: the intended fingerprint; the table still owned by the login; everything else in schema `public`
unchanged. The tools roll back otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: the staging executor must carry SQL 177 first (executor package refresh through the guarded staging
   executor `deploy` mode, its own reviewed run; the package carries the file and the spec). Then `read-live` for
   `sql177-bank-account-number-ciphertext`. Expected `already_applied` false, `precondition_failures` `[]`,
   `prerequisites_missing` `[]`, `predecessors` `{ sql91: true }`, live `963ebfe6…`. Otherwise stop. Record
   `LIVE_DEFINITION_SHA256` in the staging pin (`expected_live_definition_sha256`, owner-approved `authorization`,
   `execute: true`, wave 69) in a reviewed change, `apply`, then `read-live` again.
2. Production: with the owner's OK for that read, the tool's own read-only inspect on the runner
   (`node scripts/deployment-guard/sql177-bank-account-number-ciphertext-production-apply.mjs --inspect`; the one-shot's
   `--phase inspect` refuses at its pin step while the pin is `execute: false`). Expected
   `precondition_failures` `[]`, live `963ebfe6…`; otherwise stop. Record `production_inspect`, copy
   `live_definition_sha256` into `expected_live_definition_sha256`, record the staging runs in `staging_acceptance`,
   set an owner-approved `authorization` and `execute: true`, in one reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql177
   --approval-scope sql177 … --phase apply` with the owner's words (authorization phrase `STORE_BANK_NUMBER_CIPHERTEXT`).
4. Record the apply and retire the pin (`execute: false`).
5. Then the API (write the ciphertext when a bank is added; the platform owner's audited reveal) and the website
   (Platform Admin, Compliance & Docs), each through its own guarded path and approval.

Rollback (not part of this pin; a reviewed step of its own if ever needed): a new numbered migration that drops the
two CHECKs and the two columns.
