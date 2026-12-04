# Production push delivery inspect (read-only)

`scripts/deployment-guard/push-delivery-inspect.mjs --inspect` answers one question about phone
notifications in production, without changing anything:

> The iPhone app asked for notification permission and it was allowed. The sender schedule runs
> every minute. Why did no notification arrive?

Owner report 2026-12-04, after the sender schedule was created (run 47330022109, runbook
`ops/push-send-schedule.md`). What is known from logs: the schedule invokes the prep Lambda each
minute without error, the job reads the APNs secret, and the phone called
`push-register-device` successfully on 2026-12-03. What logs do not show: whether a notification
was queued, who its audience was, and what Apple answered. Those live only in the database.

The path a notification takes (SQL 171, SQL 176, `aws/functions/api/push-sender.mjs`):

1. The phone registers its token (`device_push_tokens`, one row per phone).
2. A signature, payment, wallet or message change fires an `aws_push_*` trigger, which queues one
   `push_outbox` row per audience: the company (`tenant_id`) and/or one user, leaving out the
   person who made the change (`exclude_user_id`).
3. Each minute the sender claims due rows (`aws_push_outbox_claim`), resolving the audience's
   phones. A row whose audience has no phone other than the actor's ends `no_devices`.
4. It sends one APNs request per phone and records the outcome (`aws_push_outbox_finish`): `sent`,
   `pending` again (retry) or `failed`, with Apple's reason in `last_error`. A token Apple reports
   dead is deleted.

It is inspect-only. It has no pin, no `execute`, no apply, no `--input`, no receipt and no
one-shot entry, and it takes no argument but `--inspect`. The configuration in
`ops/deployment-guard/push-delivery-inspect.json` names the same production RDS and
`checksops_admin` secret as the Mortgage Desk access inspect.

## What it reads

One `BEGIN READ ONLY … ROLLBACK` with `search_path` set to `pg_catalog`, a 20 s statement
timeout and a 2 s lock timeout. Inside it, only the fixed statements in `Q`
(`lib/push-delivery-inspect.mjs`), with no parameter but the table list. A statement whose
columns are missing is reported as `{ "read": false, "reason": "columns_missing:…" }` and the
others still run.

| statement | reads |
|---|---|
| `triggers` | the `aws_push_*` triggers in `public`: name, table, enabled state |
| `devices` | `device_push_tokens` per platform: phones, users, registered and last seen within 1 h / 24 h / 7 d, minutes since the newest registration and sighting |
| `outboxSummary` | `push_outbox` rows created in the last 7 days by kind and status, with sent and failed totals |
| `errors` | `last_error` of those rows, reduced in SQL to `apns_<reason>`, `sender_stopped:apns_<reason>`, `not_finished` or `other`, with counts |
| `recent` | the 25 newest rows of the last 7 days: kind, status, source table and event, audience class, attempts, counts, error label, timing, and the audience `aws_push_outbox_claim` resolves for the row today |

The audience in `recent` is the claim function's own `WHERE` (SQL 176), unchanged but counted:
members of the row's company plus its user, then the phones of that audience with and without
the actor. Because tokens can be deleted or added after the claim, this is the audience as of
the inspect, not necessarily the one the claim saw.

Tokens, titles, bodies, `data`, `audience`, `source_id`, user ids and tenant ids are never
selected as output.

## What it prints

Counts, labels, ages and minute-rounded times only: no id, token, name, title, body, amount or
tenant.

| section | content |
|---|---|
| `triggers` | `trigger`, `table`, `enabled` (`enabled`, `disabled`, `replica_only`, `always`) |
| `devices` | per platform: `phones`, `users`, `registered_1h/24h/7d`, `seen_1h/24h/7d`, `newest_registration_minutes`, `newest_seen_minutes` |
| `outbox_summary` | per kind and status: `rows`, `sent`, `failed` |
| `errors` | per error label: `rows` |
| `recent` | per row: `kind`, `status`, `source_table`, `source_event`, `audience` (`company`, `user`, `company_and_user`), `has_actor`, `attempts`, `sent_count`, `failed_count`, `error`, `created_minute`, `age_minutes`, `claimed_after_minutes`, `finished_after_minutes`, `audience_users`, `audience_phones`, `audience_phones_with_actor`, `actor_has_phone`, `actor_in_audience`, `only_the_actor_has_a_phone` |
| `findings` | the facts below, in the order the path meets them |

### Findings

| finding | meaning |
|---|---|
| `no_push_triggers` / `push_trigger_disabled` | nothing (or not everything) queues notifications |
| `no_ios_phone_registered` | no iPhone token is stored: registration did not reach the database or the token was deleted as dead |
| `nothing_queued_in_window` | no notification was queued in 7 days: the change made was not one of the four kinds the triggers watch |
| `rows_waiting` | a row is `pending` or `sending` (due for the next claim or a retry) |
| `only_the_actor_has_a_phone` | a row ended `no_devices` because the only phone in its audience belongs to the person who made the change; by design they are not notified |
| `audience_has_no_phone` | a row ended `no_devices` and nobody in its audience has a phone |
| `apple_refused_or_failed` | a row failed or carries an Apple reason (`errors` names it) |
| `expired_unsent` | a row was older than a day before it could be sent |
| `some_sent` | at least one row reached at least one phone (Apple accepted it) |

`not_inspected` names what no database read shows: Apple's answer for a row that was sent, the
phone's own notification settings, and tokens that were deleted.

## Run (SSM runner `i-0c35557c4e5385406`, stopped between runs)

This runs only after the change is merged to main, and only with the owner's go for this run.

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
   WORK=$(mktemp -d /var/tmp/push-delivery-inspect-XXXXXX)
   trap 'cd / && rm -rf "$WORK"' EXIT
   cd "$WORK"
   aws s3 cp "s3://checksops-sql53-transfer-806168576068/sql53/source-${SHA}.tar.gz" . --no-progress
   aws s3 cp "s3://checksops-sql53-transfer-806168576068/sql53/source-${SHA}.tar.gz.sha256" . --no-progress
   echo "${TARBALL_SHA256}  source-${SHA}.tar.gz" | sha256sum -c -
   mkdir src
   tar -xzf "source-${SHA}.tar.gz" -C src
   cd src
   test "$(cat SOURCE_COMMIT)" = "$SHA"
   AWS_ENDPOINT_URL_SECRETS_MANAGER=https://vpce-01649ea2cdb21a689-tp7fo1qj.secretsmanager.us-east-1.vpce.amazonaws.com \
     node scripts/deployment-guard/push-delivery-inspect.mjs --inspect
   ```

4. Stop the runner and wait for `stopped`, whatever the result.
5. Record the date, SSM command id, source commit and the answer in `production_inspect` of the
   configuration file, in a reviewed change.

What to do about the answer is the owner's decision; this tool changes nothing.

## Staging

This change adds no staging tool. The tests run the same statements on PostgreSQL 16
(`aws/tests/push-delivery-inspect.test.mjs`).
