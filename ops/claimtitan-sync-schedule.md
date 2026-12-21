# ClaimTitan sync schedule (staging)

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

This runbook covers staging only. Production gets its own template, writer, policy and phrases in a
later PR, after the staging test with ClaimTitan.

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
