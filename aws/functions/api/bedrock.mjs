/**
 * Amazon Bedrock text helper: one Converse call to Amazon Ergo or Anthropic Claude.
 *
 * Not wired to any route yet. No persistence, no logging of prompts or replies.
 *
 * Model IDs are limited to the two families the API roles may invoke (IAM inline policy
 * BedrockErgoInvokeAccess: amazon.ergo-* and anthropic.claude-*, as foundation models or as
 * inference profiles). Both models are called through their inference profiles (us.*), which
 * Ergo requires. Override the defaults with BEDROCK_ERGO_MODEL_ID / BEDROCK_CLAUDE_MODEL_ID;
 * an override outside the model's own family is refused.
 */
import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';

export const BEDROCK_MODELS = Object.freeze({
  ergo: Object.freeze({
    envVar: 'BEDROCK_ERGO_MODEL_ID',
    defaultId: 'us.amazon.ergo-1.0',
    family: /^(?:[a-z]{2,6}\.)?amazon\.ergo-[A-Za-z0-9.:-]+$/,
  }),
  claude: Object.freeze({
    envVar: 'BEDROCK_CLAUDE_MODEL_ID',
    defaultId: 'us.anthropic.claude-sonnet-5-5',
    family: /^(?:[a-z]{2,6}\.)?anthropic\.claude-[A-Za-z0-9.:-]+$/,
  }),
});

export const BEDROCK_MAX_TOKENS_LIMIT = 8192;
const DEFAULT_MAX_TOKENS = 1024;
const ERROR_MESSAGE_LIMIT = 240;

const codedError = (code, message) => Object.assign(new Error(message), { code });

export const resolveBedrockModelId = (model, env = process.env) => {
  const spec = Object.prototype.hasOwnProperty.call(BEDROCK_MODELS, model) ? BEDROCK_MODELS[model] : null;
  if (!spec) throw codedError('bedrock_unknown_model', `unknown Bedrock model "${model}" (use ergo or claude)`);
  const override = typeof env?.[spec.envVar] === 'string' ? env[spec.envVar].trim() : '';
  const modelId = override || spec.defaultId;
  if (!spec.family.test(modelId)) {
    throw codedError('bedrock_model_not_allowed', `${spec.envVar} "${modelId}" is not a ${model} model ID`);
  }
  return modelId;
};

const toContent = (text, where) => {
  if (typeof text !== 'string' || text.trim() === '') {
    throw codedError('bedrock_invalid_input', `${where} must be a non-empty string`);
  }
  return [{ text }];
};

const toMessages = ({ prompt, messages }) => {
  if (prompt !== undefined && messages !== undefined) {
    throw codedError('bedrock_invalid_input', 'pass prompt or messages, not both');
  }
  if (prompt !== undefined) return [{ role: 'user', content: toContent(prompt, 'prompt') }];
  if (!Array.isArray(messages) || messages.length === 0) {
    throw codedError('bedrock_invalid_input', 'prompt or a non-empty messages array is required');
  }
  return messages.map((m, i) => {
    if (m?.role !== 'user' && m?.role !== 'assistant') {
      throw codedError('bedrock_invalid_input', `messages[${i}].role must be user or assistant`);
    }
    return { role: m.role, content: toContent(m.text, `messages[${i}].text`) };
  });
};

const toInferenceConfig = ({ maxTokens = DEFAULT_MAX_TOKENS, temperature }) => {
  if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > BEDROCK_MAX_TOKENS_LIMIT) {
    throw codedError('bedrock_invalid_input', `maxTokens must be an integer from 1 to ${BEDROCK_MAX_TOKENS_LIMIT}`);
  }
  const config = { maxTokens };
  if (temperature !== undefined) {
    if (typeof temperature !== 'number' || !(temperature >= 0 && temperature <= 1)) {
      throw codedError('bedrock_invalid_input', 'temperature must be a number from 0 to 1');
    }
    config.temperature = temperature;
  }
  return config;
};

let cachedClient = null;
const bedrockClient = () => {
  if (!cachedClient) cachedClient = new BedrockRuntimeClient({ region: process.env.AWS_REGION || 'us-east-1' });
  return cachedClient;
};

const replyText = (response) => (response?.output?.message?.content || [])
  .filter((c) => typeof c?.text === 'string')
  .map((c) => c.text)
  .join('');

/**
 * Ask Ergo or Claude one question.
 *
 * Input mistakes (unknown model, empty prompt, bad maxTokens) throw an Error with a `code`.
 * A Bedrock failure (access denied, throttling, model not enabled) does not throw: it returns
 * ok false with the error name and a shortened message.
 */
export const bedrockConverse = async (request = {}, deps = {}) => {
  const env = deps.env || process.env;
  const model = request.model;
  const modelId = resolveBedrockModelId(model, env);
  const input = {
    modelId,
    messages: toMessages(request),
    inferenceConfig: toInferenceConfig(request),
  };
  if (request.system !== undefined) input.system = toContent(request.system, 'system');

  const send = deps.bedrockSend || ((cmd) => bedrockClient().send(cmd));
  try {
    const response = await send(new ConverseCommand(input));
    return {
      ok: true,
      model,
      modelId,
      text: replyText(response),
      stopReason: response?.stopReason ?? null,
      usage: {
        inputTokens: response?.usage?.inputTokens ?? null,
        outputTokens: response?.usage?.outputTokens ?? null,
      },
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      model,
      modelId,
      text: '',
      stopReason: null,
      usage: { inputTokens: null, outputTokens: null },
      error: {
        name: String(err?.name || 'Error'),
        message: String(err?.message || err).slice(0, ERROR_MESSAGE_LIMIT),
      },
    };
  }
};
