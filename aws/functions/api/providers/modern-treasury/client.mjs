/**
 * Modern Treasury API client. Test mode only.
 *
 * Built beside Moov (owner 2026-12-22: "I do not want to replace Moov yet"). No route, job or
 * screen imports this directory, so nothing a customer does can reach it.
 *
 * Why it cannot move real money:
 * - It runs only while AWS_MODERN_TREASURY_SANDBOX_ENABLED is exactly "true" and CHECKSOPS_ENV is
 *   "staging". There is no production switch.
 * - Modern Treasury uses one host for test and live; the API key decides which. So the first write
 *   of every client reads a known test account and requires live_mode === false. A live key cannot
 *   read a test account, so a live key pasted by mistake stops here, before any POST.
 * - Every object that comes back must also say live_mode === false.
 *
 * Field names, paths and headers were checked against the official SDK, modern-treasury 4.24.0.
 */
export const MODERN_TREASURY_HOST = 'https://app.moderntreasury.com';
export const REQUEST_TIMEOUT_MS = 20_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isId = (value) => typeof value === 'string' && UUID_RE.test(value);

/**
 * `uncertain` is true when the request may have been carried out (timeout, network error, 5xx, 408,
 * 409, 429, or a reply that cannot be trusted). An uncertain payment is recorded as unknown and is
 * never sent again under a new key: the same rule as moov-send.mjs.
 */
export class ModernTreasuryError extends Error {
  constructor(message, { status = null, code = null, parameter = null, uncertain = false } = {}) {
    super(message);
    this.name = 'ModernTreasuryError';
    this.status = status;
    this.code = code;
    this.parameter = parameter;
    this.uncertain = uncertain;
  }
}

const refuse = (code, message) => { throw new ModernTreasuryError(message, { code }); };

export function modernTreasurySandboxEnabled(env = process.env) {
  return env.AWS_MODERN_TREASURY_SANDBOX_ENABLED === 'true' && env.CHECKSOPS_ENV === 'staging';
}

const uncertainStatus = (status) => status >= 500 || status === 408 || status === 409 || status === 429;

export function createModernTreasuryClient({
  organizationId, apiKey, testAccountId, env = process.env, fetchImpl = fetch, timeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  if (!modernTreasurySandboxEnabled(env)) refuse('modern_treasury_disabled', 'Modern Treasury is switched off.');
  if (!organizationId || !apiKey) refuse('modern_treasury_not_configured', 'The Modern Treasury test keys are not set.');
  if (!isId(testAccountId)) {
    refuse('modern_treasury_not_configured', 'A Modern Treasury test account id is needed to prove the keys are test keys.');
  }
  const authorization = `Basic ${Buffer.from(`${organizationId}:${apiKey}`).toString('base64')}`;
  let testKeysProven = null;

  async function call(method, path, { body, idempotencyKey } = {}) {
    const write = method !== 'GET';
    const headers = { Authorization: authorization, Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (write) headers['Idempotency-Key'] = idempotencyKey;

    let response;
    let text;
    try {
      response = await fetchImpl(`${MODERN_TREASURY_HOST}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      text = await response.text();
    } catch {
      throw new ModernTreasuryError('Modern Treasury did not answer.', { code: 'no_answer', uncertain: write });
    }
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* handled below */ }

    if (!response.ok) {
      // Only the provider's code and field name are kept: its message can repeat bank details.
      const errors = json?.errors ?? {};
      throw new ModernTreasuryError(`Modern Treasury refused the request (${response.status}).`, {
        status: response.status,
        code: typeof errors.code === 'string' ? errors.code : null,
        parameter: typeof errors.parameter === 'string' ? errors.parameter : null,
        uncertain: write && uncertainStatus(response.status),
      });
    }
    if (!json || typeof json !== 'object') {
      throw new ModernTreasuryError('Modern Treasury sent an answer that could not be read.', {
        status: response.status, code: 'unreadable_answer', uncertain: write,
      });
    }
    return json;
  }

  function requireTestMode(object, write) {
    if (object?.live_mode !== false) {
      throw new ModernTreasuryError('Modern Treasury did not confirm test mode. Stopped.', {
        code: 'not_test_mode', uncertain: write,
      });
    }
    return object;
  }

  async function get(path) {
    return requireTestMode(await call('GET', path), false);
  }

  function proveTestKeys() {
    if (!testKeysProven) {
      testKeysProven = get(`/api/internal_accounts/${testAccountId}`).catch((error) => {
        testKeysProven = null;
        throw error;
      });
    }
    return testKeysProven;
  }

  /** One attempt. The caller owns the key: the id of the row it saved before calling. */
  async function post(path, body, idempotencyKey, { returnsObject = true } = {}) {
    if (!isId(idempotencyKey)) refuse('idempotency_key_required', 'Every write needs the id of its saved row.');
    await proveTestKeys();
    const result = await call('POST', path, { body, idempotencyKey });
    return returnsObject ? requireTestMode(result, true) : result;
  }

  return Object.freeze({ get, post, proveTestKeys });
}
