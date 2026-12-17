/**
 * Guarded staging Procore side panel framing (ops/deployment-guard/STAGING_PROCORE_PANEL_FRAME.md):
 * only staging distribution E1CG52WRQZI7X1, never the production policy, distribution or function;
 * every change needs its exact phrase and the inspect's snapshot; only /integrations/procore/panel*
 * gets its own cache behavior (a copy of the default behavior) with a policy whose CSP lets
 * https://*.procore.com frame it and no X-Frame-Options, and a viewer-request function that serves
 * /index.html for the panel path. Every other page keeps frame-ancestors 'self'.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DEPLOYMENT_TYPE,
  FUNCTION_COMMENT,
  FUNCTION_NAME,
  FUNCTION_RUNTIME,
  OWNED_COMPONENTS,
  PANEL_PATH,
  PATH_PATTERN,
  POLICY_NAME,
  PRODUCTION_FUNCTION_NAME,
  SAMPLE_URIS,
  TARGET_COMPONENT,
  actionFor,
  assertNotProductionPolicy,
  assertOnlyCacheBehaviorDelta,
  assertPanelFunction,
  assertStagingDistribution,
  awsClient,
  classify,
  desiredBehavior,
  desiredDistributionConfig,
  desiredPolicyConfig,
  expectedRewrite,
  loadFunctionSource,
  main as writer,
  normalizeSnapshot,
  readState,
  runFunctionSource,
} from '../../scripts/deployment-guard/staging-procore-panel-frame.mjs';
import { APPROVAL_PHRASES, run as preflight, validateChangeInputs, workflowIdentity } from '../../scripts/deployment-guard/github-staging-procore-panel-frame.mjs';
import {
  DISTRIBUTION_ID,
  PRODUCTION_DISTRIBUTION_ID,
  PRODUCTION_POLICY_ID,
  PROCORE_PANEL_PATH_PATTERN,
  loadTemplatePolicy,
} from '../../scripts/deployment-guard/staging-csp-headers.mjs';
import { DEPLOYMENT_TYPES } from '../../scripts/deployment-guard/lib/identity.mjs';
import { acquireLease } from '../../scripts/deployment-guard/lib/lease.mjs';
import { issueReceipt } from '../../scripts/deployment-guard/lib/receipt.mjs';
import { buildCsp } from '../../scripts/deployment-guard/lib/spa-csp.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
const INDEX = read('index.html');
const TEMPLATE = loadTemplatePolicy(REPO_ROOT);
const SOURCE = loadFunctionSource(REPO_ROOT);
const SHA = 'e'.repeat(40);
const ENV = { GITHUB_SHA: SHA, GITHUB_REF_NAME: 'main', GITHUB_ACTOR: 'owner', GITHUB_RUN_ID: '6161' };
const SITE_POLICY = 'd3f84b15-c4db-481c-98cb-64eb541619fe';
const FN_ARN = `arn:aws:cloudfront::806168576068:function/${FUNCTION_NAME}`;

// The live staging distribution as read 2026-12-17 (shape only): the site's policy on the default
// behavior, no cache behaviors, the 403/404 error pages to /index.html.
const baseConfig = () => ({
  CallerReference: 'staging-spa',
  Aliases: { Quantity: 1, Items: ['staging.checksops.com'] },
  DefaultRootObject: 'index.html',
  Origins: { Quantity: 1, Items: [{ Id: 'StagingSpaS3', DomainName: 'checksops-staging-frontend-c48b.s3.us-east-1.amazonaws.com' }] },
  DefaultCacheBehavior: {
    TargetOriginId: 'StagingSpaS3',
    ViewerProtocolPolicy: 'redirect-to-https',
    CachePolicyId: '658327ea-f89d-4fab-a63d-7e88639e58f6',
    OriginRequestPolicyId: '88a5eaf4-2fd4-4709-b370-b4c650ea3fcf',
    ResponseHeadersPolicyId: SITE_POLICY,
    FunctionAssociations: { Quantity: 0 },
    LambdaFunctionAssociations: { Quantity: 0 },
    Compress: true,
  },
  CacheBehaviors: { Quantity: 0 },
  CustomErrorResponses: { Quantity: 2, Items: [
    { ErrorCode: 403, ResponsePagePath: '/index.html', ResponseCode: '200' },
    { ErrorCode: 404, ResponsePagePath: '/index.html', ResponseCode: '200' },
  ] },
  Enabled: true,
});

// A fake CloudFront + S3 with ETags, the policy store and the function's DEVELOPMENT and LIVE stages.
function fakeAws({ config = baseConfig(), policies = {}, fn = null, mutate = null } = {}) {
  let n = 0;
  const state = {
    indexHtml: INDEX,
    dist: { Id: DISTRIBUTION_ID, Status: 'Deployed', ETag: 'DIST0', config },
    policies: { [PRODUCTION_POLICY_ID]: { ETag: 'PRODETAG', config: { Name: 'checksops-production-browser-security-headers', SecurityHeadersConfig: {} } }, ...policies },
    fn, // { dev: { code, comment, runtime, etag }, live: { code, comment, runtime } | null }
    writes: [],
  };
  const summary = (stage, s) => ({ ETag: s.etag || 'FNLIVE', FunctionSummary: { Name: FUNCTION_NAME, Status: 'UNASSOCIATED', FunctionConfig: { Comment: s.comment, Runtime: s.runtime }, FunctionMetadata: { Stage: stage, FunctionARN: FN_ARN } } });
  const record = (op, extra = {}) => { state.writes.push({ op, ...extra }); if (mutate) mutate(state, op); };
  const client = {
    getDistribution: (id) => {
      assertStagingDistribution(id);
      return structuredClone({ ETag: state.dist.ETag, Distribution: { Id: state.dist.Id, Status: state.dist.Status, DistributionConfig: state.dist.config } });
    },
    listPolicies: () => structuredClone({ ResponseHeadersPolicyList: { Items: Object.entries(state.policies).map(([Id, p]) => ({ Type: 'custom', ResponseHeadersPolicy: { Id, ResponseHeadersPolicyConfig: p.config } })) } }),
    getPolicy: (id) => {
      assertNotProductionPolicy(id);
      const p = state.policies[id];
      return structuredClone({ ETag: p.ETag, ResponseHeadersPolicy: { Id: id, ResponseHeadersPolicyConfig: p.config } });
    },
    createPolicy: (config) => {
      const id = `stg-panel-${++n}`;
      state.policies[id] = { ETag: 'POL1', config: structuredClone(config) };
      record('createPolicy', { config });
      return { ResponseHeadersPolicy: { Id: id } };
    },
    updatePolicy: (id, etag, config) => {
      assertNotProductionPolicy(id);
      if (state.policies[id].ETag !== etag) throw new Error('PreconditionFailed');
      state.policies[id] = { ETag: `${etag}+`, config: structuredClone(config) };
      record('updatePolicy', { id, config });
      return {};
    },
    getLiveFunction: (name) => {
      assertPanelFunction(name);
      if (!state.fn?.live) return null;
      return { described: summary('LIVE', state.fn.live), code: Buffer.from(state.fn.live.code) };
    },
    describeDevelopment: (name) => {
      assertPanelFunction(name);
      return state.fn ? summary('DEVELOPMENT', state.fn.dev) : null;
    },
    createFunction: (name, config, code) => {
      assertPanelFunction(name);
      state.fn = { dev: { code: Buffer.from(code), comment: config.Comment, runtime: config.Runtime, etag: 'FN1' }, live: null };
      record('createFunction', { config });
      return { ETag: 'FN1' };
    },
    updateFunction: (name, etag, config, code) => {
      assertPanelFunction(name);
      if (state.fn.dev.etag !== etag) throw new Error('PreconditionFailed');
      state.fn.dev = { code: Buffer.from(code), comment: config.Comment, runtime: config.Runtime, etag: `${etag}+` };
      record('updateFunction', { config });
      return { ETag: state.fn.dev.etag };
    },
    publishFunction: (name, etag) => {
      assertPanelFunction(name);
      if (state.fn.dev.etag !== etag) throw new Error('PreconditionFailed');
      state.fn.live = { ...state.fn.dev };
      record('publishFunction');
      return { FunctionSummary: { FunctionMetadata: { FunctionARN: FN_ARN, Stage: 'LIVE' } } };
    },
    readIndexHtml: () => state.indexHtml,
    updateDistribution: (id, etag, config) => {
      assertStagingDistribution(id);
      if (state.dist.ETag !== etag) throw new Error('PreconditionFailed');
      state.dist = { ...state.dist, ETag: `${etag}+`, Status: 'InProgress', config: structuredClone(config) };
      record('updateDistribution', { config });
      return {};
    },
  };
  return { state, client, readState: (env) => readState(env, client) };
}

// The state after a good apply: the function LIVE with our code, the panel policy current, the behavior in place.
function attachedAws({ policyConfig = desiredPolicyConfig(INDEX, TEMPLATE), code = SOURCE.code, behavior = null, ...rest } = {}) {
  const fn = { dev: { code, comment: FUNCTION_COMMENT, runtime: FUNCTION_RUNTIME, etag: 'FNDEV' }, live: { code, comment: FUNCTION_COMMENT, runtime: FUNCTION_RUNTIME } };
  const config = baseConfig();
  const panel = behavior || desiredBehavior(config.DefaultCacheBehavior, 'stg-panel-x', FN_ARN);
  return fakeAws({ config: desiredDistributionConfig(config, panel), policies: { 'stg-panel-x': { ETag: 'POLX', config: policyConfig } }, fn, ...rest });
}

function tmpRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'checksops-staging-procore-panel-'));
  fs.mkdirSync(path.join(root, 'ops/deployment-guard'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/accepted-contracts.json'), path.join(root, 'ops/deployment-guard/accepted-contracts.json'));
  return root;
}

const deps = (aws, root, extra = {}) => ({ root, template: TEMPLATE, source: SOURCE, readState: aws.readState, ...extra });
const inspect = (aws, root = tmpRoot()) => preflight({ ...ENV, CHECKSOPS_STAGING_PROCORE_PANEL_MODE: 'inspect' }, deps(aws, root));

async function preflightChange(mode, root, aws, extra = {}) {
  const inspected = await inspect(aws, root);
  return preflight({
    ...ENV,
    CHECKSOPS_STAGING_PROCORE_PANEL_MODE: mode,
    CHECKSOPS_EXPECTED_SNAPSHOT_SHA256: inspected.snapshot_sha256,
    CHECKSOPS_STAGING_PROCORE_PANEL_APPROVAL: APPROVAL_PHRASES[mode],
    ...extra,
  }, deps(aws, root, { signer: (unsigned) => unsigned }));
}

const writerEnv = (result) => ({
  CHECKSOPS_STAGING_PROCORE_PANEL_EXECUTE: '1',
  CHECKSOPS_DEPLOYMENT_GUARD_APPLY: '1',
  CHECKSOPS_DEPLOYMENT_GUARD_RECEIPT: result.authorization.receiptFile,
  CHECKSOPS_STAGING_PROCORE_PANEL_INPUT: result.authorization.panelInput,
  CHECKSOPS_WORKSTREAM_ID: result.identity.workstreamId,
  CHECKSOPS_COMMIT: SHA,
});

function quiet(fn) {
  const write = process.stdout.write;
  process.stdout.write = () => true;
  try { return fn(); } finally { process.stdout.write = write; }
}

const runWriter = (result, aws, root) => quiet(() => writer(writerEnv(result), { client: aws.client, guardRoot: root, template: TEMPLATE, source: SOURCE }));
const settle = (aws) => { aws.state.dist.Status = 'Deployed'; };
const verifyAs = (aws, root, expect) => preflight({ ...ENV, CHECKSOPS_STAGING_PROCORE_PANEL_MODE: 'verify', CHECKSOPS_STAGING_PROCORE_PANEL_VERIFY_EXPECT: expect }, deps(aws, root));
const evaluateSnapshot = (aws) => {
  const live = aws.readState({});
  return classify(live.snapshot, desiredPolicyConfig(live.raw.indexHtml, TEMPLATE), SOURCE, live.raw.distributionConfig.DefaultCacheBehavior);
};

test('the deployment type is registered, both scripts are in the bypass inventory, and the CSP tool knows the panel pattern', () => {
  assert.ok(DEPLOYMENT_TYPES.includes(DEPLOYMENT_TYPE));
  const rows = Object.fromEntries(JSON.parse(read('ops/deployment-guard/bypass-inventory.json')).scripts.map((row) => [row.path, row]));
  assert.equal(rows['scripts/deployment-guard/staging-procore-panel-frame.mjs'].classification, 'GUARDED');
  assert.equal(rows['scripts/deployment-guard/github-staging-procore-panel-frame.mjs'].classification, 'SAFE');
  assert.equal(TARGET_COMPONENT, 'staging-frontend');
  assert.equal(PATH_PATTERN, '/integrations/procore/panel*');
  assert.equal(PATH_PATTERN, PROCORE_PANEL_PATH_PATTERN);
  // The page route and the template in src/lib/procorePanel.ts use this same path.
  assert.equal(PANEL_PATH, '/integrations/procore/panel');
});

test('the function serves /index.html for the panel path only, and passes every other request on unchanged', () => {
  assert.match(SOURCE.sha256, /^[0-9a-f]{64}$/);
  for (const uri of SAMPLE_URIS) assert.equal(runFunctionSource(SOURCE.code, uri), expectedRewrite(uri), uri);
  assert.equal(runFunctionSource(SOURCE.code, PANEL_PATH), '/index.html');
  assert.equal(runFunctionSource(SOURCE.code, `${PANEL_PATH}/`), '/index.html');
  assert.equal(runFunctionSource(SOURCE.code, `${PANEL_PATH}/x.js`), `${PANEL_PATH}/x.js`);
  assert.equal(runFunctionSource(SOURCE.code, '/assets/app.js'), '/assets/app.js');
  // A function that rewrites more, answers itself, or has CRLF line endings is refused.
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, 'aws/cloudfront'), { recursive: true });
  const file = path.join(root, 'aws/cloudfront/procore-panel-rewrite.js');
  fs.writeFileSync(file, 'function handler(event) { var r = event.request; r.uri = "/index.html"; return r; }\n');
  assert.throws(() => loadFunctionSource(root), /function_source_behavior/);
  fs.writeFileSync(file, 'function handler(event) { return { statusCode: 200 }; }\n');
  assert.throws(() => loadFunctionSource(root), /function_source_answers_instead_of_passing_on/);
  fs.writeFileSync(file, read('aws/cloudfront/procore-panel-rewrite.js').replace(/\n/g, '\r\n'));
  assert.throws(() => loadFunctionSource(root), /function_source_crlf/);
});

test('the panel policy: the staging template headers without X-Frame-Options, and an enforcing CSP that lets only Procore frame the page', () => {
  const desired = desiredPolicyConfig(INDEX, TEMPLATE);
  assert.equal(desired.Name, POLICY_NAME);
  assert.equal(desired.SecurityHeadersConfig.FrameOptions, undefined);
  assert.ok(TEMPLATE.SecurityHeadersConfig.FrameOptions, 'the site template still sets X-Frame-Options');
  const csp = desired.SecurityHeadersConfig.ContentSecurityPolicy;
  assert.equal(csp.Override, true);
  assert.equal(csp.ContentSecurityPolicy, buildCsp({ environment: 'staging', indexHtml: INDEX, enforce: true, frameAncestors: ["'self'", 'https://*.procore.com'] }));
  assert.match(csp.ContentSecurityPolicy, /frame-ancestors 'self' https:\/\/\*\.procore\.com(;|$)/);
  // The site's own enforcing CSP is unchanged: frame-ancestors 'self' only.
  assert.match(buildCsp({ environment: 'staging', indexHtml: INDEX, enforce: true }), /frame-ancestors 'self'(;|$)/);
  // Everything else is the template's.
  const rest = structuredClone(TEMPLATE.SecurityHeadersConfig);
  delete rest.FrameOptions;
  const got = structuredClone(desired.SecurityHeadersConfig);
  delete got.ContentSecurityPolicy;
  delete rest.ContentSecurityPolicy;
  assert.deepEqual(got, rest);
  assert.equal(desired.CustomHeadersConfig, undefined);
  // No wider frame-ancestors can be asked for.
  assert.throws(() => buildCsp({ environment: 'staging', indexHtml: INDEX, enforce: true, frameAncestors: ['*'] }), /frame_ancestors_not_allowed/);
  assert.throws(() => buildCsp({ environment: 'staging', indexHtml: INDEX, enforce: true, frameAncestors: ["'self'", 'https://*.example.com'] }), /frame_ancestors_not_allowed/);
});

test('the panel behavior is the default behavior plus this path, the panel policy and the function; nothing else in the distribution moves', () => {
  const before = baseConfig();
  const behavior = desiredBehavior(before.DefaultCacheBehavior, 'stg-panel-1', FN_ARN);
  assert.equal(behavior.PathPattern, PATH_PATTERN);
  assert.equal(behavior.ResponseHeadersPolicyId, 'stg-panel-1');
  assert.deepEqual(behavior.FunctionAssociations, { Quantity: 1, Items: [{ FunctionARN: FN_ARN, EventType: 'viewer-request' }] });
  assert.deepEqual(behavior.LambdaFunctionAssociations, { Quantity: 0 });
  for (const key of ['TargetOriginId', 'ViewerProtocolPolicy', 'CachePolicyId', 'OriginRequestPolicyId', 'Compress']) assert.equal(behavior[key], before.DefaultCacheBehavior[key], key);
  assert.throws(() => desiredBehavior(before.DefaultCacheBehavior, PRODUCTION_POLICY_ID, FN_ARN), /staging_only/);
  const after = desiredDistributionConfig(before, behavior);
  assert.deepEqual(after.CacheBehaviors, { Quantity: 1, Items: [behavior] });
  assert.deepEqual(after.DefaultCacheBehavior, before.DefaultCacheBehavior);
  assert.doesNotThrow(() => assertOnlyCacheBehaviorDelta(before, after, behavior));
  assert.throws(() => assertOnlyCacheBehaviorDelta(before, { ...after, Enabled: false }, behavior), /post_write_distribution_drift/);
  assert.throws(() => assertOnlyCacheBehaviorDelta(before, desiredDistributionConfig(before, { ...behavior, Compress: false }), behavior), /post_write_behavior_mismatch/);
  assert.doesNotThrow(() => assertOnlyCacheBehaviorDelta(after, desiredDistributionConfig(after, null), null));
});

test('staging only: the production distribution, policy and function are refused before any AWS call', () => {
  assert.throws(() => assertStagingDistribution(PRODUCTION_DISTRIBUTION_ID), /staging_only/);
  assert.throws(() => awsClient.getDistribution(PRODUCTION_DISTRIBUTION_ID, {}), /staging_only/);
  assert.throws(() => awsClient.updateDistribution(PRODUCTION_DISTRIBUTION_ID, 'E', {}, {}), /staging_only/);
  assert.throws(() => awsClient.getPolicy(PRODUCTION_POLICY_ID, {}), /staging_only/);
  assert.throws(() => awsClient.updatePolicy(PRODUCTION_POLICY_ID, 'E', {}, {}), /staging_only/);
  for (const call of [
    () => awsClient.getLiveFunction(PRODUCTION_FUNCTION_NAME, {}),
    () => awsClient.describeDevelopment(PRODUCTION_FUNCTION_NAME, {}),
    () => awsClient.createFunction(PRODUCTION_FUNCTION_NAME, {}, '', {}),
    () => awsClient.updateFunction(PRODUCTION_FUNCTION_NAME, 'E', {}, '', {}),
    () => awsClient.publishFunction(PRODUCTION_FUNCTION_NAME, 'E', {}),
    () => awsClient.publishFunction('another-function', 'E', {}),
  ]) assert.throws(call, /staging_only:function/);
});

test('classify: READY with no cache behavior; BLOCKED on another behavior, a foreign policy or function, production ids, or drift', () => {
  assert.equal(evaluateSnapshot(fakeAws()).state, 'READY');
  assert.equal(evaluateSnapshot(attachedAws()).state, 'ATTACHED_CURRENT');
  const other = baseConfig();
  other.CacheBehaviors = { Quantity: 1, Items: [{ ...other.DefaultCacheBehavior, PathPattern: '/api/*' }] };
  const cases = [
    [fakeAws({ config: other }), 'cache_behaviors_drift'],
    [attachedAws({ behavior: { ...desiredBehavior(baseConfig().DefaultCacheBehavior, 'someone-elses', FN_ARN) } }), 'panel_behavior_foreign_policy'],
    [attachedAws({ behavior: desiredBehavior(baseConfig().DefaultCacheBehavior, 'stg-panel-x', 'arn:aws:cloudfront::806168576068:function/other') }), 'panel_behavior_foreign_function'],
    [attachedAws({ behavior: { ...desiredBehavior(baseConfig().DefaultCacheBehavior, 'stg-panel-x', FN_ARN), LambdaFunctionAssociations: { Quantity: 1, Items: [{}] } } }), 'panel_behavior_has_lambda'],
    [attachedAws({ code: Buffer.from('function handler(e){return e.request;}\n') }), 'function_code_not_ours'],
    [attachedAws({ policyConfig: { ...desiredPolicyConfig(INDEX, TEMPLATE), CustomHeadersConfig: { Quantity: 1, Items: [{ Header: 'x', Value: 'y', Override: true }] } } }), 'policy_has_unowned_settings'],
  ];
  for (const [aws, problem] of cases) {
    const result = evaluateSnapshot(aws);
    assert.equal(result.state, 'BLOCKED', problem);
    assert.ok(result.problems.includes(problem), `${problem}: ${result.problems.join(',')}`);
  }
  for (const [mutate, problem] of [
    [(s) => { s.distribution.Id = PRODUCTION_DISTRIBUTION_ID; }, 'distribution_not_staging'],
    [(s) => { s.distribution.Aliases = ['checksops.com']; }, 'aliases_drift'],
    [(s) => { s.distribution.Status = 'InProgress'; }, 'distribution_not_deployed'],
    [(s) => { s.distribution.DefaultResponseHeadersPolicyId = PRODUCTION_POLICY_ID; }, 'production_policy_attached'],
    [(s) => { s.policies_named = ['a', 'b']; }, 'duplicate_policy_name'],
    [(s) => { s.function = { ...s.function, runtime: 'cloudfront-js-1.0' }; }, 'function_runtime_drift'],
  ]) {
    const live = attachedAws().readState({});
    mutate(live.snapshot);
    const result = classify(live.snapshot, desiredPolicyConfig(INDEX, TEMPLATE), SOURCE, live.raw.distributionConfig.DefaultCacheBehavior);
    assert.equal(result.state, 'BLOCKED', problem);
    assert.ok(result.problems.includes(problem), problem);
  }
  assert.equal(actionFor('apply', 'READY'), 'attach');
  assert.equal(actionFor('apply', 'ATTACHED_STALE'), 'update');
  assert.equal(actionFor('apply', 'ATTACHED_CURRENT'), null);
  assert.equal(actionFor('apply', 'BLOCKED'), null);
  assert.equal(actionFor('rollback', 'ATTACHED_CURRENT'), 'detach');
  assert.equal(actionFor('rollback', 'ATTACHED_STALE'), 'detach');
  assert.equal(actionFor('rollback', 'READY'), null);
  assert.equal(actionFor('rollback', 'BLOCKED'), null);
  assert.equal(actionFor('inspect', 'READY'), null);
});

test('ATTACHED_STALE: a new inline script in index.html, a changed default behavior, or an old function comment', () => {
  const stalePolicy = attachedAws({ policyConfig: desiredPolicyConfig(INDEX.replace('<script>', '<script>/* old */'), TEMPLATE) });
  assert.equal(evaluateSnapshot(stalePolicy).state, 'ATTACHED_STALE');
  const oldDefault = { ...baseConfig().DefaultCacheBehavior, Compress: false };
  const staleCopy = attachedAws({ behavior: desiredBehavior(oldDefault, 'stg-panel-x', FN_ARN) });
  assert.equal(evaluateSnapshot(staleCopy).state, 'ATTACHED_STALE');
  const staleFn = attachedAws();
  staleFn.state.fn.live.comment = 'old';
  assert.equal(evaluateSnapshot(staleFn).state, 'ATTACHED_STALE');
  // The site's own policy changing on the default behavior (the CSP tool) does not make the copy stale.
  const sitePolicyMoved = attachedAws();
  sitePolicyMoved.state.dist.config.DefaultCacheBehavior.ResponseHeadersPolicyId = 'another-site-policy';
  assert.equal(evaluateSnapshot(sitePolicyMoved).state, 'ATTACHED_CURRENT');
});

test('inspect makes no writes and reports the CSP the panel would get; its AWS session is read-only', async () => {
  const aws = fakeAws();
  const result = await inspect(aws);
  assert.equal(result.state, 'READY');
  assert.equal(result.mutation, false);
  assert.equal(result.cache_behaviors, 'none');
  assert.equal(result.function_arn, 'none');
  assert.equal(result.function_source_sha256, SOURCE.sha256);
  assert.equal(result.panel_csp, desiredPolicyConfig(INDEX, TEMPLATE).SecurityHeadersConfig.ContentSecurityPolicy.ContentSecurityPolicy);
  assert.match(result.snapshot_sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(aws.state.writes, []);
  const workflow = read('.github/workflows/guarded-staging-procore-panel-frame.yml');
  const inspectPolicy = workflow.split('Configure read-only staging AWS session (inspect)')[1].split('- name:')[0];
  assert.equal(/Update|Create|Delete|Publish|kms:Sign|PutObject/.test(inspectPolicy), false);
});

test('apply: the receipt lets the writer create and publish the function, create the policy and add only the panel behavior; single use', async () => {
  const root = tmpRoot();
  const aws = fakeAws();
  const before = structuredClone(aws.state.dist.config);
  const result = await preflightChange('apply', root, aws);
  assert.equal(result.action, 'attach');
  const receipt = JSON.parse(fs.readFileSync(result.authorization.receiptFile, 'utf8'));
  assert.equal(receipt.deployment_type, DEPLOYMENT_TYPE);
  assert.equal(receipt.target_environment, 'staging');
  assert.deepEqual(receipt.owned_components, OWNED_COMPONENTS.attach);
  assert.equal(runWriter(result, aws, root), 0);
  assert.deepEqual(aws.state.writes.map((w) => w.op), ['createFunction', 'publishFunction', 'createPolicy', 'updateDistribution']);
  assert.deepEqual(aws.state.writes[0].config, { Comment: FUNCTION_COMMENT, Runtime: FUNCTION_RUNTIME });
  assert.deepEqual(aws.state.fn.live.code, SOURCE.code);
  assert.deepEqual(aws.state.writes[2].config, desiredPolicyConfig(INDEX, TEMPLATE));
  const expected = desiredDistributionConfig(before, desiredBehavior(before.DefaultCacheBehavior, 'stg-panel-1', FN_ARN));
  assert.deepEqual(aws.state.dist.config, expected);
  assert.equal(aws.state.dist.config.DefaultCacheBehavior.ResponseHeadersPolicyId, SITE_POLICY);
  assert.equal(aws.state.policies[PRODUCTION_POLICY_ID].ETag, 'PRODETAG');
  settle(aws);
  assert.equal((await verifyAs(aws, root, 'attached')).state, 'VERIFIED');
  await assert.rejects(verifyAs(aws, root, 'detached'), /not the expected one/);
  // The same receipt cannot run again (the state is now ATTACHED_CURRENT, and the receipt is spent).
  assert.throws(() => runWriter(result, aws, root), /state_refused|guard_refused|receipt_consumption_failed/);
  assert.equal(aws.state.writes.length, 4);
  // And apply now refuses.
  await assert.rejects(preflightChange('apply', tmpRoot(), aws), /refused in state ATTACHED_CURRENT/);
});

test('apply on ATTACHED_STALE updates only what is out of date: the policy for a new inline script, not the function or the distribution', async () => {
  const root = tmpRoot();
  const aws = attachedAws({ policyConfig: desiredPolicyConfig(INDEX.replace('<script>', '<script>/* old */'), TEMPLATE) });
  const result = await preflightChange('apply', root, aws);
  assert.equal(result.action, 'update');
  assert.equal(runWriter(result, aws, root), 0);
  assert.deepEqual(aws.state.writes.map((w) => w.op), ['updatePolicy']);
  assert.equal(aws.state.writes[0].id, 'stg-panel-x');
  assert.equal(evaluateSnapshot(aws).state, 'ATTACHED_CURRENT');
});

test('apply on ATTACHED_STALE with an old function comment updates and republishes the function only', async () => {
  const root = tmpRoot();
  const aws = attachedAws();
  aws.state.fn.live.comment = 'old';
  aws.state.fn.dev.comment = 'old';
  const result = await preflightChange('apply', root, aws);
  assert.equal(runWriter(result, aws, root), 0);
  assert.deepEqual(aws.state.writes.map((w) => w.op), ['updateFunction', 'publishFunction']);
  assert.equal(evaluateSnapshot(aws).state, 'ATTACHED_CURRENT');
});

test('rollback removes only the panel behavior; the site and its policy are as before; the policy and the function stay', async () => {
  const root = tmpRoot();
  const aws = attachedAws();
  const result = await preflightChange('rollback', root, aws);
  assert.equal(result.action, 'detach');
  const receipt = JSON.parse(fs.readFileSync(result.authorization.receiptFile, 'utf8'));
  assert.deepEqual(receipt.owned_components, OWNED_COMPONENTS.detach);
  assert.equal(runWriter(result, aws, root), 0);
  assert.deepEqual(aws.state.writes.map((w) => w.op), ['updateDistribution']);
  assert.deepEqual(aws.state.dist.config, baseConfig());
  assert.ok(aws.state.policies['stg-panel-x']);
  assert.ok(aws.state.fn.live);
  settle(aws);
  assert.equal((await verifyAs(aws, root, 'detached')).state, 'VERIFIED');
  // Apply again re-attaches with the existing policy and function: only the distribution changes.
  const root2 = tmpRoot();
  const again = await preflightChange('apply', root2, aws);
  aws.state.writes.length = 0;
  assert.equal(runWriter(again, aws, root2), 0);
  assert.deepEqual(aws.state.writes.map((w) => w.op), ['updateDistribution']);
});

test('apply and rollback need their exact phrase and the inspect snapshot; a near-miss, the other phrase or a stale hash is refused', async () => {
  const aws = fakeAws();
  const inspected = await inspect(aws);
  const run = (env) => preflight({ ...ENV, CHECKSOPS_STAGING_PROCORE_PANEL_MODE: 'apply', CHECKSOPS_EXPECTED_SNAPSHOT_SHA256: inspected.snapshot_sha256, ...env }, deps(aws, tmpRoot(), { signer: (u) => u }));
  for (const approval of [undefined, '', 'allow procore to frame the panel on staging', `${APPROVAL_PHRASES.apply} `, APPROVAL_PHRASES.rollback, 'ALLOW PROCORE TO FRAME THE SITE ON STAGING']) {
    await assert.rejects(run({ CHECKSOPS_STAGING_PROCORE_PANEL_APPROVAL: approval }), /exact approval phrase/);
  }
  await assert.rejects(run({ CHECKSOPS_STAGING_PROCORE_PANEL_APPROVAL: APPROVAL_PHRASES.apply, CHECKSOPS_EXPECTED_SNAPSHOT_SHA256: 'f'.repeat(64) }), /changed since the inspect run/);
  await assert.rejects(run({ CHECKSOPS_STAGING_PROCORE_PANEL_APPROVAL: APPROVAL_PHRASES.apply, CHECKSOPS_EXPECTED_SNAPSHOT_SHA256: '' }), /expected_snapshot_sha256/);
  assert.throws(() => validateChangeInputs({ mode: 'verify', approval: 'x', expectedFingerprint: 'a'.repeat(64), liveFingerprint: 'a'.repeat(64) }), /exact approval phrase/);
  assert.deepEqual(APPROVAL_PHRASES, { apply: 'ALLOW PROCORE TO FRAME THE PANEL ON STAGING', rollback: 'REMOVE PROCORE PANEL FRAMING FROM STAGING' });
  // Only from main, with a full identity.
  assert.throws(() => workflowIdentity({ ...ENV, GITHUB_REF_NAME: 'claude/x' }), /only run from main/);
  assert.throws(() => workflowIdentity({ ...ENV, GITHUB_SHA: 'abc' }), /identity is incomplete/);
  assert.equal(workflowIdentity(ENV).workstreamId, 'github-staging-procore-panel-6161');
  await assert.rejects(preflight({ ...ENV, CHECKSOPS_STAGING_PROCORE_PANEL_MODE: 'enforce' }, deps(aws, tmpRoot())), /mode must be/);
});

test('drift refuses: any move after the receipt and before the first write stops the writer with nothing written', async () => {
  const root = tmpRoot();
  const aws = fakeAws();
  const result = await preflightChange('apply', root, aws);
  aws.state.dist.ETag = 'DIST-MOVED';
  assert.throws(() => runWriter(result, aws, root), /guard_refused|toctou_drift/);
  assert.deepEqual(aws.state.writes, []);
  // A moved index.html is drift too.
  const root2 = tmpRoot();
  const aws2 = fakeAws();
  const result2 = await preflightChange('apply', root2, aws2);
  aws2.state.indexHtml = INDEX.replace('<script>', '<script>/* new */');
  assert.throws(() => runWriter(result2, aws2, root2), /guard_refused|toctou_drift/);
  assert.deepEqual(aws2.state.writes, []);
});

test('the writer fails closed when CloudFront stores anything but the asked behavior', async () => {
  const root = tmpRoot();
  const aws = fakeAws({ mutate: (state, op) => { if (op === 'updateDistribution') state.dist.config.Enabled = false; } });
  const result = await preflightChange('apply', root, aws);
  assert.throws(() => runWriter(result, aws, root), /post_write_distribution_drift/);
});

test('the writer refuses plan-only runs, caller-supplied config, a receipt for another action or type, and no receipt', async () => {
  const aws = fakeAws();
  assert.equal(quiet(() => writer({}, { client: aws.client, template: TEMPLATE, source: SOURCE })), 2);
  const root = tmpRoot();
  const result = await preflightChange('apply', root, aws);
  const input = JSON.parse(fs.readFileSync(result.authorization.panelInput, 'utf8'));
  for (const extra of [{ policy_id: 'x' }, { policy_config: {} }, { distribution_config: {} }, { csp: 'frame-ancestors *' }, { function_code: 'x' }, { behavior: {} }]) {
    fs.writeFileSync(result.authorization.panelInput, JSON.stringify({ ...input, ...extra }));
    assert.throws(() => runWriter(result, aws, root), /caller_supplied_config_forbidden/);
  }
  fs.writeFileSync(result.authorization.panelInput, JSON.stringify({ ...input, action: 'update' }));
  assert.throws(() => runWriter(result, aws, root), /action_mismatch/);
  fs.writeFileSync(result.authorization.panelInput, JSON.stringify({ ...input, mode: 'rollback' }));
  assert.throws(() => runWriter(result, aws, root), /state_refused/);
  fs.writeFileSync(result.authorization.panelInput, JSON.stringify({ ...input, mode: 'enforce' }));
  assert.throws(() => runWriter(result, aws, root), /mode_invalid/);
  // A staging-frontend receipt of another deployment type (the CSP tool's) does not authorize this.
  const root2 = tmpRoot();
  const snapshot = aws.readState({}).snapshot;
  const lease = acquireLease(root2, { workstream_id: 'ws-csp', component: TARGET_COMPONENT, environment: 'staging', commit: SHA, operator: 'x' });
  const other = issueReceipt(root2, {
    workstream_id: 'ws-csp', branch: 'main', commit: SHA, target_environment: 'staging', target_component: TARGET_COMPONENT,
    deployment_type: 'cloudfront-response-headers-policy', owned_components: OWNED_COMPONENTS.attach, preflight_live_fingerprint: snapshot, lease: lease.details.lease,
  });
  assert.equal(other.ok, true, other.message);
  const otherInput = path.join(root2, 'input.json');
  fs.writeFileSync(otherInput, JSON.stringify({ mode: 'apply', action: 'attach', workstream_id: 'ws-csp', commit: SHA, receipt_path: other.details.file }));
  const env = { CHECKSOPS_STAGING_PROCORE_PANEL_EXECUTE: '1', CHECKSOPS_DEPLOYMENT_GUARD_APPLY: '1', CHECKSOPS_DEPLOYMENT_GUARD_RECEIPT: other.details.file, CHECKSOPS_STAGING_PROCORE_PANEL_INPUT: otherInput };
  assert.throws(() => quiet(() => writer(env, { client: aws.client, guardRoot: root2, template: TEMPLATE, source: SOURCE })), /guard_refused|receipt_type_mismatch/);
  // A detach receipt cannot attach.
  const root3 = tmpRoot();
  const lease3 = acquireLease(root3, { workstream_id: 'ws-d', component: TARGET_COMPONENT, environment: 'staging', commit: SHA, operator: 'x' });
  const detachOnly = issueReceipt(root3, {
    workstream_id: 'ws-d', branch: 'main', commit: SHA, target_environment: 'staging', target_component: TARGET_COMPONENT,
    deployment_type: DEPLOYMENT_TYPE, owned_components: OWNED_COMPONENTS.detach, preflight_live_fingerprint: snapshot, lease: lease3.details.lease,
  });
  assert.equal(detachOnly.ok, true, detachOnly.message);
  const detachInput = path.join(root3, 'input.json');
  fs.writeFileSync(detachInput, JSON.stringify({ mode: 'apply', action: 'attach', workstream_id: 'ws-d', commit: SHA, receipt_path: detachOnly.details.file }));
  const env3 = { CHECKSOPS_STAGING_PROCORE_PANEL_EXECUTE: '1', CHECKSOPS_DEPLOYMENT_GUARD_APPLY: '1', CHECKSOPS_DEPLOYMENT_GUARD_RECEIPT: detachOnly.details.file, CHECKSOPS_STAGING_PROCORE_PANEL_INPUT: detachInput };
  assert.throws(() => quiet(() => writer(env3, { client: aws.client, guardRoot: root3, template: TEMPLATE, source: SOURCE })), /receipt_component_mismatch/);
  // No receipt at all.
  const noReceipt = { CHECKSOPS_STAGING_PROCORE_PANEL_EXECUTE: '1', CHECKSOPS_STAGING_PROCORE_PANEL_INPUT: otherInput };
  assert.throws(() => quiet(() => writer(noReceipt, { client: aws.client, guardRoot: tmpRoot(), template: TEMPLATE, source: SOURCE })), /guard_refused/);
  assert.deepEqual(aws.state.writes, []);
});

test('the snapshot pins the distribution, the policy, the LIVE function code and index.html', () => {
  const live = attachedAws().readState({});
  assert.equal(live.snapshot.function.live_code_sha256, SOURCE.sha256);
  assert.equal(live.snapshot.function.arn, FN_ARN);
  assert.equal(live.snapshot.distribution.behaviors[0].PathPattern, PATH_PATTERN);
  assert.equal(live.snapshot.policy.Id, 'stg-panel-x');
  assert.match(live.snapshot.index.sha256, /^[0-9a-f]{64}$/);
  const none = normalizeSnapshot({ distribution: { ETag: 'E', Distribution: { Id: DISTRIBUTION_ID, DistributionConfig: baseConfig() } }, policies: {}, policy: null, fn: null, indexHtml: INDEX });
  assert.equal(none.function, null);
  assert.equal(none.policy, null);
  assert.deepEqual(none.distribution.behaviors, []);
});

test('the workflow: its own role, the exact phrases, safety tests, and a public check that only the panel may be framed', () => {
  const workflow = read('.github/workflows/guarded-staging-procore-panel-frame.yml');
  assert.match(workflow, /arn:aws:iam::806168576068:role\/ChecksOpsGitHubStagingProcorePanelFrame/);
  assert.match(workflow, /CHECKSOPS_STAGING_PROCORE_PANEL_FRAME_ROLE_ARN/);
  assert.match(workflow, /environment: staging/);
  assert.ok(workflow.includes(APPROVAL_PHRASES.apply));
  assert.ok(workflow.includes(APPROVAL_PHRASES.rollback));
  assert.ok(workflow.includes('aws/tests/github-staging-procore-panel-frame.test.mjs'));
  assert.ok(workflow.includes('scan-bypass.mjs'));
  // Verify runs only after the distribution is Deployed again (apply run 50150522565).
  const writerAt = workflow.indexOf('- name: Change through the official receipt-gated staging Procore panel writer');
  const waitAt = workflow.indexOf('- name: Wait until the staging distribution is deployed');
  const verifyAt = workflow.indexOf('- name: Verify the staging state and that nothing else moved');
  assert.ok(writerAt > 0 && writerAt < waitAt && waitAt < verifyAt);
  assert.match(workflow.slice(waitAt, verifyAt), /run: aws cloudfront wait distribution-deployed --id E1CG52WRQZI7X1\n/);
  assert.match(workflow, /curl [^\n]*"https:\/\/staging\.checksops\.com\/integrations\/procore\/panel\?procore_company_id=/);
  assert.ok(workflow.includes("frame-ancestors 'self' https://\\*.procore.com") || workflow.includes("frame-ancestors 'self' https://*.procore.com"));
  assert.equal(/E1B0ZWWO5559U5|checksops\.com\/integrations|production-procore/.test(workflow.replace(/staging\.checksops\.com/g, '')), false);
});

test('the IAM source: only the staging distribution, the panel function and response headers policies; production is denied', () => {
  const trust = JSON.parse(read('aws/staging-procore-panel-frame/policies/trust-policy.json'));
  assert.equal(trust.Statement.length, 1);
  assert.deepEqual(trust.Statement[0].Condition.StringEquals, {
    'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
    'token.actions.githubusercontent.com:sub': 'repo:michaelcarletta-cmd/ChecksOps:environment:staging',
  });
  const policy = JSON.parse(read('aws/staging-procore-panel-frame/policies/permissions-policy.json'));
  const allows = policy.Statement.filter((s) => s.Effect === 'Allow');
  for (const action of allows.flatMap((s) => [].concat(s.Action))) assert.equal(/^(iam|sts|organizations|lambda):|^\*$|s3:Put|s3:Delete|cloudfront:\*|Delete/.test(action), false, action);
  const updateDistribution = allows.find((s) => [].concat(s.Action).includes('cloudfront:UpdateDistribution'));
  assert.deepEqual([].concat(updateDistribution.Resource), [`arn:aws:cloudfront::806168576068:distribution/${DISTRIBUTION_ID}`]);
  const publish = allows.find((s) => [].concat(s.Action).includes('cloudfront:PublishFunction'));
  assert.deepEqual([].concat(publish.Resource), [`arn:aws:cloudfront::806168576068:function/${FUNCTION_NAME}`]);
  const denied = policy.Statement.filter((s) => s.Effect === 'Deny').flatMap((s) => [].concat(s.Resource));
  assert.ok(denied.includes(`arn:aws:cloudfront::806168576068:response-headers-policy/${PRODUCTION_POLICY_ID}`));
  assert.ok(denied.includes(`arn:aws:cloudfront::806168576068:distribution/${PRODUCTION_DISTRIBUTION_ID}`));
  assert.ok(denied.includes(`arn:aws:cloudfront::806168576068:function/${PRODUCTION_FUNCTION_NAME}`));
});
