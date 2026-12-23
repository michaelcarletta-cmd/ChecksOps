# Partner webhook sender schedule

Once a minute, EventBridge Scheduler invokes `checksops-staging-api` directly with job
`partner-webhook-send` (`aws/functions/api/partner-webhook-sender.mjs`). The job claims the
due rows of `public.partner_api_events` (SQL 187) and sends one signed HTTPS POST per event
to its connection's webhook address; an event whose connection has no address is closed as
`no_endpoint`. It moves no money and writes nothing but the delivery state of those events.
An undelivered event is retried on SQL 187's schedule (8 attempts, then `failed`), and an
event claimed and not finished (a crash) is claimed again after 5 minutes.

Since 2026-12-23 (code only, not deployed) the same job also sends the alerts partners turned on themselves
(`POST /partner/v1/hooks`, SQL 209): the due rows of `public.partner_api_hook_deliveries`, a batch
after each batch of events, on the same retry schedule. An address that answers 410 is removed.
Where SQL 209 is not applied it finds no alert queue and runs as before. The schedule does not change.

Definition: `aws/staging/partner-webhook-send-schedule.yaml` (stack
`checksops-staging-partner-webhook-send-schedule`: one IAM role,
`checksops-staging-partner-webhook-send-schedule`, that may only call `lambda:InvokeFunction`
on the staging API Lambda, and one `AWS::Scheduler::Schedule`,
`checksops-staging-partner-webhook-send`, `rate(1 minute)`, no retry, events older than 60
seconds dropped). The direct invoke is IAM-authorized, so there is no shared secret.
`index.mjs` hands `/scheduled/partner-webhook-send` to the sender only for the event
`isPartnerWebhookSendInvocation` accepts, which an HTTP request cannot produce (API Gateway
builds `version`, `routeKey`, `headers` and `requestContext.apiId` itself). The event carries
no actor and no limit.

## Order (each step is its own owner approval)

1. Done before this schedule: the sender code is live in staging (sixteenth rebuild, apply
   run 48383258836, #2316); SQL 187 is applied in staging; the signing secret
   `checksops/staging/partner-webhook-signing` exists and the staging API role reads it
   (inline policy `PartnerWebhookSigningSecretRead`, `ops/partner-webhook-signing-iam.md`);
   `AWS_PARTNER_WEBHOOK_SENDER_ENABLED=true` and `AWS_PARTNER_WEBHOOK_ENVIRONMENT=staging` are
   set (config apply run 48415859001, recorded by #2321). One invocation by hand with this
   event plus `limit: 1` (2026-12-09, owner-approved) answered 200, `ok`, `claimed: 0`. Until
   a schedule invokes `partner-webhook-send`, nothing is sent.
2. **One-time IAM prerequisite (owner-approved, manual).** The staging deploy role
   `ChecksOpsGitHubStagingLambdaOverlay` has no CloudFormation, IAM or Scheduler rights (its
   one inline policy, `ChecksOpsGitHubStagingLambdaOverlayLeastPrivilege`, reads and updates
   the staging API Lambda and signs receipts). The owner attaches
   `ops/partner-webhook-send-schedule/staging-deploy-policy.json` once, as its own inline
   policy named `PartnerWebhookSendScheduleDeploy` (the existing policy does not change):

   ```bash
   aws iam put-role-policy \
     --role-name ChecksOpsGitHubStagingLambdaOverlay \
     --policy-name PartnerWebhookSendScheduleDeploy \
     --policy-document file://ops/partner-webhook-send-schedule/staging-deploy-policy.json
   ```

   Each statement is scoped to this stack
   (`stack/checksops-staging-partner-webhook-send-schedule/*`), this IAM role
   (`role/checksops-staging-partner-webhook-send-schedule`; PassRole only to
   `scheduler.amazonaws.com`) or this schedule
   (`schedule/default/checksops-staging-partner-webhook-send`). There is no delete right.
   Until it is attached, inspect fails with `AccessDenied` and nothing changes. After the
   create, the create-only statements (`CreateExactPartnerWebhookSendScheduleStack`,
   `CreateExactPartnerWebhookSendScheduleRole`) can be removed again; pause and resume need
   only the inspect, update, PassRole and schedule statements. Rollback:

   ```bash
   aws iam delete-role-policy \
     --role-name ChecksOpsGitHubStagingLambdaOverlay \
     --policy-name PartnerWebhookSendScheduleDeploy
   ```
3. **Inspect** through `.github/workflows/guarded-staging-partner-webhook-send-schedule.yml`
   (`mode: inspect`, staging environment). It checks the template bytes against the pinned
   sha256 in `scripts/deployment-guard/staging-partner-webhook-send-schedule.mjs` and reads
   the stack, the IAM role, the schedule and the staging API Lambda. `ABSENT` means create
   may proceed. The run summary shows the snapshot SHA-256.
4. **Create** (`mode: create`) with `approved_commit` = main, `expected_snapshot_sha256` from
   the inspect, and `approval_phrase` exactly the owner's words for this run:

   `CREATE PARTNER WEBHOOK SCHEDULE IN STAGING`

   Preflight: `scripts/deployment-guard/github-staging-partner-webhook-send-schedule.mjs`
   (read-only). It takes the `staging-partner-webhook-send-schedule` lease and issues a
   KMS-signed receipt whose preflight fingerprint is the whole snapshot and whose owned
   components carry the pinned template sha256. The writer,
   `scripts/deployment-guard/staging-partner-webhook-send-schedule.mjs`, is the only thing
   that writes: it re-reads before and immediately before the write, then sends one
   `CreateStack` with exactly the pinned template bytes, `CAPABILITY_NAMED_IAM`, no
   parameters (`ENABLED`, `rate(1 minute)`) and `OnFailure=DO_NOTHING`. It waits for
   `CREATE_COMPLETE`. On any other end state it prints the failed stack events and stops: no
   retry, no delete. A failed create is reported to the owner, and cleaning it up is a
   separate approved step.
5. **Verify.** The workflow's verify step re-reads everything: the stack is `CREATE_COMPLETE`
   from the pinned template, the schedule exists, `ENABLED`, `rate(1 minute)`, its target is
   exactly `checksops-staging-api`, its role is
   `checksops-staging-partner-webhook-send-schedule` (trust: scheduler only, this account;
   policy: invoke the staging API Lambda only), its input is exactly the partner-webhook-send
   event, and the staging API Lambda did not move. Then, read-only: the function's
   invocation count shows about one more call a minute.
6. **Record PR**: the create run id, the snapshot before and after, and what verify read.

To pause the job, run the same workflow with `mode: set-state`, `schedule_state: DISABLED`
and the owner's words `PAUSE PARTNER WEBHOOK SCHEDULE IN STAGING`; to resume,
`schedule_state: ENABLED` and `RESUME PARTNER WEBHOOK SCHEDULE IN STAGING` (each after a
fresh inspect, with its snapshot SHA-256). The writer sends one `UpdateStack` with
`UsePreviousTemplate` that changes only `ScheduleState`, and verify requires that nothing
else moved. Turning `AWS_PARTNER_WEBHOOK_SENDER_ENABLED` off (a configuration plan) also
stops sending at once: the job then answers `partner_webhook_sender_disabled` and claims
nothing. To remove the schedule, delete the stack; the workflow cannot do that (no delete
right), so it is a separate operator step.

Each staging Lambda code or configuration change moves the function's RevisionId, which is
part of the snapshot: a set-state run always starts from a fresh inspect.

## Record: staging create, 2026-12-10

- **Deploy-role policy**: the owner attached `PartnerWebhookSendScheduleDeploy` to
  `ChecksOpsGitHubStagingLambdaOverlay` (CloudTrail `PutRolePolicy` event
  `29df66f5-5d2a-462d-ab1c-4e66528aee8d`, 2026-12-10 13:16:26 UTC, `michael-admin`). Read back
  (`GetRolePolicy`): its eight statements equal
  `ops/partner-webhook-send-schedule/staging-deploy-policy.json`; the role holds that policy and
  `ChecksOpsGitHubStagingLambdaOverlayLeastPrivilege`, nothing else.
- **Inspect**: run [48554651209](https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/48554651209)
  (job 149180505896, main `1d3bd013e`), state `ABSENT`, no problems, `mutation: false`, snapshot
  SHA-256 `4121ed679a88913dacfeb2b943707892b7b5785877001dfac8b3719e13b22c5d`.
- **Create**: run [48555028261](https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/48555028261)
  (job 149181863106, main `1d3bd013e0130f69a8ded78d2f3b919407db0421`, 2026-12-10 13:20 UTC, every
  step success), owner's words `CREATE PARTNER WEBHOOK SCHEDULE IN STAGING`. Template sha256
  `1ca5945848fe9ae8083e410e1d13392b8e2cb815051a7cf07ac7eecfa2c80844`. The writer reported
  `CREATE_COMPLETE`, schedule `ENABLED`.
- **Verify** (same run): state `VERIFIED`; stack `CREATE_COMPLETE`; schedule `ENABLED`,
  `rate(1 minute)`; staging API Lambda revision `af5994aa-e9b7-43c6-82ad-fd8d3c3d872b` unchanged.
  Snapshot before `4121ed67…2c5d`, after
  `f96efffa0152669aee99bf1b678abe172e64e27e68663f859e3f3624a54b4d27`.
- **Read-only after the create** (2026-12-10 13:21–13:24 UTC): `GetSchedule` reads `ENABLED`,
  `rate(1 minute)`, target `checksops-staging-api`, created 13:20:38 UTC; the schedule role's
  inline policy `invoke-staging-api-only` allows `lambda:InvokeFunction` on that function only;
  the function's CloudWatch `Invocations` read 2 at 13:21 and 1 at 13:22 with `Errors` 0 (none
  in the 15 minutes before the create).

## Not verified by this runbook

No webhook has been delivered and no signature has been checked by a receiver: that needs a
queued event on a connection that has a webhook address. What each scheduled run answered was
not read (the function's log was not opened); the invocation and error counts are the evidence.

## Production

The same job in production: EventBridge Scheduler invokes `checksops-production-prep-api`
directly with the same event, once a minute. Definition:
`aws/production/partner-webhook-send-schedule.yaml` (stack
`checksops-production-partner-webhook-send-schedule`: one IAM role,
`checksops-production-partner-webhook-send-schedule`, that may only call
`lambda:InvokeFunction` on the prep Lambda, and one `AWS::Scheduler::Schedule`,
`checksops-production-partner-webhook-send`, `rate(1 minute)`, no retry, events older than 60
seconds dropped). Each step is its own owner approval.

1. Done before this schedule: the sender code is live in production (rebuild apply run
   48590589163, #2331); SQL 187 is applied in production; the signing secret
   `checksops/production/partner-webhook-signing` exists and the production API role reads it
   (inline policy `PartnerWebhookSigningSecretRead`, `ops/partner-webhook-signing-iam.md`,
   #2333); `AWS_PARTNER_WEBHOOK_SENDER_ENABLED=true` and
   `AWS_PARTNER_WEBHOOK_ENVIRONMENT=production` are set (config apply run 48606344958,
   recorded by #2336). The sender has not been invoked in production. Until a schedule
   invokes `partner-webhook-send`, nothing is sent.
2. **One-time IAM prerequisite (owner-approved, manual).** The deploy role
   `ChecksOpsGitHubProductionLambdaOverlay` has no CloudFormation, IAM or Scheduler rights
   for this stack. The owner attaches
   `aws/production-lambda-overlay/policies/partner-webhook-send-schedule-policy.json` once,
   as its own inline policy named `PartnerWebhookSendScheduleDeploy` (the role's main policy
   and its other inline policies do not change):

   ```bash
   aws iam put-role-policy \
     --role-name ChecksOpsGitHubProductionLambdaOverlay \
     --policy-name PartnerWebhookSendScheduleDeploy \
     --policy-document file://aws/production-lambda-overlay/policies/partner-webhook-send-schedule-policy.json
   ```

   Each statement is scoped to this stack
   (`stack/checksops-production-partner-webhook-send-schedule/*`), this IAM role
   (`role/checksops-production-partner-webhook-send-schedule`; PassRole only to
   `scheduler.amazonaws.com`) or this schedule
   (`schedule/default/checksops-production-partner-webhook-send`). There is no delete right.
   Until it is attached, inspect fails with `AccessDenied` and nothing changes. After the
   create, the create-only statements (`CreateExactPartnerWebhookSendScheduleStack`,
   `CreateExactPartnerWebhookSendScheduleRole`) can be removed again. Rollback:

   ```bash
   aws iam delete-role-policy \
     --role-name ChecksOpsGitHubProductionLambdaOverlay \
     --policy-name PartnerWebhookSendScheduleDeploy
   ```
3. **Inspect** through
   `.github/workflows/guarded-production-partner-webhook-send-schedule.yml` (`mode: inspect`,
   production environment). It checks the template bytes against the pinned sha256 in
   `scripts/deployment-guard/production-partner-webhook-send-schedule.mjs` and reads the
   stack, the IAM role, the schedule and the prep Lambda. `ABSENT` means create may proceed.
   The run summary shows the snapshot SHA-256.
4. **Create** (`mode: create`) with `approved_commit` = main, `expected_snapshot_sha256` from
   the inspect, `staging_acceptance_reference` = the staging create run
   (`https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/48555028261`), and
   `approval_phrase` exactly the owner's words for this run:

   `CREATE PARTNER WEBHOOK SCHEDULE IN PRODUCTION`

   Preflight: `scripts/deployment-guard/github-production-partner-webhook-send-schedule.mjs`
   (read-only). It takes the `production-partner-webhook-send-schedule` lease and issues a
   KMS-signed receipt whose preflight fingerprint is the whole snapshot and whose owned
   components carry the pinned template sha256. The writer,
   `scripts/deployment-guard/production-partner-webhook-send-schedule.mjs`, is the only thing
   that writes, behind the production gate: it re-reads before and immediately before the
   write, then sends one `CreateStack` with exactly the pinned template bytes,
   `CAPABILITY_NAMED_IAM`, no parameters (`ENABLED`, `rate(1 minute)`) and
   `OnFailure=DO_NOTHING`. It waits for `CREATE_COMPLETE`. On any other end state it prints
   the failed stack events and stops: no retry, no delete. A failed create is reported to the
   owner, and cleaning it up is a separate approved step.
5. **Verify.** The workflow's verify step re-reads everything: the stack is `CREATE_COMPLETE`
   from the pinned template, the schedule exists, `ENABLED`, `rate(1 minute)`, its target is
   exactly `checksops-production-prep-api`, its role is
   `checksops-production-partner-webhook-send-schedule` (trust: scheduler only, this account;
   policy: invoke the prep Lambda only), its input is exactly the partner-webhook-send event,
   and the prep Lambda did not move. Then, read-only: the schedule and its role read back as
   pinned. The prep Lambda serves all production traffic, so its invocation count does not
   single out this job.
6. **Record PR**: the create run id, the snapshot before and after, and what verify read.

To pause the job, run the same workflow with `mode: set-state`, `schedule_state: DISABLED`
and the owner's words `PAUSE PARTNER WEBHOOK SCHEDULE IN PRODUCTION`; to resume,
`schedule_state: ENABLED` and `RESUME PARTNER WEBHOOK SCHEDULE IN PRODUCTION` (each after a
fresh inspect, with its snapshot SHA-256 and a staging acceptance reference). Turning
`AWS_PARTNER_WEBHOOK_SENDER_ENABLED` off (a configuration plan) also stops sending at once.
The workflow cannot delete the stack. Each of these is a production change and needs the
owner's approval of that run.

## Record: production create, 2026-12-10

- **Deploy-role policy**: the owner attached `PartnerWebhookSendScheduleDeploy` to
  `ChecksOpsGitHubProductionLambdaOverlay` (CloudTrail `PutRolePolicy` event
  `5ed28dfc-71fc-4517-8773-cff44d2457fe`, 2026-12-10 18:37:48 UTC, `michael-admin`). Read back
  (`GetRolePolicy`): its eight statements equal
  `aws/production-lambda-overlay/policies/partner-webhook-send-schedule-policy.json`; the role
  holds that policy, `ChecksOpsGitHubProductionLambdaOverlayLeastPrivilege` and
  `PushSendScheduleDeploy`, nothing else.
- **Inspect**: run [48618573470](https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/48618573470)
  (job 149410267425, main `73c0e895f`), state `ABSENT`, no problems, `mutation: false`, snapshot
  SHA-256 `ade7b4e44e9a38a96f3e74f944a29597f88cf11d69d20eeafb2c35feeede3012`.
- **Create**: run [48619508662](https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/48619508662)
  (job 149413606975, main `c7f5ad5b3edc1dc3b7b1513c9b54e5600a339170`, 2026-12-10 18:43 UTC, every
  step success), owner's words `CREATE PARTNER WEBHOOK SCHEDULE IN PRODUCTION`, staging
  acceptance reference the staging create run 48555028261. Main had moved from `73c0e895f` to
  `c7f5ad5b3` by one frontend PR (#2339); the template, the writer and the workflow were
  unchanged, and the preflight read the same snapshot. Template sha256
  `11596c67f1cdb694960a5547027b317b878b37faa847aba31e07034d0fdd0005`. The writer reported
  `CREATE_COMPLETE`, schedule `ENABLED`.
- **Verify** (same run): state `VERIFIED`; stack `CREATE_COMPLETE`; schedule `ENABLED`,
  `rate(1 minute)`; prep Lambda revision `0cf485ad-ce49-44f5-9eba-180ce41259ff` unchanged.
  Snapshot before `ade7b4e4…3012`, after
  `a88a6c4915a80bfe0a3a4bb46ad5e700943b68ca2b1c97ef7cebf80e5a350690`.
- **Read-only after the create** (2026-12-10 18:44 UTC): `GetSchedule` reads `ENABLED`,
  `rate(1 minute)`, target `checksops-production-prep-api`, input exactly the
  partner-webhook-send event, no retry, created 18:44:00 UTC; the schedule role's inline policy
  `invoke-prep-api-only` allows `lambda:InvokeFunction` on that function only. The function's
  CloudWatch `Invocations` read 5 a minute in its quiet minutes before the create (18:29 to
  18:37, 18:42, 18:43) and 6 at 18:44, 18:45, 18:46 and 18:48 (read at 18:49 UTC), with `Errors`
  0 in every minute from 18:29 to 18:48.

Not verified in production: no webhook has been delivered and no signature has been checked by
a receiver (no production connection has a webhook address yet). What each scheduled run
answered was not read (the function's log was not opened), and the prep Lambda serves all
production traffic, so its invocation count does not single out this job.
