/**
 * Check Alt tenant FI key IAM (ops/checkalt-tenant-fi-key-iam.md): each API role gets a new inline policy
 * granting exactly CreateSecret, DescribeSecret, GetSecretValue and PutSecretValue on exactly that environment's
 * checksops/<env>/checkalt-tenant-fi-key/* secrets. No delete, no other secret. Static.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const text = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const json = (rel) => JSON.parse(text(rel));
const ACTIONS = [
  'secretsmanager:CreateSecret',
  'secretsmanager:DescribeSecret',
  'secretsmanager:GetSecretValue',
  'secretsmanager:PutSecretValue',
];
const pathArn = (env) => `arn:aws:secretsmanager:us-east-1:806168576068:secret:checksops/${env}/checkalt-tenant-fi-key/*`;
const RUNBOOK = text('ops/checkalt-tenant-fi-key-iam.md');
const ENVS = {
  staging: { role: 'checksops-staging-ApiFunctionRole-7E7XRyLe3nyi', other: 'production' },
  production: { role: 'checksops-production-api-execution', other: 'staging' },
};

for (const [env, { role, other }] of Object.entries(ENVS)) {
  test(`1 ${env}: one Allow statement, exactly the four actions, exactly this environment's tenant FI key path`, () => {
    const doc = json(`ops/checkalt-tenant-fi-key-iam/${env}-after.json`);
    assert.equal(doc.Version, '2012-10-17');
    assert.equal(doc.Statement.length, 1);
    const [s] = doc.Statement;
    assert.equal(s.Effect, 'Allow');
    assert.deepEqual([...s.Action].sort(), ACTIONS);
    assert.equal(s.Resource, pathArn(env));
    assert.notEqual(s.Resource, pathArn(other));
    assert.equal(s.Condition, undefined);
    // the only wildcard is the trailing one after the tenant path
    assert.equal(JSON.stringify(doc).split('*').length - 1, 1);
    assert.ok(!JSON.stringify(doc).includes('DeleteSecret'));
  });

  test(`2 ${env}: the recorded before state has no such policy and all four actions denied`, () => {
    const before = json(`ops/checkalt-tenant-fi-key-iam/${env}-before-2026-12-05.json`);
    assert.equal(before.role, role);
    assert.match(before.simulated_resource_arn, new RegExp(`:secret:checksops/${env}/checkalt-tenant-fi-key/`));
    assert.equal(before.policy_CheckAltTenantFiKeySecrets, 'absent');
    assert.ok(!before.inline_policy_names.includes('CheckAltTenantFiKeySecrets'));
    for (const a of ACTIONS) assert.equal(before.simulate[a], 'implicitDeny', a);
  });

  test(`3 ${env}: the runbook refuses if the policy exists, applies this file, reads it back and simulates`, () => {
    const section = RUNBOOK.slice(RUNBOOK.indexOf(`ROLE=${role}`));
    const block = section.slice(0, section.indexOf("'\n```"));
    assert.match(RUNBOOK, /bash -euo pipefail -c/);
    assert.ok(block.includes(`SECRET=arn:aws:secretsmanager:us-east-1:806168576068:secret:checksops/${env}/checkalt-tenant-fi-key/`));
    assert.match(block, /STOP: CheckAltTenantFiKeySecrets already exists/);
    assert.ok(block.includes(`--policy-name CheckAltTenantFiKeySecrets --policy-document file://ops/checkalt-tenant-fi-key-iam/${env}-after.json`));
    assert.ok(block.includes(`python3 -m json.tool --sort-keys ops/checkalt-tenant-fi-key-iam/${env}-after.json`));
    assert.match(block, /LIVE MATCHES AFTER/);
    assert.ok(block.includes(`--action-names ${ACTIONS.join(' ')}`));
    assert.ok(RUNBOOK.includes(`aws iam delete-role-policy --role-name ${role} --policy-name CheckAltTenantFiKeySecrets`));
  });
}

test('4 staging comes first; the runbook records both environments applied', () => {
  assert.ok(RUNBOOK.indexOf('## Staging (first)') < RUNBOOK.indexOf('## Production (a separate owner step'));
  assert.match(RUNBOOK, /\*\*Status:\*\* applied in staging and production \(2026-12-06\)\./);
});
