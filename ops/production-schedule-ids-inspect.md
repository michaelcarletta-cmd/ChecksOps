# Production schedule ids inspect (read-only)

`scripts/deployment-guard/schedule-ids-production-inspect.mjs --inspect` reads, without changing
anything, the two inputs every production automation schedule is created with:

- `tenant_ids`: the production companies the owner named for the automation, Freedom Adjustment
  and Property Pros Consulting;
- `actor_application_user_id`: the platform owner's `application_user_id`, the one
  `public.is_platform_owner()` is true for.

Owner 2026-12-16: "Then start turning on the robot in production", then "Yes" to looking up the
production company ids. The schedule runbooks (`ops/auto-deposit-dry-run-schedule.md`,
`ops/auto-payout-dry-run-schedule.md`, `ops/auto-deposit-schedule.md`, `ops/auto-payout-schedule.md`,
each `## Production`) say both are "read from production: they are given for the run and committed
nowhere". The live production website has no company id field yet, and no other inspect prints an
id, so this tool is the read.

It is inspect-only. It has no pin, no `execute`, no apply, no `--input`, no receipt and no
one-shot entry. The configuration in `ops/deployment-guard/schedule-ids-production-inspect.json`
names the same production RDS and `checksops_admin` secret as the Mortgage Desk access inspect.

## What it reads

One `BEGIN READ ONLY … ROLLBACK`, with `search_path` `pg_catalog`, a 20 s statement timeout, a 2 s
lock timeout and `TimeZone` UTC. Inside it, only the fixed statements in `Q` run:

- **`tenants`**, once per target, with the target's name key as its only parameter: the
  organizations whose `name` or `legal_business_name`, lower-cased with everything but a-z and
  0-9 removed, starts with `freedomadjustment` or `propertyprosconsulting` (the key the settlement
  bank inspect matched Property Pros with on 2026-12-14). At most 5 are printed per target.
- **`owner`**, with SQL 137's platform-owner mailbox as its only parameter: the
  `identity_accounts` rows in status `active` or `isolated_test` whose lower-cased email is that
  mailbox, the same rule as `public.is_platform_owner()`
  (`aws/workflows/sql/137_platform_owner_identity.sql`).

Unlike the other inspects, this one prints ids, because they are the answer:

| section | content |
|---|---|
| `targets.<key>` | `matches`, `single_match`, and per match: `tenant_id`, whether `name` or `legal_business_name` matched, `is_test_account`, the count of `tenant_users` members, the created minute |
| `platform_owner` | `identities_matched`, `single_match`, and, only when exactly one matches, its `application_user_id` and identity status |

Never printed: an email, a company or person name, an amount, a bank detail or error text. A value
that is not uuid-shaped is printed as `null`. A statement whose columns are missing is reported as
`{ "read": false, "reason": "columns_missing:…" }`. Errors, a failed connection included, report
only the stage and the error's code.

## Run (SSM runner `i-0c35557c4e5385406`, stopped between runs)

This runs only after the change is merged to main.

1. **Stage main.** Dispatch `.github/workflows/sql53-temporary-transfer.yml` on `main`. When its
   `upload` job has finished, copy `SOURCE_COMMIT` and `TARBALL_SHA256` from the `package` job
   log.
2. **Start the runner.** Check that `i-0c35557c4e5385406` is `stopped` with no SSM command in
   progress, start it, and wait for `running` and SSM `PingStatus` `Online`.
3. **Run the inspect.** One SSM `AWS-RunShellScript` command:

   ```bash
   set -euo pipefail
   SHA=<full main sha>
   TARBALL_SHA256=<TARBALL_SHA256 from the transfer run log>
   WORK=$(mktemp -d /var/tmp/schedule-ids-inspect-XXXXXX)
   cd "$WORK"
   aws s3 cp "s3://checksops-sql53-transfer-806168576068/sql53/source-${SHA}.tar.gz" . --no-progress
   aws s3 cp "s3://checksops-sql53-transfer-806168576068/sql53/source-${SHA}.tar.gz.sha256" . --no-progress
   echo "${TARBALL_SHA256}  source-${SHA}.tar.gz" | sha256sum -c -
   mkdir src
   tar -xzf "source-${SHA}.tar.gz" -C src
   cd src
   test "$(cat SOURCE_COMMIT)" = "$SHA"
   AWS_ENDPOINT_URL_SECRETS_MANAGER=https://vpce-01649ea2cdb21a689-tp7fo1qj.secretsmanager.us-east-1.vpce.amazonaws.com \
     node scripts/deployment-guard/schedule-ids-production-inspect.mjs --inspect
   cd / && rm -rf "$WORK"
   ```

4. **Stop the runner** and wait for `stopped`, whatever the result.
5. **Record the run** in `production_inspect` of the configuration, in a reviewed change: the
   date, SSM command id, source commit, transfer run, the output's sha256 and the match counts.
   The ids themselves are not committed: they are passed to the schedule runs by the owner.

## Reading the answer

- **Each target has `single_match` true and `is_test_account` false, and `platform_owner` has
  `single_match` true:** these are the `tenant_ids` (both companies, comma-separated) and the
  `actor_application_user_id` of the production schedule runs. The owner confirms them before the
  first create run.
- **A target with 0 matches:** the company's name in production differs from the key. Stop and ask
  the owner for the exact name; a new key is a reviewed change to this tool.
- **A target with more than one match, or a test account:** stop and ask the owner which one.
- **`platform_owner.identities_matched` other than 1:** `public.is_platform_owner()` would refuse
  every actor, and the jobs would read nothing. Stop and report it.
