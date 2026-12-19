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

**Status:** tooling built; staging and production pins pending (`execute: false`). Nothing applied or read.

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
