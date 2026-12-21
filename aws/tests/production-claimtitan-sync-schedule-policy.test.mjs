import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  ROLE_ARN,
  SCHEDULE_NAME,
  STACK_NAME,
} from '../../scripts/deployment-guard/production-claimtitan-sync-schedule.mjs';

const read = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const POLICY_REL = 'aws/production-lambda-overlay/policies/claimtitan-sync-schedule-policy.json';
const POLICY = JSON.parse(read(POLICY_REL));
const STACK_ARN = `arn:aws:cloudformation:us-east-1:806168576068:stack/${STACK_NAME}/*`;
const SCHEDULE_ARN = `arn:aws:scheduler:us-east-1:806168576068:schedule/default/${SCHEDULE_NAME}`;
const arr = (v) => (Array.isArray(v) ? v : [v]);

// A separate policy for the deploy role ChecksOpsGitHubProductionLambdaOverlay: the owner creates
// exactly this file once as the managed policy ChecksOpsProductionClaimTitanSyncScheduleDeploy and
// attaches it (ops/claimtitan-sync-schedule.md). The role's main policy (permissions-policy.json)
// does not change.

test('the policy is its own document, small enough to attach as one inline policy', () => {
  assert.equal(POLICY.Version, '2012-10-17');
  assert.ok(JSON.stringify(POLICY).length < 10_240, 'inline role policy size limit');
  const main = JSON.parse(read('aws/production-lambda-overlay/policies/permissions-policy.json'));
  assert.equal(main.Statement.some((s) => /ClaimTitanSync/.test(s.Sid)), false, 'the main policy carries no ClaimTitan sync statement');
  const sids = new Set(main.Statement.map((s) => s.Sid));
  for (const s of POLICY.Statement) assert.equal(sids.has(s.Sid), false, `${s.Sid} does not collide with the main policy`);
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
  const template = read('aws/production/claimtitan-sync-schedule.yaml');
  assert.match(template, /RoleName: checksops-production-claimtitan-sync-schedule\n/);
  assert.match(template, /Name: checksops-production-claimtitan-sync\n/);
  assert.match(template, /\(stack\n\s+checksops-production-claimtitan-sync-schedule\)/);
});

test('the runbook and the READMEs document the one-time IAM step and the guarded workflow', () => {
  for (const rel of ['ops/claimtitan-sync-schedule.md', 'ops/deployment-guard/README.md', 'aws/production-lambda-overlay/README.md']) {
    const doc = read(rel);
    assert.ok(doc.includes('guarded-production-claimtitan-sync-schedule.yml'), rel);
    assert.ok(doc.includes('claimtitan-sync-schedule-policy.json'), rel);
  }
  const runbook = read('ops/claimtitan-sync-schedule.md');
  for (const phrase of ['CREATE CLAIMTITAN SYNC SCHEDULE IN PRODUCTION', 'PAUSE CLAIMTITAN SYNC SCHEDULE IN PRODUCTION', 'RESUME CLAIMTITAN SYNC SCHEDULE IN PRODUCTION']) {
    assert.ok(runbook.includes(phrase), phrase);
  }
  assert.ok(runbook.includes('ChecksOpsProductionClaimTitanSyncScheduleDeploy'), 'the managed policy the owner creates and attaches');
  assert.ok(runbook.includes('--role-name ChecksOpsGitHubProductionLambdaOverlay'), 'attached to the production deploy role');
  // The flag is a separate production configuration change, and nothing here is applied yet.
  assert.ok(runbook.includes('APPLY API CONFIGURATION TO PRODUCTION'));
});

test('the production create names the staging create run as its staging acceptance', () => {
  const runbook = read('ops/claimtitan-sync-schedule.md');
  // The runbook names the run as an inline code span (`...`), the form the create step copies.
  assert.match(runbook, /`https:\/\/github\.com\/michaelcarletta-cmd\/ChecksOps\/actions\/runs\/50721329799`/);
});

test('the runbook records the production create (run 50849573769), the refused first run and what was not verified', () => {
  const runbook = read('ops/claimtitan-sync-schedule.md');
  const writer = read('scripts/deployment-guard/production-claimtitan-sync-schedule.mjs');
  const pinned = writer.match(/export const TEMPLATE_SHA256 = '([0-9a-f]{64})';/)[1];
  for (const evidence of [
    '## Record: production create, 2026-12-21', '50844545257', '50844894473', '50845073428',
    '50849397979', '50849573769', '156942751589', '59f29a74bd6e4a6d75640466fc83a0ee9eb075ac',
    'CREATE CLAIMTITAN SYNC SCHEDULE IN PRODUCTION', pinned,
    "'Description'\n  length is greater than 1024",
    'ac1b3975bd08039344937ce15dd5d86ef139870fb3bc16c0fba9f7b85d11ed1f',
    '6a025e5c5f4cefeaa01c5905145c3d4bde9d4685756cb17e030a6226393e02cd',
    '96c0659f8164664f38e8fca4330a99887a25482c1a4aec818c957ce78f64621e',
    '9fd28689-704a-4dab-a175-e1371047716e', 'ChecksOpsProductionClaimTitanSyncScheduleDeploy',
    'Not verified in production: no note has been sent',
  ]) assert.ok(runbook.includes(evidence), evidence);
  // The flag (step 6) is recorded: plan #2681, apply run 50856770238.
  for (const evidence of ['- **Flag (step 6)**', '#2681', '50853652274', '50856476220', 'apply run\n  [50856770238]', '0b0c3023-a48c-476e-98d4-a61031428298']) {
    assert.ok(runbook.includes(evidence), evidence);
  }
  assert.equal(runbook.includes('is not set on the\nprep Lambda'), false);
  assert.equal(runbook.includes('Nothing in this section is applied yet'), false);
});

test('the production record names the policy file sha256 derived from its bytes', async () => {
  const { createHash } = await import('node:crypto');
  const sha = createHash('sha256').update(fs.readFileSync(new URL(`../../${POLICY_REL}`, import.meta.url))).digest('hex');
  assert.ok(read('ops/claimtitan-sync-schedule.md').includes(sha));
});
