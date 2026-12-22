# Guarded production Lambda overlay

`.github/workflows/guarded-production-lambda-overlay.yml` overlays one accepted
member onto `checksops-production-prep-api` per run, from
`ops/deployment-guard/production-api-overlay-plan.json`.

Each run:

- runs only from `main`, under the GitHub `production` environment (configure a
  required reviewer so every run waits for owner approval);
- refuses members outside the plan and any member whose main bytes are not the
  accepted SHA-256;
- REPLACE: refuses unless the live member is still the reconciled pre-deploy bytes
  and matches the SHA-256 from a prior inspect; ADD: refuses unless absent;
- reports `ALREADY_ACCEPTED` and refuses apply when the live member is already the
  accepted bytes;
- for apply, requires `DEPLOY <member> TO PRODUCTION`, a staging acceptance URL,
  verified SQL prerequisites, and that every module the member imports is live;
- issues a lease and a KMS-signed production receipt; the official overlay writer
  re-checks the production gate, preserves every other ZIP member, then the run
  verifies the live member equals the accepted bytes and smokes
  `https://checksops.com/prep/health` and `/db-health`.

## One-time setup (owner-approved, not done by this PR)

1. KMS key from `policies/kms-key.json` (asymmetric ECC P-256, sign/verify).
2. Role `ChecksOpsGitHubProductionLambdaOverlay` with `policies/trust-policy.json`
   and `policies/permissions-policy.json` (key id filled in), max session 1 hour.
3. GitHub environment `production`: required reviewer (you), prevent self-review
   off only if you are the sole maintainer, **deployment branches limited to
   `main`**, and variables `CHECKSOPS_PRODUCTION_DEPLOY_ROLE_ARN` and
   `CHECKSOPS_PRODUCTION_DEPLOYMENT_GUARD_KMS_KEY_ARN`.

The same role runs `guarded-production-checkalt-schedule.yml` (the Check Alt status schedule
stack). Its CloudFormation, IAM and Scheduler statements (Sids `*CheckAltStatusSchedule*`) are
scoped to that one stack, IAM role and schedule, with PassRole only to `scheduler.amazonaws.com`
and no delete. They were attached to the live role once, with the owner's approval, on 2026-12-17 as
the customer-managed policy `ChecksOpsProductionCheckAltStatusScheduleDeploy`
(`ops/checkalt-status-reconcile-schedule.md`, **Record**). Note that `iam:CreateRole` and
`iam:PutRolePolicy` on that role name let a production-environment job define what the role may
do; only the receipt-gated writer, which sends the pinned template bytes, uses them, and the two
create-only statements can be detached after the stack exists.

It also runs `guarded-production-push-send-schedule.yml` (the phone notification sender stack
`checksops-production-push-send-schedule`). Its statements are not in `permissions-policy.json`:
they are the separate inline policy `policies/push-send-schedule-policy.json` (Sids
`*PushSendSchedule*`), the same shape as the Check Alt schedule's, scoped to that one stack, IAM
role and schedule, PassRole only to `scheduler.amazonaws.com`, no delete. The owner attaches it
once as `PushSendScheduleDeploy` (`ops/push-send-schedule.md`).

It also runs `guarded-production-partner-webhook-send-schedule.yml` (the partner webhook sender stack
`checksops-production-partner-webhook-send-schedule`). Its statements are not in `permissions-policy.json`:
they are the separate inline policy `policies/partner-webhook-send-schedule-policy.json` (Sids
`*PartnerWebhookSendSchedule*`), the same shape as the Check Alt schedule's, scoped to that one stack, IAM
role and schedule, PassRole only to `scheduler.amazonaws.com`, no delete. The owner attaches it
once as `PartnerWebhookSendScheduleDeploy` (`ops/partner-webhook-send-schedule.md`).

It also runs `guarded-production-claimtitan-sync-schedule.yml` (the ClaimTitan note sender stack
`checksops-production-claimtitan-sync-schedule`). Its statements are not in `permissions-policy.json`:
they are the separate policy `policies/claimtitan-sync-schedule-policy.json` (Sids
`*ClaimTitanSyncSchedule*`), the same shape as the partner webhook schedule's, scoped to that one stack,
IAM role and schedule, PassRole only to `scheduler.amazonaws.com`, no delete. The role's inline
policies are at their size limit, so the owner creates it once as the managed policy
`ChecksOpsProductionClaimTitanSyncScheduleDeploy` and attaches it (`ops/claimtitan-sync-schedule.md`).

It also runs `guarded-production-endorsement-reminders-schedule.yml` (the daily endorsement
reminder stack `checksops-production-endorsement-reminders-schedule`). Its statements are not in
`permissions-policy.json`: they are the separate inline policy
`policies/endorsement-reminders-schedule-policy.json` (Sids `*EndorsementRemindersSchedule*`),
the same shape as the partner webhook schedule's, scoped to that one stack, IAM role and schedule,
PassRole only to `scheduler.amazonaws.com`, no delete. The owner attaches it once as
`EndorsementRemindersScheduleDeploy` (`ops/endorsement-reminders-schedule.md`).

It also runs `guarded-production-auto-deposit-dry-run-schedule.yml` (the daily, read-only auto-deposit-dry-run job, stack
`checksops-production-auto-deposit-dry-run-schedule`). Its statements are not in `permissions-policy.json`: they
are the separate customer-managed policy `policies/auto-deposit-dry-run-schedule-policy.json` (Sids
`*AutoDepositDryRunSchedule*`), scoped to that one stack, IAM role and schedule, PassRole only to
`scheduler.amazonaws.com`, no delete. The owner attaches it once as
`ChecksOpsProductionAutoDepositDryRunScheduleDeploy` (`ops/auto-deposit-dry-run-schedule.md`).

It also runs `guarded-production-auto-payout-dry-run-schedule.yml` (the read-only auto-payout-dry-run job, every 30 minutes, stack
`checksops-production-auto-payout-dry-run-schedule`). Its statements are not in `permissions-policy.json`: they
are the separate customer-managed policy `policies/auto-payout-dry-run-schedule-policy.json` (Sids
`*AutoPayoutDryRunSchedule*`), scoped to that one stack, IAM role and schedule, PassRole only to
`scheduler.amazonaws.com`, no delete. The owner attaches it once as
`ChecksOpsProductionAutoPayoutDryRunScheduleDeploy` (`ops/auto-payout-dry-run-schedule.md`).

It also runs `guarded-production-auto-deposit-schedule.yml` (the live auto-deposit job, every 10 minutes; it submits real check deposits through Check Alt in production, stack
`checksops-production-auto-deposit-schedule`). Its statements are not in `permissions-policy.json`: they
are the separate customer-managed policy `policies/auto-deposit-schedule-policy.json` (Sids
`*AutoDepositSchedule*`), scoped to that one stack, IAM role and schedule, PassRole only to
`scheduler.amazonaws.com`, no delete. The owner attaches it once as
`ChecksOpsProductionAutoDepositScheduleDeploy` (`ops/auto-deposit-schedule.md`).

It also runs `guarded-production-auto-payout-schedule.yml` (the live auto-payout job, every 10 minutes at minute 5; it pays the stakeholders of cleared checks through the production Moov send, stack
`checksops-production-auto-payout-schedule`). Its statements are not in `permissions-policy.json`: they
are the separate customer-managed policy `policies/auto-payout-schedule-policy.json` (Sids
`*AutoPayoutSchedule*`), scoped to that one stack, IAM role and schedule, PassRole only to
`scheduler.amazonaws.com`, no delete. The owner attaches it once as
`ChecksOpsProductionAutoPayoutScheduleDeploy` (`ops/auto-payout-schedule.md`).

It also runs `guarded-production-onboarding-keys.yml` (the stack
`checksops-production-onboarding-keys`: the KMS keys for Compliance & Docs uploads and onboarding
PII). Its statements (Sids `*OnboardingKeys*`) give CloudFormation describe/create on that one
stack; `kms:CreateKey` (`Resource "*"`, which KMS requires) only for this account, a symmetric
`ENCRYPT_DECRYPT` key, the request tag `checksops-stack=checksops-production-onboarding-keys`, and
only through CloudFormation (`aws:CalledVia`); key policy, tag, rotation and alias writes only
through CloudFormation, aliases only for the two alias names; key reads only on keys carrying that
tag. No delete, disable, grant or cryptographic right. They are not on the live role until an
operator attaches them once, with the owner's approval (`ops/production-onboarding-keys.md`).

The role trusts `environment:production` only. GitHub's OIDC subject for an
environment job does not include the branch, so the `main`-only deployment branch
rule on the environment is what stops a workflow on another branch from assuming
the role. Do not create the role before that rule is set.

## Plan order and link safety

Apply refuses a member until every earlier plan member is live on its accepted
bytes, and checks ESM links against the live ZIP in both directions (names the new
member imports must be exported live; names live modules import from it must still
be exported). A link failure would otherwise take every route down at load time.

## Rollback

Not automated. Each run's summary records the pre-apply CodeSha256 and RevisionId,
and the plan records each member's pre-deploy SHA-256 (`expected_live_sha256`).
Restoring a member to its pre-deploy bytes is a separate, owner-approved operation;
publishing a Lambda version before the first apply gives a one-step restore point.
