import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ACTOR_RE,
  EXPECTED_INPUT_SHAPE,
  SCHEDULE_EXPRESSIONS,
  TENANT_IDS_MAX,
  PREP_LAMBDA_ARN,
  ROLE_NAME,
  ROLE_ARN,
  SCHEDULE_DEPLOYMENT_TYPE,
  SCHEDULE_NAME,
  SCHEDULE_TARGET_COMPONENT,
  STACK_NAME,
  TEMPLATE_PATH,
  TEMPLATE_SHA256,
  assertExpectedAfter,
  classify,
  createStackArgs,
  expectedInputFor,
  main as writer,
  normalizeSnapshot,
  ownedComponentsFor,
  parseTenantIds,
  readTemplate,
  snapshotFingerprint,
  tenantIdsError,
  updateStackArgs,
  validateActor,
  waitForStack,
} from '../../scripts/deployment-guard/production-auto-payout-schedule.mjs';
import {
  CREATE_PHRASE,
  PAUSE_PHRASE,
  RESUME_PHRASE,
  approvalPhraseFor,
  run as preflight,
  validateChangeInputs,
  validateScheduleParameters,
  workflowIdentity,
} from '../../scripts/deployment-guard/github-production-auto-payout-schedule.mjs';
// The practice job's schedule tooling: its phrases and names must never be accepted here, nor these there.
import * as dryRunPreflight from '../../scripts/deployment-guard/github-production-auto-payout-dry-run-schedule.mjs';
import * as dryRunWriter from '../../scripts/deployment-guard/production-auto-payout-dry-run-schedule.mjs';
import { CODES } from '../../scripts/deployment-guard/lib/errors.mjs';
import { DEPLOYMENT_TYPES } from '../../scripts/deployment-guard/lib/identity.mjs';
import { acquireLease } from '../../scripts/deployment-guard/lib/lease.mjs';
import { issueReceipt } from '../../scripts/deployment-guard/lib/receipt.mjs';

const dryRun = { ...dryRunWriter, ...dryRunPreflight };
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SHA = 'c'.repeat(40);
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49658717353';
const WORKFLOW = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/guarded-production-auto-payout-schedule.yml'), 'utf8');
const TEMPLATE = readTemplate(REPO_ROOT);
// The template renders the event with !Sub: ${ActorApplicationUserId} and ${Tenants}, where Tenants is
// !Join ['","', !Ref TenantIds]. renderInput does the same substitution CloudFormation does.
const TEMPLATE_INPUT = TEMPLATE.body.match(/^\s+Input: !Sub\n\s+- '(\{.*\})'\n\s+- Tenants: !Join \['","', !Ref TenantIds\]\n/m)[1];
// Made-up ids for these tests only; no real actor or tenant id is committed anywhere.
const ACTOR = '11111111-1111-4111-8111-111111111111';
const TENANTS = Object.freeze(['22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333']);
const tenantN = (n) => `44444444-4444-4444-8444-${String(n).padStart(12, '0')}`;
const renderInput = (actor = ACTOR, tenants = TENANTS) => TEMPLATE_INPUT
  .replaceAll('${ActorApplicationUserId}', actor)
  .replaceAll('${Tenants}', tenants.join('","'));

const LAMBDA = { FunctionName: 'checksops-production-prep-api', CodeSha256: 'VvBVrNFLXgcJsip5yc4fFlsRmD24MSJYO9ql4TBT0GY=', RevisionId: 'af5994aa-e9b7-43c6-82ad-fd8d3c3d872b' };

function absent(lambda = LAMBDA) {
  return normalizeSnapshot({ stack: null, stackTemplateBody: null, role: null, rolePolicy: null, schedule: null, lambda });
}

function raw({ state = 'ENABLED', expression = 'cron(5/10 * * * ? *)', status = 'CREATE_COMPLETE', templateBody = TEMPLATE.body, lambda = LAMBDA, actor = ACTOR, tenants = TENANTS, input = renderInput(actor, tenants) } = {}) {
  return {
    stack: {
      StackName: STACK_NAME,
      StackId: `arn:aws:cloudformation:us-east-1:806168576068:stack/${STACK_NAME}/0b1c2d3e-0000-0000-0000-000000000000`,
      StackStatus: status,
      Parameters: [
        { ParameterKey: 'ActorApplicationUserId', ParameterValue: actor },
        { ParameterKey: 'TenantIds', ParameterValue: tenants.join(',') },
        { ParameterKey: 'ScheduleState', ParameterValue: state },
        { ParameterKey: 'ScheduleExpression', ParameterValue: expression },
      ],
    },
    stackTemplateBody: templateBody,
    role: { Role: {
      RoleName: 'checksops-production-auto-payout-schedule',
      Arn: ROLE_ARN,
      AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Principal: { Service: 'scheduler.amazonaws.com' }, Action: 'sts:AssumeRole', Condition: { StringEquals: { 'aws:SourceAccount': '806168576068' } } }] },
    } },
    rolePolicy: { PolicyDocument: { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: 'lambda:InvokeFunction', Resource: PREP_LAMBDA_ARN }] } },
    schedule: {
      Name: SCHEDULE_NAME,
      GroupName: 'default',
      State: state,
      ScheduleExpression: expression,
      ScheduleExpressionTimezone: 'America/New_York',
      FlexibleTimeWindow: { Mode: 'OFF' },
      Target: {
        Arn: PREP_LAMBDA_ARN,
        RoleArn: ROLE_ARN,
        RetryPolicy: { MaximumEventAgeInSeconds: 60, MaximumRetryAttempts: 0 },
        Input: input,
      },
    },
    lambda,
  };
}

const live = (opts) => normalizeSnapshot(raw(opts));

// --- template pin and the event it sends --------------------------------------------------------

test('the template on this checkout is the pinned bytes (derived from the file, LF checkout)', () => {
  const bytes = fs.readFileSync(path.join(REPO_ROOT, TEMPLATE_PATH));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), TEMPLATE_SHA256);
  assert.equal(TEMPLATE.sha256, TEMPLATE_SHA256);
  assert.equal(bytes.includes(0x0d), false, 'CRLF checkout changes the pinned hash');
});

test('the schedule sends exactly the event auto-payout.mjs accepts, with the actor and the tenants, and index.mjs routes it to the job', async () => {
  const event = JSON.parse(renderInput());
  assert.deepEqual(event, expectedInputFor(ACTOR, TENANTS));
  assert.deepEqual(event, { ...EXPECTED_INPUT_SHAPE, actor_application_user_id: ACTOR, tenant_ids: [...TENANTS] });
  // The actor and the tenants, no limit, no secret.
  assert.deepEqual(Object.keys(event).sort(), ['actor_application_user_id', 'checksops_scheduler', 'job', 'rawPath', 'requestContext', 'tenant_ids']);
  assert.deepEqual(event.requestContext, { http: { method: 'POST' } });
  // One tenant and the most the writer allows both render to a JSON array of exactly those ids, in order.
  const many = Array.from({ length: TENANT_IDS_MAX }, (_, i) => tenantN(i));
  for (const tenants of [[TENANTS[0]], many]) {
    assert.deepEqual(JSON.parse(renderInput(ACTOR, tenants)).tenant_ids, tenants);
  }
  // The template carries the two placeholders once each and no id of its own.
  assert.equal(TEMPLATE_INPUT.split('${ActorApplicationUserId}').length, 2);
  assert.equal(TEMPLATE_INPUT.split('${Tenants}').length, 2);
  assert.ok(TEMPLATE_INPUT.includes('"actor_application_user_id":"${ActorApplicationUserId}","tenant_ids":["${Tenants}"]}'));
  assert.doesNotMatch(TEMPLATE.body, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  // The job's own guard accepts this exact event and reads the actor and the tenants from the fields the template
  // writes, through the practice job's readers (auto-payout.mjs only imports when the API package's dependencies
  // are installed; the source pins the shape either way). The job's own behaviour is tested in auto-payout.test.mjs.
  const job = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/auto-payout.mjs'), 'utf8');
  assert.ok(job.includes("export const AUTO_PAYOUT_JOB = 'auto-payout';"));
  assert.ok(job.includes("if (event.checksops_scheduler !== 'eventbridge-scheduler' || event.job !== AUTO_PAYOUT_JOB) return false;"));
  assert.ok(job.includes('if (event.rawPath !== `/scheduled/${AUTO_PAYOUT_JOB}`) return false;'));
  assert.ok(job.includes('const actorId = dryRunActorOf(event);'));
  assert.ok(job.includes('const tenantIds = dryRunTenantsOf(event);'));
  assert.match(job, /import \{[^}]*\bdryRunActorOf,\s+dryRunTenantsOf,[^}]*\} from '\.\/auto-payout-dry-run\.mjs';/);
  const readers = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/auto-payout-dry-run.mjs'), 'utf8');
  assert.ok(readers.includes('const raw = event?.actor_application_user_id ?? null;'));
  assert.ok(readers.includes('const raw = event?.tenant_ids;'));
  // The job takes no more tenants than the writer allows, and the event carries no limit (the job's default applies).
  assert.equal(Number(readers.match(/export const AUTO_PAYOUT_DRY_RUN_MAX_TENANTS = (\d+);/)[1]), TENANT_IDS_MAX);
  assert.equal(Object.hasOwn(event, 'limit'), false);
  let accepts = null;
  let actorOf = null;
  let tenantsOf = null;
  let dryRunAccepts = null;
  try {
    ({ isAutoPayoutInvocation: accepts } = await import('../functions/api/auto-payout.mjs'));
    ({ dryRunActorOf: actorOf, dryRunTenantsOf: tenantsOf, isAutoPayoutDryRunInvocation: dryRunAccepts } = await import('../functions/api/auto-payout-dry-run.mjs'));
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  }
  if (accepts) {
    assert.equal(accepts(event), true);
    assert.equal(actorOf(event), ACTOR);
    assert.deepEqual(tenantsOf(event), TENANTS);
    assert.deepEqual(tenantsOf(JSON.parse(renderInput(ACTOR, many))), many);
    assert.equal(accepts({ ...event, requestContext: { ...event.requestContext, apiId: 'a' } }), false);
    assert.equal(accepts({ ...event, job: 'endorsement-reminders' }), false);
    // Neither job takes the other's event: this schedule cannot start the practice job, nor the practice
    // schedule this one.
    assert.equal(dryRunAccepts(event), false);
    assert.equal(accepts({ ...event, job: 'auto-payout-dry-run', rawPath: '/scheduled/auto-payout-dry-run' }), false);
    assert.equal(accepts({ ...event, job: 'auto-payout-dry-run' }), false);
    assert.equal(accepts({ ...event, rawPath: '/scheduled/auto-payout-dry-run' }), false);
  }
  // One run starts nothing late in the API Lambda's 29 s timeout, claims one check and sends at most one payment.
  const cutoff = Number(job.match(/export const AUTO_PAYOUT_START_CUTOFF_MS = (\d+);/)[1]);
  assert.ok(cutoff < 29_000, 'nothing is started near the function timeout');
  assert.equal(Number(job.match(/export const AUTO_PAYOUT_CLAIM_LIMIT = (\d+);/)[1]), 1);
  assert.equal(Number(job.match(/export const AUTO_PAYOUT_MAX_PROVIDER_SENDS = (\d+);/)[1]), 1);
  const index = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/index.mjs'), 'utf8');
  const hook = index.indexOf("if (path === '/scheduled/auto-payout')");
  assert.ok(hook > 0 && hook < index.indexOf("if (path.startsWith('/scheduled'))"), 'routed before the shared-secret /scheduled router');
  assert.match(index.slice(hook, hook + 400), /if \(isAutoPayoutInvocation\(event\)\) \{/);
});

test('the schedule runs every 10 minutes at most, and the job is off until its flag is set', () => {
  const t = TEMPLATE.body;
  assert.match(t, /ScheduleExpressionTimezone: America\/New_York\n/);
  assert.deepEqual(SCHEDULE_EXPRESSIONS, ['cron(5/10 * * * ? *)', 'cron(5/30 * * * ? *)', 'cron(5 * * * ? *)']);
  for (const expression of SCHEDULE_EXPRESSIONS) {
    assert.ok(t.includes(`      - ${expression}\n`), expression);
    assert.match(expression, /^cron\((5\/10|5\/30|5) \* \* \* \? \*\)$/, 'never more often than every 10 minutes');
  }
  assert.ok(t.includes('The job does nothing unless\n  AWS_AUTO_PAYOUT_ENABLED is "true" on the function.'));
  const job = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/auto-payout.mjs'), 'utf8');
  assert.ok(job.includes('AWS_AUTO_PAYOUT_ENABLED'));
});

test('the two parameters have no default: the actor id pattern is the writer\'s, the tenants are a CommaDelimitedList', () => {
  const t = TEMPLATE.body;
  const block = (name) => t.slice(t.indexOf(`  ${name}:\n`), t.indexOf('\n  Schedule', t.indexOf(`  ${name}:\n`)));
  const actor = block('ActorApplicationUserId').slice(0, block('ActorApplicationUserId').indexOf('  TenantIds:\n'));
  const tenants = block('TenantIds');
  assert.match(actor, /^ {2}ActorApplicationUserId:\n {4}Type: String\n {4}AllowedPattern: '(.+)'\n/);
  assert.equal(actor.match(/AllowedPattern: '(.+)'\n/)[1], ACTOR_RE.source, 'the writer checks the same pattern');
  assert.match(tenants, /^ {2}TenantIds:\n {4}Type: CommaDelimitedList\n/);
  for (const [name, text] of [['ActorApplicationUserId', actor], ['TenantIds', tenants]]) {
    assert.doesNotMatch(text, /^ {4}Default:/m, `${name} has no default`);
  }
  assert.equal([...t.matchAll(/^ {4}Default: /gm)].length, 2, 'only ScheduleState and ScheduleExpression have a default');
  assert.equal([...t.matchAll(/^ {2}[A-Za-z]+:\n {4}Type: (String|CommaDelimitedList)\n/gm)].length, 4, 'four parameters');
});

test('actor and tenant validation: lower-case UUIDs, 1 to 25 tenants, no duplicates, nothing normalized', () => {
  assert.equal(validateActor(ACTOR), true);
  for (const bad of ['', null, undefined, ACTOR.toUpperCase().replace(/1/g, 'A'), 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaA', ` ${ACTOR}`, `${ACTOR}\n`, 'not-a-uuid', ACTOR.replace(/-/g, ''), [ACTOR], 7]) {
    assert.equal(validateActor(bad), false, String(bad));
  }
  assert.equal(tenantIdsError([TENANTS[0]]), null);
  assert.equal(tenantIdsError([...TENANTS]), null);
  assert.equal(tenantIdsError(Array.from({ length: 25 }, (_, i) => tenantN(i))), null);
  assert.equal(tenantIdsError(Array.from({ length: 26 }, (_, i) => tenantN(i))), 'tenant_ids_too_many');
  for (const none of [[], null, undefined, '', TENANTS.join(',')]) assert.equal(tenantIdsError(none), 'tenant_ids_required', String(none));
  for (const bad of [[''], [TENANTS[0], ''], [` ${TENANTS[0]}`], [`${TENANTS[0]} `], ['AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA'], ['not-a-uuid'], [TENANTS[0], 7], [TENANTS[0], null], [`${TENANTS[0]}","x`], ['*']]) {
    assert.equal(tenantIdsError(bad), 'tenant_id_invalid', JSON.stringify(bad));
  }
  assert.equal(tenantIdsError([TENANTS[0], TENANTS[1], TENANTS[0]]), 'tenant_ids_duplicate');
  // The workflow input and the stack parameter are one comma-separated string; a space or a trailing comma is an invalid item, not trimmed.
  assert.deepEqual(parseTenantIds(TENANTS.join(',')), [...TENANTS]);
  assert.deepEqual(parseTenantIds(''), []);
  assert.deepEqual(parseTenantIds(undefined), []);
  assert.equal(tenantIdsError(parseTenantIds(TENANTS.join(', '))), 'tenant_id_invalid');
  assert.equal(tenantIdsError(parseTenantIds(`${TENANTS[0]},`)), 'tenant_id_invalid');
  assert.equal(tenantIdsError(parseTenantIds(`${TENANTS[0]},${TENANTS[0]}`)), 'tenant_ids_duplicate');
  // The preflight refuses with INVALID_MANIFEST and names the code; create needs both, the other modes take neither.
  const refuses = (args, code) => assert.throws(() => validateScheduleParameters(args), (e) => e.code === CODES.INVALID_MANIFEST && e.details.code === code, code);
  assert.doesNotThrow(() => validateScheduleParameters({ mode: 'create', actor: ACTOR, tenants: [...TENANTS] }));
  refuses({ mode: 'create', actor: '', tenants: [...TENANTS] }, 'actor_invalid');
  refuses({ mode: 'create', actor: ACTOR, tenants: [] }, 'tenant_ids_required');
  refuses({ mode: 'create', actor: ACTOR, tenants: Array.from({ length: 26 }, (_, i) => tenantN(i)) }, 'tenant_ids_too_many');
  refuses({ mode: 'create', actor: ACTOR, tenants: ['x'] }, 'tenant_id_invalid');
  refuses({ mode: 'create', actor: ACTOR, tenants: [TENANTS[0], TENANTS[0]] }, 'tenant_ids_duplicate');
  for (const mode of ['inspect', 'set-state']) {
    assert.doesNotThrow(() => validateScheduleParameters({ mode, actor: '', tenants: [] }));
    refuses({ mode, actor: ACTOR, tenants: [] }, 'schedule_parameters_not_allowed');
    refuses({ mode, actor: '', tenants: [...TENANTS] }, 'schedule_parameters_not_allowed');
  }
});

test('the template: one role that may only invoke the prep Lambda, one schedule, no retry, default ENABLED every 10 minutes', () => {
  const t = TEMPLATE.body;
  assert.match(t, /RoleName: checksops-production-auto-payout-schedule\n/);
  assert.match(t, /Name: checksops-production-auto-payout\n/);
  assert.match(t, /Service: scheduler\.amazonaws\.com\n\s+Action: sts:AssumeRole\n\s+Condition:\n\s+StringEquals:\n\s+aws:SourceAccount: !Ref AWS::AccountId\n/);
  assert.match(t, /- PolicyName: invoke-prep-api-only\n/);
  assert.equal([...t.matchAll(/Action: /g)].length, 2, 'sts:AssumeRole in the trust and lambda:InvokeFunction in the policy, nothing else');
  assert.match(t, /Action: lambda:InvokeFunction\n\s+Resource: !Sub arn:aws:lambda:\$\{AWS::Region\}:\$\{AWS::AccountId\}:function:checksops-production-prep-api\n/);
  assert.equal([...t.matchAll(/^ {2}[A-Za-z]+:\n {4}Type: AWS::/gm)].length, 2, 'two resources');
  assert.match(t, /ScheduleState:\n\s+Type: String\n\s+Default: ENABLED\n/);
  assert.match(t, /ScheduleExpression:\n\s+Type: String\n\s+Default: cron\(5\/10 \* \* \* \? \*\)\n/);
  assert.match(t, /MaximumRetryAttempts: 0\n\s+MaximumEventAgeInSeconds: 60\n/);
  assert.match(t, /FlexibleTimeWindow:\n\s+Mode: 'OFF'\n/);
  // CloudFormation refuses a template Description longer than 1024 bytes (the folded text, lines joined by one space).
  const description = t.slice(t.indexOf('Description: >\n') + 'Description: >\n'.length, t.indexOf('\n\nParameters:\n')).split('\n').map((line) => line.trim()).join(' ');
  assert.ok(description.startsWith('Live auto-payout job for production') && description.endsWith('without deleting it.'));
  assert.ok(Buffer.byteLength(description) < 1024, `template Description is ${Buffer.byteLength(description)} bytes`);
  // Every other Description in the template (the parameters', the schedule's own, which EventBridge Scheduler caps at
  // 512) is far below the same limit.
  const others = [...t.matchAll(/^ +Description: (?!>)(.+)$/gm)].map((m) => m[1]);
  const folded = [...t.matchAll(/^( +)Description: >\n((?:\1 {2}.*\n)+)/gm)].map((m) => m[2].split('\n').map((line) => line.trim()).join(' ').trim());
  assert.equal(others.length + folded.length, 3, 'the two parameter descriptions and the schedule description');
  for (const text of [...others, ...folded]) assert.ok(Buffer.byteLength(text) < 512, text.slice(0, 40));
});

test('cloudformation is a registered deployment type, so the receipts can validate', () => {
  assert.ok(DEPLOYMENT_TYPES.includes(SCHEDULE_DEPLOYMENT_TYPE));
});

// --- classification -----------------------------------------------------------------------------

test('classify: ABSENT before create, LIVE for the pinned stack, BLOCKED on partial or drifted state', () => {
  assert.equal(classify(absent()).state, 'ABSENT');
  assert.equal(classify(live()).state, 'LIVE');
  assert.equal(classify(live({ state: 'DISABLED' })).state, 'LIVE');
  assert.equal(classify(live({ status: 'UPDATE_COMPLETE' })).state, 'LIVE');
  assert.equal(classify(live({ expression: 'cron(5 * * * ? *)' })).state, 'LIVE');
  assert.equal(classify(live({ tenants: [TENANTS[0]] })).state, 'LIVE');
  assert.equal(classify(live({ tenants: Array.from({ length: 25 }, (_, i) => tenantN(i)) })).state, 'LIVE');
  assert.equal(classify(live({ expression: 'rate(30 seconds)' })).state, 'BLOCKED');
  assert.equal(classify(live({ expression: 'cron(0/15 9-10 * * ? *)' })).state, 'BLOCKED');
  // The auto-deposit schedule's minutes are not this schedule's: the two never share a minute.
  assert.equal(classify(live({ expression: 'cron(0/10 * * * ? *)' })).state, 'BLOCKED');
  assert.equal(classify(live({ expression: 'cron(0 * * * ? *)' })).state, 'BLOCKED');
  assert.equal(classify(live({ expression: 'cron(30 9 * * ? *)'.replace('30 9', '* *') })).state, 'BLOCKED');
  // A stack whose parameters could not have come from this writer is drift, even when the schedule matches them.
  assert.equal(classify(live({ tenants: Array.from({ length: 26 }, (_, i) => tenantN(i)) })).problems.includes('stack_tenant_ids_invalid'), true);
  assert.equal(classify(live({ tenants: [TENANTS[0], TENANTS[0]] })).problems.includes('stack_tenant_ids_invalid'), true);
  assert.equal(classify(live({ tenants: [] })).problems.includes('stack_tenant_ids_invalid'), true);
  assert.equal(classify(live({ actor: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA' })).problems.includes('stack_actor_invalid'), true);
  assert.equal(classify(absent({ ...LAMBDA, RevisionId: null })).state, 'BLOCKED');
  for (const status of ['CREATE_IN_PROGRESS', 'CREATE_FAILED', 'ROLLBACK_COMPLETE', 'UPDATE_ROLLBACK_COMPLETE', 'UPDATE_IN_PROGRESS']) {
    assert.equal(classify(live({ status })).state, 'BLOCKED', status);
  }
  assert.equal(classify(live({ templateBody: `${TEMPLATE.body}# edited\n` })).problems.includes('stack_template_drift'), true);
  assert.equal(classify(live({ input: JSON.stringify({ ...expectedInputFor(ACTOR, TENANTS), limit: 100 }) })).problems.includes('schedule_input_drift'), true);
  // The schedule must send the stack's own actor and tenants, in the stack's order.
  assert.equal(classify(live({ input: renderInput(TENANTS[0], TENANTS) })).problems.includes('schedule_input_drift'), true);
  assert.equal(classify(live({ input: renderInput(ACTOR, [TENANTS[1], TENANTS[0]]) })).problems.includes('schedule_input_drift'), true);
  assert.equal(classify(live({ input: renderInput(ACTOR, [TENANTS[0]]) })).problems.includes('schedule_input_drift'), true);
  assert.equal(classify(live({ input: renderInput(ACTOR, [...TENANTS, tenantN(1)]) })).problems.includes('schedule_input_drift'), true);
  const drifts = [
    s => { s.stack = null; },
    s => { s.role = null; },
    s => { s.schedule = null; },
    s => { s.schedule.TargetArn = 'arn:aws:lambda:us-east-1:806168576068:function:other'; },
    s => { s.schedule.RoleArn = 'arn:aws:iam::806168576068:role/other'; },
    s => { s.schedule.Input.job = 'checkalt-poll-deposits'; },
    s => { s.schedule.Input.rawPath = '/scheduled/class-a'; },
    s => { s.schedule.State = 'DISABLED'; },
    s => { s.schedule.ScheduleExpression = 'cron(5 * * * ? *)'; },
    s => { delete s.schedule.Input.tenant_ids; },
    s => { s.schedule.Input.tenant_ids = []; },
    s => { s.schedule.Input.tenant_ids.push(tenantN(9)); },
    s => { delete s.schedule.Input.actor_application_user_id; },
    s => { delete s.stack.Parameters.TenantIds; },
    s => { delete s.stack.Parameters.ActorApplicationUserId; },
    s => { s.stack.Parameters.TenantIds = TENANTS[0]; },
    s => { s.stack.Parameters.ActorApplicationUserId = TENANTS[0]; },
    s => { s.schedule.ScheduleExpressionTimezone = 'UTC'; },
    s => { delete s.schedule.Input.requestContext; },
    s => { s.schedule.RetryPolicy.MaximumRetryAttempts = 3; },
    s => { s.role.InlinePolicy.Statement[0].Resource = '*'; },
    s => { s.role.InlinePolicy.Statement.push({ Effect: 'Allow', Action: 's3:*', Resource: '*' }); },
    s => { s.role.AssumeRolePolicyDocument.Statement[0].Principal = { AWS: '*' }; },
    s => { s.stack.Parameters.Extra = 'x'; },
  ];
  for (const mutate of drifts) {
    const s = live();
    mutate(s);
    assert.equal(classify(s).state, 'BLOCKED', String(mutate));
  }
  // Partial resources without the stack are never ABSENT.
  const roleOnly = absent();
  roleOnly.role = live().role;
  assert.equal(classify(roleOnly).state, 'BLOCKED');
});

// --- exact AWS arguments ------------------------------------------------------------------------

test('create-stack arguments: pinned template body, CAPABILITY_NAMED_IAM, only the actor and tenant parameters, no rollback-delete', () => {
  const args = createStackArgs({ templateBody: TEMPLATE.body, actor: ACTOR, tenants: [...TENANTS] });
  assert.deepEqual(args, [
    'cloudformation', 'create-stack',
    '--stack-name', 'checksops-production-auto-payout-schedule',
    '--template-body', TEMPLATE.body,
    '--capabilities', 'CAPABILITY_NAMED_IAM',
    '--on-failure', 'DO_NOTHING',
    '--parameters', JSON.stringify([
      { ParameterKey: 'ActorApplicationUserId', ParameterValue: ACTOR },
      { ParameterKey: 'TenantIds', ParameterValue: TENANTS.join(',') },
    ]),
  ]);
  assert.equal(createHash('sha256').update(args[5]).digest('hex'), TEMPLATE_SHA256);
  // The argument builder itself refuses a bad actor or tenant list: nothing unvalidated can reach create-stack.
  assert.throws(() => createStackArgs({ templateBody: TEMPLATE.body, actor: 'x', tenants: [...TENANTS] }), /^Error: actor_invalid$/);
  assert.throws(() => createStackArgs({ templateBody: TEMPLATE.body, actor: ACTOR, tenants: [] }), /^Error: tenant_ids_required$/);
  assert.throws(() => createStackArgs({ templateBody: TEMPLATE.body, actor: ACTOR, tenants: Array.from({ length: 26 }, (_, i) => tenantN(i)) }), /^Error: tenant_ids_too_many$/);
  assert.throws(() => createStackArgs({ templateBody: TEMPLATE.body, actor: ACTOR, tenants: [`${TENANTS[0]},ParameterKey=ScheduleState`] }), /^Error: tenant_id_invalid$/);
  assert.throws(() => createStackArgs({ templateBody: TEMPLATE.body, actor: ACTOR, tenants: [TENANTS[0], TENANTS[0]] }), /^Error: tenant_ids_duplicate$/);
});

test('update-stack arguments: previous template, only ScheduleState changes; the actor and the tenants keep their previous values', () => {
  assert.deepEqual(updateStackArgs({ state: 'DISABLED' }), [
    'cloudformation', 'update-stack',
    '--stack-name', 'checksops-production-auto-payout-schedule',
    '--use-previous-template',
    '--capabilities', 'CAPABILITY_NAMED_IAM',
    '--parameters', JSON.stringify([
      { ParameterKey: 'ActorApplicationUserId', UsePreviousValue: true },
      { ParameterKey: 'ScheduleExpression', UsePreviousValue: true },
      { ParameterKey: 'ScheduleState', ParameterValue: 'DISABLED' },
      { ParameterKey: 'TenantIds', UsePreviousValue: true },
    ]),
  ]);
});

test('waitForStack polls until the stack settles and times out instead of retrying', () => {
  const statuses = ['CREATE_IN_PROGRESS', 'CREATE_IN_PROGRESS', 'CREATE_COMPLETE'];
  let sleeps = 0;
  assert.equal(waitForStack({}, { describe: () => statuses.shift(), sleep: () => { sleeps += 1; } }), 'CREATE_COMPLETE');
  assert.equal(sleeps, 2);
  assert.equal(waitForStack({}, { describe: () => 'ROLLBACK_COMPLETE', sleep: () => {} }), 'ROLLBACK_COMPLETE');
  let t = 0;
  assert.throws(() => waitForStack({}, { describe: () => 'CREATE_IN_PROGRESS', sleep: () => {}, now: () => (t += 60_000), timeoutMs: 120_000 }), /stack_wait_timeout/);
});

// --- verify logic -------------------------------------------------------------------------------

test('verify: create must produce exactly the pinned stack, enabled, every 10 minutes, for the requested actor and tenants', () => {
  const want = { mode: 'create', actor: ACTOR, tenants: [...TENANTS] };
  assert.doesNotThrow(() => assertExpectedAfter(absent(), live(), want));
  assert.throws(() => assertExpectedAfter(absent(), live({ state: 'DISABLED' }), want), /post_write_parameters/);
  assert.throws(() => assertExpectedAfter(absent(), live({ expression: 'cron(5 * * * ? *)' }), want), /post_write_parameters/);
  assert.throws(() => assertExpectedAfter(absent(), live({ actor: TENANTS[0] }), want), /post_write_parameters/);
  assert.throws(() => assertExpectedAfter(absent(), live({ tenants: [TENANTS[0]] }), want), /post_write_parameters/);
  assert.throws(() => assertExpectedAfter(absent(), live({ tenants: [TENANTS[1], TENANTS[0]] }), want), /post_write_parameters/);
  assert.throws(() => assertExpectedAfter(absent(), live({ tenants: [...TENANTS, tenantN(1)] }), want), /post_write_parameters/);
  assert.throws(() => assertExpectedAfter(absent(), live(), { mode: 'create', tenants: [...TENANTS] }), /post_write_actor/);
  assert.throws(() => assertExpectedAfter(absent(), live(), { mode: 'create', actor: ACTOR }), /post_write_tenant_ids/);
  assert.throws(() => assertExpectedAfter(absent(), live({ lambda: { ...LAMBDA, RevisionId: 'moved' } }), want), /post_write_lambda_moved/);
  assert.throws(() => assertExpectedAfter(absent(), live({ status: 'ROLLBACK_COMPLETE' }), want), /post_write_not_live/);
  assert.throws(() => assertExpectedAfter(live(), live(), want), /post_write_create_precondition/);
});

test('verify: set-state changes only the state and the stack status', () => {
  const before = live();
  assert.doesNotThrow(() => assertExpectedAfter(before, live({ state: 'DISABLED', status: 'UPDATE_COMPLETE' }), { mode: 'set-state', state: 'DISABLED' }));
  const moved = live({ state: 'DISABLED', status: 'UPDATE_COMPLETE' });
  moved.schedule.RetryPolicy.MaximumEventAgeInSeconds = 600;
  assert.throws(() => assertExpectedAfter(before, moved, { mode: 'set-state', state: 'DISABLED' }), /post_write_not_live|post_write_non_state_drift/);
  const rateMoved = live({ state: 'DISABLED', status: 'UPDATE_COMPLETE', expression: 'cron(5 * * * ? *)' });
  assert.throws(() => assertExpectedAfter(before, rateMoved, { mode: 'set-state', state: 'DISABLED' }), /post_write_non_state_drift/);
  assert.throws(() => assertExpectedAfter(before, live({ state: 'ENABLED', status: 'UPDATE_COMPLETE' }), { mode: 'set-state', state: 'DISABLED' }), /post_write_non_state_drift/);
  // A pause that also changed the actor or the tenants is not a pause.
  assert.throws(() => assertExpectedAfter(before, live({ state: 'DISABLED', status: 'UPDATE_COMPLETE', tenants: [TENANTS[0]] }), { mode: 'set-state', state: 'DISABLED' }), /post_write_non_state_drift/);
  assert.throws(() => assertExpectedAfter(before, live({ state: 'DISABLED', status: 'UPDATE_COMPLETE', actor: TENANTS[0] }), { mode: 'set-state', state: 'DISABLED' }), /post_write_non_state_drift/);
});

// --- preflight refusals -------------------------------------------------------------------------

test('approval phrases are exact per mode and state', () => {
  assert.equal(approvalPhraseFor('create'), 'CREATE AUTO PAYOUT SCHEDULE IN PRODUCTION');
  assert.equal(approvalPhraseFor('set-state', 'DISABLED'), 'PAUSE AUTO PAYOUT SCHEDULE IN PRODUCTION');
  assert.equal(approvalPhraseFor('set-state', 'ENABLED'), 'RESUME AUTO PAYOUT SCHEDULE IN PRODUCTION');
  for (const phrase of [CREATE_PHRASE, PAUSE_PHRASE, RESUME_PHRASE]) assert.ok(WORKFLOW.includes(phrase), phrase);
  const fp = snapshotFingerprint(absent());
  const base = { mode: 'create', approval: CREATE_PHRASE, stagingAcceptance: STAGING_REF, expectedFingerprint: fp, liveFingerprint: fp };
  assert.doesNotThrow(() => validateChangeInputs(base));
  for (const approval of ['create auto payout schedule in production', 'CREATE AUTO PAYOUT DRY RUN SCHEDULE IN PRODUCTION', 'CREATE AUTO DEPOSIT SCHEDULE IN PRODUCTION', 'CREATE AUTO DEPOSIT DRY RUN SCHEDULE IN PRODUCTION', 'CREATE ENDORSEMENT REMINDER SCHEDULE IN PRODUCTION', 'CREATE AUTO PAYOUT  SCHEDULE IN PRODUCTION', `${CREATE_PHRASE} `, PAUSE_PHRASE, 'CREATE PUSH SEND SCHEDULE IN STAGING', 'CREATE AUTO PAYOUT SCHEDULE IN STAGING', '']) {
    assert.throws(() => validateChangeInputs({ ...base, approval }), (e) => e.code === CODES.PRODUCTION_APPROVAL_REQUIRED, approval);
  }
  assert.throws(() => validateChangeInputs({ ...base, mode: 'set-state', scheduleState: 'DISABLED', approval: RESUME_PHRASE }), (e) => e.code === CODES.PRODUCTION_APPROVAL_REQUIRED);
  assert.throws(() => validateChangeInputs({ ...base, stagingAcceptance: 'staging ok' }), (e) => e.code === CODES.PRODUCTION_APPROVAL_REQUIRED);
  assert.throws(() => validateChangeInputs({ ...base, stagingAcceptance: '' }), (e) => e.code === CODES.PRODUCTION_APPROVAL_REQUIRED);
  assert.throws(() => validateChangeInputs({ ...base, mode: 'set-state', scheduleState: 'PAUSED', approval: PAUSE_PHRASE }), (e) => e.code === CODES.INVALID_MANIFEST);
  assert.throws(() => validateChangeInputs({ ...base, expectedFingerprint: '' }), (e) => e.code === CODES.INVALID_MANIFEST);
  assert.throws(() => validateChangeInputs({ ...base, expectedFingerprint: 'a'.repeat(64) }), (e) => e.code === CODES.DEPLOYMENT_COLLISION);
});

test('this schedule and the dry-run schedule refuse each other\'s approval phrases, in the preflight and in the workflow', () => {
  const mine = { create: CREATE_PHRASE, pause: PAUSE_PHRASE, resume: RESUME_PHRASE };
  const theirs = { create: dryRun.CREATE_PHRASE, pause: dryRun.PAUSE_PHRASE, resume: dryRun.RESUME_PHRASE };
  assert.deepEqual(theirs, {
    create: 'CREATE AUTO PAYOUT DRY RUN SCHEDULE IN PRODUCTION',
    pause: 'PAUSE AUTO PAYOUT DRY RUN SCHEDULE IN PRODUCTION',
    resume: 'RESUME AUTO PAYOUT DRY RUN SCHEDULE IN PRODUCTION',
  });
  assert.equal(new Set([...Object.values(mine), ...Object.values(theirs)]).size, 6, 'six different phrases');
  const fp = snapshotFingerprint(absent());
  const liveFp = snapshotFingerprint(live());
  const cases = [
    ['create', { mode: 'create', stagingAcceptance: STAGING_REF, expectedFingerprint: fp, liveFingerprint: fp }],
    ['pause', { mode: 'set-state', scheduleState: 'DISABLED', stagingAcceptance: STAGING_REF, expectedFingerprint: liveFp, liveFingerprint: liveFp }],
    ['resume', { mode: 'set-state', scheduleState: 'ENABLED', stagingAcceptance: STAGING_REF, expectedFingerprint: liveFp, liveFingerprint: liveFp }],
  ];
  const refused = (e) => e.code === CODES.PRODUCTION_APPROVAL_REQUIRED;
  for (const [kind, base] of cases) {
    // Each tool takes its own phrase for the step and none of the other tool's three.
    assert.doesNotThrow(() => validateChangeInputs({ ...base, approval: mine[kind] }), kind);
    assert.doesNotThrow(() => dryRun.validateChangeInputs({ ...base, approval: theirs[kind] }), kind);
    for (const other of Object.values(theirs)) {
      assert.throws(() => validateChangeInputs({ ...base, approval: other }), refused, `auto-payout ${kind} refuses "${other}"`);
    }
    for (const other of Object.values(mine)) {
      assert.throws(() => dryRun.validateChangeInputs({ ...base, approval: other }), refused, `dry run ${kind} refuses "${other}"`);
    }
  }
  // The workflows compare the whole string too: every phrase check is `test "$INPUT_APPROVAL_PHRASE" = "<phrase>"`,
  // never a pattern or a substring match, and neither workflow names a phrase of the other.
  const dryRunWorkflow = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/guarded-production-auto-payout-dry-run-schedule.yml'), 'utf8');
  for (const [workflow, own, foreign] of [[WORKFLOW, mine, theirs], [dryRunWorkflow, theirs, mine]]) {
    const checks = [...workflow.matchAll(/test "\$INPUT_APPROVAL_PHRASE" = "([^"]*)"/g)].map((m) => m[1]);
    assert.deepEqual(checks, [own.create, own.pause, own.resume]);
    assert.doesNotMatch(workflow, /INPUT_APPROVAL_PHRASE" (=~|==|!=)|\[\[ "\$INPUT_APPROVAL_PHRASE"/);
    for (const phrase of Object.values(foreign)) assert.equal(workflow.includes(phrase), false, phrase);
  }
  // And nothing else is shared: a lease or a receipt for one stack names a different component and stack.
  assert.notEqual(SCHEDULE_TARGET_COMPONENT, dryRun.SCHEDULE_TARGET_COMPONENT);
  assert.notEqual(STACK_NAME, dryRun.STACK_NAME);
  assert.notEqual(SCHEDULE_NAME, dryRun.SCHEDULE_NAME);
  assert.notEqual(ROLE_NAME, dryRun.ROLE_NAME);
  assert.notEqual(TEMPLATE_SHA256, dryRun.TEMPLATE_SHA256);
  assert.notDeepEqual(ownedComponentsFor('set-state', 'DISABLED'), dryRun.ownedComponentsFor('set-state', 'DISABLED'));
});

test('preflight refuses anything but main and an incomplete identity', () => {
  assert.throws(() => workflowIdentity({ GITHUB_SHA: SHA, GITHUB_REF_NAME: 'feature', GITHUB_ACTOR: 'x', GITHUB_RUN_ID: '1' }), (e) => e.code === CODES.UNRELATED_MUTATION);
  assert.throws(() => workflowIdentity({ GITHUB_SHA: 'short', GITHUB_REF_NAME: 'main', GITHUB_ACTOR: 'x', GITHUB_RUN_ID: '1' }), (e) => e.code === CODES.ANONYMOUS_DEPLOYMENT);
  assert.equal(workflowIdentity({ GITHUB_SHA: SHA, GITHUB_REF_NAME: 'main', GITHUB_ACTOR: 'x', GITHUB_RUN_ID: '7' }).workstreamId, 'github-production-auto-payout-schedule-7');
});

function tmpRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'checksops-auto-payout-schedule-'));
  fs.mkdirSync(path.join(root, 'ops/deployment-guard'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/accepted-contracts.json'), path.join(root, 'ops/deployment-guard/accepted-contracts.json'));
  return root;
}

// A fake AWS: never calls AWS. runAws records the exact arguments and applies them to the state.
function fakeAws(initial, { onRun = null, settle = null } = {}) {
  const state = { snapshot: initial, calls: [] };
  return {
    state,
    readSnapshot: () => structuredClone(state.snapshot),
    runAws: (args) => {
      state.calls.push(args);
      if (onRun) onRun(state, args);
      else if (args[1] === 'create-stack') {
        // What CloudFormation would build from exactly the parameters that were sent.
        const sent = Object.fromEntries(JSON.parse(args.at(-1)).map((p) => [p.ParameterKey, p.ParameterValue]));
        assert.deepEqual(Object.keys(sent), ['ActorApplicationUserId', 'TenantIds']);
        state.snapshot = live({ actor: sent.ActorApplicationUserId, tenants: sent.TenantIds.split(',') });
      } else if (args[1] === 'update-stack') {
        const target = JSON.parse(args.at(-1)).find((p) => p.ParameterKey === 'ScheduleState').ParameterValue;
        const next = structuredClone(state.snapshot);
        next.stack.StackStatus = 'UPDATE_COMPLETE';
        next.stack.Parameters.ScheduleState = target;
        next.schedule.State = target;
        state.snapshot = next;
      }
      return {};
    },
    waitForStack: () => settle || state.snapshot.stack?.StackStatus,
    failureEvents: () => [],
  };
}

const ENV = { GITHUB_SHA: SHA, GITHUB_REF_NAME: 'main', GITHUB_ACTOR: 'owner', GITHUB_RUN_ID: '4242' };

async function preflightChange(root, aws, extra = {}, deps = {}) {
  const fp = snapshotFingerprint(aws.readSnapshot());
  return preflight({
    ...ENV,
    CHECKSOPS_SCHEDULE_MODE: 'create',
    CHECKSOPS_EXPECTED_SNAPSHOT_SHA256: fp,
    CHECKSOPS_SCHEDULE_APPROVAL: CREATE_PHRASE,
    CHECKSOPS_STAGING_ACCEPTANCE_REFERENCE: STAGING_REF,
    // create carries the actor and the tenants; set-state takes neither.
    ...(extra.CHECKSOPS_SCHEDULE_MODE === 'set-state' ? {} : { CHECKSOPS_SCHEDULE_ACTOR: ACTOR, CHECKSOPS_SCHEDULE_TENANT_IDS: TENANTS.join(',') }),
    ...extra,
  }, { root, readSnapshot: aws.readSnapshot, signer: (unsigned) => unsigned, ...deps });
}

function writerEnv(result) {
  return {
    CHECKSOPS_PRODUCTION_AUTO_PAYOUT_SCHEDULE_EXECUTE: '1',
    CHECKSOPS_DEPLOYMENT_GUARD_APPLY: '1',
    CHECKSOPS_DEPLOYMENT_GUARD_RECEIPT: result.authorization.receiptFile,
    CHECKSOPS_SCHEDULE_INPUT: result.authorization.scheduleInput,
    CHECKSOPS_WORKSTREAM_ID: result.identity.workstreamId,
    CHECKSOPS_COMMIT: SHA,
  };
}

const writerDeps = (aws, root) => ({ readSnapshot: aws.readSnapshot, runAws: aws.runAws, waitForStack: aws.waitForStack, failureEvents: aws.failureEvents, guardRoot: root });

test('inspect never writes and reports the live state', async () => {
  const root = tmpRoot();
  const aws = fakeAws(absent());
  const result = await preflight({ ...ENV, CHECKSOPS_SCHEDULE_MODE: 'inspect' }, { root, readSnapshot: aws.readSnapshot });
  assert.equal(result.state, 'ABSENT');
  assert.equal(result.mutation, false);
  assert.equal(result.stack_status, 'ABSENT');
  assert.equal(result.template_sha256, TEMPLATE_SHA256);
  assert.equal(result.snapshot_sha256, snapshotFingerprint(absent()));
  assert.equal(result.schedule_actor, '');
  assert.equal(result.schedule_tenant_count, 0);
  assert.equal(aws.state.calls.length, 0);
  assert.equal(fs.existsSync(path.join(root, '.deployment-guard')), false, 'inspect takes no lease and issues no receipt');
  // Against a live stack it reports whose id the job runs as and which tenants it reports on.
  const liveResult = await preflight({ ...ENV, CHECKSOPS_SCHEDULE_MODE: 'inspect' }, { root, readSnapshot: fakeAws(live()).readSnapshot });
  assert.deepEqual([liveResult.state, liveResult.schedule_actor, liveResult.schedule_tenant_count, liveResult.schedule_tenants], ['LIVE', ACTOR, 2, TENANTS.join(',')]);
  // inspect takes no actor or tenants.
  await assert.rejects(preflight({ ...ENV, CHECKSOPS_SCHEDULE_MODE: 'inspect', CHECKSOPS_SCHEDULE_TENANT_IDS: TENANTS.join(',') }, { root, readSnapshot: aws.readSnapshot }), (e) => e.code === CODES.INVALID_MANIFEST);
});

test('preflight create refuses a bad actor or tenant list before it reads the template or AWS, and takes no lease', async () => {
  const cases = [
    [{ CHECKSOPS_SCHEDULE_ACTOR: '' }, 'actor_invalid'],
    [{ CHECKSOPS_SCHEDULE_ACTOR: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA' }, 'actor_invalid'],
    [{ CHECKSOPS_SCHEDULE_TENANT_IDS: '' }, 'tenant_ids_required'],
    [{ CHECKSOPS_SCHEDULE_TENANT_IDS: Array.from({ length: 26 }, (_, i) => tenantN(i)).join(',') }, 'tenant_ids_too_many'],
    [{ CHECKSOPS_SCHEDULE_TENANT_IDS: TENANTS.join(', ') }, 'tenant_id_invalid'],
    [{ CHECKSOPS_SCHEDULE_TENANT_IDS: `${TENANTS[0]},` }, 'tenant_id_invalid'],
    [{ CHECKSOPS_SCHEDULE_TENANT_IDS: `${TENANTS[0]},not-a-uuid` }, 'tenant_id_invalid'],
    [{ CHECKSOPS_SCHEDULE_TENANT_IDS: `${TENANTS[0]},${TENANTS[1]},${TENANTS[0]}` }, 'tenant_ids_duplicate'],
  ];
  for (const [extra, code] of cases) {
    const root = tmpRoot();
    let reads = 0;
    const aws = fakeAws(absent());
    await assert.rejects(preflightChange(root, aws, extra, {
      readSnapshot: () => { reads += 1; return absent(); },
      readTemplate: () => { reads += 1; return TEMPLATE; },
    }), (e) => e.code === CODES.INVALID_MANIFEST && e.details.code === code, code);
    assert.equal(reads, 0, `${code}: no template or AWS read`);
    assert.equal(fs.existsSync(path.join(root, '.deployment-guard')), false, `${code}: no lease, no receipt`);
  }
  // The refusal never echoes the ids.
  await assert.rejects(preflightChange(tmpRoot(), fakeAws(absent()), { CHECKSOPS_SCHEDULE_TENANT_IDS: `${TENANTS[0]},${TENANTS[0]}` }),
    (e) => !JSON.stringify([e.message, e.details]).includes(TENANTS[0]));
  // set-state takes neither.
  await assert.rejects(preflightChange(tmpRoot(), fakeAws(live()), { CHECKSOPS_SCHEDULE_MODE: 'set-state', CHECKSOPS_SCHEDULE_STATE: 'DISABLED', CHECKSOPS_SCHEDULE_APPROVAL: PAUSE_PHRASE, CHECKSOPS_SCHEDULE_TENANT_IDS: TENANTS[0] }),
    (e) => e.code === CODES.INVALID_MANIFEST && e.details.code === 'schedule_parameters_not_allowed');
});

test('preflight refuses template hash drift before reading AWS', async () => {
  const root = tmpRoot();
  let reads = 0;
  await assert.rejects(preflight({ ...ENV, CHECKSOPS_SCHEDULE_MODE: 'inspect' }, {
    root,
    readSnapshot: () => { reads += 1; return absent(); },
    readTemplate: () => ({ body: `${TEMPLATE.body} `, sha256: 'f'.repeat(64) }),
  }), (e) => e.code === CODES.DEPLOYMENT_COLLISION && /pinned sha256/.test(e.message));
  assert.equal(reads, 0);
});

test('preflight create refuses a present stack, a stale inspect hash, a wrong phrase, a schedule_state and non-main', async () => {
  const root = tmpRoot();
  await assert.rejects(preflightChange(root, fakeAws(live())), (e) => e.code === CODES.DEPLOYMENT_COLLISION && /absent/.test(e.message));
  const roleOnly = absent();
  roleOnly.role = live().role;
  await assert.rejects(preflightChange(root, fakeAws(roleOnly)), (e) => e.code === CODES.DEPLOYMENT_COLLISION);
  const aws = fakeAws(absent());
  await assert.rejects(preflightChange(root, aws, { CHECKSOPS_EXPECTED_SNAPSHOT_SHA256: 'b'.repeat(64) }), (e) => e.code === CODES.DEPLOYMENT_COLLISION);
  await assert.rejects(preflightChange(root, aws, { CHECKSOPS_SCHEDULE_APPROVAL: 'yes' }), (e) => e.code === CODES.PRODUCTION_APPROVAL_REQUIRED);
  await assert.rejects(preflightChange(root, aws, { CHECKSOPS_STAGING_ACCEPTANCE_REFERENCE: '' }), (e) => e.code === CODES.PRODUCTION_APPROVAL_REQUIRED);
  await assert.rejects(preflightChange(root, aws, { CHECKSOPS_SCHEDULE_STATE: 'DISABLED' }), (e) => e.code === CODES.INVALID_MANIFEST);
  await assert.rejects(preflightChange(root, aws, { GITHUB_REF_NAME: 'claude/branch' }), (e) => e.code === CODES.UNRELATED_MUTATION);
  assert.equal(aws.state.calls.length, 0);
});

test('preflight set-state refuses a missing stack, the current state, and the wrong phrase', async () => {
  const root = tmpRoot();
  await assert.rejects(preflightChange(root, fakeAws(absent()), { CHECKSOPS_SCHEDULE_MODE: 'set-state', CHECKSOPS_SCHEDULE_STATE: 'DISABLED', CHECKSOPS_SCHEDULE_APPROVAL: PAUSE_PHRASE }), (e) => e.code === CODES.DEPLOYMENT_COLLISION);
  await assert.rejects(preflightChange(root, fakeAws(live()), { CHECKSOPS_SCHEDULE_MODE: 'set-state', CHECKSOPS_SCHEDULE_STATE: 'ENABLED', CHECKSOPS_SCHEDULE_APPROVAL: RESUME_PHRASE }), (e) => e.code === CODES.UNRELATED_MUTATION);
  await assert.rejects(preflightChange(root, fakeAws(live()), { CHECKSOPS_SCHEDULE_MODE: 'set-state', CHECKSOPS_SCHEDULE_STATE: 'DISABLED', CHECKSOPS_SCHEDULE_APPROVAL: CREATE_PHRASE }), (e) => e.code === CODES.PRODUCTION_APPROVAL_REQUIRED);
  await assert.rejects(preflightChange(root, fakeAws(live({ status: 'UPDATE_ROLLBACK_COMPLETE' })), { CHECKSOPS_SCHEDULE_MODE: 'set-state', CHECKSOPS_SCHEDULE_STATE: 'DISABLED', CHECKSOPS_SCHEDULE_APPROVAL: PAUSE_PHRASE }), (e) => e.code === CODES.DEPLOYMENT_COLLISION);
});

// --- end to end with a fake AWS -----------------------------------------------------------------

test('create: the receipt binds the snapshot, the pinned template, the actor and the tenants; the writer sends exactly one create-stack; verify passes; the receipt is single-use', async () => {
  const root = tmpRoot();
  const aws = fakeAws(absent());
  const result = await preflightChange(root, aws);
  const receipt = JSON.parse(fs.readFileSync(result.authorization.receiptFile, 'utf8'));
  assert.equal(receipt.deployment_type, SCHEDULE_DEPLOYMENT_TYPE);
  assert.equal(receipt.target_component, SCHEDULE_TARGET_COMPONENT);
  assert.equal(receipt.target_environment, 'production');
  assert.deepEqual(receipt.owned_components, ownedComponentsFor('create', { actor: ACTOR, tenants: TENANTS }));
  assert.deepEqual(receipt.owned_components, [
    `stack:${STACK_NAME}:create`,
    `template:${TEMPLATE_SHA256}`,
    `parameter:ActorApplicationUserId=${ACTOR}`,
    `parameter:TenantIds=${TENANTS[0]},${TENANTS[1]}`,
  ]);
  assert.deepEqual(receipt.preflight_live_fingerprint, absent());
  assert.equal(writer(writerEnv(result), writerDeps(aws, root)), 0);
  assert.equal(aws.state.calls.length, 1);
  assert.deepEqual(aws.state.calls[0], createStackArgs({ templateBody: TEMPLATE.body, actor: ACTOR, tenants: [...TENANTS] }));
  assert.equal(classify(aws.readSnapshot()).state, 'LIVE');
  assert.deepEqual(aws.readSnapshot().schedule.Input, expectedInputFor(ACTOR, TENANTS));
  const verified = await preflight({ ...ENV, CHECKSOPS_SCHEDULE_MODE: 'verify', CHECKSOPS_SCHEDULE_INPUT: result.authorization.scheduleInput }, { root, readSnapshot: aws.readSnapshot });
  assert.equal(verified.state, 'VERIFIED');
  assert.equal(verified.schedule_state, 'ENABLED');
  assert.equal(verified.schedule_expression, 'cron(5/10 * * * ? *)');
  assert.equal(verified.schedule_actor, ACTOR);
  assert.equal(verified.schedule_tenants, TENANTS.join(','));
  // Verify fails when the live stack holds other tenants than the ones this run asked for.
  const other = fakeAws(live({ tenants: [TENANTS[0]] }));
  await assert.rejects(preflight({ ...ENV, CHECKSOPS_SCHEDULE_MODE: 'verify', CHECKSOPS_SCHEDULE_INPUT: result.authorization.scheduleInput }, { root, readSnapshot: other.readSnapshot }), (e) => e.code === CODES.DEPLOYMENT_COLLISION);
  // Replay of the same receipt is refused before any write.
  aws.state.snapshot = absent();
  assert.throws(() => writer(writerEnv(result), writerDeps(aws, root)), /receipt_consumption_failed|guard_refused/);
  assert.equal(aws.state.calls.length, 1);
});

test('set-state: pause then resume each send one update-stack and verify', async () => {
  const aws = fakeAws(live());
  for (const [state, phrase] of [['DISABLED', PAUSE_PHRASE], ['ENABLED', RESUME_PHRASE]]) {
    const root = tmpRoot();
    const before = aws.state.calls.length;
    const result = await preflightChange(root, aws, { CHECKSOPS_SCHEDULE_MODE: 'set-state', CHECKSOPS_SCHEDULE_STATE: state, CHECKSOPS_SCHEDULE_APPROVAL: phrase });
    const receipt = JSON.parse(fs.readFileSync(result.authorization.receiptFile, 'utf8'));
    assert.deepEqual(receipt.owned_components, ownedComponentsFor('set-state', state));
    assert.equal(writer(writerEnv(result), writerDeps(aws, root)), 0);
    assert.equal(aws.state.calls.length, before + 1);
    assert.deepEqual(aws.state.calls.at(-1), updateStackArgs({ state }));
    const verified = await preflight({ ...ENV, CHECKSOPS_SCHEDULE_MODE: 'verify', CHECKSOPS_SCHEDULE_INPUT: result.authorization.scheduleInput }, { root, readSnapshot: aws.readSnapshot });
    assert.equal(verified.schedule_state, state);
    // The actor and the tenants are untouched by a pause or a resume.
    assert.deepEqual(aws.readSnapshot().schedule.Input, expectedInputFor(ACTOR, TENANTS));
    assert.deepEqual([aws.readSnapshot().stack.Parameters.ActorApplicationUserId, aws.readSnapshot().stack.Parameters.TenantIds], [ACTOR, TENANTS.join(',')]);
  }
});

test('the writer refuses a tampered actor or tenant list: invalid ones before any AWS read, valid but different ones by the receipt', async () => {
  const tamper = async (change) => {
    const root = tmpRoot();
    const aws = fakeAws(absent());
    let reads = 0;
    const result = await preflightChange(root, aws);
    const input = JSON.parse(fs.readFileSync(result.authorization.scheduleInput, 'utf8'));
    change(input);
    fs.writeFileSync(result.authorization.scheduleInput, JSON.stringify(input));
    const deps = { ...writerDeps(aws, root), readSnapshot: () => { reads += 1; return aws.readSnapshot(); } };
    return { run: () => writer(writerEnv(result), deps), aws, reads: () => reads };
  };
  const invalid = [
    [(i) => { i.actor_application_user_id = 'x'; }, /^Error: actor_invalid$/],
    [(i) => { delete i.actor_application_user_id; }, /^Error: actor_invalid$/],
    [(i) => { i.tenant_ids = []; }, /^Error: tenant_ids_required$/],
    [(i) => { delete i.tenant_ids; }, /^Error: tenant_ids_required$/],
    [(i) => { i.tenant_ids = TENANTS.join(','); }, /^Error: tenant_ids_required$/],
    [(i) => { i.tenant_ids = Array.from({ length: 26 }, (_, n) => tenantN(n)); }, /^Error: tenant_ids_too_many$/],
    [(i) => { i.tenant_ids = [TENANTS[0], 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA']; }, /^Error: tenant_id_invalid$/],
    [(i) => { i.tenant_ids = [TENANTS[0], TENANTS[0]]; }, /^Error: tenant_ids_duplicate$/],
  ];
  for (const [change, expected] of invalid) {
    const t = await tamper(change);
    assert.throws(t.run, expected, String(change));
    assert.equal(t.reads(), 0, `${change}: refused before any AWS read`);
    assert.equal(t.aws.state.calls.length, 0);
  }
  // Valid ids the receipt did not sign for: another actor, one more tenant, one fewer, another order.
  for (const change of [
    (i) => { i.actor_application_user_id = TENANTS[0]; },
    (i) => { i.tenant_ids = [...TENANTS, tenantN(1)]; },
    (i) => { i.tenant_ids = [TENANTS[0]]; },
    (i) => { i.tenant_ids = [TENANTS[1], TENANTS[0]]; },
  ]) {
    const t = await tamper(change);
    assert.throws(t.run, /^Error: receipt_component_mismatch$/, String(change));
    assert.equal(t.aws.state.calls.length, 0);
  }
  // A set-state input may not carry an actor or tenants.
  const root = tmpRoot();
  const aws = fakeAws(live());
  const result = await preflightChange(root, aws, { CHECKSOPS_SCHEDULE_MODE: 'set-state', CHECKSOPS_SCHEDULE_STATE: 'DISABLED', CHECKSOPS_SCHEDULE_APPROVAL: PAUSE_PHRASE });
  const input = JSON.parse(fs.readFileSync(result.authorization.scheduleInput, 'utf8'));
  assert.equal(Object.hasOwn(input, 'tenant_ids') || Object.hasOwn(input, 'actor_application_user_id'), false);
  fs.writeFileSync(result.authorization.scheduleInput, JSON.stringify({ ...input, tenant_ids: [TENANTS[0]] }));
  assert.throws(() => writer(writerEnv(result), writerDeps(aws, root)), /^Error: set_state_takes_no_actor_or_tenants$/);
  assert.equal(aws.state.calls.length, 0);
});

test('the writer refuses when anything moved after the receipt was issued', async () => {
  for (const moved of [absent({ ...LAMBDA, RevisionId: 'rev-moved' }), (() => { const s = absent(); s.role = live().role; return s; })()]) {
    const root = tmpRoot();
    const aws = fakeAws(absent());
    const result = await preflightChange(root, aws);
    aws.state.snapshot = moved;
    assert.throws(() => writer(writerEnv(result), writerDeps(aws, root)), /guard_refused|preflight_state/);
    assert.equal(aws.state.calls.length, 0);
  }
});

test('the writer reports a failed create and never retries or deletes', async () => {
  const root = tmpRoot();
  const aws = fakeAws(absent(), {
    onRun: (state) => { state.snapshot = live({ status: 'ROLLBACK_COMPLETE' }); },
    settle: 'ROLLBACK_COMPLETE',
  });
  const result = await preflightChange(root, aws);
  assert.throws(() => writer(writerEnv(result), writerDeps(aws, root)), /stack_create_failed:ROLLBACK_COMPLETE/);
  assert.equal(aws.state.calls.length, 1);
  assert.equal(aws.state.calls.some((args) => /delete/.test(args[1])), false);
});

test('the writer fails closed when the create left something other than the requested stack', async () => {
  const root = tmpRoot();
  const aws = fakeAws(absent(), { onRun: (state) => { state.snapshot = live({ lambda: { ...LAMBDA, RevisionId: 'moved-during-write' } }); }, settle: 'CREATE_COMPLETE' });
  const result = await preflightChange(root, aws);
  assert.throws(() => writer(writerEnv(result), writerDeps(aws, root)), /post_write_lambda_moved/);
});

test('the writer refuses without a receipt, with another receipt, with caller-supplied stack input, a mismatched state, no approval, and plan-only', async () => {
  const root = tmpRoot();
  const aws = fakeAws(absent());
  const input = path.join(root, 'input.json');
  const approval = { approved: true, workstream_id: 'ws-other' };
  const staging = { ok: true, reference: STAGING_REF };

  // No receipt at all.
  fs.writeFileSync(input, JSON.stringify({ mode: 'create', workstream_id: 'ws-other', commit: SHA, approval, staging_acceptance: staging, actor_application_user_id: ACTOR, tenant_ids: TENANTS }));
  const noReceipt = { CHECKSOPS_PRODUCTION_AUTO_PAYOUT_SCHEDULE_EXECUTE: '1', CHECKSOPS_DEPLOYMENT_GUARD_APPLY: '1', CHECKSOPS_SCHEDULE_INPUT: input };
  assert.throws(() => writer(noReceipt, writerDeps(aws, root)), /guard_refused/);

  // A receipt whose lease is gone.
  const lease = acquireLease(root, { workstream_id: 'ws-other', component: SCHEDULE_TARGET_COMPONENT, environment: 'production', commit: SHA, operator: 'x' });
  const issued = issueReceipt(root, {
    workstream_id: 'ws-other', branch: 'main', commit: SHA, target_environment: 'production', target_component: SCHEDULE_TARGET_COMPONENT,
    deployment_type: SCHEDULE_DEPLOYMENT_TYPE, owned_components: ownedComponentsFor('create', { actor: ACTOR, tenants: TENANTS }), preflight_live_fingerprint: absent(), lease: lease.details.lease,
  });
  assert.equal(issued.ok, true, issued.message);
  const env = { ...noReceipt, CHECKSOPS_DEPLOYMENT_GUARD_RECEIPT: issued.details.file };
  fs.rmSync(path.join(root, '.deployment-guard', 'leases'), { recursive: true, force: true });
  assert.throws(() => writer(env, writerDeps(aws, root)), /guard_refused/);

  // Another deployment type for the same component.
  const root2 = tmpRoot();
  const lease2 = acquireLease(root2, { workstream_id: 'ws-other', component: SCHEDULE_TARGET_COMPONENT, environment: 'production', commit: SHA, operator: 'x' });
  const other = issueReceipt(root2, {
    workstream_id: 'ws-other', branch: 'main', commit: SHA, target_environment: 'production', target_component: SCHEDULE_TARGET_COMPONENT,
    deployment_type: 'infra-mutate', owned_components: ownedComponentsFor('create', { actor: ACTOR, tenants: TENANTS }), preflight_live_fingerprint: absent(), lease: lease2.details.lease,
  });
  assert.throws(() => writer({ ...noReceipt, CHECKSOPS_DEPLOYMENT_GUARD_RECEIPT: other.details.file }, writerDeps(aws, root2)), /guard_refused|receipt_type_mismatch/);

  // A push send schedule receipt (another component) cannot create this stack.
  const root6 = tmpRoot();
  const lease6 = acquireLease(root6, { workstream_id: 'ws-other', component: 'production-push-send-schedule', environment: 'production', commit: SHA, operator: 'x' });
  const checkalt = issueReceipt(root6, {
    workstream_id: 'ws-other', branch: 'main', commit: SHA, target_environment: 'production', target_component: 'production-push-send-schedule',
    deployment_type: SCHEDULE_DEPLOYMENT_TYPE, owned_components: ownedComponentsFor('create', { actor: ACTOR, tenants: TENANTS }), preflight_live_fingerprint: absent(), lease: lease6.details.lease,
  });
  assert.throws(() => writer({ ...noReceipt, CHECKSOPS_DEPLOYMENT_GUARD_RECEIPT: checkalt.details.file }, writerDeps(aws, root6)), /guard_refused/);

  // Caller-supplied template or parameters.
  for (const extra of [{ template_body: 'Resources: {}' }, { parameters: [] }, { capabilities: ['CAPABILITY_AUTO_EXPAND'] }, { delete: true }]) {
    fs.writeFileSync(input, JSON.stringify({ mode: 'create', ...extra }));
    assert.throws(() => writer(noReceipt, writerDeps(aws, root)), /caller_supplied_stack_forbidden/);
  }

  // A pause receipt cannot resume (the target state is bound into the receipt).
  const awsLive = fakeAws(live());
  const root3 = tmpRoot();
  const result = await preflightChange(root3, awsLive, { CHECKSOPS_SCHEDULE_MODE: 'set-state', CHECKSOPS_SCHEDULE_STATE: 'DISABLED', CHECKSOPS_SCHEDULE_APPROVAL: PAUSE_PHRASE });
  const tampered = JSON.parse(fs.readFileSync(result.authorization.scheduleInput, 'utf8'));
  tampered.schedule_state = 'ENABLED';
  fs.writeFileSync(result.authorization.scheduleInput, JSON.stringify(tampered));
  assert.throws(() => writer(writerEnv(result), writerDeps(awsLive, root3)), /schedule_already_in_state|receipt_component_mismatch/);
  assert.equal(awsLive.state.calls.length, 0);

  // No approval in the input.
  const root4 = tmpRoot();
  const result4 = await preflightChange(root4, aws);
  const noApproval = JSON.parse(fs.readFileSync(result4.authorization.scheduleInput, 'utf8'));
  delete noApproval.approval;
  fs.writeFileSync(result4.authorization.scheduleInput, JSON.stringify(noApproval));
  assert.throws(() => writer(writerEnv(result4), writerDeps(aws, root4)), /production_gate/);

  // Template drift at write time.
  const root5 = tmpRoot();
  const result5 = await preflightChange(root5, aws);
  assert.throws(() => writer(writerEnv(result5), { ...writerDeps(aws, root5), readTemplate: () => ({ body: 'x', sha256: 'e'.repeat(64) }) }), /template_hash_drift/);

  assert.equal(writer({}, writerDeps(aws, root)), 2);
  assert.equal(aws.state.calls.length, 0);
});

// --- workflow wiring ----------------------------------------------------------------------------

test('the workflow runs only from main in the production environment, with its own concurrency group, and runs these tests', () => {
  assert.match(WORKFLOW, /^\s+environment: production$/m);
  assert.doesNotMatch(WORKFLOW, /environment: staging|ChecksOpsGitHubStagingLambdaOverlay|CHECKSOPS_STAGING_DEPLOY/);
  assert.ok(WORKFLOW.includes('arn:aws:iam::806168576068:role/ChecksOpsGitHubProductionLambdaOverlay'));
  assert.ok(WORKFLOW.includes('vars.CHECKSOPS_PRODUCTION_DEPLOYMENT_GUARD_KMS_KEY_ARN'));
  // create and set-state need a staging acceptance reference, checked before any credential exists.
  assert.ok(WORKFLOW.includes('CHECKSOPS_STAGING_ACCEPTANCE_REFERENCE: ${{ inputs.staging_acceptance_reference }}'));
  assert.ok(WORKFLOW.includes('test -n "$INPUT_STAGING_ACCEPTANCE" || { echo "$INPUT_MODE requires staging_acceptance_reference"; exit 2; }'));
  assert.match(WORKFLOW, /group: guarded-production-auto-payout-schedule\n\s+cancel-in-progress: false/);
  assert.match(WORKFLOW, /test "\$GITHUB_REF" = "refs\/heads\/main"/);
  assert.match(WORKFLOW, /test "\$\(git rev-parse HEAD\)" = "\$GITHUB_SHA"/);
  assert.match(WORKFLOW, /test "\$INPUT_APPROVED_COMMIT" = "\$GITHUB_SHA"/);
  assert.ok(WORKFLOW.includes('node --test aws/tests/production-auto-payout-schedule-writer.test.mjs'));
  assert.ok(WORKFLOW.includes('node --test aws/tests/production-auto-payout-schedule-policy.test.mjs'));
  assert.ok(WORKFLOW.includes('node scripts/deployment-guard/scan-bypass.mjs'));
  assert.ok(WORKFLOW.includes('role-session-name: checksops-production-auto-payout-schedule-${{ github.run_id }}'));
  // The only AWS writes go through the writer; the workflow itself never calls CloudFormation, IAM or Scheduler.
  assert.doesNotMatch(WORKFLOW, /aws cloudformation|aws iam|aws scheduler|create-stack|update-stack|delete-stack/);
  // The actor and the tenants are workflow inputs with no default, checked in the first step (before any
  // credential exists) and passed to the preflight only through the environment.
  for (const name of ['actor_application_user_id', 'tenant_ids']) {
    assert.match(WORKFLOW, new RegExp(`\\n {6}${name}:\\n {8}description: "Required for create only: .*"\\n {8}required: false\\n {8}default: ""\\n {8}type: string\\n`), name);
  }
  assert.ok(WORKFLOW.includes('CHECKSOPS_SCHEDULE_ACTOR: ${{ inputs.actor_application_user_id }}'));
  assert.ok(WORKFLOW.includes('CHECKSOPS_SCHEDULE_TENANT_IDS: ${{ inputs.tenant_ids }}'));
  assert.equal([...WORKFLOW.matchAll(/\$\{\{ inputs\.(actor_application_user_id|tenant_ids) \}\}/g)].length, 4, 'only ever read into env, never into a script line');
  const refuse = WORKFLOW.slice(WORKFLOW.indexOf('- name: Refuse non-main or incomplete change'), WORKFLOW.indexOf('- name: Set up Node.js'));
  assert.ok(refuse.includes(`UUID='${ACTOR_RE.source.slice(1, -1)}'`), 'the same UUID pattern as the template and the writer');
  for (const code of ['actor_invalid', 'tenant_ids_required', 'tenant_id_invalid', 'tenant_ids_too_many', 'tenant_ids_duplicate']) assert.ok(refuse.includes(`echo "${code}: `), code);
  assert.ok(refuse.includes('test "$TENANT_COUNT" -le 25'));
  assert.ok(refuse.indexOf('tenant_ids_duplicate') < WORKFLOW.indexOf('Configure AWS credentials through GitHub OIDC'));
  assert.doesNotMatch(WORKFLOW, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, 'no id is committed in the workflow');
  assert.match(WORKFLOW, /if: \$\{\{ inputs\.mode != 'inspect' \}\}\n\s+shell: bash\n\s+env:\n\s+CHECKSOPS_PRODUCTION_AUTO_PAYOUT_SCHEDULE_EXECUTE: "1"/);
});
