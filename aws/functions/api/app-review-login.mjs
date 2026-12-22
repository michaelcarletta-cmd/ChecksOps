/**
 * App Store review sign-in: one demo account that Apple's reviewer can sign in to.
 *
 * Owner, 2026-12-22: chose option "A" for App Review: a reviewer-only demo account in a demo
 * tenant, signed in with a fixed code and without the authenticator step. Apple's reviewer cannot
 * receive the account's email codes and has no authenticator, so normal sign-in cannot work for
 * them (App Review Guideline 2.1 requires working demo credentials).
 *
 * How it works:
 * - Off unless BOTH APP_REVIEW_LOGIN_EMAIL and APP_REVIEW_LOGIN_SUB are set on the Lambda. With
 *   either unset, nothing here changes sign-in for anyone.
 * - /auth/passwordless/start for exactly that email sends no email and returns appReview: true.
 * - /auth/app-review/verify takes the "code" the reviewer types and signs in to Cognito with it
 *   as that one user's Cognito password (USER_PASSWORD_AUTH, already enabled on the app client).
 *   Cognito holds the password (the owner sets it; it is never in code, config or chat) and
 *   applies its own lockout to wrong guesses. Every other email is refused here without calling
 *   Cognito, so the EMAIL_OTP routes stay passwordless for everyone (pen test PT-47865, F-09).
 * - The tokens must belong to APP_REVIEW_LOGIN_SUB or they are discarded.
 * - Login MFA (login-mfa.mjs) is not required for a request whose token sub is
 *   APP_REVIEW_LOGIN_SUB. Money actions still need their own authenticator step-up, which this
 *   account does not have.
 *
 * The account itself must be a member of the demo tenant only (no platform role, no real
 * tenant). That is set up by the owner and checked read-only before the variables are set.
 */

export const APP_REVIEW_EMAIL_VAR = 'APP_REVIEW_LOGIN_EMAIL';
export const APP_REVIEW_SUB_VAR = 'APP_REVIEW_LOGIN_SUB';
export const APP_REVIEW_VERIFY_ROUTE = '/auth/app-review/verify';

const SUB_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** { enabled, email, sub } from the Lambda environment. Malformed values leave it off. */
export const appReviewLoginConfig = (env = process.env) => {
  const email = String(env?.[APP_REVIEW_EMAIL_VAR] || '').trim().toLowerCase();
  const sub = String(env?.[APP_REVIEW_SUB_VAR] || '').trim().toLowerCase();
  const enabled = Boolean(email.includes('@') && SUB_PATTERN.test(sub));
  return enabled ? { enabled, email, sub } : { enabled: false, email: null, sub: null };
};

export const isAppReviewEmail = (email, env = process.env) => {
  const config = appReviewLoginConfig(env);
  return config.enabled && String(email || '').trim().toLowerCase() === config.email;
};

/** True when these verified token claims are the review account's. */
export const isAppReviewIdentity = (claims, env = process.env) => {
  const config = appReviewLoginConfig(env);
  return config.enabled && String(claims?.sub || '').toLowerCase() === config.sub;
};

/** The start response for the review email: no email is sent and no Cognito call is made. */
export const appReviewStartResult = (email) => ({
  ok: true,
  statusCode: 200,
  completed: false,
  challenge: 'EMAIL_OTP',
  appReview: true,
  session: 'app-review',
  email,
  delivery: { destination: null, deliveryMedium: 'NONE' },
  passwordUsed: false,
});

const tokenSub = (idToken) => {
  try {
    const payload = String(idToken || '').split('.')[1] || '';
    return String(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))?.sub || '').toLowerCase();
  } catch {
    return '';
  }
};

const refused = (statusCode, error) => ({ ok: false, statusCode, error });

/**
 * POST /auth/app-review/verify { email, code }.
 * deps.cognitoJson(target, payload), deps.clientId, deps.env, deps.authenticationOf.
 */
export const handleAppReviewVerify = async (body, deps) => {
  const env = deps.env || process.env;
  const config = appReviewLoginConfig(env);
  const email = String(body?.email || body?.username || '').trim().toLowerCase();
  const code = String(body?.code || '');
  // Same answer whether the route is off or the email is another account's.
  if (!config.enabled || email !== config.email) return refused(404, 'not_found');
  if (!code.trim()) return refused(400, 'missing_code');
  try {
    const result = await deps.cognitoJson('InitiateAuth', {
      AuthFlow: 'USER_PASSWORD_AUTH',
      ClientId: deps.clientId,
      AuthParameters: { USERNAME: config.email, PASSWORD: code.trim() },
    });
    const authentication = deps.authenticationOf(result);
    if (!authentication) return refused(409, 'app_review_challenge_incomplete');
    if (tokenSub(authentication.idToken) !== config.sub) return refused(401, 'app_review_identity_mismatch');
    return { ok: true, statusCode: 200, completed: true, authentication, appReview: true };
  } catch {
    // Never echo Cognito's message: it would say whether the account exists or is locked.
    return { ok: false, statusCode: 401, error: 'app_review_verify_failed', message: "That code didn't work." };
  }
};
