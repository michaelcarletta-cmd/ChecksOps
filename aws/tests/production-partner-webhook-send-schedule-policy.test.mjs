import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  ROLE_ARN,
  SCHEDULE_NAME,
  STACK_NAME,
} from '../../scripts/deployment-guard/production-partner-webhook-send-schedule.mjs';

const read = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const POLICY_REL = 'aws/production-lambda-overlay/policies/partner-webhook-send-schedule-policy.json';
const POLICY = JSON.parse(read(POLICY_REL));
const STACK_ARN = `arn:aws:cloudformation:us-east-1:806168576068:stack/${STACK_NAME}/*`;
const SCHEDULE_ARN = `arn:aws:scheduler:us-east-1:806168576068:schedule/default/${SCHEDULE_NAME}`;
const arr = (v) => (Array.isArray(v) ? v : [v]);

// A separate inline policy for the deploy role ChecksOpsGitHubProductionLambdaOverlay: the owner
// attaches exactly this file once (ops/partner-webhook-send-schedule.md). The role's main policy
// (permissions-policy.json) does not change.

test('the policy is its own document, small enough to attach as one inline policy', () => {
  assert.equal(POLICY.Version, '2012-10-17');
  assert.ok(JSON.stringify(POLICY).length < 10_240, 'inline role policy size limit');
  const main = JSON.parse(read('aws/production-lambda-overlay/policies/permissions-policy.json'));
  assert.equal(main.Statement.some((s) => /PartnerWebhookSend/.test(s.Sid)), false, 'the main policy carries no partner webhook send statement');
  const sids = new Set(main.Statement.map((s) => s.Sid));
  for (const s of POLICY.Statement) assert.equal(sids.has(s.Sid), false, `${s.Sid} does not collide with the main policy`);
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
  const template = read('aws/production/partner-webhook-send-schedule.yaml');
  assert.match(template, /RoleName: checksops-production-partner-webhook-send-schedule\n/);
  assert.match(template, /Name: checksops-production-partner-webhook-send\n/);
  assert.match(template, /\(stack\n\s+checksops-production-partner-webhook-send-schedule\)/);
});

test('the runbook and the READMEs document the one-time IAM step and the guarded workflow', () => {
  for (const rel of ['ops/partner-webhook-send-schedule.md', 'ops/deployment-guard/README.md', 'aws/production-lambda-overlay/README.md']) {
    const doc = read(rel);
    assert.ok(doc.includes('guarded-production-partner-webhook-send-schedule.yml'), rel);
    assert.ok(doc.includes('partner-webhook-send-schedule-policy.json'), rel);
  }
  const runbook = read('ops/partner-webhook-send-schedule.md');
  for (const phrase of ['CREATE PARTNER WEBHOOK SCHEDULE IN PRODUCTION', 'PAUSE PARTNER WEBHOOK SCHEDULE IN PRODUCTION', 'RESUME PARTNER WEBHOOK SCHEDULE IN PRODUCTION']) {
    assert.ok(runbook.includes(phrase), phrase);
  }
  assert.ok(runbook.includes('PartnerWebhookSendScheduleDeploy'), 'the inline policy name the owner attaches');
});

test('the runbook records the production create (run 48619508662) with the pinned template and what was not verified', () => {
  const runbook = read('ops/partner-webhook-send-schedule.md');
  const writer = read('scripts/deployment-guard/production-partner-webhook-send-schedule.mjs');
  const pinned = writer.match(/export const TEMPLATE_SHA256 = '([0-9a-f]{64})';/)[1];
  for (const evidence of [
    '## Record: production create, 2026-12-10', '48618573470', '48619508662', '149413606975',
    'c7f5ad5b3edc1dc3b7b1513c9b54e5600a339170', 'CREATE PARTNER WEBHOOK SCHEDULE IN PRODUCTION', pinned,
    'ade7b4e44e9a38a96f3e74f944a29597f88cf11d69d20eeafb2c35feeede3012',
    'a88a6c4915a80bfe0a3a4bb46ad5e700943b68ca2b1c97ef7cebf80e5a350690',
    '5ed28dfc-71fc-4517-8773-cff44d2457fe', '0cf485ad-ce49-44f5-9eba-180ce41259ff',
    'Not verified in production: no webhook has been delivered',
  ]) assert.ok(runbook.includes(evidence), evidence);
  assert.equal(runbook.includes('Nothing in this section is applied yet'), false);
});
