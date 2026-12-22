# ClaimTitan connection: let the API roles keep one Secrets Manager secret per company

**Why.** The ClaimTitan claim import (`docs/CLAIMTITAN_INTEGRATION_DESIGN.md`, D1–D5 accepted 2026-12-18) lets a company
owner or admin connect the company's ClaimTitan account. ClaimTitan answers a login with a bearer token, and the API keeps
each company's token in one secret (owner, 2026-12-19: "Yes if that makes the most sense"):

    checksops/<env>/claimtitan-tenant/<tenant_id>

A SecretString with the token, the team id and the ClaimTitan user id. The token is a ClaimTitan credential, so it lives
only in AWS Secrets Manager: never in the database, a log, an audit row or a reply. The password is never stored at all.
The connect, import and refresh code creates, describes, reads and overwrites a company's secret; disconnect overwrites
it so no token is left. Nothing deletes one. There is no ClaimTitan app secret: each company signs in with its own user.

**This step is IAM only** (design §11 step 2a). The tables are applied in both environments (SQL 202, 2026-12-19); the
API routes are a later, separate PR, and must not be deployed to an environment before this policy is live there:
without it, every ClaimTitan action is `AccessDenied`.

**Evidence (read-only, 2026-12-19T17:08:45Z).** `iam:SimulatePrincipalPolicy` on each role for
`secretsmanager:CreateSecret`, `DeleteSecret`, `DescribeSecret`, `GetSecretValue` and `PutSecretValue` on a secret
under that environment's path: `implicitDeny` on both roles, and neither role has a policy named
`ClaimTitanTenantSecrets`. `secretsmanager:ListSecrets` finds no secret named `checksops/staging/claimtitan…` or
`checksops/production/claimtitan…`. Recorded in `ops/claimtitan-tenant-iam/staging-before-2026-12-19.json` and
`ops/claimtitan-tenant-iam/production-before-2026-12-19.json` with each role's inline policy names (16 and 10).
`iam:SimulateCustomPolicy` on each `*-after.json`:

| resource (in each environment) | allowed | implicitDeny |
|---|---|---|
| `checksops/<env>/claimtitan-tenant/<id>` | Create, Describe, Get, Put | Delete |
| `checksops/<other env>/claimtitan-tenant/<id>` | none | all five |
| `checksops/<env>/procore-tenant/<id>` | none | all five |
| `checksops/<env>/providers` | none | all five |
| `checksops/<env>/claimtitan-tenant-extra-<suffix>` | none | all five |

**The change.** A new inline policy `ClaimTitanTenantSecrets` on each role, granting exactly
`secretsmanager:CreateSecret`, `DescribeSecret`, `GetSecretValue` and `PutSecretValue` on exactly
`checksops/<env>/claimtitan-tenant/*` in that environment. No delete, no other secret, no existing policy edited,
nothing else changes (no Lambda, SQL, bucket, key or secret). The secrets use the account's default
`aws/secretsmanager` key, which needs no extra KMS grant.

| environment | role | secret path | policy document |
|---|---|---|---|
| staging | `checksops-staging-ApiFunctionRole-7E7XRyLe3nyi` | `checksops/staging/claimtitan-tenant/*` | `ops/claimtitan-tenant-iam/staging-after.json` |
| production | `checksops-production-api-execution` | `checksops/production/claimtitan-tenant/*` | `ops/claimtitan-tenant-iam/production-after.json` |

Like `CheckAltTenantFiKeySecrets` (`ops/checkalt-tenant-fi-key-iam.md`), these are hand-made inline policies: the
staging SAM stack manages only its own `ApiFunctionRolePolicy0`–`5`, and the production role is not in a template. The
deploy role cannot change IAM, so the owner applies them, staging first, each environment with its own approval.

## Staging (first)

The owner, as `michael-admin`, from an LF checkout of main after this PR merges. Sign in first if needed
(`aws sso login`, then `aws sts get-caller-identity`). Paste as one block; it stops at the first problem.

```bash
cd /home/carle/ChecksOps && git checkout main && git pull --ff-only && bash -euo pipefail -c '
ROLE=checksops-staging-ApiFunctionRole-7E7XRyLe3nyi
SECRET=arn:aws:secretsmanager:us-east-1:806168576068:secret:checksops/staging/claimtitan-tenant/00000000-0000-0000-0000-000000000000-AbCdEf
if aws iam get-role-policy --role-name "$ROLE" --policy-name ClaimTitanTenantSecrets >/dev/null 2>&1; then echo "STOP: ClaimTitanTenantSecrets already exists"; exit 1; fi
echo "BEFORE: policy absent"
aws iam put-role-policy --role-name "$ROLE" --policy-name ClaimTitanTenantSecrets --policy-document file://ops/claimtitan-tenant-iam/staging-after.json
aws iam get-role-policy --role-name "$ROLE" --policy-name ClaimTitanTenantSecrets --query PolicyDocument --output json > /tmp/claimtitan-live.json
diff <(python3 -m json.tool --sort-keys /tmp/claimtitan-live.json) <(python3 -m json.tool --sort-keys ops/claimtitan-tenant-iam/staging-after.json)
echo "LIVE MATCHES AFTER"
aws iam simulate-principal-policy --policy-source-arn "$(aws iam get-role --role-name "$ROLE" --query Role.Arn --output text)" --action-names secretsmanager:CreateSecret secretsmanager:DescribeSecret secretsmanager:GetSecretValue secretsmanager:PutSecretValue --resource-arns "$SECRET" --query "EvaluationResults[].[EvalActionName,EvalDecision]" --output text'
```

Expect `BEFORE: policy absent`, `LIVE MATCHES AFTER`, and all four actions `allowed`. Nothing reads or writes a
ClaimTitan secret until the API change is deployed.

**Rollback (staging).**
`aws iam delete-role-policy --role-name checksops-staging-ApiFunctionRole-7E7XRyLe3nyi --policy-name ClaimTitanTenantSecrets`

## Production (a separate owner step, after staging)

```bash
cd /home/carle/ChecksOps && git checkout main && git pull --ff-only && bash -euo pipefail -c '
ROLE=checksops-production-api-execution
SECRET=arn:aws:secretsmanager:us-east-1:806168576068:secret:checksops/production/claimtitan-tenant/00000000-0000-0000-0000-000000000000-AbCdEf
if aws iam get-role-policy --role-name "$ROLE" --policy-name ClaimTitanTenantSecrets >/dev/null 2>&1; then echo "STOP: ClaimTitanTenantSecrets already exists"; exit 1; fi
echo "BEFORE: policy absent"
aws iam put-role-policy --role-name "$ROLE" --policy-name ClaimTitanTenantSecrets --policy-document file://ops/claimtitan-tenant-iam/production-after.json
aws iam get-role-policy --role-name "$ROLE" --policy-name ClaimTitanTenantSecrets --query PolicyDocument --output json > /tmp/claimtitan-live.json
diff <(python3 -m json.tool --sort-keys /tmp/claimtitan-live.json) <(python3 -m json.tool --sort-keys ops/claimtitan-tenant-iam/production-after.json)
echo "LIVE MATCHES AFTER"
aws iam simulate-principal-policy --policy-source-arn "$(aws iam get-role --role-name "$ROLE" --query Role.Arn --output text)" --action-names secretsmanager:CreateSecret secretsmanager:DescribeSecret secretsmanager:GetSecretValue secretsmanager:PutSecretValue --resource-arns "$SECRET" --query "EvaluationResults[].[EvalActionName,EvalDecision]" --output text'
```

**Rollback (production).** Only while no company secret exists, or after the API change is rolled back: without the
policy the API cannot read a company's token.
`aws iam delete-role-policy --role-name checksops-production-api-execution --policy-name ClaimTitanTenantSecrets`

After each environment, tell Claude: a read-only check re-reads the policy and CloudTrail `PutRolePolicy`, and a record
PR adds the result here.

**Applied in staging (2026-12-19), by the owner as `michael-admin`.**

- Staging: CloudTrail `PutRolePolicy` for `ClaimTitanTenantSecrets` on `checksops-staging-ApiFunctionRole-7E7XRyLe3nyi`,
  2026-12-19T17:45:33Z, event `9f2c9e73-5627-4fc6-a222-3e82e4f657a1`, user `michael-admin`, no error. A read-only
  `GetRolePolicy` afterwards (2026-12-19T17:46:10Z) equalled `staging-after.json`. The role now has 17 inline policies:
  the 16 in `staging-before-2026-12-19.json` plus `ClaimTitanTenantSecrets`. `SimulatePrincipalPolicy`: `CreateSecret`,
  `DescribeSecret`, `GetSecretValue` and `PutSecretValue` `allowed` on `checksops/staging/claimtitan-tenant/<id>`,
  `DeleteSecret` `implicitDeny`; all five `implicitDeny` on `checksops/production/claimtitan-tenant/<id>`.

**Applied in production (2026-12-19), by the owner as `michael-admin`.**

- Production: CloudTrail `PutRolePolicy` for `ClaimTitanTenantSecrets` on `checksops-production-api-execution`,
  2026-12-19T18:12:33Z, event `93f29d2a-6925-4b94-a72d-565ba2ae8d24`, user `michael-admin`, no error. A read-only
  `GetRolePolicy` afterwards (2026-12-19T18:12:57Z) equalled `production-after.json`. The role now has 11 inline
  policies: the 10 in `production-before-2026-12-19.json` plus `ClaimTitanTenantSecrets`. `SimulatePrincipalPolicy`:
  `CreateSecret`, `DescribeSecret`, `GetSecretValue` and `PutSecretValue` `allowed` on
  `checksops/production/claimtitan-tenant/<id>`, `DeleteSecret` `implicitDeny`; all five `implicitDeny` on
  `checksops/staging/claimtitan-tenant/<id>`.

No company secret exists yet and nothing reads one: the API routes (design step 3) are not written yet.

**Status:** applied in staging and production (2026-12-19).
