const pool = require('../config/db');
const { DEMO_EMAIL } = require('../config/constants');
const {
  advancePastExecutedOccurrences,
  toIstDateString,
} = require('./recurringExecutionService');

function getAgentHelpers() {
  return require('./aiAgentService');
}

const VALID_FREQUENCIES = ['daily', 'weekly', 'monthly', 'yearly'];

/**
 * Phase D: Recurring Transaction Search / List
 * Fetches actual recurring transactions for the user from the database.
 * Optional filters: type (expense/income), status (active/disabled/all), category_name, search_query.
 */
async function searchRecurringTransactions(userId, params = {}) {
  const {
    type,
    status = 'all', // 'active' | 'disabled' | 'all'
    category_name,
    search_query,
  } = params;

  let whereClauses = ['rt.user_id = ?'];
  const queryParams = [userId];

  if (type === 'expense' || type === 'income') {
    whereClauses.push('rt.type = ?');
    queryParams.push(type);
  }

  if (status === 'active') {
    whereClauses.push('rt.is_active = 1');
  } else if (status === 'disabled') {
    whereClauses.push('(rt.is_active = 0 OR rt.is_active IS NULL)');
  }

  if (category_name && typeof category_name === 'string' && category_name.trim()) {
    whereClauses.push('c.name LIKE ?');
    queryParams.push(`%${category_name.trim()}%`);
  }

  if (search_query && typeof search_query === 'string' && search_query.trim()) {
    whereClauses.push('(rt.note LIKE ?)');
    queryParams.push(`%${search_query.trim()}%`);
  }

  const [rows] = await pool.query(
    `SELECT
       rt.id,
       rt.user_id,
       rt.type,
       rt.amount,
       rt.category_id,
       c.name AS category_name,
       rt.note,
       rt.frequency,
       rt.start_date,
       rt.end_date,
       rt.next_execution_date,
       rt.never_ends,
       rt.is_active,
       rt.created_at
     FROM recurring_transactions rt
     LEFT JOIN categories c ON rt.category_id = c.id
     WHERE ${whereClauses.join(' AND ')}
     ORDER BY rt.is_active DESC, rt.next_execution_date ASC`,
    queryParams
  );

  const recurrings = rows.map((r) => ({
    id: Number(r.id),
    type: r.type,
    amount: Number(r.amount),
    category_id: r.category_id ? Number(r.category_id) : null,
    category_name: r.category_name || 'Uncategorized',
    description: r.note || '',
    frequency: r.frequency,
    start_date: r.start_date instanceof Date ? r.start_date.toISOString().split('T')[0] : String(r.start_date).split('T')[0],
    end_date: r.end_date ? (r.end_date instanceof Date ? r.end_date.toISOString().split('T')[0] : String(r.end_date).split('T')[0]) : null,
    next_execution_date: r.next_execution_date instanceof Date ? r.next_execution_date.toISOString().split('T')[0] : String(r.next_execution_date).split('T')[0],
    never_ends: Boolean(r.never_ends),
    is_active: Boolean(r.is_active),
    created_at: r.created_at,
  }));

  return {
    success: true,
    total_count: recurrings.length,
    recurring_transactions: recurrings,
    message: recurrings.length === 0
      ? 'No recurring transactions found matching your criteria.'
      : `Found ${recurrings.length} recurring transaction${recurrings.length > 1 ? 's' : ''}.`,
  };
}

/**
 * Phase D: Identify a specific recurring transaction
 */
async function identifyRecurringTransaction(userId, criteria = {}) {
  const {
    recurring_id,
    description,
    category_name,
    amount,
    type,
  } = criteria;

  if (recurring_id) {
    const numericId = Number(recurring_id);
    const [rows] = await pool.query(
      `SELECT rt.*, c.name AS category_name
       FROM recurring_transactions rt
       LEFT JOIN categories c ON rt.category_id = c.id
       WHERE rt.id = ? AND rt.user_id = ?`,
      [numericId, userId]
    );

    if (rows.length === 0) {
      return { status: 'not_found', message: `Recurring transaction #${numericId} not found.` };
    }

    return { status: 'found', recurring: rows[0] };
  }

  // Search by criteria
  let whereClauses = ['rt.user_id = ?'];
  const queryParams = [userId];

  if (type === 'expense' || type === 'income') {
    whereClauses.push('rt.type = ?');
    queryParams.push(type);
  }

  if (amount !== undefined && amount !== null && !isNaN(Number(amount))) {
    whereClauses.push('rt.amount = ?');
    queryParams.push(Number(amount));
  }

  if (category_name && typeof category_name === 'string' && category_name.trim()) {
    whereClauses.push('c.name LIKE ?');
    queryParams.push(`%${category_name.trim()}%`);
  }

  if (description && typeof description === 'string' && description.trim()) {
    whereClauses.push('rt.note LIKE ?');
    queryParams.push(`%${description.trim()}%`);
  }

  const [matches] = await pool.query(
    `SELECT rt.*, c.name AS category_name
     FROM recurring_transactions rt
     LEFT JOIN categories c ON rt.category_id = c.id
     WHERE ${whereClauses.join(' AND ')}
     ORDER BY rt.is_active DESC, rt.id DESC
     LIMIT 5`,
    queryParams
  );

  if (matches.length === 0) {
    return { status: 'not_found', message: 'No matching recurring schedule found.' };
  }

  if (matches.length === 1) {
    return { status: 'found', recurring: matches[0] };
  }

  return {
    status: 'ambiguous',
    matches: matches.map((m) => ({
      id: Number(m.id),
      description: m.note || '',
      category_name: m.category_name || 'Uncategorized',
      amount: Number(m.amount),
      frequency: m.frequency,
      is_active: Boolean(m.is_active),
    })),
    message: `Found ${matches.length} matching recurring schedules. Please specify which one (e.g. by schedule ID, description, or amount).`,
  };
}

/**
 * Phase D: Edit Recurring Transaction
 */
async function executeEditRecurringTransaction(userId, userEmail, editParams = {}, userQuery = '') {
  if (userEmail === DEMO_EMAIL) {
    return {
      success: false,
      message: 'Demo mode is read-only. Create your own account to manage recurring transactions.',
    };
  }

  const idResult = await identifyRecurringTransaction(userId, {
    recurring_id: editParams.recurring_id,
    description: editParams.search_description,
    category_name: editParams.search_category_name,
    amount: editParams.search_amount,
    type: editParams.search_type,
  });

  if (idResult.status === 'not_found') {
    return { success: false, status: 'not_found', message: idResult.message };
  }

  if (idResult.status === 'ambiguous') {
    return {
      success: false,
      status: 'ambiguous',
      message: idResult.message,
      matches: idResult.matches,
    };
  }

  const current = idResult.recurring;
  const recurringId = Number(current.id);

  let updatedAmount = current.amount;
  let updatedCategoryId = current.category_id;
  let updatedCategoryName = current.category_name;
  let updatedNote = current.note;
  let updatedFrequency = current.frequency;
  let updatedIsActive = current.is_active;

  if (editParams.new_amount !== undefined && editParams.new_amount !== null) {
    const parsedAmount = Number(editParams.new_amount);
    if (isNaN(parsedAmount) || parsedAmount <= 0) {
      return { success: false, message: 'Recurring amount must be a positive number.' };
    }
    updatedAmount = parsedAmount;
  }

  if (editParams.new_category_name && typeof editParams.new_category_name === 'string' && editParams.new_category_name.trim()) {
    const { resolveUserCategory } = getAgentHelpers();
    const resolvedCat = await resolveUserCategory(userId, editParams.new_category_name, userQuery);
    if (!resolvedCat || !resolvedCat.id) {
      return { success: false, message: `Could not resolve category "${editParams.new_category_name}".` };
    }
    updatedCategoryId = Number(resolvedCat.id);
    updatedCategoryName = resolvedCat.name;
  }

  if (editParams.new_description !== undefined && editParams.new_description !== null) {
    updatedNote = String(editParams.new_description).trim();
  }

  if (editParams.new_frequency && VALID_FREQUENCIES.includes(String(editParams.new_frequency).toLowerCase())) {
    updatedFrequency = String(editParams.new_frequency).toLowerCase();
  }

  if (editParams.is_active !== undefined) {
    updatedIsActive = editParams.is_active ? 1 : 0;
  }

  const startDateStr = current.start_date instanceof Date ? current.start_date.toISOString().split('T')[0] : String(current.start_date).split('T')[0];
  const endDateStr = current.end_date ? (current.end_date instanceof Date ? current.end_date.toISOString().split('T')[0] : String(current.end_date).split('T')[0]) : null;

  // Advance occurrences safely to avoid duplicating executions
  const nextExecutionDate = await advancePastExecutedOccurrences(
    userId, recurringId, startDateStr, updatedFrequency
  );

  const [result] = await pool.query(
    `UPDATE recurring_transactions
     SET amount = ?, category_id = ?, note = ?, frequency = ?, is_active = ?, next_execution_date = ?, updated_at = CURRENT_TIMESTAMP
     WHERE id = ? AND user_id = ?`,
    [updatedAmount, updatedCategoryId, updatedNote, updatedFrequency, updatedIsActive, nextExecutionDate, recurringId, userId]
  );

  if (result.affectedRows === 0) {
    return { success: false, message: 'Recurring transaction could not be updated.' };
  }

  return {
    success: true,
    message: `Updated recurring schedule "${updatedNote || 'Recurring'}" to ₹${updatedAmount} (${updatedFrequency}) successfully.`,
    recurring: {
      id: recurringId,
      amount: Number(updatedAmount),
      category_name: updatedCategoryName,
      description: updatedNote,
      frequency: updatedFrequency,
      is_active: Boolean(updatedIsActive),
      next_execution_date: nextExecutionDate,
    },
  };
}

/**
 * Phase D: Disable / Pause or Enable Recurring Transaction
 */
async function executeToggleRecurringTransaction(userId, userEmail, params = {}) {
  if (userEmail === DEMO_EMAIL) {
    return {
      success: false,
      message: 'Demo mode is read-only. Create your own account to manage recurring transactions.',
    };
  }

  const targetState = params.enable === true ? 1 : 0; // default is disable (0)

  const idResult = await identifyRecurringTransaction(userId, {
    recurring_id: params.recurring_id,
    description: params.search_description,
    category_name: params.search_category_name,
    amount: params.search_amount,
    type: params.search_type,
  });

  if (idResult.status === 'not_found') {
    return { success: false, status: 'not_found', message: idResult.message };
  }

  if (idResult.status === 'ambiguous') {
    return {
      success: false,
      status: 'ambiguous',
      message: idResult.message,
      matches: idResult.matches,
    };
  }

  const current = idResult.recurring;
  const recurringId = Number(current.id);

  const [result] = await pool.query(
    `UPDATE recurring_transactions
     SET is_active = ?, updated_at = CURRENT_TIMESTAMP
     WHERE id = ? AND user_id = ?`,
    [targetState, recurringId, userId]
  );

  if (result.affectedRows === 0) {
    return { success: false, message: 'Recurring schedule could not be updated.' };
  }

  const actionVerb = targetState === 1 ? 'enabled' : 'disabled';
  return {
    success: true,
    message: `Successfully ${actionVerb} recurring schedule "${current.note || 'Recurring'}" (₹${current.amount} ${current.frequency}).`,
    recurring: {
      id: recurringId,
      description: current.note || '',
      amount: Number(current.amount),
      frequency: current.frequency,
      is_active: targetState === 1,
    },
  };
}

module.exports = {
  searchRecurringTransactions,
  identifyRecurringTransaction,
  executeEditRecurringTransaction,
  executeToggleRecurringTransaction,
};
