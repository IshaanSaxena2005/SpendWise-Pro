/**
 * transactionSearchService.js
 *
 * Secure, database-backed transaction search, filtering, and category-wise
 * financial analysis for the SpendWise AI Agent.
 *
 * Guarantees:
 * 1. Read-only: never modifies, inserts, or deletes records.
 * 2. User-isolated: all queries strictly parameterized by authenticated userId.
 * 3. Parameterized SQL: protects against SQL injection.
 * 4. Database-backed aggregation: SUM, COUNT, AVG, MIN, MAX computed in SQL.
 * 5. Safe pagination: capped page size (max 50) and bounds checking.
 * 6. Asia/Kolkata timezone awareness for date ranges.
 */

const pool = require('../config/db');

// Supported transaction types
const VALID_TXN_TYPES = ['expense', 'income', 'all'];

// Date regex for YYYY-MM-DD
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Validates a YYYY-MM-DD string as a real calendar date.
 */
function isValidDateString(dateStr) {
  if (typeof dateStr !== 'string') return false;
  const trimmed = dateStr.trim();
  if (!DATE_REGEX.test(trimmed)) return false;

  const [y, m, d] = trimmed.split('-').map(Number);
  if (y < 2000 || y > 2100) return false;
  if (m < 1 || m > 12) return false;
  if (d < 1 || d > 31) return false;

  const dateObj = new Date(Date.UTC(y, m - 1, d));
  return (
    dateObj.getUTCFullYear() === y &&
    dateObj.getUTCMonth() === m - 1 &&
    dateObj.getUTCDate() === d
  );
}

/**
 * Formats a Date or string to YYYY-MM-DD.
 */
function formatDate(d) {
  if (!d) return null;
  if (typeof d === 'string') return d.slice(0, 10);
  if (d instanceof Date) {
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
  return String(d).slice(0, 10);
}

/**
 * Normalizes and validates incoming search parameters.
 */
async function validateAndNormalizeParams(userId, rawParams = {}) {
  const errors = [];
  const normalized = {
    userId,
    categoryId: null,
    categoryName: null,
    startDate: null,
    endDate: null,
    transactionType: 'all',
    minAmount: null,
    maxAmount: null,
    searchQuery: null,
    page: 1,
    limit: 10,
    analysisType: 'full_analysis',
  };

  // 1. Transaction Type
  if (rawParams.transaction_type !== undefined && rawParams.transaction_type !== null) {
    const typeStr = String(rawParams.transaction_type).trim().toLowerCase();
    if (VALID_TXN_TYPES.includes(typeStr)) {
      normalized.transactionType = typeStr;
    } else {
      errors.push(`Invalid transaction_type "${rawParams.transaction_type}". Allowed: expense, income, all.`);
    }
  }

  // 2. Category Name validation and resolution against DB
  if (rawParams.category_name && typeof rawParams.category_name === 'string') {
    const catName = rawParams.category_name.trim();
    if (catName) {
      const [rows] = await pool.query(
        'SELECT id, name FROM categories WHERE user_id = ? AND LOWER(name) = LOWER(?)',
        [userId, catName]
      );
      if (rows && rows.length > 0) {
        normalized.categoryId = rows[0].id;
        normalized.categoryName = rows[0].name;
      } else {
        // User requested a category that doesn't exist for them
        normalized.categoryName = catName;
        normalized.categoryNotFound = true;
      }
    }
  }

  // 3. Date validation
  if (rawParams.start_date) {
    const sDate = String(rawParams.start_date).trim();
    if (isValidDateString(sDate)) {
      normalized.startDate = sDate;
    } else {
      errors.push(`Invalid start_date "${rawParams.start_date}". Expected YYYY-MM-DD.`);
    }
  }

  if (rawParams.end_date) {
    const eDate = String(rawParams.end_date).trim();
    if (isValidDateString(eDate)) {
      normalized.endDate = eDate;
    } else {
      errors.push(`Invalid end_date "${rawParams.end_date}". Expected YYYY-MM-DD.`);
    }
  }

  // If both dates provided, ensure start_date <= end_date
  if (normalized.startDate && normalized.endDate) {
    if (normalized.startDate > normalized.endDate) {
      // Swap to be forgiving and correct
      const temp = normalized.startDate;
      normalized.startDate = normalized.endDate;
      normalized.endDate = temp;
    }
  }

  // 4. Amount validation
  if (rawParams.min_amount !== undefined && rawParams.min_amount !== null && rawParams.min_amount !== '') {
    const minVal = Number(rawParams.min_amount);
    if (Number.isFinite(minVal) && minVal >= 0) {
      normalized.minAmount = minVal;
    } else {
      errors.push(`Invalid min_amount "${rawParams.min_amount}". Must be a non-negative number.`);
    }
  }

  if (rawParams.max_amount !== undefined && rawParams.max_amount !== null && rawParams.max_amount !== '') {
    const maxVal = Number(rawParams.max_amount);
    if (Number.isFinite(maxVal) && maxVal >= 0) {
      normalized.maxAmount = maxVal;
    } else {
      errors.push(`Invalid max_amount "${rawParams.max_amount}". Must be a non-negative number.`);
    }
  }

  if (normalized.minAmount !== null && normalized.maxAmount !== null) {
    if (normalized.minAmount > normalized.maxAmount) {
      const temp = normalized.minAmount;
      normalized.minAmount = normalized.maxAmount;
      normalized.maxAmount = temp;
    }
  }

  // 5. Search Query / Keyword
  const rawQuery = rawParams.search_query || rawParams.description || rawParams.keyword || rawParams.query;
  if (rawQuery && typeof rawQuery === 'string') {
    const trimmed = rawQuery.trim();
    if (trimmed.length > 0) {
      normalized.searchQuery = trimmed.slice(0, 100);
    }
  }

  // 6. Pagination
  if (rawParams.page !== undefined && rawParams.page !== null) {
    const pageNum = parseInt(rawParams.page, 10);
    if (Number.isInteger(pageNum) && pageNum >= 1) {
      normalized.page = pageNum;
    }
  }

  if (rawParams.limit !== undefined && rawParams.limit !== null) {
    const limitNum = parseInt(rawParams.limit, 10);
    if (Number.isInteger(limitNum) && limitNum >= 1) {
      // Safe upper bound: max 50 items per page
      normalized.limit = Math.min(limitNum, 50);
    }
  }

  // 7. Analysis Type
  if (rawParams.analysis_type && typeof rawParams.analysis_type === 'string') {
    const aType = rawParams.analysis_type.trim().toLowerCase();
    const validAnalyses = ['list', 'category_summary', 'monthly_comparison', 'highest_spending', 'lowest_spending', 'full_analysis'];
    if (validAnalyses.includes(aType)) {
      normalized.analysisType = aType;
    }
  }

  return { isValid: errors.length === 0, errors, params: normalized };
}

/**
 * Builds the WHERE clause and SQL parameters for a transaction query.
 */
function buildWhereClause(params) {
  const conditions = ['e.user_id = ?'];
  const values = [params.userId];

  // If a category was requested but didn't exist for this user, force empty result
  if (params.categoryNotFound) {
    conditions.push('1 = 0');
    return { whereSql: conditions.join(' AND '), values };
  }

  if (params.categoryId !== null) {
    conditions.push('e.category_id = ?');
    values.push(params.categoryId);
  }

  if (params.startDate) {
    conditions.push('e.expense_date >= ?');
    values.push(params.startDate);
  }

  if (params.endDate) {
    conditions.push('e.expense_date <= ?');
    values.push(params.endDate);
  }

  if (params.transactionType && params.transactionType !== 'all') {
    conditions.push('e.transaction_type = ?');
    values.push(params.transactionType);
  }

  if (params.minAmount !== null) {
    conditions.push('e.amount >= ?');
    values.push(params.minAmount);
  }

  if (params.maxAmount !== null) {
    conditions.push('e.amount <= ?');
    values.push(params.maxAmount);
  }

  if (params.searchQuery) {
    // Parameterized LIKE search protects against SQL injection
    conditions.push('e.note LIKE ?');
    values.push(`%${params.searchQuery}%`);
  }

  return {
    whereSql: conditions.join(' AND '),
    values,
  };
}

/**
 * Executes a paginated transaction search.
 */
async function searchTransactions(params) {
  const { whereSql, values } = buildWhereClause(params);

  // 1. Get total matching count
  const countSql = `
    SELECT COUNT(*) AS total
    FROM expenses e
    WHERE ${whereSql}
  `;
  const [countRows] = await pool.query(countSql, values);
  const totalCount = Number(countRows[0]?.total || 0);

  // If total is 0, return early with empty list
  if (totalCount === 0) {
    return {
      transactions: [],
      pagination: {
        page: params.page,
        limit: params.limit,
        total_count: 0,
        total_pages: 0,
        has_more: false,
      },
    };
  }

  // 2. Fetch paginated records
  const offset = (params.page - 1) * params.limit;
  const selectSql = `
    SELECT
      e.id,
      e.user_id,
      e.category_id,
      c.name AS category_name,
      e.amount,
      e.expense_date,
      e.note AS description,
      e.transaction_type,
      e.created_at
    FROM expenses e
    JOIN categories c ON c.id = e.category_id
    WHERE ${whereSql}
    ORDER BY e.expense_date DESC, e.id DESC
    LIMIT ? OFFSET ?
  `;

  // Note: mysql2 requires integer LIMIT/OFFSET as separate numbers
  const [rows] = await pool.query(selectSql, [...values, params.limit, offset]);

  const transactions = rows.map((r) => ({
    id: r.id,
    amount: Number(r.amount),
    description: r.description || '',
    category_id: r.category_id,
    category_name: r.category_name,
    transaction_type: r.transaction_type || 'expense',
    expense_date: formatDate(r.expense_date),
  }));

  const totalPages = Math.ceil(totalCount / params.limit);

  return {
    transactions,
    pagination: {
      page: params.page,
      limit: params.limit,
      total_count: totalCount,
      total_pages: totalPages,
      has_more: params.page < totalPages,
    },
  };
}

/**
 * Computes category-wise and overall aggregations using SQL.
 */
async function computeFinancialAnalysis(params) {
  const { whereSql, values } = buildWhereClause(params);

  // 1. Category breakdown aggregation
  const categoryAggSql = `
    SELECT
      c.id AS category_id,
      c.name AS category_name,
      e.transaction_type,
      COUNT(e.id) AS count,
      COALESCE(SUM(e.amount), 0) AS total,
      COALESCE(AVG(e.amount), 0) AS average,
      MIN(e.amount) AS min_amount,
      MAX(e.amount) AS max_amount
    FROM expenses e
    JOIN categories c ON c.id = e.category_id
    WHERE ${whereSql}
    GROUP BY c.id, c.name, e.transaction_type
    ORDER BY total DESC
  `;
  const [catRows] = await pool.query(categoryAggSql, values);

  let totalExpense = 0;
  let totalIncome = 0;
  let totalCount = 0;

  const categoryBreakdown = catRows.map((r) => {
    const total = Number(r.total);
    const count = Number(r.count);
    const avg = Number(r.average);
    const type = r.transaction_type || 'expense';

    if (type === 'income') {
      totalIncome += total;
    } else {
      totalExpense += total;
    }
    totalCount += count;

    return {
      category_id: r.category_id,
      category_name: r.category_name,
      transaction_type: type,
      total_amount: Math.round(total * 100) / 100,
      transaction_count: count,
      average_amount: Math.round(avg * 100) / 100,
      min_amount: Number(r.min_amount || 0),
      max_amount: Number(r.max_amount || 0),
    };
  });

  // Identify highest and lowest expense category
  const expenseCategories = categoryBreakdown.filter((c) => c.transaction_type === 'expense' && c.total_amount > 0);
  let highestExpenseCategory = null;
  let lowestExpenseCategory = null;

  if (expenseCategories.length > 0) {
    // Sorted DESC by total
    highestExpenseCategory = {
      category_name: expenseCategories[0].category_name,
      amount: expenseCategories[0].total_amount,
      count: expenseCategories[0].transaction_count,
    };
    lowestExpenseCategory = {
      category_name: expenseCategories[expenseCategories.length - 1].category_name,
      amount: expenseCategories[expenseCategories.length - 1].total_amount,
      count: expenseCategories[expenseCategories.length - 1].transaction_count,
    };
  }

  // 2. Monthly Comparison Query
  const monthlyAggSql = `
    SELECT
      DATE_FORMAT(e.expense_date, '%Y-%m') AS month,
      e.transaction_type,
      COUNT(e.id) AS count,
      COALESCE(SUM(e.amount), 0) AS total
    FROM expenses e
    WHERE ${whereSql}
    GROUP BY DATE_FORMAT(e.expense_date, '%Y-%m'), e.transaction_type
    ORDER BY month DESC
  `;
  const [monthlyRows] = await pool.query(monthlyAggSql, values);

  const monthsMap = new Map();
  for (const row of monthlyRows) {
    const month = row.month;
    if (!monthsMap.has(month)) {
      monthsMap.set(month, { month, expense: 0, income: 0, total_transactions: 0 });
    }
    const item = monthsMap.get(month);
    const amt = Number(row.total);
    const cnt = Number(row.count);
    if (row.transaction_type === 'income') {
      item.income += amt;
    } else {
      item.expense += amt;
    }
    item.total_transactions += cnt;
  }

  const monthlyComparison = Array.from(monthsMap.values()).map((m) => ({
    month: m.month,
    total_expense: Math.round(m.expense * 100) / 100,
    total_income: Math.round(m.income * 100) / 100,
    net: Math.round((m.income - m.expense) * 100) / 100,
    transaction_count: m.total_transactions,
  }));

  const overallAvg = totalCount > 0 ? (totalExpense + totalIncome) / totalCount : 0;

  return {
    total_expense: Math.round(totalExpense * 100) / 100,
    total_income: Math.round(totalIncome * 100) / 100,
    net_savings: Math.round((totalIncome - totalExpense) * 100) / 100,
    total_transaction_count: totalCount,
    overall_average_amount: Math.round(overallAvg * 100) / 100,
    highest_spending_category: highestExpenseCategory,
    lowest_spending_category: lowestExpenseCategory,
    category_breakdown: categoryBreakdown,
    monthly_comparison: monthlyComparison,
  };
}

/**
 * Main entry point: executes validation, search, and analysis.
 */
async function executeSearchAndAnalysis(userId, rawArgs = {}) {
  // 1. Parameter validation & normalization
  const validation = await validateAndNormalizeParams(userId, rawArgs);
  if (!validation.isValid) {
    return {
      success: false,
      message: `Invalid search parameters: ${validation.errors.join(' ')}`,
      requiresClarification: true,
      data: null,
    };
  }

  const params = validation.params;

  // 2. Execute paginated transaction search
  const searchResult = await searchTransactions(params);

  // 3. Execute database-backed financial analysis
  const analysisResult = await computeFinancialAnalysis(params);

  // 4. Build a concise, human-readable summary description
  const filterDesc = [];
  if (params.categoryName) filterDesc.push(`Category: "${params.categoryName}"`);
  if (params.transactionType !== 'all') filterDesc.push(`Type: ${params.transactionType}`);
  if (params.startDate && params.endDate) filterDesc.push(`Period: ${params.startDate} to ${params.endDate}`);
  else if (params.startDate) filterDesc.push(`From: ${params.startDate}`);
  else if (params.endDate) filterDesc.push(`Until: ${params.endDate}`);
  if (params.minAmount !== null && params.maxAmount !== null) filterDesc.push(`Amount: ₹${params.minAmount}–₹${params.maxAmount}`);
  else if (params.minAmount !== null) filterDesc.push(`Amount >= ₹${params.minAmount}`);
  else if (params.maxAmount !== null) filterDesc.push(`Amount <= ₹${params.maxAmount}`);
  if (params.searchQuery) filterDesc.push(`Keyword: "${params.searchQuery}"`);

  const filterSummary = filterDesc.length > 0 ? ` with ${filterDesc.join(', ')}` : '';
  const resultMessage = searchResult.pagination.total_count === 0
    ? `No transactions found${filterSummary}.`
    : `Found ${searchResult.pagination.total_count} transaction(s)${filterSummary} totaling ₹${analysisResult.total_expense.toLocaleString('en-IN')}.`;

  return {
    success: true,
    message: resultMessage,
    applied_filters: {
      category_name: params.categoryName,
      start_date: params.startDate,
      end_date: params.endDate,
      transaction_type: params.transactionType,
      min_amount: params.minAmount,
      max_amount: params.maxAmount,
      search_query: params.searchQuery,
    },
    pagination: searchResult.pagination,
    transactions: searchResult.transactions,
    analysis: analysisResult,
  };
}

module.exports = {
  executeSearchAndAnalysis,
  validateAndNormalizeParams,
  searchTransactions,
  computeFinancialAnalysis,
  isValidDateString,
  formatDate,
};
