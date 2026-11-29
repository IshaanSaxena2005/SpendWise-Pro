const crypto = require('crypto');
const pool = require('../config/db');
const { DEMO_EMAIL } = require('../config/constants');
const { identifyTransaction } = require('./transactionEditService');
const { checkAndSendBudgetEmails } = require('./emailNotificationService');

// In-memory pending deletion tokens (short-lived, 10 minutes)
// Key: token, Value: { userId, transactionId, transaction, expiresAt }
const pendingDeletions = new Map();

// Cleanup expired tokens periodically
setInterval(() => {
  const now = Date.now();
  for (const [token, data] of pendingDeletions.entries()) {
    if (data.expiresAt < now) {
      pendingDeletions.delete(token);
    }
  }
}, 60000).unref();

/**
 * Phase D: Prepare Deletion (Turn 1 / Request Confirmation)
 * Identifies the transaction, verifies ownership, and returns a secure confirmation prompt & token.
 * NEVER deletes immediately without confirmation.
 */
async function prepareDeleteTransaction(userId, userEmail, deleteParams = {}) {
  if (userEmail === DEMO_EMAIL) {
    return {
      success: false,
      message: 'Demo mode is read-only. Please create your own account to delete transactions.',
    };
  }

  // 1. Identify the transaction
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

  // 2. Generate a secure, single-use confirmation token
  const confirmToken = crypto.randomUUID();
  pendingDeletions.set(confirmToken, {
    userId: Number(userId),
    transactionId: Number(transactionId),
    transaction: txn,
    expiresAt: Date.now() + 10 * 60 * 1000, // 10 minutes
  });

  return {
    success: true,
    requires_confirmation: true,
    confirm_token: confirmToken,
    transaction: txn,
    message: `Are you sure you want to delete this ${txn.transaction_type} of ₹${txn.amount} (${txn.category_name} – "${txn.description}" on ${txn.expense_date})? Please confirm to proceed.`,
  };
}

/**
 * Phase D: Confirm & Execute Deletion
 * Validates the confirmation token or explicit verified transaction ID, re-verifies ownership,
 * executes DELETE in database, cleans up notifications, and notifies budget emails.
 */
async function executeConfirmDelete(userId, userEmail, confirmParams = {}) {
  if (userEmail === DEMO_EMAIL) {
    return {
      success: false,
      message: 'Demo mode is read-only. Please create your own account to delete transactions.',
    };
  }

  let transactionId = null;
  let txnDetails = null;

  // 1. Check if confirm_token is provided
  if (confirmParams.confirm_token) {
    const pending = pendingDeletions.get(confirmParams.confirm_token);
    if (!pending) {
      return {
        success: false,
        message: 'Deletion request expired or already processed. Please initiate deletion again.',
      };
    }

    if (pending.userId !== Number(userId)) {
      return {
        success: false,
        message: 'Unauthorized confirmation token.',
      };
    }

    transactionId = pending.transactionId;
    txnDetails = pending.transaction;
    // Invalidate token immediately
    pendingDeletions.delete(confirmParams.confirm_token);
  } else if (confirmParams.transaction_id && confirmParams.confirmed === true) {
    // Explicit confirmed call with verified transaction ID
    transactionId = Number(confirmParams.transaction_id);
  } else {
    return {
      success: false,
      message: 'Deletion requires explicit confirmation.',
    };
  }

  if (!transactionId || isNaN(transactionId)) {
    return { success: false, message: 'Invalid transaction ID for deletion.' };
  }

  // 2. Verify ownership and fetch details if not already in memory
  if (!txnDetails) {
    const [rows] = await pool.query(
      `SELECT e.id, e.amount, e.note, e.title, e.transaction_type, e.expense_date, c.name AS category_name
       FROM expenses e
       LEFT JOIN categories c ON e.category_id = c.id
       WHERE e.id = ? AND e.user_id = ?`,
      [transactionId, userId]
    );

    if (rows.length === 0) {
      return {
        success: false,
        message: 'Transaction not found or already deleted.',
      };
    }

    txnDetails = {
      id: Number(rows[0].id),
      amount: Number(rows[0].amount),
      description: rows[0].note || rows[0].title || '',
      category_name: rows[0].category_name || 'Uncategorized',
      expense_date: rows[0].expense_date instanceof Date ? rows[0].expense_date.toISOString().split('T')[0] : String(rows[0].expense_date).split('T')[0],
      transaction_type: rows[0].transaction_type,
    };
  }

  // 3. Execute DELETE with strict user_id scoping
  const [result] = await pool.query(
    'DELETE FROM expenses WHERE id = ? AND user_id = ?',
    [transactionId, userId]
  );

  if (result.affectedRows === 0) {
    return {
      success: false,
      message: 'Transaction could not be deleted or was already removed.',
    };
  }

  // 4. Defensive cleanup: remove anomaly alerts linked to this expense
  try {
    await pool.query(
      `DELETE FROM notifications WHERE user_id = ? AND expense_id = ? AND type = 'anomaly'`,
      [userId, transactionId]
    );
  } catch (cleanupErr) {
    console.error('[DeleteTransaction] Anomaly notification cleanup failed:', cleanupErr.message);
  }

  // 5. Fire-and-forget: recheck budget usage
  checkAndSendBudgetEmails(userId).catch(() => {});

  return {
    success: true,
    deleted: true,
    transaction: txnDetails,
    message: `Deleted ${txnDetails.transaction_type} of ₹${txnDetails.amount} (${txnDetails.category_name} – "${txnDetails.description}") successfully.`,
  };
}

module.exports = {
  prepareDeleteTransaction,
  executeConfirmDelete,
  pendingDeletions,
};
