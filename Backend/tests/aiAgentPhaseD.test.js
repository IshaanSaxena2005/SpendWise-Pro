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
const { executeDeleteTransaction } = require('../services/transactionDeleteService');
const { undoLastAction, redoLastAction, recordAction } = require('../services/aiActionHistoryService');
const { isTransactionMutationIntent, isUndoIntent, isRedoIntent } = require('../services/aiChatService');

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
          // Model real persistence: before the UPDATE the row is the original
          // one; after it, a re-read returns the NEW values (the edit service
          // re-reads the row to confirm the write landed before reporting success).
          if (updated) {
            return [[{ id: 42, user_id: userA, category_id: 3, category_name: 'Travel', amount: 600, transaction_type: 'expense', expense_date: '2026-11-28', note: 'Pizza dinner' }]];
          }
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

  // 3. Delete Transactions – Immediate & Reversible (no confirmation step)
  describe('3. Delete Transactions – Immediate & Reversible', () => {
    const TXN_ROW = {
      id: 77, user_id: userA, category_id: 1, category_name: 'Food', amount: 500,
      note: 'Pizza dinner', transaction_type: 'expense', expense_date: '2026-11-28',
      is_recurring: 0, recurring_transaction_id: null, goal_id: null, created_at: null,
    };

    function makeDeleteConn(events, captured, delAffected = 1) {
      return {
        beginTransaction: async () => events.push('begin'),
        query: async (sql, params) => {
          if (sql.includes('SELECT e.id') && sql.includes('FOR UPDATE')) return [[TXN_ROW], []];
          if (sql.includes('COALESCE(MAX(seq)')) return [[{ next_seq: 1 }], []];
          if (sql.includes("SET state = 'invalidated'")) return [{ affectedRows: 0 }];
          if (sql.includes('INSERT INTO ai_action_history')) { captured.snapshot = params; return [{ affectedRows: 1 }]; }
          if (sql.includes('DELETE FROM expenses')) return [{ affectedRows: delAffected }];
          if (sql.includes('DELETE FROM notifications')) return [{ affectedRows: 0 }];
          return [];
        },
        commit: async () => events.push('commit'),
        rollback: async () => events.push('rollback'),
        release: async () => {},
      };
    }

    it('A. deletes immediately, snapshots the row for undo, and never asks for confirmation', async () => {
      const events = [];
      const captured = {};
      const origGet = pool.getConnection;
      const origQuery = pool.query;
      pool.getConnection = async () => makeDeleteConn(events, captured);
      pool.query = async (sql) => {
        if (sql.includes('SELECT e.id') && sql.includes('e.id = ? AND e.user_id = ?')) return [[TXN_ROW], []];
        return [[]];
      };
      try {
        const res = await executeDeleteTransaction(userA, userAEmail, { transaction_id: 77 });
        assert.equal(res.success, true);
        assert.equal(res.deleted, true, 'deletion is applied immediately');
        assert.equal(res.requires_confirmation, undefined, 'there is no confirmation step any more');
        assert.ok(!res.confirm_token, 'no confirmation token is issued');
        assert.equal(res.transaction.id, 77);
        assert.ok(events.includes('begin') && events.includes('commit'), 'runs in one transaction');
        assert.ok(captured.snapshot, 'a reversible delete action is recorded');
        assert.equal(captured.snapshot[2], 'delete', 'the recorded action_type is delete');
        const payload = JSON.parse(captured.snapshot[4]);
        assert.equal(payload.expense.id, 77, 'snapshot preserves the original row id');
        assert.equal(payload.expense.note, 'Pizza dinner', 'snapshot preserves the description');
        assert.equal(payload.expense.amount, 500, 'snapshot preserves the amount');
      } finally { pool.getConnection = origGet; pool.query = origQuery; }
    });

    it('B. reports not_found and never opens a write transaction when nothing matches', async () => {
      const origQuery = pool.query;
      const origGet = pool.getConnection;
      let opened = false;
      pool.query = async () => [[], []];
      pool.getConnection = async () => { opened = true; return null; };
      try {
        const res = await executeDeleteTransaction(userA, userAEmail, { transaction_id: 4242 });
        assert.equal(res.success, false);
        assert.equal(res.status, 'not_found');
        assert.equal(opened, false, 'no transaction is opened for a missing target');
      } finally { pool.query = origQuery; pool.getConnection = origGet; }
    });

    it('C. asks for clarification when several transactions match (no deletion)', async () => {
      const origQuery = pool.query;
      const rows = [
        { ...TXN_ROW, id: 1, note: 'Zinger' },
        { ...TXN_ROW, id: 2, note: 'Zinger meal' },
      ];
      pool.query = async () => [rows, []];
      try {
        const res = await executeDeleteTransaction(userA, userAEmail, { search_description: 'Zinger' });
        assert.equal(res.success, false);
        assert.equal(res.status, 'ambiguous');
        assert.equal(res.matches.length, 2);
      } finally { pool.query = origQuery; }
    });

    it('D. undo restores the deleted row; redo deletes it again; repeats report "nothing to do"', async () => {
      // Drives the real undo/redo state machine against an in-memory stack.
      const stack = { id: 5, action_type: 'delete', payload: JSON.stringify({ expense: TXN_ROW }), state: 'applied' };
      const events = [];
      const conn = {
        beginTransaction: async () => {},
        query: async (sql, params) => {
          if (sql.includes('FROM ai_action_history') && sql.includes('FOR UPDATE')) {
            return params[1] === stack.state
              ? [[{ id: stack.id, action_type: stack.action_type, payload: stack.payload }], []]
              : [[], []];
          }
          if (sql.includes('INSERT INTO expenses')) return [{ affectedRows: 1 }];
          if (sql.includes('DELETE FROM expenses')) return [{ affectedRows: 1 }];
          if (sql.includes('UPDATE ai_action_history SET state')) {
            if (stack.state !== params[3]) return [{ affectedRows: 0 }];
            stack.state = params[0];
            return [{ affectedRows: 1 }];
          }
          if (sql.includes('FROM expenses e')) return [[{ ...TXN_ROW }], []];
          return [];
        },
        commit: async () => events.push('commit'),
        rollback: async () => events.push('rollback'),
        release: async () => {},
      };
      const origGet = pool.getConnection;
      pool.getConnection = async () => conn;
      try {
        const undone = await undoLastAction(userA, userAEmail);
        assert.equal(undone.success, true, undone.message);
        assert.equal(undone.actionType, 'delete');
        assert.equal(stack.state, 'undone', 'the action flips to undone');

        const undoneAgain = await undoLastAction(userA, userAEmail);
        assert.equal(undoneAgain.success, false);
        assert.equal(undoneAgain.nothingToDo, true);
        assert.match(undoneAgain.message, /nothing to undo/i);

        const redone = await redoLastAction(userA, userAEmail);
        assert.equal(redone.success, true, redone.message);
        assert.equal(stack.state, 'applied', 'redo re-applies the action');

        const redoneAgain = await redoLastAction(userA, userAEmail);
        assert.equal(redoneAgain.success, false);
        assert.equal(redoneAgain.nothingToDo, true);
        assert.match(redoneAgain.message, /nothing to redo/i);
      } finally { pool.getConnection = origGet; }
    });

    it('E. a new mutation invalidates the previous redo state', async () => {
      let invalidated = false;
      const conn = {
        beginTransaction: async () => {},
        query: async (sql) => {
          if (sql.includes('COALESCE(MAX(seq)')) return [[{ next_seq: 4 }], []];
          if (sql.includes("SET state = 'invalidated'")) { invalidated = true; return [{ affectedRows: 1 }]; }
          if (sql.includes('INSERT INTO ai_action_history')) return [{ affectedRows: 1 }];
          return [];
        },
        commit: async () => {}, rollback: async () => {}, release: async () => {},
      };
      const origGet = pool.getConnection;
      pool.getConnection = async () => conn;
      try {
        const res = await recordAction(userA, 'create', {
          expense: { id: 9, user_id: userA, amount: 10, category_id: 1, category_name: 'Food', expense_date: '2026-11-28', note: 'x', is_recurring: false, recurring_transaction_id: null, goal_id: null, transaction_type: 'expense' },
        });
        assert.equal(res.success, true);
        assert.equal(invalidated, true, 'undone rows are invalidated so they cannot be redone');
      } finally { pool.getConnection = origGet; }
    });

    it('F. undo history is scoped to the authenticated user (another user finds nothing)', async () => {
      const conn = {
        beginTransaction: async () => {},
        query: async (sql, params) => {
          // userB has no history rows
          assert.equal(params[0], userB, 'never query another user\'s rows');
          return [[], []];
        },
        commit: async () => {}, rollback: async () => {}, release: async () => {},
      };
      const origGet = pool.getConnection;
      pool.getConnection = async () => conn;
      try {
        const res = await undoLastAction(userB, 'userb@example.com');
        assert.equal(res.success, false);
        assert.equal(res.nothingToDo, true);
      } finally { pool.getConnection = origGet; }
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
    it('recognises undo phrases (English + romanised Hindi) and only those', () => {
      for (const q of ['undo', 'Undo my last action', 'Wapas kar do', 'undo kar do', 'Cancel my last change', 'revert']) {
        assert.equal(isUndoIntent(q), true, `"${q}" must be recognised as undo`);
      }
      for (const q of ['redo', 'hello', 'delete veggies', 'I don\'t want to undo anything', 'how do I undo my budget?']) {
        assert.equal(isUndoIntent(q), false, `"${q}" must NOT be treated as undo`);
      }
    });
    it('recognises redo phrases (English + romanised Hindi) and only those', () => {
      for (const q of ['redo', 'redo my last action', 'Dobara apply karo', 'dobara kar do', 'phir se karo']) {
        assert.equal(isRedoIntent(q), true, `"${q}" must be recognised as redo`);
      }
      for (const q of ['undo', 'hello', 'delete veggies', 'How do I redo?']) {
        assert.equal(isRedoIntent(q), false, `"${q}" must NOT be treated as redo`);
      }
    });
  });

  // 6. Security & integrity guarantees (isolated mocks — no DB, no email, no network)
  describe('6. Security: atomicity, email ordering, concurrency', () => {
    const TXN_ROW = {
      id: 77, user_id: userA, category_id: 1, category_name: 'Food', amount: 500,
      note: 'Pizza dinner', transaction_type: 'expense', expense_date: '2026-11-28',
      is_recurring: 0, recurring_transaction_id: null, goal_id: null, created_at: null,
    };

    it('A. expense-deletion failure rolls back: no commit, original error preserved, snapshot rolled back', async () => {
      const events = [];
      const ORIGINAL_ERROR = new Error('simulated expense DELETE failure');
      let snapshotWritten = false;
      const conn = {
        beginTransaction: async () => { events.push('begin'); },
        query: async (sql) => {
          if (sql.includes('SELECT e.id') && sql.includes('FOR UPDATE')) return [[TXN_ROW], []];
          if (sql.includes('COALESCE(MAX(seq)')) return [[{ next_seq: 1 }], []];
          if (sql.includes("SET state = 'invalidated'")) return [{ affectedRows: 0 }];
          if (sql.includes('INSERT INTO ai_action_history')) { snapshotWritten = true; return [{ affectedRows: 1 }]; }
          if (sql.includes('DELETE FROM expenses')) throw ORIGINAL_ERROR;
          if (sql.includes('DELETE FROM notifications')) return [{ affectedRows: 0 }];
          return [];
        },
        commit: async () => { events.push('commit'); },
        // Simulate a rollback that ALSO fails — it must not mask the original error.
        rollback: async () => { events.push('rollback'); throw new Error('rollback exploded'); },
        release: async () => { events.push('release'); },
      };
      const origGet = pool.getConnection;
      const origQuery = pool.query;
      pool.getConnection = async () => conn;
      pool.query = async (sql) => {
        if (sql.includes('SELECT e.id') && sql.includes('e.id = ? AND e.user_id = ?')) return [[TXN_ROW], []];
        return [[]];
      };
      const realErr = console.error;
      const logs = [];
      console.error = (...args) => logs.push(args.map(String).join(' '));
      sideEffectLog.length = 0;
      try {
        const res = await executeDeleteTransaction(userA, userAEmail, { transaction_id: 77 });
        assert.equal(res.success, false);
        assert.equal(res.deleted, undefined, 'delete must not report success');
        assert.ok(!events.includes('commit'), 'commit must never run after a failed delete');
        assert.ok(events.includes('rollback'), 'transaction must be rolled back');
        assert.ok(snapshotWritten, 'the snapshot INSERT is attempted inside the transaction');
        const logText = logs.join('\n');
        assert.ok(logText.includes('Rollback failed: rollback exploded'), 'rollback failure is logged separately');
        assert.ok(
          logText.includes('simulated expense DELETE failure'),
          `original error must be preserved, got:\n${logText}`
        );
        assert.deepEqual(sideEffectLog, [], 'no budget email after rollback');
      } finally {
        console.error = realErr;
        pool.getConnection = origGet;
        pool.query = origQuery;
      }
    });

    it('B. checkAndSendBudgetEmails runs only after a successful commit', async () => {
      const origGet = pool.getConnection;
      const origQuery = pool.query;
      pool.query = async (sql) => {
        if (sql.includes('SELECT e.id') && sql.includes('e.id = ? AND e.user_id = ?')) return [[TXN_ROW], []];
        return [[]];
      };
      pool.getConnection = async () => ({
        beginTransaction: async () => {},
        query: async (sql) => {
          if (sql.includes('SELECT e.id') && sql.includes('FOR UPDATE')) return [[TXN_ROW], []];
          if (sql.includes('COALESCE(MAX(seq)')) return [[{ next_seq: 1 }], []];
          if (sql.includes("SET state = 'invalidated'")) return [{ affectedRows: 0 }];
          if (sql.includes('INSERT INTO ai_action_history')) return [{ affectedRows: 1 }];
          if (sql.includes('DELETE FROM expenses')) return [{ affectedRows: 1 }];
          if (sql.includes('DELETE FROM notifications')) return [{ affectedRows: 0 }];
          return [];
        },
        commit: async () => { sideEffectLog.push('commit'); },
        rollback: async () => { sideEffectLog.push('rollback'); },
        release: async () => {},
      });
      try {
        sideEffectLog.length = 0;
        const okRes = await executeDeleteTransaction(userA, userAEmail, { transaction_id: 77 });
        assert.equal(okRes.success, true);
        assert.deepEqual(sideEffectLog, ['commit', 'email'], 'email must fire only after commit');

        // A missing target never opens a transaction, so nothing is emailed.
        sideEffectLog.length = 0;
        pool.query = async () => [[], []];
        const failRes = await executeDeleteTransaction(userA, userAEmail, { transaction_id: 4242 });
        assert.equal(failRes.success, false);
        assert.deepEqual(sideEffectLog, [], 'a not-found delete triggers no email');
      } finally {
        pool.getConnection = origGet;
        pool.query = origQuery;
        sideEffectLog.length = 0;
      }
    });

    it('C. two simultaneous undos: exactly one reverses the action (guarded state transition)', async () => {
      const state = { value: 'applied' };
      const commits = [];
      const makeConn = () => ({
        beginTransaction: async () => {},
        query: async (sql, params) => {
          if (sql.includes('FROM ai_action_history') && sql.includes('FOR UPDATE')) {
            return state.value === 'applied'
              ? [[{ id: 1, action_type: 'delete', payload: JSON.stringify({ expense: TXN_ROW }) }], []]
              : [[], []];
          }
          if (sql.includes('INSERT INTO expenses')) return [{ affectedRows: 1 }];
          if (sql.includes('UPDATE ai_action_history SET state')) {
            if (state.value !== params[3]) return [{ affectedRows: 0 }];
            state.value = params[0];
            return [{ affectedRows: 1 }];
          }
          if (sql.includes('FROM expenses e')) return [[{ ...TXN_ROW }], []];
          return [];
        },
        commit: async () => { commits.push('commit'); },
        rollback: async () => {},
        release: async () => {},
      });
      const origGet = pool.getConnection;
      pool.getConnection = async () => makeConn();
      try {
        const [r1, r2] = await Promise.all([
          undoLastAction(userA, userAEmail),
          undoLastAction(userA, userAEmail),
        ]);
        const winners = [r1, r2].filter((r) => r.success === true);
        const losers = [r1, r2].filter((r) => r.success === false);
        assert.equal(winners.length, 1, 'exactly one undo may win the state transition');
        assert.equal(losers.length, 1, 'the other undo must be rejected');
        assert.equal(state.value, 'undone', 'the action moves to undone exactly once');
        assert.equal(commits.length, 1, 'only the winner commits');
      } finally {
        pool.getConnection = origGet;
      }
    });
  });

  after(async () => { await pool.end(); });
});
