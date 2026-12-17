#!/usr/bin/env node
/**
 * Receipt-gated writer that lets Procore show the ChecksOps side panel page in a frame, on staging
 * only (ops/deployment-guard/STAGING_PROCORE_PANEL_FRAME.md). Distribution E1CG52WRQZI7X1.
 *
 * Every other page keeps frame-ancestors 'self' and X-Frame-Options SAMEORIGIN from the default
 * behavior's policy (checksops-staging-browser-security-headers, staging-csp-headers.mjs). Only
 * /integrations/procore/panel gets its own cache behavior, with:
 *   - the response headers policy checksops-staging-procore-panel-headers: the staging template's
 *     security headers without X-Frame-Options (it cannot name another site), plus an enforcing
 *     Content-Security-Policy built by spa-csp.mjs from the live index.html with frame-ancestors
 *     'self' https://*.procore.com;
 *   - the CloudFront Function checksops-staging-procore-panel-rewrite (viewer request,
 *     aws/cloudfront/procore-panel-rewrite.js) serving /index.html for the panel path, so the
 *     response never goes through the 403/404 error page.
 *
 * Exact permitted mutations:
 *   attach: create (or bring current) the function and publish it LIVE, create (or bring current)
 *           the policy, then add the one cache behavior /integrations/procore/panel* (a copy of the
 *           default behavior with that policy and that function). Nothing else in the distribution.
 *   update: the behavior is in place; bring the policy and/or the function current (a new inline
 *           script in index.html, a changed default behavior to copy). The behavior is rewritten only
 *           if it no longer equals the desired copy.
 *   detach: remove that one cache behavior. The policy and the function stay (unattached).
 *
 * The distribution, the policy, the function's LIVE stage and the live index.html are pinned
 * through the receipt: the signed preflight fingerprint is the whole snapshot, the writer re-reads
 * it before and immediately before the first write, sends If-Match ETags, and after the write
 * checks the distribution config changed only in CacheBehaviors.
 * Production (E1B0ZWWO5559U5, its policy 756a8f23-… and checksops-production-spa-fallback) is
 * refused at every read and write.
 *
 * Run only from guarded-staging-procore-panel-frame.yml after github-staging-procore-panel-frame.mjs
 * issued the receipt.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { refuseUnguardedDeploy, resolveGuardRoot } from './require-guard.mjs';
import { consumeReceiptOnce } from './lib/consumed-receipts.mjs';
import { PROCORE_PANEL_FRAME_ANCESTORS, buildCsp } from './lib/spa-csp.mjs';
import {
  DISTRIBUTION_ID,
  PRODUCTION_DISTRIBUTION_ID,
  PRODUCTION_POLICY_ID,
  PROCORE_PANEL_PATH_PATTERN,
  STAGING_ALIAS,
  STAGING_BUCKET,
  loadTemplatePolicy,
  normalizePolicyConfig,
} from './staging-csp-headers.mjs';

const AWS = process.env.AWS_CLI || process.env.AWS || 'aws';
const REGION = process.env.AWS_REGION || 'us-east-1';
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const PANEL_PATH = '/integrations/procore/panel';
export const PATH_PATTERN = PROCORE_PANEL_PATH_PATTERN;
export const POLICY_NAME = 'checksops-staging-procore-panel-headers';
export const POLICY_COMMENT = 'Staging baseline headers for the Procore side panel: enforcing CSP, frame-ancestors with Procore.';
export const FUNCTION_NAME = 'checksops-staging-procore-panel-rewrite';
export const FUNCTION_SOURCE = 'aws/cloudfront/procore-panel-rewrite.js';
export const FUNCTION_RUNTIME = 'cloudfront-js-2.0';
export const FUNCTION_COMMENT = 'ChecksOps staging: serve /index.html for the Procore side panel path.';
export const PRODUCTION_FUNCTION_NAME = 'checksops-production-spa-fallback';
export const MAX_FUNCTION_BYTES = 10240;

export const DEPLOYMENT_TYPE = 'cloudfront-update';
export const TARGET_ENVIRONMENT = 'staging';
export const TARGET_COMPONENT = 'staging-frontend';
export const OWNED_BEHAVIOR = `cloudfront:${DISTRIBUTION_ID}:CacheBehaviors[${PATH_PATTERN}]`;
export const OWNED_POLICY = `response-headers-policy:${POLICY_NAME}`;
export const OWNED_FUNCTION = `cloudfront-function:${FUNCTION_NAME}`;
export const OWNED_COMPONENTS = Object.freeze({
  attach: [OWNED_BEHAVIOR, OWNED_POLICY, OWNED_FUNCTION],
  update: [OWNED_BEHAVIOR, OWNED_POLICY, OWNED_FUNCTION],
  detach: [OWNED_BEHAVIOR],
});

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const hashJson = (value) => sha256(JSON.stringify(value));
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys(value[key])]));
  }
  return value;
}

export function assertStagingDistribution(id) {
  if (id !== DISTRIBUTION_ID || id === PRODUCTION_DISTRIBUTION_ID) throw new Error(`staging_only:distribution:${id}`);
}
export function assertNotProductionPolicy(id) {
  if (id === PRODUCTION_POLICY_ID) throw new Error('staging_only:production_policy');
}
export function assertPanelFunction(name) {
  if (name !== FUNCTION_NAME || name === PRODUCTION_FUNCTION_NAME) throw new Error(`staging_only:function:${name}`);
}

/** What the function must do to a URI: the panel path (with or without a slash) becomes /index.html. */
export const expectedRewrite = (uri) => (uri === PANEL_PATH || uri === `${PANEL_PATH}/` ? '/index.html' : uri);
export const SAMPLE_URIS = Object.freeze([PANEL_PATH, `${PANEL_PATH}/`, `${PANEL_PATH}x`, `${PANEL_PATH}/other`, '/index.html', '/', '/integrations/procore/callback']);

export function runFunctionSource(code, uri) {
  const context = vm.createContext({});
  vm.runInContext(String(code), context, { timeout: 1000 });
  if (typeof context.handler !== 'function') throw new Error('function_source_has_no_handler');
  const event = { version: '1.0', context: { eventType: 'viewer-request' }, viewer: { ip: '192.0.2.1' }, request: { method: 'GET', uri, querystring: { procore_company_id: { value: '7' } }, headers: { host: { value: STAGING_ALIAS } }, cookies: {} } };
  const result = context.handler(event);
  if (result?.statusCode !== undefined) throw new Error('function_source_answers_instead_of_passing_on');
  return result.uri;
}

/** The function bytes from the repository, checked against the rule for every sample URI. */
export function loadFunctionSource(root = repoRoot) {
  const code = fs.readFileSync(path.join(root, FUNCTION_SOURCE));
  if (code.length === 0 || code.length > MAX_FUNCTION_BYTES) throw new Error(`function_source_size:${code.length}`);
  if (code.includes(0x0d)) throw new Error('function_source_crlf');
  for (const uri of SAMPLE_URIS) {
    const got = runFunctionSource(code, uri);
    if (got !== expectedRewrite(uri)) throw new Error(`function_source_behavior:${uri}:${got}`);
  }
  return { code, sha256: sha256(code) };
}

/**
 * The panel's policy: the staging template's security headers without X-Frame-Options, plus the
 * enforcing CSP for the live index.html with Procore in frame-ancestors. No custom headers.
 */
export function desiredPolicyConfig(indexHtml, template = loadTemplatePolicy()) {
  const security = structuredClone(template.SecurityHeadersConfig);
  delete security.FrameOptions;
  return {
    Name: POLICY_NAME,
    Comment: POLICY_COMMENT,
    SecurityHeadersConfig: {
      ...security,
      ContentSecurityPolicy: {
        ContentSecurityPolicy: buildCsp({ environment: 'staging', indexHtml, enforce: true, frameAncestors: PROCORE_PANEL_FRAME_ANCESTORS }),
        Override: true,
      },
    },
  };
}

export const functionConfig = () => ({ Comment: FUNCTION_COMMENT, Runtime: FUNCTION_RUNTIME });

/** The panel behavior: the default behavior's settings, this path, this policy, this function, no Lambda@Edge. */
export function desiredBehavior(defaultBehavior, policyId, functionArn) {
  assertNotProductionPolicy(policyId);
  const copy = structuredClone(defaultBehavior);
  return {
    PathPattern: PATH_PATTERN,
    ...copy,
    ResponseHeadersPolicyId: policyId,
    FunctionAssociations: { Quantity: 1, Items: [{ FunctionARN: functionArn, EventType: 'viewer-request' }] },
    LambdaFunctionAssociations: { Quantity: 0 },
  };
}

/** The distribution config with CacheBehaviors set to exactly the panel behavior, or to none. */
export function desiredDistributionConfig(config, behavior) {
  const next = structuredClone(config);
  next.CacheBehaviors = behavior ? { Quantity: 1, Items: [behavior] } : { Quantity: 0 };
  return next;
}

/** The two configs agree everywhere but CacheBehaviors; CacheBehaviors is exactly what was asked. */
export function assertOnlyCacheBehaviorDelta(before, after, behavior) {
  const strip = (config) => { const c = structuredClone(config); delete c.CacheBehaviors; return sortKeys(c); };
  if (!eq(strip(before), strip(after))) throw new Error('post_write_distribution_drift');
  const items = after.CacheBehaviors?.Items || [];
  if (behavior ? !(items.length === 1 && eq(sortKeys(items[0]), sortKeys(behavior))) : items.length !== 0) throw new Error('post_write_behavior_mismatch');
}

const behaviorSummary = (behavior) => behavior ? {
  PathPattern: behavior.PathPattern,
  ResponseHeadersPolicyId: behavior.ResponseHeadersPolicyId || null,
  functions: (behavior.FunctionAssociations?.Items || []).map((row) => ({ EventType: row.EventType, FunctionARN: row.FunctionARN })),
  lambdas: behavior.LambdaFunctionAssociations?.Quantity || 0,
  sha256: hashJson(sortKeys(behavior)),
} : null;

export function normalizeSnapshot({ distribution, policies, policy, fn, indexHtml }) {
  const dist = distribution.Distribution || {};
  const config = dist.DistributionConfig || {};
  const behaviors = config.CacheBehaviors?.Items || [];
  const named = (policies.ResponseHeadersPolicyList?.Items || [])
    .map((row) => row.ResponseHeadersPolicy)
    .filter((row) => row?.ResponseHeadersPolicyConfig?.Name === POLICY_NAME);
  return {
    distribution: {
      Id: dist.Id,
      Status: dist.Status,
      ETag: distribution.ETag,
      Aliases: config.Aliases?.Items || [],
      default_behavior_sha256: hashJson(sortKeys(config.DefaultCacheBehavior || {})),
      DefaultResponseHeadersPolicyId: config.DefaultCacheBehavior?.ResponseHeadersPolicyId || null,
      CacheBehaviorCount: config.CacheBehaviors?.Quantity || 0,
      behaviors: behaviors.map(behaviorSummary),
      config_sha256: hashJson(config),
    },
    policies_named: named.map((row) => row.Id),
    policy: policy ? {
      Id: policy.ResponseHeadersPolicy?.Id,
      ETag: policy.ETag,
      config: normalizePolicyConfig(policy.ResponseHeadersPolicy?.ResponseHeadersPolicyConfig),
    } : null,
    function: fn ? {
      name: fn.described.FunctionSummary?.Name || null,
      status: fn.described.FunctionSummary?.Status || null,
      stage: fn.described.FunctionSummary?.FunctionMetadata?.Stage || null,
      arn: fn.described.FunctionSummary?.FunctionMetadata?.FunctionARN || null,
      runtime: fn.described.FunctionSummary?.FunctionConfig?.Runtime || null,
      comment: fn.described.FunctionSummary?.FunctionConfig?.Comment || '',
      etag: fn.described.ETag || null,
      live_code_sha256: fn.code ? sha256(fn.code) : null,
    } : null,
    index: { sha256: sha256(indexHtml) },
  };
}

export const snapshotFingerprint = (snapshot) => hashJson(snapshot);

/**
 * READY: no cache behavior; attach may run (the policy and function, if they exist, are ours).
 * ATTACHED_CURRENT: the one behavior is the panel's, equal to the desired copy of the default
 *   behavior, with the policy current for the live index.html and the function LIVE with our code.
 * ATTACHED_STALE: the panel behavior is in place, but the policy, the function or the copy is
 *   out of date; apply updates; rollback may run.
 * BLOCKED: anything else (another behavior, production ids, duplicate policy names, a policy with
 *   settings this tool does not own, a function with other code or runtime, a Lambda@Edge, the
 *   distribution not Deployed or not the staging host).
 */
export function classify(snapshot, desiredPolicy, source, defaultBehavior) {
  const problems = [];
  const d = snapshot.distribution;
  if (d.Id !== DISTRIBUTION_ID) problems.push('distribution_not_staging');
  if (!eq(d.Aliases, [STAGING_ALIAS])) problems.push('aliases_drift');
  if (d.Status !== 'Deployed') problems.push('distribution_not_deployed');
  if (!d.ETag) problems.push('distribution_etag_missing');
  if (d.DefaultResponseHeadersPolicyId === PRODUCTION_POLICY_ID) problems.push('production_policy_attached');
  if (snapshot.policies_named.length > 1) problems.push('duplicate_policy_name');
  if (snapshot.policies_named.includes(PRODUCTION_POLICY_ID) || snapshot.policy?.Id === PRODUCTION_POLICY_ID) problems.push('production_policy');
  const have = snapshot.policy?.config;
  if (have && (have.CorsConfig || have.RemoveHeaders || have.ServerTiming || have.CustomHeaders.length)) problems.push('policy_has_unowned_settings');
  const fn = snapshot.function;
  if (fn) {
    if (fn.runtime !== FUNCTION_RUNTIME) problems.push('function_runtime_drift');
    if (fn.live_code_sha256 && fn.live_code_sha256 !== source.sha256) problems.push('function_code_not_ours');
  }
  const behaviors = d.behaviors;
  if (behaviors.length > 1 || (behaviors.length === 1 && behaviors[0].PathPattern !== PATH_PATTERN)) problems.push('cache_behaviors_drift');
  const panel = behaviors.length === 1 && behaviors[0].PathPattern === PATH_PATTERN ? behaviors[0] : null;
  if (panel) {
    if (panel.lambdas) problems.push('panel_behavior_has_lambda');
    if (!snapshot.policy || panel.ResponseHeadersPolicyId !== snapshot.policy.Id) problems.push('panel_behavior_foreign_policy');
    if (!fn?.arn || !eq(panel.functions, [{ EventType: 'viewer-request', FunctionARN: fn.arn }])) problems.push('panel_behavior_foreign_function');
  }
  let state;
  if (problems.length) state = 'BLOCKED';
  else if (!panel) state = 'READY';
  else {
    const policyCurrent = eq(snapshot.policy.config, normalizePolicyConfig(desiredPolicy));
    const functionCurrent = fn.live_code_sha256 === source.sha256 && fn.comment === FUNCTION_COMMENT;
    const copyCurrent = panel.sha256 === hashJson(sortKeys(desiredBehavior(defaultBehavior, snapshot.policy.Id, fn.arn)));
    state = policyCurrent && functionCurrent && copyCurrent ? 'ATTACHED_CURRENT' : 'ATTACHED_STALE';
  }
  return { state, problems, fingerprint: snapshotFingerprint(snapshot) };
}

/** What a mode does in a state; null means the mode refuses. */
export function actionFor(mode, state) {
  if (mode === 'apply') return { READY: 'attach', ATTACHED_STALE: 'update' }[state] || null;
  if (mode === 'rollback') return { ATTACHED_CURRENT: 'detach', ATTACHED_STALE: 'detach' }[state] || null;
  return null;
}

function awsJson(args, env = process.env) {
  const out = execFileSync(AWS, ['--region', REGION, '--output', 'json', ...args], { encoding: 'utf8', env });
  return out.trim() ? JSON.parse(out) : {};
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'staging-procore-panel-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const notFound = (error) => /NoSuchFunctionExists|ResourceNotFound|NotFound/i.test(String(error?.stderr || error?.message || ''));

export const awsClient = {
  getDistribution: (id, env) => { assertStagingDistribution(id); return awsJson(['cloudfront', 'get-distribution', '--id', id], env); },
  listPolicies: (env) => awsJson(['cloudfront', 'list-response-headers-policies', '--type', 'custom'], env),
  getPolicy: (id, env) => { assertNotProductionPolicy(id); return awsJson(['cloudfront', 'get-response-headers-policy', '--id', id], env); },
  createPolicy: (config, env) => awsJson(['cloudfront', 'create-response-headers-policy', '--response-headers-policy-config', JSON.stringify(config)], env),
  updatePolicy: (id, etag, config, env) => {
    assertNotProductionPolicy(id);
    return awsJson(['cloudfront', 'update-response-headers-policy', '--id', id, '--if-match', etag, '--response-headers-policy-config', JSON.stringify(config)], env);
  },
  /** The function's LIVE stage and code, or null when there is no such function (or no LIVE stage). */
  getLiveFunction: (name, env) => {
    assertPanelFunction(name);
    let described;
    try { described = awsJson(['cloudfront', 'describe-function', '--name', name, '--stage', 'LIVE'], env); } catch (error) {
      if (notFound(error)) return null;
      throw error;
    }
    const code = withTempDir((dir) => {
      const file = path.join(dir, 'code.js');
      awsJson(['cloudfront', 'get-function', '--name', name, '--stage', 'LIVE', file], env);
      return fs.readFileSync(file);
    });
    return { described, code };
  },
  describeDevelopment: (name, env) => {
    assertPanelFunction(name);
    try { return awsJson(['cloudfront', 'describe-function', '--name', name, '--stage', 'DEVELOPMENT'], env); } catch (error) {
      if (notFound(error)) return null;
      throw error;
    }
  },
  createFunction: (name, config, code, env) => {
    assertPanelFunction(name);
    return withTempDir((dir) => {
      const file = path.join(dir, 'code.js');
      fs.writeFileSync(file, code);
      return awsJson(['cloudfront', 'create-function', '--name', name, '--function-config', JSON.stringify(config), '--function-code', `fileb://${file}`], env);
    });
  },
  updateFunction: (name, etag, config, code, env) => {
    assertPanelFunction(name);
    if (!etag) throw new Error('function_etag_missing');
    return withTempDir((dir) => {
      const file = path.join(dir, 'code.js');
      fs.writeFileSync(file, code);
      return awsJson(['cloudfront', 'update-function', '--name', name, '--if-match', etag, '--function-config', JSON.stringify(config), '--function-code', `fileb://${file}`], env);
    });
  },
  publishFunction: (name, etag, env) => {
    assertPanelFunction(name);
    if (!etag) throw new Error('function_etag_missing');
    return awsJson(['cloudfront', 'publish-function', '--name', name, '--if-match', etag], env);
  },
  readIndexHtml: (env) => withTempDir((dir) => {
    const file = path.join(dir, 'index.html');
    execFileSync(AWS, ['--region', REGION, 's3api', 'get-object', '--bucket', STAGING_BUCKET, '--key', 'index.html', file], { encoding: 'utf8', env });
    return fs.readFileSync(file, 'utf8');
  }),
  updateDistribution: (id, etag, config, env) => {
    assertStagingDistribution(id);
    return awsJson(['cloudfront', 'update-distribution', '--id', id, '--if-match', etag, '--distribution-config', JSON.stringify(config)], env);
  },
};

/** Reads the distribution, our policy (by name), our function's LIVE stage and the live index.html. Never writes. */
export function readState(env = process.env, client = awsClient) {
  const distribution = client.getDistribution(DISTRIBUTION_ID, env);
  const policies = client.listPolicies(env);
  const named = (policies.ResponseHeadersPolicyList?.Items || []).map((row) => row.ResponseHeadersPolicy)
    .filter((row) => row?.ResponseHeadersPolicyConfig?.Name === POLICY_NAME);
  const policy = named.length === 1 && named[0].Id !== PRODUCTION_POLICY_ID ? client.getPolicy(named[0].Id, env) : null;
  const fn = client.getLiveFunction(FUNCTION_NAME, env);
  const indexHtml = client.readIndexHtml(env);
  return {
    raw: { distributionConfig: distribution.Distribution?.DistributionConfig, indexHtml },
    snapshot: normalizeSnapshot({ distribution, policies, policy, fn, indexHtml }),
  };
}

/** Everything a run compares against, from one read: the desired policy, the function source, the default behavior. */
export function evaluate(state, { template, source }) {
  const desired = desiredPolicyConfig(state.raw.indexHtml, template);
  const defaultBehavior = state.raw.distributionConfig?.DefaultCacheBehavior || {};
  return { desired, defaultBehavior, ...classify(state.snapshot, desired, source, defaultBehavior) };
}

function readInput(env) {
  const file = env.CHECKSOPS_STAGING_PROCORE_PANEL_INPUT;
  if (!file) throw new Error('staging_procore_panel_input_missing');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** Creates or brings the function current and publishes it LIVE; returns its ARN. */
function ensureFunction(client, env, source) {
  const config = functionConfig();
  const dev = client.describeDevelopment(FUNCTION_NAME, env);
  let etag;
  if (!dev) {
    etag = client.createFunction(FUNCTION_NAME, config, source.code, env).ETag;
  } else {
    etag = client.updateFunction(FUNCTION_NAME, dev.ETag, config, source.code, env).ETag;
  }
  const published = client.publishFunction(FUNCTION_NAME, etag, env);
  const arn = published.FunctionSummary?.FunctionMetadata?.FunctionARN;
  if (!arn) throw new Error('function_publish_failed');
  return arn;
}

export function main(env = process.env, deps = {}) {
  const client = deps.client || awsClient;
  const read = () => readState(env, client);
  if (env.CHECKSOPS_STAGING_PROCORE_PANEL_EXECUTE !== '1') {
    process.stdout.write(`${JSON.stringify({ ok: false, plan_only: true, distribution_id: DISTRIBUTION_ID, path_pattern: PATH_PATTERN, policy_name: POLICY_NAME, function_name: FUNCTION_NAME, owned: OWNED_COMPONENTS })}\n`);
    return 2;
  }
  const input = readInput(env);
  if (input.policy_id || input.policy_config || input.distribution_config || input.csp || input.function_code || input.behavior) throw new Error('caller_supplied_config_forbidden');
  const mode = input.mode;
  if (!['apply', 'rollback'].includes(mode)) throw new Error('mode_invalid');
  const template = deps.template || loadTemplatePolicy(deps.templateRoot || repoRoot);
  const source = deps.source || loadFunctionSource(deps.sourceRoot || repoRoot);

  const first = read();
  const checked = evaluate(first, { template, source });
  const action = actionFor(mode, checked.state);
  if (!action) throw new Error(`state_refused:${checked.state}:${checked.problems.join(',')}`);
  if (action !== input.action) throw new Error('action_mismatch');

  const authorized = refuseUnguardedDeploy({
    target_environment: TARGET_ENVIRONMENT,
    target_component: TARGET_COMPONENT,
    deployment_type: DEPLOYMENT_TYPE,
    preflight_live_fingerprint: first.snapshot,
    workstream_id: input.workstream_id || env.CHECKSOPS_WORKSTREAM_ID,
    commit: input.commit || env.CHECKSOPS_COMMIT,
    receipt_path: input.receipt_path,
  }, { env, now: deps.now, root: deps.guardRoot });
  if (!authorized.ok) throw new Error(`guard_refused:${authorized.code || 'DEPLOYMENT_GUARD_REQUIRED'}`);
  const receipt = authorized.details.receipt;
  if (receipt.deployment_type !== DEPLOYMENT_TYPE) throw new Error('receipt_type_mismatch');
  if (receipt.target_environment !== TARGET_ENVIRONMENT) throw new Error('receipt_environment_mismatch');
  if (!eq(receipt.owned_components, OWNED_COMPONENTS[action]) || Object.hasOwn(receipt, 'owned_member_ops')) throw new Error('receipt_component_mismatch');

  // Mandatory TOCTOU read immediately before the first write.
  const second = read();
  if (snapshotFingerprint(second.snapshot) !== checked.fingerprint) throw new Error('toctou_drift');

  const consumed = consumeReceiptOnce(deps.guardRoot || resolveGuardRoot({}, env), receipt, {
    now: deps.now,
    actor: env.CHECKSOPS_OPERATOR || env.USER || null,
    script: 'staging-procore-panel-frame',
  });
  if (!consumed.ok) throw new Error(`receipt_consumption_failed:${consumed.code || 'unknown'}`);

  let behavior = null;
  let policyId = second.snapshot.policy?.Id || null;
  if (action !== 'detach') {
    const fn = second.snapshot.function;
    const functionArn = fn && fn.live_code_sha256 === source.sha256 && fn.comment === FUNCTION_COMMENT ? fn.arn : ensureFunction(client, env, source);
    if (!policyId) {
      policyId = client.createPolicy(checked.desired, env).ResponseHeadersPolicy?.Id;
      if (!policyId) throw new Error('policy_create_failed');
    } else if (!eq(second.snapshot.policy.config, normalizePolicyConfig(checked.desired))) {
      client.updatePolicy(policyId, second.snapshot.policy.ETag, checked.desired, env);
    }
    assertNotProductionPolicy(policyId);
    behavior = desiredBehavior(checked.defaultBehavior, policyId, functionArn);
  }
  const current = second.raw.distributionConfig.CacheBehaviors?.Items || [];
  const behaviorChanges = behavior ? !(current.length === 1 && eq(sortKeys(current[0]), sortKeys(behavior))) : current.length !== 0;
  if (behaviorChanges) {
    client.updateDistribution(DISTRIBUTION_ID, second.snapshot.distribution.ETag, desiredDistributionConfig(second.raw.distributionConfig, behavior), env);
  }

  const after = read();
  assertOnlyCacheBehaviorDelta(second.raw.distributionConfig, after.raw.distributionConfig, behavior);
  if (behavior) {
    if (!eq(after.snapshot.policy?.config, normalizePolicyConfig(checked.desired))) throw new Error('policy_post_verify_failed');
    if (after.snapshot.function?.live_code_sha256 !== source.sha256) throw new Error('function_post_verify_failed');
  }
  process.stdout.write(`${JSON.stringify({
    ok: true,
    action,
    distribution_id: DISTRIBUTION_ID,
    path_pattern: PATH_PATTERN,
    policy_id: policyId,
    function_arn: after.snapshot.function?.arn || null,
    function_code_sha256: after.snapshot.function?.live_code_sha256 || null,
    cache_behaviors: after.snapshot.distribution.CacheBehaviorCount,
    index_html_sha256: after.snapshot.index.sha256,
    before_fingerprint: checked.fingerprint,
    after_fingerprint: snapshotFingerprint(after.snapshot),
  })}\n`);
  return 0;
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  try { process.exitCode = main(); } catch (error) {
    process.stderr.write(`${JSON.stringify({ ok: false, message: error?.message || String(error) })}\n`);
    process.exitCode = 2;
  }
}
