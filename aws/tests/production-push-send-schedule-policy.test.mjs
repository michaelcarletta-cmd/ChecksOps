import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  ROLE_ARN,
  SCHEDULE_NAME,
  STACK_NAME,
} from '../../scripts/deployment-guard/production-push-send-schedule.mjs';

const read = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const POLICY_REL = 'aws/production-lambda-overlay/policies/push-send-schedule-policy.json';
const POLICY = JSON.parse(read(POLICY_REL));
const STACK_ARN = `arn:aws:cloudformation:us-east-1:806168576068:stack/${STACK_NAME}/*`;
const SCHEDULE_ARN = `arn:aws:scheduler:us-east-1:806168576068:schedule/default/${SCHEDULE_NAME}`;
const arr = (v) => (Array.isArray(v) ? v : [v]);

// A separate inline policy for the deploy role ChecksOpsGitHubProductionLambdaOverlay: the owner
// attaches exactly this file once (ops/push-send-schedule.md). The role's main policy
// (permissions-policy.json) does not change.

test('the policy is its own document, small enough to attach as one inline policy', () => {
  assert.equal(POLICY.Version, '2012-10-17');
  assert.ok(JSON.stringify(POLICY).length < 10_240, 'inline role policy size limit');
  const main = JSON.parse(read('aws/production-lambda-overlay/policies/permissions-policy.json'));
  assert.equal(main.Statement.some((s) => /PushSend/.test(s.Sid)), false, 'the main policy carries no push send statement');
  const sids = new Set(main.Statement.map((s) => s.Sid));
  for (const s of POLICY.Statement) assert.equal(sids.has(s.Sid), false, `${s.Sid} does not collide with the main policy`);
});

test('the deploy role gains CloudFormation, IAM and Scheduler rights only on this stack, role and schedule', () => {
  const bySid = Object.fromEntries(POLICY.Statement.map((s) => [s.Sid, s]));
  assert.deepEqual(Object.keys(bySid).sort(), [
    'CreateExactPushSendScheduleRole',
    'CreateExactPushSendScheduleStack',
    'CreateUpdateExactPushSendSchedule',
    'InspectExactPushSendSchedule',
    'InspectExactPushSendScheduleRole',
    'InspectExactPushSendScheduleStack',
    'PassPushSendScheduleRoleToSchedulerOnly',
    'UpdateExactPushSendScheduleStack',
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
  const template = read('aws/production/push-send-schedule.yaml');
  assert.match(template, /RoleName: checksops-production-push-send-schedule\n/);
  assert.match(template, /Name: checksops-production-push-send\n/);
  assert.match(template, /\(stack\n\s+checksops-production-push-send-schedule\)/);
});

test('the runbook and the READMEs document the one-time IAM step and the guarded workflow', () => {
  for (const rel of ['ops/push-send-schedule.md', 'ops/deployment-guard/README.md', 'aws/production-lambda-overlay/README.md']) {
    const doc = read(rel);
    assert.ok(doc.includes('guarded-production-push-send-schedule.yml'), rel);
    assert.ok(doc.includes('push-send-schedule-policy.json'), rel);
  }
  const runbook = read('ops/push-send-schedule.md');
  for (const phrase of ['CREATE PUSH SEND SCHEDULE IN PRODUCTION', 'PAUSE PUSH SEND SCHEDULE IN PRODUCTION', 'RESUME PUSH SEND SCHEDULE IN PRODUCTION']) {
    assert.ok(runbook.includes(phrase), phrase);
  }
  assert.ok(runbook.includes('PushSendScheduleDeploy'), 'the inline policy name the owner attaches');
});
