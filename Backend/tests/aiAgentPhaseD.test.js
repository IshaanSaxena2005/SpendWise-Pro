const path = require('node:path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const pool = require('../config/db');
const { DEMO_EMAIL } = require('../config/constants');
const {
  identifyTransaction,
  executeEditTransaction,
} = require('../services/transactionEditService');
const {
  prepareDeleteTransaction,
  executeConfirmDelete,
  pendingDeletions,
} = require('../services/transactionDeleteService');
const {
  searchRecurringTransactions,
  executeEditRecurringTransaction,
  executeToggleRecurringTransaction,
} = require('../services/recurringManagementService');
const {
  isTransactionMutationIntent,
} = require('../services/aiChatService');

describe('Phase D: Transaction Edit, Safe Delete & Recurring Management', () => {
  const userA = 999101;
  const userB = 999102;
  const userAEmail = 'user_phased_test@example.com';
  const demoEmail = DEMO_EMAIL;

  beforeEach(() => {
    pendingDeletions.clear();
  });

  // ── 1. Transaction Identification & Resolution ────────────────────────────
  describe('1. Transaction Identification & Ambiguity', () => {
    it('finds transaction by explicit ID scoped to user', async () => {
      // Mock pool.query
      const originalQuery = pool.query;
      pool.query = async (sql, params) => {
        if (sql.includes('SELECT e.id') && sql.includes('e.id = ? AND e.user_id = ?')) {
          assert.equal(params[0], 55);
          assert.equal(params[1], userA);
          return [[{
            id: 55,
            user_id: userA,
            category_id: 1,
            category_name: 'Food',
            amount: 500.00,
            transaction_type: 'expense',
            expense_date: '2026-11-28',
            note: 'Pizza dinner',
            created_at: new Date(),
          }]];
        }
        return originalQuery.call(pool, sql, params);
      };

      try {
        const result = await identifyTransaction(userA, { transaction_id: 55 });
        assert.equal(result.status, 'found');
        assert.equal(result.transaction.id, 55);
        assert.equal(result.transaction.amount, 500);
        assert.equal(result.transaction.description, 'Pizza dinner');
      } finally {
        pool.query = originalQuery;
      }
    });

    it('rejects cross-user transaction access: userB cannot see userA transaction', async () => {
      const originalQuery = pool.query;
      pool.query = async (sql, params) => {
        if (sql.includes('SELECT e.id') && sql.includes('e.id = ? AND e.user_id = ?')) {
          // userB querying transaction 55 belonging to userA
          if (params[1] === userB) return [[]];
        }
        return originalQuery.call(pool, sql, params);
      };

      try {
        const result = await identifyTransaction(userB, { transaction_id: 55 });
        assert.equal(result.status, 'not_found');
        assert.match(result.message, /not found or does not belong to you/i);
      } finally {
        pool.query = originalQuery;
      }
    });

    it('finds latest transaction using relative_descriptor="last"', async () => {
      const originalQuery = pool.query;
      pool.query = async (sql, params) => {
        if (sql.includes('LIMIT 1') && (sql.includes('ORDER BY e.expense_date DESC') || sql.includes('ORDER BY e.expense_date'))) {
          assert.equal(params[0], userA);
          return [[{
            id: 88,
            user_id: userA,
            category_id: 2,
            category_name: 'Fuel',
            amount: 300.00,
            transaction_type: 'expense',
            expense_date: '2026-11-29',
            note: 'Petrol',
            created_at: new Date(),
          }]];
        }
        return originalQuery.call(pool, sql, params);
      };

      try {
        const result = await identifyTransaction(userA, { relative_descriptor: 'last' });
        assert.equal(result.status, 'found');
        assert.equal(result.transaction.id, 88);
        assert.equal(result.transaction.description, 'Petrol');
      } finally {
        pool.query = originalQuery;
      }
    });

    it('returns ambiguous status when multiple transactions match criteria', async () => {
      const originalQuery = pool.query;
      pool.query = async (sql, params) => {
        if (sql.includes('SELECT e.id') && sql.includes('LIMIT 5')) {
          return [[
            { id: 10, amount: 500, category_name: 'Food', note: 'Lunch', expense_date: '2026-11-20', transaction_type: 'expense' },
            { id: 12, amount: 500, category_name: 'Food', note: 'Dinner', expense_date: '2026-11-22', transaction_type: 'expense' },
          ]];
        }
        return originalQuery.call(pool, sql, params);
      };

      try {
        const result = await identifyTransaction(userA, { amount: 500, category_name: 'Food' });
        assert.equal(result.status, 'ambiguous');
        assert.equal(result.matches.length, 2);
        assert.match(result.message, /Found 2 matching transactions/i);
      } finally {
        pool.query = originalQuery;
      }
    });
  });

  // ── 2. Edit Transactions ──────────────────────────────────────────────────
  describe('2. Edit Transactions', () => {
    it('successfully edits transaction amount and category while preserving others', async () => {
      const originalQuery = pool.query;
      let updateExecuted = false;

      pool.query = async (sql, params) => {
        // Identification query
        if (sql.includes('SELECT e.id') && sql.includes('e.id = ? AND e.user_id = ?')) {
          return [[{
            id: 42,
            user_id: userA,
            category_id: 1,
            category_name: 'Food',
            amount: 500.00,
            transaction_type: 'expense',
            expense_date: '2026-11-28',
            note: 'Pizza dinner',
            created_at: new Date(),
          }]];
        }
        // Category resolution
        if (sql.includes('SELECT id, name FROM categories WHERE user_id = ?')) {
          return [[{ id: 3, name: 'Travel' }]];
        }
        // Update query
        if (sql.includes('UPDATE expenses SET')) {
          updateExecuted = true;
          assert.match(sql, /amount = \?, category_id = \?/);
          assert.equal(params[0], 600);
          assert.equal(params[1], 3);
          assert.equal(params[2], 42); // id
          assert.equal(params[3], userA); // user_id
          return [{ affectedRows: 1 }];
        }
        // Notifications/learning/etc
        if (sql.includes('SELECT') || sql.includes('INSERT')) {
          return [[]];
        }
        return [{ affectedRows: 0 }];
      };

      try {
        const result = await executeEditTransaction(userA, userAEmail, {
          transaction_id: 42,
          new_amount: 600,
          new_category_name: 'Travel',
        });

        assert.equal(result.success, true);
        assert.equal(updateExecuted, true);
        assert.equal(result.transaction.amount, 600);
        assert.equal(result.transaction.category_name, 'Travel');
        assert.equal(result.transaction.description, 'Pizza dinner'); // preserved
        assert.equal(result.transaction.expense_date, '2026-11-28'); // preserved
      } finally {
        pool.query = originalQuery;
      }
    });

    it('blocks demo account from editing transactions', async () => {
      const result = await executeEditTransaction(userA, demoEmail, {
        transaction_id: 42,
        new_amount: 600,
      });

      assert.equal(result.success, false);
      assert.match(result.message, /demo mode is read-only/i);
    });

    it('rejects invalid or negative amounts in edit', async () => {
      const originalQuery = pool.query;
      pool.query = async (sql, params) => {
        if (sql.includes('SELECT e.id') && sql.includes('e.id = ? AND e.user_id = ?')) {
          return [[{
            id: 42,
            user_id: userA,
            category_id: 1,
            category_name: 'Food',
            amount: 500.00,
            transaction_type: 'expense',
            expense_date: '2026-11-28',
            note: 'Pizza dinner',
          }]];
        }
        return originalQuery.call(pool, sql, params);
      };

      try {
        const result = await executeEditTransaction(userA, userAEmail, {
          transaction_id: 42,
          new_amount: -100,
        });

        assert.equal(result.success, false);
        assert.match(result.message, /positive number/i);
      } finally {
        pool.query = originalQuery;
      }
    });
  });

  // ── 3. Delete Transactions with Safe Confirmation ─────────────────────────
  describe('3. Delete Transactions & Confirmation Flow', () => {
    it('prepareDeleteTransaction returns confirmation requirement and token without deleting', async () => {
      const originalQuery = pool.query;
      let deleteCalled = false;

      pool.query = async (sql, params) => {
        if (sql.includes('DELETE FROM expenses')) {
          deleteCalled = true;
        }
        if (sql.includes('SELECT e.id') && sql.includes('e.id = ? AND e.user_id = ?')) {
          return [[{
            id: 77,
            user_id: userA,
            category_id: 1,
            category_name: 'Food',
            amount: 500.00,
            transaction_type: 'expense',
            expense_date: '2026-11-28',
            note: 'Pizza dinner',
          }]];
        }
        return originalQuery.call(pool, sql, params);
      };

      try {
        const result = await prepareDeleteTransaction(userA, userAEmail, { transaction_id: 77 });
        assert.equal(result.success, true);
        assert.equal(result.requires_confirmation, true);
        assert.ok(result.confirm_token);
        assert.equal(deleteCalled, false);
        assert.match(result.message, /Are you sure you want to delete/i);
      } finally {
        pool.query = originalQuery;
      }
    });

    it('executeConfirmDelete executes deletion when valid confirmation token is provided', async () => {
      const originalQuery = pool.query;
      let deleteExecuted = false;

      pool.query = async (sql, params) => {
        if (sql.includes('DELETE FROM expenses WHERE id = ? AND user_id = ?')) {
          deleteExecuted = true;
          assert.equal(params[0], 77);
          assert.equal(params[1], userA);
          return [{ affectedRows: 1 }];
        }
        if (sql.includes('DELETE FROM notifications')) {
          return [{ affectedRows: 0 }];
        }
        return originalQuery.call(pool, sql, params);
      };

      // Set up pending token
      pendingDeletions.set('valid-token-123', {
        userId: userA,
        transactionId: 77,
        transaction: { id: 77, amount: 500, category_name: 'Food', description: 'Pizza dinner' },
        expiresAt: Date.now() + 60000,
      });

      try {
        const result = await executeConfirmDelete(userA, userAEmail, { confirm_token: 'valid-token-123' });
        assert.equal(result.success, true);
        assert.equal(result.deleted, true);
        assert.equal(deleteExecuted, true);
        assert.equal(pendingDeletions.has('valid-token-123'), false); // single use
      } finally {
        pool.query = originalQuery;
      }
    });

    it('executeConfirmDelete rejects expired or already processed confirmation token', async () => {
      const result = await executeConfirmDelete(userA, userAEmail, { confirm_token: 'already-used-or-nonexistent' });
      assert.equal(result.success, false);
      assert.match(result.message, /expired or already processed/i);
    });

    it('executeConfirmDelete prevents cross-user token hijacking', async () => {
      pendingDeletions.set('userA-token', {
        userId: userA,
        transactionId: 77,
        transaction: { id: 77, amount: 500 },
        expiresAt: Date.now() + 60000,
      });

      // userB tries to use userA's confirmation token
      const result = await executeConfirmDelete(userB, 'userb@example.com', { confirm_token: 'userA-token' });
      assert.equal(result.success, false);
      assert.match(result.message, /unauthorized/i);
    });
  });

  // ── 4. Recurring Transaction Management ───────────────────────────────────
  describe('4. Recurring Transaction Management', () => {
    it('searchRecurringTransactions retrieves actual recurring records scoped by user_id', async () => {
      const originalQuery = pool.query;
      pool.query = async (sql, params) => {
        if (sql.includes('FROM recurring_transactions rt')) {
          assert.equal(params[0], userA);
          return [[{
            id: 5,
            user_id: userA,
            type: 'expense',
            amount: 649.00,
            category_id: 5,
            category_name: 'Entertainment',
            note: 'Netflix',
            frequency: 'monthly',
            start_date: '2026-01-01',
            end_date: null,
            next_execution_date: '2026-12-01',
            never_ends: 1,
            is_active: 1,
            created_at: new Date(),
          }]];
        }
        return originalQuery.call(pool, sql, params);
      };

      try {
        const result = await searchRecurringTransactions(userA, { status: 'active' });
        assert.equal(result.success, true);
        assert.equal(result.total_count, 1);
        assert.equal(result.recurring_transactions[0].description, 'Netflix');
        assert.equal(result.recurring_transactions[0].amount, 649);
      } finally {
        pool.query = originalQuery;
      }
    });

    it('executeToggleRecurringTransaction disables a recurring schedule', async () => {
      const originalQuery = pool.query;
      let updatedStatus = null;

      pool.query = async (sql, params) => {
        if (sql.includes('FROM recurring_transactions rt') && sql.includes('rt.id = ? AND rt.user_id = ?')) {
          return [[{
            id: 5,
            user_id: userA,
            amount: 649.00,
            note: 'Netflix',
            frequency: 'monthly',
            is_active: 1,
          }]];
        }
        if (sql.includes('UPDATE recurring_transactions SET is_active = ?') || sql.includes('UPDATE recurring_transactions\n     SET is_active = ?')) {
          updatedStatus = params[0];
          assert.equal(params[1], 5);
          assert.equal(params[2], userA);
          return [{ affectedRows: 1 }];
        }
        return originalQuery.call(pool, sql, params);
      };

      try {
        const result = await executeToggleRecurringTransaction(userA, userAEmail, {
          recurring_id: 5,
          enable: false,
        });

        assert.equal(result.success, true);
        assert.equal(updatedStatus, 0); // disabled
        assert.match(result.message, /disabled recurring schedule/i);
      } finally {
        pool.query = originalQuery;
      }
    });

    it('executeEditRecurringTransaction safely updates recurring schedule amount and cadence', async () => {
      const originalQuery = pool.query;
      let updatedAmount = null;

      pool.query = async (sql, params) => {
        if (sql.includes('FROM recurring_transactions rt') && sql.includes('rt.id = ? AND rt.user_id = ?')) {
          return [[{
            id: 15,
            user_id: userA,
            amount: 12000.00,
            note: 'House Rent',
            frequency: 'monthly',
            is_active: 1,
            start_date: '2026-01-01',
            end_date: null,
          }]];
        }
        if (sql.includes('UPDATE recurring_transactions SET amount = ?') || sql.includes('UPDATE recurring_transactions\n     SET amount = ?')) {
          updatedAmount = params[0];
          assert.equal(params[params.length - 2], 15);
          assert.equal(params[params.length - 1], userA);
          return [{ affectedRows: 1 }];
        }
        if (sql.includes('SELECT expense_date FROM expenses')) {
          return [[]];
        }
        return originalQuery.call(pool, sql, params);
      };

      try {
        const result = await executeEditRecurringTransaction(userA, userAEmail, {
          recurring_id: 15,
          new_amount: 15000,
        });

        assert.equal(result.success, true);
        assert.equal(updatedAmount, 15000);
        assert.match(result.message, /15000/);
      } finally {
        pool.query = originalQuery;
      }
    });
  });

  // ── 5. Intent Routing ─────────────────────────────────────────────────────
  describe('5. Intent Routing', () => {
    it('accurately identifies mutation queries', () => {
      assert.equal(isTransactionMutationIntent('change my 500 food expense to 600'), true);
      assert.equal(isTransactionMutationIntent("change yesterday's petrol category to Travel"), true);
      assert.equal(isTransactionMutationIntent('update my last transaction note'), true);
      assert.equal(isTransactionMutationIntent('delete my 500 pizza expense'), true);
      assert.equal(isTransactionMutationIntent('delete the transaction I just added'), true);
      assert.equal(isTransactionMutationIntent('show my recurring expenses'), true);
      assert.equal(isTransactionMutationIntent('disable my Netflix subscription'), true);
      assert.equal(isTransactionMutationIntent('update my monthly rent amount to 15000'), true);
    });

    it('does not false positive on general advice or greetings', () => {
      assert.equal(isTransactionMutationIntent('hello spendwise'), false);
      assert.equal(isTransactionMutationIntent('how can I save more money'), false);
    });
  });

  after(async () => {
    await pool.end();
  });
});
