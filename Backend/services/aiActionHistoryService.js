// AI Action History & Undo/Redo service.
//
// Every AI-driven transaction mutation (create / edit / delete) is recorded in
// `ai_action_history` (migration 012) so the user can reverse it with a natural
// "undo" and reapply it with "redo".
//
// Undo/redo stack (per user, ordered by monotonic `seq`):
//   applied     – in effect; the HIGHEST seq is the next undo
//   undone      – reversed; the LOWEST seq is the next redo
//   invalidated – was undone, then superseded by a newer mutation (not redoable)
//
// Integrity & concurrency:
//   - Deletion is reversible WITHOUT a soft-delete column: the full expense row
//     is snapshotted into `payload` inside the same transaction that deletes it,
//     so the data always survives (see transactionDeleteService).
//   - Every operation is scoped to `user_id`; a user can never touch another
//     user's action or transaction.
//   - record / undo / redo all serialise on the MAX(seq) ... FOR UPDATE gap lock
//     of uq_ai_action_user_seq, so two concurrent requests cannot double-apply.
//   - The state transition is guarded by `WHERE state = 'applied'` (or
//     'undone'); a 0-row update means someone else already moved it → abort.
//   - A failure in the middle rolls the whole operation back: the transaction
//     row and the history state always change together.

const pool = require('../config/db');
const { DEMO_EMAIL } = require('../config/constants');

const ACTION_TYPES = ['create', 'edit', 'delete'];

function toDateString(value) {
  if (value instanceof Date) return value.toISOString().split('T')[0];
  return String(value).split('T')[0];
}

/**
 * Normalise an expenses row (optionally joined with categories.name) into the
 * plain snapshot persisted in `payload` and used to restore the row.
 */
function buildExpenseSnapshot(row) {
  return {
    id: Number(row.id),
    user_id: Number(row.user_id),
    category_id: row.category_id === null || row.category_id === undefined ? null : Number(row.category_id),
    category_name: row.category_name || null,
    amount: Number(row.amount),
    expense_date: toDateString(row.expense_date),
    note: row.note === undefined ? null : row.note,
    is_recurring: row.is_recurring === undefined ? false : Boolean(row.is_recurring),
    recurring_transaction_id:
      row.recurring_transaction_id === null || row.recurring_transaction_id === undefined
        ? null
        : Number(row.recurring_transaction_id),
    goal_id: row.goal_id === null || row.goal_id === undefined ? null : Number(row.goal_id),
    transaction_type: row.transaction_type || 'expense',
    // Kept for audit only; the restored row gets a fresh created_at (see
    // README-style note in the module docstring above).
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at || null,
  };
}

/** Next per-user sequence number, taking the range lock that serialises writers. */
async function nextSeq(conn, userId) {
  const [rows] = await conn.query(
    'SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM ai_action_history WHERE user_id = ? FOR UPDATE',
    [userId]
  );
  return Number(rows[0].next_seq);
}

/**
 * Persist one action inside a caller-supplied transaction.
 * Also invalidates any redoable (undone) rows: a new mutation supersedes them.
 */
async function insertActionWithConn(conn, userId, actionType, payload) {
  const seq = await nextSeq(conn, userId);
  await conn.query(
    "UPDATE ai_action_history SET state = 'invalidated' WHERE user_id = ? AND state = 'undone'",
    [userId]
  );
  await conn.query(
    'INSERT INTO ai_action_history (user_id, seq, action_type, state, payload) VALUES (?, ?, ?, ?, ?)',
    [userId, seq, actionType, 'applied', JSON.stringify(payload)]
  );
  return seq;
}

/**
 * Record an action in its own transaction (used by the create/edit paths, which
 * are not otherwise transactional). Best-effort by contract: callers treat a
 * failure as "the mutation stands but is not undoable" and must log it.
 */
async function recordAction(userId, actionType, payload) {
  if (!ACTION_TYPES.includes(actionType)) {
    throw new Error(`Invalid action type: ${actionType}`);
  }
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const seq = await insertActionWithConn(conn, Number(userId), actionType, payload);
    await conn.commit();
    return { success: true, seq };
  } catch (err) {
    try {
      await conn.rollback();
    } catch (rollbackErr) {
      console.error('[AiActionHistory] rollback failed:', rollbackErr.message);
    }
    console.error('[AiActionHistory] recordAction failed:', err.code || 'UNKNOWN', err.message);
    return { success: false, message: 'Could not record the action for undo.' };
  } finally {
    conn.release();
  }
}

/** Re-insert a snapshotted expense row, preserving its original id. */
async function insertExpenseSnapshot(conn, snap) {
  await conn.query(
    `INSERT INTO expenses
       (id, user_id, category_id, amount, expense_date, note, is_recurring, recurring_transaction_id, goal_id, transaction_type)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      snap.id,
      snap.user_id,
      snap.category_id,
      snap.amount,
      snap.expense_date,
      snap.note,
      snap.is_recurring ? 1 : 0,
      snap.recurring_transaction_id,
      snap.goal_id,
      snap.transaction_type || 'expense',
    ]
  );
}

async function deleteExpenseScoped(conn, userId, id) {
  const [res] = await conn.query('DELETE FROM expenses WHERE id = ? AND user_id = ?', [id, userId]);
  return res.affectedRows;
}

async function applyExpenseFields(conn, userId, id, fields) {
  const [res] = await conn.query(
    `UPDATE expenses
        SET amount = ?, category_id = ?, note = ?, expense_date = ?, transaction_type = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND user_id = ?`,
    [
      fields.amount,
      fields.category_id,
      fields.note,
      fields.expense_date,
      fields.transaction_type || 'expense',
      id,
      userId,
    ]
  );
  return res.affectedRows;
}

/**
 * Reverse an applied action. Returns { ok, message, expense } — `expense` is the
 * resulting row (null when the action is a create being undone / delete redone).
 */
async function revertAction(conn, userId, actionType, payload) {
  if (actionType === 'create') {
    const snap = payload.expense;
    const affected = await deleteExpenseScoped(conn, userId, snap.id);
    if (affected === 0) {
      return { ok: false, message: 'That expense no longer exists, so the action can no longer be undone.' };
    }
    return { ok: true, expense: null };
  }

  if (actionType === 'delete') {
    const snap = payload.expense;
    await insertExpenseSnapshot(conn, snap);
    return { ok: true, expense: snap };
  }

  // edit → restore the pre-edit values
  const before = payload.before;
  const affected = await applyExpenseFields(conn, userId, before.id, before);
  if (affected === 0) {
    return { ok: false, message: 'That transaction no longer exists, so the action can no longer be undone.' };
  }
  return { ok: true, expense: { ...before, category_name: before.category_name } };
}

/** Re-apply an undone action. */
async function reapplyAction(conn, userId, actionType, payload) {
  if (actionType === 'create') {
    const snap = payload.expense;
    await insertExpenseSnapshot(conn, snap);
    return { ok: true, expense: snap };
  }

  if (actionType === 'delete') {
    const snap = payload.expense;
    const affected = await deleteExpenseScoped(conn, userId, snap.id);
    if (affected === 0) {
      return { ok: false, message: 'That transaction is already gone; there is nothing to redo.' };
    }
    return { ok: true, expense: null };
  }

  // edit → re-apply the post-edit values
  const after = payload.after;
  const affected = await applyExpenseFields(conn, userId, after.id, after);
  if (affected === 0) {
    return { ok: false, message: 'That transaction no longer exists, so the action can no longer be redone.' };
  }
  return { ok: true, expense: { ...after, category_name: after.category_name } };
}

async function resolveExpenseAfter(conn, userId, expense) {
  if (!expense || !expense.id) return expense;
  const [rows] = await conn.query(
    `SELECT e.id, e.user_id, e.category_id, c.name AS category_name, e.amount,
            e.transaction_type, e.expense_date, e.note
       FROM expenses e
       LEFT JOIN categories c ON e.category_id = c.id
      WHERE e.id = ? AND e.user_id = ?`,
    [expense.id, userId]
  );
  if (!rows.length) return expense;
  return {
    id: Number(rows[0].id),
    amount: Number(rows[0].amount),
    category_name: rows[0].category_name || expense.category_name || 'Uncategorized',
    description: rows[0].note || '',
    expense_date: toDateString(rows[0].expense_date),
    transaction_type: rows[0].transaction_type,
  };
}

async function moveTopAction(userId, userEmail, direction) {
  if (userEmail === DEMO_EMAIL) {
    return {
      success: false,
      message: 'Demo mode is read-only. Please create your own account to undo or redo actions.',
    };
  }

  const uid = Number(userId);
  const isUndo = direction === 'undo';
  // Undo pops the newest applied action; redo pops the OLDEST undone action
  // (i.e. the one that was undone most recently, since undo walks downward).
  const fromState = isUndo ? 'applied' : 'undone';
  const toState = isUndo ? 'undone' : 'applied';
  const order = isUndo ? 'DESC' : 'ASC';

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    // Lock the whole per-user ordering range first so a concurrent record/undo
    // cannot interleave between selecting and mutating the stack.
    const [topRows] = await conn.query(
      `SELECT id, action_type, payload
         FROM ai_action_history
        WHERE user_id = ? AND state = ?
        ORDER BY seq ${order}
        LIMIT 1
        FOR UPDATE`,
      [uid, fromState]
    );

    if (!topRows.length) {
      await conn.rollback();
      return {
        success: false,
        nothingToDo: true,
        message: isUndo
          ? 'There is nothing to undo — no recent action is available.'
          : 'There is nothing to redo — no recently undone action is available.',
      };
    }

    const row = topRows[0];
    let payload;
    try {
      payload = JSON.parse(row.payload);
    } catch {
      await conn.rollback();
      return { success: false, message: 'Stored action data is unreadable, so it cannot be reversed.' };
    }

    const outcome = isUndo
      ? await revertAction(conn, uid, row.action_type, payload)
      : await reapplyAction(conn, uid, row.action_type, payload);

    if (!outcome.ok) {
      await conn.rollback();
      return { success: false, message: outcome.message };
    }

    // Atomic, single-use state transition: only flips if still in `fromState`.
    const [stateRes] = await conn.query(
      'UPDATE ai_action_history SET state = ? WHERE id = ? AND user_id = ? AND state = ?',
      [toState, row.id, uid, fromState]
    );
    if (stateRes.affectedRows !== 1) {
      await conn.rollback();
      return { success: false, message: 'The action was already changed by another request.' };
    }

    const transaction = await resolveExpenseAfter(conn, uid, outcome.expense);

    await conn.commit();
    return {
      success: true,
      actionType: row.action_type,
      transaction,
    };
  } catch (err) {
    try {
      await conn.rollback();
    } catch (rollbackErr) {
      console.error('[AiActionHistory] rollback failed:', rollbackErr.message);
    }
    if (err && (err.code === 'ER_DUP_ENTRY' || err.errno === 1062)) {
      return { success: false, message: 'That transaction could not be restored because it already exists.' };
    }
    console.error('[AiActionHistory] moveTopAction failed:', err.code || 'UNKNOWN', err.message);
    return { success: false, message: 'The action could not be completed. Nothing was changed.' };
  } finally {
    conn.release();
  }
}

const undoLastAction = (userId, userEmail) => moveTopAction(userId, userEmail, 'undo');
const redoLastAction = (userId, userEmail) => moveTopAction(userId, userEmail, 'redo');

/**
 * Most recent action for display / diagnostics (no state change). Scoped to the
 * user; returns null when the history is empty.
 */
async function getLatestAction(userId) {
  const [rows] = await pool.query(
    'SELECT action_type, state, seq FROM ai_action_history WHERE user_id = ? ORDER BY seq DESC LIMIT 1',
    [Number(userId)]
  );
  return rows.length ? rows[0] : null;
}

module.exports = {
  recordAction,
  insertActionWithConn,
  buildExpenseSnapshot,
  undoLastAction,
  redoLastAction,
  getLatestAction,
};
