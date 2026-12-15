import assert from 'node:assert/strict';
import { test } from 'node:test';

// Deterministic: the owner check and Bedrock are injected; nothing reaches a database or AWS.
import {
  BEDROCK_TEST_DEFAULT_PROMPT,
  BEDROCK_TEST_FUNCTION,
  BEDROCK_TEST_MAX_TOKENS,
  BEDROCK_TEST_PROMPT_LIMIT,
  handleBedrockTest,
} from '../functions/api/bedrock-test.mjs';
import { CLASS_A_FUNCTIONS } from '../functions/api/app-services.mjs';
import { handler } from '../functions/api/index.mjs';
import { IS_PLATFORM_OWNER_SQL } from '../functions/api/data.mjs';

const event = { rawPath: '/functions/v1/bedrock-test', requestContext: { http: { method: 'POST' } } };

// A withIdentity stand-in: runs fn with a client whose only query is the platform-owner check.
const identityAs = (isOwner, seen = []) => async (_event, fn) => fn({
  client: {
    query: async (sql) => {
      seen.push(sql);
      return { rows: [{ is_owner: isOwner }] };
    },
  },
});

const reply = (model, text) => ({
  ok: true,
  model,
  modelId: model === 'ergo' ? 'us.amazon.ergo-1.0' : 'us.anthropic.claude-sonnet-5-5',
  text,
  stopReason: 'end_turn',
  usage: { inputTokens: 5, outputTokens: 1 },
  error: null,
});

const clock = () => { let t = 1000; return () => { t += 7; return t; }; };

test('the API routes POST /functions/v1/bedrock-test to the handler, not to app-services', async () => {
  assert.equal(BEDROCK_TEST_FUNCTION, 'bedrock-test');
  assert.equal(CLASS_A_FUNCTIONS.has('bedrock-test'), false);
  // Signed out: the real handler answers from the owner check (no JWT), before any database or Bedrock call.
  const signedOut = await handler({
    rawPath: '/functions/v1/bedrock-test',
    requestContext: { stage: 'staging', http: { method: 'POST', path: '/functions/v1/bedrock-test' } },
    body: JSON.stringify({}),
  });
  assert.equal(signedOut.statusCode, 401);
  const body = JSON.parse(signedOut.body);
  assert.equal(body.ok, false);
  assert.equal(body.results, undefined);
  for (const stage of ['staging', '$default']) {
    const get = await handler({
      rawPath: stage === '$default' ? '/functions/v1/bedrock-test' : '/staging/functions/v1/bedrock-test',
      requestContext: { stage, http: { method: 'GET', path: '/functions/v1/bedrock-test' } },
    });
    assert.equal(get.statusCode, 405, stage);
    assert.equal(JSON.parse(get.body).error, 'method_not_allowed');
  }
});

test('the platform owner gets an Ergo and a Claude reply to the default prompt', async () => {
  const seen = [];
  const calls = [];
  const converse = async (request) => { calls.push(request); return reply(request.model, 'OK'); };
  const out = await handleBedrockTest(event, { body: {}, withIdentity: identityAs(true, seen), converse, now: clock() });
  assert.deepEqual(seen, [IS_PLATFORM_OWNER_SQL]);
  assert.deepEqual(calls.map((c) => c.model).sort(), ['claude', 'ergo']);
  for (const c of calls) {
    assert.equal(c.prompt, BEDROCK_TEST_DEFAULT_PROMPT);
    assert.equal(c.maxTokens, BEDROCK_TEST_MAX_TOKENS);
  }
  assert.equal(out.ok, true);
  assert.equal(out.statusCode, 200);
  assert.equal(out.prompt, BEDROCK_TEST_DEFAULT_PROMPT);
  assert.deepEqual(Object.keys(out.results), ['ergo', 'claude']);
  assert.equal(out.results.ergo.modelId, 'us.amazon.ergo-1.0');
  assert.equal(out.results.claude.modelId, 'us.anthropic.claude-sonnet-5-5');
  for (const r of Object.values(out.results)) {
    assert.equal(r.ok, true);
    assert.equal(r.text, 'OK');
    assert.equal(r.error, null);
    assert.ok(r.ms > 0);
  }
});

test('a caller prompt is passed to both models', async () => {
  const calls = [];
  const converse = async (request) => { calls.push(request); return reply(request.model, 'hi'); };
  const out = await handleBedrockTest(event, { body: { prompt: 'Say hi' }, withIdentity: identityAs(true), converse, now: clock() });
  assert.equal(out.prompt, 'Say hi');
  assert.deepEqual(calls.map((c) => c.prompt), ['Say hi', 'Say hi']);
});

test('one model failing still returns the other, with ok false overall', async () => {
  const converse = async ({ model }) => (model === 'claude'
    ? { ok: false, model, modelId: 'us.anthropic.claude-sonnet-5-5', text: '', stopReason: null, usage: null, error: { name: 'AccessDeniedException', message: 'no access' } }
    : reply(model, 'OK'));
  const out = await handleBedrockTest(event, { body: {}, withIdentity: identityAs(true), converse, now: clock() });
  assert.equal(out.statusCode, 200);
  assert.equal(out.ok, false);
  assert.equal(out.results.ergo.ok, true);
  assert.equal(out.results.claude.ok, false);
  assert.equal(out.results.claude.error.name, 'AccessDeniedException');
});

test('a configuration error from the helper is reported per model, not thrown', async () => {
  const converse = async ({ model }) => {
    if (model === 'ergo') throw Object.assign(new Error('BEDROCK_ERGO_MODEL_ID "x" is not a ergo model ID'), { code: 'bedrock_model_not_allowed' });
    return reply(model, 'OK');
  };
  const out = await handleBedrockTest(event, { body: {}, withIdentity: identityAs(true), converse, now: clock() });
  assert.equal(out.ok, false);
  assert.equal(out.results.ergo.ok, false);
  assert.equal(out.results.ergo.error.name, 'bedrock_model_not_allowed');
  assert.equal(out.results.claude.ok, true);
});

test('anyone but the platform owner is refused before Bedrock is called', async () => {
  let called = 0;
  const converse = async () => { called += 1; return reply('ergo', 'OK'); };
  const notOwner = await handleBedrockTest(event, { body: {}, withIdentity: identityAs(false), converse });
  assert.deepEqual(notOwner, { ok: false, statusCode: 403, error: 'platform_owner_required' });
  const signedOut = await handleBedrockTest(event, {
    body: {},
    withIdentity: async () => ({ ok: false, statusCode: 401, error: 'missing_jwt' }),
    converse,
  });
  assert.equal(signedOut.statusCode, 401);
  assert.equal(signedOut.error, 'missing_jwt');
  const dbDown = await handleBedrockTest(event, {
    body: {},
    withIdentity: async () => { throw new Error('connect ETIMEDOUT'); },
    converse,
  });
  assert.deepEqual(dbDown, { ok: false, statusCode: 503, error: 'owner_check_failed' });
  assert.equal(called, 0);
});

test('a bad prompt is refused before the owner check and before Bedrock', async () => {
  let identityCalls = 0;
  const withIdentity = async () => { identityCalls += 1; return { ok: true, isOwner: true }; };
  const converse = async () => { throw new Error('must not be called'); };
  for (const [prompt, error] of [
    ['', 'invalid_prompt'],
    ['   ', 'invalid_prompt'],
    [42, 'invalid_prompt'],
    ['x'.repeat(BEDROCK_TEST_PROMPT_LIMIT + 1), 'prompt_too_long'],
  ]) {
    const out = await handleBedrockTest(event, { body: { prompt }, withIdentity, converse });
    assert.equal(out.statusCode, 400, String(prompt).slice(0, 10));
    assert.equal(out.error, error);
  }
  assert.equal(identityCalls, 0);
});

test('the route is planning only: index.mjs moves from the applied rebuild bytes to main, and is never overlaid', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const crypto = await import('node:crypto');
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
  const read = (rel) => fs.readFileSync(path.join(root, rel));
  const manifest = JSON.parse(read('aws/tests/fixtures/bedrock-test-route-manifest-2026-12-14.json'));
  assert.equal(manifest.deploy_authorized, false);
  assert.deepEqual(Object.keys(manifest.members), ['index.mjs']);
  const entry = manifest.members['index.mjs'];
  assert.equal(entry.operation, 'replace');
  // index.mjs moved on with the endorsement reminders route plan (2026-12-14, planning only): main's bytes are that plan's
  // accepted bytes, and it starts from the bytes this manifest accepted.
  const reminders = JSON.parse(read('aws/tests/fixtures/endorsement-reminders-route-manifest-2026-12-14.json'));
  // And again with the auto-deposit dry run route plan (2026-12-15, planning only), newer still.
  const dryRun = JSON.parse(read('aws/tests/fixtures/auto-deposit-dry-run-route-manifest-2026-12-15.json'));
  // And again with the auto-payout dry run route plan (2026-12-15, planning only), newer still.
  const payoutDryRun = JSON.parse(read('aws/tests/fixtures/auto-payout-dry-run-route-manifest-2026-12-15.json'));
  // And again with the automatic check deposit job route plan (2026-12-15, planning only), newer still.
  const autoDeposit = JSON.parse(read('aws/tests/fixtures/auto-deposit-route-manifest-2026-12-15.json'));
  // And again with the automatic payout job route plan (2026-12-15, planning only), the newest.
  const autoPayout = JSON.parse(read('aws/tests/fixtures/auto-payout-route-manifest-2026-12-15.json'));
  assert.equal(autoPayout.members['index.mjs'].accepted_sha256, crypto.createHash('sha256').update(read('aws/functions/api/index.mjs')).digest('hex'));
  assert.equal(autoPayout.members['index.mjs'].previous_manifest, 'aws/tests/fixtures/auto-deposit-route-manifest-2026-12-15.json');
  assert.equal(autoDeposit.members['index.mjs'].accepted_sha256, autoPayout.members['index.mjs'].live_sha256);
  assert.equal(autoDeposit.members['index.mjs'].previous_manifest, 'aws/tests/fixtures/auto-payout-dry-run-route-manifest-2026-12-15.json');
  assert.equal(payoutDryRun.members['index.mjs'].accepted_sha256, autoDeposit.members['index.mjs'].live_sha256);
  assert.equal(payoutDryRun.members['index.mjs'].previous_manifest, 'aws/tests/fixtures/auto-deposit-dry-run-route-manifest-2026-12-15.json');
  assert.equal(dryRun.members['index.mjs'].accepted_sha256, payoutDryRun.members['index.mjs'].live_sha256);
  assert.equal(dryRun.members['index.mjs'].previous_manifest, 'aws/tests/fixtures/endorsement-reminders-route-manifest-2026-12-14.json');
  assert.equal(reminders.members['index.mjs'].accepted_sha256, dryRun.members['index.mjs'].live_sha256);
  assert.equal(reminders.members['index.mjs'].previous_manifest, 'aws/tests/fixtures/bedrock-test-route-manifest-2026-12-14.json');
  assert.equal(entry.accepted_sha256, reminders.members['index.mjs'].live_sha256);
  const plan = JSON.parse(read('ops/deployment-guard/lambda-rebuild-plan.json'));
  // The bytes the sixteenth staging section (apply 48383258836) and the partner webhook production section (apply
  // 48590589163) put live.
  for (const [environment, applyRun] of [['staging', '48383258836'], ['production', '48590589163']]) {
    const row = plan.environments[environment];
    const applied = [row, ...row.history].find((section) => section.applied?.run_id === applyRun);
    assert.ok(applied, `${environment} apply ${applyRun}`);
    assert.equal(applied.status, 'applied', environment);
    assert.equal(applied.members['index.mjs'].accepted_sha256, entry.live_sha256, environment);
  }
  assert.ok(JSON.parse(read('ops/deployment-guard/production-api-overlay-plan.json')).do_not_overlay.includes('index.mjs'));
  assert.equal(read('aws/functions/api/app-services.mjs').toString().includes('bedrock'), false);
});
