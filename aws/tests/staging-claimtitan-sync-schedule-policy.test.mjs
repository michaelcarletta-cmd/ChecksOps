import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  ROLE_ARN,
  SCHEDULE_NAME,
  STACK_NAME,
} from '../../scripts/deployment-guard/staging-claimtitan-sync-schedule.mjs';

const read = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const POLICY_REL = 'ops/claimtitan-sync-schedule/staging-deploy-policy.json';
const POLICY = JSON.parse(read(POLICY_REL));
const STACK_ARN = `arn:aws:cloudformation:us-east-1:806168576068:stack/${STACK_NAME}/*`;
const SCHEDULE_ARN = `arn:aws:scheduler:us-east-1:806168576068:schedule/default/${SCHEDULE_NAME}`;
const arr = (v) => (Array.isArray(v) ? v : [v]);

// A separate inline policy for the staging deploy role ChecksOpsGitHubStagingLambdaOverlay: the owner
// attaches exactly this file once (ops/claimtitan-sync-schedule.md). The role's existing policy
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
    'CreateExactClaimTitanSyncScheduleRole',
    'CreateExactClaimTitanSyncScheduleStack',
    'CreateUpdateExactClaimTitanSyncSchedule',
    'InspectExactClaimTitanSyncSchedule',
    'InspectExactClaimTitanSyncScheduleRole',
    'InspectExactClaimTitanSyncScheduleStack',
    'PassClaimTitanSyncScheduleRoleToSchedulerOnly',
    'UpdateExactClaimTitanSyncScheduleStack',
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
  const template = read('aws/staging/claimtitan-sync-schedule.yaml');
  assert.match(template, /RoleName: checksops-staging-claimtitan-sync-schedule\n/);
  assert.match(template, /Name: checksops-staging-claimtitan-sync\n/);
  assert.match(template, /\(stack\n\s+checksops-staging-claimtitan-sync-schedule\)/);
});

test('the runbook and the README document the one-time IAM step and the guarded workflow', () => {
  for (const rel of ['ops/claimtitan-sync-schedule.md', 'ops/deployment-guard/README.md']) {
    const doc = read(rel);
    assert.ok(doc.includes('guarded-staging-claimtitan-sync-schedule.yml'), rel);
    assert.ok(doc.includes('ops/claimtitan-sync-schedule/staging-deploy-policy.json'), rel);
  }
  const runbook = read('ops/claimtitan-sync-schedule.md');
  for (const phrase of ['CREATE CLAIMTITAN SYNC SCHEDULE IN STAGING', 'PAUSE CLAIMTITAN SYNC SCHEDULE IN STAGING', 'RESUME CLAIMTITAN SYNC SCHEDULE IN STAGING']) {
    assert.ok(runbook.includes(phrase), phrase);
  }
  assert.ok(runbook.includes('ClaimTitanSyncScheduleDeploy'), 'the inline policy name the owner attaches');
  // Staging only: the sync flag is a separate guarded configuration change, and production is not covered here.
  assert.ok(runbook.includes('AWS_CLAIMTITAN_SYNC_ENABLED'), 'the flag is named as a separate step');
  assert.ok(runbook.includes('apply run\n  [50798361169]'), 'the staging flag apply is recorded');
});

test('the runbook records the staging create (run 50721329799) with the pinned template and what was not verified', () => {
  const runbook = read('ops/claimtitan-sync-schedule.md');
  const writer = read('scripts/deployment-guard/staging-claimtitan-sync-schedule.mjs');
  const pinned = writer.match(/export const TEMPLATE_SHA256 = '([0-9a-f]{64})';/)[1];
  for (const evidence of [
    '## Record: staging create, 2026-12-21', '50720530523', '50721329799', '156514048291',
    '8b31a0665d472359a31d5b49488188c7a87b6d44', 'CREATE CLAIMTITAN SYNC SCHEDULE IN STAGING', pinned,
    'b2bc70d3a72dc228dc9e6da5fcde5d7e34dc68a330275bf857c459d2b9dc043f',
    'a3e2c875c1e84a4590d2450b2eb7b7cac083f8e5fbfc8bbbfea9685cbdb4ba7c',
    '34a8345d-7791-41b4-8fe9-a79cbb1a91df', 'ChecksOpsStagingClaimTitanSyncScheduleDeploy',
    'no note has been sent to ClaimTitan',
  ]) assert.ok(runbook.includes(evidence), evidence);
});

test('the record names the policy file sha256 derived from its bytes', async () => {
  const { createHash } = await import('node:crypto');
  const sha = createHash('sha256').update(fs.readFileSync(new URL(`../../${POLICY_REL}`, import.meta.url))).digest('hex');
  assert.ok(read('ops/claimtitan-sync-schedule.md').includes(sha));
});
