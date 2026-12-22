import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  ROLE_ARN,
  SCHEDULE_NAME,
  STACK_NAME,
} from '../../scripts/deployment-guard/staging-wallet-topup-dry-run-schedule.mjs';

const read = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const POLICY_REL = 'ops/wallet-topup-dry-run-schedule/staging-deploy-policy.json';
const POLICY = JSON.parse(read(POLICY_REL));
const STACK_ARN = `arn:aws:cloudformation:us-east-1:806168576068:stack/${STACK_NAME}/*`;
const SCHEDULE_ARN = `arn:aws:scheduler:us-east-1:806168576068:schedule/default/${SCHEDULE_NAME}`;
const arr = (v) => (Array.isArray(v) ? v : [v]);

// A separate inline policy for the staging deploy role ChecksOpsGitHubStagingLambdaOverlay: the owner
// attaches exactly this file once (ops/wallet-topup-dry-run-schedule.md). The role's existing policy
// (ChecksOpsGitHubStagingLambdaOverlayLeastPrivilege) does not change.

test('the policy is its own document, small enough to attach as one inline policy, and names staging only', () => {
  assert.equal(POLICY.Version, '2012-10-17');
  const text = JSON.stringify(POLICY);
  assert.ok(text.length < 10_240, 'inline role policy size limit');
  assert.doesNotMatch(text, /production/i);
});

test('the deploy role gains CloudFormation, IAM and Scheduler rights only on this stack, role and schedule', () => {
  const bySid = Object.fromEntries(POLICY.Statement.map((s) => [s.Sid, s]));
  assert.deepEqual(Object.keys(bySid).sort(), [
    'CreateExactWalletTopupDryRunScheduleRole',
    'CreateExactWalletTopupDryRunScheduleStack',
    'CreateUpdateExactWalletTopupDryRunSchedule',
    'InspectExactWalletTopupDryRunSchedule',
    'InspectExactWalletTopupDryRunScheduleRole',
    'InspectExactWalletTopupDryRunScheduleStack',
    'PassWalletTopupDryRunScheduleRoleToSchedulerOnly',
    'UpdateExactWalletTopupDryRunScheduleStack',
  ]);
  for (const s of POLICY.Statement) {
    assert.equal(s.Effect, 'Allow', s.Sid);
    assert.equal(typeof s.Resource, 'string', `${s.Sid} names one resource`);
    assert.doesNotMatch(s.Resource, /^\*$|:\*$/, s.Sid);
    for (const action of arr(s.Action)) {
      assert.doesNotMatch(action, /\*/, `${s.Sid} has no wildcard action`);
      const service = action.split(':')[0];
      const expected = { cloudformation: STACK_ARN, iam: ROLE_ARN, scheduler: SCHEDULE_ARN }[service];
      assert.equal(s.Resource, expected, `${s.Sid} ${action}`);
    }
  }
  const actions = POLICY.Statement.flatMap((s) => arr(s.Action)).sort();
  assert.deepEqual(actions, [
    'cloudformation:CreateStack',
    'cloudformation:DescribeStackEvents',
    'cloudformation:DescribeStackResources',
    'cloudformation:DescribeStacks',
    'cloudformation:GetTemplate',
    'cloudformation:UpdateStack',
    'iam:CreateRole',
    'iam:GetRole',
    'iam:GetRolePolicy',
    'iam:ListAttachedRolePolicies',
    'iam:ListRolePolicies',
    'iam:PassRole',
    'iam:PutRolePolicy',
    'iam:TagRole',
    'scheduler:CreateSchedule',
    'scheduler:GetSchedule',
    'scheduler:UpdateSchedule',
  ]);
  // No delete, no attach of managed policies, no change set: a failed create stays for the owner.
  for (const forbidden of [/Delete/, /AttachRolePolicy/, /ChangeSet/, /UpdateAssumeRolePolicy/]) {
    assert.equal(actions.some((a) => forbidden.test(a)), false, String(forbidden));
  }
});

test('PassRole is limited to the scheduler service', () => {
  const pass = POLICY.Statement.find((s) => arr(s.Action).includes('iam:PassRole'));
  assert.deepEqual(arr(pass.Action), ['iam:PassRole']);
  assert.deepEqual(pass.Condition, { StringEquals: { 'iam:PassedToService': 'scheduler.amazonaws.com' } });
  for (const s of POLICY.Statement.filter((x) => x !== pass)) assert.equal(s.Condition, undefined, s.Sid);
});

test('the stack, role and schedule names match the template', () => {
  const template = read('aws/staging/wallet-topup-dry-run-schedule.yaml');
  assert.match(template, /RoleName: checksops-staging-wallet-topup-dry-run-schedule\n/);
  assert.match(template, /Name: checksops-staging-wallet-topup-dry-run\n/);
  assert.match(template, /\(stack\n\s+checksops-staging-wallet-topup-dry-run-schedule\)/);
});

test('the runbook and the README document the one-time IAM step and the guarded workflow', () => {
  for (const rel of ['ops/wallet-topup-dry-run-schedule.md', 'ops/deployment-guard/README.md']) {
    const doc = read(rel);
    assert.ok(doc.includes('guarded-staging-wallet-topup-dry-run-schedule.yml'), rel);
    assert.ok(doc.includes('ops/wallet-topup-dry-run-schedule/staging-deploy-policy.json'), rel);
  }
  const runbook = read('ops/wallet-topup-dry-run-schedule.md');
  for (const phrase of ['CREATE WALLET TOPUP DRY RUN SCHEDULE IN STAGING', 'PAUSE WALLET TOPUP DRY RUN SCHEDULE IN STAGING', 'RESUME WALLET TOPUP DRY RUN SCHEDULE IN STAGING']) {
    assert.ok(runbook.includes(phrase), phrase);
  }
  assert.ok(runbook.includes('WalletTopupDryRunScheduleDeploy'), 'the inline policy name the owner attaches');
  // Staging only: this change adds no production section, template, workflow, writer or policy.
  assert.equal(runbook.includes('## Production\n'), false);
  for (const rel of [
    'aws/production/wallet-topup-dry-run-schedule.yaml',
    '.github/workflows/guarded-production-wallet-topup-dry-run-schedule.yml',
    'scripts/deployment-guard/production-wallet-topup-dry-run-schedule.mjs',
    'scripts/deployment-guard/github-production-wallet-topup-dry-run-schedule.mjs',
    'aws/production-lambda-overlay/policies/wallet-topup-dry-run-schedule-policy.json',
  ]) {
    assert.equal(fs.existsSync(new URL(`../../${rel}`, import.meta.url)), false, rel);
  }
});

test('the runbook says nothing is created yet and lists the staging prerequisites in order', () => {
  const runbook = read('ops/wallet-topup-dry-run-schedule.md');
  const writer = read('scripts/deployment-guard/staging-wallet-topup-dry-run-schedule.mjs');
  const pinned = writer.match(/export const TEMPLATE_SHA256 = '([0-9a-f]{64})';/)[1];
  assert.ok(runbook.includes(pinned), 'the runbook names the pinned template sha256');
  assert.ok(runbook.includes('Step 5 (acceptance) is accepted for the daily robot'), 'the daily robot acceptance is recorded');
  assert.ok(runbook.includes('"Yes that matches"'), 'the owner confirmation is recorded verbatim');
  assert.ok(runbook.includes('apply run 50208335072'), 'the staging flag apply is recorded');
  assert.ok(runbook.includes('create run\n  50203964846'), 'the staging create run is recorded');
  assert.ok(runbook.includes('AWS_WALLET_TOPUP_DRY_RUN_ENABLED'));
  const section = runbook.slice(runbook.indexOf('## Staging\n'));
  const order = ['SQL 199', '50149355942', '50150158324', 'full-package rebuild', '50156700910', 'WalletTopupDryRunScheduleDeploy', 'CREATE WALLET TOPUP DRY RUN SCHEDULE IN STAGING', 'AWS_WALLET_TOPUP_DRY_RUN_ENABLED=true'];
  const at = order.map((s) => section.indexOf(s));
  for (const [i, pos] of at.entries()) assert.ok(pos >= 0, order[i]);
  for (let i = 1; i < at.length; i += 1) assert.ok(at[i - 1] < at[i], `${order[i - 1]} comes before ${order[i]}`);
});

test('the runbook names the two parameters, their refusal codes, and commits no id', () => {
  const runbook = read('ops/wallet-topup-dry-run-schedule.md');
  for (const word of ['ActorApplicationUserId', 'TenantIds', 'actor_application_user_id', 'tenant_ids', 'actor_invalid', 'tenant_ids_required', 'tenant_ids_too_many', 'tenant_id_invalid', 'tenant_ids_duplicate']) {
    assert.ok(runbook.includes(word), word);
  }
  const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  for (const rel of [
    'ops/wallet-topup-dry-run-schedule.md',
    'ops/wallet-topup-dry-run-schedule/staging-deploy-policy.json',
    'aws/staging/wallet-topup-dry-run-schedule.yaml',
    '.github/workflows/guarded-staging-wallet-topup-dry-run-schedule.yml',
    'scripts/deployment-guard/staging-wallet-topup-dry-run-schedule.mjs',
    'scripts/deployment-guard/github-staging-wallet-topup-dry-run-schedule.mjs',
  ]) {
    assert.doesNotMatch(read(rel), uuid, `${rel} carries no actor or tenant id`);
  }
});
