# Endorsement reminders schedule

Nothing in this runbook has been run yet: no stack, role or schedule exists in staging or
production, and no reminder has been sent by it. This change only adds the templates, the
guarded workflows, their writers and tests.

Every morning, New York time, EventBridge Scheduler invokes the API Lambda directly with job
`endorsement-reminders` (`aws/functions/api/endorsement-reminder-sender.mjs`). The job calls
`aws_endorsement_reminders_claim` (SQL 193): the endorsements still waiting for a signature
(sent, unsigned, not a mortgage company, with an email and a link, fewer than 30 emails, the
last one at least 20 hours old, the check not deposited or closed). Each claimed row is
stamped first (`last_reminder_at`, `reminder_count + 1`, link kept 30 more days), so no run can
email it twice. Each payee gets one reminder email (the signing request's email, subject marked
`Reminder:`), and `aws_endorsement_reminder_finish` records the outcome in the audit logs
(`escalation_needed` after the 30th email). It moves no money.

Definition, per environment: one IAM role that may only call `lambda:InvokeFunction` on that
environment's API Lambda, and one `AWS::Scheduler::Schedule`:

- `ScheduleExpressionTimezone: America/New_York`, default `cron(0/15 9-10 * * ? *)` (every 15
  minutes from 9:00 to 10:45). The other allowed values are `cron(0/15 9 * * ? *)` and
  `cron(0/30 9-11 * * ? *)`. The first run of a morning sends what is due; the later runs only
  pick up what an earlier run did not reach (a run claims batches of 5 and claims no new batch
  after 18 seconds, inside the function's 29-second timeout). The 20-hour rule keeps it to one
  email per payee per day.
- No retry (`MaximumRetryAttempts: 0`), events older than 60 seconds dropped, no flexible
  window.
- Input, exactly:
  `{"checksops_scheduler":"eventbridge-scheduler","job":"endorsement-reminders","rawPath":"/scheduled/endorsement-reminders","requestContext":{"http":{"method":"POST"}}}`.
  `index.mjs` hands `/scheduled/endorsement-reminders` to the job only for the event
  `isEndorsementReminderInvocation` accepts, which an HTTP request cannot produce (API Gateway
  builds `version`, `routeKey`, `headers` and `requestContext.apiId` itself). The event carries
  no actor, no limit and no secret.
- The stack is created `ENABLED`. **The job does nothing unless
  `AWS_ENDORSEMENT_REMINDERS_ENABLED` is `true` on the function**: until then each run answers
  that it is disabled and claims nothing. The flag is the last step, not the stack.

Each step below is its own reviewed PR or run and its own owner approval, in this order,
staging first. Approval for one step or one environment never covers the next.

## Staging

1. **SQL 193 applied in staging** (`aws/workflows/sql/193_endorsement_daily_reminders.sql`,
   through `guarded-staging-sql-executor.yml`). Without it the claim function does not exist.
2. **A full-package rebuild of the staging API Lambda** that carries
   `endorsement-reminder-sender.mjs` and the `index.mjs` route
   (`aws/tests/fixtures/endorsement-reminders-route-manifest-2026-12-14.json`), through the
   guarded Lambda path. Until then the scheduled event reaches the shared-secret `/scheduled`
   router, which refuses it.
3. **One-time IAM prerequisite (owner-approved, manual).** The staging deploy role
   `ChecksOpsGitHubStagingLambdaOverlay` has no CloudFormation, IAM or Scheduler rights for this
   stack. The owner attaches `ops/endorsement-reminders-schedule/staging-deploy-policy.json`
   once, as its own inline policy named `EndorsementRemindersScheduleDeploy` (the role's other
   policies do not change):

   ```bash
   aws iam put-role-policy \
     --role-name ChecksOpsGitHubStagingLambdaOverlay \
     --policy-name EndorsementRemindersScheduleDeploy \
     --policy-document file://ops/endorsement-reminders-schedule/staging-deploy-policy.json
   ```

   Each statement is scoped to this stack
   (`stack/checksops-staging-endorsement-reminders-schedule/*`), this IAM role
   (`role/checksops-staging-endorsement-reminders-schedule`; PassRole only to
   `scheduler.amazonaws.com`) or this schedule
   (`schedule/default/checksops-staging-endorsement-reminders`). There is no delete right.
   Until it is attached, inspect fails with `AccessDenied` and nothing changes. Rollback:

   ```bash
   aws iam delete-role-policy \
     --role-name ChecksOpsGitHubStagingLambdaOverlay \
     --policy-name EndorsementRemindersScheduleDeploy
   ```
4. **This stack.** Inspect through
   `.github/workflows/guarded-staging-endorsement-reminders-schedule.yml` (`mode: inspect`). It
   checks the template bytes (`aws/staging/endorsement-reminders-schedule.yaml`, sha256
   `4f1e8ba03a6e2467b2f2b59446d2fb73813ba0d0c779b276ed68d249523bed73`, pinned in
   `scripts/deployment-guard/staging-endorsement-reminders-schedule.mjs`) and reads the stack,
   the IAM role, the schedule and `checksops-staging-api`. `ABSENT` means create may proceed.
   Then `mode: create` with `approved_commit` = main, `expected_snapshot_sha256` from the
   inspect, and `approval_phrase` exactly the owner's words for this run:

   `CREATE ENDORSEMENT REMINDER SCHEDULE IN STAGING`

   The preflight (`scripts/deployment-guard/github-staging-endorsement-reminders-schedule.mjs`,
   read-only) takes the `staging-endorsement-reminders-schedule` lease and issues a KMS-signed
   receipt binding the whole snapshot and the pinned template sha256. The writer sends one
   `CreateStack` with exactly the pinned bytes, `CAPABILITY_NAMED_IAM`, no parameters and
   `OnFailure=DO_NOTHING`, waits for `CREATE_COMPLETE`, never retries and never deletes. The
   verify step re-reads everything: `ENABLED`, the default cron in `America/New_York`, target
   `checksops-staging-api`, the exact input, and nothing else moved. Record PR after.
5. **The flag**: `AWS_ENDORSEMENT_REMINDERS_ENABLED=true` on `checksops-staging-api`, through
   the guarded Lambda configuration path, as its own plan and approval. The next morning's
   first run is the staging acceptance: read its answer and the audit rows
   (`auto_reminder_sent` / `auto_reminder_failed`).

## Production

The same job in production, on `checksops-production-prep-api`. The same order, each step its
own owner approval, and only after staging has been accepted:

1. **SQL 193 applied in production**, through the production one-shot
   (`ops/production-sql-one-shot.md`: inspect, pin PR, apply, record PR).
2. **A full-package rebuild of the production API Lambda** that carries
   `endorsement-reminder-sender.mjs` and the `index.mjs` route, through the guarded production
   Lambda path.
3. **One-time IAM prerequisite (owner-approved, manual).** The deploy role
   `ChecksOpsGitHubProductionLambdaOverlay` has no rights for this stack. The owner attaches
   `aws/production-lambda-overlay/policies/endorsement-reminders-schedule-policy.json` once, as
   its own inline policy named `EndorsementRemindersScheduleDeploy` (the role's main policy and
   its other inline policies do not change):

   ```bash
   aws iam put-role-policy \
     --role-name ChecksOpsGitHubProductionLambdaOverlay \
     --policy-name EndorsementRemindersScheduleDeploy \
     --policy-document file://aws/production-lambda-overlay/policies/endorsement-reminders-schedule-policy.json
   ```

   Scoped to `stack/checksops-production-endorsement-reminders-schedule/*`,
   `role/checksops-production-endorsement-reminders-schedule` (PassRole only to
   `scheduler.amazonaws.com`) and `schedule/default/checksops-production-endorsement-reminders`;
   no delete right. Rollback: `aws iam delete-role-policy --role-name
   ChecksOpsGitHubProductionLambdaOverlay --policy-name EndorsementRemindersScheduleDeploy`.
4. **This stack.** Inspect through
   `.github/workflows/guarded-production-endorsement-reminders-schedule.yml` (`mode: inspect`,
   production environment): template `aws/production/endorsement-reminders-schedule.yaml`,
   sha256 `be15c729cfb6b31a6342dde9513101e8f1e826b7939e96e77277881519a9ddbb`, pinned in
   `scripts/deployment-guard/production-endorsement-reminders-schedule.mjs`. Then `mode: create`
   with `approved_commit`, `expected_snapshot_sha256` from the inspect,
   `staging_acceptance_reference` (the staging run or record PR that accepted the job) and the
   owner's words for this run:

   `CREATE ENDORSEMENT REMINDER SCHEDULE IN PRODUCTION`

   The preflight takes the `production-endorsement-reminders-schedule` lease and issues the
   receipt; the writer creates the stack behind the production gate, the same way as staging,
   and verify requires nothing else moved. Record PR after.
5. **The flag**: `AWS_ENDORSEMENT_REMINDERS_ENABLED=true` on `checksops-production-prep-api`,
   through the guarded production Lambda configuration path, as its own plan and approval.

## Pause, resume, remove

To pause, run the environment's workflow with `mode: set-state`, `schedule_state: DISABLED` and
the owner's words `PAUSE ENDORSEMENT REMINDER SCHEDULE IN STAGING` (or
`PAUSE ENDORSEMENT REMINDER SCHEDULE IN PRODUCTION`); to resume, `schedule_state: ENABLED` and
`RESUME ENDORSEMENT REMINDER SCHEDULE IN STAGING` (or
`RESUME ENDORSEMENT REMINDER SCHEDULE IN PRODUCTION`), each after a fresh inspect (production
also needs a staging acceptance reference). The writer sends one `UpdateStack` with
`UsePreviousTemplate` that changes only `ScheduleState`. Setting
`AWS_ENDORSEMENT_REMINDERS_ENABLED` back off also stops the emails at once. The workflows
cannot delete a stack; removing one is a separate operator step. Each Lambda code or
configuration change moves the function's RevisionId, which is part of the snapshot, so every
change starts from a fresh inspect.

## Not verified by this change

Nothing was created or invoked. The templates were not validated by CloudFormation, and the
cron expressions and time zone were not read back from a live schedule. The job's behaviour is
covered by `aws/tests/endorsement-reminder-sender.test.mjs` and SQL 193's PostgreSQL test, not
by a live run.
