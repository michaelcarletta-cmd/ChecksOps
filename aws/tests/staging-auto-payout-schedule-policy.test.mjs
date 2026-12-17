import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  ROLE_ARN,
  SCHEDULE_NAME,
  STACK_NAME,
} from '../../scripts/deployment-guard/staging-auto-payout-schedule.mjs';

const read = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const POLICY_REL = 'ops/auto-payout-schedule/staging-deploy-policy.json';
const POLICY = JSON.parse(read(POLICY_REL));
const STACK_ARN = `arn:aws:cloudformation:us-east-1:806168576068:stack/${STACK_NAME}/*`;
const SCHEDULE_ARN = `arn:aws:scheduler:us-east-1:806168576068:schedule/default/${SCHEDULE_NAME}`;
const arr = (v) => (Array.isArray(v) ? v : [v]);

// A separate customer-managed policy for the staging deploy role ChecksOpsGitHubStagingLambdaOverlay:
// the owner attaches exactly this file once (ops/auto-payout-schedule.md). It is managed, not inline,
// because the role's inline policies are at IAM's 10,240-character total. The role's existing policy
// (ChecksOpsGitHubStagingLambdaOverlayLeastPrivilege) does not change.

test('the policy is its own document, small enough to be one managed policy, and names staging only', () => {
  assert.equal(POLICY.Version, '2012-10-17');
  const text = JSON.stringify(POLICY);
  assert.ok(text.length < 6_144, 'managed policy document size limit');
  assert.doesNotMatch(text, /production/i);
});

test('the deploy role gains CloudFormation, IAM and Scheduler rights only on this stack, role and schedule', () => {
  const bySid = Object.fromEntries(POLICY.Statement.map((s) => [s.Sid, s]));
  assert.deepEqual(Object.keys(bySid).sort(), [
    'CreateExactAutoPayoutScheduleRole',
    'CreateExactAutoPayoutScheduleStack',
    'CreateUpdateExactAutoPayoutSchedule',
    'InspectExactAutoPayoutSchedule',
    'InspectExactAutoPayoutScheduleRole',
    'InspectExactAutoPayoutScheduleStack',
    'PassAutoPayoutScheduleRoleToSchedulerOnly',
    'UpdateExactAutoPayoutScheduleStack',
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
  const template = read('aws/staging/auto-payout-schedule.yaml');
  assert.match(template, /RoleName: checksops-staging-auto-payout-schedule\n/);
  assert.match(template, /Name: checksops-staging-auto-payout\n/);
  assert.match(template, /\(stack\n\s+checksops-staging-auto-payout-schedule\)/);
});

test('the runbook and the README document the one-time IAM step and the guarded workflow', () => {
  for (const rel of ['ops/auto-payout-schedule.md', 'ops/deployment-guard/README.md']) {
    const doc = read(rel);
    assert.ok(doc.includes('guarded-staging-auto-payout-schedule.yml'), rel);
    assert.ok(doc.includes('ops/auto-payout-schedule/staging-deploy-policy.json'), rel);
  }
  const runbook = read('ops/auto-payout-schedule.md');
  for (const phrase of ['CREATE AUTO PAYOUT SCHEDULE IN STAGING', 'PAUSE AUTO PAYOUT SCHEDULE IN STAGING', 'RESUME AUTO PAYOUT SCHEDULE IN STAGING']) {
    assert.ok(runbook.includes(phrase), phrase);
  }
  assert.ok(runbook.includes('ChecksOpsStagingAutoPayoutScheduleDeploy'), 'the managed policy name the owner attaches');
  assert.ok(runbook.includes('aws iam attach-role-policy'), 'attached as a managed policy');
  assert.ok(runbook.includes('LimitExceeded'), 'why it is not inline');
  // Production has its own section, template, workflow and writer (production-auto-payout-schedule-policy.test.mjs).
  assert.ok(runbook.includes('## Production\n'));
  assert.ok(runbook.indexOf('## Staging\n') < runbook.indexOf('## Production\n'), 'staging first');
  for (const rel of ['aws/production/auto-payout-schedule.yaml', '.github/workflows/guarded-production-auto-payout-schedule.yml', 'scripts/deployment-guard/production-auto-payout-schedule.mjs']) {
    assert.equal(fs.existsSync(new URL(`../../${rel}`, import.meta.url)), true, rel);
  }
});

test('the runbook says nothing is created yet and lists the staging prerequisites in order', () => {
  const runbook = read('ops/auto-payout-schedule.md');
  const writer = read('scripts/deployment-guard/staging-auto-payout-schedule.mjs');
  const pinned = writer.match(/export const TEMPLATE_SHA256 = '([0-9a-f]{64})';/)[1];
  assert.ok(runbook.includes(pinned), 'the runbook names the pinned template sha256');
  assert.ok(runbook.includes('create run 49658717353'), 'the status names the create run');
  assert.ok(runbook.includes('AWS_AUTO_PAYOUT_ENABLED'));
  const section = runbook.slice(runbook.indexOf('## Staging\n'));
  const order = ['full-package rebuild', 'AutoPayoutScheduleDeploy', 'CREATE AUTO PAYOUT SCHEDULE IN STAGING', 'AWS_AUTO_PAYOUT_ENABLED=true'];
  const at = order.map((s) => section.indexOf(s));
  for (const [i, pos] of at.entries()) assert.ok(pos >= 0, order[i]);
  for (let i = 1; i < at.length; i += 1) assert.ok(at[i - 1] < at[i], `${order[i - 1]} comes before ${order[i]}`);
});

test('the runbook says plainly that this schedule pays out, what still gates a payout, and the two kill switches', () => {
  const runbook = read('ops/auto-payout-schedule.md');
  assert.ok(runbook.includes('**This job pays a check\'s stakeholders with no person\npressing the Disbursement button.**'));
  assert.ok(runbook.includes('On staging the payment goes to the provider sandbox'));
  const gates = runbook.slice(runbook.indexOf('### What still has to be true for a check to be paid out'), runbook.indexOf('### The two kill switches'));
  for (const word of ['AWS_AUTO_PAYOUT_ENABLED', 'tenant_ids', 'with their own authenticator code', 'payout.auto_arm', 'one code per check', 'deposit has cleared', 'shares still equal']) {
    assert.ok(gates.includes(word), word);
  }
  const switches = runbook.slice(runbook.indexOf('### The two kill switches'), runbook.indexOf('## Definition'));
  assert.match(switches, /1\. \*\*Pause the schedule\*\*: `mode: set-state`, `schedule_state: DISABLED`/);
  assert.match(switches, /2\. \*\*The flag\*\*: `AWS_AUTO_PAYOUT_ENABLED`/);
  assert.ok(switches.includes('Neither recalls a payment that was already sent.'));
  // The new managed policy is attached by the account owner before create, and it is not the dry run's.
  assert.ok(runbook.includes('The account owner attaches `ops/auto-payout-schedule/staging-deploy-policy.json`'));
  assert.doesNotMatch(runbook, /AutoPayoutDryRunScheduleDeploy/);
  // The policy does not reach the dry-run stack, role or schedule: every resource is one exact name.
  for (const s of POLICY.Statement) assert.doesNotMatch(s.Resource, /dry-run|\*(?!$)|[^/]\*$/, s.Sid);
});

test('the runbook names the two parameters, their refusal codes, and commits no id', () => {
  const runbook = read('ops/auto-payout-schedule.md');
  for (const word of ['ActorApplicationUserId', 'TenantIds', 'actor_application_user_id', 'tenant_ids', 'actor_invalid', 'tenant_ids_required', 'tenant_ids_too_many', 'tenant_id_invalid', 'tenant_ids_duplicate']) {
    assert.ok(runbook.includes(word), word);
  }
  const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  for (const rel of [
    'ops/auto-payout-schedule.md',
    'ops/auto-payout-schedule/staging-deploy-policy.json',
    'aws/staging/auto-payout-schedule.yaml',
    '.github/workflows/guarded-staging-auto-payout-schedule.yml',
    'scripts/deployment-guard/staging-auto-payout-schedule.mjs',
    'scripts/deployment-guard/github-staging-auto-payout-schedule.mjs',
  ]) {
    assert.doesNotMatch(read(rel), uuid, `${rel} carries no actor or tenant id`);
  }
});
