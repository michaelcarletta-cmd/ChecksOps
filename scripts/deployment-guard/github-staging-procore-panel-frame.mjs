#!/usr/bin/env node
/**
 * GitHub-hosted guarded preflight for the Procore side panel framing on staging
 * (ops/deployment-guard/STAGING_PROCORE_PANEL_FRAME.md). Staging distribution E1CG52WRQZI7X1 only.
 *
 * inspect:  read the distribution, the policy checksops-staging-procore-panel-headers, the function
 *           checksops-staging-procore-panel-rewrite (LIVE) and the live staging index.html; report
 *           READY, ATTACHED_CURRENT, ATTACHED_STALE or BLOCKED and the exact CSP the panel would get.
 *           Never writes AWS.
 * apply:    same read, then requires the snapshot SHA-256 from a prior inspect and the exact phrase
 *           ALLOW PROCORE TO FRAME THE PANEL ON STAGING, takes the staging-frontend lease and issues a
 *           KMS-signed receipt whose preflight fingerprint is the whole snapshot, for
 *           staging-procore-panel-frame.mjs, the only writer.
 * rollback: as apply with REMOVE PROCORE PANEL FRAMING FROM STAGING; the writer removes the panel's
 *           cache behavior (the policy and the function stay, unattached).
 * verify:   after apply the panel behavior is in place and current; after rollback there is none.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CODES, GuardError } from './lib/errors.mjs';
import { acquireLease } from './lib/lease.mjs';
import { issueReceiptWithSigner } from './lib/receipt.mjs';
import { signReceiptWithKms } from './lib/kms-issuer.mjs';
import { LOCAL_STATE_DIR } from './lib/paths.mjs';
import { DISTRIBUTION_ID, loadTemplatePolicy } from './staging-csp-headers.mjs';
import {
  DEPLOYMENT_TYPE,
  FUNCTION_NAME,
  OWNED_COMPONENTS,
  PATH_PATTERN,
  POLICY_NAME,
  TARGET_COMPONENT,
  TARGET_ENVIRONMENT,
  actionFor,
  evaluate,
  loadFunctionSource,
  readState,
} from './staging-procore-panel-frame.mjs';

export const APPROVAL_PHRASES = Object.freeze({
  apply: 'ALLOW PROCORE TO FRAME THE PANEL ON STAGING',
  rollback: 'REMOVE PROCORE PANEL FRAMING FROM STAGING',
});
const VERIFY_STATES = Object.freeze({ attached: 'ATTACHED_CURRENT', detached: 'READY' });
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function workflowIdentity(env = process.env) {
  const commit = String(env.GITHUB_SHA || '').trim();
  const branch = String(env.GITHUB_REF_NAME || '').trim();
  const actor = String(env.GITHUB_ACTOR || '').trim();
  const runId = String(env.GITHUB_RUN_ID || '').trim();
  if (!/^[0-9a-f]{40}$/.test(commit) || !branch || !actor || !runId) {
    throw new GuardError(CODES.ANONYMOUS_DEPLOYMENT, 'GitHub workflow identity is incomplete');
  }
  if (branch !== 'main') throw new GuardError(CODES.UNRELATED_MUTATION, 'guarded staging Procore panel framing may only run from main', { branch });
  return { commit, branch, operator: actor, workstreamId: `github-staging-procore-panel-${runId}` };
}

export function validateChangeInputs({ mode, approval, expectedFingerprint, liveFingerprint }) {
  if (!Object.hasOwn(APPROVAL_PHRASES, mode) || approval !== APPROVAL_PHRASES[mode]) {
    throw new GuardError(CODES.INVALID_MANIFEST, `staging Procore panel ${mode} requires the exact approval phrase`, { expected: APPROVAL_PHRASES[mode] });
  }
  const expected = String(expectedFingerprint || '').trim();
  if (!/^[0-9a-f]{64}$/.test(expected)) throw new GuardError(CODES.INVALID_MANIFEST, `staging Procore panel ${mode} requires expected_snapshot_sha256 from a prior inspect run`);
  if (expected !== liveFingerprint) {
    throw new GuardError(CODES.DEPLOYMENT_COLLISION, 'live staging distribution, policy, function or index.html changed since the inspect run', { expected_snapshot_sha256: expected, actual_snapshot_sha256: liveFingerprint });
  }
}

function appendGithubOutput(values, env = process.env) {
  const file = env.GITHUB_OUTPUT;
  if (!file) return;
  fs.appendFileSync(file, `${Object.entries(values).map(([key, value]) => `${key}=${String(value).replace(/[\r\n]+/g, ' ')}`).join('\n')}\n`);
}

function writeState(root, name, data) {
  const dir = path.join(root, LOCAL_STATE_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, data);
  return file;
}

export async function run(env = process.env, deps = {}) {
  const root = deps.root || repoRoot;
  const mode = String(env.CHECKSOPS_STAGING_PROCORE_PANEL_MODE || 'inspect').trim();
  if (!['inspect', 'apply', 'rollback', 'verify'].includes(mode)) throw new GuardError(CODES.INVALID_MANIFEST, 'mode must be inspect, apply, rollback or verify');
  const identity = workflowIdentity(env);
  const template = deps.template || loadTemplatePolicy(root);
  const source = deps.source || loadFunctionSource(root);
  const live = (deps.readState || readState)(env);
  const { desired, state, problems, fingerprint } = evaluate(live, { template, source });
  const { snapshot } = live;
  const summary = {
    distribution_id: DISTRIBUTION_ID,
    path_pattern: PATH_PATTERN,
    snapshot_sha256: fingerprint,
    distribution_etag: snapshot.distribution.ETag || '',
    cache_behaviors: snapshot.distribution.behaviors.map((b) => b.PathPattern).join(',') || 'none',
    policy_id: snapshot.policy?.Id || 'none',
    function_arn: snapshot.function?.arn || 'none',
    function_live_code_sha256: snapshot.function?.live_code_sha256 || 'none',
    function_source_sha256: source.sha256,
    index_html_sha256: snapshot.index.sha256,
    panel_csp: desired.SecurityHeadersConfig.ContentSecurityPolicy.ContentSecurityPolicy,
  };

  if (mode === 'verify') {
    const expect = String(env.CHECKSOPS_STAGING_PROCORE_PANEL_VERIFY_EXPECT || '').trim();
    if (!Object.hasOwn(VERIFY_STATES, expect) || state !== VERIFY_STATES[expect]) throw new GuardError(CODES.DEPLOYMENT_COLLISION, 'post-change staging state is not the expected one', { expect, state, problems });
    appendGithubOutput({ ...summary, state: 'VERIFIED' }, env);
    return { ok: true, mode, identity, ...summary, state: 'VERIFIED', mutation: false };
  }

  appendGithubOutput({ ...summary, state, problem_count: problems.length, problems: problems.join(',') }, env);
  if (mode === 'inspect') return { ok: true, mode, identity, ...summary, state, problems, mutation: false };

  const action = actionFor(mode, state);
  if (!action) throw new GuardError(state === 'BLOCKED' ? CODES.DEPLOYMENT_COLLISION : CODES.UNRELATED_MUTATION, `staging Procore panel ${mode} refused in state ${state}`, { state, problems });
  validateChangeInputs({ mode, approval: env.CHECKSOPS_STAGING_PROCORE_PANEL_APPROVAL, expectedFingerprint: env.CHECKSOPS_EXPECTED_SNAPSHOT_SHA256, liveFingerprint: fingerprint });
  const approval = { approved: true, workstream_id: identity.workstreamId, phrase: APPROVAL_PHRASES[mode], approver: identity.operator };

  const lease = (deps.acquireLease || acquireLease)(root, {
    workstream_id: identity.workstreamId,
    component: TARGET_COMPONENT,
    environment: TARGET_ENVIRONMENT,
    commit: identity.commit,
    operator: identity.operator,
  });
  if (!lease.ok) throw new GuardError(lease.code, lease.message, lease.details || {});

  const issued = (deps.issueReceipt || issueReceiptWithSigner)(root, {
    workstream_id: identity.workstreamId,
    branch: identity.branch,
    commit: identity.commit,
    operator: identity.operator,
    target_environment: TARGET_ENVIRONMENT,
    target_component: TARGET_COMPONENT,
    deployment_type: DEPLOYMENT_TYPE,
    owned_components: [...OWNED_COMPONENTS[action]],
    preflight_live_fingerprint: snapshot,
    approval,
    lease: lease.details.lease,
  }, deps.signer || ((unsigned) => signReceiptWithKms(unsigned, { env })));
  if (!issued.ok) throw new GuardError(issued.code, issued.message, issued.details || {});

  const inputPath = writeState(root, 'github-staging-procore-panel-input.json', JSON.stringify({
    mode,
    action,
    workstream_id: identity.workstreamId,
    commit: identity.commit,
    operator: identity.operator,
    receipt_path: issued.details.file,
    snapshot_sha256: fingerprint,
    policy_name: POLICY_NAME,
    function_name: FUNCTION_NAME,
    approval,
  }, null, 2));
  appendGithubOutput({ panel_input: inputPath, receipt_path: issued.details.file, workstream_id: identity.workstreamId, action }, env);
  return { ok: true, mode, identity, ...summary, state, action, mutation: false, authorization: { lease: lease.details.lease, receiptFile: issued.details.file, panelInput: inputPath } };
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  run().then((result) => process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)).catch((error) => {
    process.stderr.write(`${JSON.stringify({ ok: false, code: error?.code || CODES.DEPLOYMENT_COLLISION, message: error?.message || String(error), details: error?.details || {} }, null, 2)}\n`);
    process.exitCode = 2;
  });
}
