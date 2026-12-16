import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  ROLE_ARN,
  SCHEDULE_NAME,
  STACK_NAME,
} from '../../scripts/deployment-guard/production-auto-deposit-dry-run-schedule.mjs';

const read = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const POLICY_REL = 'aws/production-lambda-overlay/policies/auto-deposit-dry-run-schedule-policy.json';
const POLICY = JSON.parse(read(POLICY_REL));
const STACK_ARN = `arn:aws:cloudformation:us-east-1:806168576068:stack/${STACK_NAME}/*`;
const SCHEDULE_ARN = `arn:aws:scheduler:us-east-1:806168576068:schedule/default/${SCHEDULE_NAME}`;
const arr = (v) => (Array.isArray(v) ? v : [v]);

// A separate customer-managed policy for the deploy role ChecksOpsGitHubProductionLambdaOverlay: the
// account owner attaches exactly this file once (ops/auto-deposit-dry-run-schedule.md, ## Production). It is managed,
// not inline, as the staging auto payout policy is (the staging role's inline policies reached IAM's
// 10,240-character total). The role's main policy (permissions-policy.json) does not change.

test('the policy is its own document, small enough to be one managed policy, names production only and does not collide with the main policy', () => {
  assert.equal(POLICY.Version, '2012-10-17');
  const text = JSON.stringify(POLICY);
  assert.ok(text.length < 6_144, 'managed policy document size limit');
  assert.doesNotMatch(text, /staging/i);
  const main = JSON.parse(read('aws/production-lambda-overlay/policies/permissions-policy.json'));
  assert.equal(main.Statement.some((s) => /AutoDepositDryRunSchedule/.test(s.Sid || '')), false, 'the main policy carries no statement for this schedule');
  const sids = new Set(main.Statement.map((s) => s.Sid));
  for (const s of POLICY.Statement) assert.equal(sids.has(s.Sid), false, `${s.Sid} does not collide with the main policy`);
});

test('the deploy role gains CloudFormation, IAM and Scheduler rights only on this stack, role and schedule', () => {
  const bySid = Object.fromEntries(POLICY.Statement.map((s) => [s.Sid, s]));
  assert.deepEqual(Object.keys(bySid).sort(), [
    'CreateExactAutoDepositDryRunScheduleRole',
    'CreateExactAutoDepositDryRunScheduleStack',
    'CreateUpdateExactAutoDepositDryRunSchedule',
    'InspectExactAutoDepositDryRunSchedule',
    'InspectExactAutoDepositDryRunScheduleRole',
    'InspectExactAutoDepositDryRunScheduleStack',
    'PassAutoDepositDryRunScheduleRoleToSchedulerOnly',
    'UpdateExactAutoDepositDryRunScheduleStack',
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
  const template = read('aws/production/auto-deposit-dry-run-schedule.yaml');
  assert.match(template, /RoleName: checksops-production-auto-deposit-dry-run-schedule\n/);
  assert.match(template, /Name: checksops-production-auto-deposit-dry-run\n/);
  assert.match(template, /\(stack\n\s+checksops-production-auto-deposit-dry-run-schedule\)/);
  assert.match(template, /Resource: !Sub arn:aws:lambda:\$\{AWS::Region\}:\$\{AWS::AccountId\}:function:checksops-production-prep-api\n/);
  assert.doesNotMatch(template, /staging/i);
});

test('the runbook and the READMEs document the one-time IAM step and the guarded production workflow', () => {
  for (const rel of ['ops/auto-deposit-dry-run-schedule.md', 'ops/deployment-guard/README.md', 'aws/production-lambda-overlay/README.md']) {
    const doc = read(rel);
    assert.ok(doc.includes('guarded-production-auto-deposit-dry-run-schedule.yml'), rel);
    assert.ok(doc.includes('auto-deposit-dry-run-schedule-policy.json'), rel);
  }
  const runbook = read('ops/auto-deposit-dry-run-schedule.md');
  for (const phrase of ['CREATE AUTO DEPOSIT DRY RUN SCHEDULE IN PRODUCTION', 'PAUSE AUTO DEPOSIT DRY RUN SCHEDULE IN PRODUCTION', 'RESUME AUTO DEPOSIT DRY RUN SCHEDULE IN PRODUCTION']) {
    assert.ok(runbook.includes(phrase), phrase);
  }
  assert.ok(runbook.includes('ChecksOpsProductionAutoDepositDryRunScheduleDeploy'), 'the managed policy name the owner attaches');
  assert.ok(runbook.includes('aws iam attach-role-policy \\\n     --role-name ChecksOpsGitHubProductionLambdaOverlay'), 'attached as a managed policy to the production deploy role');
  assert.ok(runbook.includes('LimitExceeded'), 'why it is not inline');
  // The staging section stays first and unchanged in kind; production is its own section.
  assert.ok(runbook.indexOf('## Staging\n') < runbook.indexOf('## Production\n'));
});

test('the production section says nothing is created yet, names the pinned template and lists the prerequisites in order', () => {
  const runbook = read('ops/auto-deposit-dry-run-schedule.md');
  const writer = read('scripts/deployment-guard/production-auto-deposit-dry-run-schedule.mjs');
  const pinned = writer.match(/export const TEMPLATE_SHA256 = '([0-9a-f]{64})';/)[1];
  const section = runbook.slice(runbook.indexOf('## Production\n'), runbook.indexOf('## Pause, resume, change, remove'));
  assert.ok(section.includes(pinned), 'the production section names the pinned template sha256');
  // Record 2026-12-16: steps 1 to 3 done (rebuild, IAM, the stack: inspect 49788464496, create 49788637421); the flag is not.
  for (const evidence of ['Status, 2026-12-16: steps 1 to 3 are done; step 4 is not', '49696437587', '49788464496', '49788637421', 'VERIFIED', '`AWS_AUTO_DEPOSIT_DRY_RUN_ENABLED` is not set']) {
    assert.ok(section.includes(evidence), evidence);
  }
  assert.ok(section.includes('It stays read-only in production'));
  assert.ok(section.includes('staging_acceptance_reference'));
  assert.ok(section.includes('APPLY API CONFIGURATION TO PRODUCTION'));
  const order = ["full-package rebuild","ChecksOpsProductionAutoDepositDryRunScheduleDeploy","CREATE AUTO DEPOSIT DRY RUN SCHEDULE IN PRODUCTION","AWS_AUTO_DEPOSIT_DRY_RUN_ENABLED=true"];
  const at = order.map((s) => section.indexOf(s));
  for (const [i, pos] of at.entries()) assert.ok(pos >= 0, order[i]);
  for (let i = 1; i < at.length; i += 1) assert.ok(at[i - 1] < at[i], `${order[i - 1]} comes before ${order[i]}`);
  // The policy is this schedule's, not its live twin's.
  assert.doesNotMatch(section, /ChecksOpsProductionAutoDepositScheduleDeploy|production-auto-deposit-schedule/);
});

test('no production file commits an actor or tenant id', () => {
  const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  for (const rel of [
    'ops/auto-deposit-dry-run-schedule.md',
    POLICY_REL,
    'aws/production/auto-deposit-dry-run-schedule.yaml',
    '.github/workflows/guarded-production-auto-deposit-dry-run-schedule.yml',
    'scripts/deployment-guard/production-auto-deposit-dry-run-schedule.mjs',
    'scripts/deployment-guard/github-production-auto-deposit-dry-run-schedule.mjs',
  ]) {
    assert.doesNotMatch(read(rel), uuid, `${rel} carries no actor or tenant id`);
  }
});
