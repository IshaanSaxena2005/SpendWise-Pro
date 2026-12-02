// Transaction Delete Service.
//
// Replaces the old two-step confirmation-token flow (migration 011) with a
// single, immediate, reversible deletion:
//
//   - identify the target (owner-scoped) → snapshot the FULL expense row →
//     record a 'delete' action in ai_action_history → delete the expense.
//     All of it inside ONE database transaction, so the snapshot always exists
//     before the row disappears (the deletion is never unrecoverable).
//   - "undo" restores the snapshot in place (same id, exact original values).
//
// Security / integrity guarantees:
//   - Every statement is scoped by user_id; ownership is re-verified.
//   - The row is locked (SELECT ... FOR UPDATE) before it is touched, so two
//     concurrent deletes cannot both act on it.
//   - Budget email is triggered only AFTER a successful commit.
//   - No model-generated flag authorises anything here.

const pool = require('../config/db');
const { DEMO_EMAIL } = require('../config/constants');
const { identifyTransaction } = require('./transactionEditService');
const { insertActionWithConn, buildExpenseSnapshot } = require('./aiActionHistoryService');
const { checkAndSendBudgetEmails } = require('./emailNotificationService');

/**
 * Delete a transaction immediately and reversibly.
 * Returns:
 *   { success:true, deleted:true, transaction }
 *   { success:false, status:'not_found'|'ambiguous', message, matches? }
 *   { success:false, message }               – failure (nothing deleted)
 */
async function executeDeleteTransaction(userId, userEmail, deleteParams = {}) {
  // Demo-mode guard – first check, before any DB access.
  if (userEmail === DEMO_EMAIL) {
    return {
      success: false,
      message: 'Demo mode is read-only. Please create your own account to delete transactions.',
    };
  }

  const uid = Number(userId);

  // 1. Identify the transaction (owner-scoped).
  const targetResult = await identifyTransaction(uid, {
    transaction_id: deleteParams.transaction_id,
    relative_descriptor: deleteParams.relative_descriptor,
    amount: deleteParams.search_amount,
    description: deleteParams.search_description,
    category_name: deleteParams.search_category_name,
    expense_date: deleteParams.search_expense_date,
    transaction_type: deleteParams.search_transaction_type,
  });

  if (targetResult.status === 'not_found') {
    return { success: false, status: 'not_found', message: targetResult.message };
  }
  if (targetResult.status === 'ambiguous') {
    return {
      success: false,
      status: 'ambiguous',
      message: targetResult.message,
      matches: targetResult.matches,
    };
  }

  const transactionId = Number(targetResult.transaction.id);
  const conn = await pool.getConnection();

  try {
    await conn.beginTransaction();

    // 2. Lock and re-read the row inside the transaction. Between identify and
    //    here the row may have moved, so this is the authoritative read.
    const [rows] = await conn.query(
      `SELECT e.id, e.user_id, e.category_id, c.name AS category_name, e.amount,
              e.transaction_type, e.expense_date, e.note, e.is_recurring,
              e.recurring_transaction_id, e.goal_id, e.created_at
         FROM expenses e
         LEFT JOIN categories c ON e.category_id = c.id
        WHERE e.id = ? AND e.user_id = ?
        FOR UPDATE`,
      [transactionId, uid]
    );

    if (!rows.length) {
      await conn.rollback();
      return { success: false, status: 'not_found', message: 'Transaction not found or already deleted.' };
    }

    const snapshot = buildExpenseSnapshot(rows[0]);

    // 3. Record the reversible action in the SAME transaction, so the snapshot
    //    is durable before the row is removed.
    await insertActionWithConn(conn, uid, 'delete', { expense: snapshot });

    // 4. Delete the expense (double-scoped by id AND user_id).
    const [delResult] = await conn.query('DELETE FROM expenses WHERE id = ? AND user_id = ?', [transactionId, uid]);
    if (delResult.affectedRows === 0) {
      await conn.rollback();
      return { success: false, message: 'Transaction could not be deleted or was already removed.' };
    }

    // 5. Best-effort cleanup of related anomaly notifications. Failure here must
    //    NOT roll back the deletion.
    try {
      await conn.query(
        "DELETE FROM notifications WHERE user_id = ? AND expense_id = ? AND type = 'anomaly'",
        [uid, transactionId]
      );
    } catch (cleanupErr) {
      console.error('[DeleteTransaction] Anomaly notification cleanup failed:', cleanupErr.message);
    }

    // 6. Commit. Only now is the deletion visible.
    await conn.commit();

    // Fire-and-forget: outside the transaction so failure cannot roll it back.
    checkAndSendBudgetEmails(uid).catch((emailErr) => {
      console.error('[DeleteTransaction] Budget email check failed:', emailErr.message);
    });

    const txnDetails = {
      id: snapshot.id,
      amount: snapshot.amount,
      description: snapshot.note || '',
      category_name: snapshot.category_name || 'Uncategorized',
      expense_date: snapshot.expense_date,
      transaction_type: snapshot.transaction_type,
    };

    return {
      success: true,
      deleted: true,
      transaction: txnDetails,
      message: `Deleted ${txnDetails.transaction_type} of ₹${txnDetails.amount} (${txnDetails.category_name} – "${txnDetails.description}") successfully.`,
    };
  } catch (err) {
    try {
      await conn.rollback();
    } catch (rollbackErr) {
      console.error('[DeleteTransaction] Rollback failed:', rollbackErr.message);
    }
    console.error('[DeleteTransaction] Unexpected error:', err.code || 'UNKNOWN', err.message);
    return { success: false, message: 'Internal server error during deletion.' };
  } finally {
    conn.release();
  }
}

module.exports = {
  executeDeleteTransaction,
};
