/**
 * POST /functions/v1/bedrock-test   { prompt?: string }
 *
 * Platform owner only. Sends one short prompt to Amazon Ergo and to Anthropic Claude through
 * Bedrock (bedrock.mjs) and returns both replies side by side, so the owner can confirm that the
 * API role, the network path and model access work in this environment.
 *
 * The owner check is one read-only query (public.is_platform_owner()) inside withIdentity; the
 * transaction ends before Bedrock is called, so no database connection waits on a model. Nothing
 * is written and the prompt and replies are not logged.
 */
import { IS_PLATFORM_OWNER_SQL, parseBody, withIdentity } from './data.mjs';
import { bedrockConverse } from './bedrock.mjs';

export const BEDROCK_TEST_FUNCTION = 'bedrock-test';
export const BEDROCK_TEST_DEFAULT_PROMPT = 'Reply with the single word OK.';
export const BEDROCK_TEST_PROMPT_LIMIT = 500;
export const BEDROCK_TEST_MAX_TOKENS = 64;
const MODELS = Object.freeze(['ergo', 'claude']);

const fail = (statusCode, error, extra = {}) => ({ ok: false, statusCode, error, ...extra });

const promptFrom = (body) => {
  if (body?.prompt === undefined || body?.prompt === null) return { ok: true, prompt: BEDROCK_TEST_DEFAULT_PROMPT };
  if (typeof body.prompt !== 'string' || body.prompt.trim() === '') return fail(400, 'invalid_prompt');
  if (body.prompt.length > BEDROCK_TEST_PROMPT_LIMIT) {
    return fail(400, 'prompt_too_long', { limit: BEDROCK_TEST_PROMPT_LIMIT });
  }
  return { ok: true, prompt: body.prompt };
};

const askOne = async (model, prompt, converse, now) => {
  const started = now();
  let result;
  try {
    result = await converse({ model, prompt, maxTokens: BEDROCK_TEST_MAX_TOKENS });
  } catch (err) {
    // bedrockConverse throws only on configuration mistakes (for example a bad model ID override).
    result = { ok: false, model, modelId: null, text: '', error: { name: String(err?.code || err?.name || 'Error'), message: String(err?.message || err).slice(0, 240) } };
  }
  return {
    ok: result.ok === true,
    modelId: result.modelId ?? null,
    text: result.text ?? '',
    stopReason: result.stopReason ?? null,
    usage: result.usage ?? null,
    error: result.error ?? null,
    ms: Math.max(0, now() - started),
  };
};

export const handleBedrockTest = async (event, deps = {}) => {
  const body = deps.body !== undefined ? deps.body : (parseBody(event) || {});
  const input = promptFrom(body);
  if (!input.ok) return input;

  const identity = deps.withIdentity || withIdentity;
  let gate;
  try {
    gate = await identity(event, async ({ client }) => {
      const row = (await client.query(IS_PLATFORM_OWNER_SQL)).rows[0] || {};
      return { ok: true, isOwner: row.is_owner === true };
    }, deps);
  } catch (err) {
    if (err?.statusCode === 401) return fail(401, 'unauthorized');
    return fail(503, 'owner_check_failed');
  }
  if (!gate?.ok) return fail(gate?.statusCode || 401, gate?.error || 'unauthorized');
  if (!gate.isOwner) return fail(403, 'platform_owner_required');

  const converse = deps.converse || bedrockConverse;
  const now = deps.now || Date.now;
  const answers = await Promise.all(MODELS.map((model) => askOne(model, input.prompt, converse, now)));
  const results = Object.fromEntries(MODELS.map((model, i) => [model, answers[i]]));
  return {
    ok: answers.every((a) => a.ok),
    statusCode: 200,
    prompt: input.prompt,
    results,
  };
};
