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

**Status:** staging pin execute-authorized (wave 69); not applied anywhere. The production pin is pending.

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
2. Production: with the owner's OK for that read, the read-only inspect on the runner
   (`node scripts/deployment-guard/production-sql-one-shot.mjs --migration sql177 … --phase inspect`). Expected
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
