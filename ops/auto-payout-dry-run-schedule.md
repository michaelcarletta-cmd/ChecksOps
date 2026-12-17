# Auto-payout dry run schedule

Nothing in this runbook has been run yet: no stack, role or schedule exists in staging, and the
schedule has invoked nothing. This change only adds the template, the guarded workflow, its
writer and tests. The production template, workflow and writer are in `## Production` below; nothing has been
created in production.

Every 30 minutes EventBridge Scheduler invokes the API Lambda directly with job
`auto-payout-dry-run` (`aws/functions/api/auto-payout-dry-run.mjs`). This is practice mode for
the automatic stakeholder payout (SQL 196, `aws/workflows/sql/196_check_auto_payouts.sql`): the
job reports which checks the real job would pay, what each stakeholder would get, and why it
would skip the rest. It never calls `public.aws_auto_payouts_claim` (that function writes: it
stamps a row `claimed` or marks it `stale`). It reads `public.check_auto_payouts` and applies
the claim's own decision in the claim's own order: the row is armed and turned on, the check
still belongs to the company and its deposit is `cleared`, the check is in the Deposited stage
and not returned, nothing was sent from it before, the shares do not exceed the check, and the
shares still equal the ones recorded at the turn-on. The last four answers come from SQL 196's
own reader, `public.aws_check_auto_payout(uuid)`, so the share arithmetic is not written a
second time (`shares_recheck` is `sql196_reader`). `aws/tests/auto-payout-dry-run-pg.test.mjs`
runs the job and then the real claim on the same rows and requires the same result.

It is read-only: it imports no payment code, opens no HTTP connection, and reads inside one
`READ ONLY` transaction that it always rolls back. Every answer says `dryRun` true, `claimed`
false, `moneyMoved` false, and carries ids, cents and reason codes only: per company the counts,
for each check it would pay the check amount, each stakeholder's cents from the recorded shares,
the total and the number of `$0.75 Disbursement` fee lines (one per payout), and for each
skipped check a reason (`deposit_not_cleared`, `check_not_payable`, `prior_payout`,
`shares_exceed_check_amount`, `shares_changed_since_enabled`, `check_not_in_company`,
`beyond_run_limit`). Whether the company's wallet holds enough, or a bank pull would be needed,
is not looked at (`wallet_check` is `not_in_dry_run`). The scheduler discards the answer, so the
job also writes it as one JSON line to the function's log (`"event":"auto_payout_dry_run"`). It
moves no money.

Definition: one IAM role that may only call `lambda:InvokeFunction` on `checksops-staging-api`,
and one `AWS::Scheduler::Schedule`:

- `ScheduleExpressionTimezone: America/New_York`, default `cron(0/30 * * * ? *)` (every 30
  minutes). The other allowed values are `cron(0 * * * ? *)` (every hour) and
  `cron(30 9 * * ? *)` (once a day at 9:30). One run evaluates up to 50 checks whose deposit has
  cleared, oldest turn-on first (the claim's own limit and order), reads at most 500 armed rows,
  and evaluates no new check after 18 seconds, inside
  the function's 29-second timeout.
- No retry (`MaximumRetryAttempts: 0`), events older than 60 seconds dropped, no flexible
  window.
- Input, exactly:
  `{"checksops_scheduler":"eventbridge-scheduler","job":"auto-payout-dry-run","rawPath":"/scheduled/auto-payout-dry-run","requestContext":{"http":{"method":"POST"}},"actor_application_user_id":"<uuid>","tenant_ids":["<uuid>","<uuid>"]}`.
  `index.mjs` hands `/scheduled/auto-payout-dry-run` to the job only for the event
  `isAutoPayoutDryRunInvocation` accepts, which an HTTP request cannot produce (API Gateway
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
    trimmed, sorted or de-duplicated: the list is used as given or refused. A listed id that is
    no company is ignored by the job and counted (`unknownTenants`).
- The stack is created `ENABLED`. **The job does nothing unless
  `AWS_AUTO_PAYOUT_DRY_RUN_ENABLED` is exactly `true` on the function**: otherwise each run answers
  `auto_payout_dry_run_disabled` and opens no database connection.

Each step below is its own reviewed PR or run and its own owner approval, in this order.
Approval for one step never covers the next.

## Staging

1. **A full-package rebuild of the staging API Lambda** that carries `auto-payout-dry-run.mjs`
   with its `tenant_ids` handling (`dryRunTenantsOf`, refusal `scheduled_tenants_required`) and
   the `index.mjs` route, through the guarded Lambda path. A package without the route sends
   the scheduled event to the shared-secret `/scheduled` router, which refuses it. The job
   also needs SQL 196 recorded as applied in staging: without it each run answers
   `auto_payout_dry_run_failed` and reads nothing.
2. **One-time IAM prerequisite (owner-approved, manual).** The staging deploy role
   `ChecksOpsGitHubStagingLambdaOverlay` has no CloudFormation, IAM or Scheduler rights for this
   stack. The owner attaches `ops/auto-payout-dry-run-schedule/staging-deploy-policy.json`
   once, as its own inline policy named `AutoPayoutDryRunScheduleDeploy` (the role's other
   policies do not change):

   ```bash
   aws iam put-role-policy \
     --role-name ChecksOpsGitHubStagingLambdaOverlay \
     --policy-name AutoPayoutDryRunScheduleDeploy \
     --policy-document file://ops/auto-payout-dry-run-schedule/staging-deploy-policy.json
   ```

   Each statement is scoped to this stack
   (`stack/checksops-staging-auto-payout-dry-run-schedule/*`), this IAM role
   (`role/checksops-staging-auto-payout-dry-run-schedule`; PassRole only to
   `scheduler.amazonaws.com`) or this schedule
   (`schedule/default/checksops-staging-auto-payout-dry-run`). There is no delete right.
   Until it is attached, inspect fails with `AccessDenied` and nothing changes. Rollback:

   ```bash
   aws iam delete-role-policy \
     --role-name ChecksOpsGitHubStagingLambdaOverlay \
     --policy-name AutoPayoutDryRunScheduleDeploy
   ```
3. **This stack.** Inspect through
   `.github/workflows/guarded-staging-auto-payout-dry-run-schedule.yml` (`mode: inspect`). It
   checks the template bytes (`aws/staging/auto-payout-dry-run-schedule.yaml`, sha256
   `b7d9cbee200d78b90fc38cc0fed9493ec4941a5a7c28d74ed446ed41c9a1a0bc`, pinned in
   `scripts/deployment-guard/staging-auto-payout-dry-run-schedule.mjs`) and reads the stack,
   the IAM role, the schedule and `checksops-staging-api`. `ABSENT` means create may proceed.
   Then `mode: create` with `approved_commit` = main, `expected_snapshot_sha256` from the
   inspect, `actor_application_user_id` (the platform-owner id), `tenant_ids` (1 to 25
   lower-case UUIDs, comma-separated, no spaces) and `approval_phrase` exactly the owner's
   words for this run:

   `CREATE AUTO PAYOUT DRY RUN SCHEDULE IN STAGING`

   The preflight (`scripts/deployment-guard/github-staging-auto-payout-dry-run-schedule.mjs`,
   read-only) takes the `staging-auto-payout-dry-run-schedule` lease and issues a KMS-signed
   receipt binding the whole snapshot, the pinned template sha256, the actor id and the tenant
   ids. The writer sends one `CreateStack` with exactly the pinned bytes,
   `CAPABILITY_NAMED_IAM`, the two parameters `ActorApplicationUserId` and `TenantIds` and
   `OnFailure=DO_NOTHING`, waits for `CREATE_COMPLETE`, never retries and never deletes. The
   verify step re-reads everything: `ENABLED`, the default cron (every 30 minutes) in `America/New_York`, target
   `checksops-staging-api`, the exact input with this actor and these tenants in the order
   given, and nothing else moved. Record PR after.
4. **The flag**: `AWS_AUTO_PAYOUT_DRY_RUN_ENABLED=true` on `checksops-staging-api`, through the
   guarded Lambda configuration path, as its own plan and approval. This runbook does not read
   the flag: confirm its live value before relying on a run. The next run is the
   staging acceptance: read its log line (`armed`, `evaluated`, `wouldPay`, `skipped`, the cents
   per stakeholder and the reason per skipped check) and confirm every `tenant_id` in it is one
   of the tenants given.

## Production

Status, 2026-12-16: steps 1 to 3 are done; step 4 is not (see **Record** at the end of this section).

The same job in production, on `checksops-production-prep-api`. It stays read-only in production: one `READ ONLY` transaction, always rolled back, no claim, no
payment call, no write.
The same order as staging, each step its own owner approval, and only after staging has been
accepted:

1. **SQL 196 applied in production** (pin #2470 and its record PR). The dry run reads
   `public.check_auto_payouts`; `AWS_AUTO_PAYOUT_DRY_RUN_ENABLED` must not be turned on before it.
2. **A full-package rebuild of the production API Lambda** that carries `auto-payout-dry-run.mjs` and its
   `index.mjs` route, through the guarded production Lambda path. The sixteenth production rebuild
   (apply run 49696437587) carries both; the job ships off until its flag is set.
3. **One-time IAM prerequisite (owner-approved, manual).** The deploy role
   `ChecksOpsGitHubProductionLambdaOverlay` has no CloudFormation, IAM or Scheduler rights for this
   stack. The account owner attaches `aws/production-lambda-overlay/policies/auto-payout-dry-run-schedule-policy.json` once, as its own
   **customer-managed** policy named `ChecksOpsProductionAutoPayoutDryRunScheduleDeploy` attached to that role (the
   role's main policy and its other policies do not change). It is managed, not inline, for the
   reason the staging auto payout policy is: on 2026-12-15 the staging role's inline policies
   reached IAM's 10,240-character total and `put-role-policy` was refused with `LimitExceeded`.
   The production role's inline total was not read for this change.

   ```bash
   aws iam create-policy \
     --policy-name ChecksOpsProductionAutoPayoutDryRunScheduleDeploy \
     --policy-document file://aws/production-lambda-overlay/policies/auto-payout-dry-run-schedule-policy.json
   aws iam attach-role-policy \
     --role-name ChecksOpsGitHubProductionLambdaOverlay \
     --policy-arn arn:aws:iam::806168576068:policy/ChecksOpsProductionAutoPayoutDryRunScheduleDeploy
   ```

   Scoped to `stack/checksops-production-auto-payout-dry-run-schedule/*`,
   `role/checksops-production-auto-payout-dry-run-schedule` (PassRole only to `scheduler.amazonaws.com`)
   and `schedule/default/checksops-production-auto-payout-dry-run`; no delete right. Until it is attached,
   inspect fails with `AccessDenied` and nothing changes. Rollback:

   ```bash
   aws iam detach-role-policy \
     --role-name ChecksOpsGitHubProductionLambdaOverlay \
     --policy-arn arn:aws:iam::806168576068:policy/ChecksOpsProductionAutoPayoutDryRunScheduleDeploy
   aws iam delete-policy \
     --policy-arn arn:aws:iam::806168576068:policy/ChecksOpsProductionAutoPayoutDryRunScheduleDeploy
   ```
4. **This stack.** Inspect through
   `.github/workflows/guarded-production-auto-payout-dry-run-schedule.yml` (`mode: inspect`, production
   environment): template `aws/production/auto-payout-dry-run-schedule.yaml`, sha256
   `4994c9498b1ba40d0371bb009ad815af998b6cf517b338810b5728e97f662089`, pinned in
   `scripts/deployment-guard/production-auto-payout-dry-run-schedule.mjs`. It reads the stack, the IAM role,
   the schedule and `checksops-production-prep-api`. Then `mode: create` with `approved_commit`,
   `expected_snapshot_sha256` from the inspect, `staging_acceptance_reference` (the staging run or
   record PR that accepted the job: staging create run 49607252640 (`CREATE AUTO PAYOUT DRY RUN SCHEDULE IN STAGING`) and the
   staging flag apply 49611429093),
   `actor_application_user_id` (production's platform-owner id), `tenant_ids` (the production
   companies, read from production: they are given for the run and committed nowhere) and the
   owner's words for this run:

   `CREATE AUTO PAYOUT DRY RUN SCHEDULE IN PRODUCTION`

   The staging phrase is refused here, and this phrase by the staging workflow. The preflight
   (`scripts/deployment-guard/github-production-auto-payout-dry-run-schedule.mjs`, read-only) takes the
   `production-auto-payout-dry-run-schedule` lease and issues the receipt; the writer creates the stack behind
   the production gate (`evaluateProductionGate`: the staging acceptance reference, the approval
   recorded for this workstream and the same snapshot immediately before the write), the same way
   as staging, and verify requires nothing else moved. Record PR after.
5. **The flag**: `AWS_AUTO_PAYOUT_DRY_RUN_ENABLED=true` on `checksops-production-prep-api`, through
   `guarded-production-lambda-config.yml` (`ops/deployment-guard/lambda-config-plan.json`,
   `APPLY API CONFIGURATION TO PRODUCTION`), as its own plan and approval. Its next run is the production practice run: read its answer and confirm every `tenant_id` in
   it is one of the tenants given, before the live job's flag.

**Record.** Status, 2026-12-16: steps 1 to 3 are done; step 4 is not. Nothing in this section has been run yet beyond those: `AWS_AUTO_PAYOUT_DRY_RUN_ENABLED` is not set on `checksops-production-prep-api`, so the schedule invokes the job and it answers disabled.

- **Rebuild (step 1).** The sixteenth production rebuild, apply run 49696437587 (record #2471).
- **IAM (step 2), done 2026-12-16.** The customer-managed policy `ChecksOpsProductionAutoPayoutDryRunScheduleDeploy` was created from the committed file (its sorted compact JSON matched the sha256 checked before the call) and attached to `ChecksOpsGitHubProductionLambdaOverlay` at 11:16 UTC, with the owner's "Yes" to adding the four production timer permissions (policy version v1). The role now holds the four schedule deploy policies and nothing else managed.
- **The run inputs.** The actor and the two tenants (Freedom Adjustment and Property Pros Consulting) were read from production by `ops/production-schedule-ids-inspect.md` (SSM `3a0be570` (full id in the record PR), main 075677e8e, transfer run 49787880971; one match each, neither a test account). They were given for the runs and are committed nowhere.
- **This stack (step 3), done 2026-12-16.** Inspect run 49788977419 (main 075677e8e, read-only: stack, role and schedule absent, Lambda RevisionId 890b9f97, snapshot `81d4dc4768147bbadbc216de606e034f1231bbf438da11117abedb93fa758028`), then create run 49789135425 with the owner's words `CREATE AUTO PAYOUT DRY RUN SCHEDULE IN PRODUCTION` and staging acceptance run 49607252640: `CREATE_COMPLETE`, verify `VERIFIED`, schedule `ENABLED`, `cron(0/30 * * * ? *)`, 2 tenants, after-snapshot `3d48b38bb1dc36588edd09602ed8e83d92e1b80831fd777544790541e1c5a8f7`.
- **Not done:** the flag (step 4), through its own plan PR and the owner's `APPLY API CONFIGURATION TO PRODUCTION`.

## Pause, resume, change, remove

To pause, run the workflow with `mode: set-state`, `schedule_state: DISABLED` and the owner's
words `PAUSE AUTO PAYOUT DRY RUN SCHEDULE IN STAGING`; to resume, `schedule_state: ENABLED`
and `RESUME AUTO PAYOUT DRY RUN SCHEDULE IN STAGING`, each after a fresh inspect. The writer
sends one `UpdateStack` with `UsePreviousTemplate` that changes only `ScheduleState`; the
actor id, the tenant ids and the cron expression keep their previous values, and `set-state`
refuses an `actor_application_user_id` or `tenant_ids` input. Setting
`AWS_AUTO_PAYOUT_DRY_RUN_ENABLED` back off also stops the job at once.

The workflow cannot change the actor id, the tenant ids or the cron expression of a live
stack, and it cannot delete a stack: a different tenant list is a separate operator step
(removing the stack) followed by a new create, each with its own approval. Each Lambda code or
configuration change moves the function's RevisionId, which is part of the snapshot, so every
change starts from a fresh inspect.

In production the same steps run through `guarded-production-auto-payout-dry-run-schedule.yml` with the
owner's words `PAUSE AUTO PAYOUT DRY RUN SCHEDULE IN PRODUCTION` or `RESUME AUTO PAYOUT DRY RUN SCHEDULE IN PRODUCTION`,
each after a fresh inspect and with a staging acceptance reference. Setting `AWS_AUTO_PAYOUT_DRY_RUN_ENABLED` off
on `checksops-production-prep-api` is the other kill switch there.

## Not verified by this change

Nothing was created or invoked. The template differs from the auto-deposit dry run's only in
its names, its descriptions and its cron expressions; it was not run through `cfn-lint` and was
not validated by CloudFormation itself: the `TenantIds` `CommaDelimitedList` joined into the
input by `!Sub` / `!Join`, the cron expressions (`cron(0/30 * * * ? *)` in particular) and the
time zone were not read back from a live schedule, and
the value `DescribeStacks` returns for `TenantIds` is assumed to be the comma-separated string
that was sent. The job's behaviour is covered by `aws/tests/auto-payout-dry-run.test.mjs` and, against the real
SQL 196 on PostgreSQL 16, by `aws/tests/auto-payout-dry-run-pg.test.mjs`, not by a live run:
that the platform-owner actor can read `public.check_auto_payouts`, `public.check_intake_items`,
`public.checkalt_deposits` and `public.tenants` under staging's row security was not read from
staging.
