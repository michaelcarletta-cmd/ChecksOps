import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  ROLE_ARN,
  SCHEDULE_NAME,
  STACK_NAME,
} from '../../scripts/deployment-guard/staging-partner-webhook-send-schedule.mjs';

const read = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const POLICY_REL = 'ops/partner-webhook-send-schedule/staging-deploy-policy.json';
const POLICY = JSON.parse(read(POLICY_REL));
const STACK_ARN = `arn:aws:cloudformation:us-east-1:806168576068:stack/${STACK_NAME}/*`;
const SCHEDULE_ARN = `arn:aws:scheduler:us-east-1:806168576068:schedule/default/${SCHEDULE_NAME}`;
const arr = (v) => (Array.isArray(v) ? v : [v]);

// A separate inline policy for the staging deploy role ChecksOpsGitHubStagingLambdaOverlay: the owner
// attaches exactly this file once (ops/partner-webhook-send-schedule.md). The role's existing policy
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
    'CreateExactPartnerWebhookSendScheduleRole',
    'CreateExactPartnerWebhookSendScheduleStack',
    'CreateUpdateExactPartnerWebhookSendSchedule',
    'InspectExactPartnerWebhookSendSchedule',
    'InspectExactPartnerWebhookSendScheduleRole',
    'InspectExactPartnerWebhookSendScheduleStack',
    'PassPartnerWebhookSendScheduleRoleToSchedulerOnly',
    'UpdateExactPartnerWebhookSendScheduleStack',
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
  const template = read('aws/staging/partner-webhook-send-schedule.yaml');
  assert.match(template, /RoleName: checksops-staging-partner-webhook-send-schedule\n/);
  assert.match(template, /Name: checksops-staging-partner-webhook-send\n/);
  assert.match(template, /\(stack\n\s+checksops-staging-partner-webhook-send-schedule\)/);
});

test('the runbook and the README document the one-time IAM step and the guarded workflow', () => {
  for (const rel of ['ops/partner-webhook-send-schedule.md', 'ops/deployment-guard/README.md']) {
    const doc = read(rel);
    assert.ok(doc.includes('guarded-staging-partner-webhook-send-schedule.yml'), rel);
    assert.ok(doc.includes('ops/partner-webhook-send-schedule/staging-deploy-policy.json'), rel);
  }
  const runbook = read('ops/partner-webhook-send-schedule.md');
  for (const phrase of ['CREATE PARTNER WEBHOOK SCHEDULE IN STAGING', 'PAUSE PARTNER WEBHOOK SCHEDULE IN STAGING', 'RESUME PARTNER WEBHOOK SCHEDULE IN STAGING']) {
    assert.ok(runbook.includes(phrase), phrase);
  }
  assert.ok(runbook.includes('PartnerWebhookSendScheduleDeploy'), 'the inline policy name the owner attaches');
  // Production has its own section, template, writer and phrases (production-partner-webhook-send-schedule-policy.test.mjs).
  assert.ok(runbook.includes('## Production\n'));
});

test('the runbook records the staging create (run 48555028261) with the pinned template and what was not verified', () => {
  const runbook = read('ops/partner-webhook-send-schedule.md');
  const writer = read('scripts/deployment-guard/staging-partner-webhook-send-schedule.mjs');
  const pinned = writer.match(/export const TEMPLATE_SHA256 = '([0-9a-f]{64})';/)[1];
  for (const evidence of [
    '## Record: staging create, 2026-12-10', '48554651209', '48555028261', '149181863106',
    '1d3bd013e0130f69a8ded78d2f3b919407db0421', 'CREATE PARTNER WEBHOOK SCHEDULE IN STAGING', pinned,
    '4121ed679a88913dacfeb2b943707892b7b5785877001dfac8b3719e13b22c5d',
    'f96efffa0152669aee99bf1b678abe172e64e27e68663f859e3f3624a54b4d27',
    '29df66f5-5d2a-462d-ab1c-4e66528aee8d', 'af5994aa-e9b7-43c6-82ad-fd8d3c3d872b',
    'No webhook has been delivered', 'Nothing in this section is applied yet',
  ]) assert.ok(runbook.includes(evidence), evidence);
});
