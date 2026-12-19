/**
 * ClaimTitan tenant IAM (ops/claimtitan-tenant-iam.md): each API role gets a new inline policy granting exactly
 * CreateSecret, DescribeSecret, GetSecretValue and PutSecretValue on exactly checksops/<env>/claimtitan-tenant/* in its
 * own environment. No delete, no other secret, no other environment. Applied in staging and production 2026-12-19.
 * Static.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const text = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const json = (rel) => JSON.parse(text(rel));
const ARN = 'arn:aws:secretsmanager:us-east-1:806168576068:secret:';
const ACTIONS = ['secretsmanager:CreateSecret', 'secretsmanager:DescribeSecret', 'secretsmanager:GetSecretValue', 'secretsmanager:PutSecretValue'];
const ROLES = Object.freeze({ staging: 'checksops-staging-ApiFunctionRole-7E7XRyLe3nyi', production: 'checksops-production-api-execution' });
const RUNBOOK = text('ops/claimtitan-tenant-iam.md');
const DESIGN = text('docs/CLAIMTITAN_INTEGRATION_DESIGN.md');

for (const [env, role] of Object.entries(ROLES)) {
  const other = env === 'staging' ? 'production' : 'staging';

  test(`${env}: one Allow statement, four actions, on that environment's claimtitan-tenant path only`, () => {
    const after = json(`ops/claimtitan-tenant-iam/${env}-after.json`);
    assert.equal(after.Version, '2012-10-17');
    assert.equal(after.Statement.length, 1);
    const [s] = after.Statement;
    assert.equal(s.Effect, 'Allow');
    assert.equal(s.Condition, undefined);
    assert.deepEqual([...s.Action].sort(), ACTIONS);
    assert.equal(s.Resource, `${ARN}checksops/${env}/claimtitan-tenant/*`);
    const raw = JSON.stringify(after);
    assert.equal(raw.split('*').length - 1, 1, 'the only * is the one after the tenant path');
    for (const word of ['DeleteSecret', other, 'secretsmanager:*', 'kms:', 'procore', 'providers']) assert.ok(!raw.includes(word), word);
  });

  test(`${env}: the recorded before state has no such policy, no ClaimTitan secret and every action denied`, () => {
    const before = json(`ops/claimtitan-tenant-iam/${env}-before-2026-12-19.json`);
    assert.equal(before.role, role);
    assert.equal(before.policy_ClaimTitanTenantSecrets, 'absent');
    assert.ok(!before.inline_policy_names.includes('ClaimTitanTenantSecrets'));
    assert.deepEqual(before.existing_claimtitan_secrets, []);
    assert.ok(before.simulated_resource_arn.startsWith(`${ARN}checksops/${env}/claimtitan-tenant/`));
    assert.deepEqual(Object.keys(before.simulate).sort(), [...ACTIONS, 'secretsmanager:DeleteSecret'].sort());
    for (const d of Object.values(before.simulate)) assert.equal(d, 'implicitDeny');
  });

  test(`${env}: the runbook block refuses if the policy exists, applies this file, reads it back and simulates`, () => {
    const section = RUNBOOK.slice(RUNBOOK.indexOf(`ROLE=${role}`));
    const block = section.slice(0, section.indexOf("'\n```"));
    assert.match(block, /STOP: ClaimTitanTenantSecrets already exists/);
    assert.ok(block.includes(`--policy-name ClaimTitanTenantSecrets --policy-document file://ops/claimtitan-tenant-iam/${env}-after.json`));
    assert.ok(block.includes(`python3 -m json.tool --sort-keys ops/claimtitan-tenant-iam/${env}-after.json`));
    assert.match(block, /LIVE MATCHES AFTER/);
    assert.ok(block.includes(`--action-names ${ACTIONS.join(' ')}`));
    assert.ok(block.includes(`secret:checksops/${env}/claimtitan-tenant/`));
    assert.ok(!block.includes(`checksops/${other}/`));
    assert.ok(!block.includes(ROLES[other]));
    assert.ok(RUNBOOK.includes(`aws iam delete-role-policy --role-name ${role} --policy-name ClaimTitanTenantSecrets`));
  });
}

test('the runbook and the design agree: four actions, no delete, staging first; applied in both', () => {
  assert.match(DESIGN, /checksops\/<env>\/claimtitan-tenant\/\*`: create, describe, get, put; no\s+delete/);
  assert.match(RUNBOOK, /checksops\/<env>\/claimtitan-tenant\/<tenant_id>/);
  assert.match(RUNBOOK, /bash -euo pipefail -c/);
  assert.ok(RUNBOOK.indexOf('## Staging (first)') < RUNBOOK.indexOf('## Production (a separate owner step, after staging)'));
  assert.match(RUNBOOK, /\*\*Status:\*\* applied in staging and production \(2026-12-19\)\./);
  // Each apply is recorded with its CloudTrail event, after both blocks, staging before production.
  assert.ok(RUNBOOK.includes('event `9f2c9e73-5627-4fc6-a222-3e82e4f657a1`'));
  assert.ok(RUNBOOK.indexOf('**Applied in staging (2026-12-19)') > RUNBOOK.indexOf('## Production (a separate owner step, after staging)'));
  assert.ok(RUNBOOK.includes('event `93f29d2a-6925-4b94-a72d-565ba2ae8d24`'));
  assert.ok(RUNBOOK.indexOf('**Applied in production (2026-12-19)') > RUNBOOK.indexOf('**Applied in staging (2026-12-19)'));
});
