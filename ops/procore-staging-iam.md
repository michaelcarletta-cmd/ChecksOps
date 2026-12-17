# Procore connection: let the staging API role read the Procore app secret and keep one secret per company

**Why.** The Procore connection API (`aws/functions/api/procore.mjs`, PR #2537) lets a company owner or admin connect
the company's Procore account. It reads the Procore sandbox app's client id and secret from
`checksops/staging/providers/procore-sandbox`, and keeps each company's Procore tokens in one secret:

    checksops/staging/procore-tenant/<tenant_id>

Tokens are Procore credentials, so they live only in AWS Secrets Manager: never in the database, a log or a reply. The
code calls only `GetSecretValue` on the app secret, and `GetSecretValue`, `PutSecretValue` and `CreateSecret` (no tags,
default key) on a company's secret. Disconnect overwrites the secret; nothing deletes one.

**This step is IAM only, and staging only.** Production has no Procore app yet and the API answers `not_configured`
there. The API change must not be deployed to staging before this policy is live: without it, every Procore action is
`AccessDenied`.

**Evidence (read-only, 2026-12-17).** `iam:SimulatePrincipalPolicy` on the staging role: `implicitDeny` for
`GetSecretValue` and `DescribeSecret` on the app secret, and for `CreateSecret`, `DescribeSecret`, `GetSecretValue`,
`PutSecretValue` and `DeleteSecret` on a secret under `checksops/staging/procore-tenant/`. The role has no policy named
`ProcoreStagingSecrets`. Recorded in `ops/procore-staging-iam/staging-before-2026-12-17.json` with the role's 15 inline
policy names. The app secret uses the account's default `aws/secretsmanager` key, which needs no extra KMS grant.
`iam:SimulateCustomPolicy` on `staging-after.json`:

| resource | allowed | implicitDeny |
|---|---|---|
| `checksops/staging/providers/procore-sandbox-F9tY5o` | `GetSecretValue` | Create, Describe, Put, Delete |
| `checksops/staging/procore-tenant/<id>` | `CreateSecret`, `GetSecretValue`, `PutSecretValue` | Describe, Delete |
| `checksops/production/procore-tenant/<id>` | none | all five |
| `checksops/staging/providers` | none | all five |
| `checksops/staging/providers/procore-sandbox-extra-<suffix>` | none | all five |

**The change.** A new inline policy `ProcoreStagingSecrets` on the staging API role with two statements:
`secretsmanager:GetSecretValue` on exactly `checksops/staging/providers/procore-sandbox-??????` (the six `?` match only
the random suffix Secrets Manager adds), and `secretsmanager:CreateSecret`, `GetSecretValue` and `PutSecretValue` on
exactly `checksops/staging/procore-tenant/*`. No delete, no describe, no other secret, no existing policy edited,
nothing else changes (no Lambda, SQL, bucket, key or secret).

| environment | role | policy document |
|---|---|---|
| staging | `checksops-staging-ApiFunctionRole-7E7XRyLe3nyi` | `ops/procore-staging-iam/staging-after.json` |

Like `CheckAltTenantFiKeySecrets` (`ops/checkalt-tenant-fi-key-iam.md`), this is a hand-made inline policy: the staging
SAM stack manages only its own `ApiFunctionRolePolicy0`–`5`. The deploy role cannot change IAM, so the owner applies it.

## Staging

The owner, as `michael-admin`, from an LF checkout of main after this PR merges. Sign in first if needed
(`aws sso login`, then `aws sts get-caller-identity`). Paste as one block; it stops at the first problem.

```bash
cd /home/carle/ChecksOps && git checkout main && git pull --ff-only && bash -euo pipefail -c '
ROLE=checksops-staging-ApiFunctionRole-7E7XRyLe3nyi
APP=arn:aws:secretsmanager:us-east-1:806168576068:secret:checksops/staging/providers/procore-sandbox-F9tY5o
TENANT=arn:aws:secretsmanager:us-east-1:806168576068:secret:checksops/staging/procore-tenant/00000000-0000-0000-0000-000000000000-AbCdEf
if aws iam get-role-policy --role-name "$ROLE" --policy-name ProcoreStagingSecrets >/dev/null 2>&1; then echo "STOP: ProcoreStagingSecrets already exists"; exit 1; fi
echo "BEFORE: policy absent"
aws iam put-role-policy --role-name "$ROLE" --policy-name ProcoreStagingSecrets --policy-document file://ops/procore-staging-iam/staging-after.json
aws iam get-role-policy --role-name "$ROLE" --policy-name ProcoreStagingSecrets --query PolicyDocument --output json > /tmp/procore-live.json
diff <(python3 -m json.tool --sort-keys /tmp/procore-live.json) <(python3 -m json.tool --sort-keys ops/procore-staging-iam/staging-after.json)
echo "LIVE MATCHES AFTER"
RA="$(aws iam get-role --role-name "$ROLE" --query Role.Arn --output text)"
aws iam simulate-principal-policy --policy-source-arn "$RA" --action-names secretsmanager:GetSecretValue --resource-arns "$APP" --query "EvaluationResults[].[EvalActionName,EvalDecision]" --output text
aws iam simulate-principal-policy --policy-source-arn "$RA" --action-names secretsmanager:CreateSecret secretsmanager:GetSecretValue secretsmanager:PutSecretValue --resource-arns "$TENANT" --query "EvaluationResults[].[EvalActionName,EvalDecision]" --output text'
```

Expect `BEFORE: policy absent`, `LIVE MATCHES AFTER`, and all four lines `allowed`. Nothing reads or writes a Procore
secret until the API change is deployed to staging.

**Rollback (staging).**
`aws iam delete-role-policy --role-name checksops-staging-ApiFunctionRole-7E7XRyLe3nyi --policy-name ProcoreStagingSecrets`

After applying, tell Claude: a read-only check re-reads the policy and CloudTrail `PutRolePolicy`, and a record PR adds
the result here.

**Applied (2026-12-17), by the owner as `michael-admin`.**

- Staging: CloudTrail `PutRolePolicy` for `ProcoreStagingSecrets` on `checksops-staging-ApiFunctionRole-7E7XRyLe3nyi`,
  2026-12-17T17:40:45Z, event `3e1c270a-d51e-4ff1-a7a9-73b1eb096d84`, user `michael-admin`, no error. A read-only
  `GetRolePolicy` afterwards (2026-12-17T17:41Z) equalled `staging-after.json`. The role now has 16 inline policies: the 15
  in `staging-before-2026-12-17.json` plus `ProcoreStagingSecrets`. `SimulatePrincipalPolicy`: `GetSecretValue` `allowed`
  on `checksops/staging/providers/procore-sandbox-F9tY5o` (Create, Describe, Put and Delete `implicitDeny`);
  `CreateSecret`, `GetSecretValue` and `PutSecretValue` `allowed` on `checksops/staging/procore-tenant/<id>` (Describe and
  Delete `implicitDeny`); all five `implicitDeny` on `checksops/production/procore-tenant/<id>`.

No company secret exists yet and nothing reads one: the API change (#2537) is merged but not deployed to staging.

**Status:** applied in staging (2026-12-17).
