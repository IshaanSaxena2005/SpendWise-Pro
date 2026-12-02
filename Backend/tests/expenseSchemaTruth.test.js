/**
 * Expense schema-truth regression suite (Phase 2 of the `e.title` fix).
 *
 * Production runs the schema defined by `schema/schema.sql` plus the tracked
 * migrations. That schema has `expenses.note` — it has NEVER had a `title`
 * column (the local dev database drifted by gaining one, which is exactly why
 * the suite never caught the production `Unknown column 'e.title'` failure).
 *
 * This file makes the PRODUCTION SCHEMA THE SOURCE OF TRUTH:
 *
 *   1. Parses the canonical expense columns from schema.sql + migrations.
 *   2. Static SQL audit: no production query may reference `e.title`,
 *      `expenses.title`, insert a `title` column, or use any `e.<col>` outside
 *      the canonical column set.
 *   3. Schema-faithful executable test: builds a TEMPORARY table containing
 *      EXACTLY the canonical columns and replays every static production
 *      SELECT that touches `expenses` against it — any query using a column
 *      the real schema lacks fails here, not in production.
 *   4. Live verification of financial-context construction and of transaction
 *      EDIT and DELETE identification against the `note` field.
 *
 * Run with:  cd Backend && node --test tests/expenseSchemaTruth.test.js
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

require('dotenv').config();
const pool = require('../config/db');
const { ensureCategory } = require('./helpers/ensureCategory');

const ROOT = path.resolve(__dirname, '..');

// ── Canonical schema parsing ─────────────────────────────────────────────────

const COLUMN_TYPE_RE =
  /^\s*`?([a-z_][a-z0-9_]*)`?\s+(BIGINT|MEDIUMINT|SMALLINT|TINYINT|INTEGER|INT|VARCHAR|CHAR|TEXT|DECIMAL|NUMERIC|DATE|DATETIME|TIMESTAMP|BOOLEAN|BOOL|ENUM|FLOAT|DOUBLE|REAL|YEAR)\b/i;

function parseCanonicalExpenseColumns() {
  const schemaSql = fs.readFileSync(path.join(ROOT, 'schema', 'schema.sql'), 'utf8');
  const createMatch = schemaSql.match(/CREATE\s+TABLE\s+expenses\s*\(([\s\S]*?)\)\s*ENGINE/i);
  assert.ok(createMatch, 'schema.sql must contain CREATE TABLE expenses (...) ENGINE');

  const cols = new Map();
  for (const line of createMatch[1].split(/\r?\n/)) {
    if (!COLUMN_TYPE_RE.test(line)) continue; // skips CONSTRAINT / FOREIGN KEY / ON DELETE lines
    let def = line.trim().replace(/,\s*$/, '');
    def = def.replace(/\bAUTO_INCREMENT\b/i, '').replace(/\bPRIMARY\s+KEY\b/i, '').replace(/\s+/g, ' ').trim();
    const name = line.match(COLUMN_TYPE_RE)[1].toLowerCase();
    cols.set(name, def);
  }
  assert.ok(cols.size > 0, 'failed to parse any columns from CREATE TABLE expenses');

  // Tracked migrations may ADD columns (004: goal_id, 005: transaction_type).
  const migDir = path.join(ROOT, 'migrations');
  for (const file of fs.readdirSync(migDir).filter((f) => f.endsWith('.sql'))) {
    const sql = fs.readFileSync(path.join(migDir, file), 'utf8');
    // Handles both `ADD COLUMN name type` and `ADD COLUMN IF NOT EXISTS name type`.
    const re = /ALTER\s+TABLE\s+expenses\s+ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-z_][a-z0-9_]*)\s+([^;]+);/gi;
    let m;
    while ((m = re.exec(sql))) {
      const name = m[1].toLowerCase();
      const parts = m[2].split(/\s*,\s*ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?/i); // defensive: multi-ADD statements
      if (!cols.has(name)) {
        const def = parts[0].replace(/\s+AFTER\s+\w+/gi, '').replace(/\s+FIRST\b/gi, '').replace(/\s+/g, ' ').trim();
        cols.set(name, `${m[1]} ${def}`);
      }
      for (let i = 1; i < parts.length; i++) {
        const pm = parts[i].match(/^([a-z_][a-z0-9_]*)\s+([\s\S]+)$/i);
        if (pm && !cols.has(pm[1].toLowerCase())) cols.set(pm[1].toLowerCase(), `${pm[1]} ${pm[2].trim()}`);
      }
    }
  }
  return cols;
}

const CANONICAL = parseCanonicalExpenseColumns();

// ── Production source scanning ───────────────────────────────────────────────

function productionSourceFiles() {
  const files = [];
  for (const dir of ['services', 'controllers', 'routes', 'scripts']) {
    const abs = path.join(ROOT, dir);
    for (const f of fs.readdirSync(abs)) {
      if (f.endsWith('.js')) files.push(path.join(abs, f));
    }
  }
  files.push(path.join(ROOT, 'server.js'));
  return files;
}

function extractSqlStrings(src) {
  const out = [];
  const backtick = /`([^`]*)`/g;
  let m;
  while ((m = backtick.exec(src))) out.push(m[1]);
  const single = /'([^'\n]+)'/g;
  while ((m = single.exec(src))) out.push(m[1]);
  const double = /"([^"\n]+)"/g;
  while ((m = double.exec(src))) out.push(m[1]);
  return out;
}

const TOUCHES_EXPENSES = /\b(?:FROM|JOIN|INTO|UPDATE)\s+expenses\b/i;

function collectStaticFindings() {
  const findings = [];
  for (const file of productionSourceFiles()) {
    const src = fs.readFileSync(file, 'utf8');
    const rel = path.relative(ROOT, file);
    for (const sql of extractSqlStrings(src)) {
      if (!TOUCHES_EXPENSES.test(sql)) continue;

      if (/\be\.title\b/.test(sql)) {
        findings.push(`${rel}: invalid reference e.title in SQL: ${sql.trim().slice(0, 160)}`);
      }
      if (/\bexpenses\.title\b/.test(sql)) {
        findings.push(`${rel}: invalid reference expenses.title in SQL: ${sql.trim().slice(0, 160)}`);
      }

      const insert = sql.match(/INSERT\s+INTO\s+expenses\s*\(([^)]*)\)/i);
      if (insert && !insert[1].includes('${')) {
        for (const col of insert[1].split(',').map((c) => c.replace(/[`'"\s]/g, '').toLowerCase()).filter(Boolean)) {
          if (!CANONICAL.has(col)) {
            findings.push(`${rel}: INSERT INTO expenses uses non-canonical column "${col}"`);
          }
        }
      }

      // `e.<col>` is only meaningful where expenses is aliased as `e`.
      if (/\b(?:FROM|JOIN)\s+expenses\s+e\b/i.test(sql)) {
        for (const m of sql.matchAll(/\be\.([a-z_][a-z0-9_]*)\b/gi)) {
          const col = m[1].toLowerCase();
          if (!CANONICAL.has(col)) {
            findings.push(`${rel}: query uses e.${col} which is not a canonical expenses column (SQL: ${sql.trim().slice(0, 140)})`);
          }
        }
      }
      for (const m of sql.matchAll(/\bexpenses\.([a-z_][a-z0-9_]*)\b/gi)) {
        const col = m[1].toLowerCase();
        if (!CANONICAL.has(col)) {
          findings.push(`${rel}: query uses expenses.${col} which is not a canonical expenses column`);
        }
      }
    }
  }
  return findings;
}

function countPlaceholders(sql) {
  const stripped = sql.replace(/'[^']*'/g, '').replace(/"[^"]*"/g, '').replace(/`[^`]*`/g, '');
  return (stripped.match(/\?/g) || []).length;
}

// ── Tests ────────────────────────────────────────────────────────────────────

test('S1. canonical schema has note and has never had a title column', () => {
  assert.ok(CANONICAL.has('note'), 'schema.sql must define expenses.note');
  assert.ok(!CANONICAL.has('title'), 'canonical expenses schema must NOT contain a title column');
  assert.ok(CANONICAL.has('goal_id'), 'migration 004 must contribute goal_id');
  assert.ok(CANONICAL.has('transaction_type'), 'migration 005 must contribute transaction_type');
});

test('S2. static audit: no production SQL references invalid expense-title columns', () => {
  const findings = collectStaticFindings();
  assert.deepEqual(findings, [], `invalid expense-title references found:\n${findings.join('\n')}`);
});

test('S3. schema-faithful replay: every static production SELECT on expenses runs against the canonical table shape', async () => {
  // A real table (dropped in `finally`), not TEMPORARY: MySQL cannot reopen a
  // TEMPORARY table more than once within a single query, and several
  // production queries reference expenses twice (e.g. goalController's dual
  // SUM subqueries over the same alias).
  const ddl = `CREATE TABLE expenses_faithful (\n  ${[...CANONICAL.values()].join(',\n  ')}\n) ENGINE=InnoDB`;

  const queries = [];
  for (const file of productionSourceFiles()) {
    const src = fs.readFileSync(file, 'utf8');
    const rel = path.relative(ROOT, file);
    for (const sql of extractSqlStrings(src)) {
      if (!/^\s*SELECT/i.test(sql)) continue;               // replay SELECTs only
      if (sql.includes('${')) continue;                     // dynamic SQL: covered by the static audit
      if (!/\b(?:FROM|JOIN)\s+expenses\b/i.test(sql)) continue;
      queries.push({ rel, sql });
    }
  }
  assert.ok(queries.length >= 20, `expected a substantial SELECT corpus, found ${queries.length}`);

  const conn = await pool.getConnection();
  try {
    await conn.query('DROP TABLE IF EXISTS expenses_faithful');
    await conn.query(ddl);
    for (const { rel, sql } of queries) {
      const rewritten = sql.replace(/\b(FROM|JOIN)\s+expenses\b/gi, '$1 expenses_faithful');
      const placeholders = countPlaceholders(rewritten);
      try {
        await conn.query(rewritten, placeholders ? new Array(placeholders).fill(null) : undefined);
      } catch (err) {
        assert.fail(
          `Schema-faithful replay failed in ${rel}: ${err.message}\nSQL: ${rewritten.trim().slice(0, 400)}`
        );
      }
    }
  } finally {
    try { await conn.query('DROP TABLE IF EXISTS expenses_faithful'); } catch { /* best effort */ }
    conn.release();
  }
});

// ── Live verification against the real database ─────────────────────────────

const EMAIL = `schema_truth_${Date.now()}@example.com`;
const NOTE = `SchemaTruthNote_${Date.now()}`;
let userId = null;
let expenseId = null;
let foodId = null;

before(async () => {
  const [u] = await pool.query(
    `INSERT INTO users (full_name, email, password_hash, is_verified, auth_provider, has_local_password)
     VALUES (?, ?, 'x', TRUE, 'email', TRUE)`,
    ['Schema Truth', EMAIL]
  );
  userId = u.insertId;
  foodId = await ensureCategory(userId, 'Food');

  // Canonical INSERT: note only — never title (production schema source of truth).
  const [r] = await pool.query(
    `INSERT INTO expenses (user_id, category_id, amount, expense_date, note, transaction_type)
     VALUES (?, ?, 450, CURDATE(), ?, 'expense')`,
    [userId, foodId, NOTE]
  );
  expenseId = r.insertId;
});

after(async () => {
  if (userId) {
    await pool.query('DELETE FROM ai_action_history WHERE user_id = ?', [userId]);
    await pool.query('DELETE FROM transaction_delete_tokens WHERE user_id = ?', [userId]);
    await pool.query('DELETE FROM expenses WHERE user_id = ?', [userId]);
    await pool.query('DELETE FROM budgets WHERE user_id = ?', [userId]);
    await pool.query('DELETE FROM categories WHERE user_id = ?', [userId]);
    await pool.query('DELETE FROM users WHERE id = ?', [userId]);
  }
  await pool.end();
});

test('L1. financial context builds and carries the note as the transaction description', async () => {
  const { buildFinancialContext } = require('../services/aiChatService');
  let ctx;
  try {
    ctx = await buildFinancialContext(userId);
  } catch (err) {
    assert.fail(`buildFinancialContext threw (the production e.title failure): ${err.message}`);
  }
  assert.ok(ctx && typeof ctx === 'object', 'context must be built');
  const recent = (ctx.recentTransactions || []).find((t) => Number(t.amount) === 450);
  assert.ok(recent, 'the fixture transaction must appear in recentTransactions');
  assert.equal(recent.title, NOTE, 'description must come from expenses.note');
});

test('L2. transaction EDIT identification resolves against the note field', async () => {
  const { identifyTransaction } = require('../services/transactionEditService');

  const byId = await identifyTransaction(userId, { transaction_id: expenseId });
  assert.equal(byId.status, 'found');
  assert.equal(byId.transaction.description, NOTE, 'edit-by-id must read the note field');

  const byNote = await identifyTransaction(userId, { description: `SchemaTruthNote` });
  assert.equal(byNote.status, 'found', 'edit-by-description must match via e.note LIKE (single placeholder)');
  assert.equal(Number(byNote.transaction.id), Number(expenseId));
  assert.equal(byNote.transaction.description, NOTE);
});

test('L3. delete executes immediately (note-based) and undo restores the row', async () => {
  const { executeDeleteTransaction } = require('../services/transactionDeleteService');
  const { undoLastAction } = require('../services/aiActionHistoryService');

  const res = await executeDeleteTransaction(userId, EMAIL, { search_description: 'SchemaTruthNote' });
  assert.equal(res.success, true, `delete must succeed: ${res.message || ''}`);
  assert.equal(res.deleted, true, 'deletion is applied immediately');
  assert.equal(Number(res.transaction.id), Number(expenseId));
  assert.equal(res.transaction.description, NOTE, 'delete identification must read the note field');

  // The row is really gone…
  const [gone] = await pool.query('SELECT id FROM expenses WHERE id = ? AND user_id = ?', [expenseId, userId]);
  assert.equal(gone.length, 0, 'the row is deleted with no confirmation step');

  // …and "undo" restores it with the original values.
  const undone = await undoLastAction(userId, EMAIL);
  assert.equal(undone.success, true, `undo must succeed: ${undone.message || ''}`);
  const [back] = await pool.query('SELECT note, amount FROM expenses WHERE id = ? AND user_id = ?', [expenseId, userId]);
  assert.equal(back.length, 1, 'undo restores the deleted row');
  assert.equal(back[0].note, NOTE, 'restored row keeps its original note');
});
