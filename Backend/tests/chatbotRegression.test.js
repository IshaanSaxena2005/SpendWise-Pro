/**
 * Chatbot regression suite — production investigation follow-up.
 *
 * Locks in the three fixes from the investigation report:
 *   A. Expense-creation intent detection (aiChatService):
 *        - "100rs" style amounts are recognised again
 *        - multi-digit romanised-Hindi reports ("maine 100 ka kharcha kiya") match
 *        - a digit-less creation request ("can you add any entry in
 *          transaction") is recognised
 *        - general questions and savings-goal requests stay off the tool path
 *        - search / mutation routing is undisturbed
 *   B. Gemini failure diagnostics (geminiService): the original provider
 *      failure reason is preserved and deadline exhaustion is a SEPARATE field.
 *   C. create_expense clarification handling (callGeminiChatWithTools): a
 *      genuine clarification reaches the user, and the model's text can never
 *      claim an expense that was not written.
 *   D. Internal provider errors never leak into a user-facing reply.
 *
 * Offline: axios is stubbed (Part B drives the real ladder) and the provider is
 * mocked for handleAIChat (Parts C/D). Deterministic DB parts use a throwaway
 * user in the local test database.
 *
 * Run from the Backend dir:
 *   node --test --test-concurrency=1 tests/chatbotRegression.test.js
 */
'use strict';

const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

// The key is only checked for presence; any non-empty value drives the ladder.
process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || 'test_key_for_regression_only';

// ── Stub axios BEFORE geminiService is loaded ────────────────────────────────
// Part B calls the real generateContent (with its real ladder), so axios must
// be intercepted before the module captures it.
const axios = require('axios');
const realPost = axios.post;
let ladderCalls = [];
let ladderHandler = null;

axios.post = async (url, body, config) => {
  const model = /\/models\/([^:]+):generateContent/.exec(url)?.[1] || 'unknown';
  ladderCalls.push({ model, url, body, config });
  return ladderHandler(model, ladderCalls.length, config);
};

const geminiService = require('../services/geminiService');
// Bound to the stubbed axios — used by the Part B failure-diagnostics tests.
const realGenerateContent = geminiService.generateContent;

// ── Mock the provider for handleAIChat (Parts C/D) BEFORE aiChatService loads
// aiChatService destructures generateContent/hasGeminiApiKey at require time,
// so the exports must be patched before it is required.
let _mockFunctionCall = null;   // Turn 1 returns this functionCall when set
let _mockConfirmText = null;    // Turn 2 returns this text (null → default)
let _mockFailureResult = null;  // When set, every text turn returns this failure
let _mockToolTurnText = null;   // Prose for a tool-enabled turn with no function call
const _mockCalls = [];          // Records the shape of each provider call

geminiService.hasGeminiApiKey = () => true;
geminiService.generateContent = async ({ contents, tools }) => {
  const hasFunctionResponse =
    Array.isArray(contents) &&
    contents.some((c) => Array.isArray(c.parts) && c.parts.some((p) => p.functionResponse));
  _mockCalls.push({ tools: !!tools, hasFunctionResponse });

  if (hasFunctionResponse) {
    const text = _mockConfirmText !== null ? _mockConfirmText : 'Done! Added the expense.';
    return { ok: true, text, json: null, parts: [{ text }], functionCalls: null, durationMs: 2 };
  }
  if (_mockFailureResult) {
    return _mockFailureResult;
  }
  if (_mockFunctionCall) {
    return {
      ok: true,
      text: '',
      json: null,
      parts: [{ functionCall: _mockFunctionCall }],
      functionCalls: [_mockFunctionCall],
      durationMs: 2,
    };
  }
  // Tool-enabled turn with no function call → the model answered in prose
  // (typically a genuine clarification question).
  if (tools) {
    const text =
      _mockToolTurnText !== null ? _mockToolTurnText : 'Sure — how much did you spend, and on what?';
    return { ok: true, text, json: null, parts: [{ text }], functionCalls: null, durationMs: 2 };
  }
  const text = '{"answer":"Mocked answer","confidence":90,"category":"general"}';
  return {
    ok: true,
    text,
    json: { answer: 'Mocked answer', confidence: 90, category: 'general' },
    parts: [{ text }],
    functionCalls: null,
    durationMs: 2,
  };
};

const pool = require('../config/db');
const { ensureCategory } = require('./helpers/ensureCategory');

// Now load the services under test (they see the mocked provider).
const {
  handleAIChat,
  isExpenseCreationIntent,
  isTransactionSearchIntent,
  isTransactionMutationIntent,
} = require('../services/aiChatService');
const { resetCircuitBreaker } = require('../services/geminiService');

// ─────────────────────────────────────────────────────────────────────────────
// Part A — expense-creation intent detection (pure functions)
// ─────────────────────────────────────────────────────────────────────────────

const CREATION_INTENT_CASES = [
  // The three utterances that failed in production.
  ['I spent 100rs on petrol today', 'a numeric amount with a unit suffix (100rs)'],
  ['maine 100 ka kharcha kiya', 'multi-digit romanised-Hindi report'],
  ['can you add any entry in transaction', 'digit-less creation request'],
  // Previously-working cases that must keep working.
  ['I spent 85 on dosa today', 'plain English report'],
  ['aaj maine 200 ka kharcha kiya', 'romanised-Hindi report with a date'],
  ['add 150 for lunch', 'imperative creation verb'],
  ['record an expense of 500 for groceries', 'imperative creation verb'],
  ['log 300 for fuel', 'imperative creation verb'],
  ['add zinger, food topic, for 100rs today', 'comma-separated single creation request'],
];

for (const [q, why] of CREATION_INTENT_CASES) {
  test(`creation intent recognised: ${JSON.stringify(q)} (${why})`, () => {
    assert.equal(isExpenseCreationIntent(q), true, `"${q}" must route to expense creation`);
  });
}

const NON_CREATION_CASES = [
  ['What is a SIP?', 'conceptual question'],
  ['What is recurring billing?', 'conceptual question'],
  ['How can I save 5000 this month?', 'savings advice question'],
  ['how much did I spend last month?', 'analysis question'],
  ['kharcha 10000 tak kaise kam karein?', 'budget-advice question'],
  ['can you add a savings goal for me', 'savings-goal request — not an expense'],
  ['add 5000 to my savings goal', 'savings-goal request — not an expense'],
  ['create a budget of 5000 for this month', 'budget creation — not an expense'],
  ['Delete my Netflix subscription.', 'mutation request'],
  ['hello', 'greeting'],
  // Bare "add/enter <amount> to my <non-transaction destination>" — the amount
  // alone must not be enough to create an expense record.
  ['Add 500 to my account', 'account top-up, not a transaction'],
  ['Enter 1000 into my balance', 'balance adjustment, not a transaction'],
  ['Create a target of 5000', 'savings target, not a transaction'],
  ['Add 500 to my portfolio', 'investment, not a transaction'],
  ['I got 100 marks', 'no creation verb — amount is not money'],
];

for (const [q, why] of NON_CREATION_CASES) {
  test(`creation intent rejected: ${JSON.stringify(q)} (${why})`, () => {
    assert.equal(isExpenseCreationIntent(q), false, `"${q}" must NOT route to expense creation`);
  });
}

test('search and mutation routing are undisturbed by the creation-intent change', () => {
  // Search intent still owns listing/filtering queries.
  assert.equal(isTransactionSearchIntent('show my fuel expenses'), true);
  assert.equal(isTransactionSearchIntent('show my expense history'), true);
  assert.equal(isTransactionSearchIntent('expenses above 500'), true);
  assert.equal(isTransactionSearchIntent('What is a SIP subscription?'), false);

  // Mutation intent still owns edit/delete/recurring commands.
  assert.equal(isTransactionMutationIntent('delete last transaction'), true);
  assert.equal(isTransactionMutationIntent('show my recurring expenses'), true);
  assert.equal(isTransactionMutationIntent('Change my 500 food expense to 600'), true);

  // A creation request is never claimed by the search router.
  assert.equal(isTransactionSearchIntent('add 150 for lunch'), false);
});

// ─────────────────────────────────────────────────────────────────────────────
// Part B — Gemini failure diagnostics
// ─────────────────────────────────────────────────────────────────────────────

const savedEnv = {};
function setEnv(name, value) {
  if (!(name in savedEnv)) savedEnv[name] = process.env[name];
  process.env[name] = value;
}

const timeoutError = (ms) => {
  const err = new Error(`timeout of ${ms}ms exceeded`);
  err.code = 'ECONNABORTED';
  err.config = { timeout: ms };
  return err;
};

const httpError = (status, message, googleStatus = null) => {
  const err = new Error(message);
  err.response = { status, data: { error: { code: status, message, status: googleStatus } } };
  return err;
};

const okResponse = (text) => ({
  status: 200,
  data: { candidates: [{ content: { parts: [{ text }] } }], usageMetadata: null },
});

beforeEach(() => {
  ladderCalls = [];
  ladderHandler = () => okResponse('{"answer":"ok","confidence":90,"category":"general"}');
  resetCircuitBreaker();
});

afterEach(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    delete savedEnv[name];
  }
  resetCircuitBreaker();
});

test('a 503 UNAVAILABLE is preserved as the reason while the deadline is reported separately', async () => {
  // A ladder deadline shorter than the 503 retry back-off forces the deadline
  // to be hit while the provider error (503) is the last real failure.
  setEnv('GEMINI_LADDER_DEADLINE_MS', '500');

  ladderHandler = () => {
    throw httpError(503, 'The model is overloaded. Please try again later.', 'UNAVAILABLE');
  };

  const res = await realGenerateContent({ prompt: 'hello' });

  assert.equal(res.ok, false);
  // Original provider failure is preserved — not clobbered by the deadline.
  assert.equal(res.reason, 'API_FAILURE');
  assert.equal(res.httpStatus, 503);
  assert.equal(res.googleStatus, 'UNAVAILABLE');
  // Deadline exhaustion is attached as its own diagnostic field.
  assert.equal(res.deadlineExceeded, true);
});

test('a non-deadline ladder exhaustion reports deadlineExceeded:false', async () => {
  ladderHandler = () => {
    throw timeoutError(8000);
  };

  const res = await realGenerateContent({ prompt: 'hello' });

  assert.equal(res.ok, false);
  assert.equal(res.reason, 'TIMEOUT');
  assert.equal(res.deadlineExceeded, false);
});

// ─────────────────────────────────────────────────────────────────────────────
// Parts C/D — handleAIChat integration (real DB, mocked provider)
// ─────────────────────────────────────────────────────────────────────────────

const TS = Date.now();
const EMAIL_REGRESSION = `regression_${TS}@test.com`;
let userC = null;

const { getIstDate } = require('../services/recurringExecutionService');
const TODAY = getIstDate();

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
    [EMAIL_REGRESSION, EMAIL_REGRESSION]
  );
  userC = u.insertId;
  await ensureCategory(userC, 'Food');
});

after(async () => {
  axios.post = realPost;
  if (userC) {
    await pool.query('DELETE FROM expense_idempotency_keys WHERE user_id = ?', [userC]);
    await pool.query('DELETE FROM expenses WHERE user_id = ?', [userC]);
    await pool.query('DELETE FROM categories WHERE user_id = ?', [userC]);
    await pool.query('DELETE FROM users WHERE id = ?', [userC]);
  }
  await pool.end();
});

beforeEach(() => {
  _mockFunctionCall = null;
  _mockConfirmText = null;
  _mockFailureResult = null;
  _mockToolTurnText = null;
  _mockCalls.length = 0;
});

test('C1. a recognised expense report is written to the database and reports a refresh', async () => {
  const clientKey = crypto.randomUUID();
  _mockFunctionCall = {
    name: 'create_expense',
    args: {
      amount: 321,
      description: 'Regression chole',
      category_name: 'Food',
      expense_date: TODAY,
      transaction_type: 'expense',
    },
  };
  _mockConfirmText = 'Done! ₹321 Food expense added.';

  const res = await handleAIChat(
    userC,
    'aaj maine 321 ka kharcha kiya',
    [],
    EMAIL_REGRESSION,
    clientKey
  );

  assert.ok(res && typeof res === 'object', 'should return a structured object');
  assert.equal(res.requiresDataRefresh, true);
  assert.ok(res.actionExecuted, 'actionExecuted must be set on success');
  assert.equal(res.actionExecuted.type, 'expense_created');

  // The textual claim is backed by a real row.
  const [rows] = await pool.query('SELECT amount, note FROM expenses WHERE id = ?', [
    res.actionExecuted.data.id,
  ]);
  assert.equal(rows.length, 1, 'exactly one row was written');
  assert.equal(Number(rows[0].amount), 321);
});

test('C2. a missing amount yields a genuine clarification, never a success claim', async () => {
  _mockFunctionCall = {
    name: 'create_expense',
    args: {
      // amount deliberately omitted
      description: 'Chole',
      category_name: 'Food',
      expense_date: TODAY,
    },
  };
  // Worst case: the model claims success even though nothing was written.
  _mockConfirmText = 'Done! Added ₹500 Food expense.';

  const res = await handleAIChat(
    userC,
    'can you add any entry in transaction',
    [],
    EMAIL_REGRESSION,
    crypto.randomUUID()
  );

  assert.ok(res && typeof res === 'object');
  assert.equal(res.actionExecuted, null, 'no action may be reported for a failed write');
  assert.equal(res.requiresDataRefresh, false);
  // The clarification must reach the user, and the model's false claim must not.
  assert.match(res.response, /amount/i, 'clarification mentions the missing amount');
  assert.ok(!/Done!/i.test(res.response), 'model must not claim the expense was created');
  assert.ok(!/added ₹500/i.test(res.response), 'model claim must not be echoed');
});

test('C3. a failed write stays a failure even when the model insists it succeeded', async () => {
  _mockFunctionCall = {
    name: 'create_expense',
    args: {
      amount: 200,
      description: 'Ghost expense',
      category_name: 'Food',
      expense_date: TODAY,
    },
  };
  _mockConfirmText = 'Done! Added ₹200 Food expense.';

  // Missing client idempotency key → the tool refuses to write.
  const res = await handleAIChat(userC, 'add 200 food expense', [], EMAIL_REGRESSION, null);

  assert.equal(res.actionExecuted, null);
  assert.equal(res.requiresDataRefresh, false);
  assert.ok(!/Done!/i.test(res.response), 'must not claim a write that did not happen');

  const [rows] = await pool.query(
    'SELECT id FROM expenses WHERE user_id = ? AND note = ?',
    [userC, 'Ghost expense']
  );
  assert.equal(rows.length, 0, 'no row may be written without a valid idempotency key');
});

test('D. internal provider errors never reach the user', async () => {
  _mockFailureResult = {
    ok: false,
    reason: 'API_FAILURE',
    httpStatus: 503,
    googleStatus: 'UNAVAILABLE',
    googleMessage: 'The model is overloaded. Please try again later.',
    deadlineExceeded: true,
    durationMs: 2,
  };

  const answer = await handleAIChat(userC, 'Give me some general advice', [], EMAIL_REGRESSION);

  assert.equal(typeof answer, 'string');
  assert.ok(answer.length > 0, 'a clean fallback is returned');
  for (const leak of [
    'API_FAILURE',
    '503',
    'UNAVAILABLE',
    'overloaded',
    'generativelanguage',
    'googleapis',
  ]) {
    assert.ok(!answer.includes(leak), `"${leak}" must not leak into the reply`);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Part E — the tool-enabled turn answers in prose without calling a function
// ─────────────────────────────────────────────────────────────────────────────

async function expenseRowCount() {
  const [rows] = await pool.query('SELECT COUNT(*) AS n FROM expenses WHERE user_id = ?', [userC]);
  return Number(rows[0].n);
}

test('E1. a clarification question with no function call reaches the user, with no action', async () => {
  _mockToolTurnText = 'Sure — kitna amount tha aur kis cheez ka kharcha?';
  const before = await expenseRowCount();

  const res = await handleAIChat(
    userC,
    'can you add any entry in transaction',
    [],
    EMAIL_REGRESSION,
    crypto.randomUUID()
  );

  assert.ok(res && typeof res === 'object', 'the tool path returns a structured reply');
  assert.match(res.response, /kitna amount/i, 'the model clarification is delivered to the user');
  assert.equal(res.actionExecuted, null, 'no action may be reported when no tool ran');
  assert.equal(res.requiresDataRefresh, false, 'no refresh may be requested when no tool ran');
  assert.equal(await expenseRowCount(), before, 'no row may be written');
});

test('E2. a prose reply that claims a write is replaced by a neutral clarification', async () => {
  _mockToolTurnText = 'Done! Added ₹500 Food expense for today.';
  const before = await expenseRowCount();

  const res = await handleAIChat(userC, 'add 150 for lunch', [], EMAIL_REGRESSION, crypto.randomUUID());

  assert.ok(res && typeof res === 'object');
  assert.equal(res.actionExecuted, null, 'nothing was written, so no action may be claimed');
  assert.equal(res.requiresDataRefresh, false);
  assert.ok(
    !/Done!|added ₹500/i.test(res.response),
    'an expense that was never written must never be claimed in the reply'
  );
  assert.equal(await expenseRowCount(), before, 'no row may be written');
});

test('E3. non-creation tool paths still fall through to the text path (no shadowing)', async () => {
  _mockToolTurnText = 'PROSE_FROM_TOOL_TURN';

  const res = await handleAIChat(userC, 'show my fuel expenses', [], EMAIL_REGRESSION, crypto.randomUUID());

  assert.ok(
    _mockCalls.some((c) => c.tools && !c.hasFunctionResponse),
    'the search tool turn must have run'
  );
  assert.equal(typeof res, 'string', 'search replies still come from the text path');
  assert.ok(!res.includes('PROSE_FROM_TOOL_TURN'), 'the tool-turn prose must not shadow the text path');
});
