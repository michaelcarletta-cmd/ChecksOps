# Auto-deposit schedule (the live job)

Nothing in this runbook has been run yet: no stack, role or schedule exists in staging, and the
schedule has invoked nothing. This change only adds the template, the guarded workflow, its
writer and tests. It is staging only: there is no production template, workflow or writer.

## What it does

Every 10 minutes EventBridge Scheduler invokes the API Lambda directly with job `auto-deposit`
(`aws/functions/api/auto-deposit.mjs`). **This job submits check deposits with no person
pressing the Deposit button.** It is not the practice job (`auto-deposit-dry-run`, its own
stack and runbook, `ops/auto-deposit-dry-run-schedule.md`), which only reports.

On staging the deposit goes to the provider sandbox: the job takes the sandbox submit when
sandbox execution is on and production Check Alt execution is not. If both are on it answers
`ambiguous_execution_mode`, if neither `auto_deposit_no_execution_mode`, and submits nothing.

One run selects checks read-only (one `READ ONLY` transaction as the platform-owner actor,
always rolled back), then submits oldest first, each in its own transaction as the company
member who entered the code for that check. It stops after **one** submit that reached the
provider, starts no new submit after 8 seconds, and a check that already has a deposit attempt
is skipped, so a check is never submitted twice. What leaves the job is ids and reason codes
only.

### What still has to be true for a check to be deposited

The schedule does not replace any of these; each is checked on every run:

- **The flag**: `AWS_AUTO_DEPOSIT_ENABLED` is exactly `true` on the function.
- **The company is named** in this schedule's `tenant_ids`.
- **The company opted in** (SQL 195, `public.aws_tenant_auto_deposit_optin`) and its deposits
  are enabled (SQL 98).
- **A member entered their own authenticator code for that check** when they pushed it forward
  after review (`deposit.auto_authorize`), at the check's current amount. A changed amount
  voids the code. One code per check.
- Everything the Deposit button's submit requires: that member still belongs to the company,
  every endorsement signed, the official images present and stamped for these signatures, no
  earlier deposit.

### The two kill switches

1. **Pause the schedule**: `mode: set-state`, `schedule_state: DISABLED` (below). Nothing
   invokes the job until it is resumed.
2. **The flag**: `AWS_AUTO_DEPOSIT_ENABLED` set to anything but `true`, through the guarded
   Lambda configuration path. Each run then answers `auto_deposit_disabled` and opens no
   database connection.

Either one alone stops new deposits. Neither recalls a deposit that was already submitted.
Turning a company's opt-in off stops that company only.

## Definition

One IAM role that may only call `lambda:InvokeFunction` on `checksops-staging-api`, and one
`AWS::Scheduler::Schedule`:

- `ScheduleExpressionTimezone: America/New_York`, default `cron(0/10 * * * ? *)` (every 10
  minutes). The other allowed values are `cron(0/30 * * * ? *)` (every 30 minutes) and
  `cron(0 * * * ? *)` (every hour). At one submit per run, the default is at most 6 deposits an
  hour across all the named companies.
- No retry (`MaximumRetryAttempts: 0`), events older than 60 seconds dropped, no flexible
  window.
- Input, exactly:
  `{"checksops_scheduler":"eventbridge-scheduler","job":"auto-deposit","rawPath":"/scheduled/auto-deposit","requestContext":{"http":{"method":"POST"}},"actor_application_user_id":"<uuid>","tenant_ids":["<uuid>","<uuid>"]}`.
  `index.mjs` hands `/scheduled/auto-deposit` to the job only for the event
  `isAutoDepositInvocation` accepts, which an HTTP request cannot produce (API Gateway builds
  `version`, `routeKey`, `headers` and `requestContext.apiId` itself). The event carries no
  limit and no secret.
- Two stack parameters have no default and are committed nowhere in this repository; the owner
  gives them for the create run:
  - `ActorApplicationUserId`: the platform-owner `application_user_id` the selection runs as
    under row security (`dryRunActorOf` reads `actor_application_user_id`). The job refuses
    to read anything unless `public.is_platform_owner()` is true for it. It is not the user a
    deposit is written as: that is the member who entered the code.
  - `TenantIds`: the 1 to 25 companies the job may deposit for, a `CommaDelimitedList`
    rendered into the `tenant_ids` array (`dryRunTenantsOf`). The workflow, the preflight and
    the writer each refuse, before any AWS call, a list that is empty (`tenant_ids_required`),
    longer than 25 (`tenant_ids_too_many`), holds anything but lower-case UUIDs
    (`tenant_id_invalid`) or repeats a tenant (`tenant_ids_duplicate`); a bad actor id is
    `actor_invalid`. Nothing is trimmed, sorted or de-duplicated: the list is used as given or
    refused.
- The stack is created `ENABLED`. **The job does nothing unless `AWS_AUTO_DEPOSIT_ENABLED` is
  `true` on the function**: until then each run answers `auto_deposit_disabled`.

Each step below is its own reviewed PR or run and its own owner approval, in this order.
Approval for one step never covers the next.

## Staging

1. **A full-package rebuild of the staging API Lambda** that carries `auto-deposit.mjs` and its
   `index.mjs` route, through the guarded Lambda path. A package without the route sends the
   scheduled event to the shared-secret `/scheduled` router, which refuses it.
2. **One-time IAM prerequisite (owner-approved, manual).** The staging deploy role
   `ChecksOpsGitHubStagingLambdaOverlay` has no CloudFormation, IAM or Scheduler rights for this
   stack: the policies attached for the dry-run schedules name their own stacks and do not
   cover this one. The account owner attaches `ops/auto-deposit-schedule/staging-deploy-policy.json`
   once, as its own new inline policy named `AutoDepositScheduleDeploy` (the role's other
   policies do not change):

   ```bash
   aws iam put-role-policy \
     --role-name ChecksOpsGitHubStagingLambdaOverlay \
     --policy-name AutoDepositScheduleDeploy \
     --policy-document file://ops/auto-deposit-schedule/staging-deploy-policy.json
   ```

   Each statement is scoped to this stack (`stack/checksops-staging-auto-deposit-schedule/*`),
   this IAM role (`role/checksops-staging-auto-deposit-schedule`; PassRole only to
   `scheduler.amazonaws.com`) or this schedule
   (`schedule/default/checksops-staging-auto-deposit`). There is no delete right. Until it is
   attached, inspect fails with `AccessDenied` and nothing changes. Rollback:

   ```bash
   aws iam delete-role-policy \
     --role-name ChecksOpsGitHubStagingLambdaOverlay \
     --policy-name AutoDepositScheduleDeploy
   ```
3. **This stack.** Inspect through `.github/workflows/guarded-staging-auto-deposit-schedule.yml`
   (`mode: inspect`). It checks the template bytes (`aws/staging/auto-deposit-schedule.yaml`,
   sha256 `a76252006bbc7d992040a9dbba1b81ee28d25e2b5a0b65d28c491d495bee8c57`, pinned in
   `scripts/deployment-guard/staging-auto-deposit-schedule.mjs`) and reads the stack, the IAM
   role, the schedule and `checksops-staging-api`. `ABSENT` means create may proceed. Then
   `mode: create` with `approved_commit` = main, `expected_snapshot_sha256` from the inspect,
   `actor_application_user_id` (the platform-owner id), `tenant_ids` (1 to 25 lower-case
   UUIDs, comma-separated, no spaces) and `approval_phrase` exactly the owner's words for this
   run:

   `CREATE AUTO DEPOSIT SCHEDULE IN STAGING`

   The dry-run schedule's phrase (the same words with `DRY RUN` in them) is refused here, and
   this phrase is refused by the dry-run workflow: each compares the whole string.

   The preflight (`scripts/deployment-guard/github-staging-auto-deposit-schedule.mjs`,
   read-only) takes the `staging-auto-deposit-schedule` lease and issues a KMS-signed receipt
   binding the whole snapshot, the pinned template sha256, the actor id and the tenant ids. The
   writer sends one `CreateStack` with exactly the pinned bytes, `CAPABILITY_NAMED_IAM`, the
   two parameters `ActorApplicationUserId` and `TenantIds` and `OnFailure=DO_NOTHING`, waits
   for `CREATE_COMPLETE`, never retries and never deletes. The verify step re-reads everything:
   `ENABLED`, the default cron in `America/New_York`, target `checksops-staging-api`, the
   exact input with this actor and these tenants in the order given, and nothing else moved.
   Record PR after.
4. **The flag**: `AWS_AUTO_DEPOSIT_ENABLED=true` on `checksops-staging-api`, through the
   guarded Lambda configuration path, as its own plan and approval. It is not part of this
   change and this runbook does not read it: confirm its live value before relying on a run.
   From the next run on, the job deposits every check that meets the conditions above. The
   staging acceptance is one check taken through it on purpose: an opted-in company, a member's
   code for that check, then the run's answer and the sandbox deposit it names.

## Pause, resume, change, remove

To pause, run the workflow with `mode: set-state`, `schedule_state: DISABLED` and the owner's
words `PAUSE AUTO DEPOSIT SCHEDULE IN STAGING`; to resume, `schedule_state: ENABLED` and
`RESUME AUTO DEPOSIT SCHEDULE IN STAGING`, each after a fresh inspect. The writer sends one
`UpdateStack` with `UsePreviousTemplate` that changes only `ScheduleState`; the actor id, the
tenant ids and the cron expression keep their previous values, and `set-state` refuses an
`actor_application_user_id` or `tenant_ids` input.

A pause through the workflow needs an inspect run first, so it takes minutes. When a deposit
must not go out in the next run, set the flag off as well; a run already in progress is not
interrupted by either.

The workflow cannot change the actor id, the tenant ids or the cron expression of a live
stack, and it cannot delete a stack: a different company list is a separate operator step
(removing the stack) followed by a new create, each with its own approval. Each Lambda code or
configuration change moves the function's RevisionId, which is part of the snapshot, so every
change starts from a fresh inspect.

## Not verified by this change

Nothing was created or invoked, and no flag, IAM policy or Lambda was changed. The template was
not run through `cfn-lint` and was not validated by CloudFormation itself: the `TenantIds`
`CommaDelimitedList` joined into the input by `!Sub` / `!Join`, the cron expressions and the
time zone were not read back from a live schedule, and the value `DescribeStacks` returns for
`TenantIds` is assumed to be the comma-separated string that was sent. The job's behaviour is
covered by `aws/tests/auto-deposit.test.mjs`, not by a live run; which submit path staging
takes depends on the function's live execution flags, which this change does not read.
