# Partner webhook sender schedule (staging)

Once a minute, EventBridge Scheduler invokes `checksops-staging-api` directly with job
`partner-webhook-send` (`aws/functions/api/partner-webhook-sender.mjs`). The job claims the
due rows of `public.partner_api_events` (SQL 187) and sends one signed HTTPS POST per event
to its connection's webhook address; an event whose connection has no address is closed as
`no_endpoint`. It moves no money and writes nothing but the delivery state of those events.
An undelivered event is retried on SQL 187's schedule (8 attempts, then `failed`), and an
event claimed and not finished (a crash) is claimed again after 5 minutes.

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

## Not verified by this runbook

No webhook has been delivered and no signature has been checked by a receiver: that needs a
queued event on a connection that has a webhook address.

## Production: not part of this step

Production has no sender code, signing secret, flag or schedule yet. Each is its own
owner-approved step, with its own template, writer and phrases.
