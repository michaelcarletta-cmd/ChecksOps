# Scheduled Check Alt status check (production)

Status, 2026-12-17 (production): created and switched on. Create run 49969212176 made the stack
(`CREATE_COMPLETE`, schedule `ENABLED`, `rate(30 minutes)`); see **Record** at the end of this
runbook. No production deposit had been seen reaching cleared through it when it was recorded.

Every 30 minutes, EventBridge Scheduler invokes `checksops-production-prep-api`
directly with job `checkalt-poll-deposits`. The job refreshes every non-final
Check Alt deposit (`pending_approval`, `submitted`; `CHECKALT_STATUS_REFRESH_STATUSES`)
through the same read-only reconcile as Poll Now. That reconcile uses the
status-read fetch guard, which allows authenticate, `/deposit/item`,
`/deposit/history` and `getUserAccountInformation` and refuses
`/deposit/process`, `/deposit/approve` and `/useraccount/register`. The job
never inserts a deposit and moves no money.

Definition: `aws/production/checkalt-status-reconcile-schedule.yaml` (stack
`checksops-production-checkalt-status-schedule`: one IAM role that may only
call `lambda:InvokeFunction` on the prep Lambda, and one
`AWS::Scheduler::Schedule`). The direct invoke is IAM-authorized, so there
is no shared secret and the Lambda environment does not change.
`scheduled.mjs` accepts this event shape only for `checkalt-poll-deposits`.
An HTTP request cannot produce it, because API Gateway builds `version`,
`routeKey`, `headers` and `requestContext.apiId` itself.

## Why the job needs an actor

Every `checkalt_deposits` read and write runs under row security as
`checksops`, and that requires `request.app_user_id`. The job runs as the
platform-owner `application_user_id` given in the stack parameter
`ActorApplicationUserId`. It checks `public.is_platform_owner()` and refuses
to call Check Alt if that check is false. Like Poll Now, it binds the same
financial GUCs that approve uses (production holds are lifted). Without them,
`aws_checkalt_production_config()` (SQL 65) raises 42501, aborts the
transaction, and the API returns 503 `checkalt_config_unreadable`. Each row is
refreshed in its own savepoint.

## Order (each step is its own owner approval)

1. The Lambda members of this PR are live in staging and accepted there.
2. The Lambda members are live in production, in order, through
   `guarded-production-lambda-overlay.yml`:
   `providers/production/checkalt-poll.mjs`, then
   `providers/production/checkalt-status-reconcile.mjs`, then `scheduled.mjs`.
   Each apply needs `DEPLOY <member> TO PRODUCTION`.
3. Poll Now works in production. The owner presses it once on the
   "Waiting in Check Alt" tab and the toast shows a per-deposit result.
4. Create the schedule through the guarded workflow
   `.github/workflows/guarded-production-checkalt-schedule.yml` (production
   environment, role `ChecksOpsGitHubProductionLambdaOverlay`). Preflight:
   `scripts/deployment-guard/github-production-checkalt-schedule.mjs` (read-only).
   Writer, the only thing that writes:
   `scripts/deployment-guard/production-checkalt-schedule.mjs`.

   **One-time IAM prerequisite (owner-approved, manual, not done by the PR that
   added the workflow).** The deploy role has no CloudFormation, IAM or
   Scheduler rights until an operator attaches the statements checked in at
   `aws/production-lambda-overlay/policies/permissions-policy.json` (Sids
   `InspectExactCheckAltStatusScheduleStack`,
   `CreateExactCheckAltStatusScheduleStack`,
   `UpdateExactCheckAltStatusScheduleStack`,
   `InspectExactCheckAltStatusScheduleRole`,
   `CreateExactCheckAltStatusScheduleRole`,
   `PassCheckAltStatusScheduleRoleToSchedulerOnly`,
   `InspectExactCheckAltStatusSchedule`,
   `CreateUpdateExactCheckAltStatusSchedule`) to the live role, once. Each is
   scoped to this stack (`stack/checksops-production-checkalt-status-schedule/*`),
   this IAM role (`role/checksops-production-checkalt-status-schedule`; PassRole
   only to `scheduler.amazonaws.com`) or this schedule
   (`schedule/default/checksops-production-checkalt-status-reconcile`). There is
   no delete right. Until they are attached, inspect fails with
   `AccessDenied` and nothing changes. Done 2026-12-17: the statements are
   attached as the customer-managed policy
   `ChecksOpsProductionCheckAltStatusScheduleDeploy` (see **Record**).
   After the create, the create-only statements
   (`CreateExactCheckAltStatusScheduleStack`,
   `CreateExactCheckAltStatusScheduleRole`) can be detached again; pause and
   resume need only the inspect, update, PassRole and schedule statements.

   a. **Inspect** (`mode: inspect`). It checks the template bytes against the
      pinned sha256
      (`4db5dd4f1e9abf120db92dedb8e3213ddc4960a21bb96d5aa6c19d3a478a5845`,
      main `bd9fe944b`) and reads the stack, the IAM role, the schedule and the
      prep Lambda. `ABSENT` means create may proceed. The run summary shows the
      snapshot SHA-256.
   b. **Create** (`mode: create`) with `approved_commit` = main,
      `expected_snapshot_sha256` from the inspect,
      `actor_application_user_id` = the platform-owner `application_user_id`
      (lower-case UUID, the template's `AllowedPattern`),
      `staging_acceptance_reference` = the run or PR URL that records step 1,
      and `approval_phrase` exactly the owner's words for this run:

      `CREATE CHECKALT STATUS SCHEDULE IN PRODUCTION`

      The production environment reviewer approves the job. It takes the
      `production-checkalt-status-schedule` lease, issues a KMS-signed receipt
      whose preflight fingerprint is the whole snapshot and whose owned
      components carry the actor id, re-reads before and immediately before the
      write, then sends one `CreateStack` with exactly the pinned template bytes,
      `CAPABILITY_NAMED_IAM`, `ActorApplicationUserId` and every other
      parameter at its default (`ENABLED`, `rate(30 minutes)`), with
      `OnFailure=DO_NOTHING`. It waits for `CREATE_COMPLETE`. On any other end
      state it prints the failed stack events and stops: no retry, no delete.
      A failed create is reported to the owner, and cleaning it up is a
      separate approved step.

   Fallback, only if the workflow cannot be used and the owner approves an
   operator run with the same words:

   ```bash
   aws cloudformation create-stack \
     --region us-east-1 \
     --stack-name checksops-production-checkalt-status-schedule \
     --template-body file://aws/production/checkalt-status-reconcile-schedule.yaml \
     --capabilities CAPABILITY_NAMED_IAM \
     --parameters ParameterKey=ActorApplicationUserId,ParameterValue=<platform-owner application_user_id>
   ```

   Use the template from main at the merged commit. Do not edit it in place.
5. Verify. The workflow's verify step re-reads everything: the stack is
   `CREATE_COMPLETE` from the pinned template, the schedule
   `checksops-production-checkalt-status-reconcile` exists and is `ENABLED`,
   its target is exactly `checksops-production-prep-api`, its role is
   `checksops-production-checkalt-status-schedule` (trust: scheduler only;
   policy: invoke the prep Lambda only), its input actor is the given id, and
   the prep Lambda did not move. Then, read-only and by hand: after the next
   run, the prep Lambda log has one invocation with no `/deposit/process` or
   `/deposit/approve` call. `checkalt_deposits.last_polled_at` moves for the
   non-final rows, and a still-unresolved row carries
   `last_status_payload.last_reconcile_unresolved` (key names and counts
   only).

To pause the job, run the same workflow with `mode: set-state`,
`schedule_state: DISABLED` and the owner's words
`PAUSE CHECKALT STATUS SCHEDULE IN PRODUCTION`; to resume, `schedule_state:
ENABLED` and `RESUME CHECKALT STATUS SCHEDULE IN PRODUCTION` (each after a
fresh inspect, with its snapshot SHA-256). The writer sends one `UpdateStack`
with `UsePreviousTemplate` that changes only `ScheduleState` (the other
parameters keep their previous values), and verify requires that nothing else
moved. To remove the schedule, delete the stack; the workflow cannot do that
(no delete right), so it is a separate operator step. Each of these is a
production change and needs the owner's approval of that run.

## Record

**Production: created and switched on, 2026-12-17.** Steps 1 to 5 are done. No production
deposit had been seen reaching cleared through the job when this was recorded.

- **Lambda members (steps 1 and 2).** Staging acceptance for the create is the staging full-package
  rebuild run https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49846230950, which has
  these members live in staging.
- **Poll Now (step 3), 2026-12-17.** The owner pressed Poll Now in production before the create. It
  logged one `checkalt_reconcile_unresolved` for the one waiting deposit: the item lookup returned
  404, the history returned 200 with 65 rows, of which the capped 50 were read, with 0 matches.
  Check Alt's history rows carry no `depositDate` field. The deposit id is committed nowhere.
- **IAM (the one-time prerequisite of step 4), done 2026-12-17.** On the owner's words
  "Yes, add the permissions", the customer-managed policy
  `arn:aws:iam::806168576068:policy/ChecksOpsProductionCheckAltStatusScheduleDeploy` (version v1)
  was created with exactly the eight statements `InspectExactCheckAltStatusScheduleStack`,
  `CreateExactCheckAltStatusScheduleStack`, `UpdateExactCheckAltStatusScheduleStack`,
  `InspectExactCheckAltStatusScheduleRole`, `CreateExactCheckAltStatusScheduleRole`,
  `PassCheckAltStatusScheduleRoleToSchedulerOnly`, `InspectExactCheckAltStatusSchedule` and
  `CreateUpdateExactCheckAltStatusSchedule`, copied from
  `aws/production-lambda-overlay/policies/permissions-policy.json` on main `67c35fa2`, and attached to
  `ChecksOpsGitHubProductionLambdaOverlay` (the role now holds six managed policies). The compact JSON
  of that document (`{Version, Statement}` with the eight statements in file order) has sha256
  `f0ebfa5ef291ed6448b2032091c2b4c7318bf9c8c1a7057a8e7121f1fc84d790`, re-derived from the file. The
  create-only statements have not been detached.
- **Inspect (step 4a).** Run 49968483376, before the policy, failed with `AccessDenied` on
  `cloudformation:DescribeStacks`; nothing changed. Run 49968829027, after it, read `ABSENT`,
  snapshot `e0a8ad07e3a3371fe6d0e103dfb4a29cc4050a3caeaffad8feecf28f114df9a9`, template
  `4db5dd4f1e9abf120db92dedb8e3213ddc4960a21bb96d5aa6c19d3a478a5845`.
- **Create (step 4b), 2026-12-17.** Run 49969212176 on main
  `67c35fa296f9ac7b4d0ca4dd86d155844b97000d`, `mode: create`, the owner's words
  `CREATE CHECKALT STATUS SCHEDULE IN PRODUCTION`, staging acceptance run 49846230950, actor the
  platform-owner `application_user_id` (given for the run and committed nowhere). It took the
  `production-checkalt-status-schedule` lease (workstream
  `github-production-checkalt-schedule-49969212176`, acquired 03:38:09 UTC), issued the KMS-signed
  receipt, and the writer reported `CREATE_COMPLETE`, schedule `ENABLED`, before fingerprint
  `e0a8ad07e3a3371fe6d0e103dfb4a29cc4050a3caeaffad8feecf28f114df9a9`, after fingerprint
  `99d2ad8b1d72dcba2d4089365b2c7d2c3a973ac44aed58d4e9e1b743e0bb08d2`.
- **Verify (step 5).** The workflow's verify read `VERIFIED`: stack `CREATE_COMPLETE` from the pinned
  template, schedule `ENABLED`, the given actor, snapshot `99d2ad8b…`. A read-back afterwards found
  schedule `checksops-production-checkalt-status-reconcile` `ENABLED`, `rate(30 minutes)`, target
  `checksops-production-prep-api`, input job `checkalt-poll-deposits`, and stack
  `checksops-production-checkalt-status-schedule` `CREATE_COMPLETE`.
- **Not verified.** The log of the first scheduled run was not read when this was recorded, so the
  by-hand checks of step 5 (`last_polled_at` moving, no `/deposit/process` or `/deposit/approve`
  call) are not yet observed. No production deposit has been seen reaching cleared.
