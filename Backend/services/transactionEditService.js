const pool = require('../config/db');
const { DEMO_EMAIL } = require('../config/constants');
const { learnFromUserChoice } = require('./learningService');
const { checkAnomaly, createAnomalyNotificationOnce } = require('./anomalyService');
const { checkAndSendBudgetEmails } = require('./emailNotificationService');
const { recordAction } = require('./aiActionHistoryService');

function getAgentHelpers() {
  return require('./aiAgentService');
}

// Resolve a SEARCH date criterion to a strict YYYY-MM-DD string using the
// application's existing IST date handling (resolveExpenseDate → getIstDate).
// The tool schema advertises relative keywords ("today", "yesterday"), but
// comparing a DATE column to a keyword raises ER_WRONG_VALUE ("Incorrect DATE
// value: 'today'") and kills the whole edit — so keywords are resolved here,
// before SQL. Only known formats/keywords are accepted: resolveExpenseDate
// defaults unknown text to today, which for a SEARCH would silently target the
// wrong day, so unknown input is rejected with a clear message instead.
function resolveSearchDate(raw) {
  const value = String(raw || '').trim();
  if (!value) return { date: null, invalid: false };

  // ISO date, with an optional time suffix — validated, never passed through blind.
  if (/^\d{4}-\d{2}-\d{2}/.test(value)) {
    const date = value.slice(0, 10);
    const [y, m, d] = date.split('-').map(Number);
    const daysInMonth = new Date(y, m, 0).getDate();
    if (m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth) return { date, invalid: false };
    return { date: null, invalid: true };
  }

  // Relative keywords and DD-MM-YYYY go through the shared IST resolver.
  const looksLikeKeyword =
    /\b(?:today|yesterday|day before yesterday|aaj|kal|parso|parson)\b|आज|कल|परसों/i.test(value);
  const looksLikeDmy = /^\d{1,2}[-/]\d{1,2}[-/]\d{4}$/.test(value);
  if (looksLikeKeyword || looksLikeDmy) {
    const { resolveExpenseDate } = getAgentHelpers();
    const resolved = resolveExpenseDate(value, '');
    if (resolved.date) return { date: resolved.date, invalid: false };
  }

  return { date: null, invalid: true };
}

/**
 * Phase D: Transaction Identification & Resolution
 * Accurately finds an existing transaction for a user given flexible search/matching criteria:
 * - transaction_id (explicit numeric ID)
 * - relative_descriptor ("last", "latest", "recent")
 * - amount, description/keyword, category_name, expense_date, transaction_type
 * 
 * Returns:
 * - { status: 'found', transaction: { ... } }
 * - { status: 'ambiguous', matches: [ ... ], message: string }
 * - { status: 'not_found', message: string }
 */
async function identifyTransaction(userId, criteria = {}) {
  const {
    transaction_id,
    relative_descriptor, // 'last' | 'latest'
    amount,
    description,
    category_name,
    expense_date,
    transaction_type,
  } = criteria;

  // 1. If explicit transaction_id is provided, look it up strictly scoped by user_id
  if (transaction_id !== undefined && transaction_id !== null && String(transaction_id).trim() !== '') {
    const numericId = Number(transaction_id);
    if (!Number.isInteger(numericId) || numericId <= 0) {
      return { status: 'not_found', message: `Invalid transaction ID: ${transaction_id}` };
    }

    const [rows] = await pool.query(
      `SELECT e.id, e.user_id, e.category_id, c.name AS category_name, e.amount,
              e.transaction_type, e.expense_date, e.note, e.created_at
       FROM expenses e
       LEFT JOIN categories c ON e.category_id = c.id
       WHERE e.id = ? AND e.user_id = ?`,
      [numericId, userId]
    );

    if (rows.length === 0) {
      return { status: 'not_found', message: `Transaction #${numericId} was not found or does not belong to you.` };
    }

    const row = rows[0];
    return {
      status: 'found',
      transaction: {
        id: Number(row.id),
        amount: Number(row.amount),
        description: row.note || row.title || '',
        category_id: Number(row.category_id),
        category_name: row.category_name || 'Uncategorized',
        expense_date: row.expense_date instanceof Date ? row.expense_date.toISOString().split('T')[0] : String(row.expense_date).split('T')[0],
        transaction_type: row.transaction_type,
        created_at: row.created_at,
      },
    };
  }

  // 2. Relative descriptor: "last" or "latest" transaction
  if (relative_descriptor === 'last' || relative_descriptor === 'latest') {
    let whereClause = 'e.user_id = ?';
    const params = [userId];

    if (transaction_type === 'expense' || transaction_type === 'income') {
      whereClause += ' AND e.transaction_type = ?';
      params.push(transaction_type);
    }

    const [rows] = await pool.query(
      `SELECT e.id, e.user_id, e.category_id, c.name AS category_name, e.amount,
              e.transaction_type, e.expense_date, e.note, e.created_at
       FROM expenses e
       LEFT JOIN categories c ON e.category_id = c.id
       WHERE ${whereClause}
       ORDER BY e.expense_date DESC, e.id DESC
       LIMIT 1`,
      params
    );

    if (rows.length === 0) {
      return { status: 'not_found', message: 'No transactions found in your history.' };
    }

    const row = rows[0];
    return {
      status: 'found',
      transaction: {
        id: Number(row.id),
        amount: Number(row.amount),
        description: row.note || row.title || '',
        category_id: Number(row.category_id),
        category_name: row.category_name || 'Uncategorized',
        expense_date: row.expense_date instanceof Date ? row.expense_date.toISOString().split('T')[0] : String(row.expense_date).split('T')[0],
        transaction_type: row.transaction_type,
        created_at: row.created_at,
      },
    };
  }

  // 3. Search by matching criteria
  let whereClauses = ['e.user_id = ?'];
  const params = [userId];

  if (amount !== undefined && amount !== null && !isNaN(Number(amount))) {
    whereClauses.push('e.amount = ?');
    params.push(Number(amount));
  }

  if (transaction_type === 'expense' || transaction_type === 'income') {
    whereClauses.push('e.transaction_type = ?');
    params.push(transaction_type);
  }

  if (expense_date && typeof expense_date === 'string') {
    const resolvedDate = resolveSearchDate(expense_date);
    if (!resolvedDate.date) {
      return {
        status: 'not_found',
        message: `Could not understand the date "${expense_date}" — please use a date like 2026-12-08, "today", or "yesterday".`,
      };
    }
    whereClauses.push('e.expense_date = ?');
    params.push(resolvedDate.date);
  }

  if (category_name && typeof category_name === 'string' && category_name.trim()) {
    whereClauses.push('c.name LIKE ?');
    params.push(`%${category_name.trim()}%`);
  }

  if (description && typeof description === 'string' && description.trim()) {
    whereClauses.push('e.note LIKE ?');
    params.push(`%${description.trim()}%`);
  }

  const [matches] = await pool.query(
    `SELECT e.id, e.user_id, e.category_id, c.name AS category_name, e.amount,
            e.transaction_type, e.expense_date, e.note, e.created_at
     FROM expenses e
     LEFT JOIN categories c ON e.category_id = c.id
     WHERE ${whereClauses.join(' AND ')}
     ORDER BY e.expense_date DESC, e.id DESC
     LIMIT 5`,
    params
  );

  if (matches.length === 0) {
    return {
      status: 'not_found',
      message: 'No matching transaction found. Please provide more details such as amount, date, or description.',
    };
  }

  if (matches.length === 1) {
    const row = matches[0];
    return {
      status: 'found',
      transaction: {
        id: Number(row.id),
        amount: Number(row.amount),
        description: row.note || row.title || '',
        category_id: Number(row.category_id),
        category_name: row.category_name || 'Uncategorized',
        expense_date: row.expense_date instanceof Date ? row.expense_date.toISOString().split('T')[0] : String(row.expense_date).split('T')[0],
        transaction_type: row.transaction_type,
        created_at: row.created_at,
      },
    };
  }

  // Multiple matches -> Ambiguous, ask for clarification
  const formattedMatches = matches.map((m) => ({
    id: Number(m.id),
    amount: Number(m.amount),
    description: m.note || m.title || '',
    category_name: m.category_name || 'Uncategorized',
    expense_date: m.expense_date instanceof Date ? m.expense_date.toISOString().split('T')[0] : String(m.expense_date).split('T')[0],
    transaction_type: m.transaction_type,
  }));

  return {
    status: 'ambiguous',
    matches: formattedMatches,
    message: `Found ${matches.length} matching transactions. Please specify which one (e.g. by transaction ID, date, or exact amount).`,
  };
}

/**
 * Phase D: Edit Transaction Service
 * Updates specific fields of an existing transaction for the authenticated user.
 * Preserves unchanged fields. Validates ownership and input fields.
 */
async function executeEditTransaction(userId, userEmail, editParams = {}, userQuery = '') {
  if (userEmail === DEMO_EMAIL) {
    return {
      success: false,
      message: 'Demo mode is read-only. Please create your own account to edit transactions.',
    };
  }

  // 1. Identify target transaction
  const targetResult = await identifyTransaction(userId, {
    transaction_id: editParams.transaction_id,
    relative_descriptor: editParams.relative_descriptor,
    amount: editParams.search_amount,
    description: editParams.search_description,
    category_name: editParams.search_category_name,
    expense_date: editParams.search_expense_date,
    transaction_type: editParams.search_transaction_type,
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

  const existingTxn = targetResult.transaction;
  const transactionId = existingTxn.id;

  // 2. Validate and prepare update fields
  const fields = [];
  const params = [];
  let updatedAmount = existingTxn.amount;
  let updatedCategoryId = existingTxn.category_id;
  let updatedCategoryName = existingTxn.category_name;
  let updatedDescription = existingTxn.description;
  let updatedDate = existingTxn.expense_date;
  let updatedTxnType = existingTxn.transaction_type;

  // Check new amount
  if (editParams.new_amount !== undefined && editParams.new_amount !== null) {
    const parsedAmount = Number(editParams.new_amount);
    if (isNaN(parsedAmount) || parsedAmount <= 0) {
      return { success: false, message: 'Updated amount must be a positive number.' };
    }
    updatedAmount = parsedAmount;
    fields.push('amount = ?');
    params.push(updatedAmount);
  }

  // Check new category
  if (editParams.new_category_name && typeof editParams.new_category_name === 'string' && editParams.new_category_name.trim()) {
    const { resolveUserCategory } = getAgentHelpers();
    const resolvedCat = await resolveUserCategory(userId, editParams.new_category_name, userQuery);
    if (!resolvedCat || !resolvedCat.id) {
      return {
        success: false,
        message: `Could not resolve category "${editParams.new_category_name}".`,
      };
    }
    updatedCategoryId = Number(resolvedCat.id);
    updatedCategoryName = resolvedCat.name;
    fields.push('category_id = ?');
    params.push(updatedCategoryId);
  }

  // Check new description
  if (editParams.new_description !== undefined && editParams.new_description !== null) {
    updatedDescription = String(editParams.new_description).trim();
    fields.push('note = ?');
    params.push(updatedDescription);
  }

  // Check new date
  if (editParams.new_expense_date && typeof editParams.new_expense_date === 'string') {
    const { resolveExpenseDate } = getAgentHelpers();
    const resolvedDate = resolveExpenseDate(editParams.new_expense_date, userQuery);
    if (!resolvedDate.date) {
      return { success: false, message: 'Invalid or ambiguous date provided for update.' };
    }
    updatedDate = resolvedDate.date;
    fields.push('expense_date = ?');
    params.push(updatedDate);
  }

  // Check new transaction type
  if (editParams.new_transaction_type) {
    const rawType = String(editParams.new_transaction_type).toLowerCase().trim();
    if (rawType === 'income' || rawType === 'expense') {
      updatedTxnType = rawType;
      fields.push('transaction_type = ?');
      params.push(updatedTxnType);
    }
  }

  if (fields.length === 0) {
    return {
      success: false,
      message: 'No changes were specified for this transaction.',
    };
  }

  // 3. Execute update scoped by user_id and transaction id
  params.push(transactionId, userId);
  const [result] = await pool.query(
    `UPDATE expenses SET ${fields.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?`,
    params
  );

  if (result.affectedRows === 0) {
    return {
      success: false,
      message: 'Transaction could not be updated or was removed.',
    };
  }

  // 3b. Re-read the authoritative row and confirm the change actually landed.
  // `affectedRows` counts MATCHED rows, not CHANGED ones — a no-op UPDATE still
  // reports 1 — so a success may only be reported once the database reflects
  // the intended values. The confirmation is then built from this persisted row,
  // never from the locally computed values.
  const [verifyRows] = await pool.query(
    `SELECT e.id, e.category_id, c.name AS category_name, e.amount,
            e.transaction_type, e.expense_date, e.note
       FROM expenses e
       LEFT JOIN categories c ON e.category_id = c.id
      WHERE e.id = ? AND e.user_id = ?`,
    [transactionId, userId]
  );

  if (verifyRows.length === 0) {
    return {
      success: false,
      message: 'Transaction could not be updated or was removed.',
    };
  }

  const persisted = verifyRows[0];
  const persistedDate = persisted.expense_date instanceof Date
    ? persisted.expense_date.toISOString().split('T')[0]
    : String(persisted.expense_date).split('T')[0];
  const persistedNote = persisted.note != null ? String(persisted.note) : '';

  const mismatch =
    Number(persisted.amount) !== Number(updatedAmount) ||
    Number(persisted.category_id) !== Number(updatedCategoryId) ||
    persistedNote !== String(updatedDescription ?? '') ||
    persistedDate !== String(updatedDate).split('T')[0] ||
    String(persisted.transaction_type) !== String(updatedTxnType);

  if (mismatch) {
    return {
      success: false,
      message: 'The update did not persist — the transaction was left unchanged.',
    };
  }

  // Confirmation values now come from the persisted row (source of truth).
  updatedAmount = Number(persisted.amount);
  updatedCategoryId = Number(persisted.category_id);
  updatedCategoryName = persisted.category_name || updatedCategoryName;
  updatedDescription = persistedNote;
  updatedDate = persistedDate;
  updatedTxnType = persisted.transaction_type;

  // 4. Learning & side-effects
  if (editParams.new_category_name && updatedDescription) {
    const isCorrection = updatedCategoryId !== existingTxn.category_id;
    await learnFromUserChoice(userId, updatedDescription, updatedCategoryId, { isCorrection }).catch(() => {});
  }

  // Anomaly check if amount or category changed on an expense
  if (updatedTxnType === 'expense' && (editParams.new_amount || editParams.new_category_name)) {
    checkAnomaly(userId, updatedAmount, updatedCategoryId, transactionId).then(async (anomaly) => {
      if (anomaly?.is_anomaly) {
        await createAnomalyNotificationOnce(
          userId,
          transactionId,
          'Unusual spending detected',
          `Your updated transaction of ₹${updatedAmount} in ${updatedCategoryName} is unusually high.`
        );
      }
    }).catch(() => {});
  }

  // Re-check budget emails
  checkAndSendBudgetEmails(userId).catch(() => {});

  const updatedTransaction = {
    id: transactionId,
    amount: updatedAmount,
    category_id: updatedCategoryId,
    category_name: updatedCategoryName,
    description: updatedDescription,
    expense_date: updatedDate,
    transaction_type: updatedTxnType,
  };

  // Record a reversible 'edit' action so the user can "undo" it. Best-effort:
  // an un-recordable edit still stands, it is just not undoable. The `before`
  // and `after` snapshots use the canonical `note` column so undo/redo can
  // rewrite the row exactly.
  try {
    await recordAction(userId, 'edit', {
      before: {
        id: existingTxn.id,
        amount: existingTxn.amount,
        category_id: existingTxn.category_id,
        category_name: existingTxn.category_name,
        note: existingTxn.description,
        expense_date: existingTxn.expense_date,
        transaction_type: existingTxn.transaction_type,
      },
      after: {
        id: updatedTransaction.id,
        amount: updatedTransaction.amount,
        category_id: updatedTransaction.category_id,
        category_name: updatedTransaction.category_name,
        note: updatedTransaction.description,
        expense_date: updatedTransaction.expense_date,
        transaction_type: updatedTransaction.transaction_type,
      },
    });
  } catch (err) {
    console.error('[EditTransaction] recordAction(edit) failed:', err.message);
  }

  return {
    success: true,
    message: `Updated transaction #${transactionId} successfully.`,
    previous: existingTxn,
    transaction: updatedTransaction,
  };
}

module.exports = {
  identifyTransaction,
  executeEditTransaction,
};
