/**
 * Edit-transaction chat regression suite.
 *
 * Production failure: "edit zinger today name to Zinger+Fried Ch" was answered
 * with "I currently cannot edit transaction details directly through chat. You
 * can update the title directly in the Transactions list." — a read-only claim
 * from the tool-less general model, because:
 *   A. the utterance missed every branch of TRANSACTION_EDIT_RE (no transaction
 *      noun, no amount — "name" was not a known field word, "rename" was not a
 *      verb) and never reached the edit tool path;
 *   B. even on the tool path, search_expense_date: "today" reached SQL as the
 *      literal 'today' and raised ER_WRONG_VALUE ("Incorrect DATE value"), so
 *      the edit died before identifyTransaction could find the row.
 *
 * This suite locks in the fix:
 *   R. routing — the production phrasings reach the edit workflow, general
 *      questions do not;
 *   E. end-to-end with a REAL database and a mocked provider — the rename is
 *      written, re-read, and confirmed only from the persisted row; the
 *      "today" keyword resolves through the app's IST date handling; a
 *      multi-match asks instead of guessing; another user's row is untouchable;
 *      a non-persisting UPDATE reports the real failure; the reply never claims
 *      read-only access; and the general prompt carries the no-read-only rule.
 *
 * Offline: Gemini is mocked before aiChatService is loaded. DB parts use
 * throwaway users in the local test database.
 *
 * Run from the Backend dir:
 *   node --test --test-concurrency=1 tests/editTransactionChat.test.js
 */
'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || 'test_key_for_edit_regression_only';

// ── Mock the provider BEFORE aiChatService is loaded ─────────────────────────
// aiChatService captures generateContent/hasGeminiApiKey at require time, so
// the exports must be patched before it is required.
const geminiService = require('../services/geminiService');

let _mockFunctionCall = null; // Turn 1 returns this functionCall when set
let _mockConfirmText = null;  // Turn 2 (functionResponse) prose when set
const _mockCalls = [];        // { tools, hasFunctionResponse, prompt } per call
let _lastGeneralPrompt = null;

geminiService.hasGeminiApiKey = () => true;
geminiService.generateContent = async ({ contents, tools, prompt }) => {
  const hasFunctionResponse =
    Array.isArray(contents) &&
    contents.some((c) => Array.isArray(c.parts) && c.parts.some((p) => p.functionResponse));
  _mockCalls.push({ tools: !!tools, hasFunctionResponse, prompt: prompt || null });
  if (prompt) _lastGeneralPrompt = prompt;

  if (hasFunctionResponse) {
    const text = _mockConfirmText !== null ? _mockConfirmText : 'ok';
    return { ok: true, text, json: null, parts: [{ text }], functionCalls: null, durationMs: 2 };
  }
  if (_mockFunctionCall) {
    return {
      ok: true,
      text: '',
      json: null,
      parts: [{ functionCall: _mockFunctionCall }],
      functionCalls: [_mockFunctionCall],
      durationMs: 2,
    };
  }
  const text = '{"answer":"Mocked general answer.","confidence":90,"category":"general"}';
  return {
    ok: true,
    text,
    json: { answer: 'Mocked general answer.', confidence: 90, category: 'general' },
    parts: [{ text }],
    functionCalls: null,
    durationMs: 2,
  };
};

const pool = require('../config/db');
const { ensureCategory } = require('./helpers/ensureCategory');
const { handleAIChat, isTransactionMutationIntent } = require('../services/aiChatService');
const { executeEditTransaction } = require('../services/transactionEditService');
const { getIstDate } = require('../services/recurringExecutionService');

const TODAY = getIstDate(); // YYYY-MM-DD in Asia/Kolkata

// ── Fixtures ─────────────────────────────────────────────────────────────────
const TS = Date.now();
const EMAIL_EDIT_A = `edit_a_${TS}@test.com`;
const EMAIL_EDIT_B = `edit_b_${TS}@test.com`;
let userA = null;
let userB = null;

before(async () => {
  const mk = async (email) => {
    const [u] = await pool.query(
      `INSERT INTO users (full_name, email, password_hash, is_verified, auth_provider, has_local_password)
       VALUES (?, ?, 'x', TRUE, 'email', TRUE)`,
      [email, email]
    );
    return u.insertId;
  };
  userA = await mk(EMAIL_EDIT_A);
  userB = await mk(EMAIL_EDIT_B);
  await ensureCategory(userA, 'Food');
});

after(async () => {
  for (const uid of [userA, userB]) {
    if (!uid) continue;
    await pool.query('DELETE FROM ai_action_history WHERE user_id = ?', [uid]);
    await pool.query('DELETE FROM expenses WHERE user_id = ?', [uid]);
    await pool.query('DELETE FROM categories WHERE user_id = ?', [uid]);
    await pool.query('DELETE FROM users WHERE id = ?', [uid]);
  }
  await pool.end();
});

beforeEach(async () => {
  _mockFunctionCall = null;
  _mockConfirmText = null;
  _mockCalls.length = 0;
  _lastGeneralPrompt = null;
  // Deterministic data per test: only this suite's user A rows are wiped.
  await pool.query('DELETE FROM ai_action_history WHERE user_id = ?', [userA]);
  await pool.query('DELETE FROM expenses WHERE user_id = ?', [userA]);
});

// ── Helper ───────────────────────────────────────────────────────────────────
async function seedExpense(note, date = TODAY, amount = 180, userId = userA) {
  const [ins] = await pool.query(
    `INSERT INTO expenses (user_id, category_id, amount, expense_date, note, is_recurring, recurring_transaction_id, transaction_type)
     VALUES (?, (SELECT id FROM categories WHERE user_id = ? AND name = 'Food' LIMIT 1), ?, ?, ?, false, NULL, 'expense')`,
    [userId, userId, amount, date, note]
  );
  return ins.insertId;
}

// ═════════════════════════════════════════════════════════════════════════════
// Part R — intent routing (pure functions)
// ═════════════════════════════════════════════════════════════════════════════

test('R1. the production edit utterances route to the edit tool path', () => {
  const cases = [
    'edit zinger today name to Zinger+Fried Ch',
    'Edit Zinger today name to Zinger+Fried Ch.',
    'Change Zinger description to Fried Chicken.',
    'Rename my Zinger transaction to Zinger+Fried Ch.',
  ];
  for (const q of cases) {
    assert.equal(isTransactionMutationIntent(q), true, `"${q}" must reach edit_transaction`);
  }
});

test('R2. general questions never trigger the edit workflow', () => {
  const cases = [
    'What is the name of this category?',
    'how do I change my display name?',
    'Can you explain the title of this fund?',
    'What is a SIP?',
    'hello',
  ];
  for (const q of cases) {
    assert.equal(isTransactionMutationIntent(q), false, `"${q}" must stay on the general path`);
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// Part E — end-to-end through handleAIChat (real DB, mocked provider)
// ═════════════════════════════════════════════════════════════════════════════

test('E1. "edit zinger today name to Zinger+Fried Ch" updates the row and confirms only from the database', async () => {
  const targetId = await seedExpense('Zinger', TODAY, 180);
  _mockFunctionCall = {
    name: 'edit_transaction',
    args: {
      search_description: 'zinger',
      search_expense_date: 'today', // the production keyword that used to reach SQL raw
      new_description: 'Zinger+Fried Ch',
    },
  };
  // Worst case: the model narrates the read-only refusal even on the tool turn.
  _mockConfirmText = 'I currently cannot edit transaction details directly through chat.';

  const res = await handleAIChat(
    userA,
    'edit zinger today name to Zinger+Fried Ch',
    [],
    EMAIL_EDIT_A,
    crypto.randomUUID()
  );

  // Routing proof: the request reached the tool-enabled turn with tools attached.
  assert.ok(_mockCalls.length >= 1, 'the provider was consulted');
  assert.equal(_mockCalls[0].tools, true, 'the edit tool was available to the model');

  assert.ok(res && typeof res === 'object', 'the mutation path returns a structured object');
  assert.equal(res.actionExecuted?.type, 'transaction_updated');
  assert.equal(res.requiresDataRefresh, true);

  // The confirmation is built from the persisted row — the model's refusal prose
  // is never surfaced, and no read-only claim may appear.
  assert.match(res.response, /Updated transaction #\d+/);
  assert.ok(
    !/cannot edit|can't edit|read-only|read only|Transactions list/i.test(res.response),
    `reply must not claim read-only access: ${res.response}`
  );

  // THE DATABASE holds the new description — not just the AI response.
  const [rows] = await pool.query('SELECT note FROM expenses WHERE id = ? AND user_id = ?', [
    targetId,
    userA,
  ]);
  assert.equal(rows.length, 1, 'the row still exists');
  assert.equal(rows[0].note, 'Zinger+Fried Ch', 'the rename persisted in the database');
});

test('E2. "Change Zinger description to Fried Chicken." updates the description', async () => {
  const targetId = await seedExpense('Zinger', TODAY, 180);
  _mockFunctionCall = {
    name: 'edit_transaction',
    args: { search_description: 'zinger', new_description: 'Fried Chicken' },
  };

  const res = await handleAIChat(
    userA,
    'Change Zinger description to Fried Chicken.',
    [],
    EMAIL_EDIT_A,
    crypto.randomUUID()
  );

  assert.equal(res.actionExecuted?.type, 'transaction_updated');
  const [rows] = await pool.query('SELECT note FROM expenses WHERE id = ? AND user_id = ?', [targetId, userA]);
  assert.equal(rows[0].note, 'Fried Chicken', 'the description persisted in the database');
});

test('E3. "Rename my Zinger transaction to Zinger+Fried Ch." renames via the note column', async () => {
  const targetId = await seedExpense('Zinger', TODAY, 180);
  _mockFunctionCall = {
    name: 'edit_transaction',
    args: { search_description: 'zinger', new_description: 'Zinger+Fried Ch' },
  };

  const res = await handleAIChat(
    userA,
    'Rename my Zinger transaction to Zinger+Fried Ch.',
    [],
    EMAIL_EDIT_A,
    crypto.randomUUID()
  );

  assert.equal(res.actionExecuted?.type, 'transaction_updated');
  const [rows] = await pool.query('SELECT note FROM expenses WHERE id = ? AND user_id = ?', [targetId, userA]);
  assert.equal(rows[0].note, 'Zinger+Fried Ch', 'the rename persisted in the database');
});

test('E4. "today" resolves through IST date handling — only today\'s row is edited', async () => {
  const todayId = await seedExpense('Zinger', TODAY, 180);
  const olderId = await seedExpense('Zinger', '2026-11-30', 250);
  _mockFunctionCall = {
    name: 'edit_transaction',
    args: {
      search_description: 'zinger',
      search_expense_date: 'today',
      new_description: 'Zinger+Fried Ch',
    },
  };

  const res = await handleAIChat(
    userA,
    'edit zinger today name to Zinger+Fried Ch',
    [],
    EMAIL_EDIT_A,
    crypto.randomUUID()
  );

  // If "today" had reached SQL raw, ER_WRONG_VALUE would have thrown and the
  // reply would be the mutation-not-executed message instead of an update.
  assert.equal(res.actionExecuted?.type, 'transaction_updated', 'the keyword date must not fail the edit');

  const [todayRow] = await pool.query('SELECT note FROM expenses WHERE id = ? AND user_id = ?', [
    todayId,
    userA,
  ]);
  assert.equal(todayRow[0].note, 'Zinger+Fried Ch', "today's row is renamed");

  // The date column still equals IST today — compared in SQL, not through a
  // JS Date conversion that could shift the day.
  const [dateCheck] = await pool.query(
    'SELECT COUNT(*) AS c FROM expenses WHERE id = ? AND user_id = ? AND expense_date = ?',
    [todayId, userA, TODAY]
  );
  assert.equal(Number(dateCheck[0].c), 1, 'the date column still equals IST today');

  const [olderRow] = await pool.query('SELECT note FROM expenses WHERE id = ? AND user_id = ?', [olderId, userA]);
  assert.equal(olderRow[0].note, 'Zinger', 'the other-day row is never touched');
});

test('E5. multiple matching transactions ask for clarification and write nothing', async () => {
  const id1 = await seedExpense('ZingerBurger', TODAY, 180);
  const id2 = await seedExpense('ZingerBurger', TODAY, 220);
  _mockFunctionCall = {
    name: 'edit_transaction',
    args: {
      search_description: 'zingerburger',
      search_expense_date: 'today',
      new_description: 'Should Not Apply',
    },
  };
  _mockConfirmText = "Done! I've renamed it to Should Not Apply.";

  const res = await handleAIChat(
    userA,
    'edit zingerburger today name to Should Not Apply',
    [],
    EMAIL_EDIT_A,
    crypto.randomUUID()
  );

  assert.equal(res.actionExecuted?.type, 'transaction_ambiguous', 'a multi-match must ask, not guess');
  assert.match(res.response, /Found 2 matching transactions/);
  assert.ok(
    !/renamed|has been updated|updated to|Done!/i.test(res.response),
    'no success claim while the target is ambiguous'
  );
  assert.equal(res.requiresDataRefresh, false);

  const [rows] = await pool.query(
    'SELECT id, note FROM expenses WHERE id IN (?, ?) AND user_id = ? ORDER BY id',
    [id1, id2, userA]
  );
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.note, 'ZingerBurger', 'no row is modified while the target is ambiguous');
  }
});

test("E6. editing another user's transaction is rejected and the owner's row is unchanged", async () => {
  const targetId = await seedExpense('Zinger', TODAY, 180);

  const res = await executeEditTransaction(userB, EMAIL_EDIT_B, {
    transaction_id: targetId,
    new_description: 'HACKED BY USER B',
  });

  assert.equal(res.success, false, 'a foreign transaction must not be editable');
  assert.equal(res.status, 'not_found');
  assert.ok(!/Updated transaction/i.test(res.message), 'no success wording on a refused edit');

  const [rows] = await pool.query('SELECT note FROM expenses WHERE id = ? AND user_id = ?', [targetId, userA]);
  assert.equal(rows[0].note, 'Zinger', "the owner's row is unchanged");
});

// ═════════════════════════════════════════════════════════════════════════════
// Part F — persistence verification & failure handling (stubbed DB writes)
// ═════════════════════════════════════════════════════════════════════════════

test('F1. an UPDATE that matches no row reports the real failure, never a success', async () => {
  const orig = pool.query;
  pool.query = async (sql) => {
    if (sql.includes('UPDATE expenses SET')) return [{ affectedRows: 0 }];
    if (sql.includes('SELECT e.id, e.user_id, e.category_id')) {
      // identifyTransaction — by explicit id
      return [
        [
          {
            id: 42,
            user_id: userA,
            category_id: 1,
            category_name: 'Food',
            amount: 180,
            transaction_type: 'expense',
            expense_date: TODAY,
            note: 'Zinger',
          },
        ],
      ];
    }
    return [[]];
  };
  try {
    const res = await executeEditTransaction(userA, EMAIL_EDIT_A, {
      transaction_id: 42,
      new_description: 'Never Saved',
    });
    assert.equal(res.success, false);
    assert.match(res.message, /could not be updated/i, 'the actual failure is returned');
    assert.ok(!/Updated transaction/i.test(res.message));
  } finally {
    pool.query = orig;
  }
});

test('F2. an UPDATE that does not persist (verify re-read differs) is reported as a failure', async () => {
  const orig = pool.query;
  pool.query = async (sql) => {
    if (sql.includes('UPDATE expenses SET')) return [{ affectedRows: 1 }]; // claims success…
    if (sql.includes('SELECT e.id, e.category_id, c.name AS category_name')) {
      // …but the authoritative re-read still shows the OLD note.
      return [
        [
          {
            id: 42,
            category_id: 1,
            category_name: 'Food',
            amount: 180,
            transaction_type: 'expense',
            expense_date: TODAY,
            note: 'Zinger',
          },
        ],
      ];
    }
    if (sql.includes('SELECT e.id, e.user_id, e.category_id')) {
      return [
        [
          {
            id: 42,
            user_id: userA,
            category_id: 1,
            category_name: 'Food',
            amount: 180,
            transaction_type: 'expense',
            expense_date: TODAY,
            note: 'Zinger',
          },
        ],
      ];
    }
    return [[]];
  };
  try {
    const res = await executeEditTransaction(userA, EMAIL_EDIT_A, {
      transaction_id: 42,
      new_description: 'Never Saved',
    });
    assert.equal(res.success, false, 'a non-persisting update must fail');
    assert.match(res.message, /did not persist/i, 'the actual persistence failure is returned');
  } finally {
    pool.query = orig;
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// Part G — general conversation stays general
// ═════════════════════════════════════════════════════════════════════════════

test('G1. a general question returns plain text, never an edit action', async () => {
  const res = await handleAIChat(
    userA,
    'What is the name of this category?',
    [],
    EMAIL_EDIT_A,
    crypto.randomUUID()
  );

  assert.equal(typeof res, 'string', 'a general question keeps the tool-less string path');
  assert.ok(!/Updated transaction/i.test(res), 'no edit action is reported');
});

test('G2. the general prompt carries the no-read-only rule', async () => {
  // Route a general question so callGeminiChat builds its prompt, then assert
  // the anti-refusal instruction is present — the model must never be invited
  // to improvise "I cannot edit transactions through chat" again.
  // ("Give me some general advice" is the established general-path probe.)
  await handleAIChat(userA, 'Give me some general advice', [], EMAIL_EDIT_A, crypto.randomUUID());
  assert.ok(_lastGeneralPrompt, 'the general path was exercised');
  assert.match(
    _lastGeneralPrompt,
    /Never tell the user you are read-only/i,
    'the general prompt must forbid read-only claims'
  );
  assert.match(_lastGeneralPrompt, /SpendWise DOES support creating, editing and deleting transactions/i);
});
