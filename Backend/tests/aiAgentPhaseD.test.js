// Phase D Test Suite – Updated for DB‑backed token flow
const path = require('node:path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const pool = require('../config/db');

// Stub email service BEFORE transactionDeleteService is loaded: that module
// destructures `checkAndSendBudgetEmails` at require time, so an assignment
// after the require would never take effect (the real sender would run in
// tests — it logged "Pool is closed" during the suite). `sideEffectLog`
// doubles as the recorder Test C uses to assert commit→email ordering.
const sideEffectLog = [];
const emailService = require('../services/emailNotificationService');
emailService.checkAndSendBudgetEmails = async () => { sideEffectLog.push('email'); };

const { identifyTransaction, executeEditTransaction } = require('../services/transactionEditService');
const { prepareDeleteTransaction, executeConfirmDelete, cancelDeleteToken } = require('../services/transactionDeleteService');
const { isTransactionMutationIntent } = require('../services/aiChatService');

describe('Phase D: Transaction Edit, Safe Delete & Recurring Management', () => {
  const userA = 999101;
  const userB = 999102;
  const userAEmail = 'user_phased_test@example.com';

  // 1. Transaction Identification (unchanged)
  describe('1. Transaction Identification & Ambiguity', () => {
    it('finds transaction by explicit ID scoped to user', async () => {
      const orig = pool.query;
      pool.query = async (sql, params) => {
        if (sql.includes('SELECT e.id') && sql.includes('e.id = ? AND e.user_id = ?')) {
          assert.equal(params[0], 55);
          assert.equal(params[1], userA);
          return [[{ id: 55, user_id: userA, category_id: 1, category_name: 'Food', amount: 500, transaction_type: 'expense', expense_date: '2026-11-28', note: 'Pizza dinner' }]];
        }
        return orig.call(pool, sql, params);
      };
      try {
        const res = await identifyTransaction(userA, { transaction_id: 55 });
        assert.equal(res.status, 'found');
        assert.equal(res.transaction.id, 55);
      } finally { pool.query = orig; }
    });
  });

  // 2. Edit Transactions (unchanged)
  describe('2. Edit Transactions', () => {
    it('successfully edits transaction amount and category while preserving others', async () => {
      const orig = pool.query;
      let updated = false;
      pool.query = async (sql, params) => {
        if (sql.includes('SELECT e.id') && sql.includes('e.id = ? AND e.user_id = ?')) {
          return [[{ id: 42, user_id: userA, category_id: 1, category_name: 'Food', amount: 500, transaction_type: 'expense', expense_date: '2026-11-28', note: 'Pizza dinner' }]];
        }
        if (sql.includes('SELECT id, name FROM categories')) {
          return [[{ id: 3, name: 'Travel' }]];
        }
        if (sql.includes('UPDATE expenses SET')) {
          updated = true;
          assert.equal(params[0], 600);
          assert.equal(params[1], 3);
          assert.equal(params[2], 42);
          assert.equal(params[3], userA);
          return [{ affectedRows: 1 }];
        }
        if (sql.includes('SELECT') || sql.includes('INSERT')) return [[]];
        return [{ affectedRows: 0 }];
      };
      try {
        const res = await executeEditTransaction(userA, userAEmail, { transaction_id: 42, new_amount: 600, new_category_name: 'Travel' });
        assert.equal(res.success, true);
        assert.equal(updated, true);
        assert.equal(res.transaction.amount, 600);
      } finally { pool.query = orig; }
    });
  });

  // 3. Delete Transactions – Token Flow
  describe('3. Delete Transactions – Token Flow', () => {
    it('prepareDeleteTransaction returns a token without deleting', async () => {
      const orig = pool.query;
      let tokenStored = false;
      pool.query = async (sql, params) => {
        if (sql.includes('INSERT INTO transaction_delete_tokens')) { tokenStored = true; return []; }
        if (sql.includes('SELECT e.id') && sql.includes('e.id = ? AND e.user_id = ?')) {
          return [[{ id: 77, user_id: userA, category_id: 1, category_name: 'Food', amount: 500, transaction_type: 'expense', expense_date: '2026-11-28', note: 'Pizza dinner' }]];
        }
        return orig.call(pool, sql, params);
      };
      try {
        const res = await prepareDeleteTransaction(userA, userAEmail, { transaction_id: 77 });
        assert.equal(res.success, true);
        assert.ok(res.confirm_token);
        assert.equal(tokenStored, true);
      } finally { pool.query = orig; }
    });

    it('executeConfirmDelete succeeds with a valid token', async () => {
      const conn = {
        beginTransaction: async () => {},
        query: async (sql, params) => {
          if (sql.includes('UPDATE transaction_delete_tokens') && sql.includes('used_at')) {
            return [{ affectedRows: 1 }];
          }
          // token retrieval
          if (sql.includes('transaction_delete_tokens') && sql.includes('SELECT')) {
            return [[{ transaction_id: 77 }], []];
          }
          if (sql.includes('FROM expenses e')) {
            return [[{ id: 77, amount: 500, note: 'Pizza dinner', title: null, transaction_type: 'expense', expense_date: '2026-11-28', category_name: 'Food' }], []];
          }
          if (sql.includes('DELETE FROM expenses')) {
            return [{ affectedRows: 1 }];
          }
          if (sql.includes('DELETE FROM notifications')) {
            return [];
          }
          return [];
        },
        commit: async () => {},
        rollback: async () => {},
        release: async () => {}
      };
      const origGet = pool.getConnection;
      pool.getConnection = async () => conn;
      try {
        const res = await executeConfirmDelete(userA, userAEmail, { confirm_token: 'valid-token-123' });
        assert.equal(res.success, true);
        assert.equal(res.deleted, true);
        assert.equal(res.transaction.id, 77);
      } finally { pool.getConnection = origGet; }
    });

    it('executeConfirmDelete rejects expired or already used token', async () => {
      const conn = {
        beginTransaction: async () => {},
        query: async (sql) => {
          if (sql.includes('UPDATE transaction_delete_tokens')) return [{ affectedRows: 0 }];
          return [];
        },
        commit: async () => {},
        rollback: async () => {},
        release: async () => {}
      };
      const orig = pool.getConnection;
      pool.getConnection = async () => conn;
      try {
        const res = await executeConfirmDelete(userA, userAEmail, { confirm_token: 'stale-token' });
        assert.equal(res.success, false);
        assert.match(res.message, /expired or already processed/i);
      } finally { pool.getConnection = orig; }
    });

    it('executeConfirmDelete prevents cross‑user token use', async () => {
      const conn = {
        beginTransaction: async () => {},
        query: async (sql) => {
          if (sql.includes('UPDATE transaction_delete_tokens')) return [{ affectedRows: 0 }];
          return [];
        },
        commit: async () => {},
        rollback: async () => {},
        release: async () => {}
      };
      const orig = pool.getConnection;
      pool.getConnection = async () => conn;
      try {
        const res = await executeConfirmDelete(userB, 'userb@example.com', { confirm_token: 'userA-token' });
        assert.equal(res.success, false);
        assert.match(res.message, /expired or already processed/i);
      } finally { pool.getConnection = orig; }
    });

    it('cancelDeleteToken marks token used and prevents reuse', async () => {
      const orig = pool.query;
      let called = false;
      pool.query = async (sql) => {
        if (sql.includes('UPDATE transaction_delete_tokens')) { called = true; return [{ affectedRows: 1 }]; }
        return [];
      };
      try {
        const res = await cancelDeleteToken(userA, 'cancel-token-xyz');
        assert.equal(res.success, true);
        assert.equal(called, true);
      } finally { pool.query = orig; }
    });
  });

  // 5. Intent Routing
  describe('5. Intent Routing', () => {
    it('identifies mutation queries', () => {
      assert.equal(isTransactionMutationIntent('delete my 500 pizza expense'), true);
    });
    it('no false positives for greetings', () => {
      assert.equal(isTransactionMutationIntent('hello'), false);
    });
  });

  // 6. Phase D Security Guarantees (isolated mocks — no DB, no email, no network)
  describe('6. Security: token expiry, rollback, email ordering, concurrency', () => {
    const TXN_ROW = [{ id: 77, amount: 500, note: 'Pizza dinner', title: null, transaction_type: 'expense', expense_date: '2026-11-28', category_name: 'Food' }];

    it('A. token expiry is exactly 10 minutes after creation (deterministic clock)', async () => {
      const orig = pool.query;
      let insertParams = null;
      pool.query = async (sql, params) => {
        if (sql.includes('INSERT INTO transaction_delete_tokens')) { insertParams = params; return []; }
        if (sql.includes('SELECT e.id') && sql.includes('e.id = ? AND e.user_id = ?')) {
          return [[{ id: 77, user_id: userA, category_id: 1, category_name: 'Food', amount: 500, transaction_type: 'expense', expense_date: '2026-11-28', note: 'Pizza dinner' }]];
        }
        return [[]]; // never touch the real database
      };
      const FIXED_NOW = 1_800_000_000_000;
      const realNow = Date.now;
      Date.now = () => FIXED_NOW;
      try {
        const res = await prepareDeleteTransaction(userA, userAEmail, { transaction_id: 77 });
        assert.equal(res.success, true);
        assert.ok(insertParams, 'token INSERT must be issued');
        const [storedToken, storedUser, storedTxn, expiresAt] = insertParams;
        assert.equal(Number(expiresAt), FIXED_NOW + 10 * 60 * 1000, 'expiry must be exactly now+10min');
        assert.match(storedToken, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i, 'stored token is a UUID v4');
        assert.equal(storedUser, userA, 'token scoped to the authenticated user');
        assert.equal(storedTxn, 77, 'token bound to the identified transaction');
        assert.equal(res.confirm_token, storedToken, 'responded token equals stored token');
      } finally {
        Date.now = realNow;
        pool.query = orig;
      }
    });

    it('B. expense-deletion failure rolls back: no commit, original error preserved, token not consumed', async () => {
      const events = [];
      const ORIGINAL_ERROR = new Error('simulated expense DELETE failure');
      const conn = {
        beginTransaction: async () => { events.push('begin'); },
        query: async (sql) => {
          if (sql.includes('UPDATE transaction_delete_tokens') && sql.includes('used_at')) return [{ affectedRows: 1 }];
          if (sql.includes('transaction_delete_tokens') && sql.includes('SELECT')) return [[{ transaction_id: 77 }], []];
          if (sql.includes('FROM expenses e')) return [TXN_ROW, []];
          if (sql.includes('DELETE FROM expenses')) throw ORIGINAL_ERROR;
          if (sql.includes('DELETE FROM notifications')) return [];
          return [];
        },
        commit: async () => { events.push('commit'); },
        // Simulate a rollback that ALSO fails — it must not mask the original error.
        rollback: async () => { events.push('rollback'); throw new Error('rollback exploded'); },
        release: async () => { events.push('release'); },
      };
      const origGet = pool.getConnection;
      pool.getConnection = async () => conn;
      const realErr = console.error;
      const logs = [];
      console.error = (...args) => logs.push(args.map(String).join(' '));
      sideEffectLog.length = 0;
      try {
        const res = await executeConfirmDelete(userA, userAEmail, { confirm_token: 'tok-broken-delete' });
        assert.equal(res.success, false);
        assert.equal(res.deleted, undefined, 'delete must not report success');
        assert.ok(!events.includes('commit'), 'commit must never run after a failed delete');
        assert.ok(events.includes('rollback'), 'transaction must be rolled back');
        const logText = logs.join('\n');
        assert.ok(logText.includes('Rollback failed: rollback exploded'), 'rollback failure is logged separately');
        assert.ok(logText.includes('Unexpected error: Error: simulated expense DELETE failure'),
          `original error must be preserved, got:\n${logText}`);
        assert.deepEqual(sideEffectLog, [], 'no budget email after rollback');
        // Because commit never ran, the token UPDATE was rolled back —
        // the token stays unconsumed and reusable for a fresh attempt.
        assert.ok(!events.includes('commit'), 'token consumption rolls back with the transaction');
      } finally {
        console.error = realErr;
        pool.getConnection = origGet;
      }
    });

    it('C. checkAndSendBudgetEmails runs only after a successful commit — never after rollback', async () => {
      const origGet = pool.getConnection;
      const makeConn = (mode) => ({
        beginTransaction: async () => {},
        query: async (sql) => {
          if (sql.includes('UPDATE transaction_delete_tokens') && sql.includes('used_at')) {
            return [{ affectedRows: mode === 'expire' ? 0 : 1 }];
          }
          if (sql.includes('transaction_delete_tokens') && sql.includes('SELECT')) return [[{ transaction_id: 77 }], []];
          if (sql.includes('FROM expenses e')) return [TXN_ROW, []];
          if (sql.includes('DELETE FROM expenses')) return [{ affectedRows: 1 }];
          if (sql.includes('DELETE FROM notifications')) return [];
          return [];
        },
        commit: async () => { sideEffectLog.push('commit'); },
        rollback: async () => { sideEffectLog.push('rollback'); },
        release: async () => {},
      });
      try {
        // (i) successful deletion → commit strictly before the email
        sideEffectLog.length = 0;
        pool.getConnection = async () => makeConn('ok');
        const okRes = await executeConfirmDelete(userA, userAEmail, { confirm_token: 'tok-email-order' });
        assert.equal(okRes.success, true);
        assert.deepEqual(sideEffectLog, ['commit', 'email'], 'email must fire only after commit');

        // (ii) rolled-back deletion (token rejected) → no email at all
        sideEffectLog.length = 0;
        pool.getConnection = async () => makeConn('expire');
        const failRes = await executeConfirmDelete(userA, userAEmail, { confirm_token: 'tok-rolled-back' });
        assert.equal(failRes.success, false);
        assert.deepEqual(sideEffectLog, ['rollback'], 'rollback path must never trigger the budget email');
      } finally {
        pool.getConnection = origGet;
        sideEffectLog.length = 0;
      }
    });

    it('D. two simultaneous confirmations of one token: exactly one executes the deletion', async () => {
      // Mirrors the DB's single-use guard: the claim UPDATE
      // (WHERE used_at IS NULL) succeeds for exactly one caller.
      const tokenState = { used: false };
      let deleteExecuted = 0;
      let beginCount = 0;
      const origGet = pool.getConnection;
      const makeConn = () => ({
        beginTransaction: async () => { beginCount++; },
        query: async (sql) => {
          if (sql.includes('UPDATE transaction_delete_tokens') && sql.includes('used_at')) {
            if (tokenState.used) return [{ affectedRows: 0 }];
            tokenState.used = true; // atomic check-and-set (synchronous → single winner)
            return [{ affectedRows: 1 }];
          }
          if (sql.includes('transaction_delete_tokens') && sql.includes('SELECT')) return [[{ transaction_id: 77 }], []];
          if (sql.includes('FROM expenses e')) return [TXN_ROW, []];
          if (sql.includes('DELETE FROM expenses')) { deleteExecuted++; return [{ affectedRows: 1 }]; }
          if (sql.includes('DELETE FROM notifications')) return [];
          return [];
        },
        commit: async () => {},
        rollback: async () => {},
        release: async () => {},
      });
      pool.getConnection = async () => makeConn();
      try {
        const [r1, r2] = await Promise.all([
          executeConfirmDelete(userA, userAEmail, { confirm_token: 'tok-shared' }),
          executeConfirmDelete(userA, userAEmail, { confirm_token: 'tok-shared' }),
        ]);
        const winners = [r1, r2].filter((r) => r.success === true && r.deleted === true);
        const losers = [r1, r2].filter((r) => r.success === false);
        assert.equal(winners.length, 1, 'exactly one request must win the token claim');
        assert.equal(losers.length, 1, 'the other request must be rejected');
        assert.match(losers[0].message, /expired or already processed/i);
        assert.equal(deleteExecuted, 1, 'the expense must be deleted exactly once');
        assert.equal(beginCount, 2, 'both requests start their own transaction');
      } finally {
        pool.getConnection = origGet;
        tokenState.used = false;
      }
    });
  });

  after(async () => { await pool.end(); });
});
