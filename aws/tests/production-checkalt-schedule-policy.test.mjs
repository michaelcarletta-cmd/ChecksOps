import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  ROLE_ARN,
  SCHEDULE_NAME,
  STACK_NAME,
} from '../../scripts/deployment-guard/production-checkalt-schedule.mjs';

const read = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const POLICY = JSON.parse(read('aws/production-lambda-overlay/policies/permissions-policy.json'));
const STACK_ARN = `arn:aws:cloudformation:us-east-1:806168576068:stack/${STACK_NAME}/*`;
const SCHEDULE_ARN = `arn:aws:scheduler:us-east-1:806168576068:schedule/default/${SCHEDULE_NAME}`;
const arr = (v) => (Array.isArray(v) ? v : [v]);

// The schedule's statements; the onboarding keys stack has its own CloudFormation statements
// (Sids *OnboardingKeys*, production-onboarding-keys-policy.test.mjs). Every other
// CloudFormation, IAM or Scheduler statement would be a new, unreviewed grant.
const statements = POLICY.Statement.filter((s) => /CheckAltStatusSchedule/.test(s.Sid));

test('every CloudFormation, IAM or Scheduler statement belongs to the schedule or the onboarding keys stack', () => {
  const other = POLICY.Statement
    .filter((s) => arr(s.Action).some((a) => /^(cloudformation|iam|scheduler):/.test(a)))
    .filter((s) => !/CheckAltStatusSchedule/.test(s.Sid));
  for (const s of other) {
    assert.match(s.Sid, /OnboardingKeys/, s.Sid);
    for (const action of arr(s.Action)) assert.match(action, /^cloudformation:/, `${s.Sid} ${action}`);
    assert.equal(s.Resource, 'arn:aws:cloudformation:us-east-1:806168576068:stack/checksops-production-onboarding-keys/*', s.Sid);
  }
});

test('the deploy role gains CloudFormation, IAM and Scheduler rights only on this stack, role and schedule', () => {
  const bySid = Object.fromEntries(statements.map((s) => [s.Sid, s]));
  assert.deepEqual(Object.keys(bySid).sort(), [
    'CreateExactCheckAltStatusScheduleRole',
    'CreateExactCheckAltStatusScheduleStack',
    'CreateUpdateExactCheckAltStatusSchedule',
    'InspectExactCheckAltStatusSchedule',
    'InspectExactCheckAltStatusScheduleRole',
    'InspectExactCheckAltStatusScheduleStack',
    'PassCheckAltStatusScheduleRoleToSchedulerOnly',
    'UpdateExactCheckAltStatusScheduleStack',
  ]);
  for (const s of statements) {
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
  const actions = statements.flatMap((s) => arr(s.Action)).sort();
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
    'iam:PassRole',
    'iam:PutRolePolicy',
    'iam:TagRole',
    'scheduler:CreateSchedule',
    'scheduler:GetSchedule',
    'scheduler:UpdateSchedule',
  ]);
  // No delete anywhere: a failed create stays for the owner to inspect.
  assert.equal(actions.some((a) => /Delete/.test(a)), false);
});

test('PassRole is limited to the scheduler service', () => {
  const pass = statements.find((s) => arr(s.Action).includes('iam:PassRole'));
  assert.deepEqual(arr(pass.Action), ['iam:PassRole']);
  assert.deepEqual(pass.Condition, { StringEquals: { 'iam:PassedToService': 'scheduler.amazonaws.com' } });
});

test('the stack, role and schedule names match the template', () => {
  const template = read('aws/production/checkalt-status-reconcile-schedule.yaml');
  assert.match(template, /RoleName: checksops-production-checkalt-status-schedule\n/);
  assert.match(template, /Name: checksops-production-checkalt-status-reconcile\n/);
  assert.match(template, /\(stack\n\s+checksops-production-checkalt-status-schedule\)/);
});

test('the runbook and the README document the one-time IAM step and the guarded workflow', () => {
  for (const rel of ['ops/checkalt-status-reconcile-schedule.md', 'ops/deployment-guard/README.md', 'aws/production-lambda-overlay/README.md']) {
    const doc = read(rel);
    assert.ok(doc.includes('guarded-production-checkalt-schedule.yml'), rel);
  }
  const runbook = read('ops/checkalt-status-reconcile-schedule.md');
  for (const phrase of ['CREATE CHECKALT STATUS SCHEDULE IN PRODUCTION', 'PAUSE CHECKALT STATUS SCHEDULE IN PRODUCTION', 'RESUME CHECKALT STATUS SCHEDULE IN PRODUCTION']) {
    assert.ok(runbook.includes(phrase), phrase);
  }
  assert.doesNotMatch(runbook, /has no guarded\s+CloudFormation workflow/);
});

test('the runbook records the production IAM step, inspect, create and verify without an id', () => {
  const runbook = read('ops/checkalt-status-reconcile-schedule.md');
  const writer = read('scripts/deployment-guard/production-checkalt-schedule.mjs');
  const pinned = writer.match(/export const TEMPLATE_SHA256 = '([0-9a-f]{64})';/)[1];
  // Record 2026-12-17: the IAM policy is attached and the stack is created and verified; no deposit seen cleared yet.
  const record = runbook.slice(runbook.indexOf('## Record\n'));
  assert.ok(runbook.indexOf('## Record\n') > 0);
  assert.ok(record.includes('**Production: created and switched on, 2026-12-17.**'));
  assert.ok(record.includes(pinned), 'the record names the pinned template sha256');
  // The IAM document hash is re-derived from the committed statements, in file order.
  const policy = JSON.parse(read('aws/production-lambda-overlay/policies/permissions-policy.json'));
  const attached = policy.Statement.filter((s) => /CheckAltStatusSchedule/.test(s.Sid));
  assert.equal(attached.length, 8);
  const documentSha = createHash('sha256').update(JSON.stringify({ Version: policy.Version, Statement: attached })).digest('hex');
  assert.ok(record.includes(documentSha), 'the record names the attached policy document sha256');
  for (const evidence of [
    'ChecksOpsProductionCheckAltStatusScheduleDeploy', 'Yes, add the permissions', '49968483376', 'AccessDenied',
    '49968829027', 'e0a8ad07e3a3371fe6d0e103dfb4a29cc4050a3caeaffad8feecf28f114df9a9', '49969212176',
    '67c35fa296f9ac7b4d0ca4dd86d155844b97000d', '49846230950', 'CREATE_COMPLETE', 'VERIFIED',
    '99d2ad8b1d72dcba2d4089365b2c7d2c3a973ac44aed58d4e9e1b743e0bb08d2', 'rate(30 minutes)', 'committed nowhere',
    'not read when this was recorded',
  ]) assert.ok(record.includes(evidence), evidence);
  assert.doesNotMatch(runbook, /single remaining manual step/);
  // No tenant, actor, deposit or RevisionId UUID in the runbook.
  assert.doesNotMatch(runbook, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  for (const rel of ['ops/deployment-guard/README.md', 'aws/production-lambda-overlay/README.md']) {
    assert.ok(read(rel).includes('ChecksOpsProductionCheckAltStatusScheduleDeploy'), rel);
  }
  assert.doesNotMatch(read('aws/production-lambda-overlay/README.md'), /\*CheckAltStatusSchedule\*`\) are[\s\S]{0,200}not on the live role/);
});
