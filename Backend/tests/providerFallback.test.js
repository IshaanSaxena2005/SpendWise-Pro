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
const { callGeminiChatWithTools, handleAIChat, isTransactionMutationIntent } = require('../services/aiChatService');
const { AI_TOOLS, executeCreateExpense } = require('../services/aiAgentService');
const { undoLastAction } = require('../services/aiActionHistoryService');
const { executeEditTransaction } = require('../services/transactionEditService');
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

// ─────────────────────────────────────────────────────────────────────────────
// Part 4 — Groq tool schema fidelity, failure propagation, duplicate safety
// ─────────────────────────────────────────────────────────────────────────────

test('the real AI_TOOLS convert to complete OpenAI schemas and are sent on the request', async () => {
  const out = toolsToOpenAI(AI_TOOLS);
  const byName = new Map(out.map((t) => [t.function.name, t.function]));

  // Every declared tool survives the conversion (create/search/edit/delete/recurring).
  assert.deepEqual(
    [...byName.keys()].sort(),
    ['create_expense', 'delete_transaction', 'edit_transaction', 'manage_recurring_transactions', 'search_transactions']
  );

  const create = byName.get('create_expense');
  assert.equal(create.parameters.type, 'object');
  assert.deepEqual(create.parameters.required, ['amount', 'description', 'category_name']);
  assert.equal(create.parameters.properties.amount.type, 'number');
  assert.equal(create.parameters.properties.description.type, 'string');
  assert.ok(create.parameters.properties.amount.description.length > 0, 'property descriptions preserved');
  assert.deepEqual(create.parameters.properties.transaction_type.enum, ['expense', 'income']);
  assert.ok(create.description.length > 0, 'tool description preserved');

  // No uppercase JSON-Schema type may survive anywhere (Groq rejects it).
  assert.ok(
    !/"(OBJECT|STRING|NUMBER|INTEGER|BOOLEAN|ARRAY)"/.test(JSON.stringify(out)),
    'all schema types are lowercased for the OpenAI-compatible wire format'
  );

  // The tools are actually attached to the outgoing request, with tool_choice.
  await callFallbackProvider({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }], tools: AI_TOOLS });
  assert.equal(fallbackCalls[0].body.tools.length, 5, 'all five tools are sent');
  assert.equal(fallbackCalls[0].body.tool_choice, 'auto');
});

test('mapOpenAIResponse tolerates malformed tool-call arguments', () => {
  const data = {
    choices: [
      {
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'create_expense', arguments: '{not valid json' } }],
        },
      },
    ],
  };

  const mapped = mapOpenAIResponse(data);
  assert.equal(mapped.functionCalls.length, 1);
  // Unparseable arguments degrade to an empty object instead of throwing, so
  // downstream validation turns it into a clarification, never a bad write.
  assert.deepEqual(mapped.functionCalls[0].args, {});
});

test('a database failure is reported as the generic message and rolled back', async () => {
  // Reproduces the production symptom: the idempotency claim is the first write,
  // so a missing table (ER_NO_SUCH_TABLE) aborts the whole create_expense with
  // the exact user-facing text the report quoted.
  const origGetConnection = pool.getConnection;
  const origQuery = pool.query;
  const connLog = { commit: 0, rollback: 0, release: 0 };

  pool.query = async (sql) => {
    if (/FROM categories WHERE user_id/.test(sql)) return [[{ id: 1, name: 'Food' }]];
    return [[]];
  };
  pool.getConnection = async () => ({
    beginTransaction: async () => {},
    commit: async () => { connLog.commit++; },
    rollback: async () => { connLog.rollback++; },
    release: () => { connLog.release++; },
    query: async (sql) => {
      if (sql.includes('INSERT INTO expense_idempotency_keys')) {
        const err = new Error("Table 'smart_financial_intelligence.expense_idempotency_keys' doesn't exist");
        err.code = 'ER_NO_SUCH_TABLE';
        throw err;
      }
      return [{}];
    },
  });

  try {
    const res = await executeCreateExpense(1, 'user@test.com', {
      amount: 100,
      description: 'Zinger',
      category_name: 'Food',
      expense_date: TODAY,
      transaction_type: 'expense',
      idempotency_key: crypto.randomUUID(),
    });

    assert.equal(res.success, false);
    assert.equal(res.message, 'Failed to record expense. Transaction failed.');
    assert.equal(res.requiresClarification, false);
    assert.equal(connLog.rollback, 1, 'the failed transaction is rolled back');
    assert.equal(connLog.commit, 0, 'nothing is committed on failure');
    assert.equal(connLog.release, 1, 'the connection is always returned to the pool');
  } finally {
    pool.getConnection = origGetConnection;
    pool.query = origQuery;
  }
});

test('repeated create_expense tool calls in one provider response write a single expense', async () => {
  geminiHandler = gemini503;
  const amount = 321;
  fallbackHandler = (url, body) => {
    const hasToolResult = Array.isArray(body.messages) && body.messages.some((m) => m.role === 'tool');
    if (hasToolResult) return fallbackText('Done! Added the expense.');
    // A model that emits the same tool call twice in one turn.
    const single = fallbackToolCall('create_expense', {
      amount,
      description: 'Zinger',
      category_name: 'Food',
      expense_date: TODAY,
      transaction_type: 'expense',
    });
    single.data.choices[0].message.tool_calls.push({ ...single.data.choices[0].message.tool_calls[0] });
    return single;
  };

  const res = await callGeminiChatWithTools(userDB, 'add zinger for 321', EMAIL_DB, [], crypto.randomUUID());

  assert.equal(res.actionExecuted?.type, 'expense_created');
  const [rows] = await pool.query('SELECT id FROM expenses WHERE user_id = ? AND amount = ?', [userDB, amount]);
  assert.equal(rows.length, 1, 'duplicate tool calls in one response execute once');
});

test('re-sending the same client request id does not create a duplicate expense', async () => {
  geminiHandler = gemini503;
  fallbackHandler = (url, body) => {
    const hasToolResult = Array.isArray(body.messages) && body.messages.some((m) => m.role === 'tool');
    if (hasToolResult) return fallbackText('Done! Added the expense.');
    return fallbackToolCall('create_expense', {
      amount: 654,
      description: 'Zinger',
      category_name: 'Food',
      expense_date: TODAY,
      transaction_type: 'expense',
    });
  };

  const clientRequestId = crypto.randomUUID();
  const first = await callGeminiChatWithTools(userDB, 'add zinger for 654', EMAIL_DB, [], clientRequestId);
  const second = await callGeminiChatWithTools(userDB, 'add zinger for 654', EMAIL_DB, [], clientRequestId);

  assert.equal(first.actionExecuted?.type, 'expense_created');
  assert.equal(second.actionExecuted, null, 'the retry is a duplicate, not a new write');

  const [rows] = await pool.query('SELECT id FROM expenses WHERE user_id = ? AND amount = ?', [userDB, 654]);
  assert.equal(rows.length, 1, 'the same client request id can only create one expense');
});

test('a fallback-driven search_transactions call reaches the dispatcher and is packaged', async () => {
  // TASK 4: every tool the model can call must route through the SAME
  // provider-agnostic dispatcher. create_expense is the only tool with a DB
  // write, so a read-only search proves the Groq tool call reaches dispatch
  // rather than being special-cased.
  geminiHandler = gemini503;
  fallbackHandler = (url, body) => {
    const hasToolResult = Array.isArray(body.messages) && body.messages.some((m) => m.role === 'tool');
    if (hasToolResult) return fallbackText('Here are your transactions.');
    return fallbackToolCall('search_transactions', { search_query: 'anything' });
  };

  const res = await callGeminiChatWithTools(userDB, 'show my food expenses', EMAIL_DB, [], crypto.randomUUID());

  assert.equal(res.actionExecuted?.type, 'transaction_search', 'the search tool result is packaged for the frontend');
  assert.equal(fallbackCalls.length, 2, 'turn 1 (tool call) + turn 2 (summary)');
  // The tool result was echoed back to the model on the second turn.
  const turn2 = fallbackCalls[1].body.messages;
  assert.ok(turn2.some((m) => m.role === 'tool'), 'the tool result is sent back for the follow-up turn');
});

// ─────────────────────────────────────────────────────────────────────────────
// Part 5 — edit/delete response truthfulness (production false-success bugs)
//
// Production showed the chatbot claiming "updated" / "removed" while the row was
// unchanged. Root cause: the edit/delete packaging reused the model's Turn-2
// prose, which narrates success even when the tool failed or only PREPARED a
// deletion. The reply must come from the tool result alone.
// ─────────────────────────────────────────────────────────────────────────────

const insertFoodExpense = async (amount, note, date = TODAY) => {
  const [ins] = await pool.query(
    `INSERT INTO expenses (user_id, category_id, amount, expense_date, note, is_recurring, recurring_transaction_id, transaction_type)
     VALUES (?, (SELECT id FROM categories WHERE user_id = ? AND name = 'Food' LIMIT 1), ?, ?, ?, false, NULL, 'expense')`,
    [userDB, userDB, amount, date, note]
  );
  return ins.insertId;
};

test('a Groq edit tool call updates the row and reports the real new value', async () => {
  geminiHandler = gemini503;
  // Freshly inserted → same date, max id → this is the "last" transaction.
  const targetId = await insertFoodExpense(111, 'EditTarget');

  fallbackHandler = (url, body) => {
    const hasToolResult = Array.isArray(body.messages) && body.messages.some((m) => m.role === 'tool');
    if (hasToolResult) return fallbackText('Your last transaction has been updated.');
    return fallbackToolCall('edit_transaction', { relative_descriptor: 'last', new_amount: 222 });
  };

  const res = await callGeminiChatWithTools(userDB, 'update my last transaction to 222', EMAIL_DB, [], crypto.randomUUID());

  assert.equal(res.actionExecuted?.type, 'transaction_updated');
  assert.equal(res.actionExecuted.data.transaction.id, targetId, 'the LAST transaction is the one updated');
  assert.equal(res.actionExecuted.data.transaction.amount, 222);
  assert.equal(res.requiresDataRefresh, true);

  const [rows] = await pool.query('SELECT amount FROM expenses WHERE id = ? AND user_id = ?', [targetId, userDB]);
  assert.equal(Number(rows[0].amount), 222, 'the database actually reflects the update');
});

test('a failed Groq edit is reported as a failure, not the model success prose', async () => {
  geminiHandler = gemini503;
  fallbackHandler = (url, body) => {
    const hasToolResult = Array.isArray(body.messages) && body.messages.some((m) => m.role === 'tool');
    if (hasToolResult) return fallbackText('Your transaction has been updated successfully!');
    return fallbackToolCall('edit_transaction', { transaction_id: 987654321, new_amount: 5 });
  };

  const res = await callGeminiChatWithTools(userDB, 'update transaction 987654321 to 5', EMAIL_DB, [], crypto.randomUUID());

  assert.equal(res.actionExecuted, null, 'a failed edit reports no action');
  assert.ok(!/updated successfully/i.test(res.response), 'the model prose must not be echoed on failure');
  assert.equal(res.requiresDataRefresh, false);
});

test('a Groq edit identifies its target by description and updates only that row', async () => {
  geminiHandler = gemini503;
  const note = 'EditByDescTarget';
  const targetId = await insertFoodExpense(500, note);
  const otherId = await insertFoodExpense(500, 'EditByDescBystander');

  fallbackHandler = (url, body) => {
    const hasToolResult = Array.isArray(body.messages) && body.messages.some((m) => m.role === 'tool');
    if (hasToolResult) return fallbackText('Done, updated it.');
    return fallbackToolCall('edit_transaction', { search_description: note, new_amount: 333, new_category_name: 'Food' });
  };

  const res = await callGeminiChatWithTools(userDB, `change my ${note} expense to 333`, EMAIL_DB, [], crypto.randomUUID());

  assert.equal(res.actionExecuted?.type, 'transaction_updated');
  assert.equal(res.actionExecuted.data.transaction.id, targetId, 'the described row is the one edited');
  assert.equal(res.actionExecuted.data.transaction.amount, 333);
  assert.equal(res.requiresDataRefresh, true);

  const [hit] = await pool.query('SELECT amount FROM expenses WHERE id = ? AND user_id = ?', [targetId, userDB]);
  assert.equal(Number(hit[0].amount), 333, 'the described row is updated in the database');
  const [untouched] = await pool.query('SELECT amount FROM expenses WHERE id = ? AND user_id = ?', [otherId, userDB]);
  assert.equal(Number(untouched[0].amount), 500, 'an unrelated row is never modified');
});

test("editing another user's transaction is refused and never updates the row", async () => {
  const note = 'CrossUserEditTarget';
  const targetId = await insertFoodExpense(100, note);

  // Same transaction id, but authenticated as a DIFFERENT user.
  const res = await executeEditTransaction(userDB + 999999, 'intruder@test.com', { transaction_id: targetId, new_amount: 99999 });

  assert.equal(res.success, false, 'a foreign transaction must not be editable');
  assert.equal(res.status, 'not_found');
  assert.ok(!/updated/i.test(res.message), 'no success wording on a refused edit');

  const [row] = await pool.query('SELECT amount FROM expenses WHERE id = ? AND user_id = ?', [targetId, userDB]);
  assert.equal(Number(row[0].amount), 100, "the owner's row is unchanged");
});

test('a Groq delete call deletes immediately (no confirmation) and the row disappears', async () => {
  geminiHandler = gemini503;
  const note = 'ZingerDeleteTarget';
  const targetId = await insertFoodExpense(100, note);

  // Turn 2 deliberately hallucinates success — the exact production symptom.
  // The reply must be built from the tool result, never from this prose.
  fallbackHandler = (url, body) => {
    const hasToolResult = Array.isArray(body.messages) && body.messages.some((m) => m.role === 'tool');
    if (hasToolResult) return fallbackText("I've removed the Zinger transaction (₹100 on 1 Dec 2026).");
    return fallbackToolCall('delete_transaction', { search_description: note });
  };

  const res = await callGeminiChatWithTools(userDB, 'delete the Zinger transaction', EMAIL_DB, [], crypto.randomUUID());

  assert.equal(res.actionExecuted?.type, 'transaction_deleted', 'the delete executes immediately, no confirmation step');
  assert.equal(res.requiresDataRefresh, true);
  assert.notEqual(res.response, "I've removed the Zinger transaction (₹100 on 1 Dec 2026).", 'the hallucinated prose is never surfaced');

  const [gone] = await pool.query('SELECT id FROM expenses WHERE id = ? AND user_id = ?', [targetId, userDB]);
  assert.equal(gone.length, 0, 'the row is removed in the same tool call');

  // The deletion is reversible: "undo" restores the exact original row.
  const undo = await undoLastAction(userDB, EMAIL_DB);
  assert.equal(undo.success, true);
  const [restored] = await pool.query('SELECT amount, note FROM expenses WHERE id = ? AND user_id = ?', [targetId, userDB]);
  assert.equal(restored.length, 1, 'undo restores the row');
  assert.equal(Number(restored[0].amount), 100);
  assert.equal(restored[0].note, note);
});

test('KFC delete phrasings delete immediately through the tool instead of general chat', async () => {
  geminiHandler = gemini503;
  const phrases = [
    'remove kfc transanantion today',
    'remove kfc',
  ];

  for (const [index, query] of phrases.entries()) {
    const note = `KFCDeleteRoute${index}`;
    const targetId = await insertFoodExpense(300, note);

    fallbackHandler = (url, body) => {
      const hasToolResult = Array.isArray(body.messages) && body.messages.some((m) => m.role === 'tool');
      if (hasToolResult) return fallbackText("I've removed the KFC transaction.");
      return fallbackToolCall('delete_transaction', { search_description: note });
    };

    const res = await handleAIChat(userDB, query, [], EMAIL_DB, crypto.randomUUID());

    assert.equal(res.actionExecuted?.type, 'transaction_deleted', `${query} must delete immediately with no confirmation`);
    assert.equal(res.requiresDataRefresh, true);
    assert.notEqual(res.response, "I've removed the KFC transaction.", 'the model success prose is never surfaced');

    const [gone] = await pool.query('SELECT id FROM expenses WHERE id = ? AND user_id = ?', [targetId, userDB]);
    assert.equal(gone.length, 0, 'the intended transaction is removed in one step');

    // Restore so the redo/undo stack does not leak between loop iterations.
    const undo = await undoLastAction(userDB, EMAIL_DB);
    assert.equal(undo.success, true, 'the delete stays reversible');
  }
});

test('a mutation-intent query with no tool call is reported as not done', async () => {
  geminiHandler = gemini503;
  // The provider answers a WRITE request with prose and NO tool call.
  fallbackHandler = () => fallbackText('Sure, I have updated your last transaction to 200.');

  const res = await handleAIChat(userDB, 'update my last transaction to 200', [], EMAIL_DB, crypto.randomUUID());

  assert.equal(typeof res, 'string');
  assert.match(res, /haven't made that change/i, 'an unexecuted mutation is reported as not done');
  assert.ok(!/has been updated|updated your/i.test(res), 'the tool-less model prose must never be surfaced');
});

test('a recognized delete request does not fall through when Gemini is unavailable', async () => {
  setEnv('GEMINI_API_KEY', '');

  const res = await handleAIChat(userDB, 'remove kfc', [], EMAIL_DB, crypto.randomUUID());

  assert.equal(typeof res, 'string');
  assert.match(res, /haven't made that change/i);
  assert.equal(geminiCalls.length, 0, 'no general model request is made');
  assert.equal(fallbackCalls.length, 0, 'no provider request is made without Gemini configuration');
});

// ─────────────────────────────────────────────────────────────────────────────
// Multi-match edit clarification (the production "5 matches, then 'today'/'yes'"
// bug). A clarifying follow-up must re-enter the edit tool path and the update
// may only be reported once the database row actually changed. The tool-less
// general model must never narrate an edit it did not perform.
// ─────────────────────────────────────────────────────────────────────────────

// A provider stub that answers the tool path with a tool call and the general
// (tool-less) path with a success-sounding prose answer — modelling the model
// that claims a write it never made.
const multiMatchStub = (toolArgs, prose) => (url, body) => {
  const isToolPath = Array.isArray(body.tools) && body.tools.length > 0;
  if (!isToolPath) {
    return fallbackText(JSON.stringify({ answer: prose, confidence: 92, category: 'finance' }));
  }
  const hasToolResult = Array.isArray(body.messages) && body.messages.some((m) => m.role === 'tool');
  if (hasToolResult) return fallbackText(JSON.stringify({ answer: 'ok', confidence: 90, category: 'finance' }));
  return fallbackToolCall('edit_transaction', toolArgs);
};

test('a multi-match edit asks which transaction and writes nothing yet', async () => {
  geminiHandler = gemini503;
  const note = 'MultiMatchEditTarget';
  const targetId = await insertFoodExpense(100, note); // today → the row "today" should select
  for (const d of ['2026-01-05', '2026-02-11', '2026-03-20', '2026-04-02']) {
    await insertFoodExpense(100, note, d);
  }

  fallbackHandler = multiMatchStub({ search_description: note, new_amount: 120 }, "Done! I've updated the transaction to ₹120.");

  const first = await handleAIChat(userDB, `update the ${note} transaction to 120`, [], EMAIL_DB, crypto.randomUUID());

  assert.equal(first.actionExecuted?.type, 'transaction_ambiguous', 'a multi-match edit must ask for clarification');
  assert.ok(!/updated to|has been updated/i.test(first.response), 'no success claim while the target is ambiguous');

  const [still] = await pool.query('SELECT amount FROM expenses WHERE id = ? AND user_id = ?', [targetId, userDB]);
  assert.equal(Number(still[0].amount), 100, 'nothing is written before the user disambiguates');
});

test('a clarifying follow-up re-enters the edit flow and only reports success after the row changes', async () => {
  geminiHandler = gemini503;
  const note = 'MultiMatchFollowTarget';
  const targetId = await insertFoodExpense(100, note); // today
  for (const d of ['2026-01-05', '2026-02-11', '2026-03-20', '2026-04-02']) {
    await insertFoodExpense(100, note, d);
  }

  fallbackHandler = multiMatchStub({ search_description: note, new_amount: 120 }, "Done! I've updated the transaction to ₹120.");

  const first = await handleAIChat(userDB, `update the ${note} transaction to 120`, [], EMAIL_DB, crypto.randomUUID());
  assert.equal(first.actionExecuted?.type, 'transaction_ambiguous');

  // The user answers the clarification with a date, exactly as the assistant asked.
  const history = [
    { role: 'user', content: `update the ${note} transaction to 120` },
    { role: 'ai', content: first.response },
  ];
  // Turn 1 of the follow-up supplies the date, narrowing to the single row.
  fallbackHandler = multiMatchStub({ search_description: note, new_amount: 120, search_expense_date: TODAY }, "Done! I've updated the transaction to ₹120.");

  const second = await handleAIChat(userDB, 'today', history, EMAIL_DB, crypto.randomUUID());

  const [row] = await pool.query('SELECT amount FROM expenses WHERE id = ? AND user_id = ?', [targetId, userDB]);
  const claimsSuccess = /updated|ho gaya|done/i.test(String(second?.response ?? second));

  if (claimsSuccess) {
    assert.equal(Number(row[0].amount), 120, 'a success claim is only allowed when the database row actually changed');
  }
  assert.equal(Number(row[0].amount), 120, 'the clarifying follow-up must actually apply the edit');
  assert.equal(second?.actionExecuted?.type, 'transaction_updated');
  assert.equal(second?.requiresDataRefresh, true, 'the frontend must refresh after a confirmed edit');
});

test('a clarifying follow-up that stays ambiguous never claims success', async () => {
  geminiHandler = gemini503;
  const note = 'MultiMatchStillTarget';
  const targetId = await insertFoodExpense(100, note);
  for (const d of ['2026-01-05', '2026-02-11', '2026-03-20', '2026-04-02']) {
    await insertFoodExpense(100, note, d);
  }

  fallbackHandler = multiMatchStub({ search_description: note, new_amount: 120 }, "Done! I've updated the transaction to ₹120.");

  const first = await handleAIChat(userDB, `update the ${note} transaction to 120`, [], EMAIL_DB, crypto.randomUUID());
  assert.equal(first.actionExecuted?.type, 'transaction_ambiguous');

  const history = [
    { role: 'user', content: `update the ${note} transaction to 120` },
    { role: 'ai', content: first.response },
  ];
  // The follow-up does not narrow the search → still ambiguous, still not written.
  const second = await handleAIChat(userDB, 'yes', history, EMAIL_DB, crypto.randomUUID());

  assert.ok(!/updated to|has been updated|done/i.test(String(second?.response ?? second)), 'no success claim while still ambiguous');
  const [row] = await pool.query('SELECT amount FROM expenses WHERE id = ? AND user_id = ?', [targetId, userDB]);
  assert.equal(Number(row[0].amount), 100, 'the row is untouched when the target stays ambiguous');
});

test('a clarifying follow-up with no tool call is reported as not done, never as success', async () => {
  geminiHandler = gemini503;
  const note = 'MultiMatchNoToolTarget';
  const targetId = await insertFoodExpense(100, note);

  fallbackHandler = (url, body) => {
    const isToolPath = Array.isArray(body.tools) && body.tools.length > 0;
    if (!isToolPath) {
      return fallbackText(JSON.stringify({ answer: "Done! I've updated it to ₹120.", confidence: 92, category: 'finance' }));
    }
    // Tool path, but the model answers with prose and never calls the tool.
    return fallbackText(JSON.stringify({ answer: 'Which one should I update?', confidence: 80, category: 'finance' }));
  };

  const history = [
    { role: 'user', content: `update the ${note} transaction to 120` },
    { role: 'ai', content: 'Found 5 matching transactions. Please specify which one (e.g. by transaction ID, date, or exact amount).' },
  ];
  const res = await handleAIChat(userDB, 'yes', history, EMAIL_DB, crypto.randomUUID());

  assert.equal(typeof res, 'string');
  assert.match(res, /haven't made that change/i, 'an unexecuted follow-up edit is reported as not done');
  assert.ok(!/updated|done/i.test(res), 'the tool-less model prose must never be surfaced');
  const [row] = await pool.query('SELECT amount FROM expenses WHERE id = ? AND user_id = ?', [targetId, userDB]);
  assert.equal(Number(row[0].amount), 100, 'no write happens when no tool call is made');
});

test('a general question after a clarification is not hijacked into the edit flow', async () => {
  geminiHandler = gemini503;
  // The tool path would produce an object; the general path produces a string.
  fallbackHandler = (url, body) => {
    const isToolPath = Array.isArray(body.tools) && body.tools.length > 0;
    if (isToolPath) return fallbackToolCall('edit_transaction', { relative_descriptor: 'last', new_amount: 5 });
    return fallbackText(JSON.stringify({ answer: 'A SIP is a systematic investment plan.', confidence: 90, category: 'general' }));
  };

  const clarificationHistory = [
    { role: 'user', content: 'update the zinger transaction to 120' },
    { role: 'ai', content: 'Found 5 matching transactions. Please specify which one (e.g. by transaction ID, date, or exact amount).' },
  ];

  const res = await handleAIChat(userDB, 'what is a SIP?', clarificationHistory, EMAIL_DB, crypto.randomUUID());
  assert.equal(typeof res, 'string', 'a question keeps the general (tool-less) path');
  assert.match(res, /systematic investment plan/i);
});

// ─────────────────────────────────────────────────────────────────────────────
// Part 6 — edit-intent coverage (false-success root cause)
//
// Production reported an update "succeeding" in the chatbot while the row was
// unchanged. Root cause: these edit phrasings matched NO mutation regex, so the
// WRITE request fell through to the tool-less general model, which narrated an
// update that was never dispatched. They must now enter the mutation tool path.
// ─────────────────────────────────────────────────────────────────────────────

test('edit phrasings that read like an update are routed to the mutation tool path', () => {
  const mutations = [
    'update my last transaction to 200',
    'mera last transaction 200 kar do',
    'mera last transaction ko 200 kar do',
    'set my last transaction to 200',
    'make my last transaction 200',
  ];
  for (const q of mutations) {
    assert.equal(isTransactionMutationIntent(q), true, `"${q}" must be treated as a transaction mutation`);
  }

  // Non-transaction imperatives must stay OFF the mutation path.
  const nonMutations = [
    'mera budget 5000 kar do',
    'set a savings goal',
    'how much did I spend this month?',
  ];
  for (const q of nonMutations) {
    assert.equal(isTransactionMutationIntent(q), false, `"${q}" must not be treated as a transaction mutation`);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Part 7 — sequential multi-target delete
//
// "delete A and B" must never imply both were removed. The first target is
// deleted immediately; the rest are confirmed one at a time. Pending state is
// read back out of the assistant's own reply, so a follow-up can only ever act
// on a target the assistant explicitly listed.
// ─────────────────────────────────────────────────────────────────────────────

test('a multi-target delete removes the first target, then asks before the next', async () => {
  geminiHandler = gemini503;
  const hoodieId = await insertFoodExpense(750, 'MultiHoodieTest');
  const zingerId = await insertFoodExpense(250, 'MultiZingerTest');

  const first = await handleAIChat(userDB, 'delete MultiHoodieTest and MultiZingerTest', [], EMAIL_DB, crypto.randomUUID());

  assert.equal(first.actionExecuted?.type, 'transaction_deleted', 'the first target is deleted immediately');
  assert.equal(first.requiresDataRefresh, true);
  assert.match(String(first.response), /MultiHoodieTest/i, 'the deleted target is named');
  assert.match(String(first.response), /haven'?t been deleted yet|nahi huye/i, 'the pending target is disclosed');
  assert.match(String(first.response), /MultiZingerTest/i, 'the pending target is named');

  const [hoodieGone] = await pool.query('SELECT id FROM expenses WHERE id = ? AND user_id = ?', [hoodieId, userDB]);
  const [zingerStill] = await pool.query('SELECT id FROM expenses WHERE id = ? AND user_id = ?', [zingerId, userDB]);
  assert.equal(hoodieGone.length, 0, 'the first target is gone');
  assert.equal(zingerStill.length, 1, 'the second target is NOT deleted before the user confirms');

  // "yes" continues the sequence and deletes ONLY the disclosed pending target.
  const history = [
    { role: 'user', content: 'delete MultiHoodieTest and MultiZingerTest' },
    { role: 'ai', content: first.response },
  ];
  const second = await handleAIChat(userDB, 'yes', history, EMAIL_DB, crypto.randomUUID());

  assert.equal(second.actionExecuted?.type, 'transaction_deleted', 'the pending target is deleted on "yes"');
  const [zingerGone] = await pool.query('SELECT id FROM expenses WHERE id = ? AND user_id = ?', [zingerId, userDB]);
  assert.equal(zingerGone.length, 0, 'the pending target is deleted after confirmation');

  // Undo restores the most recent deletion (the pending target), not the first.
  const undo = await handleAIChat(userDB, 'undo', [], EMAIL_DB, crypto.randomUUID());
  assert.equal(undo.actionExecuted?.type, 'transaction_undone');
  const [zingerBack] = await pool.query('SELECT id FROM expenses WHERE id = ? AND user_id = ?', [zingerId, userDB]);
  assert.equal(zingerBack.length, 1, 'undo restores the last deleted transaction');
});

test('a "no"/"nahi" follow-up leaves the pending multi-delete target untouched', async () => {
  geminiHandler = gemini503;
  await insertFoodExpense(400, 'MultiSweaterTest');
  const jacketId = await insertFoodExpense(500, 'MultiJacketTest');

  const first = await handleAIChat(userDB, 'delete MultiSweaterTest and MultiJacketTest', [], EMAIL_DB, crypto.randomUUID());
  assert.equal(first.actionExecuted?.type, 'transaction_deleted');

  const history = [
    { role: 'user', content: 'delete MultiSweaterTest and MultiJacketTest' },
    { role: 'ai', content: first.response },
  ];

  for (const reply of ['nahi', 'no']) {
    const second = await handleAIChat(userDB, reply, history, EMAIL_DB, crypto.randomUUID());
    assert.equal(second.actionExecuted, null, `"${reply}" must not delete anything`);
    assert.match(String(second.response), /unchanged|chhoda|waisa/i, `"${reply}" is acknowledged as a decline`);
    const [still] = await pool.query('SELECT id FROM expenses WHERE id = ? AND user_id = ?', [jacketId, userDB]);
    assert.equal(still.length, 1, `"${reply}" leaves the pending target intact`);
  }
});

test('a romanised-Hindi "haan" follow-up continues the pending multi-delete', async () => {
  geminiHandler = gemini503;
  await insertFoodExpense(300, 'MultiKurtiTest');
  const sareeId = await insertFoodExpense(700, 'MultiSareeTest');

  const first = await handleAIChat(userDB, 'delete MultiKurtiTest aur MultiSareeTest', [], EMAIL_DB, crypto.randomUUID());
  assert.equal(first.actionExecuted?.type, 'transaction_deleted');

  const history = [
    { role: 'user', content: 'delete MultiKurtiTest aur MultiSareeTest' },
    { role: 'ai', content: first.response },
  ];
  const second = await handleAIChat(userDB, 'haan', history, EMAIL_DB, crypto.randomUUID());

  assert.equal(second.actionExecuted?.type, 'transaction_deleted', 'romanised "haan" deletes the pending target');
  const [sareeGone] = await pool.query('SELECT id FROM expenses WHERE id = ? AND user_id = ?', [sareeId, userDB]);
  assert.equal(sareeGone.length, 0, 'the pending target is deleted on "haan"');
});

test('an unrelated reply during a pending multi-delete never deletes the pending target', async () => {
  geminiHandler = gemini503;
  await insertFoodExpense(300, 'MultiKurtiTwoTest');
  const sareeId = await insertFoodExpense(700, 'MultiSareeTwoTest');

  const first = await handleAIChat(userDB, 'delete MultiKurtiTwoTest and MultiSareeTwoTest', [], EMAIL_DB, crypto.randomUUID());
  assert.equal(first.actionExecuted?.type, 'transaction_deleted');
  assert.match(String(first.response), /MultiSareeTwoTest/);

  const history = [
    { role: 'user', content: 'delete MultiKurtiTwoTest and MultiSareeTwoTest' },
    { role: 'ai', content: first.response },
  ];

  // An unrelated message must not be read as a "yes".
  await handleAIChat(userDB, 'how much did I spend this month?', history, EMAIL_DB, crypto.randomUUID());

  const [sareeStill] = await pool.query('SELECT id FROM expenses WHERE id = ? AND user_id = ?', [sareeId, userDB]);
  assert.equal(sareeStill.length, 1, 'the pending target is untouched by an unrelated message');
});
