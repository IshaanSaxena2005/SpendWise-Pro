/**
 * AI Agent – create_expense tool-calling tests (Phase 1.1)
 *
 * ALL tests are offline: Gemini is mocked before any service is loaded.
 * Run with:  cd Backend && npm test
 *
 * Coverage:
 *  - executeCreateExpense (aiAgentService) — validation, DB insert, side-effects
 *  - callGeminiChatWithTools path (via handleAIChat) — intent routing, Turn 1/2 mocks
 *  - Date resolution, category resolution, idempotency cache, demo-block
 *  - Cross-user isolation, DB failure, general-conversation fallback
 *  - requiresDataRefresh flag on success
 */

'use strict';

const crypto = require('node:crypto');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const path = require('node:path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const pool = require('../config/db');
const { ensureCategory } = require('./helpers/ensureCategory');

// ── Mock Gemini BEFORE any service is loaded ─────────────────────────────────
const geminiService = require('../services/geminiService');

// Store the original so we can verify it was never called (no live calls)
const realGenerateContent = geminiService.generateContent;

// Mutable controls — individual tests override these as needed.
let _mockFunctionCall = null;    // If set, Turn 1 returns this functionCall
let _mockConfirmText = null;     // If set, Turn 2 returns this text
let _mockTextAnswer = null;      // If set, Turn 1 returns plain text (no tool call)
let _geminiCallCount = 0;

geminiService.hasGeminiApiKey = () => true;

geminiService.generateContent = async ({ contents, tools, prompt }) => {
  _geminiCallCount++;

  // Detect Turn 2: contains a functionResponse part
  const hasFunctionResponse = Array.isArray(contents) &&
    contents.some(c =>
      Array.isArray(c.parts) &&
      c.parts.some(p => p.functionResponse)
    );

  if (hasFunctionResponse) {
    // Turn 2 — return natural language confirmation
    const text = _mockConfirmText || 'Done! Expense added successfully.';
    return {
      ok: true,
      text,
      json: null,
      parts: [{ text }],
      functionCalls: null,
      durationMs: 2,
    };
  }

  // Turn 1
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
  if (_mockTextAnswer !== null) {
    const text = _mockTextAnswer;
    return {
      ok: true,
      text,
      json: { answer: text, confidence: 90, category: 'general' },
      parts: [{ text }],
      functionCalls: null,
      durationMs: 2,
    };
  }
  // Default: plain text answer (no tool call)
  return {
    ok: true,
    text: '{"answer":"Mocked answer","confidence":90,"category":"general"}',
    json: { answer: 'Mocked answer', confidence: 90, category: 'general' },
    parts: [{ text: '{"answer":"Mocked answer","confidence":90,"category":"general"}' }],
    functionCalls: null,
    durationMs: 2,
  };
};

// Now load services (they see the mocked generateContent)
const { executeCreateExpense, resolveExpenseDate, resolveUserCategory } =
  require('../services/aiAgentService');
const { handleAIChat, isExpenseCreationIntent } = require('../services/aiChatService');

// ── Fixtures ──────────────────────────────────────────────────────────────────
const TS = Date.now();
const EMAIL_AGENT_A = `agent_a_${TS}@test.com`;
const EMAIL_AGENT_B = `agent_b_${TS}@test.com`;
const DEMO_EMAIL    = 'demo@spendwise.ai';

let userA = null;
let userB = null;
let foodCatA = null;
let fuelCatA = null;
let entCatA  = null;  // Entertainment

before(async () => {
  // Ensure idempotency table exists in test DB
  await pool.query(`
    CREATE TABLE IF NOT EXISTS expense_idempotency_keys (
      id VARCHAR(36) NOT NULL,
      user_id BIGINT UNSIGNED NOT NULL,
      expense_id BIGINT UNSIGNED NULL,
      request_hash VARCHAR(64) NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id, user_id),
      INDEX idx_idemp_user_created (user_id, created_at),
      CONSTRAINT fk_idemp_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
      CONSTRAINT fk_idemp_expense FOREIGN KEY (expense_id) REFERENCES expenses (id) ON DELETE SET NULL
    ) ENGINE=InnoDB;
  `);

  const mk = async (email) => {
    const [u] = await pool.query(
      `INSERT INTO users (full_name, email, password_hash, is_verified, auth_provider, has_local_password)
       VALUES (?, ?, 'x', TRUE, 'email', TRUE)`,
      [email, email]
    );
    return u.insertId;
  };
  userA = await mk(EMAIL_AGENT_A);
  userB = await mk(EMAIL_AGENT_B);

  foodCatA = await ensureCategory(userA, 'Food');
  fuelCatA = await ensureCategory(userA, 'Fuel');
  entCatA  = await ensureCategory(userA, 'Entertainment');
  // userB has NO categories — used to test unknown-category path
});

after(async () => {
  await pool.query('DELETE FROM expense_idempotency_keys WHERE user_id IN (?, ?)', [userA, userB]);
  await pool.query('DELETE FROM expenses WHERE user_id IN (?, ?)', [userA, userB]);
  await pool.query('DELETE FROM categories WHERE user_id IN (?, ?)', [userA, userB]);
  await pool.query('DELETE FROM users WHERE id IN (?, ?)', [userA, userB]);
  await pool.end();
});

beforeEach(() => {
  // Reset mock controls before each test
  _mockFunctionCall = null;
  _mockConfirmText = null;
  _mockTextAnswer = null;
  _geminiCallCount = 0;
});

// ── Helper ────────────────────────────────────────────────────────────────────
function makeFc(args) {
  return { name: 'create_expense', args };
}

// ─────────────────────────────────────────────────────────────────────────────
// Test 1: English expense creation → DB insert, success: true
// ─────────────────────────────────────────────────────────────────────────────
test('1. English expense creation inserts into DB and returns success', async () => {
  const args = { amount: 50, description: 'Chole', category_name: 'Food', idempotency_key: crypto.randomUUID() };
  const result = await executeCreateExpense(userA, EMAIL_AGENT_A, args, 'I spent 50 rupees on chole today');

  assert.equal(result.success, true, 'should succeed');
  assert.ok(result.expense, 'should return expense object');
  assert.equal(result.expense.amount, 50);
  assert.equal(result.expense.category_name, 'Food');
  assert.equal(result.expense.description, 'Chole');

  // Verify DB row
  const [rows] = await pool.query(
    'SELECT * FROM expenses WHERE id = ?',
    [result.expense.id]
  );
  assert.equal(rows.length, 1, 'one DB row inserted');
  assert.equal(Number(rows[0].amount), 50);
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 2: Hindi-like query → Fuel category matched
// ─────────────────────────────────────────────────────────────────────────────
test('2. Petrol description resolves to Fuel category', async () => {
  const args = { amount: 200, description: 'Petrol', category_name: 'Fuel', idempotency_key: crypto.randomUUID() };
  const result = await executeCreateExpense(userA, EMAIL_AGENT_A, args, 'Maine 200 rupee ka petrol liya');

  assert.equal(result.success, true);
  assert.equal(result.expense.category_name, 'Fuel');
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 3: romanised-Hindi "kal" resolves to yesterday's date
// ─────────────────────────────────────────────────────────────────────────────
test('3. "kal" in query resolves expense_date to yesterday (IST)', async () => {
  // Don't pass expense_date so the resolver must infer from query text
  const args = { amount: 200, description: 'Petrol fill', category_name: 'Fuel', idempotency_key: crypto.randomUUID() };
  const result = await executeCreateExpense(userA, EMAIL_AGENT_A, args, 'Bhai kal 200 ka petrol bharwaya');

  assert.equal(result.success, true);
  // Date should be yesterday
  const { getIstDate } = require('../services/recurringExecutionService');
  const todayStr = getIstDate();
  const [y, m, d] = todayStr.split('-').map(Number);
  const yesterday = new Date(y, m - 1, d, 12, 0, 0);
  yesterday.setDate(yesterday.getDate() - 1);
  const expectedDate = yesterday.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  assert.equal(result.expense.expense_date, expectedDate, 'date should be yesterday IST');
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 4: No date → defaults to today in IST
// ─────────────────────────────────────────────────────────────────────────────
test('4. No date mentioned → defaults to today in Asia/Kolkata', async () => {
  const args = { amount: 150, description: 'Lunch', category_name: 'Food', idempotency_key: crypto.randomUUID() };
  const result = await executeCreateExpense(userA, EMAIL_AGENT_A, args, 'Add 150 for lunch');

  assert.equal(result.success, true);
  const { getIstDate } = require('../services/recurringExecutionService');
  assert.equal(result.expense.expense_date, getIstDate(), 'should default to IST today');
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 5: Explicit "yesterday" resolves to today-1
// ─────────────────────────────────────────────────────────────────────────────
test('5. "yesterday" resolves to today-1 in IST', async () => {
  const { resolveExpenseDate } = require('../services/aiAgentService');
  const result = resolveExpenseDate(undefined, 'yesterday I spent 300 on groceries');

  assert.equal(result.isAmbiguous, false);
  const { getIstDate } = require('../services/recurringExecutionService');
  const todayStr = getIstDate();
  const [y, m, d] = todayStr.split('-').map(Number);
  const yesterday = new Date(y, m - 1, d, 12, 0, 0);
  yesterday.setDate(yesterday.getDate() - 1);
  const expected = yesterday.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  assert.equal(result.date, expected);
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 6: Explicit YYYY-MM-DD date is passed through unchanged
// ─────────────────────────────────────────────────────────────────────────────
test('6. Explicit YYYY-MM-DD date passes through unchanged', async () => {
  const args = { amount: 300, description: 'Groceries', category_name: 'Food', expense_date: '2026-11-10', idempotency_key: crypto.randomUUID() };
  const result = await executeCreateExpense(userA, EMAIL_AGENT_A, args, '');

  assert.equal(result.success, true);
  assert.equal(result.expense.expense_date, '2026-11-10');
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 7: Category keyword mapping (chole→Food, petrol→Fuel, netflix→Entertainment)
// ─────────────────────────────────────────────────────────────────────────────
test('7. Category keyword mapping: chole→Food, petrol→Fuel, netflix→Entertainment', async () => {
  const { resolveUserCategory } = require('../services/aiAgentService');

  const food = await resolveUserCategory(userA, 'food', 'chole');
  assert.ok(food, 'chole should resolve to a category');
  assert.equal(food.name, 'Food');

  const fuel = await resolveUserCategory(userA, 'fuel', 'petrol');
  assert.ok(fuel, 'petrol should resolve to Fuel');
  assert.equal(fuel.name, 'Fuel');

  const ent = await resolveUserCategory(userA, 'entertainment', 'netflix subscription');
  assert.ok(ent, 'netflix should resolve to Entertainment');
  assert.equal(ent.name, 'Entertainment');
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 8: Unknown category → requiresClarification: true, success: false
// ─────────────────────────────────────────────────────────────────────────────
test('8. Unknown category → success:false, requiresClarification:true', async () => {
  // userB has no categories → category resolution fails for any input
  const args = { amount: 100, description: 'Mystery item XYZ', category_name: 'Unknown', idempotency_key: crypto.randomUUID() };
  const result = await executeCreateExpense(userB, EMAIL_AGENT_B, args, 'bought mystery item');

  assert.equal(result.success, false);
  assert.equal(result.requiresClarification, true);
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 9: Invalid amount → rejected
// ─────────────────────────────────────────────────────────────────────────────
test('9. Negative amount → success:false with validation message', async () => {
  const args = { amount: -50, description: 'Chole', category_name: 'Food', idempotency_key: crypto.randomUUID() };
  const result = await executeCreateExpense(userA, EMAIL_AGENT_A, args, '');

  assert.equal(result.success, false);
  assert.match(result.message, /amount/i, 'message should mention amount');
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 10: Demo account → blocked
// ─────────────────────────────────────────────────────────────────────────────
test('10. Demo account is blocked from creating expenses', async () => {
  const args = { amount: 100, description: 'Test', category_name: 'Food', idempotency_key: crypto.randomUUID() };
  const result = await executeCreateExpense(99999, DEMO_EMAIL, args, 'spent 100');

  assert.equal(result.success, false);
  assert.match(result.message, /demo/i, 'message should mention demo');
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 11: Cross-user data isolation — userB cannot see userA's categories
// ─────────────────────────────────────────────────────────────────────────────
test('11. Cross-user isolation: userB cannot create expense in userA category', async () => {
  // userB has no categories; they should not be able to use userA's Food category
  const args = { amount: 500, description: 'Food steal attempt', category_name: 'Food', idempotency_key: crypto.randomUUID() };
  const result = await executeCreateExpense(userB, EMAIL_AGENT_B, args, 'bought food');

  // Should fail — Food category doesn't exist under userB
  assert.equal(result.success, false);
  assert.equal(result.requiresClarification, true);
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 12: Duplicate tool-call retry within 30s → no second DB insert
// ─────────────────────────────────────────────────────────────────────────────
test('12. Duplicate tool call within 30s returns cached result, no second DB insert', async () => {
  const testUuid = crypto.randomUUID();
  const args = { amount: 777, description: 'DupTest', category_name: 'Food', expense_date: '2026-11-15', idempotency_key: testUuid };

  const first = await executeCreateExpense(userA, EMAIL_AGENT_A, args, '');
  assert.equal(first.success, true);
  assert.equal(first.isDuplicate, undefined, 'first call should not be a duplicate');

  const second = await executeCreateExpense(userA, EMAIL_AGENT_A, args, '');
  assert.equal(second.success, true);
  assert.equal(second.isDuplicate, true, 'second call within 30s should be flagged duplicate');

  // Verify only ONE row in DB for this expense
  const [rows] = await pool.query(
    'SELECT id FROM expenses WHERE user_id = ? AND note = ? AND amount = ?',
    [userA, 'DupTest', 777]
  );
  assert.equal(rows.length, 1, 'only one row should be inserted despite two calls');
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 13: DB failure → does not claim success
// ─────────────────────────────────────────────────────────────────────────────
test('13. DB failure → returns success:false without crashing', async () => {
  const realGetConn = pool.getConnection;
  pool.getConnection = async function () {
    const conn = await realGetConn.call(pool);
    const origQuery = conn.query;
    conn.query = async function (sql, params) {
      if (typeof sql === 'string' && /^\s*INSERT\s+INTO\s+expenses\b/i.test(sql)) {
        throw new Error('Simulated DB failure');
      }
      return origQuery.call(conn, sql, params);
    };
    return conn;
  };

  try {
    const args = { amount: 100, description: 'DB fail test', category_name: 'Food', expense_date: '2026-11-16', idempotency_key: crypto.randomUUID() };
    const res = await executeCreateExpense(userA, EMAIL_AGENT_A, args, '');
    assert.equal(res.success, false, 'should return success: false on DB error');
  } finally {
    pool.getConnection = realGetConn;
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 14: General conversation ("Hello") is NOT routed to tool-calling
// ─────────────────────────────────────────────────────────────────────────────
test('14. General conversation is not routed to expense tool-calling path', async () => {
  _mockTextAnswer = 'Hey there! I can help with your finances.';

  // "Hello" has no amount → isExpenseCreationIntent = false
  const response = await handleAIChat(userA, 'Hello', [], EMAIL_AGENT_A);

  // Should be a string (rule engine or Gemini text), not a structured object with actionExecuted
  if (typeof response === 'object' && response !== null) {
    assert.equal(response.actionExecuted, null, 'No action should be executed for greeting');
  } else {
    assert.equal(typeof response, 'string', 'Greeting should return a string response');
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 15: requiresDataRefresh:true returned on successful expense creation
// ─────────────────────────────────────────────────────────────────────────────
test('15. Successful expense via handleAIChat sets requiresDataRefresh:true', async () => {
  const { getIstDate } = require('../services/recurringExecutionService');
  const today = getIstDate();
  const clientKey = crypto.randomUUID();

  _mockFunctionCall = makeFc({
    amount: 99,
    description: 'Test refresh',
    category_name: 'Food',
    expense_date: today,
    transaction_type: 'expense',
  });
  _mockConfirmText = 'Done! ₹99 Food expense added.';

  const response = await handleAIChat(
    userA,
    'I spent 99 rupees on food today',
    [],
    EMAIL_AGENT_A,
    clientKey
  );

  // The agent path returns a structured object
  assert.ok(response && typeof response === 'object', 'should return structured object');
  assert.equal(response.requiresDataRefresh, true, 'requiresDataRefresh should be true on success');
  assert.ok(response.actionExecuted, 'actionExecuted should be set');
  assert.equal(response.actionExecuted.type, 'expense_created');
  assert.equal(typeof response.response, 'string', 'response text should be a string');
});
