# Phone notification sender schedule (production)

Once a minute, EventBridge Scheduler invokes `checksops-production-prep-api` directly with
job `push-send` (`aws/functions/api/push-sender.mjs`). The job claims due rows of
`public.push_outbox` (SQL 176), sends one APNs request per registered iOS phone of each
row's audience (everyone in the company except the actor) and removes tokens Apple reports
dead. It moves no money and writes nothing but the outbox and dead push tokens. A row not
finished (a crash) is reclaimed after 5 minutes, at most 3 attempts, and nothing older than
a day is sent.

Definition: `aws/production/push-send-schedule.yaml` (stack
`checksops-production-push-send-schedule`: one IAM role,
`checksops-production-push-send-schedule`, that may only call `lambda:InvokeFunction` on the
prep Lambda, and one `AWS::Scheduler::Schedule`, `checksops-production-push-send`,
`rate(1 minute)`, no retry, events older than 60 seconds dropped). The direct invoke is
IAM-authorized, so there is no shared secret. `index.mjs` hands `/scheduled/push-send` to
the sender only for the event `isPushSendInvocation` accepts, which an HTTP request cannot
produce (API Gateway builds `version`, `routeKey`, `headers` and `requestContext.apiId`
itself). The event carries no actor and no limit.

## Order (each step is its own owner approval)

1. Done before this schedule: the sender code is live in production (twelfth rebuild, apply
   run 47216240312, #2167); SQL 176 is applied in production (2026-12-03); the execution
   role reads `checksops/production/apns` (inline policy `PushApnsProductionSecretRead`);
   `AWS_PUSH_SENDER_ENABLED=true` and `AWS_PUSH_APNS_ENVIRONMENT=production` are set
   (config apply run 47245047934, recorded by #2173). Until a schedule invokes `push-send`,
   nothing is sent.
2. **One-time IAM prerequisite (owner-approved, manual).** The deploy role
   `ChecksOpsGitHubProductionLambdaOverlay` has no CloudFormation, IAM or Scheduler rights
   for this stack. The owner attaches
   `aws/production-lambda-overlay/policies/push-send-schedule-policy.json` once, as its own
   inline policy named `PushSendScheduleDeploy` (the role's main policy does not change):

   ```bash
   aws iam put-role-policy \
     --role-name ChecksOpsGitHubProductionLambdaOverlay \
     --policy-name PushSendScheduleDeploy \
     --policy-document file://aws/production-lambda-overlay/policies/push-send-schedule-policy.json
   ```

   Each statement is scoped to this stack (`stack/checksops-production-push-send-schedule/*`),
   this IAM role (`role/checksops-production-push-send-schedule`; PassRole only to
   `scheduler.amazonaws.com`) or this schedule (`schedule/default/checksops-production-push-send`).
   There is no delete right. Until it is attached, inspect fails with `AccessDenied` and
   nothing changes. After the create, the create-only statements
   (`CreateExactPushSendScheduleStack`, `CreateExactPushSendScheduleRole`) can be removed
   again; pause and resume need only the inspect, update, PassRole and schedule statements.
3. **Inspect** through `.github/workflows/guarded-production-push-send-schedule.yml`
   (`mode: inspect`, production environment). It checks the template bytes against the
   pinned sha256 in `scripts/deployment-guard/production-push-send-schedule.mjs` and reads the
   stack, the IAM role, the schedule and the prep Lambda. `ABSENT` means create may proceed.
   The run summary shows the snapshot SHA-256.
4. **Create** (`mode: create`) with `approved_commit` = main, `expected_snapshot_sha256`
   from the inspect, `staging_acceptance_reference` = the PR that records the production
   configuration (#2173; staging has no APNs secret and cannot deliver, so there is no
   staging schedule), and `approval_phrase` exactly the owner's words for this run:

   `CREATE PUSH SEND SCHEDULE IN PRODUCTION`

   The production environment reviewer approves the job. Preflight:
   `scripts/deployment-guard/github-production-push-send-schedule.mjs` (read-only). It takes
   the `production-push-send-schedule` lease and issues a KMS-signed receipt whose preflight
   fingerprint is the whole snapshot and whose owned components carry the pinned template
   sha256. The writer, `scripts/deployment-guard/production-push-send-schedule.mjs`, is the
   only thing that writes: it re-reads before and immediately before the write, then sends
   one `CreateStack` with exactly the pinned template bytes, `CAPABILITY_NAMED_IAM`, no
   parameters (`ENABLED`, `rate(1 minute)`) and `OnFailure=DO_NOTHING`. It waits for
   `CREATE_COMPLETE`. On any other end state it prints the failed stack events and stops: no
   retry, no delete. A failed create is reported to the owner, and cleaning it up is a
   separate approved step.
5. **Verify.** The workflow's verify step re-reads everything: the stack is
   `CREATE_COMPLETE` from the pinned template, the schedule exists, `ENABLED`, `rate(1 minute)`,
   its target is exactly `checksops-production-prep-api`, its role is
   `checksops-production-push-send-schedule` (trust: scheduler only, this account; policy:
   invoke the prep Lambda only), its input is exactly the push-send event, and the prep Lambda
   did not move. Then, read-only and by hand: the prep Lambda log shows one `/scheduled/push-send`
   invocation a minute answering `ok`, and a signature, fund, wallet or message event
   produces a push on the other members' iPhones within about a minute (the outbox row ends
   `sent`).
6. **Record PR**: the create run id, the snapshot before and after, and what verify read.

To pause the job, run the same workflow with `mode: set-state`, `schedule_state: DISABLED`
and the owner's words `PAUSE PUSH SEND SCHEDULE IN PRODUCTION`; to resume, `schedule_state:
ENABLED` and `RESUME PUSH SEND SCHEDULE IN PRODUCTION` (each after a fresh inspect, with its
snapshot SHA-256). The writer sends one `UpdateStack` with `UsePreviousTemplate` that
changes only `ScheduleState`, and verify requires that nothing else moved. Turning
`AWS_PUSH_SENDER_ENABLED` off (a configuration plan) also stops sending at once: the job
then answers `push_sender_disabled` and claims nothing. To remove the schedule, delete the
stack; the workflow cannot do that (no delete right), so it is a separate operator step. Each
of these is a production change and needs the owner's approval of that run.

## Record: production create, 2026-12-04

- **Inspect**: run [47329881813](https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47329881813)
  (main `d0de9c8c5`), state `ABSENT`, snapshot SHA-256
  `a60f08ce27b5a626f805cf7a637dc454645d028eb31a9efbcec7bf476eef7776`.
- **Create**: run [47330022109](https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47330022109)
  (main `d0de9c8c55456b4e5ed919b21080a86caf3e07e2`, 2026-12-04 11:58–12:00 UTC), owner's words
  `CREATE PUSH SEND SCHEDULE IN PRODUCTION`, staging acceptance reference #2173. Template sha256
  `ffe533951f04c515602a99a3c8ded64b03e8c743a8e406d501929c64b8f64de5`.
- **Verify** (same run): state `VERIFIED`; stack `CREATE_COMPLETE`; schedule `ENABLED`,
  `rate(1 minute)`; prep Lambda revision `76fd8805-c516-4323-9e91-9209b4abafd5` unchanged.
  Snapshot before `a60f08ce…7776`, after
  `d19c5ec1cf4b22ef1ba4452dd2d245e375094edffa4a6330822e6f88c4517cea`.
- **Delivery**: the first read-only push delivery inspect (`ops/production-push-delivery-inspect.md`,
  SSM command `f8016fa3-cc69-43b2-b906-99a61c4ac970`, source `0e2ac0ea3`, 2026-12-04) found every
  queued row `pending` with 0 attempts: the job ran each minute but stopped before claiming,
  because `checksops/production/apns` still held placeholder values. The owner replaced them
  with the real APNs key in the console (new secret version, 2026-12-05 11:46:39 UTC); nothing
  else changed. A queued message notification then reached the owner's iPhone (owner
  confirmation, 2026-12-05). Rows older than a day before the fix expired unsent, by design.
