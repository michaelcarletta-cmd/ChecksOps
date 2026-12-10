# Partner webhook signing key: let each environment's API role read one Secrets Manager secret

**Why.** The partner webhook sender (`aws/functions/api/partner-webhook-sender.mjs`, live on staging since rebuild apply
48383258836, switched off) signs every webhook with a per-partner secret derived from one master key per environment,
held only in AWS Secrets Manager:

    checksops/<env>/partner-webhook-signing        JSON {"signing_key": "<at least 32 characters>"}

The owner, 2026-12-09, asked what is next after the staging rebuild and, told it is switching the sender on in staging
beginning with the signing secret: "If that's next then yes".

**This step is the staging secret and its IAM read grant only.** The once-a-minute schedule and the enable flag
(`AWS_PARTNER_WEBHOOK_SENDER_ENABLED`, `AWS_PARTNER_WEBHOOK_ENVIRONMENT`) are separate steps. Until both exist the
sender answers 403 `partner_webhook_sender_disabled` and sends nothing. Production is not touched.

## The secret (created 2026-12-09)

`checksops/staging/partner-webhook-signing` did not exist (`DescribeSecret` `ResourceNotFoundException`). It was created
by the operator session on the owner's go-ahead with one `secretsmanager:GetRandomPassword` (64 characters, no
punctuation) passed straight into one `secretsmanager:CreateSecret`; the value was never returned, printed or read back.

- ARN `arn:aws:secretsmanager:us-east-1:806168576068:secret:checksops/staging/partner-webhook-signing-OakbOZ`
- version `49e8f4c1-e63c-4751-9c12-9e7100f19c4b` (`AWSCURRENT`), created 2026-12-09T21:11:02.375Z
- default `aws/secretsmanager` key (no extra KMS grant); tags `checksops:environment=staging`,
  `checksops:purpose=partner-webhook-signing`

Replacing the key changes every partner's signing secret in staging at once. Do it only on purpose, as a new secret
version, never by deleting the secret.

## The IAM change

**Evidence (read-only, 2026-12-09).** `iam:SimulatePrincipalPolicy` on
`checksops-staging-ApiFunctionRole-7E7XRyLe3nyi` for `GetSecretValue`, `DescribeSecret`, `CreateSecret` and
`PutSecretValue` on the secret's path: `implicitDeny` for all four, and the role has no policy named
`PartnerWebhookSigningSecretRead`. Recorded in `ops/partner-webhook-signing-iam/staging-before-2026-12-09.json` with the
role's 13 inline policy names. `iam:SimulateCustomPolicy` on `staging-after.json`: `GetSecretValue` is `allowed` on this
secret; `PutSecretValue`, `DescribeSecret` and `DeleteSecret` are `implicitDeny` on it; all four are `implicitDeny` on a
production `partner-webhook-signing` secret and on `checksops/staging/providers`.

**The change.** A new inline policy `PartnerWebhookSigningSecretRead` on the staging API role, granting exactly
`secretsmanager:GetSecretValue` on exactly this secret's ARN. No wildcard, no write, no delete, no other secret, no
existing policy edited, nothing else changes (no Lambda, SQL, bucket or key).

| environment | role | secret | policy document |
|---|---|---|---|
| staging | `checksops-staging-ApiFunctionRole-7E7XRyLe3nyi` | `checksops/staging/partner-webhook-signing-OakbOZ` | `ops/partner-webhook-signing-iam/staging-after.json` |

Like `CheckAltTenantFiKeySecrets` (`ops/checkalt-tenant-fi-key-iam.md`), this is a hand-made inline policy: the staging
SAM stack manages only its own `ApiFunctionRolePolicy0`–`5`, and the deploy role cannot change IAM, so the owner applies
it.

## Staging

The owner, as `michael-admin`, from an LF checkout of main after this PR merges. Sign in first if needed
(`aws sso login`, then `aws sts get-caller-identity`). Paste as one block; it stops at the first problem.

```bash
cd /home/carle/ChecksOps && git checkout main && git pull --ff-only && bash -euo pipefail -c '
ROLE=checksops-staging-ApiFunctionRole-7E7XRyLe3nyi
SECRET=arn:aws:secretsmanager:us-east-1:806168576068:secret:checksops/staging/partner-webhook-signing-OakbOZ
if aws iam get-role-policy --role-name "$ROLE" --policy-name PartnerWebhookSigningSecretRead >/dev/null 2>&1; then echo "STOP: PartnerWebhookSigningSecretRead already exists"; exit 1; fi
echo "BEFORE: policy absent"
aws iam put-role-policy --role-name "$ROLE" --policy-name PartnerWebhookSigningSecretRead --policy-document file://ops/partner-webhook-signing-iam/staging-after.json
aws iam get-role-policy --role-name "$ROLE" --policy-name PartnerWebhookSigningSecretRead --query PolicyDocument --output json > /tmp/partner-webhook-live.json
diff <(python3 -m json.tool --sort-keys /tmp/partner-webhook-live.json) <(python3 -m json.tool --sort-keys ops/partner-webhook-signing-iam/staging-after.json)
echo "LIVE MATCHES AFTER"
aws iam simulate-principal-policy --policy-source-arn "$(aws iam get-role --role-name "$ROLE" --query Role.Arn --output text)" --action-names secretsmanager:GetSecretValue secretsmanager:PutSecretValue secretsmanager:DeleteSecret --resource-arns "$SECRET" --query "EvaluationResults[].[EvalActionName,EvalDecision]" --output text'
```

Expected: `BEFORE: policy absent`, `LIVE MATCHES AFTER`, then `GetSecretValue allowed`, `PutSecretValue implicitDeny`,
`DeleteSecret implicitDeny`. Nothing reads the secret until the sender is enabled and scheduled.

**Rollback (staging).**
`aws iam delete-role-policy --role-name checksops-staging-ApiFunctionRole-7E7XRyLe3nyi --policy-name PartnerWebhookSigningSecretRead`

After it is applied, tell Claude: a read-only check re-reads the policy and CloudTrail `PutRolePolicy`, and a record PR
adds the result here.

**Applied (2026-12-09), by the owner from the Ubuntu terminal as `michael-admin`** (owner: "Policy applied").

- CloudTrail `PutRolePolicy` on `checksops-staging-ApiFunctionRole-7E7XRyLe3nyi`, policy
  `PartnerWebhookSigningSecretRead`, 2026-12-09T21:26:17Z, user `michael-admin`, event
  `2901c9da-46b6-4f57-a0e2-bc5109503054`, no error. It is the only `PutRolePolicy` since 21:00Z.
- Read-only check afterwards (2026-12-09): `GetRolePolicy` for `PartnerWebhookSigningSecretRead` equalled
  `staging-after.json`; the role's other inline policies are the 13 in `staging-before-2026-12-09.json` (14 in all).
- `SimulatePrincipalPolicy` on the role: `GetSecretValue` `allowed` on this secret; `PutSecretValue`, `DeleteSecret` and
  `DescribeSecret` `implicitDeny` on it; all four `implicitDeny` on a production `partner-webhook-signing` secret.
- The secret is unchanged: one version, `49e8f4c1-e63c-4751-9c12-9e7100f19c4b` (`AWSCURRENT`), and `LastAccessedDate`
  empty, so nothing has read it yet.
- Not verified by this record: the owner's terminal output was not pasted. The sender is still off: no schedule, no
  enable flag.

## Production

The owner, 2026-12-10, after one webhook delivery was proven on staging: "Production signing secret, its read permission,
the enable flag and the schedule, the same four steps we did on staging". The production API function has had the
sender since rebuild apply 48590589163, switched off. **This section is the production secret and its IAM read grant
only.** The enable flag and the schedule are separate steps; until both exist the sender answers 403
`partner_webhook_sender_disabled` and sends nothing.

### The production secret (created 2026-12-10)

`checksops/production/partner-webhook-signing` did not exist (`DescribeSecret` `ResourceNotFoundException`). Asked
"Create the production webhook signing secret `checksops/production/partner-webhook-signing` in AWS Secrets Manager?",
the owner said "Create production secret". It was created by the operator session the same way as staging's: one
`secretsmanager:GetRandomPassword` (64 characters, no punctuation) passed straight into one
`secretsmanager:CreateSecret`; the value was never returned, printed or read back.

- ARN `arn:aws:secretsmanager:us-east-1:806168576068:secret:checksops/production/partner-webhook-signing-ZQgfjp`
- version `df023407-dc09-4f57-95c6-5c0b349d007c` (`AWSCURRENT`), created 2026-12-10T16:33:09.762Z
- default `aws/secretsmanager` key (no extra KMS grant); tags `checksops:environment=production`,
  `checksops:purpose=partner-webhook-signing`

Replacing the key changes every partner's signing secret in production at once. Do it only on purpose, as a new secret
version, never by deleting the secret.

### The production IAM change

**Evidence (read-only, 2026-12-10).** `iam:SimulatePrincipalPolicy` on `checksops-production-api-execution` for
`GetSecretValue`, `DescribeSecret`, `CreateSecret` and `PutSecretValue` on the secret's path: `implicitDeny` for all
four, and the role has no policy named `PartnerWebhookSigningSecretRead`. Recorded in
`ops/partner-webhook-signing-iam/production-before-2026-12-10.json` with the role's 8 inline policy names.
`iam:SimulateCustomPolicy` on `production-after.json`: `GetSecretValue` is `allowed` on this secret; `PutSecretValue`,
`DescribeSecret` and `DeleteSecret` are `implicitDeny` on it; all four are `implicitDeny` on the staging
`partner-webhook-signing` secret and on a `checksops/production/providers` secret.

**The change.** A new inline policy `PartnerWebhookSigningSecretRead` on the production API role, granting exactly
`secretsmanager:GetSecretValue` on exactly this secret's ARN. No wildcard, no write, no delete, no other secret, no
existing policy edited, nothing else changes (no Lambda, SQL, bucket or key).

| environment | role | secret | policy document |
|---|---|---|---|
| production | `checksops-production-api-execution` | `checksops/production/partner-webhook-signing-ZQgfjp` | `ops/partner-webhook-signing-iam/production-after.json` |

### Apply (production)

The owner, as `michael-admin`, from an LF checkout of main after this PR merges. Sign in first if needed
(`aws sso login`, then `aws sts get-caller-identity`). Paste as one block; it stops at the first problem.

```bash
cd /home/carle/ChecksOps && git checkout main && git pull --ff-only && bash -euo pipefail -c '
ROLE=checksops-production-api-execution
SECRET=arn:aws:secretsmanager:us-east-1:806168576068:secret:checksops/production/partner-webhook-signing-ZQgfjp
if aws iam get-role-policy --role-name "$ROLE" --policy-name PartnerWebhookSigningSecretRead >/dev/null 2>&1; then echo "STOP: PartnerWebhookSigningSecretRead already exists"; exit 1; fi
echo "BEFORE: policy absent"
aws iam put-role-policy --role-name "$ROLE" --policy-name PartnerWebhookSigningSecretRead --policy-document file://ops/partner-webhook-signing-iam/production-after.json
aws iam get-role-policy --role-name "$ROLE" --policy-name PartnerWebhookSigningSecretRead --query PolicyDocument --output json > /tmp/partner-webhook-live.json
diff <(python3 -m json.tool --sort-keys /tmp/partner-webhook-live.json) <(python3 -m json.tool --sort-keys ops/partner-webhook-signing-iam/production-after.json)
echo "LIVE MATCHES AFTER"
aws iam simulate-principal-policy --policy-source-arn "$(aws iam get-role --role-name "$ROLE" --query Role.Arn --output text)" --action-names secretsmanager:GetSecretValue secretsmanager:PutSecretValue secretsmanager:DeleteSecret --resource-arns "$SECRET" --query "EvaluationResults[].[EvalActionName,EvalDecision]" --output text'
```

Expected: `BEFORE: policy absent`, `LIVE MATCHES AFTER`, then `GetSecretValue allowed`, `PutSecretValue implicitDeny`,
`DeleteSecret implicitDeny`. Nothing reads the secret until the sender is enabled and scheduled.

**Rollback (production).**
`aws iam delete-role-policy --role-name checksops-production-api-execution --policy-name PartnerWebhookSigningSecretRead`

After it is applied, tell Claude: a read-only check re-reads the policy and CloudTrail `PutRolePolicy`, and a record PR
adds the result here.

**Applied in production (2026-12-10), by the owner from the Ubuntu terminal as `michael-admin`** (owner: "Policy
applied").

- CloudTrail `PutRolePolicy` on `checksops-production-api-execution`, policy `PartnerWebhookSigningSecretRead`,
  2026-12-10T16:47:40Z, user `michael-admin`, event `746273f7-3558-49e4-a608-2e0e3018fdac`, no error. It is the only
  `PutRolePolicy` since 16:00Z.
- Read-only check afterwards (2026-12-10): `GetRolePolicy` for `PartnerWebhookSigningSecretRead` equalled
  `production-after.json`; the role's other inline policies are the 8 in `production-before-2026-12-10.json` (9 in all).
- `SimulatePrincipalPolicy` on the role: `GetSecretValue` `allowed` on this secret; `PutSecretValue`, `DeleteSecret` and
  `DescribeSecret` `implicitDeny` on it; all four `implicitDeny` on the staging `partner-webhook-signing` secret.
- The secret is unchanged: one version, `df023407-dc09-4f57-95c6-5c0b349d007c` (`AWSCURRENT`), and `LastAccessedDate`
  empty, so nothing has read it yet.
- Not verified by this record: the owner's terminal output was not pasted. The sender is still off in production: no
  enable flag, no schedule.
