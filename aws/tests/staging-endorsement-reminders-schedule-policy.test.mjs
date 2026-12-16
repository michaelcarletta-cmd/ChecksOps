import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  ROLE_ARN,
  SCHEDULE_NAME,
  STACK_NAME,
} from '../../scripts/deployment-guard/staging-endorsement-reminders-schedule.mjs';

const read = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const POLICY_REL = 'ops/endorsement-reminders-schedule/staging-deploy-policy.json';
const POLICY = JSON.parse(read(POLICY_REL));
const STACK_ARN = `arn:aws:cloudformation:us-east-1:806168576068:stack/${STACK_NAME}/*`;
const SCHEDULE_ARN = `arn:aws:scheduler:us-east-1:806168576068:schedule/default/${SCHEDULE_NAME}`;
const arr = (v) => (Array.isArray(v) ? v : [v]);

// A separate inline policy for the staging deploy role ChecksOpsGitHubStagingLambdaOverlay: the owner
// attaches exactly this file once (ops/endorsement-reminders-schedule.md). The role's existing policy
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
    'CreateExactEndorsementRemindersScheduleRole',
    'CreateExactEndorsementRemindersScheduleStack',
    'CreateUpdateExactEndorsementRemindersSchedule',
    'InspectExactEndorsementRemindersSchedule',
    'InspectExactEndorsementRemindersScheduleRole',
    'InspectExactEndorsementRemindersScheduleStack',
    'PassEndorsementRemindersScheduleRoleToSchedulerOnly',
    'UpdateExactEndorsementRemindersScheduleStack',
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
  const template = read('aws/staging/endorsement-reminders-schedule.yaml');
  assert.match(template, /RoleName: checksops-staging-endorsement-reminders-schedule\n/);
  assert.match(template, /Name: checksops-staging-endorsement-reminders\n/);
  assert.match(template, /\(stack\n\s+checksops-staging-endorsement-reminders-schedule\)/);
});

test('the runbook and the README document the one-time IAM step and the guarded workflow', () => {
  for (const rel of ['ops/endorsement-reminders-schedule.md', 'ops/deployment-guard/README.md']) {
    const doc = read(rel);
    assert.ok(doc.includes('guarded-staging-endorsement-reminders-schedule.yml'), rel);
    assert.ok(doc.includes('ops/endorsement-reminders-schedule/staging-deploy-policy.json'), rel);
  }
  const runbook = read('ops/endorsement-reminders-schedule.md');
  for (const phrase of ['CREATE ENDORSEMENT REMINDER SCHEDULE IN STAGING', 'PAUSE ENDORSEMENT REMINDER SCHEDULE IN STAGING', 'RESUME ENDORSEMENT REMINDER SCHEDULE IN STAGING']) {
    assert.ok(runbook.includes(phrase), phrase);
  }
  assert.ok(runbook.includes('EndorsementRemindersScheduleDeploy'), 'the inline policy name the owner attaches');
  // Production has its own section, template, writer and phrases (production-endorsement-reminders-schedule-policy.test.mjs).
  assert.ok(runbook.includes('## Production\n'));
});

test('the runbook records the staging steps and lists the staging prerequisites in order', () => {
  const runbook = read('ops/endorsement-reminders-schedule.md');
  const writer = read('scripts/deployment-guard/staging-endorsement-reminders-schedule.mjs');
  const pinned = writer.match(/export const TEMPLATE_SHA256 = '([0-9a-f]{64})';/)[1];
  assert.ok(runbook.includes(pinned), 'the runbook names the pinned template sha256');
  assert.ok(runbook.includes('**Staging: created and switched on, 2026-12-16**'));
  for (const evidence of ['ChecksOpsStagingEndorsementRemindersScheduleDeploy', 'LimitExceeded', '49798052817', '#2479', '49803226225', 'VERIFIED', '#2480', '49806584563', 'not read yet']) assert.ok(runbook.includes(evidence), evidence);
  assert.ok(runbook.includes('AWS_ENDORSEMENT_REMINDERS_ENABLED'));
  const section = runbook.slice(runbook.indexOf('## Staging\n'));
  const order = ['SQL 193', 'full-package rebuild', 'CREATE ENDORSEMENT REMINDER SCHEDULE IN STAGING', 'AWS_ENDORSEMENT_REMINDERS_ENABLED=true'];
  const at = order.map((s) => section.indexOf(s));
  for (const [i, pos] of at.entries()) assert.ok(pos >= 0, order[i]);
  for (let i = 1; i < at.length; i += 1) assert.ok(at[i - 1] < at[i], `${order[i - 1]} comes before ${order[i]}`);
});
