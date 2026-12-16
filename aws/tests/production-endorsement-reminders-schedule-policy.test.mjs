import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  ROLE_ARN,
  SCHEDULE_NAME,
  STACK_NAME,
} from '../../scripts/deployment-guard/production-endorsement-reminders-schedule.mjs';

const read = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const POLICY_REL = 'aws/production-lambda-overlay/policies/endorsement-reminders-schedule-policy.json';
const POLICY = JSON.parse(read(POLICY_REL));
const STACK_ARN = `arn:aws:cloudformation:us-east-1:806168576068:stack/${STACK_NAME}/*`;
const SCHEDULE_ARN = `arn:aws:scheduler:us-east-1:806168576068:schedule/default/${SCHEDULE_NAME}`;
const arr = (v) => (Array.isArray(v) ? v : [v]);

// A separate inline policy for the deploy role ChecksOpsGitHubProductionLambdaOverlay: the owner
// attaches exactly this file once (ops/endorsement-reminders-schedule.md). The role's main policy
// (permissions-policy.json) does not change.

test('the policy is its own document, small enough to attach as one inline policy', () => {
  assert.equal(POLICY.Version, '2012-10-17');
  assert.ok(JSON.stringify(POLICY).length < 10_240, 'inline role policy size limit');
  const main = JSON.parse(read('aws/production-lambda-overlay/policies/permissions-policy.json'));
  assert.equal(main.Statement.some((s) => /EndorsementReminders/.test(s.Sid)), false, 'the main policy carries no endorsement reminders statement');
  const sids = new Set(main.Statement.map((s) => s.Sid));
  for (const s of POLICY.Statement) assert.equal(sids.has(s.Sid), false, `${s.Sid} does not collide with the main policy`);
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
  const template = read('aws/production/endorsement-reminders-schedule.yaml');
  assert.match(template, /RoleName: checksops-production-endorsement-reminders-schedule\n/);
  assert.match(template, /Name: checksops-production-endorsement-reminders\n/);
  assert.match(template, /\(stack\n\s+checksops-production-endorsement-reminders-schedule\)/);
});

test('the runbook and the READMEs document the one-time IAM step and the guarded workflow', () => {
  for (const rel of ['ops/endorsement-reminders-schedule.md', 'ops/deployment-guard/README.md', 'aws/production-lambda-overlay/README.md']) {
    const doc = read(rel);
    assert.ok(doc.includes('guarded-production-endorsement-reminders-schedule.yml'), rel);
    assert.ok(doc.includes('endorsement-reminders-schedule-policy.json'), rel);
  }
  const runbook = read('ops/endorsement-reminders-schedule.md');
  for (const phrase of ['CREATE ENDORSEMENT REMINDER SCHEDULE IN PRODUCTION', 'PAUSE ENDORSEMENT REMINDER SCHEDULE IN PRODUCTION', 'RESUME ENDORSEMENT REMINDER SCHEDULE IN PRODUCTION']) {
    assert.ok(runbook.includes(phrase), phrase);
  }
  assert.ok(runbook.includes('EndorsementRemindersScheduleDeploy'), 'the inline policy name the owner attaches');
});

test('the runbook records the production steps and lists the production prerequisites in order', () => {
  const runbook = read('ops/endorsement-reminders-schedule.md');
  const writer = read('scripts/deployment-guard/production-endorsement-reminders-schedule.mjs');
  const pinned = writer.match(/export const TEMPLATE_SHA256 = '([0-9a-f]{64})';/)[1];
  assert.ok(runbook.includes(pinned), 'the runbook names the pinned template sha256');
  assert.ok(runbook.includes('**Production: created and switched\non, 2026-12-16**'));
  const record = runbook.slice(runbook.indexOf('## Production\n'), runbook.indexOf('## Pause, resume, remove'));
  for (const evidence of ['ChecksOpsProductionEndorsementRemindersScheduleDeploy', '10240-byte limit', '49814636380', '49814797924', 'VERIFIED', '#2481', '#2482', '49818248843', 'read as sent', 'prints no count']) assert.ok(record.includes(evidence), evidence);
  assert.doesNotMatch(runbook, /2eff5f1a|435fecdf|f56ed221/);
  assert.ok(runbook.includes('AWS_ENDORSEMENT_REMINDERS_ENABLED'));
  const section = runbook.slice(runbook.indexOf('## Production\n'));
  const order = ['SQL 193', 'full-package rebuild', 'CREATE ENDORSEMENT REMINDER SCHEDULE IN PRODUCTION', 'AWS_ENDORSEMENT_REMINDERS_ENABLED=true'];
  const at = order.map((s) => section.indexOf(s));
  for (const [i, pos] of at.entries()) assert.ok(pos >= 0, order[i]);
  for (let i = 1; i < at.length; i += 1) assert.ok(at[i - 1] < at[i], `${order[i - 1]} comes before ${order[i]}`);
});
