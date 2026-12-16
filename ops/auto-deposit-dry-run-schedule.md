# Auto-deposit dry run schedule

Nothing in this runbook has been run yet: no stack, role or schedule exists in staging, and the
schedule has invoked nothing. This change only adds the template, the guarded workflow, its
writer and tests. The production template, workflow and writer are in `## Production` below; nothing has been
created in production.

Once every morning, New York time, EventBridge Scheduler invokes the API Lambda directly with
job `auto-deposit-dry-run` (`aws/functions/api/auto-deposit-dry-run.mjs`). The job reports
which checks an automatic deposit would submit and why it would skip the rest: for each check
waiting at `approved_for_deposit` / `ready_for_deposit` it runs the same eligibility the real
submit runs (every endorsement signed, the official front and rear images present, the rear
image stamped for exactly these signatures, no deposit already on the check). It is read-only:
it does not import the Check Alt submit, opens no HTTP connection, and reads inside one
`READ ONLY` transaction that it always rolls back. Every answer says `dryRun` true,
`submitPosted` false, `moneyMoved` false, and carries ids and reason codes only. It moves no
money.

Definition: one IAM role that may only call `lambda:InvokeFunction` on `checksops-staging-api`,
and one `AWS::Scheduler::Schedule`:

- `ScheduleExpressionTimezone: America/New_York`, default `cron(30 9 * * ? *)` (once a day at
  9:30). The other allowed values are `cron(0 9 * * ? *)` and `cron(0 10 * * ? *)`. One run
  looks at up to 50 checks, oldest first, and evaluates no new check after 18 seconds, inside
  the function's 29-second timeout.
- No retry (`MaximumRetryAttempts: 0`), events older than 60 seconds dropped, no flexible
  window.
- Input, exactly:
  `{"checksops_scheduler":"eventbridge-scheduler","job":"auto-deposit-dry-run","rawPath":"/scheduled/auto-deposit-dry-run","requestContext":{"http":{"method":"POST"}},"actor_application_user_id":"<uuid>","tenant_ids":["<uuid>","<uuid>"]}`.
  `index.mjs` hands `/scheduled/auto-deposit-dry-run` to the job only for the event
  `isAutoDepositDryRunInvocation` accepts, which an HTTP request cannot produce (API Gateway
  builds `version`, `routeKey`, `headers` and `requestContext.apiId` itself). The event carries
  no limit and no secret.
- Two stack parameters have no default and are committed nowhere in this repository; the owner
  gives them for the create run:
  - `ActorApplicationUserId`: the platform-owner `application_user_id` the job runs as under
    row security (`dryRunActorOf` reads `actor_application_user_id`). The job refuses to read
    anything unless `public.is_platform_owner()` is true for it.
  - `TenantIds`: the 1 to 25 tenants the dry run reports on, a `CommaDelimitedList` rendered
    into the `tenant_ids` array. The workflow, the preflight and the writer each refuse,
    before any AWS call, a list that is empty (`tenant_ids_required`), longer than 25
    (`tenant_ids_too_many`), holds anything but lower-case UUIDs (`tenant_id_invalid`) or
    repeats a tenant (`tenant_ids_duplicate`); a bad actor id is `actor_invalid`. Nothing is
    trimmed, sorted or de-duplicated: the list is used as given or refused.
- The stack is created `ENABLED`. **The job does nothing unless
  `AWS_AUTO_DEPOSIT_DRY_RUN_ENABLED` is `true` on the function**: otherwise each run answers
  `auto_deposit_dry_run_disabled` and opens no database connection.

Each step below is its own reviewed PR or run and its own owner approval, in this order.
Approval for one step never covers the next.

## Staging

1. **A full-package rebuild of the staging API Lambda** that carries `auto-deposit-dry-run.mjs`
   with its `tenant_ids` handling (`dryRunTenantsOf`, refusal `scheduled_tenants_required`) and
   the `index.mjs` route, through the guarded Lambda path. A package without the route sends
   the scheduled event to the shared-secret `/scheduled` router, which refuses it. A package
   that has the job but not `dryRunTenantsOf` ignores `tenant_ids` and reports on every tenant
   the platform owner can read: do not create the stack against that package.
2. **One-time IAM prerequisite (owner-approved, manual).** The staging deploy role
   `ChecksOpsGitHubStagingLambdaOverlay` has no CloudFormation, IAM or Scheduler rights for this
   stack. The owner attaches `ops/auto-deposit-dry-run-schedule/staging-deploy-policy.json`
   once, as its own inline policy named `AutoDepositDryRunScheduleDeploy` (the role's other
   policies do not change):

   ```bash
   aws iam put-role-policy \
     --role-name ChecksOpsGitHubStagingLambdaOverlay \
     --policy-name AutoDepositDryRunScheduleDeploy \
     --policy-document file://ops/auto-deposit-dry-run-schedule/staging-deploy-policy.json
   ```

   Each statement is scoped to this stack
   (`stack/checksops-staging-auto-deposit-dry-run-schedule/*`), this IAM role
   (`role/checksops-staging-auto-deposit-dry-run-schedule`; PassRole only to
   `scheduler.amazonaws.com`) or this schedule
   (`schedule/default/checksops-staging-auto-deposit-dry-run`). There is no delete right.
   Until it is attached, inspect fails with `AccessDenied` and nothing changes. Rollback:

   ```bash
   aws iam delete-role-policy \
     --role-name ChecksOpsGitHubStagingLambdaOverlay \
     --policy-name AutoDepositDryRunScheduleDeploy
   ```
3. **This stack.** Inspect through
   `.github/workflows/guarded-staging-auto-deposit-dry-run-schedule.yml` (`mode: inspect`). It
   checks the template bytes (`aws/staging/auto-deposit-dry-run-schedule.yaml`, sha256
   `b2f6623564f9c9ef22c15c84e6d48af349c3f6c60db86604d8b053e9d934a8d3`, pinned in
   `scripts/deployment-guard/staging-auto-deposit-dry-run-schedule.mjs`) and reads the stack,
   the IAM role, the schedule and `checksops-staging-api`. `ABSENT` means create may proceed.
   Then `mode: create` with `approved_commit` = main, `expected_snapshot_sha256` from the
   inspect, `actor_application_user_id` (the platform-owner id), `tenant_ids` (1 to 25
   lower-case UUIDs, comma-separated, no spaces) and `approval_phrase` exactly the owner's
   words for this run:

   `CREATE AUTO DEPOSIT DRY RUN SCHEDULE IN STAGING`

   The preflight (`scripts/deployment-guard/github-staging-auto-deposit-dry-run-schedule.mjs`,
   read-only) takes the `staging-auto-deposit-dry-run-schedule` lease and issues a KMS-signed
   receipt binding the whole snapshot, the pinned template sha256, the actor id and the tenant
   ids. The writer sends one `CreateStack` with exactly the pinned bytes,
   `CAPABILITY_NAMED_IAM`, the two parameters `ActorApplicationUserId` and `TenantIds` and
   `OnFailure=DO_NOTHING`, waits for `CREATE_COMPLETE`, never retries and never deletes. The
   verify step re-reads everything: `ENABLED`, the default cron in `America/New_York`, target
   `checksops-staging-api`, the exact input with this actor and these tenants in the order
   given, and nothing else moved. Record PR after.
4. **The flag**: `AWS_AUTO_DEPOSIT_DRY_RUN_ENABLED=true` on `checksops-staging-api`, through the
   guarded Lambda configuration path, as its own plan and approval. This runbook does not read
   the flag: confirm its live value before relying on a run. The next morning's run is the
   staging acceptance: read its answer (`evaluated`, `wouldSubmit`, `skipped`, the reason per
   check) and confirm every `tenant_id` in it is one of the tenants given.

## Production

Status, 2026-12-16: steps 1 to 3 are done; step 4 is not (see **Record** at the end of this section).

The same job in production, on `checksops-production-prep-api`. It stays read-only in production: one `READ ONLY` transaction, always rolled back, no provider
call, no write.
The same order as staging, each step its own owner approval, and only after staging has been
accepted:

1. **A full-package rebuild of the production API Lambda** that carries `auto-deposit-dry-run.mjs` and its
   `index.mjs` route, through the guarded production Lambda path. The sixteenth production rebuild
   (apply run 49696437587) carries both; the job ships off until its flag is set.
2. **One-time IAM prerequisite (owner-approved, manual).** The deploy role
   `ChecksOpsGitHubProductionLambdaOverlay` has no CloudFormation, IAM or Scheduler rights for this
   stack. The account owner attaches `aws/production-lambda-overlay/policies/auto-deposit-dry-run-schedule-policy.json` once, as its own
   **customer-managed** policy named `ChecksOpsProductionAutoDepositDryRunScheduleDeploy` attached to that role (the
   role's main policy and its other policies do not change). It is managed, not inline, for the
   reason the staging auto payout policy is: on 2026-12-15 the staging role's inline policies
   reached IAM's 10,240-character total and `put-role-policy` was refused with `LimitExceeded`.
   The production role's inline total was not read for this change.

   ```bash
   aws iam create-policy \
     --policy-name ChecksOpsProductionAutoDepositDryRunScheduleDeploy \
     --policy-document file://aws/production-lambda-overlay/policies/auto-deposit-dry-run-schedule-policy.json
   aws iam attach-role-policy \
     --role-name ChecksOpsGitHubProductionLambdaOverlay \
     --policy-arn arn:aws:iam::806168576068:policy/ChecksOpsProductionAutoDepositDryRunScheduleDeploy
   ```

   Scoped to `stack/checksops-production-auto-deposit-dry-run-schedule/*`,
   `role/checksops-production-auto-deposit-dry-run-schedule` (PassRole only to `scheduler.amazonaws.com`)
   and `schedule/default/checksops-production-auto-deposit-dry-run`; no delete right. Until it is attached,
   inspect fails with `AccessDenied` and nothing changes. Rollback:

   ```bash
   aws iam detach-role-policy \
     --role-name ChecksOpsGitHubProductionLambdaOverlay \
     --policy-arn arn:aws:iam::806168576068:policy/ChecksOpsProductionAutoDepositDryRunScheduleDeploy
   aws iam delete-policy \
     --policy-arn arn:aws:iam::806168576068:policy/ChecksOpsProductionAutoDepositDryRunScheduleDeploy
   ```
3. **This stack.** Inspect through
   `.github/workflows/guarded-production-auto-deposit-dry-run-schedule.yml` (`mode: inspect`, production
   environment): template `aws/production/auto-deposit-dry-run-schedule.yaml`, sha256
   `46c9c42df50ecc9e30160399acaa9d0b9401f23b582f9eb021ba70f80bb7489a`, pinned in
   `scripts/deployment-guard/production-auto-deposit-dry-run-schedule.mjs`. It reads the stack, the IAM role,
   the schedule and `checksops-production-prep-api`. Then `mode: create` with `approved_commit`,
   `expected_snapshot_sha256` from the inspect, `staging_acceptance_reference` (the staging run or
   record PR that accepted the job: staging create run 49460310241 (`CREATE AUTO DEPOSIT DRY RUN SCHEDULE IN STAGING`) and the
   staging flag apply 49445452196),
   `actor_application_user_id` (production's platform-owner id), `tenant_ids` (the production
   companies, read from production: they are given for the run and committed nowhere) and the
   owner's words for this run:

   `CREATE AUTO DEPOSIT DRY RUN SCHEDULE IN PRODUCTION`

   The staging phrase is refused here, and this phrase by the staging workflow. The preflight
   (`scripts/deployment-guard/github-production-auto-deposit-dry-run-schedule.mjs`, read-only) takes the
   `production-auto-deposit-dry-run-schedule` lease and issues the receipt; the writer creates the stack behind
   the production gate (`evaluateProductionGate`: the staging acceptance reference, the approval
   recorded for this workstream and the same snapshot immediately before the write), the same way
   as staging, and verify requires nothing else moved. Record PR after.
4. **The flag**: `AWS_AUTO_DEPOSIT_DRY_RUN_ENABLED=true` on `checksops-production-prep-api`, through
   `guarded-production-lambda-config.yml` (`ops/deployment-guard/lambda-config-plan.json`,
   `APPLY API CONFIGURATION TO PRODUCTION`), as its own plan and approval. The first morning run after it is the production practice run: read its answer and confirm
   every `tenant_id` in it is one of the tenants given, before the live job's flag.

**Record.** Status, 2026-12-16: steps 1 to 3 are done; step 4 is not. Nothing in this section has been run yet beyond those: `AWS_AUTO_DEPOSIT_DRY_RUN_ENABLED` is not set on `checksops-production-prep-api`, so the schedule invokes the job and it answers disabled.

- **Rebuild (step 1).** The sixteenth production rebuild, apply run 49696437587 (record #2471).
- **IAM (step 2), done 2026-12-16.** The customer-managed policy `ChecksOpsProductionAutoDepositDryRunScheduleDeploy` was created from the committed file (its sorted compact JSON matched the sha256 checked before the call) and attached to `ChecksOpsGitHubProductionLambdaOverlay` at 11:16 UTC, with the owner's "Yes" to adding the four production timer permissions (policy version v1). The role now holds the four schedule deploy policies and nothing else managed.
- **The run inputs.** The actor and the two tenants (Freedom Adjustment and Property Pros Consulting) were read from production by `ops/production-schedule-ids-inspect.md` (SSM `3a0be570` (full id in the record PR), main 075677e8e, transfer run 49787880971; one match each, neither a test account). They were given for the runs and are committed nowhere.
- **This stack (step 3), done 2026-12-16.** Inspect run 49788464496 (main 075677e8e, read-only: stack, role and schedule absent, Lambda RevisionId 890b9f97, snapshot `d663454261cc7cba57fcac9872dfd43eac4a5d7c37c780c92dfb223f16a6e025`), then create run 49788637421 with the owner's words `CREATE AUTO DEPOSIT DRY RUN SCHEDULE IN PRODUCTION` and staging acceptance run 49460310241: `CREATE_COMPLETE`, verify `VERIFIED`, schedule `ENABLED`, `cron(30 9 * * ? *)` New York, 2 tenants, after-snapshot `fc13454e6536999deb84159f6ab0554f07a250c2acc7f3920e191085f4808c2a`.
- **Not done:** the flag (step 4), through its own plan PR and the owner's `APPLY API CONFIGURATION TO PRODUCTION`.

## Pause, resume, change, remove

To pause, run the workflow with `mode: set-state`, `schedule_state: DISABLED` and the owner's
words `PAUSE AUTO DEPOSIT DRY RUN SCHEDULE IN STAGING`; to resume, `schedule_state: ENABLED`
and `RESUME AUTO DEPOSIT DRY RUN SCHEDULE IN STAGING`, each after a fresh inspect. The writer
sends one `UpdateStack` with `UsePreviousTemplate` that changes only `ScheduleState`; the
actor id, the tenant ids and the cron expression keep their previous values, and `set-state`
refuses an `actor_application_user_id` or `tenant_ids` input. Setting
`AWS_AUTO_DEPOSIT_DRY_RUN_ENABLED` back off also stops the job at once.

The workflow cannot change the actor id, the tenant ids or the cron expression of a live
stack, and it cannot delete a stack: a different tenant list is a separate operator step
(removing the stack) followed by a new create, each with its own approval. Each Lambda code or
configuration change moves the function's RevisionId, which is part of the snapshot, so every
change starts from a fresh inspect.

In production the same steps run through `guarded-production-auto-deposit-dry-run-schedule.yml` with the
owner's words `PAUSE AUTO DEPOSIT DRY RUN SCHEDULE IN PRODUCTION` or `RESUME AUTO DEPOSIT DRY RUN SCHEDULE IN PRODUCTION`,
each after a fresh inspect and with a staging acceptance reference. Setting `AWS_AUTO_DEPOSIT_DRY_RUN_ENABLED` off
on `checksops-production-prep-api` is the other kill switch there.

## Not verified by this change

Nothing was created or invoked. The template passes `cfn-lint` locally but was not validated
by CloudFormation itself: the `TenantIds` `CommaDelimitedList` joined into the input by `!Sub`
/ `!Join`, the cron expressions and the time zone were not read back from a live schedule, and
the value `DescribeStacks` returns for `TenantIds` is assumed to be the comma-separated string
that was sent. The job's `tenant_ids` handling is not in this change and is not tested by it; the job's
behaviour is covered by `aws/tests/auto-deposit-dry-run.test.mjs`, not by a live run.
