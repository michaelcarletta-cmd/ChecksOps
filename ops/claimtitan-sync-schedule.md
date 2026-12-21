# ClaimTitan sync schedule (staging and production)

Every 5 minutes (design decision B4, `docs/CLAIMTITAN_PHASE_B_NOTES_DESIGN.md`), EventBridge
Scheduler invokes `checksops-staging-api` directly with job `claimtitan-sync`
(`aws/functions/api/claimtitan-sync.mjs`). The job claims the due rows of
`public.claimtitan_note_outbox` (SQL 204), at most 20 per connection, and posts each as a note on
its linked ClaimTitan claim, one request at a time. It moves no money and writes nothing but the
delivery state of those notes and, on a 401 or 404 from ClaimTitan, the connection's
`needs_reconnect` or the link's `stale` mark (SQL 202). A note that is not delivered is retried
on SQL 204's schedule (1, 5 and 30 minutes, then `failed`); a note claimed and not finished (a
crash) is claimed again after 5 minutes. The job stops at `CLAIMTITAN_SYNC_DEADLINE_MS` (18 s), so
one run plus one ClaimTitan request (`CLAIMTITAN_HTTP_TIMEOUT_MS`, 8 s) stays within the API
Lambda's timeout.

The job does nothing unless `AWS_CLAIMTITAN_SYNC_ENABLED` is exactly `true` on the staging API
Lambda: it then claims nothing and the queue is untouched. That flag is **not** part of this
schedule. Setting it is a separate guarded configuration change (`ops/lambda-configuration-change.md`)
with its own approval. Creating the schedule while the flag is off is safe: each run answers
disabled and claims nothing.

Definition: `aws/staging/claimtitan-sync-schedule.yaml` (stack
`checksops-staging-claimtitan-sync-schedule`: one IAM role,
`checksops-staging-claimtitan-sync-schedule`, that may only call `lambda:InvokeFunction` on the
staging API Lambda, and one `AWS::Scheduler::Schedule`, `checksops-staging-claimtitan-sync`,
`rate(5 minutes)` (the only allowed value), no retry, events older than 60 seconds dropped). The
direct invoke is IAM-authorized, so there is no shared secret. `index.mjs` hands
`/scheduled/claimtitan-sync` to the job only for the event `isClaimTitanSyncInvocation` accepts,
which an HTTP request cannot produce. The event carries no actor and no limit. The ClaimTitan token
is read by the job from Secrets Manager per connection and is never in the event, the template, a
log or a result.

The steps below are staging. Production has its own template, writer, policy and phrases: see
**Production** at the end.

## Order (each step is its own owner approval)

1. Done before this schedule: SQL 204 is applied in staging (record PR 2657); the `claimtitan-sync`
   job and its route are live in the staging API (forty-second and forty-third staging rebuilds,
   apply runs 50658634192 and 50686024143). Until a schedule invokes `claimtitan-sync`, no note is
   sent; queued notes wait (SQL 204 sets no age limit).
2. **One-time IAM prerequisite (owner-approved, manual).** The staging deploy role
   `ChecksOpsGitHubStagingLambdaOverlay` has no rights on this stack, role or schedule. The owner
   attaches `ops/claimtitan-sync-schedule/staging-deploy-policy.json` once, as its own inline
   policy named `ClaimTitanSyncScheduleDeploy` (no existing policy changes):

   ```bash
   aws iam put-role-policy \
     --role-name ChecksOpsGitHubStagingLambdaOverlay \
     --policy-name ClaimTitanSyncScheduleDeploy \
     --policy-document file://ops/claimtitan-sync-schedule/staging-deploy-policy.json
   ```

   Each statement is scoped to this stack (`stack/checksops-staging-claimtitan-sync-schedule/*`),
   this IAM role (`role/checksops-staging-claimtitan-sync-schedule`; PassRole only to
   `scheduler.amazonaws.com`) or this schedule (`schedule/default/checksops-staging-claimtitan-sync`).
   There is no delete right. The policy is about 2,000 characters minified; inline policies on one
   role share a 10,240-character limit, so if `put-role-policy` answers `LimitExceeded`, stop and
   report it. Until it is attached, inspect fails with `AccessDenied` and nothing changes. After the
   create, the create-only statements (`CreateExactClaimTitanSyncScheduleStack`,
   `CreateExactClaimTitanSyncScheduleRole`) can be removed again; pause and resume need only the
   inspect, update, PassRole and schedule statements. Rollback:

   ```bash
   aws iam delete-role-policy \
     --role-name ChecksOpsGitHubStagingLambdaOverlay \
     --policy-name ClaimTitanSyncScheduleDeploy
   ```
3. **Inspect** through `.github/workflows/guarded-staging-claimtitan-sync-schedule.yml`
   (`mode: inspect`, staging environment). It checks the template bytes against the pinned sha256
   in `scripts/deployment-guard/staging-claimtitan-sync-schedule.mjs` and reads the stack, the IAM
   role, the schedule and the staging API Lambda. `ABSENT` means create may proceed. The run summary
   shows the snapshot SHA-256.
4. **Create** (`mode: create`) with `approved_commit` = main, `expected_snapshot_sha256` from the
   inspect, and `approval_phrase` exactly the owner's words for this run:

   `CREATE CLAIMTITAN SYNC SCHEDULE IN STAGING`

   Preflight: `scripts/deployment-guard/github-staging-claimtitan-sync-schedule.mjs` (read-only). It
   takes the `staging-claimtitan-sync-schedule` lease and issues a KMS-signed receipt whose
   preflight fingerprint is the whole snapshot and whose owned components carry the pinned template
   sha256. The writer, `scripts/deployment-guard/staging-claimtitan-sync-schedule.mjs`, is the only
   thing that writes: it re-reads before and immediately before the write, then sends one
   `CreateStack` with exactly the pinned template bytes, `CAPABILITY_NAMED_IAM`, no parameters
   (`ENABLED`, `rate(5 minutes)`) and `OnFailure=DO_NOTHING`. It waits for `CREATE_COMPLETE`. On any
   other end state it prints the failed stack events and stops: no retry, no delete. A failed create
   is reported to the owner, and cleaning it up is a separate approved step.
5. **Verify.** The workflow's verify step re-reads everything: the stack is `CREATE_COMPLETE` from
   the pinned template, the schedule exists, `ENABLED`, `rate(5 minutes)`, its target is exactly
   `checksops-staging-api`, its role is `checksops-staging-claimtitan-sync-schedule` (trust:
   scheduler only, this account; policy: invoke the staging API Lambda only), its input is exactly
   the claimtitan-sync event, and the staging API Lambda did not move. Then, read-only: the
   function's invocation count shows about one more call every 5 minutes.
6. **Record PR**: the create run id, the snapshot before and after, and what verify read.
7. **Flag**: `AWS_CLAIMTITAN_SYNC_ENABLED=true` on the staging API Lambda, through the guarded
   configuration change (`ops/lambda-configuration-change.md`), its own plan PR and approval. Then
   the staging test with ClaimTitan's test team.

To pause the job, run the same workflow with `mode: set-state`, `schedule_state: DISABLED` and the
owner's words `PAUSE CLAIMTITAN SYNC SCHEDULE IN STAGING`; to resume, `schedule_state: ENABLED` and
`RESUME CLAIMTITAN SYNC SCHEDULE IN STAGING` (each after a fresh inspect, with its snapshot
SHA-256). The writer sends one `UpdateStack` with `UsePreviousTemplate` that changes only
`ScheduleState`, and verify requires that nothing else moved. Turning `AWS_CLAIMTITAN_SYNC_ENABLED`
off (a configuration plan) also stops sending at once, and so does a company turning its notes
switch off on the ClaimTitan card (its queued notes are then closed `switched_off`). To remove the
schedule, delete the stack; the workflow cannot do that (no delete right), so it is a separate
operator step.

Each staging Lambda code or configuration change moves the function's RevisionId, which is part of
the snapshot: a set-state run always starts from a fresh inspect.

## Record: staging create, 2026-12-21

- **Deploy-role policy**: `put-role-policy` was refused (the role's inline policies are at the
  10,240-character limit, as for the endorsement reminder schedule), and nothing changed. As there,
  the same document was created as the customer-managed policy
  `arn:aws:iam::806168576068:policy/ChecksOpsStagingClaimTitanSyncScheduleDeploy` (version `v1`,
  created 2026-12-21 03:12:45 UTC) and attached by the owner to `ChecksOpsGitHubStagingLambdaOverlay`,
  not as the inline policy step 2 names. Read back (`GetPolicyVersion`, 2026-12-21 11:00 UTC): the
  stored document equals `ops/claimtitan-sync-schedule/staging-deploy-policy.json` (file sha256
  `38e5593023b254f484832b71ca7858413443f70ed686e1a2802b158b763a7568`); attachment count 1. The role
  now holds four managed policies (this one, `ChecksOpsStagingWalletTopupDryRunScheduleDeploy`,
  `ChecksOpsStagingEndorsementRemindersScheduleDeploy`, `ChecksOpsStagingAutoPayoutScheduleDeploy`)
  and five inline ones. Rollback: detach and delete that managed policy.
- **Inspect**: runs 50719569401 and 50719791278 (main `8b31a06`) failed with `AccessDenied` on
  `DescribeStacks` before the policy was attached; nothing changed. Run
  [50720530523](https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50720530523)
  (job 156511474493, main `8b31a06`), state `ABSENT`, no problems, `mutation: false`, snapshot
  SHA-256 `b2bc70d3a72dc228dc9e6da5fcde5d7e34dc68a330275bf857c459d2b9dc043f`.
- **Create**: run [50721329799](https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50721329799)
  (job 156514048291, main `8b31a0665d472359a31d5b49488188c7a87b6d44`, 2026-12-21 03:28 UTC, every
  step success), owner's words `CREATE CLAIMTITAN SYNC SCHEDULE IN STAGING`. Template sha256
  `f5dded400e88a68a6fe412681473399b7839ffa79e7e120b49e9a06bb262a5df`. The writer reported
  `CREATE_COMPLETE`, schedule `ENABLED`.
- **Verify** (same run): state `VERIFIED`; stack `CREATE_COMPLETE`; schedule `ENABLED`,
  `rate(5 minutes)`; staging API Lambda revision `34a8345d-7791-41b4-8fe9-a79cbb1a91df` unchanged.
  Snapshot before `b2bc70d3…043f`, after
  `a3e2c875c1e84a4590d2450b2eb7b7cac083f8e5fbfc8bbbfea9685cbdb4ba7c`.
- **Read-only after the create** (2026-12-21 11:00 UTC): `GetSchedule` reads `ENABLED`,
  `rate(5 minutes)`, created 03:29:01 UTC, target `checksops-staging-api`, role
  `checksops-staging-claimtitan-sync-schedule`, input exactly the claimtitan-sync event. The
  function's CloudWatch `Invocations` for 10:20–10:59 UTC read 1 or 2 a minute (the partner sender
  calls it every minute), with `Errors` 0 in every minute.

- **Flag (step 7)**, 2026-12-21: plan #2671 (read-only inspect 50794042494, merged as `396f550`), fresh
  inspect 50797785590 (`READY`), apply run
  [50798361169](https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50798361169) with the
  owner's words `APPLY API CONFIGURATION TO STAGING`: `VERIFIED`, 56 variables, code unchanged,
  health checks 200, RevisionId `5b69f2bb-07bd-4fbe-9af1-69e1e63bc400` after. Read back afterwards:
  `AWS_CLAIMTITAN_SYNC_ENABLED` is `"true"`, `CHECKSOPS_ENV` is `staging`. Recorded in
  `ops/deployment-guard/lambda-config-plan.json`.

## Not verified by this runbook

Since the flag apply, each scheduled run sends the queued notes of companies that turned notes on,
but no note has been sent to ClaimTitan and seen arriving there yet: that is the staging test with
ClaimTitan's test team. What each scheduled run answered was not read (`index.mjs` returns the job
result to the scheduler and does not log it), and the invocation counts above do not single out
this schedule's calls from the others'; the schedule's own read-back and the error count are the
evidence.

## Production

The same job in production: EventBridge Scheduler invokes `checksops-production-prep-api` directly
with the same event, every 5 minutes. Definition: `aws/production/claimtitan-sync-schedule.yaml`
(stack `checksops-production-claimtitan-sync-schedule`: one IAM role,
`checksops-production-claimtitan-sync-schedule`, that may only call `lambda:InvokeFunction` on the
prep Lambda, and one `AWS::Scheduler::Schedule`, `checksops-production-claimtitan-sync`,
`rate(5 minutes)` (the only allowed value), no retry, events older than 60 seconds dropped). It
differs from the staging template only in those names, the target function and the role policy
name (`invoke-prep-api-only`). Workflow:
`.github/workflows/guarded-production-claimtitan-sync-schedule.yml`; preflight
`scripts/deployment-guard/github-production-claimtitan-sync-schedule.mjs`; writer
`scripts/deployment-guard/production-claimtitan-sync-schedule.mjs` (the staging writer plus the
production gate: the exact phrase and a staging acceptance reference). Each step is its own owner
approval.

1. Done before this schedule: SQL 204 is applied in production (record PR 2657); the
   `claimtitan-sync` job and its route are live in production (twenty-sixth production rebuild,
   apply run 50710323132, plan #2666, record #2667). `AWS_CLAIMTITAN_SYNC_ENABLED` is not set on
   the prep Lambda (no production section of `ops/deployment-guard/lambda-config-plan.json` sets it), so a run answers disabled and claims nothing until step 6. Until a schedule
   invokes `claimtitan-sync`, no note is sent in production.
2. **One-time IAM prerequisite (owner-approved, manual).** The deploy role
   `ChecksOpsGitHubProductionLambdaOverlay` has no CloudFormation, IAM or Scheduler rights for this
   stack. Its inline policies are already at the 10,240-character limit (the endorsement reminder
   and Check Alt schedules met it), so the owner creates
   `aws/production-lambda-overlay/policies/claimtitan-sync-schedule-policy.json` once as the
   customer-managed policy `ChecksOpsProductionClaimTitanSyncScheduleDeploy` and attaches it to the
   role (no existing policy changes):

   ```bash
   aws iam create-policy \
     --policy-name ChecksOpsProductionClaimTitanSyncScheduleDeploy \
     --policy-document file://aws/production-lambda-overlay/policies/claimtitan-sync-schedule-policy.json
   ```

   ```bash
   aws iam attach-role-policy \
     --role-name ChecksOpsGitHubProductionLambdaOverlay \
     --policy-arn arn:aws:iam::806168576068:policy/ChecksOpsProductionClaimTitanSyncScheduleDeploy
   ```

   (If the role has room after all, the same document attached inline as
   `ClaimTitanSyncScheduleDeploy` with `put-role-policy` grants the same.) Each statement is scoped
   to this stack (`stack/checksops-production-claimtitan-sync-schedule/*`), this IAM role
   (`role/checksops-production-claimtitan-sync-schedule`; PassRole only to
   `scheduler.amazonaws.com`) or this schedule
   (`schedule/default/checksops-production-claimtitan-sync`). There is no delete right. A role may
   hold at most 10 managed policies by default; if `attach-role-policy` answers `LimitExceeded`,
   stop and report it. Until it is attached, inspect fails with `AccessDenied` and nothing changes.
   After the create, the create-only statements (`CreateExactClaimTitanSyncScheduleStack`,
   `CreateExactClaimTitanSyncScheduleRole`) can be removed again; pause and resume need only the
   inspect, update, PassRole and schedule statements. Rollback:

   ```bash
   aws iam detach-role-policy \
     --role-name ChecksOpsGitHubProductionLambdaOverlay \
     --policy-arn arn:aws:iam::806168576068:policy/ChecksOpsProductionClaimTitanSyncScheduleDeploy
   ```

   ```bash
   aws iam delete-policy \
     --policy-arn arn:aws:iam::806168576068:policy/ChecksOpsProductionClaimTitanSyncScheduleDeploy
   ```
3. **Inspect** through `.github/workflows/guarded-production-claimtitan-sync-schedule.yml`
   (`mode: inspect`, production environment). It checks the template bytes against the pinned
   sha256 in `scripts/deployment-guard/production-claimtitan-sync-schedule.mjs` and reads the
   stack, the IAM role, the schedule and the prep Lambda. `ABSENT` means create may proceed. The
   run summary shows the snapshot SHA-256.
4. **Create** (`mode: create`) with `approved_commit` = main, `expected_snapshot_sha256` from the
   inspect, `staging_acceptance_reference` = the staging create run
   (`https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50721329799`) or the PR that
   records the staging test, and `approval_phrase` exactly the owner's words for this run:

   `CREATE CLAIMTITAN SYNC SCHEDULE IN PRODUCTION`

   The preflight takes the `production-claimtitan-sync-schedule` lease and issues a KMS-signed
   receipt whose preflight fingerprint is the whole snapshot and whose owned components carry the
   pinned template sha256. The writer is the only thing that writes, behind the production gate: it
   re-reads before and immediately before the write, then sends one `CreateStack` with exactly the
   pinned template bytes, `CAPABILITY_NAMED_IAM`, no parameters (`ENABLED`, `rate(5 minutes)`) and
   `OnFailure=DO_NOTHING`. It waits for `CREATE_COMPLETE`. On any other end state it prints the
   failed stack events and stops: no retry, no delete. A failed create is reported to the owner,
   and cleaning it up is a separate approved step.
5. **Verify** (same run): the stack is `CREATE_COMPLETE` from the pinned template, the schedule
   exists, `ENABLED`, `rate(5 minutes)`, its target is exactly `checksops-production-prep-api`, its
   role is `checksops-production-claimtitan-sync-schedule` (trust: scheduler only, this account;
   policy: invoke the prep Lambda only), its input is exactly the claimtitan-sync event, and the
   prep Lambda did not move. The prep Lambda serves all production traffic, so its invocation
   count does not single out this job. Then the **record PR**: the create run id, the snapshot
   before and after, and what verify read.
6. **Flag**: `AWS_CLAIMTITAN_SYNC_ENABLED=true` on `checksops-production-prep-api`, through the
   guarded production configuration change (`ops/lambda-configuration-change.md`), its own plan PR
   and the owner's words `APPLY API CONFIGURATION TO PRODUCTION`, then its record PR. Only then are
   notes sent, and only for companies that turned notes on in their ClaimTitan card.

To pause the job, run the same workflow with `mode: set-state`, `schedule_state: DISABLED` and the
owner's words `PAUSE CLAIMTITAN SYNC SCHEDULE IN PRODUCTION`; to resume, `schedule_state: ENABLED`
and `RESUME CLAIMTITAN SYNC SCHEDULE IN PRODUCTION` (each after a fresh inspect, with its snapshot
SHA-256 and a staging acceptance reference). Turning `AWS_CLAIMTITAN_SYNC_ENABLED` off (a
configuration plan) also stops sending at once. The workflow cannot delete the stack. Each of these
is a production change and needs the owner's approval of that run.

## Record: production create, 2026-12-21

- **Tooling**: #2678 (merged as `694854e`); the template fix #2679 (merged as `59f29a7`, below).
- **Deploy-role policy (step 2)**: the owner created
  `aws/production-lambda-overlay/policies/claimtitan-sync-schedule-policy.json` (file sha256
  `fb998347150f6f341595f4b7bb9369bbf497842649524630d766b12f45c9effc`) as the customer-managed policy
  `ChecksOpsProductionClaimTitanSyncScheduleDeploy` in the AWS console and attached it to
  `ChecksOpsGitHubProductionLambdaOverlay` (owner: "Attached, run the inspect"). It was not read back
  with `GetPolicyVersion` (the AWS connector's sign-in had expired); the inspect and create runs below,
  which use exactly its rights, are the evidence that it is attached. Rollback: detach and delete that
  managed policy.
- **Inspect**: run [50844545257](https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50844545257)
  (job 156925234381, main `694854e`), state `ABSENT`, no problems, `mutation: false`, snapshot SHA-256
  `b272542b844d740b6e4058a2af56ca0912e005b52111a6d61fcf9cb835aebb9a`, prep Lambda revision
  `9fd28689-704a-4dab-a175-e1371047716e`.
- **First create, refused before anything was created**: run
  [50844894473](https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50844894473) (job
  156926441161, main `694854e`), owner's words `CREATE CLAIMTITAN SYNC SCHEDULE IN PRODUCTION`. Every
  guard step passed; `CreateStack` answered `ValidationError: Template format error: 'Description'
  length is greater than 1024` (the template's Description was 1028 characters; template sha256
  `ac1b3975bd08039344937ce15dd5d86ef139870fb3bc16c0fba9f7b85d11ed1f`). CloudFormation validates
  before it creates a stack: re-inspect
  [50845073428](https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50845073428) (job
  156927071157) read `ABSENT`, no problems, the same snapshot `b272542b…aebb9a` and the same revision.
  Fix: #2679 shortened only the Description (962 characters), pinned the new template sha256
  `70517986441994c5e8fcc2bd04691f09ba836c88190fb32920aca6cbf984133b`, and added
  `aws/tests/cloudformation-description-limit.test.mjs`.
- **Inspect after the fix**: run
  [50849397979](https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50849397979) (job
  156942155126, main `59f29a7`), state `ABSENT`, no problems, `mutation: false`, template sha256
  `70517986…984133b`, snapshot SHA-256
  `6a025e5c5f4cefeaa01c5905145c3d4bde9d4685756cb17e030a6226393e02cd` (the snapshot includes the
  template sha256), revision `9fd28689-704a-4dab-a175-e1371047716e`.
- **Create**: run [50849573769](https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50849573769)
  (job 156942751589, main `59f29a74bd6e4a6d75640466fc83a0ee9eb075ac`, 2026-12-21 16:45–16:46 UTC,
  every step success), owner's words `CREATE CLAIMTITAN SYNC SCHEDULE IN PRODUCTION` given again for
  this run, staging acceptance reference the staging create run
  `https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50721329799`. The writer reported
  `CREATE_COMPLETE`, schedule `ENABLED`.
- **Verify** (same run): state `VERIFIED`; stack `CREATE_COMPLETE`; schedule `ENABLED`,
  `rate(5 minutes)`; prep Lambda revision `9fd28689-704a-4dab-a175-e1371047716e` unchanged. Snapshot
  before `6a025e5c…3e02cd`, after
  `96c0659f8164664f38e8fca4330a99887a25482c1a4aec818c957ce78f64621e`.

- **Flag (step 6)**, 2026-12-21: plan #2681 (read-only inspect 50853652274, merged as `4719756`), fresh
  inspect 50856476220 (`READY`), apply run
  [50856770238](https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50856770238) with the
  owner's words `APPLY API CONFIGURATION TO PRODUCTION` and staging acceptance run 50798361169:
  `VERIFIED`, 62 variables, `AWS_CLAIMTITAN_SYNC_ENABLED` live `"true"`, code unchanged, health checks
  200, RevisionId `0b0c3023-a48c-476e-98d4-a61031428298` after. Recorded in
  `ops/deployment-guard/lambda-config-plan.json`.

Not verified in production: no note has been sent and seen arriving in ClaimTitan yet. Since the flag
apply, each scheduled run sends the queued notes of companies that turned notes on; what each run
answered was not read, and which production companies have a ClaimTitan connection or turned notes
on was not read. The schedule was not read back on its own after the create (no `GetSchedule` and no error count: the AWS
connector's sign-in had expired); the run's verify step is the evidence. The create-only statements
of the managed policy have not been removed.
