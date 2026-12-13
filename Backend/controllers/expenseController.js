const pool = require('../config/db');
const { checkAnomaly, createAnomalyNotificationOnce } = require('../services/anomalyService');
const { DEMO_EMAIL } = require('../config/constants');
const learningService = require('../services/learningService');
const { learnFromUserChoice } = learningService;
const { checkAndSendBudgetEmails } = require('../services/emailNotificationService');

const addExpense = async (req, res) => {
  try {
    if (req.user.email === DEMO_EMAIL) {
      return res.status(403).json({
        success: false,
        message: 'Demo mode is read-only. Create your own account to manage personal finances.'
      });
    }

    const userId = req.user.id;
    const { category_id, amount, expense_date, note, title, notes, is_recurring, recurring_transaction_id, goal_id, transaction_type } = req.body;
    // `note` stores the transaction description; `notes` stores the separate
    // optional notes field (NULL when the user entered none — never a copy of
    // the description).
    const expenseNote = note && note.trim() ? note : (title || '');
    const expenseNotes = typeof notes === 'string' && notes.trim() ? notes.trim() : null;
    const txnType = transaction_type === 'income' ? 'income' : 'expense';

    const [insertResult] = await pool.query(
      'INSERT INTO expenses (user_id, category_id, amount, expense_date, note, notes, is_recurring, recurring_transaction_id, goal_id, transaction_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [userId, category_id, amount, expense_date, expenseNote, expenseNotes, is_recurring || false, recurring_transaction_id || null, goal_id || null, txnType]
    );
    const expenseId = insertResult.insertId;

    const merchantName = title || note || '';
    if (merchantName) {
      await learnFromUserChoice(userId, merchantName, category_id);
    }

    // The new expense id is passed so it can be excluded from its own history
    // and linked to any anomaly notification it triggers.
    const anomaly = await checkAnomaly(userId, amount, category_id, expenseId);
    if (anomaly.is_anomaly) {
      const [categories] = await pool.query(
        'SELECT name FROM categories WHERE id = ?',
        [category_id]
      );
      const categoryName = categories[0]?.name || 'Unknown';

      // Linked to the expense (expense_id) so the alert dies with it, and
      // deduplicated (Phase 8) inside the service helper.
      await createAnomalyNotificationOnce(
        userId,
        expenseId,
        'Unusual spending detected',
        `Your transaction of ₹${amount} in ${categoryName} is unusually high.`
      );
    }

    res.json({
      success: true,
      message: 'Expense added',
      is_anomaly: anomaly.is_anomaly
    });

    // Fire-and-forget: budget threshold emails must never block or break the API.
    // The service self-catches all errors; the extra .catch() is belt-and-suspenders.
    checkAndSendBudgetEmails(userId).catch(() => {});
  } catch (err) {
    res.status(500).json({
      success: false,
      message: err.message,
    });
  }
};

const getExpenses = async (req, res) => {
  try {
    const userId = req.user.id;

    const [expenses] = await pool.query(
      `SELECT
        e.id,
        e.user_id,
        e.category_id,
        c.name AS category_name,
        e.amount,
        e.expense_date,
        e.note,
        e.notes,
        e.is_recurring,
        e.recurring_transaction_id,
        e.goal_id,
        g.name AS goal_title,
        e.transaction_type,
        e.created_at,
        e.updated_at
      FROM expenses e
      JOIN categories c ON c.id = e.category_id
      LEFT JOIN goals g ON g.id = e.goal_id
      WHERE e.user_id = ?
      ORDER BY e.expense_date DESC, e.id DESC`,
      [userId]
    );

    res.json({
      success: true,
      expenses,
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      message: err.message,
    });
  }
};

const updateExpense = async (req, res) => {
  try {
    if (req.user.email === DEMO_EMAIL) {
      return res.status(403).json({
        success: false,
        message: 'Demo mode is read-only. Create your own account to manage personal finances.'
      });
    }

    const userId = req.user.id;
    const { id } = req.params;
    const { amount, category_id, expense_date, note, title, notes, goal_id, transaction_type, is_recurring, recurring_transaction_id } = req.body;
    const expenseNote = note || title;
    // `notes` is only written when the client actually sends the field, so
    // callers that predate the separate notes column keep their stored notes.
    const hasNotesField = notes !== undefined;
    const expenseNotes = typeof notes === 'string' && notes.trim() ? notes.trim() : null;

    const fields = ['amount = ?', 'category_id = ?', 'expense_date = ?', 'note = ?'];
    const params = [amount, category_id, expense_date, expenseNote];

    if (hasNotesField) {
      fields.push('notes = ?');
      params.push(expenseNotes);
    }

    if (goal_id !== undefined) {
      fields.push('goal_id = ?');
      params.push(goal_id || null);
    }

    if (transaction_type !== undefined) {
      fields.push('transaction_type = ?');
      params.push(transaction_type === 'income' ? 'income' : 'expense');
    }

    if (is_recurring !== undefined) {
      fields.push('is_recurring = ?');
      params.push(Boolean(is_recurring));
    }

    if (recurring_transaction_id !== undefined) {
      fields.push('recurring_transaction_id = ?');
      params.push(recurring_transaction_id || null);
    }

    params.push(id, userId);

    // Capture the pre-update category so we can distinguish a genuine category
    // correction (old != new) from a same-category update (acceptance).
    const [existingRows] = await pool.query(
      'SELECT category_id FROM expenses WHERE id = ? AND user_id = ?',
      [id, userId]
    );
    const oldCategoryId = existingRows.length > 0 ? Number(existingRows[0].category_id) : null;

    const [result] = await pool.query(
      `UPDATE expenses SET ${fields.join(', ')} WHERE id = ? AND user_id = ?`,
      params
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({
        success: false,
        message: 'Expense not found',
      });
    }

    const merchantName = title || note || '';
    if (merchantName) {
      // A genuine correction means the user moved an EXISTING transaction to a
      // DIFFERENT category. A same-category update is acceptance/reinforcement,
      // and the first categorization at create time is also acceptance.
      const isCorrection =
        oldCategoryId !== null && Number(category_id) !== oldCategoryId;
      await learnFromUserChoice(userId, merchantName, category_id, {
        isCorrection,
      });
    }

    res.json({
      success: true,
      message: 'Expense updated',
    });

    // Fire-and-forget: recompute budget usage and send threshold emails if crossed.
    checkAndSendBudgetEmails(userId).catch(() => {});
  } catch (err) {
    res.status(500).json({
      success: false,
      message: err.message,
    });
  }
};

const deleteExpense = async (req, res) => {
  try {
    if (req.user.email === DEMO_EMAIL) {
      return res.status(403).json({
        success: false,
        message: 'Demo mode is read-only. Create your own account to manage personal finances.'
      });
    }

    const userId = req.user.id;
    const { id } = req.params;

    const [result] = await pool.query(
      'DELETE FROM expenses WHERE id = ? AND user_id = ?',
      [id, userId]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({
        success: false,
        message: 'Expense not found',
      });
    }

    // Defensive cleanup: the notifications.expense_id FK already cascades this
    // deletion, so here it normally affects 0 rows. It covers databases where
    // the FK could not be added (legacy/limited-permission deployments) so a
    // deleted expense can never leave a stale anomaly alert behind.
    try {
      await pool.query(
        `DELETE FROM notifications WHERE user_id = ? AND expense_id = ? AND type = 'anomaly'`,
        [userId, id]
      );
    } catch (cleanupErr) {
      console.error('Anomaly notification cleanup after expense delete failed:', cleanupErr);
    }

    res.json({
      success: true,
      message: 'Expense deleted',
    });

    // Fire-and-forget: recalculate budget usage after deletion.
    // No new threshold emails will be sent for already-reached thresholds
    // because email_events deduplication prevents duplicate sends.
    checkAndSendBudgetEmails(userId).catch(() => {});
  } catch (err) {
    res.status(500).json({
      success: false,
      message: err.message,
    });
  }
};

module.exports = {
  addExpense,
  getExpenses,
  updateExpense,
  deleteExpense,
};
