import assert from 'node:assert/strict';
import { test } from 'node:test';

// Deterministic: every call goes through deps.bedrockSend, never to AWS.
import {
  BEDROCK_MODELS,
  BEDROCK_MAX_TOKENS_LIMIT,
  bedrockConverse,
  resolveBedrockModelId,
} from '../functions/api/bedrock.mjs';

const okReply = (text = 'hello') => ({
  output: { message: { role: 'assistant', content: [{ text }] } },
  stopReason: 'end_turn',
  usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 },
});

const recordingSend = (reply = okReply()) => {
  const calls = [];
  const send = async (cmd) => { calls.push(cmd); return reply; };
  return { calls, send };
};

test('default model IDs are the us inference profiles for Ergo and Claude', () => {
  assert.equal(resolveBedrockModelId('ergo', {}), 'us.amazon.ergo-1.0');
  assert.equal(resolveBedrockModelId('claude', {}), 'us.anthropic.claude-sonnet-5-5');
  assert.deepEqual(Object.keys(BEDROCK_MODELS).sort(), ['claude', 'ergo']);
});

test('an override inside the model family is used', () => {
  assert.equal(
    resolveBedrockModelId('claude', { BEDROCK_CLAUDE_MODEL_ID: ' us.anthropic.claude-haiku-5-5 ' }),
    'us.anthropic.claude-haiku-5-5',
  );
  assert.equal(
    resolveBedrockModelId('ergo', { BEDROCK_ERGO_MODEL_ID: 'global.amazon.ergo-1.0' }),
    'global.amazon.ergo-1.0',
  );
  assert.equal(resolveBedrockModelId('ergo', { BEDROCK_ERGO_MODEL_ID: '' }), 'us.amazon.ergo-1.0');
});

test('an override outside the model family is refused', () => {
  for (const [model, env] of [
    ['claude', { BEDROCK_CLAUDE_MODEL_ID: 'us.amazon.ergo-1.0' }],
    ['ergo', { BEDROCK_ERGO_MODEL_ID: 'us.anthropic.claude-sonnet-5-5' }],
    ['ergo', { BEDROCK_ERGO_MODEL_ID: 'meta.llama-4' }],
    ['claude', { BEDROCK_CLAUDE_MODEL_ID: 'arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-x' }],
  ]) {
    assert.throws(() => resolveBedrockModelId(model, env), (e) => e.code === 'bedrock_model_not_allowed');
  }
});

test('an unknown model name is refused', () => {
  for (const model of ['gpt', '', undefined, 'toString', '__proto__']) {
    assert.throws(() => resolveBedrockModelId(model, {}), (e) => e.code === 'bedrock_unknown_model');
  }
});

test('Ergo: a prompt becomes one Converse call to the Ergo profile', async () => {
  const { calls, send } = recordingSend(okReply('ergo says hi'));
  const out = await bedrockConverse({ model: 'ergo', prompt: 'Say hi' }, { bedrockSend: send, env: {} });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].constructor.name, 'ConverseCommand');
  assert.deepEqual(calls[0].input, {
    modelId: 'us.amazon.ergo-1.0',
    messages: [{ role: 'user', content: [{ text: 'Say hi' }] }],
    inferenceConfig: { maxTokens: 1024 },
  });
  assert.deepEqual(out, {
    ok: true,
    model: 'ergo',
    modelId: 'us.amazon.ergo-1.0',
    text: 'ergo says hi',
    stopReason: 'end_turn',
    usage: { inputTokens: 12, outputTokens: 3 },
    error: null,
  });
});

test('Claude: system, messages, maxTokens and temperature are passed through', async () => {
  const { calls, send } = recordingSend();
  const out = await bedrockConverse({
    model: 'claude',
    system: 'Be brief.',
    messages: [
      { role: 'user', text: 'Hi' },
      { role: 'assistant', text: 'Hello.' },
      { role: 'user', text: 'Summarize this check.' },
    ],
    maxTokens: 300,
    temperature: 0.2,
  }, { bedrockSend: send, env: {} });
  assert.deepEqual(calls[0].input, {
    modelId: 'us.anthropic.claude-sonnet-5-5',
    system: [{ text: 'Be brief.' }],
    messages: [
      { role: 'user', content: [{ text: 'Hi' }] },
      { role: 'assistant', content: [{ text: 'Hello.' }] },
      { role: 'user', content: [{ text: 'Summarize this check.' }] },
    ],
    inferenceConfig: { maxTokens: 300, temperature: 0.2 },
  });
  assert.equal(out.ok, true);
  assert.equal(out.model, 'claude');
});

test('reply text joins the text blocks and skips the others', async () => {
  const { send } = recordingSend({
    output: { message: { content: [{ reasoningContent: {} }, { text: 'a' }, { text: 'b' }] } },
  });
  const out = await bedrockConverse({ model: 'claude', prompt: 'x' }, { bedrockSend: send, env: {} });
  assert.equal(out.text, 'ab');
  assert.equal(out.stopReason, null);
  assert.deepEqual(out.usage, { inputTokens: null, outputTokens: null });
});

test('a Bedrock failure returns ok false with a shortened message, no throw', async () => {
  const send = async () => {
    const e = new Error(`User is not authorized to perform bedrock:InvokeModel ${'x'.repeat(500)}`);
    e.name = 'AccessDeniedException';
    throw e;
  };
  const out = await bedrockConverse({ model: 'claude', prompt: 'x' }, { bedrockSend: send, env: {} });
  assert.equal(out.ok, false);
  assert.equal(out.text, '');
  assert.equal(out.modelId, 'us.anthropic.claude-sonnet-5-5');
  assert.equal(out.error.name, 'AccessDeniedException');
  assert.equal(out.error.message.length, 240);
});

test('input mistakes throw before anything is sent', async () => {
  const { calls, send } = recordingSend();
  const deps = { bedrockSend: send, env: {} };
  const bad = [
    { model: 'ergo' },
    { model: 'ergo', prompt: '   ' },
    { model: 'ergo', prompt: 'x', messages: [{ role: 'user', text: 'y' }] },
    { model: 'ergo', messages: [] },
    { model: 'ergo', messages: [{ role: 'system', text: 'y' }] },
    { model: 'ergo', messages: [{ role: 'user', text: '' }] },
    { model: 'ergo', prompt: 'x', maxTokens: 0 },
    { model: 'ergo', prompt: 'x', maxTokens: BEDROCK_MAX_TOKENS_LIMIT + 1 },
    { model: 'ergo', prompt: 'x', maxTokens: 1.5 },
    { model: 'ergo', prompt: 'x', temperature: 1.1 },
    { model: 'ergo', prompt: 'x', temperature: Number.NaN },
    { model: 'ergo', prompt: 'x', system: '' },
  ];
  for (const request of bad) {
    await assert.rejects(bedrockConverse(request, deps), (e) => e.code === 'bedrock_invalid_input', JSON.stringify(request));
  }
  await assert.rejects(bedrockConverse({ model: 'nova', prompt: 'x' }, deps), (e) => e.code === 'bedrock_unknown_model');
  assert.equal(calls.length, 0);
});
