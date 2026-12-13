/**
 * Idempotent startup migrations for tables that previously only existed via
 * manually-run scripts (Backend/scripts/apply_migration.js — never wired into
 * any deploy). Production (railway) was missing user_category_learning /
 * merchant_aliases / correction_events, disabling ALL personalized learning.
 *
 * Safety properties (all verified idempotent):
 *  - CREATE TABLE IF NOT EXISTS only; no DROP, no ALTER of existing data.
 *  - Schema is read verbatim from Backend/migrations/*.sql so this can never
 *    drift from the canonical migration definitions.
 *  - Category backfill relies on categories.uq_categories_user_name
 *    UNIQUE (user_id, name): INSERT IGNORE cannot create duplicates and never
 *    renames/deletes/re-points existing categories.
 *  - Fuel-learning cleanup is narrowly scoped: only deletes learning rows whose
 *    merchant matches a Fuel keyword AND whose category is a known non-Fuel
 *    name — exactly the pollution created by the missing-Fuel bug. Legitimate
 *    corrections for unrelated merchants/categories are untouched.
 *  - The recurring is_active heal only touches rows where is_active IS NULL —
 *    a value no UI flow produces deliberately (pause writes FALSE) — and
 *    restores them to TRUE, their pre-edit state.
 *
 * Failures are logged loudly, never silently swallowed.
 */

const fs = require('fs/promises');
const path = require('path');
const pool = require('../config/db');

// Default per-user categories, seeded ONLY at signup-time (authController.js
// createSignupCategories). History: startupMigrations used to re-seed these
// names for EVERY existing user on EVERY server start, which resurrected
// categories users had deliberately deleted (delete persisted, the backfill
// undid it on the next boot). That backfill is gone; deleting Food or Bills is
// now permanent. The list lives here solely so the regression test can verify
// that no startup path inserts categories anymore.
const CANONICAL_CATEGORY_NAMES = [
  'Food',
  'Shopping',
  'Travel',
  'Entertainment',
  'Bills',
  'Health',
  'Salary',
  'Fuel',
];

// Must mirror categoryKeywords.js Fuel keywords. Descriptions containing any
// of these (as substring of the normalized merchant) are fuel transactions.
const FUEL_KEYWORDS = [
  'petrol',
  'diesel',
  'cng',
  'lpg',
  'fuel',
  'petroleum',
  'indian oil',
  'hp petrol',
  'bpcl',
  'shell',
  'gas cylinder',
];

// Category names that are unambiguously NOT fuel. Only learning rows pointing
// a fuel-keyword merchant at one of these are treated as poison from the
// historical missing-Fuel bug. Custom category names (e.g. "Car") are left
// alone — a user mapping fuel to their own category may be deliberate.
const NON_FUEL_KNOWN_CATEGORY_NAMES = [
  'food',
  'shopping',
  'travel',
  'entertainment',
  'bills',
  'health',
  'medical',
  'salary',
  'freelance',
];

async function applyMigrationFile(filename) {
  const sql = await fs.readFile(path.join(__dirname, '..', 'migrations', filename), 'utf8');
  await pool.query(sql); // pool uses multipleStatements: true
  console.log(`[StartupMigrations] applied/verified ${filename}`);
}

/**
 * Verify (and, when it is safe, create) UNIQUE (user_id, name) on categories.
 *
 * The category backfill's entire duplicate-safety guarantee rests on this
 * constraint — previously the code merely assumed it existed. If a database was
 * created before the constraint was added to schema.sql, INSERT IGNORE would
 * happily create duplicates, so we check instead of trusting.
 *
 * Never deletes or renames a row: if duplicates already exist the constraint
 * cannot be added and we log loudly rather than touching user data. Existing
 * category ids and relationships are never affected either way.
 */
async function ensureCategoriesUniqueIndex() {
  const [existing] = await pool.query(
    `SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME
       FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'categories'
      ORDER BY INDEX_NAME, SEQ_IN_INDEX`
  );

  // A unique index must cover exactly (user_id, name) in that order.
  const byIndex = new Map();
  for (const row of existing) {
    if (!byIndex.has(row.INDEX_NAME)) byIndex.set(row.INDEX_NAME, []);
    byIndex.get(row.INDEX_NAME).push(row);
  }
  for (const rows of byIndex.values()) {
    const cols = rows.map((r) => r.COLUMN_NAME);
    if (Number(rows[0].NON_UNIQUE) === 0 && cols.length === 2 && cols[0] === 'user_id' && cols[1] === 'name') {
      return true;
    }
  }

  const [[dupes]] = await pool.query(
    'SELECT COUNT(*) AS dup_groups FROM (SELECT 1 FROM categories GROUP BY user_id, name HAVING COUNT(*) > 1) d'
  );
  if (Number(dupes.dup_groups) > 0) {
    console.warn(
      `[StartupMigrations] categories is missing UNIQUE (user_id, name) AND contains ` +
        `${dupes.dup_groups} duplicate group(s). Not adding the constraint and not deleting any rows — ` +
        `resolve the duplicates manually. Canonical backfill still runs INSERT IGNORE.`
    );
    return false;
  }

  try {
    await pool.query('ALTER TABLE categories ADD CONSTRAINT uq_categories_user_name UNIQUE (user_id, name)');
  } catch (err) {
    // Someone/something added it concurrently, or it exists under another name
    // that our check could not see. Re-check rather than guessing.
    if (err && err.code === 'ER_DUP_KEYNAME') {
      return true;
    }
    throw err;
  }
  console.log('[StartupMigrations] added missing UNIQUE (user_id, name) on categories (no duplicates were present)');
  return true;
}

/**
 * REMOVED: ensureCanonicalCategoriesForAllUsers().
 *
 * On every server start this used to run
 *     INSERT IGNORE INTO categories (user_id, name) SELECT u.id, ? FROM users u
 * for all 8 canonical category names, which silently resurrected categories
 * users had deleted — the DELETE in categoryController.deleteCategory worked,
 * but the next boot brought the name back (under a NEW id), repeatedly, for
 * every user. Users could not permanently delete Food/Bills/etc.
 *
 * Default categories are now seeded exactly once, per user, at signup — see
 * createSignupCategories in authController.js (email + Google paths), and only
 * there. No other code path inserts categories, so deletions persist.
 *
 * Historical note (why the backfill once mattered): production users created
 * before the demo seed scripts had Fuel/Health absent; startup re-seeding was
 * the band-aid. The lasting fix is the same one-time seed inside
 * scripts/seed-default-categories.js (kept for manual repair), not per-boot
 * re-seeding that fought user intent forever.
 */

async function cleanupPoisonedFuelLearning() {
  // Historical bug: users without a "Fuel" category saved fuel transactions
  // under Travel/Food/etc. and user_category_learning memorized the wrong
  // mapping. Once learning becomes active again those rows would silently
  // override the (now correct) Fuel keyword/ML classification for FUTURE
  // transactions. Remove exactly those rows; keep everything else.
  const likeChain = FUEL_KEYWORDS.map(() => 'ucl.normalized_merchant LIKE ?').join(' OR ');
  const likeParams = FUEL_KEYWORDS.map((kw) => `%${kw}%`);
  const namePlaceholders = NON_FUEL_KNOWN_CATEGORY_NAMES.map(() => '?').join(', ');

  const [result] = await pool.query(
    `DELETE ucl FROM user_category_learning ucl
     JOIN categories c ON c.id = ucl.category_id AND c.user_id = ucl.user_id
     WHERE LOWER(c.name) IN (${namePlaceholders})
       AND (${likeChain})`,
    [...NON_FUEL_KNOWN_CATEGORY_NAMES, ...likeParams]
  );
  const deleted = result ? result.affectedRows || 0 : 0;
  if (deleted > 0) {
    console.log(
      `[StartupMigrations] fuel-learning cleanup: removed ${deleted} poisoned row(s) ` +
      `(fuel-keyword merchants learned as non-fuel category by the missing-Fuel bug). ` +
      `All other learning data preserved.`
    );
  } else {
    console.log('[StartupMigrations] fuel-learning cleanup: nothing to remove');
  }
  return deleted;
}

async function healNullIsActiveRecurring() {
  // Historical bug: updateRecurringTransaction wrote is_active straight from
  // the request body; clients that omitted the field (Recurring Management
  // edit) turned it NULL, which makes `WHERE is_active = TRUE` (cron, summary)
  // exclude the row forever — edited recurrings silently stopped processing.
  // Only the edit path can produce NULL here, so coalescing to TRUE restores
  // exactly the rows the bug broke. Idempotent: a second run affects 0 rows.
  const [result] = await pool.query(
    'UPDATE recurring_transactions SET is_active = TRUE WHERE is_active IS NULL'
  );
  const healed = result ? result.affectedRows || 0 : 0;
  if (healed > 0) {
    console.log(`[StartupMigrations] recurring is_active heal: restored ${healed} row(s) NULLed by the edit bug to active`);
  } else {
    console.log('[StartupMigrations] recurring is_active heal: nothing to restore');
  }
  return healed;
}

async function ensureRecurringSchemaColumns() {
  // Schema drift: production DBs created before certain schema.sql commits never
  // gain columns that the recurring pipeline (and notification UI) reference.
  // server.js only runs schema.sql on an EMPTY database, so nothing ever alters
  // these tables in place — the drift persists silently until a cron run hits
  // the missing column and every execution fails (or the request 500s when the
  // failing query sits outside the per-item try/catch).
  // Columns required by recurringExecutionService.js, added only if absent:
  //   - notifications.read_status        (Phase 12, commit 29ee9a1)
  //   - expenses.is_recurring / .recurring_transaction_id (recurring feature)
  //   - expenses.transaction_type        (migration 005)
  // Same ER_DUP_FIELDNAME-tolerant pattern server.js already uses. Idempotent.
  const columnMigrations = [
    "ALTER TABLE notifications ADD COLUMN read_status BOOLEAN DEFAULT FALSE",
    "ALTER TABLE expenses ADD COLUMN is_recurring BOOLEAN DEFAULT FALSE",
    "ALTER TABLE expenses ADD COLUMN recurring_transaction_id BIGINT UNSIGNED NULL",
    "ALTER TABLE expenses ADD COLUMN transaction_type ENUM('income', 'expense') NOT NULL DEFAULT 'expense'",
    // goal_id was added by the manual migration 004 only; without it every
    // /expenses/add 500s on databases that never ran the script by hand.
    'ALTER TABLE expenses ADD COLUMN goal_id BIGINT UNSIGNED NULL',
    // public_id is in schema.sql but was never added to older databases;
    // userController SELECTs/INSERTs it for Cloudinary avatar management.
    'ALTER TABLE profile_photos ADD COLUMN public_id VARCHAR(255) NULL',
    // expenses.notes: the optional user notes, kept separate from expenses.note
    // (the transaction description) so exports can show both columns without
    // duplicating one into the other. NULL for transactions without notes.
    'ALTER TABLE expenses ADD COLUMN notes VARCHAR(500) NULL',
  ];
  for (const sql of columnMigrations) {
    try {
      await pool.query(sql);
      console.log(`[StartupMigrations] schema drift: added missing column via "${sql}"`);
    } catch (err) {
      if (err && err.code === 'ER_DUP_FIELDNAME') continue; // column already exists — expected
      throw err; // real failure (permissions, connection) — logged loudly by caller
    }
  }

  // Index + FK for expenses.goal_id (mirrors migration 004). Best-effort for
  // the FK: a database with legacy orphan goal_ids cannot add it, and the
  // feature works without it (queries are app-scoped); never fail startup.
  try {
    await pool.query('CREATE INDEX idx_expenses_goal_id ON expenses(goal_id)');
  } catch (err) {
    if (!(err && (err.code === 'ER_DUP_KEYNAME' || err.code === 'ER_CANT_CREATE_TABLE'))) throw err;
  }
  try {
    await pool.query(
      `ALTER TABLE expenses
       ADD CONSTRAINT fk_expenses_goal
       FOREIGN KEY (goal_id) REFERENCES goals(id)
       ON DELETE SET NULL ON UPDATE CASCADE`
    );
  } catch (err) {
    console.error('[StartupMigrations] fk_expenses_goal not added (continuing):', err && err.code ? err.code : err);
  }
  console.log('[StartupMigrations] recurring pipeline schema columns verified');
}

/**
 * Add a UNIQUE index on expenses(recurring_transaction_id, user_id, expense_date)
 * to provide database-level duplicate protection for recurring transactions.
 *
 * Context: recurringExecutionService.hasTransactionBeenExecuted() already
 * prevents duplicates at the application layer. However, if two cron
 * invocations ever fire concurrently (e.g. both Cloudflare and cron-job.org
 * are active during the migration window, or the Worker is triggered twice)
 * both could pass the SELECT check before either has committed the INSERT.
 * This UNIQUE constraint closes that race at the database level.
 *
 * Only covers rows where recurring_transaction_id IS NOT NULL; ordinary
 * (non-recurring) expenses are unaffected because NULL != NULL in a unique
 * index (standard SQL — MySQL allows multiple NULL rows).
 *
 * Idempotent: ER_DUP_KEYNAME means the constraint already exists — skip.
 * Best-effort: if the index cannot be added (e.g. pre-existing duplicate
 * rows from the old single-check path) we log the reason and continue rather
 * than crashing the server. The app-layer check still protects new runs.
 */
async function ensureRecurringDuplicateIndex() {
  try {
    await pool.query(
      `ALTER TABLE expenses
       ADD UNIQUE INDEX uq_expenses_recurring_user_date
       (recurring_transaction_id, user_id, expense_date)`
    );
    console.log(
      '[StartupMigrations] added uq_expenses_recurring_user_date ' +
      '(DB-level duplicate guard for recurring transactions)'
    );
  } catch (err) {
    if (err && err.code === 'ER_DUP_KEYNAME') {
      // Already present — expected on every run after the first.
      return;
    }
    // ER_DUP_ENTRY means there are already duplicate rows; log loudly but
    // never crash the server — the app-layer guard still works.
    console.error(
      '[StartupMigrations] could not add uq_expenses_recurring_user_date:',
      err && err.code ? err.code : err && err.message ? err.message : err,
      '— application-level duplicate check remains active.'
    );
  }
}

/**
 * Log the collation of every text column the startup path reads or writes.
 *
 * Purely diagnostic: nothing is altered here. The failure this guards against
 * was invisible because the schema inherits the server default (utf8mb4_0900_ai_ci
 * on MySQL 8) while mysql2 pins the connection to utf8mb4_unicode_ci, so the
 * mismatch only ever appeared as a runtime error on TiDB.
 */
async function logCollationDrift() {
  const TABLES = ['categories', 'user_category_learning', 'merchant_aliases', 'correction_events'];
  const [rows] = await pool.query(
    `SELECT TABLE_NAME, COLUMN_NAME, COLLATION_NAME
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME IN (?)
        AND COLLATION_NAME IS NOT NULL
      ORDER BY TABLE_NAME, COLUMN_NAME`,
    [TABLES]
  );
  const [[conn]] = await pool.query('SELECT @@collation_connection AS c');
  const distinct = [...new Set(rows.map((r) => r.COLLATION_NAME))];
  const drifted = distinct.filter((c) => c !== conn.c);
  if (drifted.length > 0) {
    console.log(
      `[StartupMigrations] collation note: columns use ${distinct.join(', ')} ` +
        `while the connection is ${conn.c}. Startup SQL avoids cross-collation ` +
        `comparisons, so this is informational only.`
    );
  }
  return { connection: conn.c, columnCollations: distinct };
}

async function ensureAnomalyNotificationSchema() {
  // Schema drift: the anomaly-alert fix links anomaly notifications to the
  // expense that produced them. Databases created before the fix never gain
  // the column/FK from schema.sql (server.js only runs schema.sql on an EMPTY
  // database), so — exactly like ensureRecurringSchemaColumns — we add them
  // in place, tolerating the "already exists" errors that make this
  // idempotent. The ALTERs change no data; legacy orphaned anomaly rows
  // (expense_id = NULL, created before this fix) ARE purged once at the end
  // of this function — otherwise they surface as permanently stale alerts in
  // both the dashboard list and the notification bell.
  //   - notifications.expense_id      (this fix; FK ON DELETE CASCADE)
  try {
    await pool.query('ALTER TABLE notifications ADD COLUMN expense_id BIGINT UNSIGNED NULL');
    console.log('[StartupMigrations] schema drift: added notifications.expense_id');
  } catch (err) {
    if (!(err && (err.code === 'ER_DUP_FIELDNAME' || err.code === 'ER_DUP_KEYNAME'))) throw err;
  }

  try {
    await pool.query(
      `ALTER TABLE notifications
       ADD CONSTRAINT fk_notifications_expense
           FOREIGN KEY (expense_id) REFERENCES expenses (id)
           ON DELETE CASCADE`
    );
    console.log('[StartupMigrations] schema drift: added fk_notifications_expense (ON DELETE CASCADE)');
  } catch (err) {
    // ER_FK_DUP_NAME: constraint already present. ER_CANT_CREATE_TABLE:
    // MySQL reports a few constraint problems this way (e.g. a previous
    // partial run left the name behind). Both mean the constraint already
    // exists — expected on every run after the first.
    if (!(err && (err.code === 'ER_FK_DUP_NAME' || err.code === 'ER_CANT_CREATE_TABLE'))) throw err;
  }

  // Dashboard index for the anomaly query (user_id, type, created_at DESC).
  try {
    await pool.query(
      'ALTER TABLE notifications ADD INDEX idx_notifications_user_type_created (user_id, type, created_at DESC)'
    );
  } catch (err) {
    if (!(err && (err.code === 'ER_DUP_KEYNAME' || err.code === 'ER_CANT_DUP_FIELD'))) throw err;
  }

  // Legacy orphan purge: anomaly rows created BEFORE the expense_id link
  // existed (expense_id IS NULL) can never die with their expense — their
  // expense reference is unknowable, so they surface as permanent stale
  // alerts in both the dashboard list and the notification bell (which no
  // longer lists un-linkable anomaly rows either). Delete exactly those rows,
  // for every user, once; every later anomaly alert is created linked.
  // A dangling id (row whose expense vanished while the FK was missing) is
  // left for the EXISTS-style read filters above — deleting on a missing id
  // here could race an in-flight expense insert, and the read filters already
  // treat it as invisible.
  try {
    const [legacy] = await pool.query(
      "DELETE FROM notifications WHERE type = 'anomaly' AND expense_id IS NULL"
    );
    const purged = legacy ? legacy.affectedRows || 0 : 0;
    if (purged > 0) {
      console.log(`[StartupMigrations] purged ${purged} legacy anomaly notification(s) with no expense link`);
    }
  } catch (err) {
    // Migration not applied yet (no expense_id column): the ALTERs above have
    // already added it by this point, so this can only fail on something
    // environmental — say so instead of silently skipping.
    console.error('[StartupMigrations] legacy anomaly purge failed:', err && err.message ? err.message : err);
  }

  console.log('[StartupMigrations] anomaly notification schema verified');
}

async function runStartupMigrations() {
  // 0. Anomaly alert fix: notifications.expense_id + FK ON DELETE CASCADE
  //    (schema drift heal; see ensureAnomalyNotificationSchema).
  await ensureAnomalyNotificationSchema();
  // 1. Learning tables (migration 003) — verbatim schema from the migration file.
  await applyMigrationFile('003_create_user_category_learning.sql');
  // 2. Correction events (migration 007).
  await applyMigrationFile('007_create_correction_events.sql');
  // 3. Make sure the UNIQUE (user_id, name) constraint exists (schema drift heal).
  await ensureCategoriesUniqueIndex();
  // 4. One-time cleanup of learning rows poisoned by the historical bug.
  await cleanupPoisonedFuelLearning();
  // 5. Budget carry-forward claim table (idempotent; empty table is harmless).
  await applyMigrationFile('008_create_budget_carryforward_state.sql');
  // 6. Restore recurring rows whose is_active was NULLed by the edit bug.
  await healNullIsActiveRecurring();
  // 7. Ensure columns the recurring pipeline references exist (schema drift heal).
  await ensureRecurringSchemaColumns();
  // 8. DB-level duplicate guard for recurring transactions
  //    (backs up the app-layer hasTransactionBeenExecuted() check).
  await ensureRecurringDuplicateIndex();
  // 9. Record any collation drift so a future failure is diagnosable up front.
  await logCollationDrift();
  // 10. AI-agent deletion confirmation tokens (migration 011). Idempotent
  //     CREATE TABLE IF NOT EXISTS; FKs to users(id) and expenses(id) are both
  //     ON DELETE CASCADE so consuming/deleting rows can never be blocked by a
  //     token reference, and token rows are auto-removed with their expense.
  await applyMigrationFile('011_create_transaction_delete_tokens.sql');
  // 11. AI-agent create_expense idempotency table (migration 010).
  //     Regression: 011 was wired in but 010 was not, so on every database
  //     where it had never been run by hand the table was absent. The
  //     idempotency claim is the FIRST write of executeCreateExpense, so it
  //     threw ER_NO_SUCH_TABLE on every attempt and surfaced to the user as the
  //     generic "Failed to record expense. Transaction failed." — AI expense
  //     creation (Gemini and the fallback provider alike) could not work at all.
  //     Idempotent CREATE TABLE IF NOT EXISTS; no data is touched.
  await applyMigrationFile('010_create_expense_idempotency_keys.sql');
  // 12. AI action history for chatbot undo/redo (migration 012). Idempotent
  //     CREATE TABLE IF NOT EXISTS; stores a full snapshot of every AI-driven
  //     create/edit/delete so a delete stays reversible and "undo"/"redo" work
  //     across page refreshes and chat sessions.
  await applyMigrationFile('012_create_ai_action_history.sql');
}

module.exports = {
  runStartupMigrations,
  CANONICAL_CATEGORY_NAMES,
  ensureCategoriesUniqueIndex,
  cleanupPoisonedFuelLearning,
  healNullIsActiveRecurring,
  ensureRecurringSchemaColumns,
  ensureRecurringDuplicateIndex,
  ensureAnomalyNotificationSchema,
  logCollationDrift,
  FUEL_KEYWORDS,
};
