# Production homeowner upload OTP inspect (read-only)

`scripts/deployment-guard/homeowner-upload-otp-inspect.mjs --inspect --from <instant> --to <instant>`
answers one question about one time window in production, without changing anything:

> In this window, which emails were sent a homeowner upload code, were any of them tied to a lead
> or a contractor, did any belong to someone who existed before the window, and what did the
> visitor create or get shown?

Incident: the production API Gateway access log for 2026-12-07 07:27–08:28 UTC shows one outside
address scanning every API route and then, on the public homeowner check-upload flow, calling
`homeowner-upload-otp-start` 18 times (200), `public-contractor-directory` 21 times (200), sending
599 wrong `homeowner-upload-otp-verify` guesses (401) between 08:12:44 and 08:18:50, getting 6
verify 200s (08:01:44, 08:13:36, 08:18:18, 08:18:52, 08:19:34, 08:19:36), 4
`homeowner-upload-session` 200s and one `homeowner-upload-check` 200 at 08:18:19. The owner has
never sent a homeowner to that flow, and approved building this read-only look-up.

It is inspect-only. It has no pin, no `execute`, no apply, no `--input`, no receipt and no
one-shot entry. The configuration in `ops/deployment-guard/homeowner-upload-otp-inspect.json`
names the same production RDS and `checksops_admin` secret as the Mortgage Desk access inspect.
This change runs nothing: running the tool against production is a later step that needs the
owner's approval for that run.

## Why these reads

What the flow writes and returns (`aws/functions/api/homeowner-otp.mjs`, `homeowner.mjs`,
`aws/workflows/sql/68_staging_class_a_grants.sql`, `69_staging_class_a_final_grants.sql`):

| call | what it does |
|---|---|
| `homeowner-upload-otp-start` | inserts a `homeowner_upload_otp_challenges` row (email lower-cased and trimmed, optional `lead_id` / `contractor_profile_id`; a `lead_id` is accepted only when the lead's email is the same) and mails the six-digit code **to that email** |
| `homeowner-upload-otp-verify` | `aws_public_homeowner_upload_otp_verify`: a wrong code returns `invalid_code` and writes nothing; a right one sets the challenge's `used_at`, inserts a `homeowner_upload_sessions` row and **returns** the lead (id, name, email, zip, loss type, contractor), the contractor profile (id, display name, bio, tier) and the 20 newest `homeowner_check_uploads` rows whose `lower(homeowner_email)` is that email (id, file path, status, note) |
| `homeowner-upload-session` | returns the same lead, contractor and uploads again for a live session; `sign_out` sets `revoked_at` |
| `homeowner-upload-check` | stores the file and inserts a `homeowner_check_uploads` row (`status` `uploaded`) for the session's email and the contractor profile named in the request |
| `public-contractor-directory` | reads `contractor_profiles` only; it creates no lead and writes no row |

So the rows created in the window say what happened:

- a challenge row per code sent, and its email says **who was mailed**;
- a used challenge and a session row per successful verify; when that challenge carried a lead or a
  contractor, the verify **showed** that lead or contractor;
- the uploads that already existed for that email are what the verify **showed** (at most 20);
- an email with a challenge, session, upload or intro request before the window, or with a
  `profiles` / `identity_accounts` row, belongs to **someone who existed before** the visit; an
  email with none of them was first seen in the window (for example the visitor's own mailbox);
- an upload row or an intro request in the window is something the visitor **created**.

Leads (`homeowner_intro_requests`) are created by the directory's intro-request write
(`workflow-rpc.mjs`, `write-check-workflow.mjs`), not by `public-contractor-directory`; the tool
counts the window's intro requests in case the scan reached that route too.

## What it reads

One `BEGIN READ ONLY … ROLLBACK` with `search_path` set to `pg_catalog`, a 20 s statement
timeout, a 2 s lock timeout and `TimeZone` UTC. Inside it, only the fixed statements in `Q`
(`lib/homeowner-upload-otp-inspect.mjs`). The two instants are the only inputs and are always
bound as `$1` and `$2`; a row is in the window when `created_at >= from AND created_at < to`.
A statement whose table or columns are missing is reported as
`{ "read": false, "reason": "columns_missing:…" }` and the others still run.

| statement | reads |
|---|---|
| `columns`, `rowSecurity` | which of the columns below exist, and whether row-level security filters this login on each table |
| `challenges` | `homeowner_upload_otp_challenges` in the window: total, used, unused, with a lead, with a contractor profile, distinct emails, first and last minute |
| `emails` | one row per distinct challenge email in the window (at most 50, ordered by first challenge): the masked email, challenges, used, first and last minute, any lead, any contractor profile, and the same two for the used challenges |
| `emailChallengesBefore` | per email: challenges before `from` |
| `emailSessions` | per email: `homeowner_upload_sessions` rows before `from` and in the window |
| `emailUploads` | per email: `homeowner_check_uploads` rows before `from` and in the window, with the verify function's own predicate (`lower(homeowner_email) =` the challenge email) |
| `emailIntroRequests` | per email: `homeowner_intro_requests` rows before `from` and in the window |
| `emailProfiles`, `emailIdentityAccounts` | per email: whether a `profiles` row / an `identity_accounts` row has that email |
| `sessions` | `homeowner_upload_sessions` in the window: total, revoked, distinct emails, with a lead, with a contractor profile, how many belong to an email challenged in the window, first and last minute |
| `uploads` | `homeowner_check_uploads` in the window by `status` and by whether `file_path` is non-empty (a boolean; the path is never selected) |
| `uploadLinks` | the same uploads: with a lead, with a contractor profile, distinct contractor profiles, distinct emails, how many belong to an email challenged in the window |
| `introRequests` | `homeowner_intro_requests` in the window: total, distinct emails, distinct contractor profiles (a count), how many belong to an email challenged in the window, first and last minute |

The email is masked in SQL: the first character of the local part, `***@` and the full domain
(`j***@example.com`). The full address never leaves the database. The per-email statements share
one ranking (first challenge, then address) and return its ordinal `n`; that ordinal, not the
address, is how their rows are put together. Each statement has its own snapshot, so a per-email
row is used only when its masked email equals the `emails` row's with the same `n`; otherwise the
field prints `not_matched` (possible only when the window is still being written to).

The user table: the API reads a user's email from `public.profiles` (`PROFILE_SQL` in
`identity.mjs`, `profileEmail` in `homeowner.mjs`) and, for the production Cognito mapping, from
`public.identity_accounts` (`LOOKUP_PRODUCTION_IDENTITY_SQL` in `identity-env.mjs`). Both are
checked, each by its own statement, compared as `lower(btrim(email))`.

Columns never referenced by any statement: names, phones, messages, notes, `code_hash`,
`session_hash`, `access_token`, zip, file mime. Ids (`lead_id`, `contractor_profile_id`) are used
only inside `IS NOT NULL` and `count(DISTINCT …)`.

## What it prints

Counts, booleans, code labels, minute timestamps (`YYYY-MM-DDTHH:MMZ`) and masked emails only:
never a full email, a name, a phone, an id, a token, a hash, a code, a file path or a note.

| section | content |
|---|---|
| `window` | the two instants as given |
| `row_security` | per table: `true` when row-level security filters this login's reads, which would make that table's counts partial |
| `challenges` | `challenges`, `used`, `unused`, `with_lead`, `with_contractor_profile`, `distinct_emails`, `first_created_at`, `last_created_at` |
| `emails` | `limit` (50), `listed`, `truncated`, which per-email reads ran (`history`), and `rows` |
| `emails.rows[]` | `n`, `masked_email`, `challenges`, `used`, `first_created_at`, `last_created_at`, `any_lead`, `any_contractor_profile`, `used_with_lead`, `used_with_contractor_profile`, `challenges_before`, `sessions_before`, `sessions_in_window`, `uploads_before`, `uploads_in_window`, `intro_requests_before`, `intro_requests_in_window`, `profile_exists`, `identity_account_exists`, `known_before_window_or_user`, `earlier_uploads_verify_could_show` |
| `sessions` | `sessions`, `revoked`, `distinct_emails`, `with_lead`, `with_contractor_profile`, `from_challenged_emails`, first and last minute |
| `uploads` | total and, per `status` and `file_path_present`, the count with first and last minute |
| `upload_links` | `uploads`, `with_lead`, `with_contractor_profile`, `contractor_profiles`, `distinct_emails`, `from_challenged_emails` |
| `intro_requests` | `intro_requests`, `distinct_emails`, `contractor_profiles`, `from_challenged_emails`, first and last minute |
| `not_inspected` | what this tool does not read (below) |

`known_before_window_or_user` is `true` as soon as one read shows the email before the window or
as a user, `false` only when every per-email read ran and none does, and `null` otherwise.
`earlier_uploads_verify_could_show` is `uploads_before` capped at the verify function's 20.
A per-email field is `not_read` when its statement was skipped. A `status` that is not a code
label prints as `other`; a masked email that is not of the masked form prints as `(unprintable)`.

## Run (SSM runner `i-0c35557c4e5385406`, stopped between runs)

This runs only after the change is merged to main, and only with the owner's go for this run.
The window is the only input. For the incident the owner would use first:

```
--from 2026-12-07T07:00:00Z --to 2026-12-07T09:00:00Z
```

Instants are UTC, written exactly `YYYY-MM-DDTHH:MM:SSZ`; `--to` must be after `--from` and at
most 48 hours later. Anything else is refused before a secret is read.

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
   FROM=2026-12-07T07:00:00Z
   TO=2026-12-07T09:00:00Z
   WORK=$(mktemp -d /var/tmp/homeowner-upload-otp-inspect-XXXXXX)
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
     node scripts/deployment-guard/homeowner-upload-otp-inspect.mjs --inspect --from "${FROM}" --to "${TO}"
   ```

4. Stop the runner and wait for `stopped`, whatever the result.
5. Record the date, SSM command id, source commit, the window and the answer in
   `production_inspect` of the configuration file, in a reviewed change. The masked emails are
   part of the answer; record them only as far as the owner asks for.

## Reading the answer

- `row_security`: if any of the four homeowner tables is `true`, that table's counts are what
  this login may see, not everything. Say so with the answer.
- `challenges.challenges` against the log's 18 `otp-start` 200s, `sessions.sessions` and
  `challenges.used` against the 6 verify 200s, `uploads.uploads` against the one
  `homeowner-upload-check` 200: a difference is a finding to report, not to explain away.
- An `emails.rows[]` entry with `known_before_window_or_user: true` is an address that existed
  before the visit: that person was mailed a code they did not ask for. With `used` above 0 the
  code for that address was entered correctly, and `used_with_lead`,
  `used_with_contractor_profile` and `earlier_uploads_verify_could_show` say what the verify
  response carried.
- An entry with `known_before_window_or_user: false` and `used` above 0 is consistent with the
  visitor verifying a mailbox of their own; the verify response then carried no lead and no
  earlier upload (`uploads_before` 0), and a contractor only when `used_with_contractor_profile`.
- `uploads` and `upload_links`: what was created through `homeowner-upload-check`;
  `file_path_present: true` means a file was stored for it. `from_challenged_emails` says whether
  it belongs to one of the listed emails.
- `intro_requests`: leads created in the window, if any.

What to do about any of this (removing a row or a stored file, telling a contractor or a person,
closing or rate-limiting the flow) is the owner's decision and a separate reviewed step; this tool
changes nothing.

## What it does not do

- It does not read the API Gateway access log: source addresses, request times and status codes
  are not in the database and are not read by this tool.
- It does not see the 599 wrong verify guesses: a wrong code writes no row.
- It does not check whether each code email was delivered (SES), and it does not read any stored
  file (S3); it makes no call other than the Secrets Manager read and the database connection.
- It does not print or record a full email, and it cannot be asked for one: there is no email,
  id or SQL argument.
- It does not write, revoke a session, delete an upload or change a grant. There is no apply.
- It lists at most 50 emails; `emails.truncated` says when the window holds more (the totals
  still count all of them). Narrow the window to list the rest.

## Staging

This change adds no staging tool. The tests run the same statements on PostgreSQL 16
(`aws/tests/homeowner-upload-otp-inspect.test.mjs`).
