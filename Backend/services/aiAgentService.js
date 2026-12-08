const crypto = require('crypto');
const pool = require('../config/db');
const { DEMO_EMAIL } = require('../config/constants');
const anomalyService = require('./anomalyService');
const learningService = require('./learningService');
const emailNotificationService = require('./emailNotificationService');
const { CATEGORY_KEYWORDS, CATEGORY_ALIASES } = require('../constants/categoryKeywords');
const { toIstDateString, getIstDate } = require('./recurringExecutionService');
const { recordAction } = require('./aiActionHistoryService');

// ── Strict UUID v4 Validation ─────────────────────────────────────────────
/**
 * Strict UUID v4 validation compatible with crypto.randomUUID().
 * Format: 8-4-4-4-12 hex characters with version 4 and variant 8/9/a/b.
 */
function isValidUuidV4(str) {
  return (
    typeof str === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(str.trim())
  );
}

// ── Canonical Request Fingerprint ─────────────────────────────────────────
/**
 * Calculates a deterministic SHA-256 fingerprint from validated transaction fields
 * using canonical JSON (sorted keys) rather than delimiter-based concatenation.
 */
function createDeterministicFingerprint({ userId, amount, categoryId, expenseDate, description, txnType }) {
  const canonicalObj = {
    amount: Number(amount),
    category_id: Number(categoryId),
    description: String(description).trim(),
    expense_date: String(expenseDate).trim(),
    transaction_type: String(txnType).trim(),
    user_id: Number(userId),
  };
  const canonicalJson = JSON.stringify(canonicalObj, Object.keys(canonicalObj).sort());
  return crypto.createHash('sha256').update(canonicalJson).digest('hex');
}

// ── Date Resolution Utilities (Asia/Kolkata) ──────────────────────────────
/**
 * Resolves a date string or relative text to a valid YYYY-MM-DD in Asia/Kolkata.
 * If ambiguous or unparseable, returns { date: null, isAmbiguous: true }.
 */
function resolveExpenseDate(rawDate, queryText = '') {
  const todayStr = getIstDate(); // YYYY-MM-DD in Asia/Kolkata
  const [year, month, day] = todayStr.split('-').map(Number);
  // Reference date at noon in local representation
  const today = new Date(year, month - 1, day, 12, 0, 0);

  const textToCheck = `${String(rawDate || '')} ${String(queryText || '')}`.toLowerCase();

  // Explicit YYYY-MM-DD in rawDate
  if (rawDate && /^\d{4}-\d{2}-\d{2}$/.test(String(rawDate).trim())) {
    const candidate = String(rawDate).trim();
    const [cYear, cMonth, cDay] = candidate.split('-').map(Number);
    const daysInMonth = new Date(cYear, cMonth, 0).getDate();
    if (cMonth >= 1 && cMonth <= 12 && cDay >= 1 && cDay <= daysInMonth) {
      return { date: candidate, isAmbiguous: false };
    }
  }

  // Day before yesterday / Parso (परसों)
  if (/\b(day before yesterday|parso|parson)\b|परसों/i.test(textToCheck)) {
    const d = new Date(today);
    d.setDate(d.getDate() - 2);
    return { date: toIstDateString(d), isAmbiguous: false };
  }

  // Yesterday / Kal (कल spent/bharwaya/gaya)
  if (/\b(yesterday|kal)\b|कल/i.test(textToCheck)) {
    const d = new Date(today);
    d.setDate(d.getDate() - 1);
    return { date: toIstDateString(d), isAmbiguous: false };
  }

  // Today / Aaj (आज)
  if (/\b(today|aaj)\b|आज/i.test(textToCheck)) {
    return { date: todayStr, isAmbiguous: false };
  }

  // Ambiguous words like "us din", "that day", "some days ago"
  if (/\b(that day|us din|some day|few days ago|kuch din pehle)\b|उस दिन/i.test(textToCheck)) {
    return { date: null, isAmbiguous: true };
  }

  // If a valid date was provided in common DD-MM-YYYY format
  const dmyMatch = String(rawDate || '').match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (dmyMatch) {
    const dDay = Number(dmyMatch[1]);
    const dMonth = Number(dmyMatch[2]);
    const dYear = Number(dmyMatch[3]);
    const dStr = `${dYear}-${String(dMonth).padStart(2, '0')}-${String(dDay).padStart(2, '0')}`;
    return { date: dStr, isAmbiguous: false };
  }

  // Default: current date in Asia/Kolkata
  return { date: todayStr, isAmbiguous: false };
}

// ── Category Resolution Utilities ─────────────────────────────────────────
/**
 * Resolves category against the authenticated user's actual categories in DB.
 * Uses exact match, alias match, keyword table match, and normalized merchant text.
 * NEVER invents categories or auto-creates them.
 */
async function resolveUserCategory(userId, categoryNameHint, description) {
  const [categories] = await pool.query(
    'SELECT id, name FROM categories WHERE user_id = ?',
    [userId]
  );

  if (!categories || categories.length === 0) {
    return null;
  }

  const userCatMap = new Map();
  for (const cat of categories) {
    userCatMap.set(cat.name.trim().toLowerCase(), cat);
  }

  // 1. Direct match on categoryNameHint
  const hintLower = String(categoryNameHint || '').trim().toLowerCase();
  if (hintLower && userCatMap.has(hintLower)) {
    return userCatMap.get(hintLower);
  }

  // 2. Check aliases for hint
  for (const [canonical, aliases] of Object.entries(CATEGORY_ALIASES)) {
    if (canonical.toLowerCase() === hintLower || aliases.some(a => a.toLowerCase() === hintLower)) {
      if (userCatMap.has(canonical.toLowerCase())) {
        return userCatMap.get(canonical.toLowerCase());
      }
    }
  }

  // 3. Keyword matching against description / item
  const descLower = String(description || '').toLowerCase();
  for (const [canonical, keywords] of Object.entries(CATEGORY_KEYWORDS)) {
    for (const kw of keywords) {
      const re = new RegExp(`(^|[^a-z0-9])${String(kw).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`, 'i');
      if (re.test(descLower) || descLower.includes(kw.toLowerCase())) {
        if (userCatMap.has(canonical.toLowerCase())) {
          return userCatMap.get(canonical.toLowerCase());
        }
      }
    }
  }

  // 4. Keyword matching against categoryNameHint
  if (hintLower) {
    for (const [canonical, keywords] of Object.entries(CATEGORY_KEYWORDS)) {
      for (const kw of keywords) {
        if (hintLower.includes(kw.toLowerCase())) {
          if (userCatMap.has(canonical.toLowerCase())) {
            return userCatMap.get(canonical.toLowerCase());
          }
        }
      }
    }
  }

  // 5. Check if any user category name is contained within description
  for (const cat of categories) {
    const cName = cat.name.trim().toLowerCase();
    if (descLower.includes(cName)) {
      return cat;
    }
  }

  return null;
}

// ── Execute Create Expense Tool ───────────────────────────────────────────
/**
 * Dedicated business execution function for creating an expense from an AI tool call.
 * Uses request-scoped, database-backed idempotency to prevent duplicate creations
 * on client/network retries while permitting legitimate independent purchases.
 */
async function executeCreateExpense(userId, userEmail, args, originalQuery = '') {
  // 1. Demo account check
  if (userEmail === DEMO_EMAIL) {
    return {
      success: false,
      message: 'Demo mode is read-only. Create your own account to manage personal finances.',
      requiresClarification: false,
    };
  }

  // 2. Validate Amount
  const amount = Number(args.amount);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000) {
    return {
      success: false,
      message: 'Amount must be greater than ₹0 and less than ₹10 Crore.',
      requiresClarification: true,
    };
  }

  // 3. Validate and resolve Description / Note
  const description = String(args.description || args.title || args.note || '').trim();
  if (!description) {
    return {
      success: false,
      message: 'Description or merchant name is required.',
      requiresClarification: true,
    };
  }

  // 4. Resolve Date (Asia/Kolkata)
  const dateResolution = resolveExpenseDate(args.expense_date, originalQuery);
  if (dateResolution.isAmbiguous || !dateResolution.date) {
    return {
      success: false,
      message: 'The transaction date is ambiguous. Please specify which date this expense was for.',
      requiresClarification: true,
    };
  }
  const expenseDate = dateResolution.date;

  // 5. Resolve Category against User's DB Categories
  const matchedCategory = await resolveUserCategory(userId, args.category_name, description);
  if (!matchedCategory) {
    return {
      success: false,
      message: `Could not identify a suitable category for "${description}". Please specify the category.`,
      requiresClarification: true,
    };
  }
  const categoryId = matchedCategory.id;
  const categoryName = matchedCategory.name;

  // 6. Transaction Type ('expense' or 'income')
  // Reject invalid transaction types instead of silently defaulting them to expense
  let txnType = 'expense';
  if (args.transaction_type !== undefined && args.transaction_type !== null) {
    const rawType = String(args.transaction_type).trim().toLowerCase();
    if (rawType !== 'expense' && rawType !== 'income') {
      return {
        success: false,
        message: 'Invalid transaction_type. Allowed values are "expense" or "income".',
        requiresClarification: true,
      };
    }
    txnType = rawType;
  }

  // 7. Validate Idempotency Key (Strict UUID v4)
  const rawKey = args.idempotency_key;
  if (!rawKey || !isValidUuidV4(rawKey)) {
    return {
      success: false,
      message: 'Invalid or missing idempotency_key. A valid UUID v4 is required.',
      requiresClarification: true,
    };
  }
  const idempotencyKey = String(rawKey).trim().toLowerCase();

  // 8. Calculate Deterministic Request Fingerprint
  const requestHash = createDeterministicFingerprint({
    userId,
    amount,
    categoryId,
    expenseDate,
    description,
    txnType,
  });

  // 9. Atomic Database Transaction with Idempotency Enforcement
  let conn = null;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    // 9a. Attempt to claim the idempotency key with expense_id = NULL
    let isNewKey = false;
    try {
      await conn.query(
        `INSERT INTO expense_idempotency_keys (id, user_id, expense_id, request_hash)
         VALUES (?, ?, NULL, ?)`,
        [idempotencyKey, userId, requestHash]
      );
      isNewKey = true;
    } catch (err) {
      if (err && (err.code === 'ER_DUP_ENTRY' || err.code === 'ER_DUP_KEY' || err.errno === 1062)) {
        isNewKey = false;
      } else {
        throw err;
      }
    }

    // 9b. If key already exists, inspect existing record
    if (!isNewKey) {
      const [idempRows] = await conn.query(
        `SELECT expense_id, request_hash FROM expense_idempotency_keys WHERE id = ? AND user_id = ?`,
        [idempotencyKey, userId]
      );
      const existingRecord = idempRows && idempRows[0];
      if (!existingRecord) {
        await conn.rollback();
        return {
          success: false,
          message: 'Idempotency verification failed. Please try again.',
          requiresClarification: false,
        };
      }

      // Conflict detection: same UUID reused for a different purchase
      if (existingRecord.request_hash !== requestHash) {
        await conn.rollback();
        return {
          success: false,
          message: 'Idempotency key conflict: same key used with different transaction details.',
          requiresClarification: true,
        };
      }

      // Check if expense_id is missing or null
      if (!existingRecord.expense_id) {
        await conn.rollback();
        return {
          success: false,
          message: 'Expense previously created for this request key no longer exists or was deleted.',
          requiresClarification: false,
        };
      }

      // Retrieve existing expense
      const [expenseRows] = await conn.query(
        `SELECT e.id, e.user_id, e.category_id, e.amount, e.expense_date, e.note, e.transaction_type,
                c.name AS category_name
         FROM expenses e
         LEFT JOIN categories c ON c.id = e.category_id
         WHERE e.id = ? AND e.user_id = ?`,
        [existingRecord.expense_id, userId]
      );
      const existingExpense = expenseRows && expenseRows[0];
      if (!existingExpense) {
        await conn.rollback();
        return {
          success: false,
          message: 'Expense previously created for this request key was not found in the database.',
          requiresClarification: false,
        };
      }

      await conn.commit();
      return {
        success: true,
        message: `Duplicate request: expense of ₹${existingExpense.amount} for "${existingExpense.note || description}" was already recorded.`,
        expense: {
          id: existingExpense.id,
          user_id: existingExpense.user_id,
          amount: Number(existingExpense.amount),
          category_id: existingExpense.category_id,
          category_name: existingExpense.category_name || categoryName,
          expense_date: existingExpense.expense_date instanceof Date
            ? toIstDateString(existingExpense.expense_date)
            : String(existingExpense.expense_date).slice(0, 10),
          description: existingExpense.note || description,
          transaction_type: existingExpense.transaction_type || txnType,
        },
        isDuplicate: true,
      };
    }

    // 9c. First-time request: insert expense using verified database schema
    const [insertResult] = await conn.query(
      `INSERT INTO expenses (user_id, category_id, amount, expense_date, note, is_recurring, recurring_transaction_id, goal_id, transaction_type)
       VALUES (?, ?, ?, ?, ?, false, NULL, NULL, ?)`,
      [userId, categoryId, amount, expenseDate, description, txnType]
    );
    const expenseId = insertResult.insertId;

    // 9d. Update idempotency row with the generated expense_id
    await conn.query(
      `UPDATE expense_idempotency_keys SET expense_id = ? WHERE id = ? AND user_id = ?`,
      [expenseId, idempotencyKey, userId]
    );

    // 9e. Commit transaction atomically
    await conn.commit();

    const createdExpense = {
      id: expenseId,
      user_id: userId,
      amount,
      category_id: categoryId,
      category_name: categoryName,
      expense_date: expenseDate,
      description,
      transaction_type: txnType,
    };

    // 9f. Record the reversible 'create' action so the user can "undo" it.
    //     Best-effort: if it cannot be recorded the expense still stands, it is
    //     simply not undoable. The snapshot uses the canonical `note` column so
    //     a redo re-inserts the row with the same description.
    try {
      await recordAction(userId, 'create', {
        expense: {
          id: expenseId,
          user_id: userId,
          category_id: categoryId,
          category_name: categoryName,
          amount,
          expense_date: expenseDate,
          note: description,
          is_recurring: false,
          recurring_transaction_id: null,
          goal_id: null,
          transaction_type: txnType,
        },
      });
    } catch (err) {
      console.error('[AI Tool] recordAction(create) failed:', err.message);
    }

    // 10. Post-Commit Side Effects (executed only on first-time commit, not repeated on retry)
    try {
      await learningService.learnFromUserChoice(userId, description, categoryId);
    } catch (err) {
      console.error('[AI Tool] learnFromUserChoice failed:', err.message);
    }

    let isAnomaly = false;
    try {
      const anomaly = await anomalyService.checkAnomaly(userId, amount, categoryId, expenseId);
      if (anomaly && anomaly.is_anomaly) {
        isAnomaly = true;
        await anomalyService.createAnomalyNotificationOnce(
          userId,
          expenseId,
          'Unusual spending detected',
          `Your transaction of ₹${amount} in ${categoryName} is unusually high.`
        );
      }
    } catch (err) {
      console.error('[AI Tool] checkAnomaly failed:', err.message);
    }

    try {
      emailNotificationService.checkAndSendBudgetEmails(userId).catch(() => {});
    } catch (err) {
      console.error('[AI Tool] checkAndSendBudgetEmails trigger failed:', err.message);
    }

    return {
      success: true,
      message: `Recorded ${txnType} of ₹${amount} for "${description}" under ${categoryName} for date ${expenseDate}.`,
      expense: createdExpense,
      is_anomaly: isAnomaly,
    };
  } catch (err) {
    if (conn) {
      try {
        await conn.rollback();
      } catch (rollbackErr) {
        console.error('[AI Tool] Rollback failed:', rollbackErr.message);
      }
    }
    // Log the driver error CODE too: a generic "Transaction failed." reply is
    // all the user should see, but an operator needs to tell ER_NO_SUCH_TABLE
    // (missing/mis-applied migration) from a constraint or connection failure.
    console.error('[AI Tool] executeCreateExpense transaction failed:', err.code || 'UNKNOWN', err.message);
    return {
      success: false,
      message: 'Failed to record expense. Transaction failed.',
      requiresClarification: false,
    };
  } finally {
    if (conn) {
      conn.release();
    }
  }
}

// ── Gemini Tool Declarations ──────────────────────────────────────────────
const { executeSearchAndAnalysis } = require('./transactionSearchService');

const AI_TOOLS = [
  {
    functionDeclarations: [
      {
        name: 'create_expense',
        description: 'Record a new expense or income transaction in the user account. Use this when the user reports an expense they spent, bought, or paid for.',
        parameters: {
          type: 'OBJECT',
          properties: {
            amount: {
              type: 'NUMBER',
              description: 'The numeric amount of money spent or earned (in INR). Must be greater than 0.',
            },
            description: {
              type: 'STRING',
              description: 'Short description of what the expense was for, merchant name, or item name (e.g. "Chole", "Petrol", "Lunch", "Groceries").',
            },
            category_name: {
              type: 'STRING',
              description: 'The category for this expense (e.g. Food, Fuel, Shopping, Travel, Bills, Entertainment, Health, Salary).',
            },
            expense_date: {
              type: 'STRING',
              description: 'The date of the transaction in YYYY-MM-DD format. Default to today in Asia/Kolkata if not mentioned.',
            },
            transaction_type: {
              type: 'STRING',
              enum: ['expense', 'income'],
              description: 'Whether this transaction is an expense or income. Defaults to "expense".',
            },
            idempotency_key: {
              type: 'STRING',
              description: 'Client-generated UUID v4 request identifier for idempotent execution.',
            },
          },
          required: ['amount', 'description', 'category_name'],
        },
      },
      {
        name: 'search_transactions',
        description: 'Search, filter, and analyse the authenticated user\'s transaction history and category-wise spending or income. Use this when the user asks to view, search, filter, list, or analyse their past transactions, category totals, spending comparisons, or income.',
        parameters: {
          type: 'OBJECT',
          properties: {
            category_name: {
              type: 'STRING',
              description: 'Optional category name to filter by (e.g. "Food", "Fuel", "Shopping", "Bills", "Travel", "Entertainment", "Health", "Salary").',
            },
            start_date: {
              type: 'STRING',
              description: 'Optional start date in YYYY-MM-DD format (inclusive).',
            },
            end_date: {
              type: 'STRING',
              description: 'Optional end date in YYYY-MM-DD format (inclusive).',
            },
            transaction_type: {
              type: 'STRING',
              enum: ['expense', 'income', 'all'],
              description: 'Filter by transaction type: "expense", "income", or "all". Defaults to "all".',
            },
            min_amount: {
              type: 'NUMBER',
              description: 'Optional minimum transaction amount (inclusive).',
            },
            max_amount: {
              type: 'NUMBER',
              description: 'Optional maximum transaction amount (inclusive).',
            },
            search_query: {
              type: 'STRING',
              description: 'Optional search keyword to match merchant name, title, or description (e.g. "petrol", "uber", "swiggy", "chole").',
            },
            page: {
              type: 'INTEGER',
              description: 'Page number for pagination (starts at 1). Defaults to 1.',
            },
            limit: {
              type: 'INTEGER',
              description: 'Number of transactions to return per page (max 50, defaults to 10).',
            },
          },
        },
      },
      {
        name: 'edit_transaction',
        description: 'Edit or update an existing transaction (expense or income). You can identify the transaction by transaction_id, relative_descriptor ("last", "latest"), search_amount, search_description, or search_category_name, and provide one or more updated fields: new_amount, new_category_name, new_description, new_expense_date, or new_transaction_type.',
        parameters: {
          type: 'OBJECT',
          properties: {
            transaction_id: {
              type: 'INTEGER',
              description: 'Optional explicit numeric ID of the transaction to update.',
            },
            relative_descriptor: {
              type: 'STRING',
              enum: ['last', 'latest'],
              description: 'Optional relative descriptor such as "last" or "latest" to target the most recent transaction.',
            },
            search_amount: {
              type: 'NUMBER',
              description: 'Original amount of the transaction to find (e.g. 500 in "change my 500 food expense").',
            },
            search_description: {
              type: 'STRING',
              description: 'Original description or merchant keyword of the transaction to find (e.g. "petrol", "pizza", "swiggy").',
            },
            search_category_name: {
              type: 'STRING',
              description: 'Original category name to match (e.g. "Food", "Fuel").',
            },
            search_expense_date: {
              type: 'STRING',
              description: 'Original date of the transaction to find: YYYY-MM-DD, or a relative keyword such as "today" or "yesterday" (resolved server-side in Asia/Kolkata).',
            },
            new_amount: {
              type: 'NUMBER',
              description: 'The updated amount (e.g. 600 in "change 500 to 600").',
            },
            new_category_name: {
              type: 'STRING',
              description: 'The new category name (e.g. "Travel", "Food").',
            },
            new_description: {
              type: 'STRING',
              description: 'The new description or note. A transaction\'s name, title, description and note are all this same single field — when the user renames a transaction ("edit Zinger today name to Zinger+Fried Ch"), pass the new text here.',
            },
            new_expense_date: {
              type: 'STRING',
              description: 'The new date in YYYY-MM-DD format or relative date ("today", "yesterday").',
            },
            new_transaction_type: {
              type: 'STRING',
              enum: ['expense', 'income'],
              description: 'The updated transaction type ("expense" or "income").',
            },
          },
        },
      },
      {
        name: 'delete_transaction',
        description: 'Delete an existing transaction immediately. Identify the transaction by transaction_id, relative_descriptor ("last", "latest"), search_amount, search_description, or search_category_name. The deletion is applied at once and can be reversed by the user with "undo".',
        parameters: {
          type: 'OBJECT',
          properties: {
            transaction_id: {
              type: 'INTEGER',
              description: 'Optional explicit numeric ID of the transaction to delete.',
            },
            relative_descriptor: {
              type: 'STRING',
              enum: ['last', 'latest'],
              description: 'Optional relative descriptor such as "last" or "latest" to target the most recent transaction.',
            },
            search_amount: {
              type: 'NUMBER',
              description: 'Amount of the transaction to delete (e.g. 500 in "delete my 500 pizza expense").',
            },
            search_description: {
              type: 'STRING',
              description: 'Description or keyword of the transaction to delete (e.g. "pizza", "swiggy").',
            },
            search_category_name: {
              type: 'STRING',
              description: 'Category name of the transaction to delete.',
            },
          },
        },
      },
      {
        name: 'manage_recurring_transactions',
        description: 'Search, view, update, or disable/enable recurring transactions and subscription schedules (e.g. "show my recurring expenses", "disable my Netflix recurring expense", "update my rent amount to 15000").',
        parameters: {
          type: 'OBJECT',
          properties: {
            action: {
              type: 'STRING',
              enum: ['search', 'edit', 'toggle_status'],
              description: 'Action to perform: "search" (view/list), "edit" (update amount/category/cadence), or "toggle_status" (enable/disable/pause).',
            },
            recurring_id: {
              type: 'INTEGER',
              description: 'Optional ID of the recurring transaction.',
            },
            search_query: {
              type: 'STRING',
              description: 'Search keyword matching recurring note or title (e.g. "Netflix", "Rent", "Gym").',
            },
            status: {
              type: 'STRING',
              enum: ['active', 'disabled', 'all'],
              description: 'Status filter for search action: "active", "disabled", or "all".',
            },
            new_amount: {
              type: 'NUMBER',
              description: 'New amount for edit action.',
            },
            new_category_name: {
              type: 'STRING',
              description: 'New category name for edit action.',
            },
            new_description: {
              type: 'STRING',
              description: 'New description for edit action.',
            },
            new_frequency: {
              type: 'STRING',
              enum: ['daily', 'weekly', 'monthly', 'yearly'],
              description: 'New frequency cadence for edit action.',
            },
            enable: {
              type: 'BOOLEAN',
              description: 'For toggle_status action: true to enable/resume, false to disable/pause.',
            },
          },
          required: ['action'],
        },
      },
    ],
  },
];

const { executeEditTransaction } = require('./transactionEditService');
const { executeDeleteTransaction } = require('./transactionDeleteService');
const {
  searchRecurringTransactions,
  executeEditRecurringTransaction,
  executeToggleRecurringTransaction,
} = require('./recurringManagementService');

module.exports = {
  executeCreateExpense,
  executeSearchAndAnalysis,
  executeEditTransaction,
  executeDeleteTransaction,
  searchRecurringTransactions,
  executeEditRecurringTransaction,
  executeToggleRecurringTransaction,
  resolveExpenseDate,
  resolveUserCategory,
  isValidUuidV4,
  createDeterministicFingerprint,
  AI_TOOLS,
};
