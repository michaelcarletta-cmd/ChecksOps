# Staging CheckAlt deposit report inspect (read-only)

Workflow: `.github/workflows/inspect-staging-checkalt-deposit-report.yml`
Script: `scripts/checkalt-uat-deposit-report-inspect.mjs` (tests: `aws/tests/checkalt-uat-deposit-report-inspect.test.mjs`)

## Why

CheckAlt told us to track deposits with their saved Clearingworks query `FreedomAdj_Deposits`
(`POST /query/runQuery/FreedomAdj_Deposits`, header `merchant`, body `busUnitId` 207841 and a
`transactionCommitDate` range), and to "make sure you are passing the correct Transaction Commit
Date". The API sheet does not show the query's columns, and does not show whether a row carries
our FinCapture `referenceNumber`. This inspect answers both on the CheckAlt **test** system before
any app code depends on the report.

## What it does

One run, one New York calendar day (`commit_date`, midnight to midnight America/New_York, daylight
saving handled), on `https://uatapi.checkalt.com` with merchant `lockbox5` only:

1. Sign-in, one door per run, no fallback (`sign_in`):
   - `jwtauth` (default): `POST /public/jwtauth/authenticate`, form fields `userId` and `password`.
     This is the sign-in CheckAlt documents for the API user.
   - `fincapture`: `POST /public/fincapture/authenticate`, JSON `userName` and `password`.
2. `GET /query/getQueryMetadata/FreedomAdj_Deposits`: the report's columns and filters
3. `POST /query/runQuery/FreedomAdj_Deposits`: that day's rows (a search)

Any other method or path is refused in code. Nothing is created, approved or changed at CheckAlt or
in AWS. The login is the app's own staging CheckAlt test login (`CHECKALT_UAT_*` in
`checksops/staging/providers`), piped from the secret into the script on stdin; the script keeps
only the three `CHECKALT_UAT_*` fields and prints none of them. The job summary shows the columns,
the row count, the row field names and up to 3 sample rows, with tokens removed and every run of 6+
digits cut to its last 4.

It does not touch production, the database, the Lambda functions or any schedule.

## One-time setup (owner, in AWS and GitHub)

1. IAM role `ChecksOpsGitHubStagingCheckAltReportInspect`:
   - trust policy: `policies/trust-policy.json` (this repository's `staging` environment only)
   - permissions: `policies/permissions-policy.json` (read the one staging provider secret only)
2. GitHub, environment `staging`, variable `CHECKSOPS_STAGING_CHECKALT_REPORT_INSPECT_ROLE_ARN` =
   `arn:aws:iam::806168576068:role/ChecksOpsGitHubStagingCheckAltReportInspect`

The workflow refuses any other role ARN and checks the assumed identity before reading the secret.
The session policy narrows the role to `sts:GetCallerIdentity` and that one secret.

## Run

Actions, "Inspect staging CheckAlt deposit report (read-only)", Run workflow from `main`:

- `commit_date`: e.g. `2026-11-25` (CheckAlt's example day)
- `sign_in`: `jwtauth` (default) or `fincapture`
- `bus_unit_id`: default `207841` (CheckAlt's example)
- `authorization`: `OWNER_AUTHORIZED_STAGING_CHECKALT_REPORT_INSPECT`

The result is in the run's summary, including CheckAlt's own error `message` when a call fails.

First run (2026-12-21, sign-in through `fincapture`): sign-in 200, `getQueryMetadata` 404,
`runQuery` 500 "Couldn't find business unit for id …7841". CheckAlt then documented
`/public/jwtauth/authenticate` as the API user's sign-in, now the default.
