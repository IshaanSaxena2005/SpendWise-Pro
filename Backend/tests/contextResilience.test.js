/**
 * Partial financial-context resilience tests (Phase 5).
 *
 * buildFinancialContext() used to be a flat sequence of awaits: the FIRST
 * failing query discarded every section that had already been retrieved and
 * threw, so one broken optional query (e.g. the financial_health table being
 * absent) cost the user their entire financial context — and, before the
 * outer catch existed, the whole general-chat answer.
 *
 * These tests inject a failure into ONE section and verify:
 *   - the context still builds (no throw)
 *   - every successful section keeps its real values (nothing discarded)
 *   - the failed section is `null` (never a fabricated 0/[] that would look
 *     like real data)
 *   - the failed section is named in `contextFailures`
 *   - the general path still works with a fully-failed context (outer catch)
 *
 * Run with:  cd Backend && node --test tests/contextResilience.test.js
 */
const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');

require('dotenv').config();
const pool = require('../config/db');
const { buildFinancialContext } = require('../services/aiChatService');
const { ensureCategory } = require('./helpers/ensureCategory');

const EMAIL = `ctx_resilience_${Date.now()}@example.com`;
let userId = null;
let foodId = null;

const realQuery = pool.query.bind(pool);

before(async () => {
  const [u] = await realQuery(
    `INSERT INTO users (full_name, email, password_hash, is_verified, auth_provider, has_local_password)
     VALUES (?, ?, 'x', TRUE, 'email', TRUE)`,
    ['Ctx Resilience', EMAIL]
  );
  userId = u.insertId;
  foodId = await ensureCategory(userId, 'Food');
  const salaryId = await ensureCategory(userId, 'Salary'); // excluded from spending sums

  await realQuery(
    `INSERT INTO expenses (user_id, category_id, amount, expense_date, note, transaction_type)
     VALUES (?, ?, 640, CURDATE(), 'ResilienceFood', 'expense')`,
    [userId, foodId]
  );
  await realQuery(
    `INSERT INTO expenses (user_id, category_id, amount, expense_date, note, transaction_type)
     VALUES (?, ?, 50000, DATE_FORMAT(CURDATE(), '%Y-%m-03'), 'ResilienceSalary', 'income')`,
    [userId, salaryId]
  );
});

afterEach(() => {
  pool.query = realQuery;
});

after(async () => {
  if (userId) {
    await realQuery('DELETE FROM expenses WHERE user_id = ?', [userId]);
    await realQuery('DELETE FROM categories WHERE user_id = ?', [userId]);
    await realQuery('DELETE FROM users WHERE id = ?', [userId]);
  }
  await pool.end();
});

/** Make exactly the SQL matching `failMatcher` throw; everything else passes. */
function failSection(failMatcher) {
  pool.query = async (sql, params) => {
    if (typeof sql === 'string' && failMatcher.test(sql)) {
      const err = new Error(`injected failure for: ${sql.slice(0, 60).replace(/\s+/g, ' ')}`);
      err.code = 'ER_UNKNOWN_TABLE';
      throw err;
    }
    return realQuery(sql, params);
  };
}

test('P1. a failing optional section does not discard the rest of the context', async () => {
  // financial_health is the most optional section (a nullable score).
  failSection(/FROM\s+financial_health/i);

  let ctx;
  try {
    ctx = await buildFinancialContext(userId);
  } catch (err) {
    assert.fail(`buildFinancialContext must not throw when one section fails: ${err.message}`);
  }

  // Preserved: every successful section keeps its REAL values.
  assert.equal(ctx.thisMonthSpending, 640, 'this-month spending must survive');
  assert.equal(ctx.thisMonthIncome, 50000, 'income must survive');
  assert.equal(ctx.thisMonthSavings, 50000 - 640, 'savings derived from known inputs must survive');
  assert.ok(
    ctx.topCategories.some((c) => c.category === 'Food' && c.amount === 640),
    'top categories must survive'
  );
  assert.ok(
    ctx.recentTransactions.some((t) => t.title === 'ResilienceFood'),
    'recent transactions (the note mapping) must survive'
  );
  assert.equal(typeof ctx.transactionCount, 'number');

  // Honest failure: null, not a fabricated value, and named.
  assert.equal(ctx.healthScore, null, 'a failed section must be null, never a made-up score');
  assert.deepEqual(ctx.contextFailures, ['healthScore'], 'the failed section must be named');
});

test('P2. a failing spending query yields null (not 0) and never fabricates savings', async () => {
  failSection(/COALESCE\(SUM\(e\.amount\), 0\) AS total\s+FROM expenses e\s+JOIN categories c/is);

  const ctx = await buildFinancialContext(userId);

  // Two spending queries (this month + last month) both match — both are null.
  assert.equal(ctx.thisMonthSpending, null, 'failed spending must be null, not 0');
  assert.equal(
    ctx.thisMonthSavings,
    null,
    'savings must NOT be computed from a partial pair (that would fabricate a number)'
  );
  // Income query has no JOIN categories, so it still succeeded.
  assert.equal(ctx.thisMonthIncome, 50000, 'unrelated sections keep their values');
  assert.ok(ctx.contextFailures.includes('thisMonthSpending'));
  assert.ok(ctx.contextFailures.includes('lastMonthSpending'));
  assert.ok(!ctx.contextFailures.includes('thisMonthIncome'));
});

test('P3. every section failing still returns an object (general path has context to fall back on)', async () => {
  failSection(/./); // everything fails

  let ctx;
  try {
    ctx = await buildFinancialContext(userId);
  } catch (err) {
    assert.fail(`must return a context shell, not throw: ${err.message}`);
  }

  assert.ok(ctx && typeof ctx === 'object');
  assert.equal(ctx.thisMonthSpending, null);
  assert.equal(ctx.topCategories, null);
  assert.equal(ctx.budgets, null);
  assert.ok(ctx.contextFailures.length > 0);
  // Non-query fields are still honest constants.
  assert.match(ctx.today, /^\d{4}-\d{2}-\d{2}$/);
});

test('P4. the happy path reports no failures and no nulls', async () => {
  const ctx = await buildFinancialContext(userId);

  assert.deepEqual(ctx.contextFailures, [], 'no section should fail normally');
  assert.equal(typeof ctx.thisMonthSpending, 'number');
  assert.equal(typeof ctx.transactionCount, 'number');
  assert.ok(Array.isArray(ctx.topCategories));
  assert.ok(Array.isArray(ctx.budgets));
  assert.ok(Array.isArray(ctx.recentTransactions));
});
