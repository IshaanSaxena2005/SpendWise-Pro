/**
 * Alternative-provider fallback tests.
 *
 * geminiService previously had a single vendor: when Gemini returned 503
 * UNAVAILABLE (or timed out) the chatbot could only degrade to a canned reply,
 * no matter how healthy an alternative provider would have been. These tests
 * cover the new provider chain:
 *
 *   - the Gemini ⇄ OpenAI-compatible format conversion (tools, messages, calls)
 *   - Gemini primary, alternative provider used only after a Gemini failure
 *   - tool calling (create_expense) preserved across the fallback
 *   - bounded retries: transient errors retried, permanent ones not
 *   - the fallback circuit breaker fails fast and recovers after its cooldown
 *   - a total-provider failure degrades cleanly with no fabricated data
 *   - a fallback-driven create_expense writes EXACTLY ONE row (no double write)
 *
 * Offline: axios is stubbed and both the Gemini and fallback endpoints are
 * driven from the test. The one DB-backed test uses a throwaway user.
 *
 * Run from the Backend dir:
 *   node --test --test-concurrency=1 tests/providerFallback.test.js
 */
'use strict';

const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

// Presence-only key check; the ladder is driven by the axios stub below.
process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || 'test_key_for_fallback_only';

// ── Stub axios.post BEFORE the services capture it ───────────────────────────
const axios = require('axios');
const realPost = axios.post;

let geminiCalls = [];
let fallbackCalls = [];
let geminiHandler = null;
let fallbackHandler = null;

axios.post = async (url, body, config) => {
  if (/generativelanguage\.googleapis\.com/.test(url)) {
    const model = /\/models\/([^:]+):generateContent/.exec(url)?.[1] || 'unknown';
    geminiCalls.push({ url, body, config, model });
    return geminiHandler(model, geminiCalls.length, config, body);
  }
  if (/\/chat\/completions$/.test(url)) {
    fallbackCalls.push({ url, body, config });
    return fallbackHandler(url, body, config, fallbackCalls.length);
  }
  throw new Error(`unexpected request in fallback test: ${url}`);
};

const {
  generateContent,
  resetCircuitBreaker,
} = require('../services/geminiService');
const {
  hasFallbackProvider,
  getFallbackConfig,
  callFallbackProvider,
  resetFallbackCircuitBreaker,
  fallbackBreakerState,
  buildMessages,
  toolsToOpenAI,
  mapOpenAIResponse,
  classifyFallbackError,
} = require('../services/fallbackProvider');
const { callGeminiChatWithTools } = require('../services/aiChatService');
const { getIstDate } = require('../services/recurringExecutionService');
const pool = require('../config/db');
const { ensureCategory } = require('./helpers/ensureCategory');

const TODAY = getIstDate();
const FALLBACK_API_KEY = 'fallback_test_key_do_not_log';

// ── Response/error builders ──────────────────────────────────────────────────

const gemini503 = () => {
  const err = new Error('The model is overloaded');
  err.response = { status: 503, data: { error: { code: 503, message: 'The model is overloaded', status: 'UNAVAILABLE' } } };
  throw err;
};

const geminiOk = (text) => ({
  status: 200,
  data: { candidates: [{ content: { parts: [{ text }] } }], usageMetadata: null },
});

const fallbackText = (text) => ({
  status: 200,
  data: { choices: [{ message: { role: 'assistant', content: text } }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
});

const fallbackToolCall = (name, args) => ({
  status: 200,
  data: {
    choices: [
      { message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] } },
    ],
    usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
  },
});

const fallbackError = (status, message) => {
  const err = new Error(message);
  err.response = { status, data: { error: { message } } };
  throw err;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const TOOLS = [
  {
    functionDeclarations: [
      {
        name: 'create_expense',
        description: 'Record a transaction.',
        parameters: {
          type: 'OBJECT',
          properties: {
            amount: { type: 'NUMBER', description: 'amount' },
            description: { type: 'STRING' },
            category_name: { type: 'STRING' },
            expense_date: { type: 'STRING' },
            transaction_type: { type: 'STRING', enum: ['expense', 'income'] },
          },
          required: ['amount', 'description', 'category_name'],
        },
      },
    ],
  },
];

// ── Environment management ───────────────────────────────────────────────────
const savedEnv = {};

function setEnv(name, value) {
  if (!(name in savedEnv)) savedEnv[name] = process.env[name];
  process.env[name] = value;
}

beforeEach(() => {
  geminiCalls = [];
  fallbackCalls = [];
  geminiHandler = gemini503;
  fallbackHandler = () => fallbackText('{"answer":"fallback answer","confidence":90,"category":"general"}');

  // Enable the fallback with fast, deterministic timings.
  setEnv('AI_FALLBACK_PROVIDER', 'groq');
  setEnv('AI_FALLBACK_API_KEY', FALLBACK_API_KEY);
  setEnv('AI_FALLBACK_BASE_URL', 'https://fallback.test/openai/v1');
  setEnv('AI_FALLBACK_MODEL', 'test-fallback-model');
  setEnv('AI_FALLBACK_BACKOFF_BASE_MS', '20');
  setEnv('AI_FALLBACK_BACKOFF_CAP_MS', '20');
  setEnv('AI_FALLBACK_MAX_ATTEMPTS', '2');
  setEnv('AI_FALLBACK_BREAKER_COOLDOWN_MS', '150');
  // Keep the Gemini ladder fast: a 503 retry is clipped by the deadline and the
  // ladder short-circuits, so the fallback is reached in milliseconds.
  setEnv('GEMINI_LADDER_DEADLINE_MS', '300');
  setEnv('GEMINI_TIMEOUT_MS', '8000');

  resetCircuitBreaker();
  resetFallbackCircuitBreaker();
});

afterEach(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    delete savedEnv[name];
  }
  resetCircuitBreaker();
  resetFallbackCircuitBreaker();
});

after(() => {
  axios.post = realPost;
});

// ─────────────────────────────────────────────────────────────────────────────
// Part 1 — format conversion (pure functions)
// ─────────────────────────────────────────────────────────────────────────────

test('toolsToOpenAI lowercases Gemini schema types and keeps enums intact', () => {
  const out = toolsToOpenAI(TOOLS);
  assert.equal(out.length, 1);
  assert.equal(out[0].type, 'function');
  assert.equal(out[0].function.name, 'create_expense');
  const params = out[0].function.parameters;
  assert.equal(params.type, 'object');
  assert.equal(params.properties.amount.type, 'number');
  assert.equal(params.properties.description.type, 'string');
  assert.deepEqual(params.properties.transaction_type.enum, ['expense', 'income']);
  assert.deepEqual(params.required, ['amount', 'description', 'category_name']);
});

test('buildMessages converts Gemini contents (text, functionCall, functionResponse)', () => {
  const contents = [
    { role: 'user', parts: [{ text: 'hello' }] },
    { role: 'model', parts: [{ functionCall: { name: 'create_expense', args: { amount: 10 } } }] },
    { role: 'user', parts: [{ functionResponse: { name: 'create_expense', response: { success: true } } }] },
  ];
  const messages = buildMessages(contents, null);

  assert.equal(messages[0].role, 'user');
  assert.equal(messages[0].content, 'hello');

  assert.equal(messages[1].role, 'assistant');
  assert.equal(messages[1].tool_calls[0].function.name, 'create_expense');
  assert.equal(messages[1].tool_calls[0].function.arguments, '{"amount":10}');

  assert.equal(messages[2].role, 'tool');
  assert.equal(messages[2].content, '{"success":true}');
  // The tool result must reference the assistant's tool_call id or OpenAI rejects it.
  assert.equal(messages[2].tool_call_id, messages[1].tool_calls[0].id);
});

test('buildMessages falls back to a single user message for a text prompt', () => {
  const messages = buildMessages(null, 'just a prompt');
  assert.deepEqual(messages, [{ role: 'user', content: 'just a prompt' }]);
});

test('mapOpenAIResponse maps tool calls and text into Gemini-shaped parts', () => {
  const toolData = fallbackToolCall('create_expense', { amount: 5 }).data;
  const mapped = mapOpenAIResponse(toolData);
  assert.equal(mapped.functionCalls.length, 1);
  assert.equal(mapped.functionCalls[0].name, 'create_expense');
  assert.deepEqual(mapped.functionCalls[0].args, { amount: 5 });
  assert.equal(mapped.parts[0].functionCall.name, 'create_expense');
  assert.equal(mapped.usageMetadata.totalTokenCount, 20);

  const textMapped = mapOpenAIResponse(fallbackText('hi there').data);
  assert.equal(textMapped.text, 'hi there');
  assert.equal(textMapped.parts[0].text, 'hi there');
  assert.equal(textMapped.functionCalls.length, 0);
});

test('classifyFallbackError marks transient errors retryable and permanent ones not', () => {
  const timeout = new Error('timeout');
  timeout.code = 'ECONNABORTED';
  assert.equal(classifyFallbackError(timeout).retryable, true);
  assert.equal(classifyFallbackError(timeout).reason, 'TIMEOUT');

  const mk = (status) => {
    const e = new Error('x');
    e.response = { status, data: { error: { message: 'x' } } };
    return e;
  };
  assert.equal(classifyFallbackError(mk(503)).retryable, true);
  assert.equal(classifyFallbackError(mk(429)).retryable, true);
  assert.equal(classifyFallbackError(mk(500)).retryable, true);
  assert.equal(classifyFallbackError(mk(401)).retryable, false);
  assert.equal(classifyFallbackError(mk(403)).retryable, false);
  assert.equal(classifyFallbackError(mk(400)).retryable, false);
  assert.equal(classifyFallbackError(mk(404)).retryable, false);
});

test('hasFallbackProvider requires provider, key, base URL and model', () => {
  assert.equal(hasFallbackProvider(), true);
  setEnv('AI_FALLBACK_API_KEY', '');
  assert.equal(hasFallbackProvider(), false);
  setEnv('AI_FALLBACK_API_KEY', FALLBACK_API_KEY);
  setEnv('AI_FALLBACK_MODEL', '');
  setEnv('AI_FALLBACK_PROVIDER', '');
  assert.equal(hasFallbackProvider(), false);
  assert.equal(getFallbackConfig().enabled, false);
});

// ─────────────────────────────────────────────────────────────────────────────
// Part 2 — provider chain integration through generateContent
// ─────────────────────────────────────────────────────────────────────────────

test('Gemini 503 falls back to the alternative provider (text + JSON parsed)', async () => {
  geminiHandler = gemini503;
  fallbackHandler = () => fallbackText('{"answer":"from fallback","confidence":88,"category":"general"}');

  const res = await generateContent({ prompt: 'hi', responseMimeType: 'application/json' });

  assert.equal(res.ok, true);
  assert.equal(res.provider, 'fallback');
  assert.equal(res.model, 'test-fallback-model');
  assert.equal(res.json.answer, 'from fallback');
  // JSON mode is requested for structured callers.
  assert.deepEqual(fallbackCalls[0].body.response_format, { type: 'json_object' });
  // The Gemini failure is preserved for diagnostics.
  assert.equal(res.geminiFailure.reason, 'API_FAILURE');
  assert.equal(res.geminiFailure.httpStatus, 503);
});

test('Gemini 503 falls back and preserves create_expense tool calling', async () => {
  geminiHandler = gemini503;
  fallbackHandler = () => fallbackToolCall('create_expense', { amount: 420, description: 'petrol', category_name: 'Fuel', expense_date: TODAY });

  const res = await generateContent({
    contents: [{ role: 'user', parts: [{ text: 'I spent 420 on petrol' }] }],
    tools: TOOLS,
  });

  assert.equal(res.ok, true);
  assert.equal(res.provider, 'fallback');
  assert.equal(res.functionCalls.length, 1);
  assert.equal(res.functionCalls[0].name, 'create_expense');
  assert.equal(res.functionCalls[0].args.amount, 420);
  // Gemini-shaped parts so a Turn-2 echo stays compatible.
  assert.equal(res.parts[0].functionCall.name, 'create_expense');
  // Tools were converted to the OpenAI wire format with lowercased types.
  assert.equal(fallbackCalls[0].body.tools[0].function.parameters.type, 'object');
  assert.equal(fallbackCalls[0].body.tool_choice, 'auto');
});

test('a healthy Gemini response never consults the alternative provider', async () => {
  geminiHandler = () => geminiOk('{"answer":"gemini ok","confidence":90,"category":"general"}');

  const res = await generateContent({ prompt: 'hi' });

  assert.equal(res.ok, true);
  assert.equal(res.provider, undefined);
  assert.equal(fallbackCalls.length, 0);
});

test('fallback disabled: a Gemini failure is returned unchanged with no fallback call', async () => {
  delete process.env.AI_FALLBACK_PROVIDER;
  delete process.env.AI_FALLBACK_API_KEY;
  delete process.env.AI_FALLBACK_BASE_URL;
  geminiHandler = gemini503;

  const res = await generateContent({ prompt: 'hi' });

  assert.equal(res.ok, false);
  assert.equal(res.reason, 'API_FAILURE');
  assert.equal(res.httpStatus, 503);
  assert.equal(res.fallbackAttempted, undefined);
  assert.equal(fallbackCalls.length, 0);
});

test('when every provider fails the reply degrades cleanly with no fabricated data', async () => {
  geminiHandler = gemini503;
  fallbackHandler = () => fallbackError(503, 'provider unavailable');

  const res = await generateContent({ prompt: 'hi' });

  assert.equal(res.ok, false);
  assert.equal(res.text, null);
  assert.equal(res.json, null);
  assert.equal(res.functionCalls, null);
  assert.equal(res.fallbackAttempted, true);
  assert.equal(res.fallbackFailure.reason, 'PROVIDER_UNAVAILABLE');
  // The Gemini reason stays the primary signal.
  assert.equal(res.reason, 'API_FAILURE');
  assert.equal(res.httpStatus, 503);

  // No credential or secret ever appears in the returned object.
  const serialised = JSON.stringify(res);
  assert.ok(!serialised.includes(FALLBACK_API_KEY), 'api key must not leak');
  assert.ok(!/key=/i.test(serialised), 'no key query string may leak');
});

test('a permanent fallback auth error is not retried', async () => {
  geminiHandler = gemini503;
  fallbackHandler = () => fallbackError(401, 'invalid api key');

  const res = await generateContent({ prompt: 'hi' });

  assert.equal(res.ok, false);
  assert.equal(res.fallbackFailure.reason, 'AUTH_ERROR');
  assert.equal(fallbackCalls.length, 1, 'auth errors are permanent — exactly one attempt');
});

test('a transient fallback error is retried up to the bounded maximum', async () => {
  setEnv('AI_FALLBACK_MAX_ATTEMPTS', '2');
  geminiHandler = gemini503;
  fallbackHandler = () => fallbackError(503, 'overloaded');

  const res = await generateContent({ prompt: 'hi' });

  assert.equal(res.ok, false);
  assert.equal(res.fallbackFailure.reason, 'PROVIDER_UNAVAILABLE');
  assert.equal(fallbackCalls.length, 2, 'transient errors retry exactly once more');
});

test('the fallback circuit breaker fails fast, then recovers after its cooldown', async () => {
  setEnv('AI_FALLBACK_MAX_ATTEMPTS', '1');
  setEnv('AI_FALLBACK_BREAKER_COOLDOWN_MS', '150');
  geminiHandler = gemini503;
  fallbackHandler = () => fallbackError(503, 'overloaded');

  const first = await generateContent({ prompt: 'hi' });
  assert.equal(first.ok, false);
  assert.equal(fallbackBreakerState(), 'open');
  const callsAfterFirst = fallbackCalls.length;

  // While open the fallback is skipped entirely — no HTTP call.
  const second = await generateContent({ prompt: 'hi' });
  assert.equal(second.fallbackFailure.reason, 'FALLBACK_CIRCUIT_OPEN');
  assert.equal(fallbackCalls.length, callsAfterFirst, 'open breaker must not call the provider');

  // After the cooldown a half-open trial is allowed, and success closes it.
  await sleep(200);
  fallbackHandler = () => fallbackText('{"answer":"recovered","confidence":90,"category":"general"}');
  const third = await generateContent({ prompt: 'hi' });
  assert.equal(third.ok, true);
  assert.equal(third.provider, 'fallback');
  assert.equal(fallbackCalls.length, callsAfterFirst + 1);
  assert.equal(fallbackBreakerState(), 'closed');
});

test('callFallbackProvider reports FALLBACK_NOT_CONFIGURED without a network call when disabled', async () => {
  delete process.env.AI_FALLBACK_PROVIDER;
  delete process.env.AI_FALLBACK_API_KEY;
  delete process.env.AI_FALLBACK_BASE_URL;

  const res = await callFallbackProvider({ prompt: 'hi' });

  assert.equal(res.ok, false);
  assert.equal(res.reason, 'FALLBACK_NOT_CONFIGURED');
  assert.equal(fallbackCalls.length, 0);
});

// ─────────────────────────────────────────────────────────────────────────────
// Part 3 — end-to-end safety: a fallback-driven tool call writes exactly once
// ─────────────────────────────────────────────────────────────────────────────

const TS = Date.now();
const EMAIL_DB = `fallback_${TS}@test.com`;
let userDB = null;

before(async () => {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS expense_idempotency_keys (
      id VARCHAR(36) NOT NULL,
      user_id BIGINT UNSIGNED NOT NULL,
      expense_id BIGINT UNSIGNED NULL,
      request_hash VARCHAR(64) NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id, user_id),
      INDEX idx_idemp_user_created (user_id, created_at)
    ) ENGINE=InnoDB;
  `);
  const [u] = await pool.query(
    `INSERT INTO users (full_name, email, password_hash, is_verified, auth_provider, has_local_password)
     VALUES (?, ?, 'x', TRUE, 'email', TRUE)`,
    [EMAIL_DB, EMAIL_DB]
  );
  userDB = u.insertId;
  await ensureCategory(userDB, 'Food');
});

after(async () => {
  if (userDB) {
    await pool.query('DELETE FROM expense_idempotency_keys WHERE user_id = ?', [userDB]);
    await pool.query('DELETE FROM expenses WHERE user_id = ?', [userDB]);
    await pool.query('DELETE FROM categories WHERE user_id = ?', [userDB]);
    await pool.query('DELETE FROM users WHERE id = ?', [userDB]);
  }
  await pool.end();
});

test('a fallback-driven create_expense writes exactly one row (no double write on retry)', async () => {
  geminiHandler = gemini503;
  fallbackHandler = (url, body) => {
    const hasToolResult = Array.isArray(body.messages) && body.messages.some((m) => m.role === 'tool');
    if (hasToolResult) return fallbackText('Done! Added the expense.');
    return fallbackToolCall('create_expense', {
      amount: 777,
      description: 'petrol',
      category_name: 'Food',
      expense_date: TODAY,
      transaction_type: 'expense',
    });
  };

  const clientRequestId = crypto.randomUUID();
  const res = await callGeminiChatWithTools(
    userDB,
    'I spent 777 on petrol today',
    EMAIL_DB,
    [],
    clientRequestId
  );

  assert.ok(res, 'the tool path returned a structured result');
  assert.equal(res.actionExecuted?.type, 'expense_created');
  assert.equal(res.requiresDataRefresh, true);

  // Gemini was attempted first, then the alternative provider served both turns.
  assert.ok(geminiCalls.length >= 1, 'Gemini was the primary attempt');
  assert.equal(fallbackCalls.length, 2, 'turn 1 (tool call) + turn 2 (confirmation)');

  const [rows] = await pool.query('SELECT id FROM expenses WHERE user_id = ? AND amount = ?', [userDB, 777]);
  assert.equal(rows.length, 1, 'the retried provider must not create a second expense');
});
