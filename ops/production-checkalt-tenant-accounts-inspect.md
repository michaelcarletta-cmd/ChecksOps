# Production Check Alt tenant accounts inspect (read-only)

`scripts/deployment-guard/checkalt-tenant-accounts-inspect.mjs --inspect` answers one question about
production, without changing anything:

> What does ChecksOps hold for each tenant's Check Alt registration (user id, deposit account,
> business unit id and name) and for the platform Check Alt configuration, so it can be compared
> with what Check Alt holds?

Owner 2026-12-18: "Confirm that our FI key, business unit ID and business unit name and tenant
account information all are accurate with check alt", with Check Alt's API traffic log of two
2026-12-04 `useraccount/register` calls. Both carried the FI key the platform and Freedom Adjustment
use, user `mcarletta` and a freedomadj.com email. The owner: "that's when I accidentally entered in
the beginning and then they said we needed our own F.I. Key".

It is inspect-only. It has no pin, no `execute`, no apply, no `--input`, no receipt and no
one-shot entry. The configuration in `ops/deployment-guard/checkalt-tenant-accounts-inspect.json`
names the same production RDS and `checksops_admin` secret as the Mortgage Desk access inspect.

## What it prints

One `BEGIN READ ONLY ... ROLLBACK` of fixed SELECTs over `public.checkalt_tenant_accounts`,
`public.tenants` and `public.checkalt_config`.

| section | one row per | fields |
|---|---|---|
| `accounts` | `checkalt_tenant_accounts` row | `tenant_ref` (first 8 hex characters of the tenant id), `tenant_is_system`, `tenant_is_property_pros` (name or legal business name, lower-cased with everything but a-z and 0-9 removed, starts with `propertyprosconsulting`, a bind parameter, as `ops/production-schedule-ids-inspect.md` matches it), `tenant_found`, `tenant_account_rows`, `sso_user_id` (the Check Alt `userId`, printed only when it is a plain user name), `account_last4`, `account_digits`, `bus_unit_id`, `bus_unit_name`, `email_domain`, `names_set`, `enabled`, `registered_minute`, `updated_minute`, `account_on_other_tenant`, `user_on_other_tenant` |
| `platform` | the `checkalt_config` singleton | `business_unit`, `merchant`, `depositor_account_last4`, `fi_key_set`, `default_enabled` |

Never printed: a whole tenant id, a person's name, a whole account number, an email address, an
FI key. A text value that does not match its fixed pattern is printed as `other`; an empty one as
`(none)`. A statement whose columns are missing is reported as
`{ "read": false, "reason": "columns_missing:…" }`; the other still runs. Errors, a failed
connection included, report only the stage and the error's code.

FI keys are not in these tables: each tenant's key is the Secrets Manager secret
`checksops/production/checkalt-tenant-fi-key/<tenant_id>` (`providers/checkalt-tenant-fi-key.mjs`),
and this inspect does not read Secrets Manager.

## Run (SSM runner `i-0c35557c4e5385406`, stopped between runs)

This runs only after the change is merged to main and the owner approves the run.

1. Stage main: dispatch `.github/workflows/sql53-temporary-transfer.yml` on `main`. When its
   `upload` job has finished, copy `SOURCE_COMMIT` and `TARBALL_SHA256` from the `package` job log.
2. Check the runner: `i-0c35557c4e5385406` (`checksops-sql53-temporary-runner`, profile
   `ChecksOpsSql53TemporaryRunner`) is `stopped` and has no SSM command in progress. Start it, wait
   for `running`, then for SSM `PingStatus` `Online`.
3. Send one SSM `AWS-RunShellScript` command:

   ```bash
   set -euo pipefail
   SHA=<full main sha>
   TARBALL_SHA256=<TARBALL_SHA256 from the transfer run log>
   WORK=$(mktemp -d /var/tmp/checkalt-tenant-accounts-inspect-XXXXXX)
   cd "$WORK"
   aws s3 cp "s3://checksops-sql53-transfer-806168576068/sql53/source-${SHA}.tar.gz" . --no-progress
   aws s3 cp "s3://checksops-sql53-transfer-806168576068/sql53/source-${SHA}.tar.gz.sha256" . --no-progress
   echo "${TARBALL_SHA256}  source-${SHA}.tar.gz" | sha256sum -c -
   mkdir src
   tar -xzf "source-${SHA}.tar.gz" -C src
   cd src
   test "$(cat SOURCE_COMMIT)" = "$SHA"
   AWS_ENDPOINT_URL_SECRETS_MANAGER=https://vpce-01649ea2cdb21a689-tp7fo1qj.secretsmanager.us-east-1.vpce.amazonaws.com \
     node scripts/deployment-guard/checkalt-tenant-accounts-inspect.mjs --inspect
   cd / && rm -rf "$WORK"
   ```

4. Stop the runner and wait for `stopped`, whatever the result.
5. Record the date, SSM command id, source commit and the answer in `production_inspect` of the
   configuration file, in a reviewed change.

**Result (2026-12-18).** Owner: "yes, run the tenant accounts check after merge". SSM
`9518950f-8f4b-4955-b411-c8c44a00029e` on main `1638d0f` (transfer run 50330884138), runner stopped
again. Three rows, all Check Alt user `mcarletta`: Property Pros (`435fecdf`, account ending 4797,
business unit 210101 "Veterans Ventures LLC") registered 2026-12-04 19:34Z and C1C (`4f172140`,
account ending 6051, business unit 207941 "Condition One Commercial") at 19:32Z, the same minutes
as the two calls in Check Alt's log under Freedom Adjustment's FI key; neither registered since.
Freedom Adjustment (`2eff5f1a`): account ending 4573 (the platform depositor account), no business
unit. The full record is `production_inspect` in the configuration file.

## Reading the answer

- `row_security` has a `true`: the rows are what `checksops_admin` can see, not every row. Stop
  and report it.
- Compare each row with Check Alt's records for that tenant's FI key: the `userId`
  (`sso_user_id`), the account (`account_last4`), `busUnitId` (`bus_unit_id`) and `busUnitName`
  (`bus_unit_name`).
- `account_on_other_tenant` or `user_on_other_tenant` `true`: the same account number or Check
  Alt user id is registered for more than one tenant here.
- `bus_unit_id` `(none)`: no business unit has been saved for the tenant (SQL 179).
- Any correction is the platform owner's action in the app (register, set business unit) or a
  separate reviewed change, never a hand edit.

## Staging

This change adds no staging tool. The tests run the same statements on PostgreSQL 16
(`aws/tests/checkalt-tenant-accounts-inspect.test.mjs`).
