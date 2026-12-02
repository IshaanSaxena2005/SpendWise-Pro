/**
 * AI Agent – Request-Scoped Idempotency Unit & Concurrency Tests (Phase A)
 *
 * All tests are 100% offline and isolated:
 * - Database pool & connections are fully mocked/stubbed.
 * - External services (Gemini, Brevo, Anomaly, Learning) are mocked.
 * - Zero live network or production credentials required.
 *
 * Coverage:
 *  1. First-time expense creation with transactional idempotency
 *  2. Retry with same UUID returns cached expense (isDuplicate: true)
 *  3. Same UUID with different payload rejected (conflict)
 *  4. Identical purchases with different UUIDs both allowed
 *  5. Concurrent requests with same UUID (race safety)
 *  6. Malformed UUID rejected
 *  7. Missing UUID rejected
 *  8. Invalid transaction type rejected
 *  9. Description containing delimiter characters safely hashed via canonical JSON
 * 10. Expense insertion failure triggers rollback
 * 11. Idempotency-row update failure triggers rollback
 * 12. Commit failure triggers rollback
 * 13. Missing expense referenced by idempotency record handled safely
 * 14. Connection release guaranteed on success and failure
 * 15. Side effects executed only after successful first commit
 * 16. Side effects not repeated on duplicate retry
 */

'use strict';

const crypto = require('node:crypto');
const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const pool = require('../config/db');
const learningService = require('../services/learningService');
const anomalyService = require('../services/anomalyService');
const emailNotificationService = require('../services/emailNotificationService');

const {
  executeCreateExpense,
  isValidUuidV4,
  createDeterministicFingerprint,
} = require('../services/aiAgentService');

describe('Phase A – Request-Scoped Idempotency & Concurrency', () => {
  let origGetConnection;
  let origQuery;
  let origLearn;
  let origAnomaly;
  let origEmail;

  let sideEffectsCalled;

  beforeEach(() => {
    sideEffectsCalled = {
      learn: 0,
      anomaly: 0,
      email: 0,
    };

    origGetConnection = pool.getConnection;
    origQuery = pool.query;
    origLearn = learningService.learnFromUserChoice;
    origAnomaly = anomalyService.checkAnomaly;
    origEmail = emailNotificationService.checkAndSendBudgetEmails;

    // Default mock for category query (pool.query)
    pool.query = async (sql, params) => {
      if (typeof sql === 'string' && sql.includes('FROM categories WHERE user_id = ?')) {
        return [[
          { id: 1, name: 'Food' },
          { id: 2, name: 'Fuel' },
          { id: 3, name: 'Entertainment' },
        ]];
      }
      return [[]];
    };

    // Spy on side effects
    learningService.learnFromUserChoice = async () => {
      sideEffectsCalled.learn++;
    };
    anomalyService.checkAnomaly = async () => {
      sideEffectsCalled.anomaly++;
      return { is_anomaly: false };
    };
    emailNotificationService.checkAndSendBudgetEmails = async () => {
      sideEffectsCalled.email++;
    };
  });

  afterEach(() => {
    pool.getConnection = origGetConnection;
    pool.query = origQuery;
    learningService.learnFromUserChoice = origLearn;
    anomalyService.checkAnomaly = origAnomaly;
    emailNotificationService.checkAndSendBudgetEmails = origEmail;
  });

  function createMockConnection(customQueryHandler) {
    const log = {
      beginTransaction: 0,
      commit: 0,
      rollback: 0,
      release: 0,
      queries: [],
    };

    const conn = {
      _log: log,
      beginTransaction: async () => {
        log.beginTransaction++;
      },
      commit: async () => {
        log.commit++;
      },
      rollback: async () => {
        log.rollback++;
      },
      release: () => {
        log.release++;
      },
      query: async (sql, params) => {
        log.queries.push({ sql, params });
        // The reversible-action history (ai_action_history) is written in its
        // own best-effort transaction AFTER the create commits. Simulate it so
        // recordAction() succeeds exactly as it would against the real table.
        if (typeof sql === 'string' && sql.includes('ai_action_history')) {
          if (sql.includes('COALESCE(MAX(seq)')) return [[{ next_seq: 1 }]];
          return [{ affectedRows: 1 }];
        }
        if (customQueryHandler) {
          return customQueryHandler(sql, params, log);
        }
        return [{}];
      },
    };

    return conn;
  }

  // ── 1. First-time expense creation ─────────────────────────────────────────
  test('1. First-time expense creation: inserts idempotency row + expense in one transaction', async () => {
    const testUuid = crypto.randomUUID();
    let connInstance;

    pool.getConnection = async () => {
      const conn = createMockConnection((sql, params) => {
        if (sql.includes('INSERT INTO expense_idempotency_keys')) {
          return [{ affectedRows: 1 }]; // new key
        }
        if (sql.includes('INSERT INTO expenses')) {
          return [{ insertId: 555 }];
        }
        if (sql.includes('UPDATE expense_idempotency_keys')) {
          return [{ affectedRows: 1 }];
        }
        return [[]];
      });
      // Keep the FIRST connection (the create transaction); recordAction opens
      // a second, separate connection afterwards which this test ignores.
      if (!connInstance) connInstance = conn;
      return conn;
    };

    const args = {
      amount: 150,
      description: 'Chole Bhature',
      category_name: 'Food',
      expense_date: '2026-11-17',
      transaction_type: 'expense',
      idempotency_key: testUuid,
    };

    const res = await executeCreateExpense(10, 'user@test.com', args);

    assert.equal(res.success, true);
    assert.equal(res.expense.id, 555);
    assert.equal(res.expense.amount, 150);
    assert.equal(res.isDuplicate, undefined);

    assert.equal(connInstance._log.beginTransaction, 1);
    assert.equal(connInstance._log.commit, 1);
    assert.equal(connInstance._log.rollback, 0);
    assert.equal(connInstance._log.release, 1);
  });

  // ── 2. Retry with same UUID returns original expense ───────────────────────
  test('2. Retry with same UUID: returns original expense with isDuplicate: true and no second insert', async () => {
    const testUuid = crypto.randomUUID();
    let connInstance;

    const hash = createDeterministicFingerprint({
      userId: 10,
      amount: 200,
      categoryId: 1,
      expenseDate: '2026-11-17',
      description: 'Dinner',
      txnType: 'expense',
    });

    pool.getConnection = async () => {
      connInstance = createMockConnection((sql, params) => {
        if (sql.includes('INSERT INTO expense_idempotency_keys')) {
          const err = new Error('Duplicate entry');
          err.code = 'ER_DUP_ENTRY';
          err.errno = 1062;
          throw err;
        }
        if (sql.includes('SELECT expense_id, request_hash FROM expense_idempotency_keys')) {
          return [[{ expense_id: 888, request_hash: hash }]];
        }
        if (sql.includes('SELECT e.id, e.user_id')) {
          return [[{
            id: 888,
            user_id: 10,
            category_id: 1,
            amount: 200,
            expense_date: '2026-11-17',
            note: 'Dinner',
            transaction_type: 'expense',
            category_name: 'Food',
          }]];
        }
        return [[]];
      });
      return connInstance;
    };

    const args = {
      amount: 200,
      description: 'Dinner',
      category_name: 'Food',
      expense_date: '2026-11-17',
      transaction_type: 'expense',
      idempotency_key: testUuid,
    };

    const res = await executeCreateExpense(10, 'user@test.com', args);

    assert.equal(res.success, true);
    assert.equal(res.isDuplicate, true);
    assert.equal(res.expense.id, 888);
    assert.equal(res.expense.amount, 200);

    // No INSERT into expenses occurred
    const expenseInserts = connInstance._log.queries.filter(q => q.sql.includes('INSERT INTO expenses'));
    assert.equal(expenseInserts.length, 0);

    assert.equal(connInstance._log.commit, 1);
    assert.equal(connInstance._log.release, 1);
  });

  // ── 3. Same UUID with different payload rejected ───────────────────────────
  test('3. Same UUID with different payload: rejected as conflict and rolls back', async () => {
    const testUuid = crypto.randomUUID();
    let connInstance;

    pool.getConnection = async () => {
      connInstance = createMockConnection((sql, params) => {
        if (sql.includes('INSERT INTO expense_idempotency_keys')) {
          const err = new Error('Duplicate entry');
          err.code = 'ER_DUP_ENTRY';
          err.errno = 1062;
          throw err;
        }
        if (sql.includes('SELECT expense_id, request_hash FROM expense_idempotency_keys')) {
          return [[{ expense_id: 888, request_hash: 'previous_sha256_hash_value' }]];
        }
        return [[]];
      });
      return connInstance;
    };

    const args = {
      amount: 500, // Different amount
      description: 'Dinner',
      category_name: 'Food',
      expense_date: '2026-11-17',
      transaction_type: 'expense',
      idempotency_key: testUuid,
    };

    const res = await executeCreateExpense(10, 'user@test.com', args);

    assert.equal(res.success, false);
    assert.match(res.message, /conflict/i);
    assert.equal(res.requiresClarification, true);

    assert.equal(connInstance._log.rollback, 1);
    assert.equal(connInstance._log.release, 1);
  });

  // ── 4. Identical purchases with different UUIDs ─────────────────────────────
  test('4. Identical purchases with different UUIDs: both are accepted and create distinct rows', async () => {
    const uuid1 = crypto.randomUUID();
    const uuid2 = crypto.randomUUID();
    let nextId = 100;

    pool.getConnection = async () => {
      return createMockConnection((sql, params) => {
        if (sql.includes('INSERT INTO expense_idempotency_keys')) {
          return [{ affectedRows: 1 }]; // both are new keys
        }
        if (sql.includes('INSERT INTO expenses')) {
          return [{ insertId: nextId++ }];
        }
        if (sql.includes('UPDATE expense_idempotency_keys')) {
          return [{ affectedRows: 1 }];
        }
        return [[]];
      });
    };

    const baseArgs = {
      amount: 50,
      description: 'Chai',
      category_name: 'Food',
      expense_date: '2026-11-17',
      transaction_type: 'expense',
    };

    const res1 = await executeCreateExpense(10, 'user@test.com', { ...baseArgs, idempotency_key: uuid1 });
    const res2 = await executeCreateExpense(10, 'user@test.com', { ...baseArgs, idempotency_key: uuid2 });

    assert.equal(res1.success, true);
    assert.equal(res2.success, true);
    assert.equal(res1.expense.id, 100);
    assert.equal(res2.expense.id, 101);
    assert.notEqual(res1.expense.id, res2.expense.id);
  });

  // ── 5. Concurrent requests with the same UUID ──────────────────────────────
  test('5. Concurrent requests with same UUID: exactly one expense is created and both return it', async () => {
    const sharedUuid = crypto.randomUUID();
    let dbExpenseRow = null;
    let dbIdempRow = null;
    let expenseInsertCount = 0;

    // Mutex promise simulating database row-level lock on (id, user_id)
    let threadALockResolve;
    const threadALock = new Promise((resolve) => {
      threadALockResolve = resolve;
    });

    pool.getConnection = async () => {
      let isFirstThread = false;

      const conn = createMockConnection(async (sql, params) => {
        if (sql.includes('INSERT INTO expense_idempotency_keys')) {
          if (!dbIdempRow) {
            // First thread claims the key and holds row lock
            isFirstThread = true;
            dbIdempRow = { id: params[0], user_id: params[1], expense_id: null, request_hash: params[2] };
            return [{ affectedRows: 1 }];
          } else {
            // Second thread waits on the row lock until first thread commits
            await threadALock;
            const err = new Error('Duplicate entry');
            err.code = 'ER_DUP_ENTRY';
            err.errno = 1062;
            throw err;
          }
        }
        if (sql.includes('SELECT expense_id, request_hash FROM expense_idempotency_keys')) {
          return [[dbIdempRow]];
        }
        if (sql.includes('INSERT INTO expenses')) {
          expenseInsertCount++;
          dbExpenseRow = {
            id: 999,
            user_id: params[0],
            category_id: params[1],
            amount: params[2],
            expense_date: params[3],
            note: params[4],
            transaction_type: params[8],
            category_name: 'Food',
          };
          return [{ insertId: 999 }];
        }
        if (sql.includes('UPDATE expense_idempotency_keys')) {
          dbIdempRow.expense_id = params[0];
          return [{ affectedRows: 1 }];
        }
        if (sql.includes('SELECT e.id, e.user_id')) {
          return [[dbExpenseRow]];
        }
        return [[]];
      });

      const origCommit = conn.commit;
      conn.commit = async () => {
        await origCommit();
        if (isFirstThread && threadALockResolve) {
          threadALockResolve();
        }
      };

      return conn;
    };

    const args = {
      amount: 75,
      description: 'Coffee',
      category_name: 'Food',
      expense_date: '2026-11-17',
      transaction_type: 'expense',
      idempotency_key: sharedUuid,
    };

    // Run two requests concurrently with the same UUID
    const [resultA, resultB] = await Promise.all([
      executeCreateExpense(10, 'user@test.com', args),
      executeCreateExpense(10, 'user@test.com', args),
    ]);

    assert.equal(resultA.success, true);
    assert.equal(resultB.success, true);
    assert.equal(resultA.expense.id, 999);
    assert.equal(resultB.expense.id, 999);
    assert.equal(expenseInsertCount, 1, 'exactly one expense must be inserted into the database');
  });

  // ── 6. Malformed UUID ──────────────────────────────────────────────────────
  test('6. Malformed UUID: rejected without DB operations', async () => {
    let connectionAttempted = false;
    pool.getConnection = async () => {
      connectionAttempted = true;
      return createMockConnection();
    };

    const args = {
      amount: 50,
      description: 'Item',
      category_name: 'Food',
      idempotency_key: 'not-a-valid-uuid-v4',
    };

    const res = await executeCreateExpense(10, 'user@test.com', args);

    assert.equal(res.success, false);
    assert.equal(res.requiresClarification, true);
    assert.match(res.message, /idempotency_key/i);
    assert.equal(connectionAttempted, false, 'DB connection must not be acquired for invalid key');
  });

  // ── 7. Missing UUID ────────────────────────────────────────────────────────
  test('7. Missing UUID: rejected without DB operations', async () => {
    let connectionAttempted = false;
    pool.getConnection = async () => {
      connectionAttempted = true;
      return createMockConnection();
    };

    const args = {
      amount: 50,
      description: 'Item',
      category_name: 'Food',
    };

    const res = await executeCreateExpense(10, 'user@test.com', args);

    assert.equal(res.success, false);
    assert.equal(res.requiresClarification, true);
    assert.match(res.message, /idempotency_key/i);
    assert.equal(connectionAttempted, false);
  });

  // ── 8. Invalid transaction type ───────────────────────────────────────────
  test('8. Invalid transaction type: rejected instead of silently defaulting', async () => {
    const args = {
      amount: 100,
      description: 'Transfer to savings',
      category_name: 'Food',
      transaction_type: 'crypto_transfer',
      idempotency_key: crypto.randomUUID(),
    };

    const res = await executeCreateExpense(10, 'user@test.com', args);

    assert.equal(res.success, false);
    assert.equal(res.requiresClarification, true);
    assert.match(res.message, /transaction_type/i);
  });

  // ── 9. Description containing delimiter characters ────────────────────────
  test('9. Description with delimiters: canonical JSON hashing prevents collision', async () => {
    const hash1 = createDeterministicFingerprint({
      userId: 1,
      amount: 10,
      categoryId: 2,
      expenseDate: '2026-11-17',
      description: 'A|B',
      txnType: 'expense',
    });

    const hash2 = createDeterministicFingerprint({
      userId: 1,
      amount: 10,
      categoryId: 2,
      expenseDate: '2026-11-17',
      description: 'A',
      txnType: 'expense',
    });

    assert.notEqual(hash1, hash2, 'canonical JSON must produce distinct hashes for different descriptions');
  });

  // ── 10. Expense insertion failure triggers rollback ───────────────────────
  test('10. Expense insertion failure: triggers transaction rollback and connection release', async () => {
    let connInstance;

    pool.getConnection = async () => {
      connInstance = createMockConnection((sql) => {
        if (sql.includes('INSERT INTO expense_idempotency_keys')) {
          return [{ affectedRows: 1 }];
        }
        if (sql.includes('INSERT INTO expenses')) {
          throw new Error('Disk full / table constraint failure');
        }
        return [[]];
      });
      return connInstance;
    };

    const args = {
      amount: 100,
      description: 'Item',
      category_name: 'Food',
      idempotency_key: crypto.randomUUID(),
    };

    const res = await executeCreateExpense(10, 'user@test.com', args);

    assert.equal(res.success, false);
    assert.equal(connInstance._log.rollback, 1);
    assert.equal(connInstance._log.commit, 0);
    assert.equal(connInstance._log.release, 1);
  });

  // ── 11. Idempotency-row update failure triggers rollback ──────────────────
  test('11. Idempotency-row update failure: triggers rollback so expense is not committed alone', async () => {
    let connInstance;

    pool.getConnection = async () => {
      connInstance = createMockConnection((sql) => {
        if (sql.includes('INSERT INTO expense_idempotency_keys')) {
          return [{ affectedRows: 1 }];
        }
        if (sql.includes('INSERT INTO expenses')) {
          return [{ insertId: 777 }];
        }
        if (sql.includes('UPDATE expense_idempotency_keys')) {
          throw new Error('Lock wait timeout on idempotency table');
        }
        return [[]];
      });
      return connInstance;
    };

    const args = {
      amount: 100,
      description: 'Item',
      category_name: 'Food',
      idempotency_key: crypto.randomUUID(),
    };

    const res = await executeCreateExpense(10, 'user@test.com', args);

    assert.equal(res.success, false);
    assert.equal(connInstance._log.rollback, 1);
    assert.equal(connInstance._log.commit, 0);
    assert.equal(connInstance._log.release, 1);
  });

  // ── 12. Commit failure triggers rollback ──────────────────────────────────
  test('12. Commit failure: triggers rollback and releases connection', async () => {
    let connInstance;

    pool.getConnection = async () => {
      connInstance = createMockConnection((sql) => {
        if (sql.includes('INSERT INTO expense_idempotency_keys')) return [{ affectedRows: 1 }];
        if (sql.includes('INSERT INTO expenses')) return [{ insertId: 101 }];
        if (sql.includes('UPDATE expense_idempotency_keys')) return [{ affectedRows: 1 }];
        return [[]];
      });
      connInstance.commit = async () => {
        connInstance._log.commit++;
        throw new Error('Connection terminated during commit');
      };
      return connInstance;
    };

    const args = {
      amount: 100,
      description: 'Item',
      category_name: 'Food',
      idempotency_key: crypto.randomUUID(),
    };

    const res = await executeCreateExpense(10, 'user@test.com', args);

    assert.equal(res.success, false);
    assert.equal(connInstance._log.rollback, 1);
    assert.equal(connInstance._log.release, 1);
  });

  // ── 13. Missing expense referenced by idempotency record ──────────────────
  test('13. Missing expense for existing key: returns failure, never silently recreates', async () => {
    const testUuid = crypto.randomUUID();
    let connInstance;

    const hash = createDeterministicFingerprint({
      userId: 10,
      amount: 50,
      categoryId: 1,
      expenseDate: '2026-11-17',
      description: 'Snack',
      txnType: 'expense',
    });

    pool.getConnection = async () => {
      connInstance = createMockConnection((sql) => {
        if (sql.includes('INSERT INTO expense_idempotency_keys')) {
          const err = new Error('Duplicate entry');
          err.code = 'ER_DUP_ENTRY';
          err.errno = 1062;
          throw err;
        }
        if (sql.includes('SELECT expense_id, request_hash FROM expense_idempotency_keys')) {
          return [[{ expense_id: 9999, request_hash: hash }]];
        }
        if (sql.includes('SELECT e.id, e.user_id')) {
          return [[]]; // Row was deleted from expenses!
        }
        return [[]];
      });
      return connInstance;
    };

    const args = {
      amount: 50,
      description: 'Snack',
      category_name: 'Food',
      expense_date: '2026-11-17',
      transaction_type: 'expense',
      idempotency_key: testUuid,
    };

    const res = await executeCreateExpense(10, 'user@test.com', args);

    assert.equal(res.success, false);
    assert.match(res.message, /not found/i);
    assert.equal(connInstance._log.rollback, 1);
    assert.equal(connInstance._log.release, 1);

    // Verify no insert occurred
    const inserts = connInstance._log.queries.filter(q => q.sql.includes('INSERT INTO expenses'));
    assert.equal(inserts.length, 0);
  });

  // ── 14. Connection release guaranteed ─────────────────────────────────────
  test('14. Connection release guaranteed on both success and error', async () => {
    let connSuccess;
    let connFail;

    pool.getConnection = async () => {
      const conn = createMockConnection((sql) => {
        if (sql.includes('INSERT INTO expense_idempotency_keys')) return [{ affectedRows: 1 }];
        if (sql.includes('INSERT INTO expenses')) return [{ insertId: 1 }];
        if (sql.includes('UPDATE expense_idempotency_keys')) return [{ affectedRows: 1 }];
        return [[]];
      });
      // Keep the FIRST connection (the create transaction); recordAction opens
      // a second, separate connection afterwards which this test ignores.
      if (!connSuccess) connSuccess = conn;
      return conn;
    };

    await executeCreateExpense(10, 'user@test.com', {
      amount: 10,
      description: 'Tea',
      category_name: 'Food',
      idempotency_key: crypto.randomUUID(),
    });

    assert.equal(connSuccess._log.release, 1, 'released on success');

    pool.getConnection = async () => {
      connFail = createMockConnection(() => {
        throw new Error('Immediate query error');
      });
      return connFail;
    };

    await executeCreateExpense(10, 'user@test.com', {
      amount: 10,
      description: 'Tea',
      category_name: 'Food',
      idempotency_key: crypto.randomUUID(),
    });

    assert.equal(connFail._log.release, 1, 'released on error');
  });

  // ── 15. Side effects executed only after successful first commit ───────────
  test('15. Side effects executed only after successful first commit', async () => {
    pool.getConnection = async () => {
      return createMockConnection((sql) => {
        if (sql.includes('INSERT INTO expense_idempotency_keys')) return [{ affectedRows: 1 }];
        if (sql.includes('INSERT INTO expenses')) return [{ insertId: 700 }];
        if (sql.includes('UPDATE expense_idempotency_keys')) return [{ affectedRows: 1 }];
        return [[]];
      });
    };

    const res = await executeCreateExpense(10, 'user@test.com', {
      amount: 100,
      description: 'Lunch',
      category_name: 'Food',
      idempotency_key: crypto.randomUUID(),
    });

    assert.equal(res.success, true);
    assert.equal(sideEffectsCalled.learn, 1);
    assert.equal(sideEffectsCalled.anomaly, 1);
    assert.equal(sideEffectsCalled.email, 1);
  });

  // ── 16. Side effects not repeated on retry ─────────────────────────────────
  test('16. Side effects not repeated on retry', async () => {
    const testUuid = crypto.randomUUID();
    const hash = createDeterministicFingerprint({
      userId: 10,
      amount: 100,
      categoryId: 1,
      expenseDate: '2026-11-17',
      description: 'Lunch',
      txnType: 'expense',
    });

    pool.getConnection = async () => {
      return createMockConnection((sql) => {
        if (sql.includes('INSERT INTO expense_idempotency_keys')) {
          const err = new Error('Duplicate entry');
          err.code = 'ER_DUP_ENTRY';
          err.errno = 1062;
          throw err;
        }
        if (sql.includes('SELECT expense_id, request_hash FROM expense_idempotency_keys')) {
          return [[{ expense_id: 700, request_hash: hash }]];
        }
        if (sql.includes('SELECT e.id, e.user_id')) {
          return [[{ id: 700, user_id: 10, category_id: 1, amount: 100, note: 'Lunch', expense_date: '2026-11-17', transaction_type: 'expense', category_name: 'Food' }]];
        }
        return [[]];
      });
    };

    const res = await executeCreateExpense(10, 'user@test.com', {
      amount: 100,
      description: 'Lunch',
      category_name: 'Food',
      expense_date: '2026-11-17',
      transaction_type: 'expense',
      idempotency_key: testUuid,
    });

    assert.equal(res.success, true);
    assert.equal(res.isDuplicate, true);
    assert.equal(sideEffectsCalled.learn, 0, 'learning must not re-run on retry');
    assert.equal(sideEffectsCalled.anomaly, 0, 'anomaly detection must not re-run on retry');
    assert.equal(sideEffectsCalled.email, 0, 'budget emails must not re-run on retry');
  });
});
