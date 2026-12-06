# Check Alt tenant FI key: let the API roles keep one Secrets Manager secret per tenant

**Why.** Check Alt gives each tenant its own FI key (owner, 2026-12-05: "Each tenant gets its on FI key, not api
username and password. Tenants are being registered under their FI key it seems. Business unit and business id is
required still", and, asked whether each tenant's registration, deposits, status checks and approvals use that tenant's
FI key with the owner's ssoKey: "Yes, confirmed"). Today the API sends the single platform key `CHECKALT_FI_KEY` from
`checksops/<env>/providers` for every tenant.

An FI key is a Check Alt credential, so it lives only in AWS Secrets Manager: never in the database, a log, a reply or
the website after it is saved. The platform owner enters it on Platform Admin → tenant → Integrations → Check Alt; the
API writes it to one secret per tenant and reads it back for that tenant's Check Alt calls:

    checksops/<env>/checkalt-tenant-fi-key/<tenant_id>

A tenant with no such secret keeps using the platform key (owner, 2026-12-05: "Use platform key").

**This step is IAM only.** The API and website changes are separate PRs, and the API change must not be deployed before
this policy is live in that environment: without it, reading a tenant secret is `AccessDenied`.

**Evidence (read-only, 2026-12-05).** `iam:SimulatePrincipalPolicy` on each role for
`secretsmanager:GetSecretValue`, `DescribeSecret`, `CreateSecret` and `PutSecretValue` on a secret under that
environment's path: `implicitDeny` on both roles, and neither role has a policy named `CheckAltTenantFiKeySecrets`.
Recorded in `ops/checkalt-tenant-fi-key-iam/staging-before-2026-12-05.json` and
`ops/checkalt-tenant-fi-key-iam/production-before-2026-12-05.json` with each role's inline policy names.
`iam:SimulateCustomPolicy` on each `*-after.json`: the four actions are `allowed` on that environment's tenant path, and
`implicitDeny` on the other environment's tenant path and on `checksops/<env>/providers`; `DeleteSecret` is
`implicitDeny` everywhere.

**The change.** A new inline policy `CheckAltTenantFiKeySecrets` on each role, granting exactly
`secretsmanager:CreateSecret`, `DescribeSecret`, `GetSecretValue` and `PutSecretValue` on exactly
`checksops/<env>/checkalt-tenant-fi-key/*` in that environment. No delete, no other secret, no existing policy edited,
nothing else changes (no Lambda, SQL, bucket, key or secret). The secrets use the account's default
`aws/secretsmanager` key, which needs no extra KMS grant.

| environment | role | secret path | policy document |
|---|---|---|---|
| staging | `checksops-staging-ApiFunctionRole-7E7XRyLe3nyi` | `checksops/staging/checkalt-tenant-fi-key/*` | `ops/checkalt-tenant-fi-key-iam/staging-after.json` |
| production | `checksops-production-api-execution` | `checksops/production/checkalt-tenant-fi-key/*` | `ops/checkalt-tenant-fi-key-iam/production-after.json` |

Like `TeamTwoFactorResetCognito` (`ops/team-two-factor-reset-iam.md`), these are hand-made inline policies: the staging
SAM stack manages only its own `ApiFunctionRolePolicy0`–`5`, and the production role is not in a template. The deploy
role cannot change IAM, so the owner applies them.

## Staging (first)

The owner, as `michael-admin`, from an LF checkout of main after this PR merges. Sign in first if needed
(`aws sso login`, then `aws sts get-caller-identity`). Paste as one block; it stops at the first problem.

```bash
cd /home/carle/ChecksOps && git checkout main && git pull --ff-only && bash -euo pipefail -c '
ROLE=checksops-staging-ApiFunctionRole-7E7XRyLe3nyi
SECRET=arn:aws:secretsmanager:us-east-1:806168576068:secret:checksops/staging/checkalt-tenant-fi-key/00000000-0000-0000-0000-000000000000-AbCdEf
if aws iam get-role-policy --role-name "$ROLE" --policy-name CheckAltTenantFiKeySecrets >/dev/null 2>&1; then echo "STOP: CheckAltTenantFiKeySecrets already exists"; exit 1; fi
echo "BEFORE: policy absent"
aws iam put-role-policy --role-name "$ROLE" --policy-name CheckAltTenantFiKeySecrets --policy-document file://ops/checkalt-tenant-fi-key-iam/staging-after.json
aws iam get-role-policy --role-name "$ROLE" --policy-name CheckAltTenantFiKeySecrets --query PolicyDocument --output json > /tmp/fikey-live.json
diff <(python3 -m json.tool --sort-keys /tmp/fikey-live.json) <(python3 -m json.tool --sort-keys ops/checkalt-tenant-fi-key-iam/staging-after.json)
echo "LIVE MATCHES AFTER"
aws iam simulate-principal-policy --policy-source-arn "$(aws iam get-role --role-name "$ROLE" --query Role.Arn --output text)" --action-names secretsmanager:CreateSecret secretsmanager:DescribeSecret secretsmanager:GetSecretValue secretsmanager:PutSecretValue --resource-arns "$SECRET" --query "EvaluationResults[].[EvalActionName,EvalDecision]" --output text'
```

Expect `BEFORE: policy absent`, `LIVE MATCHES AFTER`, and all four actions `allowed`. Nothing reads or writes a tenant
secret until the API change is deployed.

**Rollback (staging).**
`aws iam delete-role-policy --role-name checksops-staging-ApiFunctionRole-7E7XRyLe3nyi --policy-name CheckAltTenantFiKeySecrets`

## Production (a separate owner step, after staging)

```bash
cd /home/carle/ChecksOps && git checkout main && git pull --ff-only && bash -euo pipefail -c '
ROLE=checksops-production-api-execution
SECRET=arn:aws:secretsmanager:us-east-1:806168576068:secret:checksops/production/checkalt-tenant-fi-key/00000000-0000-0000-0000-000000000000-AbCdEf
if aws iam get-role-policy --role-name "$ROLE" --policy-name CheckAltTenantFiKeySecrets >/dev/null 2>&1; then echo "STOP: CheckAltTenantFiKeySecrets already exists"; exit 1; fi
echo "BEFORE: policy absent"
aws iam put-role-policy --role-name "$ROLE" --policy-name CheckAltTenantFiKeySecrets --policy-document file://ops/checkalt-tenant-fi-key-iam/production-after.json
aws iam get-role-policy --role-name "$ROLE" --policy-name CheckAltTenantFiKeySecrets --query PolicyDocument --output json > /tmp/fikey-live.json
diff <(python3 -m json.tool --sort-keys /tmp/fikey-live.json) <(python3 -m json.tool --sort-keys ops/checkalt-tenant-fi-key-iam/production-after.json)
echo "LIVE MATCHES AFTER"
aws iam simulate-principal-policy --policy-source-arn "$(aws iam get-role --role-name "$ROLE" --query Role.Arn --output text)" --action-names secretsmanager:CreateSecret secretsmanager:DescribeSecret secretsmanager:GetSecretValue secretsmanager:PutSecretValue --resource-arns "$SECRET" --query "EvaluationResults[].[EvalActionName,EvalDecision]" --output text'
```

**Rollback (production).** Only while no tenant secret exists, or after the API change is rolled back: without the
policy the API cannot read a tenant's key.
`aws iam delete-role-policy --role-name checksops-production-api-execution --policy-name CheckAltTenantFiKeySecrets`

After each environment, tell Claude: a read-only check re-reads the policy and CloudTrail `PutRolePolicy`, and a
record PR adds the result here.

**Applied (2026-12-06), by the owner from the Ubuntu terminal as `michael-admin`.**

- Staging: the staging block printed `BEFORE: policy absent`, `LIVE MATCHES AFTER`, and `allowed` for
  `secretsmanager:CreateSecret`, `DescribeSecret`, `GetSecretValue` and `PutSecretValue`. CloudTrail `PutRolePolicy` on
  `checksops-staging-ApiFunctionRole-7E7XRyLe3nyi`, 2026-12-06T10:49:33Z, event `6f5d45c9-70d5-4bca-8870-31483081f99d`,
  no error. A read-only `GetRolePolicy` afterwards equalled `staging-after.json`; the role's other inline policies are
  the 12 in `staging-before-2026-12-05.json`. `SimulatePrincipalPolicy`: the four actions `allowed` on
  `checksops/staging/checkalt-tenant-fi-key/*`, `DeleteSecret` `implicitDeny`, all five `implicitDeny` on the production
  path.
- Production: the production block printed the same lines. CloudTrail `PutRolePolicy` on
  `checksops-production-api-execution`, 2026-12-06T11:30:49Z, event `06068d5f-c9f1-4072-8df5-ec05cecfcbc9`, no error. A
  read-only `GetRolePolicy` afterwards equalled `production-after.json`; the role's other inline policies are the 7 in
  `production-before-2026-12-05.json`. `SimulatePrincipalPolicy`: the four actions `allowed` on
  `checksops/production/checkalt-tenant-fi-key/*`, `DeleteSecret` `implicitDeny`, all five `implicitDeny` on the staging
  path.

No tenant secret exists yet and nothing reads one: the API change (#2218) is merged but not deployed.

**Status:** applied in staging and production (2026-12-06).
