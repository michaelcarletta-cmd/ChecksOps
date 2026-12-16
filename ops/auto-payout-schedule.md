# Auto-payout schedule (the live job)

Status, 2026-12-15 (staging): the deploy policy is attached as a customer-managed policy (step 2
below), and create run 49658717353 made the stack (`CREATE_COMPLETE`, schedule `ENABLED`,
`cron(5/10 * * * ? *)`, one tenant). The job pays nothing until `AWS_AUTO_PAYOUT_ENABLED` is
`true`. The production template, workflow and writer are in `## Production` below; production was created
and switched on 2026-12-16 (see **Record** at the end of `## Production`).

## What it does

Every 10 minutes EventBridge Scheduler invokes the API Lambda directly with job `auto-payout`
(`aws/functions/api/auto-payout.mjs`). **This job pays a check's stakeholders with no person
pressing the Disbursement button.** It is not the practice job (`auto-payout-dry-run`, its own
stack and runbook, `ops/auto-payout-dry-run-schedule.md`), which only reports.

On staging the payment goes to the provider sandbox: the job takes the sandbox send when
sandbox execution is on and production payment execution is not. If both are on it answers
`ambiguous_execution_mode`, if neither `auto_payout_no_execution_mode`, and pays nothing.

One run first looks at rows earlier runs left `claimed` (a payment that ran out of time is
continued with the same send key; one whose legs all reached an outcome is recorded). Then it
calls SQL 196's claim, `public.aws_auto_payouts_claim`, for **one** check, as the
platform-owner actor, commits the claim, and runs the same send the Disbursement button uses,
as the company member who turned the payout on. It sends at most one payment that reached the
provider per run and claims or starts nothing after 6 seconds. The send key is the payment's
idempotency key, so running it again continues the same payment and never starts a second one.
The wallet pays first and the company's bank the rest; the $0.75 Disbursement fee is recorded
by the database as for the button. What leaves the job is ids, counts and reason codes only.

### What still has to be true for a check to be paid out

The schedule does not replace any of these; each is checked on every run:

- **The flag**: `AWS_AUTO_PAYOUT_ENABLED` is exactly `true` on the function.
- **The company is named** in this schedule's `tenant_ids`.
- **A member turned automatic payout on for that check with their own authenticator code**
  (`payout.auto_arm`, one code per check, once). A share or check amount that changes
  afterwards switches it off until a member confirms it again.
- **The check's deposit has cleared**, the check is in the Deposited stage, and nothing was
  sent from it before.
- **The shares still equal the ones recorded at the turn-on** and do not add up to more than
  the check.
- That member still belongs to the company.

SQL 196 decides the middle three (`aws/workflows/sql/196_check_auto_payouts.sql`); the job
does not write those rules a second time.

### The two kill switches

1. **Pause the schedule**: `mode: set-state`, `schedule_state: DISABLED` (below). Nothing
   invokes the job until it is resumed.
2. **The flag**: `AWS_AUTO_PAYOUT_ENABLED` set to anything but `true`, through the guarded
   Lambda configuration path. Each run then answers `auto_payout_disabled` and opens no
   database connection.

Either one alone stops new payouts. Neither recalls a payment that was already sent. While
the job is stopped, a row an earlier run left `claimed` is not looked at either: a payment
that ran out of time stays where it is until the job runs again. Turning automatic payout off on a
check stops that check only.

## Definition

One IAM role that may only call `lambda:InvokeFunction` on `checksops-staging-api`, and one
`AWS::Scheduler::Schedule`:

- `ScheduleExpressionTimezone: America/New_York`, default `cron(5/10 * * * ? *)` (every 10
  minutes, at :05, :15, ...). The other allowed values are `cron(5/30 * * * ? *)` (every 30
  minutes) and `cron(5 * * * ? *)` (every hour). Every value starts at minute 5, so this
  schedule never fires in the same minute as the auto-deposit schedule (minute 0) on the same
  function. At one check per run, the default is at most 6 checks paid out an hour across all
  the named companies.
- No retry (`MaximumRetryAttempts: 0`), events older than 60 seconds dropped, no flexible
  window.
- Input, exactly:
  `{"checksops_scheduler":"eventbridge-scheduler","job":"auto-payout","rawPath":"/scheduled/auto-payout","requestContext":{"http":{"method":"POST"}},"actor_application_user_id":"<uuid>","tenant_ids":["<uuid>","<uuid>"]}`.
  `index.mjs` hands `/scheduled/auto-payout` to the job only for the event
  `isAutoPayoutInvocation` accepts, which an HTTP request cannot produce (API Gateway builds
  `version`, `routeKey`, `headers` and `requestContext.apiId` itself). The event carries no
  limit and no secret.
- Two stack parameters have no default and are committed nowhere in this repository; the owner
  gives them for the create run:
  - `ActorApplicationUserId`: the platform-owner `application_user_id` the claim and its record run
    as under row security (`dryRunActorOf` reads `actor_application_user_id`). The job refuses
    to read anything unless `public.is_platform_owner()` is true for it. It is not the user a
    payment is sent as: that is the member who turned the payout on.
  - `TenantIds`: the 1 to 25 companies the job may pay out for, a `CommaDelimitedList`
    rendered into the `tenant_ids` array (`dryRunTenantsOf`). The workflow, the preflight and
    the writer each refuse, before any AWS call, a list that is empty (`tenant_ids_required`),
    longer than 25 (`tenant_ids_too_many`), holds anything but lower-case UUIDs
    (`tenant_id_invalid`) or repeats a tenant (`tenant_ids_duplicate`); a bad actor id is
    `actor_invalid`. Nothing is trimmed, sorted or de-duplicated: the list is used as given or
    refused.
- The stack is created `ENABLED`. **The job does nothing unless `AWS_AUTO_PAYOUT_ENABLED` is
  `true` on the function**: until then each run answers `auto_payout_disabled`.

Each step below is its own reviewed PR or run and its own owner approval, in this order.
Approval for one step never covers the next.

## Staging

1. **A full-package rebuild of the staging API Lambda** that carries `auto-payout.mjs` and its
   `index.mjs` route, through the guarded Lambda path. A package without the route sends the
   scheduled event to the shared-secret `/scheduled` router, which refuses it.
2. **One-time IAM prerequisite (owner-approved, manual).** The staging deploy role
   `ChecksOpsGitHubStagingLambdaOverlay` has no CloudFormation, IAM or Scheduler rights for this
   stack: the policies attached for the other schedules name their own stacks and do not
   cover this one. The account owner attaches `ops/auto-payout-schedule/staging-deploy-policy.json`
   once, as its own **customer-managed** policy named `ChecksOpsStagingAutoPayoutScheduleDeploy`
   attached to that role (the role's other policies do not change).

   It is a managed policy, not an inline one, because the role's inline policies are at IAM's
   10,240-character total: on 2026-12-15 `put-role-policy` for an inline `AutoPayoutScheduleDeploy`
   was refused with `LimitExceeded` and nothing changed. The owner chose a managed policy with the
   same document ("Yes option A", 2026-12-15). It grants exactly what the inline one would have:

   ```bash
   aws iam create-policy \
     --policy-name ChecksOpsStagingAutoPayoutScheduleDeploy \
     --policy-document file://ops/auto-payout-schedule/staging-deploy-policy.json
   aws iam attach-role-policy \
     --role-name ChecksOpsGitHubStagingLambdaOverlay \
     --policy-arn arn:aws:iam::806168576068:policy/ChecksOpsStagingAutoPayoutScheduleDeploy
   ```

   Attached on 2026-12-15 as version `v1`; read back from IAM equal to the repository file
   (sha256 `83350ae1307c350467e37d04dac7aac042fab0c1b99fbfaf51121244a2b5b371`). The role's five
   inline policies were unchanged.

   Each statement is scoped to this stack (`stack/checksops-staging-auto-payout-schedule/*`),
   this IAM role (`role/checksops-staging-auto-payout-schedule`; PassRole only to
   `scheduler.amazonaws.com`) or this schedule
   (`schedule/default/checksops-staging-auto-payout`). There is no delete right. Until it is
   attached, inspect fails with `AccessDenied` and nothing changes. Rollback:

   ```bash
   aws iam detach-role-policy \
     --role-name ChecksOpsGitHubStagingLambdaOverlay \
     --policy-arn arn:aws:iam::806168576068:policy/ChecksOpsStagingAutoPayoutScheduleDeploy
   aws iam delete-policy \
     --policy-arn arn:aws:iam::806168576068:policy/ChecksOpsStagingAutoPayoutScheduleDeploy
   ```
3. **This stack.** Inspect through `.github/workflows/guarded-staging-auto-payout-schedule.yml`
   (`mode: inspect`). It checks the template bytes (`aws/staging/auto-payout-schedule.yaml`,
   sha256 `fdce3b15fd1aff97b62d8d6fdc69939feba537f38b1e648e62e10b89e6e8fe0b`, pinned in
   `scripts/deployment-guard/staging-auto-payout-schedule.mjs`) and reads the stack, the IAM
   role, the schedule and `checksops-staging-api`. `ABSENT` means create may proceed. Then
   `mode: create` with `approved_commit` = main, `expected_snapshot_sha256` from the inspect,
   `actor_application_user_id` (the platform-owner id), `tenant_ids` (1 to 25 lower-case
   UUIDs, comma-separated, no spaces) and `approval_phrase` exactly the owner's words for this
   run:

   `CREATE AUTO PAYOUT SCHEDULE IN STAGING`

   The dry-run schedule's phrase (the same words with `DRY RUN` in them) is refused here, and
   this phrase is refused by the dry-run workflow: each compares the whole string.

   The preflight (`scripts/deployment-guard/github-staging-auto-payout-schedule.mjs`,
   read-only) takes the `staging-auto-payout-schedule` lease and issues a KMS-signed receipt
   binding the whole snapshot, the pinned template sha256, the actor id and the tenant ids. The
   writer sends one `CreateStack` with exactly the pinned bytes, `CAPABILITY_NAMED_IAM`, the
   two parameters `ActorApplicationUserId` and `TenantIds` and `OnFailure=DO_NOTHING`, waits
   for `CREATE_COMPLETE`, never retries and never deletes. The verify step re-reads everything:
   `ENABLED`, the default cron in `America/New_York`, target `checksops-staging-api`, the
   exact input with this actor and these tenants in the order given, and nothing else moved.
   Record PR after.
4. **The flag**: `AWS_AUTO_PAYOUT_ENABLED=true` on `checksops-staging-api`, through the
   guarded Lambda configuration path, as its own plan and approval. It is not part of this
   change and this runbook does not read it: confirm its live value before relying on a run.
   From the next run on, the job pays out every check that meets the conditions above, one per
   run. The staging acceptance is one check taken through it on purpose: a named company, a
   member's code turning the payout on for that check, a cleared deposit, then the run's answer
   and the sandbox payment it names.

## Production

**Production: created and switched on, 2026-12-16** (see **Record** at the end of this section). No check had been paid out by the job when it was recorded.

The same job in production, on `checksops-production-prep-api`. In production the payment is real: the job takes the production Moov send only when production
payment execution, the financial permissions, live provider reads and both send switches are on
(`autoPayoutMode`), the same send the Disbursement button uses there; with sandbox execution also on
it answers `ambiguous_execution_mode` and pays nothing.
The same order as staging, each step its own owner approval, and only after staging has been
accepted:

1. **SQL 196 applied in production** (`public.check_auto_payouts`, `public.aws_auto_payouts_claim`;
   pin #2470 and its record PR). `AWS_AUTO_PAYOUT_ENABLED` must not be turned on before it.
2. **A full-package rebuild of the production API Lambda** that carries `auto-payout.mjs` and its
   `index.mjs` route, through the guarded production Lambda path. The sixteenth production rebuild
   (apply run 49696437587) carries both; the job ships off until its flag is set.
3. **One-time IAM prerequisite (owner-approved, manual).** The deploy role
   `ChecksOpsGitHubProductionLambdaOverlay` has no CloudFormation, IAM or Scheduler rights for this
   stack. The account owner attaches `aws/production-lambda-overlay/policies/auto-payout-schedule-policy.json` once, as its own
   **customer-managed** policy named `ChecksOpsProductionAutoPayoutScheduleDeploy` attached to that role (the
   role's main policy and its other policies do not change). It is managed, not inline, for the
   reason the staging auto payout policy is: on 2026-12-15 the staging role's inline policies
   reached IAM's 10,240-character total and `put-role-policy` was refused with `LimitExceeded`.
   The production role's inline total was not read for this change.

   ```bash
   aws iam create-policy \
     --policy-name ChecksOpsProductionAutoPayoutScheduleDeploy \
     --policy-document file://aws/production-lambda-overlay/policies/auto-payout-schedule-policy.json
   aws iam attach-role-policy \
     --role-name ChecksOpsGitHubProductionLambdaOverlay \
     --policy-arn arn:aws:iam::806168576068:policy/ChecksOpsProductionAutoPayoutScheduleDeploy
   ```

   Scoped to `stack/checksops-production-auto-payout-schedule/*`,
   `role/checksops-production-auto-payout-schedule` (PassRole only to `scheduler.amazonaws.com`)
   and `schedule/default/checksops-production-auto-payout`; no delete right. Until it is attached,
   inspect fails with `AccessDenied` and nothing changes. Rollback:

   ```bash
   aws iam detach-role-policy \
     --role-name ChecksOpsGitHubProductionLambdaOverlay \
     --policy-arn arn:aws:iam::806168576068:policy/ChecksOpsProductionAutoPayoutScheduleDeploy
   aws iam delete-policy \
     --policy-arn arn:aws:iam::806168576068:policy/ChecksOpsProductionAutoPayoutScheduleDeploy
   ```
4. **This stack.** Inspect through
   `.github/workflows/guarded-production-auto-payout-schedule.yml` (`mode: inspect`, production
   environment): template `aws/production/auto-payout-schedule.yaml`, sha256
   `df04a0115a9650328eaedc495ad3ccdf6ae141510707f8762c3a810561e5a14f`, pinned in
   `scripts/deployment-guard/production-auto-payout-schedule.mjs`. It reads the stack, the IAM role,
   the schedule and `checksops-production-prep-api`. Then `mode: create` with `approved_commit`,
   `expected_snapshot_sha256` from the inspect, `staging_acceptance_reference` (the staging run or
   record PR that accepted the job: staging create run 49658717353 (main `897c57b`, `CREATE AUTO PAYOUT SCHEDULE IN STAGING`) and the
   staging flag apply 49661153022 (record #2460)),
   `actor_application_user_id` (production's platform-owner id), `tenant_ids` (the production
   companies, read from production: they are given for the run and committed nowhere) and the
   owner's words for this run:

   `CREATE AUTO PAYOUT SCHEDULE IN PRODUCTION`

   The staging phrase is refused here, and this phrase by the staging workflow. The preflight
   (`scripts/deployment-guard/github-production-auto-payout-schedule.mjs`, read-only) takes the
   `production-auto-payout-schedule` lease and issues the receipt; the writer creates the stack behind
   the production gate (`evaluateProductionGate`: the staging acceptance reference, the approval
   recorded for this workstream and the same snapshot immediately before the write), the same way
   as staging, and verify requires nothing else moved. Record PR after.
5. **The flag**: `AWS_AUTO_PAYOUT_ENABLED=true` on `checksops-production-prep-api`, through
   `guarded-production-lambda-config.yml` (`ops/deployment-guard/lambda-config-plan.json`,
   `APPLY API CONFIGURATION TO PRODUCTION`), as its own plan and approval. This is the step that starts real payouts: from the next run on, the job pays out every check
   of the named companies that a member turned on with their own code and whose deposit has
   cleared, one per run.

**Record.** All five production steps are done. No check has been paid out by the job yet.

- **IAM (step 2), done 2026-12-16.** The customer-managed policy `ChecksOpsProductionAutoPayoutScheduleDeploy` was created from the committed file (its sorted compact JSON matched the sha256 checked before the call) and attached to `ChecksOpsGitHubProductionLambdaOverlay` at 11:16 UTC, with the owner's "Yes" to adding the four production timer permissions (policy version v1). The role now holds the four schedule deploy policies and nothing else managed.
- **The stack (step 4), 2026-12-16.** The inspect read `ABSENT`, snapshot `908a546732a0832ab09cc7c2c05eeb637cdcefb9d75c67260cbfdee9cf00232b`. Create run 49812421455 on main `59e40c9` (owner's words `CREATE AUTO PAYOUT SCHEDULE IN PRODUCTION`, staging acceptance #2460): `CREATE_COMPLETE`, `VERIFIED`, `ENABLED`, `cron(5/10 * * * ? *)`, two companies; after-snapshot `318199a5720a228c3fe37d09d5f94abf365a1491794655b8ff6b40c94cde4988`. The company and actor ids were given for the run and are committed nowhere.
- **The flag (step 5), done 2026-12-16.** Plan #2482 (inspect 49812802753) set `AWS_AUTO_DEPOSIT_ENABLED`, `AWS_AUTO_PAYOUT_ENABLED` and
  `AWS_ENDORSEMENT_REMINDERS_ENABLED` together. Apply run 49818248843 (owner's words `APPLY API CONFIGURATION TO PRODUCTION`,
  staging acceptance #2482): `VERIFIED`, 60 variables, all three `"true"`,
  `AWS_ENDORSEMENT_AUTO_ADVANCE` still `"true"` (recorded in `ops/deployment-guard/lambda-config-plan.json`).
- **The website, 2026-12-16.** The production website gained the screens that turn this on (the company switch and the
  code at review): guarded upload run 49823275201 with `DEPLOY WEBSITE TO PRODUCTION` (recorded in the release lock in its own PR).
- **First runs.** The 14:25 and 14:35 UTC runs, in production mode, armed nothing and moved no money; no error.

## Pause, resume, change, remove

To pause, run the workflow with `mode: set-state`, `schedule_state: DISABLED` and the owner's
words `PAUSE AUTO PAYOUT SCHEDULE IN STAGING`; to resume, `schedule_state: ENABLED` and
`RESUME AUTO PAYOUT SCHEDULE IN STAGING`, each after a fresh inspect. The writer sends one
`UpdateStack` with `UsePreviousTemplate` that changes only `ScheduleState`; the actor id, the
tenant ids and the cron expression keep their previous values, and `set-state` refuses an
`actor_application_user_id` or `tenant_ids` input.

A pause through the workflow needs an inspect run first, so it takes minutes. When a payment
must not go out in the next run, set the flag off as well; a run already in progress is not
interrupted by either.

The workflow cannot change the actor id, the tenant ids or the cron expression of a live
stack, and it cannot delete a stack: a different company list is a separate operator step
(removing the stack) followed by a new create, each with its own approval. Each Lambda code or
configuration change moves the function's RevisionId, which is part of the snapshot, so every
change starts from a fresh inspect.

In production the same steps run through `guarded-production-auto-payout-schedule.yml` with the
owner's words `PAUSE AUTO PAYOUT SCHEDULE IN PRODUCTION` or `RESUME AUTO PAYOUT SCHEDULE IN PRODUCTION`,
each after a fresh inspect and with a staging acceptance reference. Setting `AWS_AUTO_PAYOUT_ENABLED` off
on `checksops-production-prep-api` is the other kill switch there.

## Not verified by this change

Nothing was created or invoked, and no flag, IAM policy or Lambda was changed. The template was
not run through `cfn-lint` and was not validated by CloudFormation itself: the `TenantIds`
`CommaDelimitedList` joined into the input by `!Sub` / `!Join`, the cron expressions and the
time zone were not read back from a live schedule, and the value `DescribeStacks` returns for
`TenantIds` is assumed to be the comma-separated string that was sent. The job's behaviour is
covered by `aws/tests/auto-payout.test.mjs`, not by a live run; which send path staging
takes depends on the function's live execution flags, which this change does not read.
