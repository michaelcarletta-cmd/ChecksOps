# Endorsement reminders schedule

**Staging: created and switched on, 2026-12-16** (the record is at the end of the Staging
section). No scheduled run had happened when it was recorded. **Production: created and switched
on, 2026-12-16** (the record is at the end of the Production section). No production reminder
had been read as sent when it was recorded.

Every morning, New York time, EventBridge Scheduler invokes the API Lambda directly with job
`endorsement-reminders` (`aws/functions/api/endorsement-reminder-sender.mjs`). The job calls
`aws_endorsement_reminders_claim` (SQL 193): the endorsements still waiting for a signature
(sent, unsigned, not a mortgage company, with an email and a link, fewer than 30 emails, the
last one at least 20 hours old, the check not deposited or closed). Each claimed row is
stamped first (`last_reminder_at`, `reminder_count + 1`, link kept 30 more days), so no run can
email it twice. Each payee gets one reminder email (the signing request's email, subject marked
`Reminder:`), and `aws_endorsement_reminder_finish` records the outcome in the audit logs
(`escalation_needed` after the 30th email). It moves no money.

SQL 206 (owner 2026-12-21: "send fewer reminders"; `ops/production-sql-206-apply.md`) changes only when a reminder is
due, once it is applied in an environment: days 1, 3, 7 and 14 after the request, then `escalation_needed` after the 5th
email. This schedule, the job and its flag stay as they are; a morning with nothing due sends nothing.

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
   `be0a908dfe6539045114ecd0f37cdeb781b2d31279cd8243294043694b74f5f2`, pinned in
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

**Record.** All five staging steps are done; the staging acceptance (the first morning's runs) is
not read yet.

- Steps 1 and 2 were already in place: SQL 193 is applied in staging, and the live package
  (`eeAS+XMVdr6ac04qEvvKa5Njhkgcug5boFxdhYRGYHo=`) carries the sender and its route.
- Step 3, 2026-12-16, owner-approved ("Yes"): `put-role-policy` was refused with `LimitExceeded`
  (the role's inline policies are at the 10240-byte limit), and nothing changed. With the owner's
  "Yes" to the alternative, the same document
  (`ops/endorsement-reminders-schedule/staging-deploy-policy.json`, sha256
  `14d3f8fa1fc57de0eddb77d6cd2cd6ec4d9791859e906c92792ffad5cb9013dc`) was created as the managed
  policy `ChecksOpsStagingEndorsementRemindersScheduleDeploy` and attached to
  `ChecksOpsGitHubStagingLambdaOverlay` (the auto payout schedule's rights were attached the same
  way). Read back: the stored document equals the file. Rollback: detach and delete that managed
  policy.
- Step 4: inspect run 49797515515 read `ABSENT`. The first create, run 49798052817 (owner's words
  `CREATE ENDORSEMENT REMINDER SCHEDULE IN STAGING`), failed at `CreateStack` with
  `'Description' length is greater than 1024`; nothing was created (read back: no stack, no
  schedule). #2479 shortened both templates' Description and re-pinned their sha256. Inspect run
  49800963353 on main `1a31f3d` read `ABSENT`, snapshot
  `f4e58657229e60c2eb0dc5f6604654303e88365db57100eace088dd28b64ccb6`. Create run 49803226225,
  with the owner's words given again for that run: `CREATE_COMPLETE`, `VERIFIED`, `ENABLED`,
  `cron(0/15 9-10 * * ? *)` `America/New_York`, target `checksops-staging-api`; after-fingerprint
  `469e44b2367760d1dd35c866b8d0439523332eef10a5439295fc65f4a435f175`.
- Step 5: plan #2480 (inspect 49803619671), then apply run 49806584563 with
  `APPLY API CONFIGURATION TO STAGING`: `VERIFIED`, RevisionId `e3684a92-f8b9-4ac1-9c36-194b1116a52a`,
  54 variables, the key `"true"` (recorded in `ops/deployment-guard/lambda-config-plan.json`).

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
   sha256 `fd24cb9e6b9c34befb816d5693562b6d112eb5d51ae4a3bc96d2a2e1e4f878c1`, pinned in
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

**Record.** All five production steps are done; no production reminder has been read as sent yet
(the job prints no count).

- Steps 1 and 2 were already in place: SQL 193 is applied in production, and the live package
  (`eeAS+XMVdr6ac04qEvvKa5Njhkgcug5boFxdhYRGYHo=`) carries the sender and its route.
- Step 3, 2026-12-16, owner-approved ("Yes"): as in staging, the role's inline policies are at
  the 10240-byte limit, so the same document
  (`aws/production-lambda-overlay/policies/endorsement-reminders-schedule-policy.json`, sha256
  `678daed8070c20d17b76f7b2ce548574d66771f546f3430d7371dc8108a0e6d1`) was created as the managed
  policy `ChecksOpsProductionEndorsementRemindersScheduleDeploy` (13:47 UTC) and attached to
  `ChecksOpsGitHubProductionLambdaOverlay`, not as the inline policy step 3 names. Read back: the
  stored document equals the file. Rollback: detach and delete that managed policy.
- Step 4: inspect run 49814636380 read `ABSENT`, snapshot
  `a541314e9e552d498ea0663cca03dee9188cfc9615cade9f0f30cbb424977b29`. Create run 49814797924 on
  main `59e40c9` (owner's words `CREATE ENDORSEMENT REMINDER SCHEDULE IN PRODUCTION`, staging
  acceptance #2481): `CREATE_COMPLETE`, `VERIFIED`, `ENABLED`, `cron(0/15 9-10 * * ? *)`
  `America/New_York`, target `checksops-production-prep-api`; after-fingerprint
  `0892db906fce95e4386eafd98f3bcd69261110f6db70af6b7862e170ceaac753`.
- Step 5: plan #2482 (inspect 49812802753), then apply run 49818248843 with
  `APPLY API CONFIGURATION TO PRODUCTION`: `VERIFIED`, RevisionId
  `b6736996-8d92-4a9c-8c29-e8594442ee66`, 60 variables, the key `"true"` (with the automatic
  deposit and payout flags; recorded in `ops/deployment-guard/lambda-config-plan.json`).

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

(The change that added this runbook. The staging steps are recorded above.) Nothing was created or invoked. The templates were not validated by CloudFormation, and the
cron expressions and time zone were not read back from a live schedule. The job's behaviour is
covered by `aws/tests/endorsement-reminder-sender.test.mjs` and SQL 193's PostgreSQL test, not
by a live run.
