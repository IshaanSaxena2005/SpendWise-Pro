/**
 * aiAgentSearch.test.js
 *
 * Phase C: Transaction Search + Category-Wise Financial Analysis
 *
 * Tests for transactionSearchService.js and its integration with
 * aiChatService.js and the Gemini search_transactions tool.
 *
 * All tests run against the real local test database.
 * Gemini is mocked — no actual API calls are made.
 *
 * Run from Backend dir:
 *   node --test tests/aiAgentSearch.test.js
 */

'use strict';

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const pool = require('../config/db');
const { ensureCategory } = require('./helpers/ensureCategory');

// ── Mock Gemini: return search_transactions function call ─────────────────────
const geminiService = require('../services/geminiService');

let _mockFunctionCall = null; // set to { name: 'search_transactions', args: {...} } to trigger tool path
let _mockConfirmText = null;  // text Gemini returns in Turn 2

geminiService.hasGeminiApiKey = () => true;

geminiService.generateContent = async ({ contents }) => {
  const hasFunctionResponse = Array.isArray(contents) &&
    contents.some(c =>
      Array.isArray(c.parts) &&
      c.parts.some(p => p.functionResponse)
    );

  if (hasFunctionResponse) {
    // Turn 2 — natural-language confirmation
    const frPart = contents.flatMap(c => c.parts || []).find(p => p.functionResponse);
    const resp = frPart?.functionResponse?.response;
    const confirmText =
      _mockConfirmText ||
      (resp?.success
        ? resp.message || 'Here are your transaction results.'
        : `No results found. ${resp?.message || ''}`);

    return {
      ok: true,
      text: confirmText,
      json: null,
      parts: [{ text: confirmText }],
      functionCalls: null,
      durationMs: 2,
    };
  }

  // Turn 1 — return function call if one is configured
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

  // Default: plain text (no tool call)
  return {
    ok: true,
    text: '{"answer":"Mocked answer","confidence":90,"category":"general"}',
    json: { answer: 'Mocked answer', confidence: 90, category: 'general' },
    parts: [{ text: '{"answer":"Mocked answer","confidence":90,"category":"general"}' }],
    functionCalls: null,
    durationMs: 2,
  };
};

// ── Import the services under test ───────────────────────────────────────────
const {
  executeSearchAndAnalysis,
  validateAndNormalizeParams,
  searchTransactions,
  computeFinancialAnalysis,
  isValidDateString,
} = require('../services/transactionSearchService');
const { handleAIChat, isTransactionSearchIntent } = require('../services/aiChatService');

// ── Test Fixtures ─────────────────────────────────────────────────────────────
const TS = Date.now();
const EMAIL_SEARCH_A = `search_a_${TS}@test.com`;
const EMAIL_SEARCH_B = `search_b_${TS}@test.com`;

let userA = null;
let userB = null;
let catFood = null;
let catFuel = null;
let catTravel = null;
let catSalary = null;

const LAST_MONTH = (() => {
  const d = new Date();
  d.setMonth(d.getMonth() - 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-05`;
})();

const THIS_MONTH = (() => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-10`;
})();

before(async () => {
  // Ensure idempotency table exists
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

  const mk = async (email) => {
    const [u] = await pool.query(
      `INSERT INTO users (full_name, email, password_hash, is_verified, auth_provider, has_local_password)
       VALUES (?, ?, 'x', TRUE, 'email', TRUE)`,
      [email, email]
    );
    return u.insertId;
  };

  userA = await mk(EMAIL_SEARCH_A);
  userB = await mk(EMAIL_SEARCH_B);

  catFood   = await ensureCategory(userA, 'Food');
  catFuel   = await ensureCategory(userA, 'Fuel');
  catTravel = await ensureCategory(userA, 'Travel');
  catSalary = await ensureCategory(userA, 'Salary');

  // Insert test expenses for userA
  const insertExpense = async (userId, categoryId, amount, date, note, type = 'expense') => {
    const [r] = await pool.query(
      `INSERT INTO expenses (user_id, category_id, amount, expense_date, note, transaction_type)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [userId, categoryId, amount, date, note, type]
    );
    return r.insertId;
  };

  // Food expenses
  await insertExpense(userA, catFood, 350, THIS_MONTH, 'Swiggy order');
  await insertExpense(userA, catFood, 200, THIS_MONTH, 'Restaurant dinner');
  await insertExpense(userA, catFood, 480, LAST_MONTH, 'Grocery store');

  // Fuel expenses
  await insertExpense(userA, catFuel, 1200, THIS_MONTH, 'Petrol bhara');
  await insertExpense(userA, catFuel, 800, LAST_MONTH, 'Petrol last month');

  // Travel expense
  await insertExpense(userA, catTravel, 3500, THIS_MONTH, 'Flight ticket');

  // Salary income for userA
  await insertExpense(userA, catSalary, 50000, THIS_MONTH, 'Monthly salary', 'income');

  // userB has separate food expense — must never appear for userA queries
  const catFoodB = await ensureCategory(userB, 'Food');
  await insertExpense(userB, catFoodB, 999999, THIS_MONTH, 'userB secret food');
});

after(async () => {
  await pool.query('DELETE FROM expenses WHERE user_id IN (?, ?)', [userA, userB]);
  await pool.query('DELETE FROM expense_idempotency_keys WHERE user_id IN (?, ?)', [userA, userB]);
  await pool.query('DELETE FROM categories WHERE user_id IN (?, ?)', [userA, userB]);
  await pool.query('DELETE FROM users WHERE id IN (?, ?)', [userA, userB]);
  await pool.end();
});

// Reset Gemini mock before each test
const { beforeEach } = require('node:test');
beforeEach(() => {
  _mockFunctionCall = null;
  _mockConfirmText = null;
});

// ─────────────────────────────────────────────────────────────────────────────
// S1. Search All Transactions (no filters)
// ─────────────────────────────────────────────────────────────────────────────
describe('Phase C – Transaction Search & Financial Analysis', () => {

  test('S1. search all returns all userA transactions', async () => {
    const result = await executeSearchAndAnalysis(userA, {});
    assert.equal(result.success, true, 'should succeed');
    assert.ok(result.pagination.total_count >= 7, `expected >=7 transactions, got ${result.pagination.total_count}`);
    // userB's expense must not appear
    for (const t of result.transactions) {
      assert.notEqual(Number(t.amount), 999999, 'userB expense must not appear in userA results');
    }
  });

  // S2. Category filter
  test('S2. filter by category name (Food)', async () => {
    const result = await executeSearchAndAnalysis(userA, { category_name: 'Food' });
    assert.equal(result.success, true);
    assert.ok(result.pagination.total_count >= 3, `expected >=3 Food transactions`);
    for (const t of result.transactions) {
      assert.equal(t.category_name.toLowerCase(), 'food', 'all results must be Food category');
    }
    // Analysis should reflect Food totals only
    assert.ok(result.analysis.total_expense > 0, 'Food expense total should be positive');
  });

  // S3. Date range filter
  test('S3. filter by date range returns only within range', async () => {
    const start = THIS_MONTH.slice(0, 8) + '01';
    const end   = THIS_MONTH.slice(0, 8) + '28';
    const result = await executeSearchAndAnalysis(userA, { start_date: start, end_date: end });
    assert.equal(result.success, true);
    for (const t of result.transactions) {
      assert.ok(t.expense_date >= start, `date ${t.expense_date} must be >= ${start}`);
      assert.ok(t.expense_date <= end, `date ${t.expense_date} must be <= ${end}`);
    }
  });

  // S4. Amount range filter
  test('S4. min_amount / max_amount filter', async () => {
    const result = await executeSearchAndAnalysis(userA, { min_amount: 300, max_amount: 1500 });
    assert.equal(result.success, true);
    for (const t of result.transactions) {
      assert.ok(Number(t.amount) >= 300, `amount ${t.amount} must be >= 300`);
      assert.ok(Number(t.amount) <= 1500, `amount ${t.amount} must be <= 1500`);
    }
  });

  // S5. Transaction type filter — expense only
  test('S5. transaction_type=expense excludes income', async () => {
    const result = await executeSearchAndAnalysis(userA, { transaction_type: 'expense' });
    assert.equal(result.success, true);
    for (const t of result.transactions) {
      assert.equal(t.transaction_type, 'expense');
    }
    // The salary (50000 income) must not appear
    const amounts = result.transactions.map(t => Number(t.amount));
    assert.ok(!amounts.includes(50000), 'salary income must not appear in expense-only results');
  });

  // S6. Transaction type filter — income only
  test('S6. transaction_type=income returns only income', async () => {
    const result = await executeSearchAndAnalysis(userA, { transaction_type: 'income' });
    assert.equal(result.success, true);
    for (const t of result.transactions) {
      assert.equal(t.transaction_type, 'income');
    }
    // Salary must appear
    const amounts = result.transactions.map(t => Number(t.amount));
    assert.ok(amounts.includes(50000), 'salary must appear in income-only results');
  });

  // S7. Keyword/description search
  test('S7. search_query keyword matches description (petrol)', async () => {
    const result = await executeSearchAndAnalysis(userA, { search_query: 'petrol' });
    assert.equal(result.success, true);
    assert.ok(result.pagination.total_count >= 1, 'should find petrol transactions');
    for (const t of result.transactions) {
      assert.ok(
        t.description.toLowerCase().includes('petrol'),
        `description "${t.description}" must contain "petrol"`
      );
    }
  });

  // S8. Category aggregation totals computed in SQL
  test('S8. category breakdown totals are computed in SQL, not invented', async () => {
    const result = await executeSearchAndAnalysis(userA, { transaction_type: 'expense' });
    assert.equal(result.success, true);
    const breakdown = result.analysis.category_breakdown;
    assert.ok(Array.isArray(breakdown) && breakdown.length > 0, 'breakdown must be an array');

    // Cross-check Food total
    const foodRow = breakdown.find(c => c.category_name.toLowerCase() === 'food');
    assert.ok(foodRow, 'Food must appear in breakdown');
    // Food: 350 + 200 + 480 = 1030
    assert.ok(Math.abs(foodRow.total_amount - 1030) < 0.01, `Food total ${foodRow.total_amount} ≠ 1030`);

    // Fuel total: 1200 + 800 = 2000
    const fuelRow = breakdown.find(c => c.category_name.toLowerCase() === 'fuel');
    assert.ok(fuelRow, 'Fuel must appear in breakdown');
    assert.ok(Math.abs(fuelRow.total_amount - 2000) < 0.01, `Fuel total ${fuelRow.total_amount} ≠ 2000`);
  });

  // S9. Highest spending category
  test('S9. highest_spending_category identifies the top expense category', async () => {
    const result = await executeSearchAndAnalysis(userA, { transaction_type: 'expense' });
    assert.equal(result.success, true);
    const highest = result.analysis.highest_spending_category;
    assert.ok(highest, 'highest_spending_category must be set');
    assert.ok(typeof highest.category_name === 'string', 'must have category_name');
    // Travel (3500) is the highest single-entry expense category
    assert.equal(highest.category_name, 'Travel', `expected Travel as highest, got ${highest.category_name}`);
  });

  // S10. Lowest spending category
  test('S10. lowest_spending_category identifies the bottom expense category', async () => {
    const result = await executeSearchAndAnalysis(userA, { transaction_type: 'expense' });
    assert.equal(result.success, true);
    const lowest = result.analysis.lowest_spending_category;
    assert.ok(lowest, 'lowest_spending_category must be set');
    assert.ok(typeof lowest.category_name === 'string', 'must have category_name');
  });

  // S11. Monthly comparison
  test('S11. monthly_comparison groups by YYYY-MM and aggregates', async () => {
    const result = await executeSearchAndAnalysis(userA, {});
    assert.equal(result.success, true);
    const monthly = result.analysis.monthly_comparison;
    assert.ok(Array.isArray(monthly), 'monthly_comparison must be array');
    // Should have at least 2 months of data (this + last month)
    assert.ok(monthly.length >= 2, `expected >=2 months, got ${monthly.length}`);
    for (const m of monthly) {
      assert.match(m.month, /^\d{4}-\d{2}$/, `month "${m.month}" must be YYYY-MM`);
      assert.ok(typeof m.total_expense === 'number');
      assert.ok(typeof m.total_income === 'number');
    }
  });

  // S12. Empty results for nonexistent category
  test('S12. nonexistent category returns empty results with success:true', async () => {
    const result = await executeSearchAndAnalysis(userA, { category_name: 'NonExistentXYZ123' });
    assert.equal(result.success, true);
    assert.equal(result.pagination.total_count, 0, 'should return 0 results');
    assert.equal(result.transactions.length, 0);
  });

  // S13. Pagination
  test('S13. pagination: page 1 returns limit items; page 2 returns next set', async () => {
    // Page 1
    const page1 = await executeSearchAndAnalysis(userA, { page: 1, limit: 2 });
    assert.equal(page1.success, true);
    assert.ok(page1.transactions.length <= 2);
    assert.equal(page1.pagination.page, 1);
    assert.equal(page1.pagination.limit, 2);

    if (page1.pagination.total_count > 2) {
      // Page 2
      const page2 = await executeSearchAndAnalysis(userA, { page: 2, limit: 2 });
      assert.equal(page2.pagination.page, 2);
      // IDs on page 2 must differ from page 1
      const ids1 = new Set(page1.transactions.map(t => t.id));
      const ids2 = new Set(page2.transactions.map(t => t.id));
      for (const id of ids2) {
        assert.ok(!ids1.has(id), 'page 2 must not repeat page 1 rows');
      }
    }
  });

  // S14. Invalid date format
  test('S14. invalid start_date returns validation error', async () => {
    const result = await executeSearchAndAnalysis(userA, { start_date: '31-13-2026' });
    assert.equal(result.success, false);
    assert.ok(result.requiresClarification, 'should indicate clarification needed');
    assert.ok(result.message.toLowerCase().includes('invalid'), 'message should mention invalid');
  });

  // S15. Invalid amount
  test('S15. invalid min_amount returns validation error', async () => {
    const result = await executeSearchAndAnalysis(userA, { min_amount: -100 });
    assert.equal(result.success, false);
    assert.ok(result.requiresClarification);
  });

  // S16. Cross-user data isolation
  test('S16. userB data never appears in userA search results', async () => {
    const result = await executeSearchAndAnalysis(userA, {});
    assert.equal(result.success, true);
    for (const t of result.transactions) {
      assert.notEqual(Number(t.amount), 999999, 'userB secret expense must not appear for userA');
    }
    // Verify userB sees their own data
    const resultB = await executeSearchAndAnalysis(userB, {});
    assert.equal(resultB.success, true);
    const amountsB = resultB.transactions.map(t => Number(t.amount));
    assert.ok(amountsB.includes(999999), 'userB must see their own expense');
  });

  // S17. SQL injection prevention
  test('S17. SQL injection in search_query is escaped and returns empty/safe result', async () => {
    const maliciousInputs = [
      "'; DROP TABLE expenses; --",
      "\" OR 1=1 --",
      "1; SELECT * FROM users",
    ];
    for (const payload of maliciousInputs) {
      const result = await executeSearchAndAnalysis(userA, { search_query: payload });
      // Must not throw, must return a valid response
      assert.ok(typeof result.success === 'boolean', `should return success field for payload: ${payload}`);
      if (result.success) {
        // Any match would be from actual DB content — verify no cross-user leak
        for (const t of result.transactions) {
          assert.notEqual(Number(t.amount), 999999);
        }
      }
    }
    // Verify table still exists after injection attempts
    const [rows] = await pool.query('SELECT COUNT(*) AS c FROM expenses WHERE user_id = ?', [userA]);
    assert.ok(rows[0].c >= 7, 'expenses table must be intact after injection attempts');
  });

  // S18. Large result capping
  test('S18. limit is capped at 50 regardless of what Gemini requests', async () => {
    const result = await executeSearchAndAnalysis(userA, { limit: 10000 });
    assert.equal(result.success, true);
    assert.ok(result.pagination.limit <= 50, `limit must be capped at 50, got ${result.pagination.limit}`);
  });

  // S19. isValidDateString utility
  test('S19. isValidDateString validates edge cases correctly', () => {
    // Valid dates
    assert.equal(isValidDateString('2026-01-15'), true);
    assert.equal(isValidDateString('2024-02-29'), true, 'leap year should be valid');
    // Invalid
    assert.equal(isValidDateString('2026-13-01'), false, 'month 13 invalid');
    assert.equal(isValidDateString('2026-02-30'), false, 'Feb 30 invalid');
    assert.equal(isValidDateString('15-01-2026'), false, 'DD-MM-YYYY is invalid');
    assert.equal(isValidDateString(''), false);
    assert.equal(isValidDateString(null), false);
    assert.equal(isValidDateString(20260115), false, 'number is invalid');
  });

  // S20. Gemini tool call integration via handleAIChat
  test('S20. Gemini tool-call integration: search_transactions via handleAIChat', async () => {
    _mockFunctionCall = {
      name: 'search_transactions',
      args: { category_name: 'Fuel', transaction_type: 'expense' },
    };
    _mockConfirmText = 'Here are your Fuel expenses.';

    const result = await handleAIChat(userA, 'show my fuel expenses', [], EMAIL_SEARCH_A);

    // Should return structured object with actionExecuted
    assert.ok(result && typeof result === 'object', 'result must be an object');
    assert.ok(result.response, 'must have a response text');
    assert.equal(result.requiresDataRefresh, false, 'search must NOT trigger data refresh');
    assert.ok(result.actionExecuted, 'should have actionExecuted');
    assert.equal(result.actionExecuted.type, 'transaction_search');

    const data = result.actionExecuted.data;
    assert.ok(Array.isArray(data.transactions), 'must have transactions array');
    assert.ok(data.summary, 'must have summary');
    assert.ok(data.pagination, 'must have pagination');
  });

  // Bonus: romanised-Hindi query through intent detection
  test('B1. isTransactionSearchIntent correctly detects explicit search queries', () => {
    // Should match
    assert.equal(isTransactionSearchIntent('show me my food expenses'), true, 'explicit show food expenses');
    assert.equal(isTransactionSearchIntent('list my transactions'), true, 'list transactions');
    assert.equal(isTransactionSearchIntent('show my expense history'), true, 'expense history');
    assert.equal(isTransactionSearchIntent('expenses above 500'), true, 'amount filter');
    assert.equal(isTransactionSearchIntent('show petrol expenses'), true, 'category filter petrol');
    assert.equal(isTransactionSearchIntent('highest spending category'), true, 'highest category');

    // Should NOT match (rule engine owns these)
    assert.equal(isTransactionSearchIntent('analyse my last month spending'), false, 'analysis query → rule engine');
    assert.equal(isTransactionSearchIntent('how can i reduce my spending'), false, 'reduce spending → rule engine');
    assert.equal(isTransactionSearchIntent('decrease my expenses to 20000'), false, 'decrease to → rule engine');
    assert.equal(isTransactionSearchIntent('I want to reduce to 15000'), false, 'reduce to → rule engine');
  });

  // Romanised-Hindi keyword search
  test('B2. Hindi/romanised-Hindi category filter via search query', async () => {
    const result = await executeSearchAndAnalysis(userA, { search_query: 'swiggy' });
    assert.equal(result.success, true);
    // Should find the Swiggy order
    assert.ok(result.pagination.total_count >= 1, 'should find swiggy transaction');
    for (const t of result.transactions) {
      assert.ok(
        t.description.toLowerCase().includes('swiggy'),
        `transaction "${t.description}" should include swiggy`
      );
    }
  });
});
