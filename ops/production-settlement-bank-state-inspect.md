# Production settlement bank state inspect (read-only)

`scripts/deployment-guard/settlement-bank-state-inspect.mjs --inspect` answers one question about
production, for one organization (Condition One, fixed in
`lib/settlement-bank-state-inspect.mjs` as a bind parameter, never printed), without changing
anything:

> Does ChecksOps hold a `public.payment_provider_methods` row for the organization's own Moov bank
> in production, and did a micro-deposit verification ever open for it?

Owner report 2026-11-25 (Condition One):

- Transfer to bank says "No settlement bank", while the Wallet & Treasury Settlement bank tile
  shows a bank (grayed out).
- "Start verification" in ChecksOps did not send the Moov micro-deposit. Sending it from Moov
  directly arrived at once.
- Entering that code in ChecksOps answered "This verification can no longer accept codes".

It is inspect-only. It has no pin, no `execute`, no apply, no `--input`, no receipt and no
one-shot entry. The configuration in `ops/deployment-guard/settlement-bank-state-inspect.json`
names the same production RDS and `checksops_admin` secret as the Mortgage Desk access inspect.

## Property Pros (`--target property-pros`)

Owner 2026-12-07: "Property pros still saying they didn't receive micro deposit. Can you confirm
they clocked the resend", then "Yes" to building this read.

- The API writes no log line when `moov-micro-deposit-initiate` succeeds, and a 5-day search of
  the production API log group found no micro-deposit line. A resend leaves its record only in
  the database:
  - a `payment_method_verifications` row (`method` `micro_deposit`, `status` `pending`);
  - the bank row's `verification_status` `pending_micro_deposit`;
  - a `payment_event_log` row `bank_account.micro_deposit.initiated`.
- The repository holds no tenant id for Property Pros. With `--target property-pros` the run
  matches `public.tenants` on `name` or `legal_business_name`, lower-cased with everything but
  a-z and 0-9 removed, against `propertyprosconsulting` (a bind parameter).
  - The first key, `propertypros`, matched no organization and no payee in production (SSM
    `94c4b12c-3d61-47d4-b87c-f8133a194761`, main `a0ce6be5`, 2026-12-07: `tenants_matched` 0,
    `payees` `[]`): the match is on the whole name. The owner then gave the name "Property Pros
    Consulting" (2026-12-07), and the key is that name's.
  - The id stays inside the run, as the bind parameter of the tenant sections. The report gives
    only `name_match.tenants_matched`.
  - The tenant sections run only when exactly one organization matches; otherwise each says
    `name_matches_<n>`.
- If Property Pros is a payee of another organization instead, `name_match.payees` lists the
  payee rows of that name: environment, type, onboarding status, presence booleans, the bank
  row's verification status and minute timestamps. A payee's micro-deposit
  (`moov-recipient-bank-verify`) leaves no initiate row in the database, so this section shows
  the payee's state, not the click.
- Without `--target`, the run is the Condition One read, unchanged.

**Payee setup links (added 2026-12-14).** Owner 2026-12-14: "Check property pros consulting and make
sure that they can add stakeholders and send links to homeowners to pay their homeowners directly
from a claim check". The "Bank link", "Send Homeowner Payment Link" and "Add & email link" buttons
call `homeowner-bank-link-send` or `moov-recipient-create`; "Resend link" calls
`moov-recipient-link-resend`. All three pass `resolveOnboardingEnvironment`
(`aws/functions/api/providers/onboarding/context.mjs`) before Moov is called:

- `tenants.moov_allowlisted` `false` → 403 `provider_not_allowlisted` ("This organization is not
  enabled for this payment provider."). The column was added `DEFAULT false` (supabase migration
  `20260727224957`); only `freedom` was set true, and `20260828210607` changed only the default.
- In a production deployment, `tenants.moov_environment` other than `production` → 503
  `production_provider_context_unresolved`.

The `payee_link_gates` and `tenant_payees` sections (both runs; for Property Pros only when one
organization matches) read those two columns, `is_test_account`, the number of `tenant_users`
members, and this organization's `external_payment_recipients` grouped by environment, relationship
and onboarding status (counts and the last created minute, no names or emails).
`payee_link_gates.production_tenant_gate` applies the rule above: `provider_not_allowlisted`,
`production_provider_context_unresolved` or `passes_tenant_gate`. The deployment-wide flags
(`AWS_MOOV_ENABLED`, `AWS_MOOV_PAYEES_PRODUCTION_ENABLED`) and the Moov credentials are not read
here.

**Result (2026-12-14, SSM `4b3e76dc-f73b-43e1-a705-9b8f9293c370`, main `f918d730d`, transfer run
49326138713):** one organization matched. `payee_link_gates`: `moov_allowlisted` true,
`moov_environment` production, not a test account, 2 members, `production_tenant_gate`
`passes_tenant_gate`. Its production Moov account is active and verified. `tenant_payees` is empty
(no setup link sent yet). Property Pros can add stakeholders and send payee setup links. Recorded in
`production_inspect` of the configuration.

## Why these rows

How the website and the API read the bank (main at the time of this change):

- **Transfer to bank:** `src/hooks/useWalletWithdraw.ts` lists the tenant's `provider = 'moov'`
  rows of the wallet environment with `external_recipient_id` NULL.
  - `transferBankOptions` (`src/lib/payments/walletWithdraw.ts`) keeps every such row and
    disables the ones not linked or not verified.
  - So "No settlement bank" means the list is empty: no row at all.
- **The tile:** `aws/functions/api/providers/parity/sweep-read.mjs` can show a bank from Moov's
  sweep configuration even when no row exists.
- **`moov-micro-deposit-initiate`** (`aws/functions/api/providers/onboarding/handlers.mjs`):
  - It needs such a row, not `disconnected`, with both provider ids.
  - Otherwise it answers `Bank account not found.` (404) or `not ready` (409) before calling
    Moov, and inserts no `payment_method_verifications` row.
- **The code entry:** `moov-micro-deposit-confirm`, and the browser's `getVerificationId`, need a
  `pending` verification row. Without one the screen shows "This verification can no longer
  accept codes".
- **`pullMoovStatus`** (`moov-sync`) only updates existing rows by `provider_bank_account_id`.
  It never inserts a bank that exists at Moov without a row.

## What it reads

One `BEGIN READ ONLY … ROLLBACK`, with these settings:

- `search_path` set to `pg_catalog`;
- a 20 s statement timeout and a 2 s lock timeout;
- `TimeZone` UTC.

Inside it, only the fixed statements in `Q` run, each with the tenant id as its only parameter.

Statements return only counts, booleans, code labels, small integers, per-section sequence
numbers and timestamps truncated to the minute (UTC). Provider ids (Moov account and bank) appear
only inside predicates, as the `has_*` and `*_matches` booleans. These values are never returned:

- ids;
- names, holder names and bank names;
- last four and routing digits;
- amounts, error text and payload values.

| section | content |
|---|---|
| `tenant_found` | whether the tenant row exists |
| `row_security` | per table, whether row-level security filters what `checksops_admin` reads (expected all `false`) |
| `derived` | `transfer_to_bank_rows_production` / `_sandbox`: the rows the Transfer to bank list would show; `micro_deposit_initiate_production`: `bank_account_not_found`, `not_ready_for_verification` or `would_call_moov`, by the initiate handler's rule |
| `accounts` | each `payment_provider_accounts` row: provider, environment, onboarding and verification status, whether a provider account id is set, disabled, restricted, last webhook event type, created and synced minute |
| `methods` | each `payment_provider_methods` row (all providers), with `seq` 1, 2, … by creation. Fields: provider; environment; `is_recipient_bank`; whether the provider account and bank ids are set; `account_matches` (its Moov account is the tenant's account row of the same environment); connection and verification status; default / send / receive flags; `provider_metadata` `source` and `status` labels; created, connected and disconnected minute |
| `verifications` | each `payment_method_verifications` row. Fields: provider; environment; method; status; attempts and max attempts; `failure_reason` label; whether it names a method and that method exists (`method_seq`); `bank_matches` (same Moov bank as that method); created, initiated, verified and updated minute |
| `events` | `payment_event_log` rows of the last 30 days: event type, environment, previous and new status, minute |
| `step_ups` | `financial_stepup_log` rows of the last 14 days: action key, factor type, succeeded, minute |
| `stakeholder_accounts` | the legacy card's rows by account type, active, primary and verification status, with counts |
| `payee_link_gates` | the tenant's `moov_allowlisted`, `moov_environment`, `is_test_account`, the count of `tenant_users` members, and `production_tenant_gate` (the payee setup link's tenant gate in production) |
| `tenant_payees` | the tenant's `external_payment_recipients` by environment, relationship and onboarding status: count and last created minute |

A statement whose columns are missing is reported as
`{ "read": false, "reason": "columns_missing:…" }`; the others still run.

Labels must look like a code label (`^[a-z][a-z0-9_.-]{0,60}$`) to be printed:

- any other label is printed as `other`;
- an empty or NULL label is printed as `(none)`.

Errors, a failed connection included, report only the stage and the error's code (SQLSTATE or a
Node `E*` code).

## Run (SSM runner `i-0c35557c4e5385406`, stopped between runs)

This runs only after the change is merged to main and the owner approves the run.

1. **Stage main.** Dispatch `.github/workflows/sql53-temporary-transfer.yml` on `main`. When its
   `upload` job has finished, copy `SOURCE_COMMIT` and `TARBALL_SHA256` from the `package` job
   log.
2. **Start the runner.**
   - Check that `i-0c35557c4e5385406` (`checksops-sql53-temporary-runner`, profile
     `ChecksOpsSql53TemporaryRunner`) is `stopped` and has no SSM command in progress.
   - Start it, wait for `running`, then for SSM `PingStatus` `Online`.
3. **Run the inspect.** Send one SSM `AWS-RunShellScript` command:

   ```bash
   set -euo pipefail
   SHA=<full main sha>
   TARBALL_SHA256=<TARBALL_SHA256 from the transfer run log>
   WORK=$(mktemp -d /var/tmp/settlement-bank-state-inspect-XXXXXX)
   cd "$WORK"
   aws s3 cp "s3://checksops-sql53-transfer-806168576068/sql53/source-${SHA}.tar.gz" . --no-progress
   aws s3 cp "s3://checksops-sql53-transfer-806168576068/sql53/source-${SHA}.tar.gz.sha256" . --no-progress
   echo "${TARBALL_SHA256}  source-${SHA}.tar.gz" | sha256sum -c -
   mkdir src
   tar -xzf "source-${SHA}.tar.gz" -C src
   cd src
   test "$(cat SOURCE_COMMIT)" = "$SHA"
   AWS_ENDPOINT_URL_SECRETS_MANAGER=https://vpce-01649ea2cdb21a689-tp7fo1qj.secretsmanager.us-east-1.vpce.amazonaws.com \
     node scripts/deployment-guard/settlement-bank-state-inspect.mjs --inspect   # Property Pros: --inspect --target property-pros
   cd / && rm -rf "$WORK"
   ```

4. **Stop the runner** and wait for `stopped`, whatever the result.
5. **Record the run.** Put the date, SSM command id, source commit and answer in
   `production_inspect` of the configuration file, in a reviewed change.

## Reading the answer

- **`row_security` has a `true`:** the rows are only what `checksops_admin` can see, not every
  row. Stop and report it.
- **`derived.transfer_to_bank_rows_production` is 0 and `micro_deposit_initiate_production` is
  `bank_account_not_found`:** this confirms the suspected cause. ChecksOps has no row for the
  bank, so initiate never called Moov.
  - The fix is a reviewed code change through the guarded staging and production path, for
    example `moov-sync` recording a Moov bank that has no row.
  - It is never a hand insert.
- **A production row with `connection_status` `disconnected`:** the initiate handler skips it,
  but Transfer to bank lists it disabled, which would contradict the report. Stop and report it.
- **`not_ready_for_verification`:** a row exists without its Moov ids.
- **`account_matches` `false`:** the row names a different Moov account than the tenant's
  account row.
- **`verifications`:** shows whether any verification ever opened and how many attempts it used.
- **`events` and `step_ups`:** show when bank actions and step-ups happened, by minute.

**Property Pros:**

- **`name_match.tenants_matched` 0:** no organization of that name; read `name_match.payees`.
  Several: stop and report; the name key needs narrowing in a reviewed change.
- **A `verifications` row `pending` with a recent `created_minute`, and an `events` row
  `bank_account.micro_deposit.initiated` at the same minute:** the resend reached Moov at that
  time. Several such rows are several clicks.
- **No new row in the window:** the resend never reached Moov. `derived` and `methods` show
  whether the handler stopped before it (`bank_account_not_found`, `not_ready_for_verification`),
  and `step_ups` whether the bank step-up was passed.

## Staging

This change adds no staging tool. The tests run the same statements on PostgreSQL 16
(`aws/tests/settlement-bank-state-inspect.test.mjs`).
