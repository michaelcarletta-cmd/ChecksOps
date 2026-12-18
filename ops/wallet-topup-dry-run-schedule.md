# Wallet top-up dry run schedule

Status, 2026-12-18: staging steps 1 to 5 are done (see **Record** at the end of the staging
section). Step 5 (acceptance) is accepted for the daily robot: the owner confirmed the amount of
its first planned pull. The pull-early robot has not been exercised. The stack and its schedule invoke the job every 30 minutes with
`AWS_WALLET_TOPUP_DRY_RUN_ENABLED` set to `true`; `AWS_WALLET_TOPUP_ENABLED` is not set. There is no production
template, workflow, writer or policy for this job; production is a later, separate change.

Every 30 minutes EventBridge Scheduler invokes the API Lambda directly with job
`wallet-topup-dry-run` (`aws/functions/api/wallet-topup.mjs`, `runWalletTopupDryRun`). This is
practice mode for the wallet top-up robots (SQL 199, `aws/workflows/sql/199_wallet_topup.sql`;
what each robot asks for: `aws/functions/api/wallet-topup-plan.mjs`): the job reports what the
"daily" and "pull early" robots of the listed companies would pull from each company's bank to
its wallet now, the cents of each pull, and why it would skip the rest (for example
`at_or_above_target`, `wallet_covers_it`, `nothing_to_pay`, or the robot's own blocker).

It is read-only, read from the code:

- `readState` reads everything inside one `asOwner(client, actorId, false, ...)` transaction:
  `BEGIN`, `SET TRANSACTION READ ONLY`, the platform-owner identity, then `ROLLBACK`, always.
- The wallet balance is the one last stored from Moov (`WALLETS_SQL` reads
  `public.payment_wallets.available_cents` for `provider = 'moov'`). The practice run makes no
  Moov call: `runWalletTopupDryRun` and `handleWalletTopupDryRunJob` pass no `fetch`, never call
  `asMember` (the live balance read and the funding), and never run SQL 199's claim
  (`public.aws_wallet_topup_claim`) or finish.
- Every answer says `dryRun` true, `liveProviderCalled` false, `transferPosted` false and
  `moneyMoved` false, and carries ids, cents and reason codes only. The scheduler discards the
  answer, so the job also writes it as one JSON line to the function's log
  (`"event":"wallet_topup_dry_run"`). It moves no money.

Definition: one IAM role that may only call `lambda:InvokeFunction` on `checksops-staging-api`,
and one `AWS::Scheduler::Schedule`:

- `ScheduleExpressionTimezone: America/New_York`, default `cron(0/30 * * * ? *)` (every 30
  minutes). The other allowed values are `cron(0 * * * ? *)` (every hour) and
  `cron(30 9 * * ? *)` (once a day at 9:30), the same choices as the auto-payout dry run.
- Run time: unlike the auto-payout dry run (which stops evaluating after 18 seconds), the
  practice run has no deadline of its own (`AUTO_TOPUP_START_CUTOFF_MS` applies only to the
  pulling job). It reads at most `AUTO_TOPUP_CANDIDATE_LIMIT` (50) early-pull candidates, with one
  SQL 196 share read per candidate that is not armed, plus a handful of reads; each query is
  bounded at 15 seconds (`queryTimeoutMillis: 15000`). A run is expected to end well inside the
  function's 29-second timeout, but this was not measured. A run that hit the timeout would be
  cut off inside its read-only transaction, which the database rolls back; nothing would move.
- No retry (`MaximumRetryAttempts: 0`), events older than 60 seconds dropped, no flexible
  window.
- Input, exactly:
  `{"checksops_scheduler":"eventbridge-scheduler","job":"wallet-topup-dry-run","rawPath":"/scheduled/wallet-topup-dry-run","requestContext":{"http":{"method":"POST"}},"actor_application_user_id":"<uuid>","tenant_ids":["<uuid>","<uuid>"]}`.
  `index.mjs` hands `/scheduled/wallet-topup-dry-run` (and `/scheduled/wallet-topup`) to
  `handleWalletTopupDryRunJob` only for the event `isWalletTopupDryRunInvocation` accepts, and to
  the pulling job only for the event `isWalletTopupInvocation` accepts. Both are
  `wallet-topup.mjs` `invocationOf(job)`, the same checks as `isAutoPayoutDryRunInvocation`:
  `checksops_scheduler` is `eventbridge-scheduler`, `job` is exactly the job, `rawPath` is
  exactly `/scheduled/<job>`, and there is no `version`, `routeKey`, `headers`, `httpMethod`,
  `body`, `isBase64Encoded`, `requestContext.apiId`, `requestId`, `domainName`, `accountId` or
  `stage`. An HTTP request cannot produce it (API Gateway builds `version`, `routeKey`, `headers`
  and `requestContext.apiId` itself), and this event (job `wallet-topup-dry-run`, `rawPath`
  `/scheduled/wallet-topup-dry-run`) cannot reach the pulling job. `requestContext.http.method`
  is not checked by the job; it is sent as the sibling schedules send it. The event carries no
  limit and no secret.
- Two stack parameters have no default and are committed nowhere in this repository; the owner
  gives them for the create run:
  - `ActorApplicationUserId`: the platform-owner `application_user_id` the job runs as under
    row security (`dryRunActorOf`, which `wallet-topup.mjs` imports from
    `auto-payout-dry-run.mjs`, reads `actor_application_user_id`). The job refuses to read
    anything unless `public.is_platform_owner()` is true for it
    (`scheduled_actor_not_platform_owner`).
  - `TenantIds`: the 1 to 25 tenants the dry run reports on, a `CommaDelimitedList` rendered
    into the `tenant_ids` array (`dryRunTenantsOf`, at most 25; anything else is
    `scheduled_tenants_required`). The workflow, the preflight and the writer each refuse,
    before any AWS call, a list that is empty (`tenant_ids_required`), longer than 25
    (`tenant_ids_too_many`), holds anything but lower-case UUIDs (`tenant_id_invalid`) or
    repeats a tenant (`tenant_ids_duplicate`); a bad actor id is `actor_invalid`. Nothing is
    trimmed, sorted or de-duplicated: the list is used as given or refused. A listed id that is
    no company is ignored by the job and counted (`unknownTenants`).
- The stack is created `ENABLED`. **The job does nothing unless
  `AWS_WALLET_TOPUP_DRY_RUN_ENABLED` is exactly `true` on the function**: otherwise each run
  answers `wallet_topup_dry_run_disabled` and opens no database connection. The pulling job's
  flag, `AWS_WALLET_TOPUP_ENABLED`, is not touched by anything in this runbook.

Each step below is its own reviewed PR or run and its own owner approval, in this order.
Approval for one step never covers the next.

## Staging

1. **Prerequisites, already done.**
   - SQL 199 applied in staging: guarded staging apply run 50149355942, read-live run
     50150158324. Without it each run answers `wallet_topup_dry_run_failed` and reads nothing.
   - The robot API live in staging: the thirty-third full-package rebuild of the staging API
     Lambda, apply run 50156700910 (recorded in #2558), carries `wallet-topup.mjs`,
     `wallet-topup-plan.mjs` and the `index.mjs` route for `/scheduled/wallet-topup-dry-run`.
     The rebuild left the configuration unchanged: neither wallet top-up flag is set. A package
     without the route would send the scheduled event to the shared-secret `/scheduled` router,
     which refuses it.
2. **One-time IAM prerequisite (owner-approved, manual).** The staging deploy role
   `ChecksOpsGitHubStagingLambdaOverlay` has no CloudFormation, IAM or Scheduler rights for this
   stack: the policies attached for the other schedules name their own stacks and do not cover
   this one. The owner attaches `ops/wallet-topup-dry-run-schedule/staging-deploy-policy.json`
   once, as its own inline policy named `WalletTopupDryRunScheduleDeploy` (the role's other
   policies do not change):

   ```bash
   aws iam put-role-policy \
     --role-name ChecksOpsGitHubStagingLambdaOverlay \
     --policy-name WalletTopupDryRunScheduleDeploy \
     --policy-document file://ops/wallet-topup-dry-run-schedule/staging-deploy-policy.json
   ```

   Rollback:

   ```bash
   aws iam delete-role-policy \
     --role-name ChecksOpsGitHubStagingLambdaOverlay \
     --policy-name WalletTopupDryRunScheduleDeploy
   ```

   **Expect this to be refused.** Since 2026-12-15 the role's inline policies are at IAM's
   10,240-character total: `put-role-policy` was refused with `LimitExceeded`, and nothing
   changed, for `AutoPayoutScheduleDeploy` (`ops/auto-payout-schedule.md`) and for the
   endorsement reminders schedule (`ops/endorsement-reminders-schedule.md`). The role's inline
   total was not read for this change. If it is refused, stop and return to the owner. Each time
   before, the owner chose ("Yes") the same document as a customer-managed policy instead; that
   is a separate owner decision, not covered by the approval of the inline command above:

   ```bash
   aws iam create-policy \
     --policy-name ChecksOpsStagingWalletTopupDryRunScheduleDeploy \
     --policy-document file://ops/wallet-topup-dry-run-schedule/staging-deploy-policy.json
   aws iam attach-role-policy \
     --role-name ChecksOpsGitHubStagingLambdaOverlay \
     --policy-arn arn:aws:iam::806168576068:policy/ChecksOpsStagingWalletTopupDryRunScheduleDeploy
   ```

   and its rollback:

   ```bash
   aws iam detach-role-policy \
     --role-name ChecksOpsGitHubStagingLambdaOverlay \
     --policy-arn arn:aws:iam::806168576068:policy/ChecksOpsStagingWalletTopupDryRunScheduleDeploy
   aws iam delete-policy \
     --policy-arn arn:aws:iam::806168576068:policy/ChecksOpsStagingWalletTopupDryRunScheduleDeploy
   ```

   Each statement is scoped to this stack
   (`stack/checksops-staging-wallet-topup-dry-run-schedule/*`), this IAM role
   (`role/checksops-staging-wallet-topup-dry-run-schedule`; PassRole only to
   `scheduler.amazonaws.com`) or this schedule
   (`schedule/default/checksops-staging-wallet-topup-dry-run`). There is no delete right.
   Until it is attached, inspect fails with `AccessDenied` and nothing changes.
3. **This stack.** Inspect through
   `.github/workflows/guarded-staging-wallet-topup-dry-run-schedule.yml` (`mode: inspect`). It
   checks the template bytes (`aws/staging/wallet-topup-dry-run-schedule.yaml`, sha256
   `eb64c49fb01c81841836fc3f24d3fd78ee611d568a0fb134cb746db1ebf3bf3d`, pinned in
   `scripts/deployment-guard/staging-wallet-topup-dry-run-schedule.mjs`) and reads the stack,
   the IAM role, the schedule and `checksops-staging-api`. `ABSENT` means create may proceed.
   Then `mode: create` with `approved_commit` = main, `expected_snapshot_sha256` from the
   inspect, `actor_application_user_id` (the platform-owner id), `tenant_ids` (1 to 25
   lower-case UUIDs, comma-separated, no spaces) and `approval_phrase` exactly the owner's
   words for this run:

   `CREATE WALLET TOPUP DRY RUN SCHEDULE IN STAGING`

   The preflight (`scripts/deployment-guard/github-staging-wallet-topup-dry-run-schedule.mjs`,
   read-only) takes the `staging-wallet-topup-dry-run-schedule` lease and issues a KMS-signed
   receipt binding the whole snapshot, the pinned template sha256, the actor id and the tenant
   ids. The writer sends one `CreateStack` with exactly the pinned bytes,
   `CAPABILITY_NAMED_IAM`, the two parameters `ActorApplicationUserId` and `TenantIds` and
   `OnFailure=DO_NOTHING`, waits for `CREATE_COMPLETE`, never retries and never deletes. The
   verify step re-reads everything: `ENABLED`, the default cron (every 30 minutes) in
   `America/New_York`, target `checksops-staging-api`, the exact input with this actor and these
   tenants in the order given, and nothing else moved. Record PR after.
4. **The flag**: `AWS_WALLET_TOPUP_DRY_RUN_ENABLED=true` on `checksops-staging-api`, through the
   guarded Lambda configuration path (`guarded-staging-lambda-config.yml`,
   `ops/deployment-guard/lambda-config-plan.json`, `APPLY API CONFIGURATION TO STAGING`), as its
   own plan PR and its own owner approval. Only this flag; `AWS_WALLET_TOPUP_ENABLED` stays unset.
   Until it is set, each run answers `wallet_topup_dry_run_disabled`. This runbook does not read
   the flag: confirm its live value before relying on a run.
5. **Acceptance.** The first run after the flag is the staging acceptance: read its log line in
   the function's log group (`"event":"wallet_topup_dry_run"`) and confirm `ok` true, `dryRun`
   true, `liveProviderCalled` false, `transferPosted` false, `moneyMoved` false, `mode`
   (`sandbox` expected in staging, where only sandbox execution is on; not read for this
   change), `tenantsListed` equal to the number of tenants given,
   `unknownTenants`, `robots`, each `pulls` entry (`tenant_id`, `kind`, `check_id`,
   `amount_cents`, `outcome` `would_pull`) and each `skipped` reason, and that every `tenant_id` in it is one of the
   tenants given. Record it in its own PR.

**Record.** Status, 2026-12-18: steps 1 to 5 are done; the pull-early robot is not yet exercised.

- **IAM (step 2), done 2026-12-18.** The inline `put-role-policy` was not tried. With the
  owner's "Yes" to the customer-managed alternative, the owner created
  `ChecksOpsStagingWalletTopupDryRunScheduleDeploy` from the committed file and attached it to
  `ChecksOpsGitHubStagingLambdaOverlay` by hand (created 01:32:06 UTC, policy version v1). Read
  back afterwards: the live document's sorted compact JSON sha256
  `024b585fcea3ed9ff165fdc751acff34011b72c1e8852e42ad9d65956615f6f4` equals the committed
  file's, and the role's attached managed policies are this one,
  `ChecksOpsStagingEndorsementRemindersScheduleDeploy` and `ChecksOpsStagingAutoPayoutScheduleDeploy`.
  The `WalletTopupDryRunScheduleDeploy` inline policy does not exist.
- **The run inputs.** The actor and the one tenant are the ones the staging auto-payout dry
  run schedule already uses, read from that live stack's parameters
  (`DescribeStacks` on `checksops-staging-auto-payout-dry-run-schedule`, read-only). They were
  given for the run and are committed nowhere. That the actor is still a platform owner under
  `public.is_platform_owner()` was not re-read for this run.
- **This stack (step 3), done 2026-12-18.** Inspect run 50201960608 (main 0923fc2b4, read-only:
  stack, role and schedule absent, template sha256 `eb64c49f…`, API Lambda RevisionId
  bbe4daed, snapshot
  `30cc22dec4e909bbdaa4e616627b50d1a681131bcab97502a135604a2cb22ee8`), then create run
  50203964846 (same main, same snapshot) with the owner's words
  `CREATE WALLET TOPUP DRY RUN SCHEDULE IN STAGING`: `CREATE_COMPLETE`, verify `VERIFIED`,
  schedule `ENABLED`, `cron(0/30 * * * ? *)`, 1 tenant, API Lambda RevisionId unchanged,
  after-snapshot `0257aa14621f5eaeb7bee3d61f50c5039baf87f7c1d3ff6146819010a5327c27`.
- **The flag (step 4), done 2026-12-18.** Plan #2563 (read-only inspect 50206370755, merged as
  cec89d4), fresh inspect 50208189821 (`READY`), apply run 50208335072 with the owner's words
  `APPLY API CONFIGURATION TO STAGING`: `VERIFIED`, 55 variables, code unchanged, health checks
  200, RevisionId 6c722574 after. Recorded in `ops/deployment-guard/lambda-config-plan.json`.
  `AWS_WALLET_TOPUP_ENABLED` stays absent (read back afterwards).
- **Acceptance (step 5), accepted 2026-12-18 for the daily robot.** First runs:, before the apply,
  answered `wallet_topup_dry_run_disabled`. The 02:30:30 UTC run answered `ok` true, `dryRun`
  true, `mode` `sandbox`, `liveProviderCalled` false, `transferPosted` false, `moneyMoved`
  false, `tenantsListed` 1, `unknownTenants` 0, `robots` 0, `pulls` [], `skipped` [],
  `openPulls` []. With `robots` 0 the run had nothing to evaluate: no company in staging has
  turned a wallet top-up robot on.
  - The staging database is stopped by its night schedule from 01:00 to 07:00
    America/New_York (`aws/staging/db-night-schedule.yaml`); it answered again at 12:04 UTC.
    The 12:00:38 UTC run, while it was starting, failed with `timeout expired`. That is the
    schedule, not this job.
  - The owner then turned the daily robot ("keep the extra") on for the test company on the
    staging Automatic Funding screen (website upload run 50286177297). The 12:30:30 UTC run
    answered `ok`, `robots` 1, `pulls` [], one `skipped` entry for the listed tenant, `kind`
    `daily`, reason `auto_funding_off`: the main Automatic Funding switch was still off, and
    `dailyBlocker` (`wallet-topup-plan.mjs`) refuses a daily pull without it.
  - The owner turned the main switch on. The 13:00:30 UTC run answered `ok` true, `dryRun`
    true, `mode` `sandbox`, `liveProviderCalled` false, `transferPosted` false, `moneyMoved`
    false, `tenantsListed` 1, `unknownTenants` 0, `robots` 1, one `pulls` entry for the listed
    tenant: `kind` `daily`, `check_id` null, `amount_cents` 20000, `outcome` `would_pull`;
    `skipped` [], `openPulls` [].
  - Owner, 2026-12-18, asked whether $200 matches the target minus the wallet balance within
    the limits: "Yes that matches". The amount was not checked against the database by the
    operator; the owner read the target, the limits and the balance on the screen.
  - Not exercised: the pull-early robot (no check deposited with it on) and the other skip
    reasons. `AWS_WALLET_TOPUP_ENABLED` stays absent: nothing pulls for real.

## Pause, resume, change, remove

To pause, run the workflow with `mode: set-state`, `schedule_state: DISABLED` and the owner's
words `PAUSE WALLET TOPUP DRY RUN SCHEDULE IN STAGING`; to resume, `schedule_state: ENABLED`
and `RESUME WALLET TOPUP DRY RUN SCHEDULE IN STAGING`, each after a fresh inspect. The writer
sends one `UpdateStack` with `UsePreviousTemplate` that changes only `ScheduleState`; the
actor id, the tenant ids and the cron expression keep their previous values, and `set-state`
refuses an `actor_application_user_id` or `tenant_ids` input. Setting
`AWS_WALLET_TOPUP_DRY_RUN_ENABLED` back off also stops the job at once.

The workflow cannot change the actor id, the tenant ids or the cron expression of a live
stack, and it cannot delete a stack: a different tenant list is a separate operator step
(removing the stack) followed by a new create, each with its own approval. Each Lambda code or
configuration change moves the function's RevisionId, which is part of the snapshot, so every
change starts from a fresh inspect.

## Not verified by this change

Nothing was created or invoked, and no AWS call was made. The template differs from the
auto-payout dry run's only in its names, its descriptions, its job and its path; it was not run
through `cfn-lint` and was not validated by CloudFormation itself: the `TenantIds`
`CommaDelimitedList` joined into the input by `!Sub` / `!Join`, the cron expressions and the
time zone were not read back from a live schedule, and the value `DescribeStacks` returns for
`TenantIds` is assumed to be the comma-separated string that was sent. The job's behaviour is
covered by `aws/tests/wallet-topup.test.mjs`, not by a live run: that the platform-owner actor
can read the SQL 199 tables, `public.payment_wallets`, `public.tenants` and SQL 196's reader
under staging's row security was not read from staging, and the run time of one practice run
against staging's data was not measured. The staging deploy role's inline policy total was not
read.
