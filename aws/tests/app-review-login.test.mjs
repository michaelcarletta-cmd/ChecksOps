import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  APP_REVIEW_EMAIL_VAR,
  APP_REVIEW_SUB_VAR,
  APP_REVIEW_VERIFY_ROUTE,
  appReviewLoginConfig,
  handleAppReviewVerify,
  isAppReviewEmail,
  isAppReviewIdentity,
} from '../functions/api/app-review-login.mjs';
import {
  AUTH_ROUTES,
  handleAuthAppReviewVerify,
  handleAuthPasswordlessStart,
} from '../functions/api/auth-cognito.mjs';
import { enforceLoginMfa, loginMfaState, resetLoginMfaCache } from '../functions/api/login-mfa.mjs';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');

const REVIEW_EMAIL = 'app-review@example.invalid';
const REVIEW_SUB = '11111111-2222-4333-8444-555555555555';
const OTHER_SUB = '99999999-2222-4333-8444-555555555555';
const ON = { [APP_REVIEW_EMAIL_VAR]: REVIEW_EMAIL, [APP_REVIEW_SUB_VAR]: REVIEW_SUB };

const jwtFor = (sub) => `h.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.s`;
const authenticationOf = (result) => (result?.AuthenticationResult?.IdToken
  ? { idToken: result.AuthenticationResult.IdToken, accessToken: 'a', refreshToken: 'r', expiresIn: 3600 }
  : null);

const withEnv = async (vars, fn) => {
  const keys = [APP_REVIEW_EMAIL_VAR, APP_REVIEW_SUB_VAR];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  Object.assign(process.env, vars);
  try { return await fn(); } finally {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k];
    }
  }
};

const withFetch = async (impl, fn) => {
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  try { return await fn(); } finally { globalThis.fetch = original; }
};

test('off unless both the email and a well-formed Cognito sub are set', () => {
  assert.equal(appReviewLoginConfig({}).enabled, false);
  assert.equal(appReviewLoginConfig({ [APP_REVIEW_EMAIL_VAR]: REVIEW_EMAIL }).enabled, false);
  assert.equal(appReviewLoginConfig({ [APP_REVIEW_SUB_VAR]: REVIEW_SUB }).enabled, false);
  assert.equal(appReviewLoginConfig({ ...ON, [APP_REVIEW_SUB_VAR]: 'not-a-sub' }).enabled, false);
  assert.equal(appReviewLoginConfig({ ...ON, [APP_REVIEW_EMAIL_VAR]: 'no-at-sign' }).enabled, false);
  assert.deepEqual(appReviewLoginConfig({ [APP_REVIEW_EMAIL_VAR]: ' App-Review@Example.invalid ', [APP_REVIEW_SUB_VAR]: REVIEW_SUB }), {
    enabled: true, email: REVIEW_EMAIL, sub: REVIEW_SUB,
  });
  assert.equal(isAppReviewEmail(REVIEW_EMAIL, {}), false);
  assert.equal(isAppReviewEmail(REVIEW_EMAIL.toUpperCase(), ON), true);
  assert.equal(isAppReviewEmail('someone@example.invalid', ON), false);
  assert.equal(isAppReviewIdentity({ sub: REVIEW_SUB }, {}), false);
  assert.equal(isAppReviewIdentity({ sub: REVIEW_SUB }, ON), true);
  assert.equal(isAppReviewIdentity({ sub: OTHER_SUB }, ON), false);
  assert.equal(isAppReviewIdentity(null, ON), false);
});

test('start: the review email gets appReview and no email or Cognito call; others go to EMAIL_OTP as before', async () => {
  await withEnv(ON, async () => {
    const calls = [];
    await withFetch(async (url, init) => {
      calls.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ ChallengeName: 'EMAIL_OTP', Session: 's1', ChallengeParameters: {} }), { status: 200 });
    }, async () => {
      const review = await handleAuthPasswordlessStart({ body: JSON.stringify({ email: REVIEW_EMAIL }) });
      assert.equal(review.ok, true);
      assert.equal(review.appReview, true);
      assert.equal(review.challenge, 'EMAIL_OTP');
      assert.equal(calls.length, 0);
      const other = await handleAuthPasswordlessStart({ body: JSON.stringify({ email: 'someone@example.invalid' }) });
      assert.equal(other.ok, true);
      assert.equal(other.appReview, undefined);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].AuthFlow, 'USER_AUTH');
      assert.equal(calls[0].AuthParameters.PREFERRED_CHALLENGE, 'EMAIL_OTP');
      assert.equal(calls[0].AuthParameters.PASSWORD, undefined);
    });
  });
  await withEnv({}, async () => {
    await withFetch(async () => new Response(JSON.stringify({ ChallengeName: 'EMAIL_OTP', Session: 's1' }), { status: 200 }), async () => {
      const off = await handleAuthPasswordlessStart({ body: JSON.stringify({ email: REVIEW_EMAIL }) });
      assert.equal(off.appReview, undefined);
    });
  });
});

test('verify route is wired and refuses every email but the configured one without calling Cognito', async () => {
  assert.equal(APP_REVIEW_VERIFY_ROUTE, '/auth/app-review/verify');
  assert.equal(AUTH_ROUTES[APP_REVIEW_VERIFY_ROUTE], handleAuthAppReviewVerify);
  let called = 0;
  const cognitoJson = async () => { called += 1; return {}; };
  for (const [env, email] of [[{}, REVIEW_EMAIL], [ON, 'someone@example.invalid'], [ON, '']]) {
    const result = await handleAppReviewVerify({ email, code: 'x' }, { env, cognitoJson, clientId: 'c', authenticationOf });
    assert.deepEqual(result, { ok: false, statusCode: 404, error: 'not_found' });
  }
  await withEnv({}, async () => {
    await withFetch(async () => { called += 1; return new Response('{}'); }, async () => {
      const off = await handleAuthAppReviewVerify({ body: JSON.stringify({ email: REVIEW_EMAIL, code: 'x' }) });
      assert.equal(off.statusCode, 404);
    });
  });
  assert.equal(called, 0);
});

test('verify signs in only that user with USER_PASSWORD_AUTH and keeps only tokens for the configured sub', async () => {
  const calls = [];
  const ok = async (target, payload) => {
    calls.push({ target, payload });
    return { AuthenticationResult: { IdToken: jwtFor(REVIEW_SUB), AccessToken: 'a' } };
  };
  const result = await handleAppReviewVerify(
    { email: REVIEW_EMAIL.toUpperCase(), code: '  Demo-Code-1!  ' },
    { env: ON, cognitoJson: ok, clientId: 'client-1', authenticationOf },
  );
  assert.equal(result.ok, true);
  assert.equal(result.appReview, true);
  assert.equal(result.authentication.idToken, jwtFor(REVIEW_SUB));
  assert.deepEqual(calls, [{
    target: 'InitiateAuth',
    payload: { AuthFlow: 'USER_PASSWORD_AUTH', ClientId: 'client-1', AuthParameters: { USERNAME: REVIEW_EMAIL, PASSWORD: 'Demo-Code-1!' } },
  }]);

  const wrongSub = await handleAppReviewVerify({ email: REVIEW_EMAIL, code: 'c' }, {
    env: ON, clientId: 'c', authenticationOf,
    cognitoJson: async () => ({ AuthenticationResult: { IdToken: jwtFor(OTHER_SUB), AccessToken: 'a' } }),
  });
  assert.deepEqual(wrongSub, { ok: false, statusCode: 401, error: 'app_review_identity_mismatch' });

  const challenged = await handleAppReviewVerify({ email: REVIEW_EMAIL, code: 'c' }, {
    env: ON, clientId: 'c', authenticationOf, cognitoJson: async () => ({ ChallengeName: 'NEW_PASSWORD_REQUIRED' }),
  });
  assert.equal(challenged.ok, false);
  assert.equal(challenged.authentication, undefined);

  const empty = await handleAppReviewVerify({ email: REVIEW_EMAIL, code: '  ' }, { env: ON, clientId: 'c', authenticationOf, cognitoJson: ok });
  assert.equal(empty.error, 'missing_code');
});

test('a wrong code returns a generic refusal that does not echo Cognito', async () => {
  const result = await handleAppReviewVerify({ email: REVIEW_EMAIL, code: 'wrong' }, {
    env: ON, clientId: 'c', authenticationOf,
    cognitoJson: async () => { const e = new Error('Password attempts exceeded'); e.name = 'NotAuthorizedException'; throw e; },
  });
  assert.equal(result.ok, false);
  assert.equal(result.statusCode, 401);
  assert.equal(result.error, 'app_review_verify_failed');
  assert.doesNotMatch(JSON.stringify(result), /attempts|exceeded|NotAuthorized|password/i);
});

test('login MFA: the review account is not asked for the authenticator code; everyone else still is', async () => {
  resetLoginMfaCache();
  const client = { query: async () => ({ rows: [] }) };
  const event = { rawPath: '/prep/data/query', requestContext: { stage: 'prep' } };
  const mapping = { application_user_id: 'abd3c2a0-6dc0-4680-92dd-a013e1141c91' };
  const deps = { required: () => true, isAppReviewIdentity: (claims) => isAppReviewIdentity(claims, ON) };
  const reviewClaims = { sub: REVIEW_SUB, origin_jti: 'j1' };
  const otherClaims = { sub: OTHER_SUB, origin_jti: 'j1' };
  assert.equal(await enforceLoginMfa({ event, client, mapping, claims: reviewClaims }, deps), null);
  const refused = await enforceLoginMfa({ event, client, mapping, claims: otherClaims }, deps);
  assert.equal(refused.error, 'login_mfa_required');
  const review = await loginMfaState({ client, mapping, claims: reviewClaims }, deps);
  assert.equal(review.required, false);
  const other = await loginMfaState({ client, mapping, claims: otherClaims }, deps);
  assert.equal(other.required, true);
  // With the variables unset (the default), the review sub is treated like anyone else.
  await withEnv({}, async () => {
    const off = await enforceLoginMfa({ event, client, mapping, claims: reviewClaims }, { required: () => true });
    assert.equal(off.error, 'login_mfa_required');
  });
});

test('the app uses the review route only for an appReview start, with a text keyboard and no password field', () => {
  const lib = read('src/lib/awsPasswordless.ts');
  assert.match(lib, /appReview: result\.appReview === true/);
  assert.match(lib, /options\.appReview\s*\? await post\("\/auth\/app-review\/verify", \{ email: normalized, code: otp \}\)\s*: await post\("\/auth\/passwordless\/verify"/);
  const ui = read('src/pages/checkops/CheckOpsLogin.tsx');
  assert.match(ui, /setAppReview\(pending\.appReview === true\)/);
  assert.match(ui, /inputMode=\{appReview \? "text" : "numeric"\}/);
  assert.match(ui, /autoComplete=\{appReview \? "off" : "one-time-code"\}/);
  assert.match(ui, /appReview,\n\s*\}\);/);
  assert.doesNotMatch(ui, /type="password"/);
});

test('overlay plan (2026-12-22, planning only): app-review-login.mjs ADD before login-mfa.mjs REPLACE, both main\'s bytes', async () => {
  const { createHash } = await import('node:crypto');
  const sha = (rel) => createHash('sha256').update(fs.readFileSync(path.join(REPO, rel))).digest('hex');
  const MANIFEST = 'aws/tests/fixtures/production-app-review-login-manifest-2026-12-22.json';
  const manifest = JSON.parse(read(MANIFEST));
  const plan = JSON.parse(read('ops/deployment-guard/production-api-overlay-plan.json'));
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-12-22\)\. Planning only/);
  assert.deepEqual(Object.keys(manifest.members).sort(), ['app-review-login.mjs', 'login-mfa.mjs']);
  const add = manifest.members['app-review-login.mjs'];
  assert.deepEqual(add, { live_sha256: null, accepted_sha256: sha('aws/functions/api/app-review-login.mjs'), operation: 'add', required_imports: [] });
  const mfa = manifest.members['login-mfa.mjs'];
  assert.equal(mfa.operation, 'replace');
  assert.equal(mfa.accepted_sha256, sha('aws/functions/api/login-mfa.mjs'));
  // Live is the bytes the login MFA overlay put live (its 2026-11-06 manifest's accepted bytes).
  assert.equal(JSON.parse(read(mfa.previous_manifest)).members['login-mfa.mjs'].accepted_sha256, mfa.live_sha256);
  for (const name of ['app-review-login.mjs', 'login-mfa.mjs']) assert.equal(plan.members[name].accepted_sha256, manifest.members[name].accepted_sha256, name);
  assert.equal(plan.members['app-review-login.mjs'].manifest, MANIFEST);
  assert.equal(plan.members['app-review-login.mjs'].expected_live_sha256, null);
  // The twenty-eighth production rebuild (run 51119110093, 2026-12-22) put both live: the login-mfa.mjs row now expects the
  // applied bytes and names the applied record, which chains back to this manifest.
  const APPLIED = 'aws/tests/fixtures/production-twenty-eighth-rebuild-applied-manifest-2026-12-22.json';
  assert.equal(plan.members['login-mfa.mjs'].manifest, APPLIED);
  assert.equal(plan.members['login-mfa.mjs'].expected_live_sha256, mfa.accepted_sha256);
  for (const name of ['app-review-login.mjs', 'login-mfa.mjs']) assert.equal(JSON.parse(read(APPLIED)).members[name].previous_manifest, MANIFEST, name);
  // The ADD comes first: login-mfa.mjs imports it.
  assert.equal(plan.order.indexOf('app-review-login.mjs') + 1, plan.order.indexOf('login-mfa.mjs'));
  assert.match(read('aws/functions/api/login-mfa.mjs'), /from '\.\/app-review-login\.mjs'/);
});
