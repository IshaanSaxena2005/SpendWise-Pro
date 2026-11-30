// Transaction Delete Service – Phase D (secure confirmation)
// Replaces in‑memory pendingDeletions with persistent DB‑backed tokens.
// Migration 011 (transaction_delete_tokens) must be applied before use.

const crypto = require('crypto');
const pool = require('../config/db');
const { DEMO_EMAIL } = require('../config/constants');
const { identifyTransaction } = require('./transactionEditService');
const { checkAndSendBudgetEmails } = require('./emailNotificationService');

/**
 * Helper: Insert a new confirmation token row.
 * token    – UUID v4 string
 * expiresAt – Date (now + 10 minutes)
 */
async function storeConfirmationToken(token, userId, transactionId) {
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 min
  await pool.query(
    `INSERT INTO transaction_delete_tokens (token, user_id, transaction_id, expires_at) VALUES (?, ?, ?, ?)`,
    [token, userId, transactionId, expiresAt]
  );
}

/**
 * Phase D: Prepare Deletion – returns a token for UI confirmation.
 */
async function prepareDeleteTransaction(userId, userEmail, deleteParams = {}) {
  if (userEmail === DEMO_EMAIL) {
    return {
      success: false,
      message: 'Demo mode is read-only. Please create your own account to delete transactions.',
    };
  }

  // Identify the transaction (owner‑scoped).
  const targetResult = await identifyTransaction(userId, {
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

  const txn = targetResult.transaction;
  const transactionId = txn.id;

  // Generate a secure, single‑use token and store it.
  const confirmToken = crypto.randomUUID();
  await storeConfirmationToken(confirmToken, Number(userId), Number(transactionId));

  return {
    success: true,
    requires_confirmation: true,
    confirm_token: confirmToken,
    transaction: txn,
    message: `Are you sure you want to delete this ${txn.transaction_type} of ₹${txn.amount} (${txn.category_name} – \"${txn.description}\" on ${txn.expense_date})? Please confirm to proceed.`,
  };
}

/**
 * Phase D: Confirm & Execute Deletion – consumes a stored token atomically
 * inside a single database transaction.
 *
 * Security guarantees:
 *  - Token must exist, belong to the requesting user, be unexpired, and be unused.
 *  - Expense ownership is re‑verified against userId before deletion.
 *  - The whole sequence (claim token → delete expense → cleanup) is wrapped in one
 *    DB transaction; any failure rolls back all changes.
 *  - Budget email is triggered ONLY after a successful commit.
 *  - No model‑generated "confirmed" flag is trusted.
 */
async function executeConfirmDelete(userId, userEmail, confirmParams = {}) {
  // Demo‑mode guard – must be the first check, before any DB access.
  if (userEmail === DEMO_EMAIL) {
    return {
      success: false,
      message: 'Demo mode is read-only. Please create your own account to delete transactions.',
    };
  }

  // A confirm_token is mandatory; nothing else can authorize a deletion.
  if (!confirmParams.confirm_token) {
    return { success: false, message: 'Deletion requires explicit confirmation token.' };
  }

  const token = String(confirmParams.confirm_token);
  const uid   = Number(userId);

  const conn = await pool.getConnection();
  let originalError = null;

  try {
    await conn.beginTransaction();

    // ----------------------------------------------------------------
    // 1. Atomically consume the token (single‑use, user‑scoped, expiry).
    //    The UPDATE only succeeds when ALL four conditions are met:
    //      • token matches
    //      • belongs to this user
    //      • not yet expired
    //      • not already used
    // ----------------------------------------------------------------
    const [upd] = await conn.query(
      `UPDATE transaction_delete_tokens
          SET used_at = CURRENT_TIMESTAMP
        WHERE token    = ?
          AND user_id  = ?
          AND expires_at > CURRENT_TIMESTAMP
          AND used_at IS NULL`,
      [token, uid]
    );

    if (upd.affectedRows !== 1) {
      await conn.rollback();
      return {
        success: false,
        message: 'Deletion request expired or already processed. Please initiate deletion again.',
      };
    }

    // ----------------------------------------------------------------
    // 2. Retrieve the transaction_id bound to this token (still scoped
    //    to the authenticated user for defence‑in‑depth).
    // ----------------------------------------------------------------
    const [tokenRows] = await conn.query(
      `SELECT transaction_id
         FROM transaction_delete_tokens
        WHERE token = ? AND user_id = ?`,
      [token, uid]
    );

    if (!tokenRows.length) {
      // Should not happen after a successful UPDATE, but guard anyway.
      await conn.rollback();
      return { success: false, message: 'Token record not found after consumption.' };
    }

    const transactionId = Number(tokenRows[0].transaction_id);

    // ----------------------------------------------------------------
    // 3. Verify expense ownership and fetch details for the response.
    // ----------------------------------------------------------------
    const [txRows] = await conn.query(
      `SELECT e.id, e.amount, e.note, e.title, e.transaction_type, e.expense_date,
              c.name AS category_name
         FROM expenses e
         LEFT JOIN categories c ON e.category_id = c.id
        WHERE e.id = ? AND e.user_id = ?`,
      [transactionId, uid]
    );

    if (!txRows.length) {
      await conn.rollback();
      return { success: false, message: 'Transaction not found or already deleted.' };
    }

    const row = txRows[0];
    const txnDetails = {
      id:               Number(row.id),
      amount:           Number(row.amount),
      description:      row.note || row.title || '',
      category_name:    row.category_name || 'Uncategorized',
      expense_date:     row.expense_date instanceof Date
                          ? row.expense_date.toISOString().split('T')[0]
                          : String(row.expense_date).split('T')[0],
      transaction_type: row.transaction_type,
    };

    // ----------------------------------------------------------------
    // 4. Delete the expense (double‑scoped by id AND user_id).
    // ----------------------------------------------------------------
    const [delResult] = await conn.query(
      'DELETE FROM expenses WHERE id = ? AND user_id = ?',
      [transactionId, uid]
    );

    if (delResult.affectedRows === 0) {
      await conn.rollback();
      return { success: false, message: 'Transaction could not be deleted or was already removed.' };
    }

    // ----------------------------------------------------------------
    // 5. Best‑effort cleanup of related anomaly notifications.
    //    Failure here must NOT roll back the deletion.
    // ----------------------------------------------------------------
    try {
      await conn.query(
        `DELETE FROM notifications
          WHERE user_id = ? AND expense_id = ? AND type = 'anomaly'`,
        [uid, transactionId]
      );
    } catch (cleanupErr) {
      console.error('[DeleteTransaction] Anomaly notification cleanup failed:', cleanupErr.message);
      // Intentionally not re‑throwing – deletion still commits.
    }

    // ----------------------------------------------------------------
    // 6. Commit the transaction. Only after this point is the deletion
    //    permanent. Budget email is triggered AFTER the commit.
    // ----------------------------------------------------------------
    await conn.commit();

    // Fire‑and‑forget: runs outside the DB transaction so a failure here
    // cannot roll back the already‑committed deletion.
    checkAndSendBudgetEmails(uid).catch((emailErr) => {
      console.error('[DeleteTransaction] Budget email check failed:', emailErr.message);
    });

    return {
      success: true,
      deleted: true,
      transaction: txnDetails,
      message: `Deleted ${txnDetails.transaction_type} of ₹${txnDetails.amount} (${txnDetails.category_name} – "${txnDetails.description}") successfully.`,
    };

  } catch (err) {
    originalError = err;
    // Attempt rollback; if it also fails, log but do not mask originalError.
    try {
      await conn.rollback();
    } catch (rollbackErr) {
      console.error('[DeleteTransaction] Rollback failed:', rollbackErr.message);
    }
    console.error('[DeleteTransaction] Unexpected error:', originalError);
    return { success: false, message: 'Internal server error during deletion.' };
  } finally {
    conn.release();
  }
}

/**
 * Cancel a pending deletion token without performing the delete.
 * Atomically marks the token used so it cannot be confirmed afterward.
 * Returns { success: true } if the token was cleared, otherwise an error.
 */
async function cancelDeleteToken(userId, token) {
  const [upd] = await pool.query(
    `UPDATE transaction_delete_tokens
        SET used_at = CURRENT_TIMESTAMP
      WHERE token    = ?
        AND user_id  = ?
        AND used_at IS NULL`,
    [String(token), Number(userId)]
  );
  if (upd.affectedRows !== 1) {
    return { success: false, message: 'Token already used, expired, or invalid.' };
  }
  return { success: true, message: 'Deletion cancelled.' };
}

module.exports = {
  prepareDeleteTransaction,
  executeConfirmDelete,
  cancelDeleteToken,
};
