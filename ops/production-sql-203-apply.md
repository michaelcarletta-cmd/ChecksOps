# Production SQL 203 (a partner's saved Moov account id, for paying a partner connected outside ChecksOps)

| key | file | what it does |
|---|---|---|
| `sql203` | `aws/workflows/sql/203_partner_payment_account.sql` (sha256 `a63985f7608555600022c41906cb5d93e434e43ab408da19abaf63562d098c1f`, authored by `6af4848cc`) | Refuses without its prerequisites (`55000 sql203_prerequisite_missing`) or unless the applying login can read `shared_checks`, `tenant_partnerships` and `payment_provider_accounts` past row security (`55000 sql203_definer_cannot_read`); then creates the read-only, checksops-only SECURITY DEFINER `aws_partner_payment_account`. |

**Why.** Owner report 2026-12-19: Condition One could not pay its partner Freedom Adjustment LLC; the payment screen
answered "This partner hasn't finished payment setup". The send endpoint
(`aws/functions/api/providers/production/moov-send.mjs`, `resolveDestinations`) finds a partner's Moov account only by
`GET /accounts?foreignID=<partner tenant id>` and keeps only an account tagged as that tenant's (`isTenantAccountFor`:
the foreignID and the `checksops_tenant_id` metadata). Freedom's Moov account was connected outside ChecksOps, so it
carries neither, the lookup finds nothing and the API answers `partner_setup_required`. The partner organization did save
its Moov account id in `public.payment_provider_accounts` (provider `moov`, per environment), but the API login
(`checksops`, a member of `authenticated`, subject to row security) cannot read another organization's row there.

**What it does.**
- A new function `public.aws_partner_payment_account(_tenant_id uuid, _partner_tenant_id uuid, _check_id uuid,
  _environment text)` returns jsonb (plpgsql, STABLE, SECURITY DEFINER, `search_path = public`, `row_security = off`,
  owned by the applying login; EXECUTE revoked from PUBLIC and granted to `checksops` only). SQL 165's
  `aws_vendor_payees_for_tenant` shape. It reads only and never raises for a refusal. In order:
  - `{"ok": false, "error": "forbidden"}`: no signed-in user (`auth.uid()` NULL), any NULL argument, or the caller is not
    a member of `_tenant_id` (`aws_user_tenant_ids()`);
  - `{"ok": false, "error": "forbidden"}`: `_partner_tenant_id` = `_tenant_id`;
  - `{"ok": false, "error": "invalid_environment"}`: `_environment` is not `production` or `sandbox`;
  - `{"ok": false, "error": "partner_not_shared"}`: the partner relationship does not hold;
  - otherwise `{"ok": true, "provider_account_id": <text or null>}`.
- The partner relationship is exactly the predicate `moov-send.mjs` `resolveDestinations` uses today (its `share`
  query): an unrevoked `shared_checks` row for `_check_id` from `_tenant_id` to the partner, OR the pair live in
  `tenant_partnerships` (an active, unrevoked row in either direction; since = the earliest acceptance among them, never
  later than now) with no row of the pair revoked since then and no share of this check to the partner revoked since
  then. `aws/tests/release-sql203-executor.test.mjs` checks the two texts are the same query.
- `provider_account_id` is `payment_provider_accounts.provider_account_id` of the row `WHERE tenant_id =
  _partner_tenant_id AND provider = 'moov' AND environment = _environment ORDER BY updated_at DESC NULLS LAST LIMIT 1`
  (the table holds one row per tenant, provider and environment); null when there is none. No name, bank, payment method,
  status or other column is returned.
- Idempotent: `CREATE OR REPLACE FUNCTION`, the REVOKE, the GRANT and the COMMENT. The tools refuse a second apply anyway
  (the function is in place: `already_applied`).

**Not changed:** no table, column, constraint, index, trigger, policy, grant on a table or row; `shared_checks`,
`tenant_partnerships` and `payment_provider_accounts` are only read. No API, Lambda or SPA change: using the function
in `moov-send.mjs` (pay the partner's saved account when the foreignID lookup finds none) is a later, separate change.

**Status:** applied in staging (wave 95, 2026-12-19, apply run 50494297771); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `751552cd-c72b-4276-902e-4a568c9c4307`, 2026-12-19) by the owner-approved pin change; applied to production (2026-12-19); the production pin is retired (`execute: false`).

**Staging read-live (2026-12-19).** Run 50485937945 (main `0d30fe23`, after executor inspect run 50482307521, which read
the live executor `o6KDub/EWrIlZDxFiicdOdPsay47H2Wka2mg7bDCu+0=` without main's package (it adds only
`sql/203_partner_payment_account.sql` and supersedes the three release-engine modules, no collisions), and executor
deploy run 50482773714, which left it at `ZboY2q/YtXMDsrpY2gbuYrWYaanI5a/QJX3AxMDydjk=`, under the owner's "Yes" to
starting the SQL 203 steps and "Yes" to the executor deploy): `already_applied` false, `precondition_failures` `[]`. Live
`ba4e559195883592a54acc21354fc1c36bc94a8d1fc38d752b5f96ebc25a093b`, equal to the derived absent pre-state (below); intended
`19edc1ddfad4ae4157e06c0f797387bd025933b6dc7bc02059e817843d089d10`. Two earlier read-live runs refused before reading:
50481871039 (`STALE_PACKAGE`, the executor not yet deployed) and 50483129447 (the staging database instance was stopped
by its daily schedule, 06:05 to 12:00 UTC; the executor could not connect). Run 50485880134 refused at the workflow's
first check because main had moved (#2608, a landing page file only). Recorded in the staging pin
(`expected_live_definition_sha256`, `execute: true`, wave 95) on the owner's approval of this pin PR ("Yes";
recorded with wave 95 in `aws/tests/helpers/staging-sql-wave1.mjs`). The staging apply is a separate run after this pin
is merged and the executor is redeployed carrying it. The production pin stays pending; production has not been read for
SQL 203.

**Staging apply (2026-12-19).** After the staging pin change (#2611, merged to main as `fea98e57b`), deploy run
50493965730 (main `10ea376c`) redeployed the executor carrying it (CodeSha256 `ZboY2q/YtXMDsrpY2gbuYrWYaanI5a/QJX3AxMDydjk=`
before, `Z0kdFlzpeabPnTXI7ZJ7pwv5U32a+fGYPg8TS4fyTqM=` after). Apply run 50494297771 applied SQL 203 in staging (wave 95,
pin commit `6af4848c`, expected `ba4e5591…`): result `applied`, `ok` true, before `ba4e5591…`, after `19edc1dd…` (the
pin's intended; the function's ACL `checksops` EXECUTE and the owner's). Read-live run 50494781744 then read the intended
`19edc1dd…` (`already_applied` true, `precondition_failures` `[]`). This is the production pin's staging acceptance;
production's pre-state is read by the production inspect.

**Production inspect (2026-12-19).** Read-only `--inspect`
(`node scripts/deployment-guard/sql203-partner-payment-account-production-apply.mjs --inspect`) through SSM
`751552cd-c72b-4276-902e-4a568c9c4307` (AWS-RunShellScript, 13:55:47Z-13:55:52Z, Success) on `i-0c35557c4e5385406`
(under the owner's "Yes" to "Start the production steps for SQL 203 and the auto pull change?"; the runner was started
from stopped for it, SSM Online by 13:55:32Z, and read as stopped again at 13:56:24Z), main `10ea376c` (tarball sha256
`6baa8d56d265cc739c09137fb0b8c7ce7639a1a57047af41a77c43de118eac8f`, checked by `sha256sum -c` on the runner,
`SOURCE_COMMIT` matched, staged by transfer run 50495474435): exit 0, `ok` true, `read_only` true, `source_ok` true,
`pin_execute` false, connected as `checksops_admin`, `already_applied` false, `missing_dependencies` `[]`,
`prerequisites_missing` `[]`, `predecessors` `{}`, `precondition_failures` `[]`; the function absent (`acl` `[]`),
`shared_checks`, `tenant_partnerships` and `payment_provider_accounts` readable by the definer. Live
`ba4e559195883592a54acc21354fc1c36bc94a8d1fc38d752b5f96ebc25a093b`, the derived absent pre-state and staging's
pre-state. The one-shot's `--phase inspect` reads only an execute-authorized pin, so the pre-pin read is the tool's own
`--inspect` (step 2 below), as for SQL 193 to SQL 201. Recorded in the production pin (`production_inspect`,
`expected_live_definition_sha256`, `staging_acceptance`, `execute: true`) by the owner-approved pin change.

**Production apply (2026-12-19).** After the pin change (#2615, merged to main as `2f927d98`), transfer run 50498194117
(`sql53-temporary-transfer.yml`) staged main `2f927d98` (tarball sha256
`d6cd3a835311cf37ad68555b60948205e7c9881d7d5a8ad7cd583a769095fb5c`, checked by `sha256sum -c` on the runner;
`SOURCE_COMMIT` matched). The owner's words for the run: "READ_PARTNER_PAYMENT_ACCOUNT" (passed verbatim as the
approval statement, `--approval-scope sql203`, workstream `prod-sql203-partner-payment-account-20261219`). Runner
`i-0c35557c4e5385406`: stopped afterwards (read as stopped at 14:24:20Z).

One-shot `--phase inspect` (SSM `f5820fa0-463b-4b09-861d-a72859e99564`, 14:22:59Z to 14:23:11Z, read-only): its output,
sha256 `167da35543d1c970d6620ca04deee5f8f575606c47b3364a079cb6801106d98c`, was returned in the command's stdout.

One-shot `--phase apply` (SSM `fb171f9b-a259-4463-b472-64035ded2909`, 2026-12-19T14:23:37Z to 14:23:50Z, Success, EXIT=0,
run `28da1213-914e-4220-9555-81c06ede308c`, one_use_id `sql203-prod-59a62946-bf59-475c-8587-ae5e0c62a1c6`): all 11 steps ok;
its inspect step read live `ba4e5591…` (`live_matches_expected` true, `precondition_failures` `[]`); contracts
claim-ledger (4/4), tenant-isolation (6/6) and financial-write-protections (45/45) ok; receipt `ba4e5591…` →
`19edc1ddfad4ae4157e06c0f797387bd025933b6dc7bc02059e817843d089d10` (intended), result `applied`; post-apply inspect
`already_applied` true, `precondition_failures` `[]`, `aws_partner_payment_account(uuid, uuid, uuid, text)` intended
(`checksops` EXECUTE and the owner's); unrelated catalog `813714e4…`; `manifest_sha256` `2268b7bf…`, `manifest_deleted`
true.

The apply printed `sha256sum -c` OK and `EXIT=0`, then the one-shot's output gzip-compressed and base64-encoded, so the
SSM output's 24,000-character limit could not cut it. Decoded, it is 20008 bytes of JSON, sha256
`69681d01f23639ace17afae25c8cb4ebdaed9a01067e0238341a171655edd3a9` (top-level `ok` true, `errors` `[]`). The pin's
`applied` is `details.applied` unchanged (sha256 `f93afedba0af11253c6d941068fd0dbb866551b2ed1b7e4f42150638805939a7` of its
compact JSON), with `source_staged_by`, the SSM command ids (inspect `f5820fa0`, apply `fb171f9b`), `steps`,
`manifest_sha256`, `manifest_deleted`, `migration_source_sha256` and an `operator_note` added. `execute` is false again.
The apply wrote no row. Not verified: the owner had not reported a production acceptance when this was recorded. Nothing
calls the function yet: using it in `moov-send.mjs` is a later, separate change.

## Order

No predecessor in the release engine. The file reads `payment_provider_accounts`' `provider` and `updated_at` and
`tenant_partnerships`' `accepted_at`, `created_at` and `revoked_at` (the Supabase tables) and refuses with
`sql203_prerequisite_missing` without them.

## Fingerprint

Code-derived on the release engine (`scripts/deployment-guard/lib/release-sql-state.mjs`, spec `sql203` in
`release-sql-specs.mjs`). Intended `19edc1ddfad4ae4157e06c0f797387bd025933b6dc7bc02059e817843d089d10`:

```
release sql203 v1
function public.aws_partner_payment_account(uuid, uuid, uuid, text): lang=plpgsql vol=s parallel=u secdef=true result=jsonb config=row_security=off;search_path=public prosrc=a3afbb883fa9347be881b894287a8e66f96fbfdf91705f10781ab209cdc17568 acl=checksops EXECUTE;owner EXECUTE
```

**Expected pre-state (both environments).** The function absent:

```
release sql203 v1
function public.aws_partner_payment_account(uuid, uuid, uuid, text): absent
```

That is `ba4e559195883592a54acc21354fc1c36bc94a8d1fc38d752b5f96ebc25a093b` (`releaseStateHash('sql203', {})`). Each pin
records its own environment's read; neither value is written into a pin before a run reads it. A pre-state other than
this one is a stop.

## Preconditions (both environments; production adds the pinned `checksops_admin` login)

`prerequisites_present` (`tenant_users`, `shared_checks`, `tenant_partnerships`, `payment_provider_accounts`, the
columns the function reads, `auth.uid()`, `aws_user_tenant_ids()`, role `checksops`); `definer_can_write_relations` on
`shared_checks`, `tenant_partnerships` and `payment_provider_accounts` (the function reads them past row security);
`functions_owned_by_login`, `function_results_match` and `function_acl_replaceable` (the function absent, or owned by
the login with the same result type and only the ACL entries the file sets).

Post-conditions: the intended fingerprint; the function owned by the login; everything else in schema `public`
unchanged. The tools roll back otherwise.

## Steps

Each step is its own reviewed PR or run and waits for the owner's words for that step.

1. Staging: the staging executor must carry SQL 203 first (executor package refresh through the guarded staging executor
   `deploy` mode, its own reviewed run; the package carries the file and the spec). Then `read-live` for
   `sql203-partner-payment-account`. Expected `already_applied` false, `precondition_failures` `[]`,
   `prerequisites_missing` `[]`, `predecessors` `{}`, live `ba4e5591…`. Otherwise stop. Record `LIVE_DEFINITION_SHA256`
   in the staging pin (`expected_live_definition_sha256`, owner-approved `authorization`, `execute: true`) in a reviewed
   change, `apply`, then `read-live` again.
2. Production: with the owner's OK for that read, the tool's own read-only inspect on the runner
   (`node scripts/deployment-guard/sql203-partner-payment-account-production-apply.mjs --inspect`; the one-shot's
   `--phase inspect` refuses at its pin step while the pin is `execute: false`). Expected `precondition_failures` `[]`,
   live `ba4e5591…`; otherwise stop. Record `production_inspect`, copy `live_definition_sha256` into
   `expected_live_definition_sha256`, record the staging runs in `staging_acceptance`, set an owner-approved
   `authorization` and `execute: true`, in one reviewed change.
3. Apply with the one-shot (`ops/production-sql-one-shot.md`): `production-sql-one-shot.mjs --migration sql203
   --approval-scope sql203 … --phase apply` with the owner's words (authorization phrase
   `READ_PARTNER_PAYMENT_ACCOUNT`).
4. Record the apply and retire the pin (`execute: false`).
5. The API change that calls the function from `moov-send.mjs` is its own reviewed PR and guarded Lambda overlay.

Rollback (not part of this pin; a reviewed step of its own if ever needed): drop the function. Nothing else to undo.
