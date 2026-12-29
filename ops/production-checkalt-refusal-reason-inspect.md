# Production Check Alt refusal reason inspect (read-only)

`scripts/deployment-guard/checkalt-refusal-reason-inspect.mjs --inspect` answers one question about production,
without changing anything:

> What did Check Alt say when it refused a deposit that is still blocked, whose deposit is it, and
> how did that company's other deposits go?

Owner 2026-12-29, about Condition One's refused deposit (19:53 UTC): "Why did it fail", then "yes,
build the look-only check for the bank's reason".

When Check Alt answers a deposit press not-ok, `checkalt-submit.mjs` saves Check Alt's words in
`checkalt_deposits.last_error`: `statusDescription`, else `error`, else the literal `provider_error`,
cut to 300 characters. No screen shows them and the other inspects do not print them. SQL 201's and
SQL 211's resets clear them without a copy, so **run this before such a reset is applied**.

It is inspect-only. It has no pin, no `execute`, no apply, no `--input`, no receipt and no one-shot
entry. The configuration in `ops/deployment-guard/checkalt-refusal-reason-inspect.json` names the same
production RDS and `checksops_admin` secret as the Mortgage Desk access inspect.

## What it prints

One `BEGIN READ ONLY ... ROLLBACK` of fixed SELECTs over `public.checkalt_deposits` and
`public.checkalt_tenant_accounts`.

| section | one row per | fields |
|---|---|---|
| `refused` | deposit row with status `error`, `failure_class` `provider_error`, an HTTP attempt, no reference (newest 20) | `tenant_ref` (first 8 hex characters of the tenant id), `bus_unit_name`, `registered_minute`, `registration_updated_minute`, `created_minute`, `attempted_minute`, `reason` (Check Alt's words, redacted), `reason_is_default`, `response_keys` (names of the fields Check Alt sent), `response_status` |
| `history` | every other deposit of those tenants (newest 50) | `tenant_ref`, `status`, `has_reference`, `created_minute`, `submitted_minute`, `cleared_minute` |

Never printed: a whole id, an amount, a reference, an idempotency key. In `reason`, e-mail
addresses, links, uuids, long tokens and runs of 4 or more digits are replaced by `[email]`,
`[link]`, `[id]`, `[token]` and `[number]`. **A person's name cannot be recognized by shape**, so a
name in Check Alt's words would be printed: read the output before recording it. Other text that
does not match its fixed pattern is printed as `other`; an empty one as `(none)`. A statement whose
columns are missing is reported as `{ "read": false, "reason": "columns_missing:…" }`. Errors, a
failed connection included, report only the stage and the error's code.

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
   WORK=$(mktemp -d /var/tmp/checkalt-refusal-reason-inspect-XXXXXX)
   cd "$WORK"
   aws s3 cp "s3://checksops-sql53-transfer-806168576068/sql53/source-${SHA}.tar.gz" . --no-progress
   aws s3 cp "s3://checksops-sql53-transfer-806168576068/sql53/source-${SHA}.tar.gz.sha256" . --no-progress
   echo "${TARBALL_SHA256}  source-${SHA}.tar.gz" | sha256sum -c -
   mkdir src
   tar -xzf "source-${SHA}.tar.gz" -C src
   cd src
   test "$(cat SOURCE_COMMIT)" = "$SHA"
   AWS_ENDPOINT_URL_SECRETS_MANAGER=https://vpce-01649ea2cdb21a689-tp7fo1qj.secretsmanager.us-east-1.vpce.amazonaws.com \
     node scripts/deployment-guard/checkalt-refusal-reason-inspect.mjs --inspect
   cd / && rm -rf "$WORK"
   ```

4. Stop the runner and wait for `stopped`, whatever the result.
5. Read the output. If Check Alt's words name a person, leave them out of the record.
6. Record the date, SSM command id, source commit and the answer in `production_inspect` of the
   configuration file, in a reviewed change.

**Result.** Not run yet.

## Reading the answer

- `row_security` has a `true`: the rows are what `checksops_admin` can see, not every row. Stop
  and report it.
- `reason_is_default` `true`: Check Alt sent no words we save. `response_keys` shows which fields its
  answer had; Check Alt must look the request up by its time.
- `bus_unit_name` and `tenant_ref` say whose deposit it is.
- `history` has an earlier deposit with `has_reference` `true`: Check Alt accepted one from that
  company before, so its registration worked at that time.
- `history` holds only deposits sent through ChecksOps, not ones made with a bank app or at a branch.
- Any correction is a separate step: Check Alt's, the platform owner's in the app, or a reviewed
  change. Never a hand edit.

## Staging

This change adds no staging tool. The tests run the same statements on PostgreSQL 16
(`aws/tests/checkalt-refusal-reason-inspect.test.mjs`).
